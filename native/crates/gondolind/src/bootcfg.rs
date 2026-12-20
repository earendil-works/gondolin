//! Guest boot configuration: the sandboxfs mount point and bind list, how they reach the guest (kernel
//! cmdline for old guests, the sandboxfs `mounts` RPC for current ones).

/// Normalized sandboxfs configuration from a client `boot` message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxFsConfig {
    pub fuse_mount: String,
    /// sorted, deduplicated
    pub fuse_binds: Vec<String>,
}

/// Maximum cmdline length in `bytes` up to which legacy `sandboxfs.bind=`
/// entries are still emitted (`LEGACY_CMDLINE_BINDS_MAX_BYTES`).
pub const LEGACY_CMDLINE_BINDS_MAX_BYTES: usize = 1536;

/// `path.posix.normalize`.
pub fn posix_normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|p| *p != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            p => parts.push(p),
        }
    }
    let mut out = parts.join("/");
    if out.is_empty() && !absolute {
        out = ".".into();
    }
    if trailing && !out.is_empty() && out != "." {
        out.push('/');
    } else if trailing && out == "." && !absolute {
        out = "./".into();
    }
    if absolute { format!("/{out}") } else { out }
}

fn normalize_mount_path(value: &str, field: &str) -> Result<String, String> {
    if value.is_empty() {
        return Err(format!("{field} must be a non-empty string"));
    }
    let mut normalized = posix_normalize(value);
    if !normalized.starts_with('/') {
        return Err(format!("{field} must be an absolute path"));
    }
    if normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    if normalized.contains('\0') {
        return Err(format!("{field} contains null bytes"));
    }
    if normalized.contains(['\r', '\n']) {
        return Err(format!("{field} contains newlines"));
    }
    Ok(normalized)
}

/// Raw boot message fields; `None` means absent.
pub enum RawBind<'a> {
    Text(&'a str),
    /// a non-string entry
    Invalid,
}

/// `normalizeSandboxFsConfig`.
pub fn normalize(
    fuse_mount: Option<Result<&str, ()>>,
    fuse_binds: Option<Result<Vec<RawBind<'_>>, ()>>,
) -> Result<SandboxFsConfig, String> {
    let fuse_mount = match fuse_mount {
        None => normalize_mount_path("/data", "fuseMount")?,
        Some(Ok(v)) => normalize_mount_path(v, "fuseMount")?,
        Some(Err(())) => return Err("fuseMount must be a non-empty string".into()),
    };
    let binds = match fuse_binds {
        None => Vec::new(),
        Some(Err(())) => return Err("fuseBinds must be an array of absolute paths".into()),
        Some(Ok(list)) => list,
    };
    let mut out: Vec<String> = Vec::new();
    for entry in binds {
        let normalized = match entry {
            RawBind::Text(t) => normalize_mount_path(t, "fuseBinds")?,
            RawBind::Invalid => return Err("fuseBinds must be a non-empty string".into()),
        };
        if !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    out.sort();
    Ok(SandboxFsConfig { fuse_mount, fuse_binds: out })
}

fn is_internal_bind(bind: &str) -> bool {
    bind == "/etc/gondolin" || bind.starts_with("/etc/gondolin/")
}

fn is_cmdline_safe_bind(bind: &str) -> bool {
    // whitespace splits cmdline arguments and commas split the bind list
    !bind.chars().any(|c| c.is_whitespace() || matches!(c, ',' | '"' | '\''))
}

fn join_cmdline(pieces: &[&str]) -> String {
    pieces.iter().map(|p| p.trim()).filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" ")
}

