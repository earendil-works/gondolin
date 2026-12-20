//! `gondolin serve`: one VM kept running without a terminal, configured by a
//! JSON document (stdin or `--config FILE`). It registers the session like
//! `gondolin bash` does, so `gondolin exec --sock`, `gondolin attach` and
//! programs speaking the session socket protocol run commands in it, and
//! stops cleanly on SIGTERM/SIGINT (the guest syncs its disks, then the VM is
//! closed). `--detach` starts it in its own session and returns once the VM
//! runs.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use gondolin_wire::Value as Json;
use gondolind::util::{Either, select2};

use super::{parse_failure, render_error, usage};
use crate::args::{CommonOptions, MountSpec, ParseError, RootDiskSpec, SecretSpec};
use crate::configure;
use crate::session::Session;

/// Hidden flag of the process `--detach` starts (stdio already redirected).
const DETACHED_CHILD_FLAG: &str = "--detached-child";
/// The detached child's descriptor on which `detach` acknowledges the ready
/// line (one byte once forwarded; closed unanswered when it could not be)
const DETACH_ACK_FD: i32 = 3;
/// Time the guest gets to flush its disks at a stop, in `ms`
const STOP_SYNC_TIMEOUT_MS: u64 = 10_000;
/// Time serve waits for a snapshot request to be answered, in `s`
const SNAPSHOT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
/// Largest configuration document in `bytes`
const MAX_CONFIG_BYTES: u64 = 1024 * 1024;

/// `gondolin serve` arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ServeArgs {
    /// configuration file (`-` or absent: stdin)
    pub config: Option<String>,
    /// file holding the ready line while the VM runs (removed at exit)
    pub state_file: Option<String>,
    pub detach: bool,
    /// log of a detached serve (stderr; absent: discarded)
    pub log: Option<String>,
    pub print_configure: bool,
    detached_child: bool,
}

/// `parseServeArgs`
pub fn parse_args(args: &[String]) -> Result<ServeArgs, ParseError> {
    let mut out = ServeArgs::default();
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        let mut value = || {
            i += 1;
            args.get(i)
                .filter(|v| !v.is_empty())
                .cloned()
                .ok_or_else(|| ParseError::Usage(format!("{arg} requires a value")))
        };
        match arg {
            "--config" => out.config = Some(value()?),
            "--state-file" => out.state_file = Some(value()?),
            "--log" => out.log = Some(value()?),
            "--detach" => out.detach = true,
            "--print-configure" => out.print_configure = true,
            DETACHED_CHILD_FLAG => out.detached_child = true,
            "--help" | "-h" => return Err(ParseError::Help),
            other => return Err(ParseError::Usage(format!("Unknown argument: {other}"))),
        }
        i += 1;
    }
    if out.log.is_some() && !out.detach && !out.detached_child {
        return Err(ParseError::Usage("--log requires --detach".into()));
    }
    Ok(out)
}

/// What the configuration document asks for beyond [`CommonOptions`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ServeConfig {
    pub common: CommonOptions,
    /// session label shown by `gondolin list` (absent: the command line)
    pub label: Option<String>,
}

fn invalid(path: &str, what: &str) -> String {
    format!("invalid serve configuration: {path} {what}")
}

/// The keys of the map at `path`, refusing unknown ones (a typo in a policy
/// must not pass silently).
fn map_entries<'a>(
    v: &'a Json,
    path: &str,
    known: &[&str],
) -> Result<Vec<(&'a str, &'a Json)>, String> {
    let map = v.as_map().ok_or_else(|| invalid(path, "must be an object"))?;
    let mut out = Vec::new();
    for (k, value) in map {
        let key = k.as_text().ok_or_else(|| invalid(path, "has a non-text key"))?;
        if !known.contains(&key) {
            return Err(invalid(&format!("{path}.{key}"), "is not a known setting"));
        }
        if !value.is_null() {
            out.push((key, value));
        }
    }
    Ok(out)
}

fn text(v: &Json, path: &str) -> Result<String, String> {
    v.as_text().map(str::to_string).ok_or_else(|| invalid(path, "must be a string"))
}

/// A string from `choices`.
fn one_of(v: &Json, path: &str, choices: &[&str]) -> Result<String, String> {
    let s = text(v, path)?;
    if choices.contains(&s.as_str()) {
        return Ok(s);
    }
    let list = match choices {
        [rest @ .., last] => format!("{} or {last}", rest.join(", ")),
        [] => String::new(),
    };
    Err(invalid(path, &format!("must be {list}")))
}

/// A qemu-style size: digits and an optional `K`, `M`, `G` or `T`.
fn is_size(s: &str) -> bool {
    let digits = s.trim_end_matches(['k', 'K', 'm', 'M', 'g', 'G', 't', 'T']);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) && s.len() - digits.len() <= 1
}

fn flag(v: &Json, path: &str) -> Result<bool, String> {
    v.as_bool().ok_or_else(|| invalid(path, "must be true or false"))
}

fn texts(v: &Json, path: &str) -> Result<Vec<String>, String> {
    let list = v.as_array().ok_or_else(|| invalid(path, "must be a list of strings"))?;
    list.iter().enumerate().map(|(i, e)| text(e, &format!("{path}[{i}]"))).collect()
}

