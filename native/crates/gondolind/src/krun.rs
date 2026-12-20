//! libkrun backend: the
//! `gondolin-krun-runner` helper boots the VM from a JSON config file and,
//! like QEMU, connects to the guest channel sockets.

use std::path::{Path, PathBuf};

use gondolin_proto::session::VmConfig;

use crate::qemu::ChardevPaths;

/// Default kernel cmdline of the krun backend.
pub const DEFAULT_APPEND: &str = "console=hvc0 root=/dev/vda rootfstype=ext4 rw init=/init";

gondolin_wire::wire_encode! {
    /// Runner configuration (`KrunRunnerConfig`), camelCase JSON.
    #[derive(Debug, PartialEq)]
    pub struct RunnerConfig {
        pub kernel_path: String as "kernelPath",
        pub initrd_path: String as "initrdPath",
        pub root_disk_path: Option<String> as "rootDiskPath",
        pub root_disk_format: Option<String> as "rootDiskFormat",
        pub root_disk_read_only: bool as "rootDiskReadOnly",
        pub memory_mib: u64 as "memoryMiB",
        pub cpus: u32,
        pub virtio_socket_path: String as "virtioSocketPath",
        pub virtio_fs_socket_path: String as "virtioFsSocketPath",
        pub virtio_ssh_socket_path: String as "virtioSshSocketPath",
        pub virtio_ingress_socket_path: String as "virtioIngressSocketPath",
        pub append: String,
        pub console: String,
        pub net_socket_path: Option<String> as "netSocketPath",
        pub net_mac: Option<String> as "netMac",
        /// FUSE server socket of a virtio-fs device (runner capability `virtiofs-socket`)
        pub virtio_fs_device_socket_path: Option<String> as "virtioFsDeviceSocketPath",
        pub virtio_fs_device_tag: Option<String> as "virtioFsDeviceTag",
    }
}

/// Runner capability: a virtio-fs device served over a socket
/// (`krun_add_virtiofs_socket`, `host/krun-runner/patches`).
pub const CAP_VIRTIOFS_SOCKET: &str = "virtiofs-socket";

/// Runner capability: the VM never gets libkrun's implicit vsock device,
/// whose TSI would hand the guest unmediated host sockets when no network
/// device is added
pub const CAP_NO_TSI: &str = "no-tsi";

/// Runner argument for the config file of a VM without a network device:
/// runners before `no-tsi` refuse it in their argument parsing, so even a
/// runner swapped for an older one after the capability check cannot boot
/// such a VM with TSI
pub const CONFIG_NO_TSI_ARG: &str = "--config-no-tsi";

/// Runner arguments for `config`: `--config-no-tsi` without a network
/// device, `--config` (understood by every runner) with one.
pub fn runner_args(config: &Path, has_net_device: bool) -> Vec<String> {
    let flag = if has_net_device { "--config" } else { CONFIG_NO_TSI_ARG };
    vec![flag.to_string(), config.display().to_string()]
}

/// Refuses a runner that would give a VM without a network device the
/// host's network: runners before `no-tsi` leave libkrun's implicit vsock
/// with TSI on in that case (with a network device libkrun adds no TSI, so
/// only VMs without one are checked). A probe that failed refuses too, and
/// says so.
pub fn check_network_isolation(
    runner: &str,
    capabilities: &Result<Vec<String>, String>,
) -> Result<(), String> {
    match capabilities {
        Ok(caps) if caps.iter().any(|c| c == CAP_NO_TSI) => Ok(()),
        Ok(_) => Err(format!(
            "{runner} lacks the {CAP_NO_TSI} capability: without a network device its VM would reach \
             the host's network unmediated (libkrun TSI); update the krun runner to match gondolind"
        )),
        Err(e) => Err(format!(
            "could not determine whether {runner} has the {CAP_NO_TSI} capability ({e}); a VM \
             without a network device needs it (libkrun TSI)"
        )),
    }
}

