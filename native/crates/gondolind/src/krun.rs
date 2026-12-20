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
/// `--capabilities` (none for runners without that option). Answers are
/// cached in memory per binary (path, size, mtime); a failed probe is not
/// (it says nothing lasting about the binary). Blocking.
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
        Ok(caps) => {
            cache.lock().unwrap().insert(key, caps.clone());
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

/// Runs `runner --capabilities` in a process group of its own, reading its
/// output while it runs. One deadline covers its exit and its output; the
/// group is killed when the deadline passes or a process of it still holds
/// the output after the runner exited.
fn probe_capabilities(runner: &Path, timeout: std::time::Duration) -> Result<Vec<String>, String> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    use std::sync::{Arc, Mutex};
    let mut child = std::process::Command::new(runner)
        .arg("--capabilities")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("cannot run --capabilities: {e}"))?;
    let pgid = child.id() as i32;
    let kill_group = || {
        // SAFETY: signals the probe's own process group
        unsafe { libc::kill(-pgid, libc::SIGKILL) };
    };
    let output = Arc::new(Mutex::new(Vec::new()));
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    if let Some(mut stdout) = child.stdout.take() {
        let output = output.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let mut out = output.lock().unwrap();
                        let room = CAPABILITIES_MAX_BYTES.saturating_sub(out.len());
                        out.extend_from_slice(&buf[..n.min(room)]);
                    }
                }
            }
            let _ = done_tx.send(());
        });
    }
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Ok(None) => {
                kill_group();
                let _ = child.wait();
                return Err(format!("--capabilities took longer than {}s", timeout.as_secs()));
            }
            Err(e) => {
                kill_group();
                return Err(format!("--capabilities failed: {e}"));
            }
        }
    };
    let drain =
        deadline.saturating_duration_since(std::time::Instant::now()).min(CAPABILITIES_DRAIN);
    if done_rx.recv_timeout(drain).is_err() {
        // something the runner started still holds its output: what it
        // printed is all there is
        kill_group();
    }
    if !status.success() {
        // runners before `--capabilities` exit with their usage
        return Ok(Vec::new());
    }
    let out = output.lock().unwrap();
    Ok(parse_capabilities(&String::from_utf8_lossy(&out)))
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

    /// A script in `dir`, written under another name and renamed: a file
    /// still open for writing cannot be executed (ETXTBSY when another test
    /// thread forks meanwhile)
    pub(crate) fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let tmp = dir.join(format!(".{name}.tmp"));
        std::fs::write(&tmp, format!("#!/bin/sh\n{body}")).unwrap();
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = dir.join(name);
        std::fs::rename(&tmp, &path).unwrap();
        path
    }

    #[test]
    fn capability_probe_is_bounded() {
        let dir = std::env::temp_dir().join(format!("gondolind-krun-caps-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let slow = write_script(&dir, "slow-runner", "sleep 30\n");
        let fine = write_script(&dir, "runner", "echo virtiofs-socket\necho no-tsi\n");
        let old = write_script(&dir, "old-runner", "echo usage >&2\nexit 1\n");
        // answers and exits, but a process it left holds the output open
        let lingering = write_script(&dir, "lingering-runner", "sleep 30 &\necho no-tsi\nexit 0\n");
        let started = std::time::Instant::now();
        let err = probe_capabilities(&slow, std::time::Duration::from_millis(200)).unwrap_err();
        assert!(err.contains("longer than"), "{err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        assert_eq!(
            probe_capabilities(&fine, CAPABILITIES_TIMEOUT).unwrap(),
            vec!["virtiofs-socket", "no-tsi"]
        );
        assert!(probe_capabilities(&old, CAPABILITIES_TIMEOUT).unwrap().is_empty());
        let started = std::time::Instant::now();
        assert_eq!(probe_capabilities(&lingering, CAPABILITIES_TIMEOUT).unwrap(), vec!["no-tsi"]);
        assert!(started.elapsed() < std::time::Duration::from_secs(2), "{:?}", started.elapsed());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_network_boots_use_the_argument_old_runners_refuse() {
        let p = Path::new("/s/krun-1.json");
        assert_eq!(runner_args(p, false), vec!["--config-no-tsi", "/s/krun-1.json"]);
        assert_eq!(runner_args(p, true), vec!["--config", "/s/krun-1.json"]);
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