/// `env`: `["KEY=VALUE", ...]` or `{ "KEY": "VALUE" }`
fn env_list(v: &Json, path: &str) -> Result<Vec<String>, String> {
    let list = if v.as_array().is_some() {
        texts(v, path)?
    } else {
        let map = v.as_map().ok_or_else(|| invalid(path, "must be a list or an object"))?;
        let mut out = Vec::new();
        for (k, value) in map {
            let key = k.as_text().ok_or_else(|| invalid(path, "has a non-text key"))?;
            out.push(format!("{key}={}", text(value, &format!("{path}.{key}"))?));
        }
        out
    };
    for entry in &list {
        if !entry.split_once('=').is_some_and(|(k, _)| !k.is_empty()) {
            return Err(invalid(path, &format!("has an entry without KEY=: {entry:?}")));
        }
    }
    Ok(list)
}

/// `tmpfs`: `{ "/guest/path": { "size": ..., "mode": ... }, ... }` (as
/// `VMOptions.tmpfs`; `{}`: no tmpfs, the scratch paths stay on the root
/// disk). Paths end up on the kernel command line, split by `/init`.
fn tmpfs_list(v: &Json) -> Result<Vec<crate::args::TmpfsSpec>, String> {
    let map = v.as_map().ok_or_else(|| invalid("tmpfs", "must be an object"))?;
    let mut out: Vec<crate::args::TmpfsSpec> = Vec::new();
    for (k, options) in map {
        let path = k.as_text().ok_or_else(|| invalid("tmpfs", "has a non-text key"))?;
        let at = format!("tmpfs.{path}");
        let normalized = path.len() > 1
            && path.starts_with('/')
            && !path.ends_with('/')
            && path[1..].split('/').all(|s| !s.is_empty() && s != "." && s != "..");
        if !normalized {
            return Err(invalid(&at, "must be an absolute, normalized guest path other than /"));
        }
        if path.chars().any(|c| c.is_whitespace() || ",:\"'\\*?[]\0".contains(c)) {
            return Err(invalid(
                &at,
                "has characters /init cannot pass (whitespace , : quotes \\ or glob characters)",
            ));
        }
        if ["/proc", "/sys", "/dev", "/run"]
            .iter()
            .any(|r| path == *r || path.starts_with(&format!("{r}/")))
        {
            return Err(invalid(&at, "is a reserved path"));
        }
        let mut spec = crate::args::TmpfsSpec { path: path.to_string(), size: None, mode: None };
        if !options.is_null() {
            for (key, value) in map_entries(options, &at, &["size", "mode"])? {
                if key == "size" {
                    // a JSON number as JavaScript reads it (1024.0 and 1e3
                    // are whole), else a string
                    let number = value.as_integer().map(|n| n as f64).or_else(|| value.as_float());
                    let size = match number {
                        Some(n) if n.fract() == 0.0 && n > 0.0 && n < 9007199254740992.0 => {
                            (n as i64).to_string()
                        }
                        Some(_) => {
                            return Err(invalid(&format!("{at}.size"), "must be a positive size"));
                        }
                        None => text(value, &format!("{at}.size"))?,
                    };
                    let digits = size.trim_end_matches(['k', 'K', 'm', 'M', 'g', 'G', '%']);
                    let ok = !digits.is_empty()
                        && size.len() - digits.len() <= 1
                        && digits.bytes().all(|b| b.is_ascii_digit())
                        && digits.bytes().any(|b| b != b'0');
                    if !ok {
                        return Err(invalid(
                            &format!("{at}.size"),
                            "must be bytes, a k/m/g suffixed size or a percentage (512m, 25%)",
                        ));
                    }
                    spec.size = Some(size);
                } else {
                    let mode = text(value, &format!("{at}.mode"))?;
                    if !(3..=4).contains(&mode.len())
                        || !mode.bytes().all(|b| (b'0'..=b'7').contains(&b))
                    {
                        return Err(invalid(
                            &format!("{at}.mode"),
                            "must be an octal string such as 1777",
                        ));
                    }
                    spec.mode = Some(mode);
                }
            }
        }
        out.push(spec);
    }
    Ok(out)
}