/// `buildSandboxfsAppend`: the kernel cmdline for a boot configuration.
pub fn sandboxfs_append(base_append: &str, config: &SandboxFsConfig) -> String {
    let mount_arg = format!("sandboxfs.mount={}", config.fuse_mount);
    let base = join_cmdline(&[base_append, &mount_arg]);

    let mut candidates: Vec<&String> =
        config.fuse_binds.iter().filter(|b| is_cmdline_safe_bind(b)).collect();
    candidates.sort_by(|a, b| {
        let (ai, bi) = (is_internal_bind(a), is_internal_bind(b));
        bi.cmp(&ai).then_with(|| a.as_bytes().cmp(b.as_bytes()))
    });

    let prefix = " sandboxfs.bind=";
    let mut length = base.len() + prefix.len();
    let mut binds: Vec<&String> = Vec::new();
    for bind in candidates {
        let extra = bind.len() + usize::from(!binds.is_empty());
        if length + extra > LEGACY_CMDLINE_BINDS_MAX_BYTES {
            continue;
        }
        binds.push(bind);
        length += extra;
    }
    if binds.is_empty() {
        return base;
    }
    // parents have to be bound before their children
    binds.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    let list: Vec<&str> = binds.iter().map(|s| s.as_str()).collect();
    format!("{base}{prefix}{}", list.join(","))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes() {
        assert_eq!(posix_normalize("/a//b/../c/"), "/a/c/");
        assert_eq!(posix_normalize("/.."), "/");
        assert_eq!(posix_normalize("a/../.."), "..");
        let cfg = normalize(
            Some(Ok("/data/")),
            Some(Ok(vec![RawBind::Text("/b"), RawBind::Text("/a/"), RawBind::Text("/b/.")])),
        )
        .unwrap();
        assert_eq!(cfg.fuse_mount, "/data");
        assert_eq!(cfg.fuse_binds, vec!["/a", "/b"]);
        assert_eq!(normalize(None, None).unwrap().fuse_mount, "/data");
        assert_eq!(
            normalize(Some(Ok("rel")), None).unwrap_err(),
            "fuseMount must be an absolute path"
        );
        assert!(normalize(None, Some(Ok(vec![RawBind::Text("/x\ny")]))).is_err());
    }

    #[test]
    fn append_with_binds() {
        let cfg = SandboxFsConfig {
            fuse_mount: "/data".into(),
            fuse_binds: vec!["/etc/gondolin".into(), "/a b".into(), "/work".into()],
        };
        assert_eq!(
            sandboxfs_append("console=ttyAMA0", &cfg),
            "console=ttyAMA0 sandboxfs.mount=/data sandboxfs.bind=/etc/gondolin,/work"
        );
        let none = SandboxFsConfig { fuse_mount: "/".into(), fuse_binds: vec![] };
        assert_eq!(sandboxfs_append(" ", &none), "sandboxfs.mount=/");
    }

    #[test]
    fn append_respects_limit_internal_first() {
        let long = format!("/{}", "x".repeat(1400));
        let cfg = SandboxFsConfig {
            fuse_mount: "/data".into(),
            fuse_binds: vec![long.clone(), "/etc/gondolin".into(), "/zz".into()],
        };
        let out = sandboxfs_append("base", &cfg);
        assert!(out.ends_with("sandboxfs.bind=/etc/gondolin,/zz") || out.contains(&long));
        assert!(out.len() <= LEGACY_CMDLINE_BINDS_MAX_BYTES);
        assert!(out.contains("/etc/gondolin"));
    }
}

/// Longest kernel command line the guest kernels take, in `bytes`
/// (`COMMAND_LINE_SIZE` 2048 on arm64 and x86_64, with its NUL)
pub const MAX_KERNEL_CMDLINE: usize = 2047;

/// What libkrun appends to the command line it is given, in `bytes`
/// (`       tsi_hijack  --` and the like): the line gondolind hands krun
/// must leave room for it
pub const KRUN_CMDLINE_RESERVE: usize = 23;

/// Refuses a kernel command line the guest kernel would cut (it silently
/// drops what does not fit: mounts, tmpfs paths, `ro`); `reserve` is what
/// the VMM adds to the line (in `bytes`).
pub fn check_cmdline(append: &str, reserve: usize) -> Result<(), String> {
    let limit = MAX_KERNEL_CMDLINE - reserve;
    if append.len() > limit {
        let what = if reserve == 0 {
            format!("the kernel's {MAX_KERNEL_CMDLINE}")
        } else {
            format!("{limit} (the kernel's {MAX_KERNEL_CMDLINE} less {reserve} the VMM adds)")
        };
        return Err(format!(
            "the guest kernel command line is {} bytes, more than {what}: use fewer or shorter \
             tmpfs paths and mounts, or a shorter sandbox.append",
            append.len()
        ));
    }
    Ok(())
}

/// The kernel's arguments in `line` as it splits them (`next_arg`: spaces
/// inside double quotes do not split), each with its quotes removed.
fn kernel_args(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut arg = String::new();
    let mut quoted = false;
    let mut started = false;
    for c in line.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                started = true;
            }
            c if c.is_whitespace() && !quoted => {
                if started {
                    out.push(std::mem::take(&mut arg));
                    started = false;
                }
            }
            c => {
                arg.push(c);
                started = true;
            }
        }
    }
    if started {
        out.push(arg);
    }
    out
}