/// Optional features of the runner binary, one per line of
/// `--capabilities` (none for runners without that option). Complete
/// answers are cached in memory per binary (path, size, mtime); a failed
/// probe (timeout, signal, an unexpected exit status) is an error and is
/// not cached, nor is an answer read incompletely (output past the limit,
/// a read error, a process still holding the output after the runner
/// exited), which counts for this start only. Blocking.
pub fn runner_capabilities(runner: &str) -> Result<Vec<String>, String> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    static CACHE: OnceLock<Mutex<HashMap<String, Vec<String>>>> = OnceLock::new();
    let resolved = crate::qemu::which(runner).unwrap_or_else(|| PathBuf::from(runner));
    let meta = std::fs::metadata(&resolved)
        .map_err(|e| format!("cannot run {}: {e}", resolved.display()))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let key = format!("{}|{}|{}", resolved.display(), meta.len(), mtime);
    let cache = CACHE.get_or_init(Default::default);
    if let Some(caps) = cache.lock().unwrap().get(&key) {
        return Ok(caps.clone());
    }
    match probe_capabilities(&resolved, CAPABILITIES_TIMEOUT) {
        Ok(Probed { caps, complete }) => {
            if complete {
                cache.lock().unwrap().insert(key, caps.clone());
            }
            Ok(caps)
        }
        Err(e) => {
            gondolin_log::warn!("{}: {e}", resolved.display());
            Err(e)
        }
    }
}

/// Time a runner gets to answer `--capabilities` (exit and output)
const CAPABILITIES_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
/// Most `--capabilities` output read, in `bytes`
const CAPABILITIES_MAX_BYTES: usize = 64 * 1024;
/// Time the output may still take once the runner exited (a background
/// process it left may hold the pipe open)
const CAPABILITIES_DRAIN: std::time::Duration = std::time::Duration::from_millis(200);

/// The usage line runners before `--capabilities` print for it
const OLD_RUNNER_USAGE: &str = "usage: gondolin-krun-runner --config <path>";

/// A runner's answer to `--capabilities`.
struct Probed {
    caps: Vec<String>,
    /// all of its output was read (else it counts for this start only)
    complete: bool,
}

/// What a reader thread collected from a pipe.
#[derive(Default)]
struct Collected {
    bytes: Vec<u8>,
    /// more than the limit was written
    overflow: bool,
    /// the pipe failed before its end
    failed: bool,
}

/// Reads `pipe` (at most `limit` bytes kept) on a thread; `done` is told
/// at the pipe's end.
fn collect(
    mut pipe: impl std::io::Read + Send + 'static,
    limit: usize,
    done: Option<std::sync::mpsc::Sender<()>>,
) -> std::sync::Arc<std::sync::Mutex<Collected>> {
    let out = std::sync::Arc::new(std::sync::Mutex::new(Collected::default()));
    let shared = out.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let mut out = shared.lock().unwrap();
                    let room = limit.saturating_sub(out.bytes.len());
                    out.overflow |= n > room;
                    out.bytes.extend_from_slice(&buf[..n.min(room)]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => {
                    shared.lock().unwrap().failed = true;
                    break;
                }
            }
        }
        if let Some(done) = done {
            let _ = done.send(());
        }
    });
    out
}