/// Parses the configuration document; `host_env` resolves `fromEnv` secrets.
pub fn parse_config(
    text_doc: &str,
    host_env: &dyn Fn(&str) -> Option<String>,
) -> Result<ServeConfig, String> {
    let doc = gondolin_wire::json::parse(text_doc)
        .map_err(|e| format!("invalid serve configuration: not JSON: {e}"))?;
    let mut cfg = ServeConfig::default();
    let c = &mut cfg.common;
    let top = [
        "image",
        "vmm",
        "cpus",
        "memory",
        "rootfs",
        "rootDisk",
        "mounts",
        "memoryMounts",
        "network",
        "env",
        "tmpfs",
        "label",
    ];
    for (key, v) in map_entries(&doc, "config", &top)? {
        match key {
            "image" => c.image = Some(text(v, key)?),
            "vmm" => c.vmm = Some(one_of(v, key, &["qemu", "krun", "firecracker"])?),
            "cpus" => {
                // 2.0 is 2 (as JavaScript reads JSON numbers)
                let n = v
                    .as_integer()
                    .or_else(|| v.as_float().filter(|f| f.fract() == 0.0).map(|f| f as i128))
                    .filter(|n| (1..=255).contains(n));
                c.cpus =
                    Some(n.ok_or_else(|| invalid(key, "must be a whole number from 1 to 255"))?
                        as u32);
            }
            "memory" => {
                let m = text(v, key)?;
                if !is_size(&m) {
                    return Err(invalid(key, "must be a size such as 512M or 2G"));
                }
                c.memory = Some(m);
            }
            "rootfs" => {
                for (k, v) in map_entries(v, key, &["mode", "size"])? {
                    match k {
                        "mode" => {
                            c.rootfs_mode =
                                Some(one_of(v, "rootfs.mode", &["cow", "readonly", "memory"])?)
                        }
                        _ => {
                            let size = text(v, "rootfs.size")?;
                            if !is_size(&size) {
                                return Err(invalid(
                                    "rootfs.size",
                                    "must be a size such as 512M or 2G",
                                ));
                            }
                            c.rootfs_size = Some(size);
                        }
                    }
                }
            }
            "rootDisk" => {
                let mut disk = RootDiskSpec { path: String::new(), format: None, read_only: false };
                for (k, v) in map_entries(v, key, &["path", "format", "readOnly"])? {
                    match k {
                        "path" => disk.path = text(v, "rootDisk.path")?,
                        "format" => {
                            disk.format = Some(one_of(v, "rootDisk.format", &["raw", "qcow2"])?)
                        }
                        _ => disk.read_only = flag(v, "rootDisk.readOnly")?,
                    }
                }
                if disk.path.is_empty() {
                    return Err(invalid("rootDisk.path", "is required"));
                }
                c.root_disk = Some(disk);
            }
            "mounts" => {
                let list = v.as_array().ok_or_else(|| invalid(key, "must be a list"))?;
                for (i, m) in list.iter().enumerate() {
                    let path = format!("mounts[{i}]");
                    let mut spec = MountSpec {
                        host_path: String::new(),
                        guest_path: String::new(),
                        readonly: false,
                    };
                    for (k, v) in map_entries(m, &path, &["host", "guest", "readOnly"])? {
                        match k {
                            "host" => spec.host_path = text(v, &format!("{path}.host"))?,
                            "guest" => spec.guest_path = text(v, &format!("{path}.guest"))?,
                            _ => spec.readonly = flag(v, &format!("{path}.readOnly"))?,
                        }
                    }
                    if spec.host_path.is_empty() || spec.guest_path.is_empty() {
                        return Err(invalid(&path, "needs host and guest"));
                    }
                    c.mounts.push(spec);
                }
            }
            "memoryMounts" => c.memory_mounts = texts(v, key)?,
            "network" => parse_network(v, c, host_env)?,
            "env" => c.guest_env = env_list(v, key)?,
            "tmpfs" => c.tmpfs = Some(tmpfs_list(v)?),
            _ => cfg.label = Some(text(v, key)?),
        }
    }
    Ok(cfg)
}

fn parse_network(
    v: &Json,
    c: &mut CommonOptions,
    host_env: &dyn Fn(&str) -> Option<String>,
) -> Result<(), String> {
    let known = [
        "enabled",
        "allowedHosts",
        "secrets",
        "secretMarkerEnv",
        "dns",
        "dnsTrustedServers",
        "disableWebSockets",
    ];
    let entries = map_entries(v, "network", &known)?;
    // without a network the policy keys would be ignored: a mistake
    if entries.iter().any(|(k, v)| *k == "enabled" && v.as_bool() == Some(false))
        && let Some((key, _)) = entries.iter().find(|(k, _)| *k != "enabled")
    {
        return Err(invalid(
            &format!("network.{key}"),
            "needs the network (network.enabled is false)",
        ));
    }
    for (key, v) in entries {
        let path = format!("network.{key}");
        match key {
            "enabled" => c.net_disabled = !flag(v, &path)?,
            "allowedHosts" => {
                // given, even empty: only these hosts
                c.allowed_hosts = texts(v, &path)?;
                c.deny_unlisted_hosts = true;
            }
            "secrets" => {
                // any secret name is a key here
                let map = v.as_map().ok_or_else(|| invalid(&path, "must be an object"))?;
                for (k, s) in map {
                    let name = k.as_text().ok_or_else(|| invalid(&path, "has a non-text key"))?;
                    c.secrets.push(parse_secret(name, s, &format!("{path}.{name}"), host_env)?);
                }
            }
            "secretMarkerEnv" => c.secret_marker_env = Some(text(v, &path)?),
            "dns" => c.dns_mode = Some(one_of(v, &path, &["synthetic", "trusted", "open"])?),
            "dnsTrustedServers" => {
                c.dns_trusted_servers = texts(v, &path)?;
                if c.dns_trusted_servers.iter().any(|s| s.parse::<std::net::Ipv4Addr>().is_err()) {
                    return Err(invalid(&path, "must list IPv4 addresses"));
                }
            }
            _ => c.disable_websockets = flag(v, &path)?,
        }
    }
    Ok(())
}

fn parse_secret(
    name: &str,
    v: &Json,
    path: &str,
    host_env: &dyn Fn(&str) -> Option<String>,
) -> Result<SecretSpec, String> {
    let mut hosts = Vec::new();
    let mut sources = Vec::new();
    for (k, v) in map_entries(v, path, &["hosts", "value", "fromEnv", "fromFile"])? {
        let p = format!("{path}.{k}");
        match k {
            "hosts" => hosts = texts(v, &p)?,
            _ => sources.push((k, text(v, &p)?, p)),
        }
    }
    if sources.len() != 1 {
        return Err(invalid(path, "needs exactly one of value, fromEnv and fromFile"));
    }
    if hosts.is_empty() {
        return Err(invalid(&format!("{path}.hosts"), "must name at least one host"));
    }
    let (kind, given, p) = sources.remove(0);
    let value = match kind {
        "value" => given,
        "fromEnv" => host_env(&given)
            .ok_or_else(|| invalid(&p, &format!("names an unset variable: {given}")))?,
        _ => std::fs::read_to_string(&given)
            .map_err(|e| invalid(&p, &format!("cannot be read ({given}): {e}")))?
            .trim_end_matches(['\r', '\n'])
            .to_string(),
    };
    Ok(SecretSpec { name: name.to_string(), value, hosts })
}

