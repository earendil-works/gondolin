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
        "label",
    ];
    for (key, v) in map_entries(&doc, "config", &top)? {
        match key {
            "image" => c.image = Some(text(v, key)?),
            "vmm" => c.vmm = Some(one_of(v, key, &["qemu", "krun", "firecracker"])?),
            "cpus" => {
                let n = v.as_integer().filter(|n| (1..=255).contains(n));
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

    let session = match Session::start(prepared, label).await {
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
        // the starting process has the line and stopped listening
        redirect_fd(0, None);
        redirect_fd(1, None);
        redirect_fd(2, args.log.as_deref());
    }
    eprintln!("gondolin serve: session {} running", session.id);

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
    let code = match select2(stopped, select2(stop.recv(), session.snapshotted())).await {
        // a snapshot stops the VM before it writes the disk: wait for it
        Either::Left(_) | Either::Right(Either::Right(())) if session.is_snapshotting() => {
            wait_snapshot(&session).await
        }
        Either::Right(Either::Right(())) => wait_snapshot(&session).await,
        Either::Left(exit) => {
            eprintln!("gondolin serve: the VM stopped: {exit}");
            1
        }
        Either::Right(Either::Left(sig)) => {
            eprintln!("gondolin serve: stopping (signal {sig})");
            if sync_guest(&session).await { 0 } else { 1 }
        }
    };
    session.close().await;
    if let Some(path) = &state_file {
        remove_state_file(path, &line);
    }
    code
}

/// Waits (bounded) for a snapshot request to be answered; serve then exits
/// 0 like after a stop (the snapshot holds the disk).
async fn wait_snapshot(session: &Session) -> i32 {
    match tokio::time::timeout(SNAPSHOT_TIMEOUT, session.snapshotted()).await {
        Ok(()) => {
            eprintln!("gondolin serve: the session was snapshotted");
            0
        }
        Err(_) => {
            eprintln!("gondolin serve: the snapshot did not finish");
            1
        }
    }
}

/// Flushes the guest's filesystems before the VM is closed (`vm.close()`
/// just stops the VMM): what the guest wrote reaches the root disk. A
/// private command line (absolute paths, no session environment); `false`
/// when the sync failed or timed out.
async fn sync_guest(session: &Session) -> bool {
    let run = session.vm.run(&["/bin/sh", "-c", "/bin/sync && /bin/sync -f /"]);
    match tokio::time::timeout(std::time::Duration::from_millis(STOP_SYNC_TIMEOUT_MS), run).await {
        Ok(Ok(r)) if r.exit_code == 0 => true,
        Ok(Ok(r)) => {
            eprintln!(
                "gondolin serve: guest sync exited with {}: {}",
                r.exit_code,
                String::from_utf8_lossy(&r.stderr).trim()
            );
            false
        }
        Ok(Err(e)) => {
            eprintln!("gondolin serve: guest sync failed: {e}");
            false
        }
        Err(_) => {
            eprintln!("gondolin serve: guest sync timed out");
            false
        }
    }
}

/// `--detach`: runs serve again in a new session (no controlling terminal,
/// its own process group), hands it the configuration and returns once it
/// printed its ready line (printed here too). The child's messages go to
/// `--log` (or to a temporary file); when it fails to start they are
/// printed here.
fn detach(args: &ServeArgs, text_doc: &str) -> i32 {
    use std::io::Seek;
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
    let (log_path, temporary) = match &args.log {
        Some(log) => (std::path::absolute(log).unwrap_or_else(|_| PathBuf::from(log)), false),
        None => {
            (std::env::temp_dir().join(format!("gondolin-serve-{}.log", std::process::id())), true)
        }
    };
    let mut log =
        match std::fs::OpenOptions::new().create(true).append(true).read(true).open(&log_path) {
            Ok(f) => f,
            Err(e) => {
                render_error(&format!("cannot open {}: {e}", log_path.display()));
                return 1;
            }
        };
    let start = log.seek(std::io::SeekFrom::End(0)).unwrap_or(0);
    let child_log = match log.try_clone() {
        Ok(f) => f,
        Err(e) => {
            render_error(&format!("cannot open {}: {e}", log_path.display()));
            return 1;
        }
    };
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
    // SAFETY: setsid is async-signal-safe and only affects the child.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = match cmd.spawn() {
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
    if let Some(mut out) = child.stdout.take() {
        let mut byte = [0u8; 1];
        while let Ok(1) = out.read(&mut byte) {
            if byte[0] == b'\n' {
                break;
            }
            line.push(byte[0]);
        }
    }
    if line.is_empty() {
        let status = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
        let mut messages = String::new();
        if log.seek(std::io::SeekFrom::Start(start)).is_ok() {
            let _ = log.read_to_string(&mut messages);
        }
        let _ = std::io::stderr().write_all(messages.as_bytes());
        if temporary {
            let _ = std::fs::remove_file(&log_path);
        }
        render_error("serve failed to start");
        return if status == 0 { 1 } else { status };
    }
    if temporary {
        // the child points its messages elsewhere after the handoff
        let _ = std::fs::remove_file(&log_path);
    }
    println!("{}", String::from_utf8_lossy(&line));
    0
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