/// Runs `runner --capabilities` in a process group of its own, reading its
/// output while it runs. One deadline covers its exit and its output; the
/// group is killed when the deadline passes or a process of it still holds
/// the output after the runner exited (the runner's own output is all in
/// the pipe by then, but the answer is not cached). Exit status 0 is an
/// answer; runners before `--capabilities` exit 1 with their usage on
/// stderr, which means none; anything else (a signal, another status) is
/// an error.
fn probe_capabilities(runner: &Path, timeout: std::time::Duration) -> Result<Probed, String> {
    use std::os::unix::process::CommandExt;
    let mut child = std::process::Command::new(runner)
        .arg("--capabilities")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("cannot run --capabilities: {e}"))?;
    let pid = child.id() as i32;
    // the group is signalled only while the runner is not reaped: its pid,
    // and so the group's number, cannot name another process before
    let kill_group = || {
        // SAFETY: signals the probe's own process group
        unsafe { libc::kill(-pid, libc::SIGKILL) };
    };
    // both streams report their end on one channel (a process the runner
    // left may hold either)
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let stdout =
        child.stdout.take().map(|p| collect(p, CAPABILITIES_MAX_BYTES, Some(done_tx.clone())));
    let stderr = child.stderr.take().map(|p| collect(p, 4096, Some(done_tx)));
    let streams = usize::from(stdout.is_some()) + usize::from(stderr.is_some());
    let deadline = std::time::Instant::now() + timeout;
    // waits for the runner's exit without reaping it (`WNOWAIT`)
    let exited = || -> Result<bool, std::io::Error> {
        // SAFETY: waitid on our own child with a zeroed siginfo to fill
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if rc != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: filled in by waitid (zero when the child still runs)
        Ok(unsafe { info.si_pid() } != 0)
    };
    loop {
        match exited() {
            Ok(true) => break,
            Ok(false) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Ok(false) => {
                kill_group();
                let _ = child.wait();
                return Err(format!("--capabilities took longer than {}s", timeout.as_secs()));
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => {
                kill_group();
                let _ = child.wait();
                return Err(format!("--capabilities failed: {e}"));
            }
        }
    }
    let drain_until = std::time::Instant::now()
        + deadline.saturating_duration_since(std::time::Instant::now()).min(CAPABILITIES_DRAIN);
    let mut complete = true;
    for _ in 0..streams {
        let left = drain_until.saturating_duration_since(std::time::Instant::now());
        if done_rx.recv_timeout(left).is_err() {
            // something the runner started still holds its stdout or
            // stderr: what it printed is in the pipes; its group goes (the
            // runner is a zombie until reaped below, so the group's number
            // is still ours)
            kill_group();
            complete = false;
            break;
        }
    }
    let status = child.wait().map_err(|e| format!("--capabilities failed: {e}"))?;
    let (out, overflow, failed) = match &stdout {
        Some(o) => {
            let o = o.lock().unwrap();
            (String::from_utf8_lossy(&o.bytes).into_owned(), o.overflow, o.failed)
        }
        None => (String::new(), false, true),
    };
    complete &= !overflow && !failed;
    // a runner before `--capabilities` starts its stderr with its own usage
    // line (Zig's error name may follow)
    let usage_only = stderr.as_ref().is_some_and(|e| {
        let e = e.lock().unwrap();
        !e.failed
            && String::from_utf8_lossy(&e.bytes).lines().next().map(str::trim_end)
                == Some(OLD_RUNNER_USAGE)
    });
    match status.code() {
        Some(0) => Ok(Probed { caps: parse_capabilities(&out), complete }),
        Some(1) if usage_only && complete => Ok(Probed { caps: Vec::new(), complete }),
        Some(code) => Err(format!("--capabilities exited with status {code}")),
        None => {
            use std::os::unix::process::ExitStatusExt;
            let signal = status.signal().unwrap_or(0);
            Err(format!("--capabilities was ended by signal {signal}"))
        }
    }
}

fn parse_capabilities(text: &str) -> Vec<String> {
    text.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect()
}

/// A virtio-fs device served by the daemon over a socket.
pub struct VirtioFsDevice<'a> {
    pub socket: &'a str,
    pub tag: &'a str,
}

/// `parseMemoryToMiB`: qemu-style sizes (`512`, `512M`, `1G`, ...) in MiB.
pub fn parse_memory_mib(value: &str) -> Result<u64, String> {
    let trimmed = value.trim();
    let invalid = || format!("invalid vm memory value for krun backend: {value:?}");
    let (digits, unit) = match trimmed.char_indices().find(|(_, c)| !c.is_ascii_digit()) {
        Some((i, _)) => trimmed.split_at(i),
        None => (trimmed, ""),
    };
    if digits.is_empty() || unit.len() > 1 {
        return Err(invalid());
    }
    let amount: u128 = digits.parse().map_err(|_| invalid())?;
    let mult: u128 = match unit.to_ascii_uppercase().as_str() {
        "K" => 1024,
        "" | "M" => 1024 * 1024,
        "G" => 1024 * 1024 * 1024,
        "T" => 1024 * 1024 * 1024 * 1024,
        _ => return Err(invalid()),
    };
    let mib = (amount * mult).div_ceil(1024 * 1024).max(1);
    if mib > u128::from(u32::MAX) {
        return Err(format!("vm memory is too large for krun backend: {value}"));
    }
    Ok(mib as u64)
}