/// `append` with the root mounted read-only: `ro` becomes the first
/// argument and every bare `rw` (or `ro`) before `--` is dropped. A `rw`
/// left anywhere else is refused instead of rewritten: the kernel takes a
/// quoted `"rw"` as `rw` (the last of `ro`/`rw` wins), and QEMU's initramfs
/// reads every whitespace-separated word of the line, also after `--` and
/// inside quoted values, so either could make the root writable again.
pub fn with_root_ro(append: &str) -> Result<String, String> {
    // the words of `append` with their byte ranges; a bare `rw` or `ro`
    // before a bare `--` is cut out, everything else is kept byte for byte
    let mut drop: Vec<(usize, usize)> = Vec::new();
    let mut after_separator = false;
    // inside a double-quoted value (words there are not arguments)
    let mut quoted = false;
    let mut start = None;
    let bytes = append.as_bytes();
    for i in 0..=bytes.len() {
        let space = i == bytes.len() || bytes[i].is_ascii_whitespace();
        match (start, space) {
            (None, false) => start = Some(i),
            (Some(s), true) => {
                start = None;
                let word = &append[s..i];
                let bare = !quoted;
                if word.matches('"').count() % 2 == 1 {
                    quoted = !quoted;
                }
                if bare && word == "--" {
                    after_separator = true;
                }
                if bare && !after_separator && (word == "rw" || word == "ro") {
                    drop.push((s, i));
                }
            }
            _ => {}
        }
    }
    let mut kept = String::with_capacity(append.len());
    let mut at = 0;
    for (s, e) in drop {
        kept.push_str(&append[at..s]);
        at = e;
        // the space after a dropped word goes with it
        if append[at..].starts_with(|c: char| c.is_ascii_whitespace()) {
            at += 1;
        }
    }
    kept.push_str(&append[at..]);
    let kept = kept.trim();
    let line = if kept.is_empty() { "ro".to_string() } else { format!("ro {kept}") };
    // whatever is left is refused, wherever it is: the kernel reads a quoted
    // `"rw"` as `rw` (also after a quoted value holding ` -- `), and QEMU's
    // initramfs reads every whitespace-separated word, also after `--`
    if line.split_whitespace().any(|w| w == "rw") || kernel_args(&line).iter().any(|a| a == "rw") {
        return Err(
            "the root disk is attached read-only for a journal replay, but the kernel command line \
             (sandbox.append) asks for rw in a form gondolind cannot drop (quoted, or after --): \
             remove it"
                .into(),
        );
    }
    // the guest's tmpfs overlay over the root would make it writable again
    if line.split_whitespace().any(|w| w == "gondolin.overlay") {
        return Err(
            "the root disk is attached read-only for a journal replay, but the kernel command line \
             (sandbox.append) asks for gondolin.overlay, a writable layer over it: remove it"
                .into(),
        );
    }
    Ok(line)
}

#[cfg(test)]
mod root_ro_tests {
    use super::*;

    #[test]
    fn ro_is_first_and_rw_is_gone() {
        assert_eq!(
            with_root_ro(
                "console=hvc0 root=/dev/vda rootfstype=ext4 rw init=/init gondolin.tmpfs=/tmp"
            )
            .unwrap(),
            "ro console=hvc0 root=/dev/vda rootfstype=ext4 init=/init gondolin.tmpfs=/tmp"
        );
        // before the separator, so the kernel (and the initramfs) see it
        assert_eq!(
            with_root_ro("console=hvc0 rw init=/init -- log").unwrap(),
            "ro console=hvc0 init=/init -- log"
        );
        assert_eq!(with_root_ro("").unwrap(), "ro");
        // quoted values stay as they are, spaces too
        assert_eq!(
            with_root_ro(r#"console=hvc0 x="a rwx" -- log"#).unwrap(),
            r#"ro console=hvc0 x="a rwx" -- log"#
        );
        assert_eq!(
            with_root_ro(r#"console=hvc0 rw x="a  b""#).unwrap(),
            r#"ro console=hvc0 x="a  b""#
        );
    }

    /// A `rw` the guest would honour but gondolind cannot drop is refused:
    /// after `--` (QEMU's initramfs reads it), quoted (the kernel reads it),
    /// or a word inside a quoted value (the initramfs reads it).
    #[test]
    fn rw_that_cannot_be_dropped_is_refused() {
        for append in [
            "console=ttyAMA0 -- log rw",
            r#"console=hvc0 "rw" init=/init"#,
            r#"console=hvc0 x="1 rw 2""#,
            // a quoted value holding " -- " is no separator
            r#"console=hvc0 rw init=/init x="a -- b" "rw""#,
        ] {
            let err = with_root_ro(append).unwrap_err();
            assert!(err.contains("rw"), "{append}: {err}");
        }
    }

    /// The guest's overlay marker is a writable layer over a view.
    #[test]
    fn the_overlay_marker_is_refused_over_a_view() {
        let err = with_root_ro("console=ttyAMA0 gondolin.overlay").unwrap_err();
        assert!(err.contains("gondolin.overlay"), "{err}");
    }

    #[test]
    fn long_command_lines_are_refused() {
        assert!(check_cmdline(&"x".repeat(MAX_KERNEL_CMDLINE), 0).is_ok());
        // krun: libkrun appends its own arguments
        let limit = MAX_KERNEL_CMDLINE - KRUN_CMDLINE_RESERVE;
        assert!(check_cmdline(&"x".repeat(limit), KRUN_CMDLINE_RESERVE).is_ok());
        let err = check_cmdline(&"x".repeat(limit + 1), KRUN_CMDLINE_RESERVE).unwrap_err();
        assert!(err.contains("the VMM adds"), "{err}");
        let err = check_cmdline(&"x".repeat(MAX_KERNEL_CMDLINE + 1), 0).unwrap_err();
        assert!(err.contains("2048 bytes"), "{err}");
    }
}