fn read_config(path: Option<&str>) -> Result<String, String> {
    let mut bytes = Vec::new();
    match path {
        None | Some("-") => {
            use std::io::IsTerminal;
            if std::io::stdin().is_terminal() {
                return Err("serve reads its configuration from stdin (or --config FILE); stdin is a terminal".into());
            }
            std::io::stdin()
                .take(MAX_CONFIG_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| format!("cannot read the configuration from stdin: {e}"))?;
        }
        Some(file) => {
            std::fs::File::open(file)
                .and_then(|f| f.take(MAX_CONFIG_BYTES + 1).read_to_end(&mut bytes))
                .map_err(|e| format!("cannot read {file}: {e}"))?;
        }
    }
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err(format!("the configuration exceeds {MAX_CONFIG_BYTES} bytes"));
    }
    String::from_utf8(bytes).map_err(|_| "the configuration is not UTF-8".to_string())
}

pub async fn run(argv: Vec<String>) -> i32 {
    let args = match parse_args(&argv) {
        Ok(a) => a,
        Err(e) => return parse_failure(e, usage::SERVE),
    };
    if args.detached_child {
        // the acknowledgement pipe is this process's alone: not inherited by
        // the VMM or its watchdog (dup2 cleared close-on-exec)
        // SAFETY: fcntl on a descriptor `detach` gave this process
        unsafe { libc::fcntl(DETACH_ACK_FD, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    let text_doc = match read_config(args.config.as_deref()) {
        Ok(t) => t,
        Err(e) => {
            render_error(&e);
            return 1;
        }
    };
    if args.detach && !args.print_configure {
        return detach(&args, &text_doc);
    }
    let cfg = match parse_config(&text_doc, &super::host_env) {
        Ok(c) => c,
        Err(e) => {
            render_error(&e);
            return 1;
        }
    };
    let prepared = configure::prepare(&cfg.common, None).await;
    if args.print_configure {
        return super::exec::print_configure(prepared).await;
    }
    let prepared = match prepared {
        Ok(p) => p,
        Err(e) => {
            render_error(&e);
            return 1;
        }
    };
    serve(&args, prepared, cfg.label.unwrap_or_else(crate::session::label)).await
}

/// The ready line: what a caller needs to reach the VM.
fn ready_line(session: &Session) -> String {
    let vmm_pid = session.vm.engine.state().borrow().vmm_pid;
    let v = gondolin_wire::value!({
        "session": session.id.clone(),
        "socket": session.socket_path.clone().map(Json::from).unwrap_or(Json::Null),
        "pid": std::process::id(),
        "vmmPid": vmm_pid.map(Json::from).unwrap_or(Json::Null),
    });
    gondolin_wire::json::to_string(&v)
}

/// Publishes the ready line at `path` atomically (a temporary file renamed
/// over it); the temporary file never stays behind.
fn write_state_file(path: &Path, line: &str) -> std::io::Result<()> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.tmp-{}", std::process::id()));
    let res = std::fs::write(&tmp, format!("{line}\n")).and_then(|()| std::fs::rename(&tmp, path));
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

/// Removes the state file if it still holds this serve's ready line (another
/// serve may have replaced it).
fn remove_state_file(path: &Path, line: &str) {
    if std::fs::read_to_string(path).is_ok_and(|s| s.trim_end() == line) {
        let _ = std::fs::remove_file(path);
    }
}

/// Points fd `fd` at `file` (`None`: `/dev/null`); a detached serve after
/// its ready line was delivered.
fn redirect_fd(fd: i32, file: Option<&str>) {
    use std::os::fd::IntoRawFd;
    let target = match file {
        Some(path) => std::fs::OpenOptions::new().create(true).append(true).open(path),
        None => std::fs::OpenOptions::new().read(true).write(true).open("/dev/null"),
    };
    if let Ok(f) = target {
        let raw = f.into_raw_fd();
        // SAFETY: dup2/close on descriptors this process owns.
        unsafe {
            libc::dup2(raw, fd);
            if raw != fd {
                libc::close(raw);
            }
        }
    }
}

async fn serve(args: &ServeArgs, prepared: configure::Prepared, label: String) -> i32 {
    // a terminal or parent going away is no stop; only SIGTERM/SIGINT are
    // (the VMM runs in its own process group, so group signals reach only
    // this process)
    let mut hup = crate::signals::subscribe(&[libc::SIGHUP]);
    tokio::spawn(async move {
        loop {
            hup.recv().await;
        }
    });
    let mut stop = crate::signals::subscribe(&[libc::SIGTERM, libc::SIGINT]);

    // a detached child reads the acknowledgement pipe from the start: its
    // end before the ready line (the starting process went away) ends the
    // start, its byte after it is the acknowledgement
    let mut ack = args.detached_child.then(|| {
        let (tx, rx) = tokio::sync::watch::channel(None::<bool>);
        tokio::task::spawn_blocking(move || {
            use std::os::fd::FromRawFd;
            // SAFETY: fd 3 is the acknowledgement pipe `detach` gave this
            // process; nothing else owns it.
            let mut ack = unsafe { std::fs::File::from_raw_fd(DETACH_ACK_FD) };
            let mut byte = [0u8; 1];
            let _ = tx.send(Some(matches!(ack.read(&mut byte), Ok(1))));
        });
        rx
    });
    // a signal, or the starting process gone, ends a start in progress
    let cancel = {
        let stop = &mut stop;
        let ack = ack.clone();
        async move {
            let gone = async {
                match ack {
                    Some(mut rx) => {
                        let _ = rx.wait_for(|v| v.is_some()).await;
                    }
                    None => std::future::pending().await,
                }
            };
            match select2(stop.recv(), gone).await {
                Either::Left(sig) => format!("stopped by signal {sig} while starting"),
                Either::Right(()) => "the starting process went away while serve started".into(),
            }
        }
    };
    let session = match Session::start_until(prepared, label, cancel).await {
        Ok(s) => s,
        Err(e) => {
            render_error(&e);
            return 1;
        }
    };
    if session.socket_path.is_none() {
        // nobody could reach this VM: no service to report ready
        render_error("serve could not listen on its session socket");
        session.close().await;
        return 1;
    }
    // a VM that stopped meanwhile is never reported ready
    let exited = || session.vm.engine.state().borrow().exit.clone();
    if let Some(exit) = exited() {
        render_error(&format!("the VM stopped before serve was ready: {exit}"));
        session.close().await;
        return 1;
    }
    let line = ready_line(&session);
    let state_file = args.state_file.as_deref().map(PathBuf::from);
    if let Some(path) = &state_file
        && let Err(e) = write_state_file(path, &line)
    {
        render_error(&format!("cannot write {}: {e}", path.display()));
        session.close().await;
        return 1;
    }
    // the handoff: whoever started serve gets the ready line, or serve stops
    let delivered = {
        let mut out = std::io::stdout().lock();
        writeln!(out, "{line}").and_then(|_| out.flush())
    };
    if let Err(e) = delivered {
        render_error(&format!("cannot deliver the ready line ({e}); stopping"));
        session.close().await;
        if let Some(path) = &state_file {
            remove_state_file(path, &line);
        }
        return 1;
    }
    if args.detached_child {
        // the starting process forwards the line, then says so on fd 3
        // (closed unanswered: it could not, or it is gone)
        let mut rx = ack.take().expect("a detached child reads its acknowledgement");
        let acked = async move {
            match rx.wait_for(|v| v.is_some()).await {
                Ok(v) => v.unwrap_or(false),
                Err(_) => false,
            }
        };
        let acked = match select2(acked, stop.recv()).await {
            Either::Left(acked) => acked,
            Either::Right(_) => false,
        };
        if !acked {
            render_error("the starting process did not take the ready line; stopping");
            session.close().await;
            if let Some(path) = &state_file {
                remove_state_file(path, &line);
            }
            return 1;
        }
        if let Some(exit) = exited() {
            // the starting process has a line for a dead VM: it waits for
            // the confirmation below, gets none and fails
            say!("gondolin serve: the VM stopped right after its handoff: {exit}");
            session.close().await;
            if let Some(path) = &state_file {
                remove_state_file(path, &line);
            }
            return 1;
        }
        // the confirmation: the starting process returns 0 on it (a VM that
        // stops from here on is a stop of a running serve)
        let confirmed = {
            let mut out = std::io::stdout().lock();
            out.write_all(b"1").and_then(|()| out.flush())
        };
        if confirmed.is_err() {
            render_error("the starting process did not take the confirmation; stopping");
            session.close().await;
            if let Some(path) = &state_file {
                remove_state_file(path, &line);
            }
            return 1;
        }
        // it has the line and stopped listening
        redirect_fd(0, None);
        redirect_fd(1, None);
        redirect_fd(2, args.log.as_deref());
    }
    say!("gondolin serve: session {} running", session.id);

    let mut state = session.vm.engine.state();
    let stopped = async {
        loop {
            if let Some(exit) = state.borrow().exit.clone() {
                return exit;
            }
            if state.changed().await.is_err() {
                return "session ended".to_string();
            }
        }
    };
    let mut stopped = std::pin::pin!(stopped);
    let code = loop {
        match select2(stopped.as_mut(), select2(stop.recv(), session.snapshotted())).await {
            // a snapshot stops the VM before it writes the disk: wait for it
            Either::Left(_) if session.is_snapshotting() => {
                break wait_snapshot(&session, &mut stop).await;
            }
            Either::Left(exit) => {
                say!("gondolin serve: the VM stopped: {exit}");
                break 1;
            }
            Either::Right(Either::Right(Ok(()))) => {
                say!("gondolin serve: the session was snapshotted");
                break 0;
            }
            // refused before the VM stopped (else the stop ends serve next)
            Either::Right(Either::Right(Err(e))) => {
                say!("gondolin serve: a snapshot failed: {e}");
            }
            // no snapshot is admitted once this stop begins (it would race
            // the stop's own flush)
            Either::Right(Either::Left(sig)) if !session.refuse_snapshots() => {
                say!("gondolin serve: stopping once the snapshot is answered (signal {sig})");
                let code = wait_snapshot(&session, &mut stop).await;
                // refused before the VM stopped: an ordinary stop after all
                if code != 0 && exited().is_none() {
                    session.refuse_snapshots();
                    break if sync_guest(&session).await { 0 } else { 1 };
                }
                break code;
            }
            Either::Right(Either::Left(sig)) => {
                say!("gondolin serve: stopping (signal {sig})");
                break if sync_guest(&session).await { 0 } else { 1 };
            }
        }
    };
    session.close().await;
    if let Some(path) = &state_file {
        remove_state_file(path, &line);
    }
    code
}

/// Waits (bounded) for the snapshot being served to be answered: 0 when it
/// was written (it holds the disk), 1 when it failed. Signals meanwhile do
/// not cut it short (the export may be moving the disk).
async fn wait_snapshot(session: &Session, stop: &mut crate::signals::Receiver) -> i32 {
    let wait = async {
        loop {
            match select2(session.snapshotted(), stop.recv()).await {
                Either::Left(done) => return done,
                Either::Right(sig) => {
                    say!("gondolin serve: signal {sig}: waiting for the snapshot to be answered");
                }
            }
        }
    };
    match tokio::time::timeout(SNAPSHOT_TIMEOUT, wait).await {
        Ok(Ok(())) => {
            say!("gondolin serve: the session was snapshotted");
            0
        }
        Ok(Err(e)) => {
            say!("gondolin serve: the snapshot failed: {e}");
            1
        }
        Err(_) => {
            say!("gondolin serve: the snapshot did not finish");
            1
        }
    }
}

/// Flushes the guest's filesystems before the VM is closed (`vm.close()`
/// just stops the VMM): what the guest wrote reaches the root disk. A
/// private command line (absolute paths, no session environment); `false`
/// when the sync failed or timed out.
async fn sync_guest(session: &Session) -> bool {
    let run = session.vm.run(&crate::vm::GUEST_SYNC);
    match tokio::time::timeout(std::time::Duration::from_millis(STOP_SYNC_TIMEOUT_MS), run).await {
        Ok(Ok(r)) if r.exit_code == 0 => true,
        Ok(Ok(r)) => {
            say!(
                "gondolin serve: guest sync exited with {}: {}",
                r.exit_code,
                String::from_utf8_lossy(&r.stderr).trim()
            );
            false
        }
        Ok(Err(e)) => {
            say!("gondolin serve: guest sync failed: {e}");
            false
        }
        Err(_) => {
            say!("gondolin serve: guest sync timed out");
            false
        }
    }
}

/// `--detach`: runs serve again in a new session (no controlling terminal,
/// its own process group), hands it the configuration and returns once it
/// is ready: its ready line is printed here, and only once that worked the
/// child hears so (fd 3) and stays; otherwise it stops. Until then the
/// child's messages go to `--log` or to a private temporary file (created
/// exclusively, removed as soon as the child has it) and are printed here
/// when it fails to start.
fn detach(args: &ServeArgs, text_doc: &str) -> i32 {
    use std::os::fd::{FromRawFd, IntoRawFd};
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    // a broken configuration fails here, not in the child
    if let Err(e) = parse_config(text_doc, &super::host_env) {
        render_error(&e);
        return 1;
    }
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => {
            render_error(&format!("cannot find this program: {e}"));
            return 1;
        }
    };
    // a file, not a pipe: the child must not fail writing its messages
    // when this process is gone
    let temporary = args.log.is_none();
    let opened = match &args.log {
        Some(log) => {
            let path = std::path::absolute(log).unwrap_or_else(|_| PathBuf::from(log));
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .read(true)
                .open(&path)
                .map(|f| (path, f))
        }
        None => create_temporary_log(),
    };
    let (log_path, mut log) = match opened {
        Ok(opened) => opened,
        Err(e) => {
            render_error(&format!("cannot open the log: {e}"));
            return 1;
        }
    };
    let start = log.metadata().map(|m| m.len()).unwrap_or(0);
    let child_log = match log.try_clone() {
        Ok(f) => f,
        Err(e) => {
            if temporary {
                let _ = std::fs::remove_file(&log_path);
            }
            render_error(&format!("cannot open {}: {e}", log_path.display()));
            return 1;
        }
    };
    // the acknowledgement pipe: the child reads fd 3
    let mut fds = [0i32; 2];
    // SAFETY: pipe(2) fills two descriptors this process then owns; both are
    // close-on-exec, the child gets its end through dup2 below.
    let piped = unsafe {
        libc::pipe(fds.as_mut_ptr()) == 0
            && libc::fcntl(fds[0], libc::F_SETFD, libc::FD_CLOEXEC) == 0
            && libc::fcntl(fds[1], libc::F_SETFD, libc::FD_CLOEXEC) == 0
    };
    if !piped {
        render_error(&format!("cannot start serve: {}", std::io::Error::last_os_error()));
        return 1;
    }
    // SAFETY: both descriptors were just created and are owned here.
    let (ack_read, mut ack_write) =
        unsafe { (std::fs::File::from_raw_fd(fds[0]), std::fs::File::from_raw_fd(fds[1])) };
    let mut cmd = Command::new(exe);
    cmd.arg("serve").arg("--config").arg("-").arg(DETACHED_CHILD_FLAG);
    if let Some(state) = &args.state_file {
        let state = std::path::absolute(state).unwrap_or_else(|_| PathBuf::from(state));
        cmd.arg("--state-file").arg(state);
    }
    if !temporary {
        cmd.arg("--log").arg(&log_path);
    }
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::from(child_log));
    let ack_fd = ack_read.into_raw_fd();
    // SAFETY: setsid and dup2 are async-signal-safe and only affect the child.
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() < 0 || libc::dup2(ack_fd, DETACH_ACK_FD) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let spawned = cmd.spawn();
    // SAFETY: the read end was only lent to the child.
    drop(unsafe { std::fs::File::from_raw_fd(ack_fd) });
    if temporary {
        // read through `log` from here on; nobody else can open it
        let _ = std::fs::remove_file(&log_path);
    }
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => {
            render_error(&format!("cannot start serve: {e}"));
            return 1;
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(text_doc.as_bytes());
    }
    let mut line = Vec::new();
    let mut child_out = child.stdout.take();
    if let Some(out) = child_out.as_mut() {
        let mut byte = [0u8; 1];
        while let Ok(1) = out.read(&mut byte) {
            if byte[0] == b'\n' {
                break;
            }
            line.push(byte[0]);
        }
    }
    let print_messages = |log: &mut std::fs::File| {
        use std::io::Seek;
        let mut messages = String::new();
        if log.seek(std::io::SeekFrom::Start(start)).is_ok() {
            let _ = log.read_to_string(&mut messages);
        }
        let _ = std::io::stderr().write_all(messages.as_bytes());
    };
    if line.is_empty() {
        drop(ack_write);
        let status = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
        print_messages(&mut log);
        render_error("serve failed to start");
        return if status == 0 { 1 } else { status };
    }
    let forwarded = {
        let mut out = std::io::stdout().lock();
        out.write_all(&line).and_then(|()| out.write_all(b"\n")).and_then(|()| out.flush())
    };
    if let Err(e) = forwarded {
        // the child hears nothing and stops
        drop(ack_write);
        let _ = child.wait();
        render_error(&format!("cannot deliver the ready line ({e}); serve stopped"));
        return 1;
    }
    if let Err(e) = ack_write.write_all(b"1") {
        let _ = child.wait();
        print_messages(&mut log);
        render_error(&format!("serve went away after its ready line ({e})"));
        return 1;
    }
    // the child's last word: its VM still ran once it had the
    // acknowledgement (else it stops, and the line printed is void)
    let mut confirmed = [0u8; 1];
    if !child_out.as_mut().is_some_and(|out| matches!(out.read(&mut confirmed), Ok(1))) {
        let _ = child.wait();
        print_messages(&mut log);
        render_error("serve stopped right after its ready line");
        return 1;
    }
    0
}

/// Creates a private temporary file for a detached child's messages:
/// exclusively (an existing file or symlink of that name is refused), mode
/// `0600`, an unpredictable name.
fn create_temporary_log() -> std::io::Result<(PathBuf, std::fs::File)> {
    use std::os::unix::fs::OpenOptionsExt;
    let dir = std::env::temp_dir();
    let mut last = None;
    for _ in 0..16 {
        let id = crate::util::uuid_v4();
        let path = dir.join(format!("gondolin-serve-{}-{id}.log", std::process::id()));
        match std::fs::OpenOptions::new()
            .read(true)
            .append(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)
        {
            Ok(f) => return Ok((path, f)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => last = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("no free name")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_env(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn args() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let a = parse_args(&v(&["--config", "box.json", "--state-file", "s.json", "--detach"]))
            .unwrap();
        assert_eq!(a.config.as_deref(), Some("box.json"));
        assert_eq!(a.state_file.as_deref(), Some("s.json"));
        assert!(a.detach);
        assert!(parse_args(&v(&["--log", "x"])).is_err());
        assert!(parse_args(&v(&["--config"])).is_err());
        assert!(parse_args(&v(&["--bogus"])).is_err());
    }

    #[test]
    fn full_config() {
        let doc = r#"{
            "image": "alpine-base:latest",
            "vmm": "krun",
            "cpus": 4,
            "memory": "2G",
            "rootfs": { "mode": "cow", "size": "4G" },
            "rootDisk": { "path": "/boxes/a/disk.qcow2", "format": "qcow2" },
            "mounts": [
                { "host": "/src", "guest": "/workspace" },
                { "host": "/opt/tool", "guest": "/opt/tool", "readOnly": true }
            ],
            "memoryMounts": ["/scratch"],
            "network": {
                "allowedHosts": ["api.github.com"],
                "secrets": {
                    "GITHUB_TOKEN": { "hosts": ["api.github.com"], "fromEnv": "TOKEN" },
                    "OTHER": { "hosts": ["example.com"], "value": "v" }
                }
            },
            "env": { "FOO": "bar" },
            "label": "box=a"
        }"#;
        let env = |name: &str| (name == "TOKEN").then(|| "t0k".to_string());
        let cfg = parse_config(doc, &env).unwrap();
        let c = &cfg.common;
        assert_eq!(cfg.label.as_deref(), Some("box=a"));
        assert_eq!((c.cpus, c.memory.as_deref()), (Some(4), Some("2G")));
        assert_eq!((c.rootfs_mode.as_deref(), c.rootfs_size.as_deref()), (Some("cow"), Some("4G")));
        let disk = c.root_disk.as_ref().unwrap();
        assert_eq!(
            (disk.path.as_str(), disk.format.as_deref()),
            ("/boxes/a/disk.qcow2", Some("qcow2"))
        );
        assert_eq!(c.mounts.len(), 2);
        assert!(c.mounts[1].readonly && !c.mounts[0].readonly);
        assert_eq!(c.memory_mounts, vec!["/scratch"]);
        assert_eq!(c.allowed_hosts, vec!["api.github.com"]);
        assert!(c.deny_unlisted_hosts && !c.net_disabled);
        assert_eq!(c.secrets[0].value, "t0k");
        assert_eq!(c.secrets[1].name, "OTHER");
        assert_eq!(c.guest_env, vec!["FOO=bar"]);
    }

    /// `tmpfs` as `VMOptions.tmpfs`: the kernel argument `buildTmpfsAppend`
    /// builds (sorted), `none` for `{}`, and absent when not given.
    #[test]
    fn tmpfs() {
        let append = |doc: &str| {
            let cfg = parse_config(doc, &no_env).unwrap();
            cfg.common.tmpfs.as_deref().map(crate::args::tmpfs_append)
        };
        assert_eq!(append("{}"), None);
        assert_eq!(append(r#"{ "tmpfs": {} }"#).as_deref(), Some("gondolin.tmpfs=none"));
        assert_eq!(
            append(r#"{ "tmpfs": { "/var/log": { "size": 1048576 }, "/tmp": { "mode": "1777", "size": "25%" } } }"#)
                .as_deref(),
            Some("gondolin.tmpfs=/tmp:size=25%:mode=1777,/var/log:size=1048576")
        );
        let err = |doc: &str| parse_config(doc, &no_env).unwrap_err();
        assert!(err(r#"{ "tmpfs": { "/tmp/": {} } }"#).contains("normalized"));
        assert!(err(r#"{ "tmpfs": { "/a/../b": {} } }"#).contains("normalized"));
        assert!(err(r#"{ "tmpfs": { "/a b": {} } }"#).contains("cannot pass"));
        assert!(err(r#"{ "tmpfs": { "/proc": {} } }"#).contains("reserved"));
        assert!(err(r#"{ "tmpfs": { "/tmp": { "size": -1 } } }"#).contains("positive"));
        assert!(err(r#"{ "tmpfs": { "/tmp": { "size": 1.5 } } }"#).contains("positive"));
        // whole numbers written as floats are whole (as JavaScript reads them)
        assert_eq!(
            append(r#"{ "tmpfs": { "/tmp": { "size": 1024.0 }, "/b": { "size": 1e3 } } }"#)
                .as_deref(),
            Some("gondolin.tmpfs=/b:size=1000,/tmp:size=1024")
        );
        assert!(err(r#"{ "tmpfs": { "/tmp": { "size": "12x" } } }"#).contains("k/m/g"));
        assert!(err(r#"{ "tmpfs": { "/tmp": { "mode": "999" } } }"#).contains("octal"));
    }

    #[test]
    fn whole_float_cpus_are_whole() {
        assert_eq!(parse_config(r#"{ "cpus": 2.0 }"#, &no_env).unwrap().common.cpus, Some(2));
        assert!(parse_config(r#"{ "cpus": 2.5 }"#, &no_env).is_err());
    }

    #[test]
    fn network_off_and_open() {
        let cfg = parse_config(r#"{ "network": { "enabled": false } }"#, &no_env).unwrap();
        assert!(cfg.common.net_disabled);
        // no allowedHosts: every host (the CLI default)
        let cfg = parse_config(r#"{ "network": {} }"#, &no_env).unwrap();
        assert!(!cfg.common.deny_unlisted_hosts);
        let cfg = parse_config(r#"{ "network": { "allowedHosts": [] } }"#, &no_env).unwrap();
        assert!(cfg.common.deny_unlisted_hosts && cfg.common.allowed_hosts.is_empty());
    }

    #[test]
    fn refusals() {
        let err = |doc: &str| parse_config(doc, &no_env).unwrap_err();
        assert!(err("not json").contains("not JSON"));
        assert!(err(r#"{ "netwrok": {} }"#).contains("config.netwrok"));
        assert!(err(r#"{ "network": { "alowedHosts": [] } }"#).contains("network.alowedHosts"));
        assert!(err(r#"{ "cpus": 0 }"#).contains("cpus"));
        assert!(err(r#"{ "rootDisk": {} }"#).contains("rootDisk.path"));
        assert!(err(r#"{ "mounts": [ { "host": "/a" } ] }"#).contains("mounts[0]"));
        assert!(err(r#"{ "env": ["NOEQUALS"] }"#).contains("env"));
        // the same refusals as the Node CLI's parser (`serve-config.ts`)
        assert!(err(r#"{ "vmm": "QEMU" }"#).contains("vmm must be qemu, krun or firecracker"));
        assert!(err(r#"{ "memory": "lots" }"#).contains("memory must be a size"));
        assert!(err(r#"{ "rootfs": { "mode": "ram" } }"#).contains("cow, readonly or memory"));
        assert!(err(r#"{ "rootfs": { "size": "4 G" } }"#).contains("rootfs.size must be a size"));
        assert!(
            err(r#"{ "rootDisk": { "path": "/x", "format": "vmdk" } }"#).contains("raw or qcow2")
        );
        assert!(err(r#"{ "network": { "dns": "bogus" } }"#).contains("synthetic, trusted or open"));
        assert!(err(r#"{ "network": { "dnsTrustedServers": ["dns.example"] } }"#).contains("IPv4"));
        assert!(
            err(r#"{ "network": { "enabled": false, "allowedHosts": [] } }"#)
                .contains("network.allowedHosts needs the network")
        );
        assert!(
            err(r#"{ "network": { "disableWebSockets": true, "enabled": false } }"#)
                .contains("network.disableWebSockets needs the network")
        );
        assert!(parse_config(r#"{ "memory": "1536M", "vmm": "qemu" }"#, &no_env).is_ok());
        let secret = |s: &str| err(&format!(r#"{{ "network": {{ "secrets": {{ "T": {s} }} }} }}"#));
        assert!(secret(r#"{ "hosts": ["a"] }"#).contains("exactly one"));
        assert!(
            secret(r#"{ "hosts": ["a"], "value": "x", "fromEnv": "Y" }"#).contains("exactly one")
        );
        assert!(secret(r#"{ "value": "x" }"#).contains("hosts"));
        assert!(secret(r#"{ "hosts": ["a"], "fromEnv": "UNSET" }"#).contains("unset variable"));
        assert!(secret(r#"{ "hosts": ["a"], "value": "x", "colour": 1 }"#).contains("colour"));
    }
}