/// The runner binary: `vm.krun_runner_path`, else `gondolin-krun-runner` from `PATH`.
pub fn runner_path(vm: &VmConfig) -> String {
    vm.krun_runner_path
        .clone()
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| "gondolin-krun-runner".into())
}

/// Checks the parts of the configuration the runner needs.
pub fn validate(vm: &VmConfig) -> Result<(), String> {
    if vm.cpus < 1 || vm.cpus > 255 {
        return Err(format!("invalid vm cpu count for krun backend: {}", vm.cpus));
    }
    parse_memory_mib(&vm.memory)?;
    if vm.idle_pause_ms.is_some_and(|ms| ms > 0) {
        return Err("vm.idle_pause_ms is only supported with vmm=qemu".into());
    }
    Ok(())
}

/// A valid empty initrd (`createEmptyInitrd`): libkrun cannot place a 0-byte
/// initrd.
pub fn empty_initrd() -> Vec<u8> {
    let name = "TRAILER!!!\0";
    let fields = [0u32, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, name.len() as u32, 0];
    let mut header = String::from("070701");
    for f in fields {
        header.push_str(&format!("{f:08x}"));
    }
    let mut out = vec![0u8; 512];
    let bytes = format!("{header}{name}");
    out[..bytes.len()].copy_from_slice(bytes.as_bytes());
    out
}

/// `resolveUsableKrunInitrd`: a missing (empty path) or empty initrd file is replaced by a generated
/// one in `dir`.
pub fn usable_initrd(initrd: &str, dir: &Path) -> Result<String, String> {
    if !initrd.is_empty() {
        match std::fs::metadata(initrd) {
            Ok(meta) if meta.len() == 0 => {}
            _ => return Ok(initrd.to_string()),
        }
    }
    let path: PathBuf = dir.join("krun-empty-initrd.cpio");
    std::fs::write(&path, empty_initrd())
        .map_err(|e| format!("failed to create default krun initrd at {}: {e}", path.display()))?;
    Ok(path.display().to_string())
}

/// Builds the runner configuration (`buildRunnerConfig`).
pub fn runner_config(
    vm: &VmConfig,
    append: &str,
    chardevs: &ChardevPaths,
    net_socket: Option<&str>,
    virtio_fs: Option<VirtioFsDevice<'_>>,
    scratch_dir: &Path,
) -> Result<RunnerConfig, String> {
    validate(vm)?;
    Ok(RunnerConfig {
        kernel_path: vm.kernel_path.clone(),
        initrd_path: usable_initrd(&vm.initrd_path, scratch_dir)?,
        root_disk_path: vm.root_disk.as_ref().map(|d| d.path.clone()),
        root_disk_format: vm.root_disk.as_ref().map(|d| d.format.clone()),
        root_disk_read_only: vm.root_disk.as_ref().is_some_and(|d| d.read_only),
        memory_mib: parse_memory_mib(&vm.memory)?,
        cpus: vm.cpus,
        virtio_socket_path: chardevs.control.display().to_string(),
        virtio_fs_socket_path: chardevs.fs.display().to_string(),
        virtio_ssh_socket_path: chardevs.ssh.display().to_string(),
        virtio_ingress_socket_path: chardevs.ingress.display().to_string(),
        append: append.to_string(),
        console: vm.console.clone().unwrap_or_else(|| "none".into()),
        net_socket_path: net_socket.map(str::to_string),
        net_mac: vm.mac.clone(),
        virtio_fs_device_socket_path: virtio_fs.as_ref().map(|d| d.socket.to_string()),
        virtio_fs_device_tag: virtio_fs.map(|d| d.tag.to_string()),
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn memory() {
        assert_eq!(parse_memory_mib("1G").unwrap(), 1024);
        assert_eq!(parse_memory_mib("512").unwrap(), 512);
        assert_eq!(parse_memory_mib("1k").unwrap(), 1);
        assert_eq!(parse_memory_mib(" 2048M ").unwrap(), 2048);
        assert!(parse_memory_mib("1GB").is_err());
        assert!(parse_memory_mib("x").is_err());
        assert!(parse_memory_mib("8192T").is_err());
    }

    #[test]
    fn capabilities() {
        assert_eq!(
            parse_capabilities("virtiofs-socket\n\n other \n"),
            vec!["virtiofs-socket", "other"]
        );
        assert!(runner_capabilities("/nonexistent/gondolin-krun-runner").is_err());
    }

    /// A script in `dir`, written by a child process: a file open for
    /// writing cannot be executed (ETXTBSY), and a descriptor of this
    /// process would be inherited by every child another test thread forks
    /// meanwhile, keeping it open past our own close.
    pub(crate) fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::io::Write;
        let path = dir.join(name);
        let mut sh = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(r#"cat > "$1.tmp" && chmod 755 "$1.tmp" && mv "$1.tmp" "$1""#)
            .arg("sh")
            .arg(&path)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        sh.stdin.take().unwrap().write_all(format!("#!/bin/sh\n{body}").as_bytes()).unwrap();
        assert!(sh.wait().unwrap().success());
        path
    }

    #[test]
    fn capability_probe_is_bounded() {
        let dir = std::env::temp_dir().join(format!("gondolind-krun-caps-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let slow = write_script(&dir, "slow-runner", "sleep 30\n");
        let fine = write_script(&dir, "runner", "echo virtiofs-socket\necho no-tsi\n");
        // runners before `--capabilities` (0.1): their usage, status 1
        let old = write_script(
            &dir,
            "old-runner",
            "echo 'usage: gondolin-krun-runner --config <path>' >&2\nexit 1\n",
        );
        // answers and exits, but a process it left holds the output open
        let lingering = write_script(
            &dir,
            "lingering-runner",
            &format!(
                "sleep 30 &\necho $! > {}/lingering.pid\necho no-tsi\nexit 0\n",
                dir.display()
            ),
        );
        let temporary = write_script(&dir, "tempfail-runner", "echo no-tsi\nexit 75\n");
        // status 1 with something else on stderr is no old runner
        let busy = write_script(
            &dir,
            "busy-runner",
            "echo 'temporary failure: too busy. CPU usage: 97%' >&2\nexit 1\n",
        );
        // a process it left holds only its stderr
        let stderr_held = write_script(
            &dir,
            "stderr-held-runner",
            &format!(
                "sleep 30 >/dev/null &\necho $! > {}/stderr-held.pid\necho no-tsi\nexit 0\n",
                dir.display()
            ),
        );
        let killed = write_script(&dir, "killed-runner", "kill -TERM $$\n");
        let big = write_script(
            &dir,
            "big-runner",
            "head -c 300000 /dev/zero | tr '\\000' x\necho\necho no-tsi\n",
        );
        let started = std::time::Instant::now();
        let err = probe_capabilities(&slow, std::time::Duration::from_millis(200)).err().unwrap();
        assert!(err.contains("longer than"), "{err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        let ok = probe_capabilities(&fine, CAPABILITIES_TIMEOUT).unwrap();
        assert_eq!(ok.caps, vec!["virtiofs-socket", "no-tsi"]);
        assert!(ok.complete);
        let old = probe_capabilities(&old, CAPABILITIES_TIMEOUT).unwrap();
        assert!(old.caps.is_empty() && old.complete, "an old runner's answer: none");
        let started = std::time::Instant::now();
        let held = probe_capabilities(&lingering, CAPABILITIES_TIMEOUT).unwrap();
        assert_eq!(held.caps, vec!["no-tsi"]);
        assert!(!held.complete, "not cached: output still held");
        assert!(started.elapsed() < std::time::Duration::from_secs(2), "{:?}", started.elapsed());
        // the process it left (in its group) is gone
        let left: i32 =
            std::fs::read_to_string(dir.join("lingering.pid")).unwrap().trim().parse().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        // SAFETY: probing a pid; it was ours and is reaped by init when gone
        assert_ne!(unsafe { libc::kill(left, 0) }, 0, "the lingering child was killed");
        // failures are errors (not "none"), so they are never cached
        let err = probe_capabilities(&busy, CAPABILITIES_TIMEOUT).err().unwrap();
        assert!(err.contains("status 1"), "{err}");
        let started = std::time::Instant::now();
        let held = probe_capabilities(&stderr_held, CAPABILITIES_TIMEOUT).unwrap();
        assert!(!held.complete, "not cached: stderr still held");
        assert!(started.elapsed() < std::time::Duration::from_secs(2), "{:?}", started.elapsed());
        let left: i32 =
            std::fs::read_to_string(dir.join("stderr-held.pid")).unwrap().trim().parse().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        // SAFETY: probing a pid that was ours
        assert_ne!(unsafe { libc::kill(left, 0) }, 0, "the stderr holder was killed");
        let err = probe_capabilities(&temporary, CAPABILITIES_TIMEOUT).err().unwrap();
        assert!(err.contains("status 75"), "{err}");
        let err = probe_capabilities(&killed, CAPABILITIES_TIMEOUT).err().unwrap();
        assert!(err.contains("signal 15"), "{err}");
        let big = probe_capabilities(&big, CAPABILITIES_TIMEOUT).unwrap();
        assert!(!big.complete, "past the limit: not cached");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_network_boots_use_the_argument_old_runners_refuse() {
        let p = Path::new("/s/krun-1.json");
        assert_eq!(runner_args(p, false), vec!["--config-no-tsi", "/s/krun-1.json"]);
        assert_eq!(runner_args(p, true), vec!["--config", "/s/krun-1.json"]);
    }

    /// Only complete answers are remembered: a failed probe and one read
    /// incompletely are asked again next time.
    #[test]
    fn only_complete_answers_are_cached() {
        let dir = std::env::temp_dir().join(format!("gondolind-krun-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let count = dir.join("count");
        let runner = write_script(
            &dir,
            "runner",
            &format!(
                "n=$(cat {c} 2>/dev/null || echo 0); n=$((n+1)); echo $n > {c}\n\
                 case $n in 1) exit 75;; 2) sleep 5 & echo no-tsi;; *) echo answer-$n;; esac\n",
                c = count.display()
            ),
        );
        let runner = runner.to_str().unwrap();
        assert!(runner_capabilities(runner).is_err());
        assert_eq!(runner_capabilities(runner).unwrap(), vec!["no-tsi"]);
        assert_eq!(runner_capabilities(runner).unwrap(), vec!["answer-3"]);
        assert_eq!(runner_capabilities(runner).unwrap(), vec!["answer-3"], "cached");
        assert_eq!(std::fs::read_to_string(&count).unwrap().trim(), "3");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn network_isolation() {
        let caps = |c: &[&str]| Ok(c.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        let err = check_network_isolation("runner", &caps(&["virtiofs-socket"])).unwrap_err();
        assert!(err.contains("lacks the no-tsi capability"), "{err}");
        assert!(check_network_isolation("runner", &caps(&[])).is_err());
        assert!(check_network_isolation("runner", &caps(&["virtiofs-socket", "no-tsi"])).is_ok());
        // a failed probe refuses, and says why
        let err =
            check_network_isolation("runner", &Err("took longer than 5s".into())).unwrap_err();
        assert!(err.contains("could not determine") && err.contains("5s"), "{err}");
    }

    #[test]
    fn empty_initrd_layout() {
        let data = empty_initrd();
        assert_eq!(data.len(), 512);
        assert!(data.starts_with(b"070701"));
        assert_eq!(&data[110..121], b"TRAILER!!!\0");
    }
}
