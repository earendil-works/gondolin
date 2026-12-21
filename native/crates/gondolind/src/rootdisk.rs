//! Root disk preparation for every session (local and remote, the SDK and
//! the static CLI): the rootfs modes of `VM` (`host/src/vm/core.ts`) on
//! `gondolin-qcow2`, so no controller needs `qemu-img`.

use std::path::{Path, PathBuf};

use gondolin_proto::session::{RootDisk, VmConfig};
use gondolin_qcow2::{self as qcow2, Format};

/// `inferDiskFormatFromPath`.
pub fn infer_format(path: &str) -> &'static str {
    Format::from_path(path).name()
}

/// The writable qcow2 root disk a checkpoint export reads: the overlay
/// [`prepare`] created, or the controller's own qcow2 disk (no mode).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Overlay {
    pub path: PathBuf,
    /// what a checkpoint export collapses the disk's backing chain onto
    /// ([`collapse_onto`]): `root_disk.path` and format (in `checkpoint`
    /// mode the rootfs below the imported checkpoint); `None` for the
    /// controller's own disk: the bottom of its chain
    pub base: Option<(PathBuf, Format)>,
}

/// Whether two paths name the same file (canonical paths: a file that does
/// not exist by its canonical parent and its name; literally when not even
/// the parent resolves).
pub fn same_file(a: &Path, b: &Path) -> bool {
    match (resolved(a), resolved(b)) {
        (Some(a), Some(b)) => a == b,
        _ => a == b,
    }
}

fn resolved(p: &Path) -> Option<PathBuf> {
    if let Ok(c) = std::fs::canonicalize(p) {
        return Some(c);
    }
    let name = p.file_name()?;
    if name == ".." || name == "." {
        return None;
    }
    Some(std::fs::canonicalize(p.parent()?).ok()?.join(name))
}

/// Refuses a checkpoint destination that is the root disk of a running VM
/// (its lock file beside it is held), unless it is this session's own disk
/// (`own`: a checkpoint onto the disk's own name). Holding no reservation,
/// this does not cover a VM that takes the file after the check.
pub fn destination_in_use(dest: &Path, own: Option<&DiskLock>) -> Result<(), String> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let Ok(meta) = std::fs::metadata(dest) else { return Ok(()) };
    if !meta.is_file() || own.is_some_and(|l| l.identity == (meta.dev(), meta.ino())) {
        return Ok(());
    }
    let Ok(real) = std::fs::canonicalize(dest) else { return Ok(()) };
    let lock_path =
        real.with_file_name(format!(".gondolin-disk-{}-{}.lock", meta.dev(), meta.ino()));
    let Ok(file) =
        std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&lock_path)
    else {
        return Ok(());
    };
    // SAFETY: flock on a descriptor this function owns (closed on return,
    // which releases a lock taken here).
    let free = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0;
    if free {
        return Ok(());
    }
    Err(format!(
        "cannot checkpoint: {} is the root disk of a running VM (choose another destination)",
        dest.display()
    ))
}

/// Collapses the backing chain of `overlay` onto `base` when its backing
/// file is something else (a resumed checkpoint), like the SDK's checkpoint
/// (`qemu-img rebase` in safe mode): clusters only the dropped layers have
/// are copied into the overlay. Returns whether it rebased.
pub fn collapse_onto(overlay: &Path, base: &Path, format: Format) -> Result<bool, String> {
    match qcow2::backing_path(overlay)? {
        Some(backing) if !same_file(&backing, base) => {
            qcow2::rebase(overlay, base, format)?;
            Ok(true)
        }
        // the same file under another name (e.g. a symlinked image directory)
        Some(backing) if !same_name(&backing, base) => {
            set_backing_name(overlay, base, format)?;
            Ok(false)
        }
        _ => Ok(false),
    }
}

/// Whether two paths are the same absolute name (no symlinks resolved).
fn same_name(a: &Path, b: &Path) -> bool {
    match (std::path::absolute(a), std::path::absolute(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

fn set_backing_name(disk: &Path, backing: &Path, format: Format) -> Result<(), String> {
    let name = backing.to_str().ok_or("backing file path is not UTF-8")?;
    Ok(qcow2::set_backing(disk, Some((name, format)))?)
}

fn refuse_backing_targets(
    chain: &[PathBuf],
    dest: &Path,
    replaces: Option<&Path>,
) -> Result<(), String> {
    for target in std::iter::once(dest).chain(replaces) {
        if chain.iter().any(|b| same_file(b, target)) {
            return Err(format!(
                "cannot checkpoint: the root disk is backed by {} (the checkpoint's destination), which the checkpoint would replace",
                target.display()
            ));
        }
    }
    Ok(())
}

impl Overlay {
    /// Collapses the disk's chain onto its base (see [`Overlay::base`]).
    /// A disk whose chain does not contain the base (an overlay on a
    /// standalone checkpoint, the controller's own disk) is collapsed onto
    /// the bottom of its chain when that is a raw file, else flattened into
    /// a standalone image.
    pub fn collapse(&self) -> Result<bool, String> {
        let chain = qcow2::backing_chain(&self.path)?;
        if let Some((base, format)) = &self.base
            && let Ok(canon) = std::fs::canonicalize(base)
            && chain.iter().any(|(p, _)| *p == canon)
        {
            return collapse_onto(&self.path, base, *format);
        }
        match chain.last() {
            None => Ok(false),
            Some((bottom, Format::Raw)) => collapse_onto(&self.path, bottom, Format::Raw),
            Some((_, Format::Qcow2)) => {
                qcow2::flatten(&self.path)?;
                Ok(true)
            }
        }
    }

    /// The backing files the disk keeps once collapsed ([`Overlay::collapse`]
    /// would keep them), without collapsing.
    fn collapsed_chain(&self) -> Result<Vec<PathBuf>, String> {
        let chain = qcow2::backing_chain(&self.path)?;
        if let Some((base, _)) = &self.base
            && let Ok(canon) = std::fs::canonicalize(base)
            && let Some(at) = chain.iter().position(|(p, _)| *p == canon)
        {
            return Ok(chain[at..].iter().map(|(p, _)| p.clone()).collect());
        }
        Ok(match chain.last() {
            Some((bottom, Format::Raw)) => vec![bottom.clone()],
            _ => Vec::new(),
        })
    }

    /// Refuses a checkpoint destination `dest` (or `replaces`, the file it
    /// is then moved onto) that the collapsed disk is backed by: the export
    /// would replace its own backing file. Before the VM is stopped, so a
    /// mistaken destination keeps it running.
    pub fn check_destination(&self, dest: &Path, replaces: Option<&Path>) -> Result<(), String> {
        refuse_backing_targets(&self.collapsed_chain()?, dest, replaces)
    }

    /// Collapses the chain and moves the disk to `dest`, replacing it
    /// atomically (a rename; across filesystems a copy to a temporary file
    /// next to `dest`, synced, then renamed): a local checkpoint export.
    /// `dest` may be the checkpoint the session was resumed from. `replaces`
    /// names the file a caller moves `dest` onto afterwards (a temporary
    /// `dest`): neither may be a file the collapsed disk is backed by.
    /// Returns the size in `bytes`.
    pub fn export_to(&self, dest: &Path, replaces: Option<&Path>) -> Result<u64, String> {
        self.collapse()?;
        // a relative backing name would mean another file next to `dest`
        let relative = qcow2::read_header(&self.path)?
            .backing_file
            .is_some_and(|name| !Path::new(&name).is_absolute());
        if relative && let Some((backing, format)) = qcow2::backing_chain(&self.path)?.first() {
            set_backing_name(&self.path, backing, *format)?;
        }
        // the directory first: a path through it (`new/../x`) resolves only
        // once it exists
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let chain: Vec<PathBuf> =
            qcow2::backing_chain(&self.path)?.into_iter().map(|(p, _)| p).collect();
        refuse_backing_targets(&chain, dest, replaces)?;
        std::fs::File::open(&self.path)
            .and_then(|f| f.sync_all())
            .map_err(|e| format!("cannot sync {}: {e}", self.path.display()))?;
        if std::fs::rename(&self.path, dest).is_err() {
            replace_by_copy(&self.path, dest)?;
            let _ = std::fs::remove_file(&self.path);
        }
        if let Some(parent) = dest.parent() {
            sync_dir(parent);
        }
        std::fs::metadata(dest).map(|m| m.len()).map_err(|e| e.to_string())
    }
}

/// Whether `path` is a block device (the only special file allowed, as the
/// controller's own raw root disk).
fn is_block_device(path: &Path) -> bool {
    use std::os::unix::fs::FileTypeExt;
    std::fs::metadata(path).is_ok_and(|m| m.file_type().is_block_device())
}

/// Size of a block device in `bytes`.
fn block_device_size(path: &Path) -> Result<u64, String> {
    let err = |e: std::io::Error| {
        format!("rootfs.size: cannot determine the size of block device {}: {e}", path.display())
    };
    #[cfg(target_os = "macos")]
    {
        let f = std::fs::File::open(path).map_err(err)?;
        use std::os::fd::AsRawFd;
        // <sys/disk.h>: DKIOCGETBLOCKSIZE, DKIOCGETBLOCKCOUNT
        const DKIOCGETBLOCKSIZE: libc::c_ulong = 0x4004_6418;
        const DKIOCGETBLOCKCOUNT: libc::c_ulong = 0x4008_6419;
        let mut block: u32 = 0;
        let mut count: u64 = 0;
        // SAFETY: valid fd, out-pointers sized per the ioctl definitions.
        let ok = unsafe {
            libc::ioctl(f.as_raw_fd(), DKIOCGETBLOCKSIZE, &mut block) == 0
                && libc::ioctl(f.as_raw_fd(), DKIOCGETBLOCKCOUNT, &mut count) == 0
        };
        if ok {
            return Ok(u64::from(block) * count);
        }
        Err(err(std::io::Error::last_os_error()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        use std::io::{Seek, SeekFrom};
        let mut f = std::fs::File::open(path).map_err(err)?;
        f.seek(SeekFrom::End(0)).map_err(err)
    }
}

/// Best-effort fsync of a directory, so a rename in it survives a crash.
fn sync_dir(dir: &Path) {
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
}

/// Replaces `dest` with a copy of `src` without ever leaving a partial `dest`.
fn replace_by_copy(src: &Path, dest: &Path) -> Result<(), String> {
    let name = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dest.with_file_name(format!(".{name}.partial-{}", std::process::id()));
    let res = (|| {
        std::fs::copy(src, &tmp)?;
        std::fs::File::open(&tmp)?.sync_all()?;
        std::fs::rename(&tmp, dest)
    })();
    res.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("cannot write {}: {e}", dest.display())
    })
}

/// Why a prepared root disk cannot be exported for a checkpoint (the SDK's
/// messages), `None` when it can.
pub fn export_blocker(disk: Option<&RootDisk>) -> Option<String> {
    let Some(disk) = disk else { return Some("vm has no root disk".into()) };
    if disk.snapshot {
        Some("cannot checkpoint: root disk is running in ephemeral snapshot mode".into())
    } else if disk.format != "qcow2" {
        Some(format!("cannot checkpoint: root disk must be qcow2 (got {})", disk.format))
    } else if disk.read_only {
        Some("cannot checkpoint: root disk is read-only".into())
    } else {
        None
    }
}

/// Points an imported checkpoint at this machine's rootfs (in place, metadata
/// only; `VmCheckpoint.resume`): its backing file names the machine and image
/// directory it was created with. A checkpoint without a backing file is
/// standalone and stays as it is.
///
/// The checkpoint is untrusted (uploaded, or a file of unknown origin): its
/// header must be safe to hand to the VMM ([`qcow2::check_attachable_features`]:
/// no external data file, encryption, unknown features), and afterwards its
/// backing chain must be exactly the rootfs and the rootfs's own chain, so
/// nothing in the header can make the VMM open another host file.
fn rebase_checkpoint(checkpoint: &Path, rootfs: &Path, format: Format) -> Result<(), String> {
    let header = qcow2::read_header(checkpoint)?;
    qcow2::check_attachable_features(&header)
        .map_err(|e| format!("cannot resume checkpoint {}: {e}", checkpoint.display()))?;
    let rootfs_chain = qcow2::validate_chain(rootfs, format)?;
    match &header.backing_file {
        None => {}
        Some(name) => {
            let backing = qcow2::resolve_backing(checkpoint, name);
            if same_file(&backing, checkpoint) {
                return Err(format!(
                    "checkpoint is corrupt: qcow2 backing file points to itself ({})",
                    checkpoint.display()
                ));
            }
            // by name, like the SDK: a checkpoint should not keep naming
            // another image directory even if it holds the same rootfs
            if !same_name(&backing, rootfs)
                || header.backing_format().as_deref() != Some(format.name())
            {
                set_backing_name(checkpoint, rootfs, format)?;
            }
        }
    }
    let chain = qcow2::validate_chain(checkpoint, Format::Qcow2)
        .map_err(|e| format!("cannot resume checkpoint: {e}"))?;
    let expected = if header.backing_file.is_none() {
        Vec::new()
    } else {
        let canon = std::fs::canonicalize(rootfs).map_err(|e| e.to_string())?;
        std::iter::once((canon, format)).chain(rootfs_chain).collect()
    };
    if chain != expected {
        return Err(format!(
            "cannot resume checkpoint {}: its backing chain is not the image's rootfs",
            checkpoint.display()
        ));
    }
    Ok(())
}

/// An advisory lock on the controller's own root disk, held while the
/// session runs: a writable disk takes it exclusively, a read-only one
/// shared, so two VMs never write one disk (or one reads while another
/// writes). It is a `flock` on a lock file next to the disk
/// (`.gondolin-disk-<dev>-<inode>.lock` in the directory of the disk's real
/// path, mode `0644` whatever the umask, so every user's VMs can take it;
/// symlinks and hard links in one directory share it): every process that
/// opens the disk sees it, whatever its cache directory. Not the disk
/// itself: on macOS `flock` and QEMU's own `fcntl` image locks exclude each
/// other. The last holder removes the file.
///
/// Where it cannot be taken: in a read-only location (a directory nobody
/// may write to, a read-only filesystem) without a lock file there the disk
/// is not locked; for any other reason (an existing lock file this process
/// may not open, a filesystem without `flock`) a writable disk is refused
/// and a read-only one is not locked.
#[derive(Debug)]
pub struct DiskLock {
    file: std::fs::File,
    path: PathBuf,
    /// the disk's real path
    disk: PathBuf,
    /// the disk's device and inode when it was locked
    identity: (u64, u64),
}

impl Drop for DiskLock {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        // removed only by a holder that can make its lock exclusive (no
        // other holder); takers check that the file they locked is still
        // the one at the path (and retry a lock refused meanwhile)
        // SAFETY: flock on a descriptor this lock owns.
        if unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Times a lock refused as in use is tried again (a holder that is just
/// letting go makes its lock exclusive for a moment, see [`DiskLock`])
const LOCK_RETRIES: u32 = 10;

/// Takes the [`DiskLock`] of `vm`'s root disk when it is the controller's
/// own regular file (images, overlays and block devices are not locked).
pub fn lock_own_disk(vm: &VmConfig) -> Result<Option<DiskLock>, String> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    let Some(disk) = vm.root_disk.as_ref() else { return Ok(None) };
    if disk.mode.is_some() || disk.path.is_empty() {
        return Ok(None);
    }
    let path = Path::new(&disk.path);
    let writer = !disk.read_only && !disk.snapshot;
    let op = if writer { libc::LOCK_EX } else { libc::LOCK_SH };
    // a writable disk needs the lock; a read-only one goes without it
    let cannot = |why: String| -> Result<Option<DiskLock>, String> {
        if writer {
            Err(format!(
                "cannot lock root disk {} ({why}): a writable root disk is not used without its lock",
                path.display()
            ))
        } else {
            Ok(None)
        }
    };
    let read_only_location = |e: &std::io::Error| {
        matches!(e.raw_os_error(), Some(libc::EACCES | libc::EPERM | libc::EROFS))
    };
    let mut attempts = 0;
    loop {
        // resolved afresh on each attempt: the file the lock is keyed on is
        // the one the VM gets (see `DiskLock::disk`)
        // a symlink being renamed over can briefly fail to read on APFS
        // (EINVAL): asked again, a few times
        let transient = |e: &std::io::Error| e.raw_os_error() == Some(libc::EINVAL);
        let meta = match std::fs::metadata(path) {
            Ok(m) => m,
            Err(e) if transient(&e) && attempts < LOCK_RETRIES => {
                attempts += 1;
                std::thread::sleep(std::time::Duration::from_millis(10));
                continue;
            }
            Err(e) => return Err(format!("cannot open root disk {}: {e}", path.display())),
        };
        if !meta.is_file() {
            return Ok(None);
        }
        let real = match std::fs::canonicalize(path) {
            Ok(r) => r,
            Err(e) if transient(&e) && attempts < LOCK_RETRIES => {
                attempts += 1;
                std::thread::sleep(std::time::Duration::from_millis(10));
                continue;
            }
            Err(e) => return Err(format!("cannot resolve root disk {}: {e}", path.display())),
        };
        let lock_path =
            real.with_file_name(format!(".gondolin-disk-{}-{}.lock", meta.dev(), meta.ino()));
        let created = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o644)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&lock_path);
        let file = match created {
            Ok(f) => {
                // readable by everyone whatever the umask: other users'
                // VMs of this disk must be able to take it too
                let _ = f.set_permissions(std::fs::Permissions::from_mode(0o644));
                f
            }
            Err(create) => {
                match std::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&lock_path)
                {
                    Ok(f) => f,
                    // no lock file, and none can be made here: unlocked
                    Err(e)
                        if e.kind() == std::io::ErrorKind::NotFound
                            && read_only_location(&create) =>
                    {
                        return Ok(None);
                    }
                    Err(e) => return cannot(format!("{}: {e}", lock_path.display())),
                }
            }
        };
        // SAFETY: flock on a descriptor this function owns.
        if unsafe { libc::flock(file.as_raw_fd(), op | libc::LOCK_NB) } != 0 {
            let e = std::io::Error::last_os_error();
            if e.kind() == std::io::ErrorKind::WouldBlock {
                attempts += 1;
                if attempts <= LOCK_RETRIES {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                    continue;
                }
                return Err(format!(
                    "root disk {} is in use by another VM{}",
                    path.display(),
                    if writer { "" } else { " that writes it" }
                ));
            }
            return cannot(format!("flock {}: {e}", lock_path.display()));
        }
        // the last holder may have removed the lock file meanwhile, and the
        // disk's name may name another file by now (a symlink repointed
        // while this waited): lock what is there, for the file there
        let current = std::fs::symlink_metadata(&lock_path).ok();
        let held = file.metadata().map_err(|e| e.to_string())?;
        let same_lock = current.is_some_and(|m| m.dev() == held.dev() && m.ino() == held.ino());
        let same_disk = std::fs::canonicalize(path).ok().as_deref() == Some(real.as_path())
            && std::fs::metadata(&real)
                .is_ok_and(|m| m.dev() == meta.dev() && m.ino() == meta.ino());
        if same_lock && same_disk {
            return Ok(Some(DiskLock {
                file,
                path: lock_path,
                disk: real,
                identity: (meta.dev(), meta.ino()),
            }));
        }
        if !same_disk {
            // let go (the drop removes a lock file nobody else holds) and
            // start over with the file the name names now
            drop(DiskLock {
                file,
                path: lock_path,
                disk: real,
                identity: (meta.dev(), meta.ino()),
            });
            attempts += 1;
            if attempts > LOCK_RETRIES {
                return Err(format!(
                    "root disk {} keeps changing while it is being locked",
                    path.display()
                ));
            }
        }
    }
}

impl DiskLock {
    /// The disk this lock is for: the file's real path (attach this one).
    pub fn disk(&self) -> &Path {
        &self.disk
    }

    /// Fails when the disk's path no longer names the locked file (it was
    /// replaced): a VMM must not open another file under this lock.
    pub fn check(&self) -> Result<(), String> {
        use std::os::unix::fs::MetadataExt;
        match std::fs::metadata(&self.disk) {
            Ok(m) if (m.dev(), m.ino()) == self.identity => Ok(()),
            _ => Err(format!(
                "root disk {} was replaced while its VM had it locked",
                self.disk.display()
            )),
        }
    }
}

/// What [`prepare`] made of the root disk.
#[derive(Debug, Default, PartialEq)]
pub struct PreparedDisk {
    /// the disk a checkpoint export reads, if any
    pub overlay: Option<Overlay>,
    /// a read-only view below a throwaway layer ([`read_only_view`]): the
    /// guest must mount its root `ro`, and the layer is never a checkpoint
    pub mount_ro: bool,
}

/// `s_magic` of an ext4 superblock (at offset 0x38 of the superblock, which
/// starts at `bytes` 1024)
const EXT4_MAGIC: u16 = 0xef53;
/// `s_feature_incompat` (offset 0x60 of the superblock)
const EXT4_SB_INCOMPAT: usize = 0x60;
/// the filesystem's journal needs replaying
const EXT4_INCOMPAT_RECOVER: u32 = 0x4;

/// Whether the disk (its guest view, through a qcow2 chain too) holds an
/// ext4 filesystem whose journal needs replaying (its VM did not unmount
/// it); `Ok(false)` for anything else that could be read, an error when
/// the superblock cannot be read (callers fail closed: a qcow2 with
/// compressed clusters, for one, is readable by the VMM but not here).
pub fn ext4_needs_recovery(path: &Path, format: Format) -> Result<bool, String> {
    let mut sb = [0u8; 1024];
    let mut layers = qcow2::open_layers(path, format)?;
    qcow2::read_at_inflating(&mut layers, 1024, &mut sb, &mut inflate_cluster)
        .map_err(|e| format!("cannot read the superblock of {}: {e}", path.display()))?;
    Ok(u16::from_le_bytes([sb[0x38], sb[0x39]]) == EXT4_MAGIC
        && u32::from_le_bytes(sb[EXT4_SB_INCOMPAT..EXT4_SB_INCOMPAT + 4].try_into().unwrap())
            & EXT4_INCOMPAT_RECOVER
            != 0)
}

/// Inflates a qcow2 compressed cluster (a raw deflate stream) into
/// `cluster`, which it must fill.
fn inflate_cluster(compressed: &[u8], cluster: &mut [u8]) -> Result<(), String> {
    let n = miniz_oxide::inflate::decompress_slice_iter_to_slice(
        cluster,
        std::iter::once(compressed),
        false,
        true,
    )
    .map_err(|e| format!("corrupt compressed cluster: {e:?}"))?;
    if n != cluster.len() {
        return Err("corrupt compressed cluster: short".into());
    }
    Ok(())
}

/// Guest image feature: its initramfs mounts the root read-only when the
/// kernel command line says `ro` (`manifest.features`)
pub const IMAGE_FEATURE_ROOT_RO: &str = "root-ro";

/// Whether the initramfs at `initrd` is an image's that implements
/// `feature`: the `manifest.json` beside it names it as its initramfs,
/// carries its checksum (which must match) and lists the feature. The reason
/// otherwise. Explicit asset paths from several images, or an initramfs
/// outside its image directory, cannot be told apart from an old one.
pub(crate) fn initramfs_has_feature(initrd: &str, feature: &str) -> Result<(), String> {
    let path = Path::new(initrd);
    let dir = path.parent().unwrap_or(Path::new("."));
    let Some(manifest) = gondolin_assets::manifest::load_manifest(dir) else {
        if dir.join("manifest.json").exists() {
            return Err(format!(
                "the manifest.json beside the initramfs {initrd} cannot be read or parsed"
            ));
        }
        return Err(format!("no manifest.json beside the initramfs {initrd}"));
    };
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // named and checksummed explicitly: no default names, no blank sums
    match manifest.assets.as_ref().map(|a| a.initramfs.as_str()) {
        Some(n) if n == name => {}
        Some(_) => {
            return Err(format!("the manifest.json beside {initrd} describes another initramfs"));
        }
        None => return Err(format!("the manifest.json beside {initrd} names no initramfs")),
    }
    let Some(sum) =
        manifest.checksums.as_ref().map(|c| c.initramfs.clone()).filter(|s| !s.is_empty())
    else {
        return Err(format!("the manifest.json beside {initrd} has no initramfs checksum"));
    };
    if gondolin_assets::manifest::sha256_file(path).ok().as_deref() != Some(sum.as_str()) {
        return Err(format!("{initrd} does not match the checksum in the manifest.json beside it"));
    }
    let listed = matches!(
        manifest.extra_field("features"),
        Some(gondolin_wire::Value::Array(items)) if items.iter().any(|f| f.as_text() == Some(feature))
    );
    if !listed {
        return Err(format!("the manifest.json beside {initrd} lists no \"{feature}\" feature"));
    }
    Ok(())
}

/// A read-only boot of `disk` (a validated raw or qcow2 file, attached
/// read-only) whose journal needs replaying: the disk itself is never
/// written, but the guest's kernel must replay the journal (skipping it shows
/// stale or inconsistent contents, and krun's kernel cannot mount it at
/// all). So it is attached below a throwaway writable layer (krun: a qcow2
/// overlay `dir/rootfs-view.qcow2`; QEMU: `snapshot=on`) and the guest mounts its root
/// read-only (`ro` on the kernel command line). A clean disk stays a
/// read-only device, as before; one whose superblock cannot be read here
/// (a compression type other than zlib) becomes a view too (a view is
/// right for a clean disk as well). QEMU's
/// initramfs must know `ro` (an older image would mount the root read-write
/// over the layer): refused unless the initramfs's manifest says so, except
/// for a disk only not known to be clean, which then stays a read-only
/// device as before.
/// Returns whether it made a view.
fn read_only_view(
    disk: &mut RootDisk,
    dir: &Path,
    krun: bool,
    initrd: &str,
) -> Result<bool, String> {
    let path = PathBuf::from(&disk.path);
    let format = Format::parse(&disk.format)?;
    let checked = ext4_needs_recovery(&path, format);
    let why = match &checked {
        Ok(false) => return Ok(false),
        Ok(true) => "needs its journal replayed (its VM was not shut down cleanly)".to_string(),
        Err(e) => format!("cannot be checked for a journal to replay ({e})"),
    };
    if krun {
        let overlay = dir.join("rootfs-view.qcow2");
        qcow2::create_overlay(&overlay, &disk.path, format, None)?;
        disk.path = overlay.display().to_string();
        disk.format = "qcow2".into();
        disk.snapshot = false;
    } else {
        if let Err(reason) = initramfs_has_feature(initrd, IMAGE_FEATURE_ROOT_RO) {
            if checked.is_err() {
                // not known to need a replay, and no view possible with
                // this image: attached read-only as before this version (a
                // disk that does need one fails its boot, as it did then)
                gondolin_log::warn!(
                    "root disk {} {why}; this image cannot take a read-only view ({reason}): attached as a read-only device",
                    path.display()
                );
                return Ok(false);
            }
            return Err(format!(
                "root disk {} {why}, so a read-only boot attaches it below a throwaway layer; this \
                 initramfs cannot be shown to mount the root read-only then ({reason}): use an \
                 image built with this version of Gondolin (its own directory, not explicit paths \
                 from several images), vmm=krun, or replay the journal offline (e2fsck -E \
                 journal_only on a raw disk no VM uses)",
                path.display()
            ));
        }
        disk.snapshot = true;
    }
    disk.read_only = false;
    Ok(true)
}

/// Applies `root_disk.mode`/`size`: creates the overlay in `dir` when needed
/// and rewrites the disk to what the VMM should attach. `krun` has no
/// snapshot mode, so `memory` becomes an overlay there (like the node
/// engine). `checkpoint` boots from an imported checkpoint disk
/// (`imported`), rebased onto the image's rootfs, below a fresh overlay.
/// Without a mode `path` is used as is and `size` grows it in place. A
/// read-only disk (own or `readonly` mode) whose journal needs replaying
/// becomes a [`read_only_view`].
pub fn prepare(
    vm: &mut VmConfig,
    dir: &Path,
    krun: bool,
    imported: Option<&Path>,
) -> Result<PreparedDisk, String> {
    let initrd = vm.initrd_path.clone();
    let Some(disk) = vm.root_disk.as_mut() else { return Ok(PreparedDisk::default()) };
    if !disk.path.is_empty() {
        // it may become a backing file name, which is relative to the overlay
        disk.path = std::path::absolute(&disk.path)
            .map_err(|e| format!("invalid root_disk.path {}: {e}", disk.path))?
            .display()
            .to_string();
    }
    if disk.format.is_empty() && !disk.path.is_empty() {
        disk.format = infer_format(&disk.path).into();
    }
    let Some(mode) = disk.mode.take() else {
        // the controller's own disk
        if disk.path.is_empty() {
            return Err("root_disk.path is required".into());
        }
        // the file itself, not a symlink to it: an export moves the disk,
        // and moving a link would leave the data behind (or make the file
        // a link to itself when the checkpoint path is the file)
        if let Ok(real) = std::fs::canonicalize(&disk.path) {
            disk.path = real.display().to_string();
        }
        let format = Format::parse(&disk.format)?;
        let path = Path::new(&disk.path);
        let size = disk.size.take();
        if size.is_some() && (disk.read_only || disk.snapshot) {
            return Err(
                "rootfs.size requires a writable root disk (rootfs.mode cannot be readonly)".into(),
            );
        }
        if size == Some(0) {
            return Err("invalid disk resize target: 0".into());
        }
        if is_block_device(path) {
            // the caller's own device, attached raw as before (a qcow2 on a
            // device would need its metadata validated: not supported)
            if format != Format::Raw {
                return Err(format!(
                    "{}: a block device can only be attached as a raw disk (sandbox.rootDiskFormat \"raw\"), not {}",
                    path.display(),
                    format.name()
                ));
            }
            if let Some(bytes) = size {
                let have = block_device_size(path)?;
                if have < bytes {
                    return Err(format!(
                        "rootfs.size: block device {} has {have} bytes, less than {bytes} (block devices are not resized)",
                        path.display()
                    ));
                }
            }
            return Ok(PreparedDisk::default());
        }
        // the VMM opens it and its backing chain
        qcow2::validate_chain(path, format)?;
        if let Some(bytes) = size {
            qcow2::ensure_min_size(path, format, bytes)?;
        }
        if disk.read_only && !disk.snapshot && read_only_view(disk, dir, krun, &initrd)? {
            return Ok(PreparedDisk { overlay: None, mount_ro: true });
        }
        let writable = !disk.read_only && !disk.snapshot && format == Format::Qcow2;
        let overlay = writable.then(|| Overlay { path: PathBuf::from(&disk.path), base: None });
        return Ok(PreparedDisk { overlay, mount_ro: false });
    };
    if disk.path.is_empty() {
        return Err("root_disk.path is required (or vm.image)".into());
    }
    let size = disk.size.take();
    let base_path = PathBuf::from(&disk.path);
    let base_format = Format::parse(&disk.format)?;
    // attached directly or below an overlay: the VMM opens its whole chain
    qcow2::validate_chain(&base_path, base_format)?;
    if mode == "checkpoint" {
        let imported = imported.ok_or("root_disk.mode checkpoint requires checkpoint_import")?;
        rebase_checkpoint(imported, &base_path, base_format)?;
        disk.path = imported.display().to_string();
        disk.format = "qcow2".into();
    }
    let mut created = None;
    let mut overlay = |disk: &mut RootDisk| -> Result<(), String> {
        let path = dir.join("rootfs.qcow2");
        qcow2::create_overlay(&path, &disk.path, Format::parse(&disk.format)?, None)?;
        disk.path = path.display().to_string();
        disk.format = "qcow2".into();
        disk.read_only = false;
        disk.snapshot = false;
        created = Some(Overlay { path, base: Some((base_path.clone(), base_format)) });
        Ok(())
    };
    match mode.as_str() {
        "readonly" => {
            if size.is_some() {
                return Err(
                    "rootfs.size requires a writable root disk (rootfs.mode cannot be readonly)"
                        .into(),
                );
            }
            disk.read_only = true;
            disk.snapshot = false;
            // an image's rootfs that a VM once used read-write
            if read_only_view(disk, dir, krun, &initrd)? {
                return Ok(PreparedDisk { overlay: None, mount_ro: true });
            }
        }
        "memory" if !krun && size.is_none() => {
            disk.read_only = false;
            disk.snapshot = true;
        }
        "memory" | "cow" | "auto" | "checkpoint" => overlay(disk)?,
        other => return Err(format!("unsupported rootfs mode: {other}")),
    }
    if let Some(bytes) = size {
        if bytes == 0 {
            return Err("invalid disk resize target: 0".into());
        }
        qcow2::ensure_min_size(Path::new(&disk.path), Format::parse(&disk.format)?, bytes)?;
    }
    Ok(PreparedDisk { overlay: created, mount_ro: false })
}

/// [`prepare`] for VMMs that only attach raw disks (Firecracker). The
/// writable modes (`auto`, `cow`, `memory`) discard their writes with the
/// session: the base is attached as a `snapshot` (read-only, the guest keeps
/// its writes in a tmpfs overlay, see [`crate::firecracker::config`]), so
/// nothing is copied and every VM shares the base's page cache. With
/// `rootfs.size` the disk must grow, so it gets a raw copy in `dir` instead.
/// `readonly` attaches the base itself. Checkpoints need a qcow2 overlay, so
/// `checkpoint` is refused and a prepared disk is never exportable.
pub fn prepare_raw(vm: &mut VmConfig, dir: &Path) -> Result<(), String> {
    let Some(disk) = vm.root_disk.as_mut() else { return Ok(()) };
    if !disk.path.is_empty() {
        disk.path = std::path::absolute(&disk.path)
            .map_err(|e| format!("invalid root_disk.path {}: {e}", disk.path))?
            .display()
            .to_string();
    }
    if disk.path.is_empty() {
        return Err("root_disk.path is required (or vm.image)".into());
    }
    if disk.format.is_empty() {
        disk.format = infer_format(&disk.path).into();
    }
    let path = PathBuf::from(&disk.path);
    let format = Format::parse(&disk.format)?;
    if format != Format::Raw {
        return Err(format!(
            "the firecracker backend needs a raw root disk ({} is {})",
            path.display(),
            format.name()
        ));
    }
    if !is_block_device(&path) {
        qcow2::validate_chain(&path, format)?;
    }
    let size = disk.size.take();
    if size == Some(0) {
        return Err("invalid disk resize target: 0".into());
    }
    let copy = |disk: &mut RootDisk| -> Result<(), String> {
        let dest = dir.join("rootfs.raw");
        // std::fs::copy uses copy_file_range on Linux: a reflink where the
        // filesystem supports it
        std::fs::copy(&path, &dest).map_err(|e| {
            format!("cannot copy root disk {} to {}: {e}", path.display(), dest.display())
        })?;
        disk.path = dest.display().to_string();
        disk.read_only = false;
        disk.snapshot = false;
        Ok(())
    };
    // writes discarded: an overlay over the read-only base, or a copy to grow
    let discard_writes = |disk: &mut RootDisk| -> Result<(), String> {
        if size.is_some() {
            return copy(disk);
        }
        disk.read_only = false;
        disk.snapshot = true;
        Ok(())
    };
    match disk.mode.take().as_deref() {
        // the controller's own disk: as is, unless its writes are to be discarded
        None if disk.snapshot => discard_writes(disk)?,
        None => {}
        Some("readonly") => {
            if size.is_some() {
                return Err(
                    "rootfs.size requires a writable root disk (rootfs.mode cannot be readonly)"
                        .into(),
                );
            }
            disk.read_only = true;
            disk.snapshot = false;
        }
        Some("auto" | "cow" | "memory") => discard_writes(disk)?,
        Some("checkpoint") => {
            return Err("checkpoints are not supported with vmm=firecracker".into());
        }
        Some(other) => return Err(format!("unsupported rootfs mode: {other}")),
    }
    if let Some(bytes) = size {
        if disk.read_only || disk.snapshot {
            return Err(
                "rootfs.size requires a writable root disk (rootfs.mode cannot be readonly)".into(),
            );
        }
        qcow2::ensure_min_size(Path::new(&disk.path), Format::Raw, bytes)?;
    }
    // attached read-only (an own disk, `readonly` mode, or the lower layer of
    // the guest's overlay): no layer to replay into here, and skipping the
    // replay shows stale or inconsistent contents
    let attached = Path::new(&disk.path);
    if (disk.read_only || disk.snapshot) && !is_block_device(attached) {
        let why = match ext4_needs_recovery(attached, Format::Raw) {
            Ok(false) => None,
            Ok(true) => {
                Some("needs its journal replayed (its VM was not shut down cleanly)".to_string())
            }
            Err(e) => Some(format!("cannot be checked for a journal to replay ({e})")),
        };
        if let Some(why) = why {
            return Err(format!(
                "root disk {} {why} and vmm=firecracker cannot attach it read-only below a throwaway layer: replay the journal offline (e2fsck -E journal_only on the disk while no VM uses it), or use qemu or krun",
                attached.display()
            ));
        }
    }
    Ok(())
}

/// Writes a qcow2 (empty, `size` bytes) whose header `edit` may tamper with.
#[cfg(test)]
pub(crate) fn craft_qcow2(
    path: &Path,
    size: u64,
    backing: Option<(&str, &str)>,
    edit: impl FnOnce(&mut qcow2::Header),
) {
    let mut bytes = qcow2::new_image(size, None).unwrap();
    let mut h = qcow2::Header::parse(&bytes[..65536]).unwrap();
    h.set_backing(backing);
    edit(&mut h);
    let encoded = h.encode().unwrap();
    bytes[..65536].fill(0);
    bytes[..encoded.len()].copy_from_slice(&encoded);
    std::fs::write(path, bytes).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use gondolin_qcow2::header::{EXT_DATA_FILE, Extension, INCOMPAT_DATA_FILE};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> TempDir {
            let dir = std::env::temp_dir()
                .join(format!("gondolind-rootdisk-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn raw_vm(mode: Option<&str>, path: &Path) -> VmConfig {
        VmConfig { root_disk: Some(disk(mode, path, "raw")), ..crate::tests::test_vm() }
    }

    #[test]
    fn raw_disks_for_firecracker() {
        let t = TempDir::new("raw");
        let base = t.0.join("rootfs.ext4");
        std::fs::write(&base, vec![7u8; 4096]).unwrap();
        let session = t.0.join("session");
        std::fs::create_dir_all(&session).unwrap();

        // writable modes: the base as a snapshot (the guest overlays its
        // writes), nothing copied
        for mode in ["auto", "cow", "memory"] {
            let mut vm = raw_vm(Some(mode), &base);
            prepare_raw(&mut vm, &session).unwrap();
            let d = vm.root_disk.unwrap();
            assert_eq!(PathBuf::from(&d.path), base, "{mode}");
            assert_eq!(d.format, "raw");
            assert!(d.snapshot && !d.read_only, "{mode}");
            assert!(!session.join("rootfs.raw").exists());
        }
        // the controller's own snapshot disk too
        let mut vm = raw_vm(None, &base);
        vm.root_disk.as_mut().unwrap().snapshot = true;
        prepare_raw(&mut vm, &session).unwrap();
        assert_eq!(PathBuf::from(&vm.root_disk.unwrap().path), base);

        // readonly: the base itself
        let mut vm = raw_vm(Some("readonly"), &base);
        prepare_raw(&mut vm, &session).unwrap();
        let d = vm.root_disk.unwrap();
        assert_eq!(PathBuf::from(&d.path), base);
        assert!(d.read_only);

        // rootfs.size: a private copy that grows, the base untouched
        let mut vm = raw_vm(Some("cow"), &base);
        vm.root_disk.as_mut().unwrap().size = Some(1 << 20);
        prepare_raw(&mut vm, &session).unwrap();
        let d = vm.root_disk.unwrap();
        assert_eq!(PathBuf::from(&d.path), session.join("rootfs.raw"));
        assert!(!d.read_only && !d.snapshot);
        assert_eq!(std::fs::read(&d.path).unwrap()[..4096], vec![7u8; 4096]);
        assert_eq!(std::fs::metadata(session.join("rootfs.raw")).unwrap().len(), 1 << 20);
        assert_eq!(std::fs::metadata(&base).unwrap().len(), 4096);

        // no checkpoints, no qcow2
        let mut vm = raw_vm(Some("checkpoint"), &base);
        assert!(prepare_raw(&mut vm, &session).unwrap_err().contains("checkpoints"));
        let q = t.0.join("disk.qcow2");
        craft_qcow2(&q, 1 << 20, None, |_| {});
        let mut vm =
            VmConfig { root_disk: Some(disk(Some("cow"), &q, "qcow2")), ..crate::tests::test_vm() };
        assert!(prepare_raw(&mut vm, &session).unwrap_err().contains("raw root disk"));
        let mut vm = raw_vm(Some("readonly"), &base);
        vm.root_disk.as_mut().unwrap().size = Some(1 << 20);
        assert!(prepare_raw(&mut vm, &session).unwrap_err().contains("writable"));
    }

    fn disk(mode: Option<&str>, path: &Path, format: &str) -> RootDisk {
        RootDisk {
            path: path.display().to_string(),
            format: format.into(),
            read_only: false,
            snapshot: false,
            mode: mode.map(str::to_string),
            size: None,
        }
    }

    fn prepare_disk(d: RootDisk, dir: &Path, imported: Option<&Path>) -> Result<VmConfig, String> {
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(d);
        prepare(&mut vm, dir, true, imported)?;
        Ok(vm)
    }

    fn data_file(h: &mut qcow2::Header) {
        h.incompatible_features |= INCOMPAT_DATA_FILE;
        h.extensions.push(Extension { kind: EXT_DATA_FILE, data: b"/etc/passwd".to_vec() });
    }

    /// Writes `fill` into guest cluster `c` of a qcow2 (64 KiB clusters).
    fn write(path: &Path, c: u64, fill: u8) {
        let f = std::fs::File::options().read(true).write(true).open(path).unwrap();
        let mut img = qcow2::Image::open_rw(f).unwrap();
        img.write_cluster(c, Some(&vec![fill; 65536])).unwrap();
        img.sync().unwrap();
    }

    fn content(path: &Path) -> Vec<u8> {
        let mut layers = qcow2::open_layers(path, Format::Qcow2).unwrap();
        let mut buf = vec![0u8; 4 * 65536];
        qcow2::read_at(&mut layers, 0, &mut buf).unwrap();
        buf
    }

    fn append_trailer(path: &Path) {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().append(true).open(path).unwrap();
        f.write_all(b"{}GONDCPT1").unwrap();
        f.write_all(&2u64.to_be_bytes()).unwrap();
    }

    #[test]
    fn resume_x_then_checkpoint_to_x() {
        let t = TempDir::new("samex");
        let rootfs = t.0.join("rootfs.ext4");
        std::fs::write(&rootfs, vec![0x11u8; 4 * 65536]).unwrap();
        // checkpoint X: cluster 1 written on the rootfs
        let x = t.0.join("x.qcow2");
        qcow2::create_overlay(&x, rootfs.to_str().unwrap(), Format::Raw, None).unwrap();
        write(&x, 1, 0x22);
        append_trailer(&x);
        // resume X, write cluster 2, checkpoint to X again
        let session = t.0.join("session");
        std::fs::create_dir_all(&session).unwrap();
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(disk(Some("checkpoint"), &rootfs, "raw"));
        let overlay = prepare(&mut vm, &session, true, Some(&x)).unwrap().overlay.unwrap();
        write(&overlay.path, 2, 0x33);
        // X itself is dropped from the chain by the collapse: allowed
        overlay.check_destination(&x, None).unwrap();
        overlay.export_to(&x, None).unwrap();
        assert!(!overlay.path.exists());
        assert_eq!(qcow2::backing_path(&x).unwrap(), Some(rootfs.clone()));
        let got = content(&x);
        assert!(got[..65536].iter().all(|&b| b == 0x11));
        assert!(got[65536..2 * 65536].iter().all(|&b| b == 0x22), "X's data survives");
        assert!(got[2 * 65536..3 * 65536].iter().all(|&b| b == 0x33));

        // the copy fallback replaces atomically too
        let other = t.0.join("other.qcow2");
        qcow2::create_overlay(&other, rootfs.to_str().unwrap(), Format::Raw, None).unwrap();
        replace_by_copy(&other, &x).unwrap();
        assert_eq!(std::fs::read(&other).unwrap(), std::fs::read(&x).unwrap());
        assert!(
            std::fs::read_dir(&t.0)
                .unwrap()
                .all(|e| { !e.unwrap().file_name().to_string_lossy().contains(".partial-") })
        );
    }

    /// The controller's own qcow2 disk on a raw backing file, exported to a
    /// temporary name that then replaces that backing file: refused before
    /// anything moved (the rename would destroy the backing file).
    #[test]
    fn a_checkpoint_never_replaces_its_own_backing_file() {
        let t = TempDir::new("ownbacking");
        let raw = t.0.join("myroot.raw");
        std::fs::write(&raw, vec![0x11u8; 4 * 65536]).unwrap();
        let d = t.0.join("d.qcow2");
        qcow2::create_overlay(&d, raw.to_str().unwrap(), Format::Raw, None).unwrap();
        write(&d, 1, 0x22);
        let session = t.0.join("session");
        std::fs::create_dir_all(&session).unwrap();
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(RootDisk { read_only: false, ..disk(None, &d, "qcow2") });
        let overlay = prepare(&mut vm, &session, true, None).unwrap().overlay.unwrap();
        let partial = t.0.join(".myroot.raw.partial-1-x");
        // checked before the VM is stopped as well
        let err = overlay.check_destination(&partial, Some(&raw)).unwrap_err();
        assert!(err.contains("is backed by"), "{err}");
        overlay.check_destination(&t.0.join("elsewhere.qcow2"), None).unwrap();
        let err = overlay.export_to(&partial, Some(&raw)).unwrap_err();
        assert!(err.contains("is backed by"), "{err}");
        assert!(d.exists() && !partial.exists());
        assert_eq!(std::fs::metadata(&raw).unwrap().len(), 4 * 65536);
        // named directly too
        assert!(overlay.export_to(&raw, None).unwrap_err().contains("is backed by"));
        assert_eq!(std::fs::read(&raw).unwrap(), vec![0x11u8; 4 * 65536]);
        // through a directory that does not exist yet and back (`new/..`):
        // the same file once the directory is made, refused
        let dotted = t.0.join("new").join("..").join("myroot.raw");
        let err = overlay.export_to(&dotted, None).unwrap_err();
        assert!(err.contains("is backed by"), "{err}");
        let dotted = t.0.join("new2").join("..").join("myroot.raw");
        let err = overlay
            .export_to(&t.0.join("new2").join(".myroot.raw.partial-1-y"), Some(&dotted))
            .unwrap_err();
        assert!(err.contains("is backed by"), "{err}");
        assert!(d.exists());
        assert_eq!(std::fs::read(&raw).unwrap(), vec![0x11u8; 4 * 65536]);
        // another destination is fine
        overlay.export_to(&t.0.join("elsewhere.qcow2"), Some(&t.0.join("x.qcow2"))).unwrap();
    }

    /// A checkpoint never replaces another running VM's root disk (its lock
    /// is held); this session's own disk is fine (a checkpoint onto its own
    /// name), and so is a disk nobody uses.
    #[test]
    fn checkpoints_never_replace_a_running_vms_disk() {
        let t = TempDir::new("busydest");
        let other = t.0.join("other.qcow2");
        std::fs::write(&other, vec![0u8; 4096]).unwrap();
        let vm = |path: &Path| VmConfig {
            root_disk: Some(RootDisk { read_only: false, ..disk(None, path, "raw") }),
            ..crate::tests::test_vm()
        };
        assert!(destination_in_use(&other, None).is_ok(), "nobody uses it");
        let held = lock_own_disk(&vm(&other)).unwrap().unwrap();
        let err = destination_in_use(&other, None).unwrap_err();
        assert!(err.contains("root disk of a running VM"), "{err}");
        assert!(destination_in_use(&other, Some(&held)).is_ok(), "its own disk");
        assert!(destination_in_use(&t.0.join("missing.qcow2"), None).is_ok());
        drop(held);
        assert!(destination_in_use(&other, None).is_ok());
    }

    /// A relative backing name means another file once the disk moves to
    /// another directory: the export writes it absolute first, so a
    /// checkpoint in another directory under the backing file's name is
    /// neither backed by itself nor by another file.
    #[test]
    fn exports_never_keep_a_relative_backing_name() {
        let t = TempDir::new("relbacking");
        let raw = t.0.join("myroot.raw");
        std::fs::write(&raw, vec![0x11u8; 4 * 65536]).unwrap();
        let d = t.0.join("d.qcow2");
        qcow2::create_overlay(&d, "myroot.raw", Format::Raw, None).unwrap();
        write(&d, 1, 0x22);
        let session = t.0.join("session");
        std::fs::create_dir_all(&session).unwrap();
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(RootDisk { read_only: false, ..disk(None, &d, "qcow2") });
        let overlay = prepare(&mut vm, &session, true, None).unwrap().overlay.unwrap();
        let newdir = t.0.join("newdir");
        let dest = newdir.join("myroot.raw");
        overlay.check_destination(&dest, None).unwrap();
        overlay.export_to(&dest, None).unwrap();
        let backing = qcow2::read_header(&dest).unwrap().backing_file.unwrap();
        assert!(Path::new(&backing).is_absolute(), "{backing}");
        assert_eq!(qcow2::backing_path(&dest).unwrap(), Some(std::fs::canonicalize(&raw).unwrap()));
        let got = content(&dest);
        assert!(got[..65536].iter().all(|&b| b == 0x11));
        assert!(got[65536..2 * 65536].iter().all(|&b| b == 0x22));
    }

    #[test]
    fn standalone_checkpoints_can_be_checkpointed_again() {
        let t = TempDir::new("standalone");
        let rootfs = t.0.join("rootfs.ext4");
        std::fs::write(&rootfs, vec![0x11u8; 4 * 65536]).unwrap();
        let x = t.0.join("x.qcow2");
        std::fs::write(&x, qcow2::new_image(4 * 65536, None).unwrap()).unwrap();
        write(&x, 0, 0x44);
        append_trailer(&x);
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(disk(Some("checkpoint"), &rootfs, "raw"));
        let overlay = prepare(&mut vm, &t.0, true, Some(&x)).unwrap().overlay.unwrap();
        write(&overlay.path, 3, 0x55);
        let y = t.0.join("y.qcow2");
        overlay.export_to(&y, None).unwrap();
        // standalone again: X's data copied, no backing file
        assert_eq!(qcow2::backing_path(&y).unwrap(), None);
        let got = content(&y);
        assert!(got[..65536].iter().all(|&b| b == 0x44));
        assert!(got[65536..3 * 65536].iter().all(|&b| b == 0));
        assert!(got[3 * 65536..].iter().all(|&b| b == 0x55));
    }

    #[test]
    fn relative_rootfs_paths_become_absolute_backing_names() {
        let t = TempDir::new("relative");
        let rootfs = t.0.join("rootfs.ext4");
        std::fs::write(&rootfs, vec![0u8; 65536]).unwrap();
        let cwd = std::env::current_dir().unwrap();
        let rel = pathdiff(&rootfs, &cwd);
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(disk(Some("cow"), Path::new(&rel), "raw"));
        let overlay = prepare(&mut vm, &t.0, true, None).unwrap().overlay.unwrap();
        let name = qcow2::info(&overlay.path).unwrap().backing_file.unwrap();
        assert!(Path::new(&name).is_absolute(), "{name}");
        assert!(same_file(Path::new(&name), &rootfs));
    }

    /// `path` relative to `base` (`../..` up to the common prefix).
    fn pathdiff(path: &Path, base: &Path) -> String {
        let p: Vec<_> = path.components().collect();
        let b: Vec<_> = base.components().collect();
        let common = p.iter().zip(&b).take_while(|(x, y)| x == y).count();
        let mut out: Vec<String> = vec!["..".into(); b.len() - common];
        out.extend(p[common..].iter().map(|c| c.as_os_str().to_string_lossy().into_owned()));
        out.join("/")
    }

    #[test]
    fn export_blockers() {
        let mut d = disk(None, Path::new("/x.raw"), "raw");
        assert!(export_blocker(Some(&d)).unwrap().contains("must be qcow2 (got raw)"));
        d.format = "qcow2".into();
        assert_eq!(export_blocker(Some(&d)), None);
        d.read_only = true;
        assert!(export_blocker(Some(&d)).unwrap().contains("read-only"));
        d.snapshot = true;
        assert!(export_blocker(Some(&d)).unwrap().contains("ephemeral snapshot"));
        assert_eq!(export_blocker(None).as_deref(), Some("vm has no root disk"));
    }

    #[test]
    fn crafted_checkpoints_are_refused() {
        let t = TempDir::new("crafted");
        let rootfs = t.0.join("rootfs.ext4");
        std::fs::write(&rootfs, vec![0u8; 1 << 20]).unwrap();
        let ckpt = t.0.join("ckpt.qcow2");
        type Edit = Box<dyn Fn(&mut qcow2::Header)>;
        let cases: [(&str, Edit); 6] = [
            (
                "repeated header extension",
                Box::new(|h: &mut qcow2::Header| {
                    h.extensions.push(Extension {
                        kind: gondolin_qcow2::header::EXT_BACKING_FORMAT,
                        data: b"qcow2".to_vec(),
                    })
                }),
            ),
            ("external data file", Box::new(data_file)),
            (
                "external data file",
                Box::new(|h: &mut qcow2::Header| {
                    h.extensions.push(Extension { kind: EXT_DATA_FILE, data: b"/etc".to_vec() })
                }),
            ),
            (
                "incompatible features",
                Box::new(|h: &mut qcow2::Header| h.incompatible_features |= 1 << 20),
            ),
            ("encrypted", Box::new(|h: &mut qcow2::Header| h.crypt_method = 2)),
            ("extended L2", Box::new(|h: &mut qcow2::Header| h.incompatible_features |= 1 << 4)),
        ];
        for (want, edit) in cases {
            craft_qcow2(&ckpt, 1 << 20, Some(("/elsewhere/rootfs.ext4", "raw")), |h| edit(h));
            let before = std::fs::read(&ckpt).unwrap();
            let err = prepare_disk(disk(Some("checkpoint"), &rootfs, "raw"), &t.0, Some(&ckpt))
                .unwrap_err();
            assert!(err.contains(want), "{want}: {err}");
            assert!(std::fs::read(&ckpt).unwrap() == before, "refused before any rewrite");
        }
    }

    #[test]
    fn crafted_checkpoint_backings_are_replaced_by_the_rootfs() {
        let t = TempDir::new("backing");
        let rootfs = t.0.join("rootfs.ext4");
        std::fs::write(&rootfs, vec![0u8; 1 << 20]).unwrap();
        let ckpt = t.0.join("ckpt.qcow2");
        let rootfs_name = rootfs.display().to_string();
        let backings = [
            ("json:{\"driver\":\"vvfat\",\"dir\":\"/\"}", "vvfat"),
            ("nbd:localhost:10809", "raw"),
            ("/dev/sda", "raw"),
            // the rootfs by name, but probed or as another format
            (rootfs_name.as_str(), "qcow2"),
            (rootfs_name.as_str(), ""),
        ];
        for (name, format) in backings {
            craft_qcow2(&ckpt, 1 << 20, Some((name, format)), |h| {
                if format.is_empty() {
                    h.extensions.clear();
                }
            });
            let vm =
                prepare_disk(disk(Some("checkpoint"), &rootfs, "raw"), &t.0, Some(&ckpt)).unwrap();
            let info = qcow2::info(&ckpt).unwrap();
            assert_eq!(info.backing_file.as_deref(), Some(rootfs_name.as_str()), "{name}");
            assert_eq!(info.backing_format.as_deref(), Some("raw"), "{name}");
            let attached = vm.root_disk.unwrap();
            assert_eq!(
                qcow2::validate_chain(Path::new(&attached.path), Format::Qcow2).unwrap(),
                vec![
                    (std::fs::canonicalize(&ckpt).unwrap(), Format::Qcow2),
                    (std::fs::canonicalize(&rootfs).unwrap(), Format::Raw)
                ]
            );
        }
        // a qcow2 rootfs: the checkpoint chain is the rootfs and its chain
        let base = t.0.join("base.raw");
        std::fs::write(&base, vec![1u8; 1 << 20]).unwrap();
        let qrootfs = t.0.join("rootfs.qcow2");
        qcow2::create_overlay(&qrootfs, base.to_str().unwrap(), Format::Raw, None).unwrap();
        craft_qcow2(&ckpt, 1 << 20, Some(("/x/rootfs.qcow2", "qcow2")), |_| {});
        prepare_disk(disk(Some("checkpoint"), &qrootfs, "qcow2"), &t.0, Some(&ckpt)).unwrap();
        // a standalone checkpoint stays standalone
        craft_qcow2(&ckpt, 1 << 20, None, |_| {});
        prepare_disk(disk(Some("checkpoint"), &rootfs, "raw"), &t.0, Some(&ckpt)).unwrap();
        assert_eq!(qcow2::info(&ckpt).unwrap().backing_file, None);
    }

    /// A block device of this machine, if any (metadata only; opening it
    /// usually needs root).
    fn some_block_device() -> Option<PathBuf> {
        std::fs::read_dir("/dev").ok()?.flatten().map(|e| e.path()).find(|p| is_block_device(p))
    }

    #[test]
    fn block_devices_only_as_own_raw_disks() {
        let t = TempDir::new("blockdev");
        // special files that are not block devices are refused, raw or not
        let fifo = t.0.join("fifo");
        let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        // SAFETY: valid NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        for special in [Path::new("/dev/null"), Path::new("/dev/zero"), fifo.as_path()] {
            let err = prepare_disk(disk(None, special, "raw"), &t.0, None).unwrap_err();
            assert!(err.contains("not a regular file"), "{}: {err}", special.display());
        }
        let Some(dev) = some_block_device() else {
            eprintln!("skipped: no block device in /dev");
            return;
        };
        // the caller's own raw device: attached as is (by its real path: a
        // /dev symlink such as /dev/gpt-auto-root resolves), not exportable
        let vm = prepare_disk(disk(None, &dev, "raw"), &t.0, None).unwrap();
        let real = std::fs::canonicalize(&dev).unwrap();
        assert_eq!(vm.root_disk.unwrap().path, real.display().to_string());
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(disk(None, &dev, "raw"));
        assert_eq!(prepare(&mut vm, &t.0, true, None).unwrap().overlay, None);
        // never as qcow2
        let err = prepare_disk(disk(None, &dev, "qcow2"), &t.0, None).unwrap_err();
        assert!(err.contains("block device can only be attached as a raw disk"), "{err}");
        // never below an overlay or a mode
        let err = prepare_disk(disk(Some("cow"), &dev, "raw"), &t.0, None).unwrap_err();
        assert!(err.contains("not a regular file"), "{err}");
        // never in a backing chain
        let mine = t.0.join("mine.qcow2");
        craft_qcow2(&mine, 1 << 20, Some((dev.to_str().unwrap(), "raw")), |_| {});
        let err = prepare_disk(disk(None, &mine, "qcow2"), &t.0, None).unwrap_err();
        assert!(err.contains("not a regular file"), "{err}");
        // size: never resized; refused unless the device is large enough
        let mut d = disk(None, &dev, "raw");
        d.size = Some(u64::MAX / 2);
        let err = prepare_disk(d, &t.0, None).unwrap_err();
        assert!(err.contains("block device"), "{err}");
        let mut d = disk(None, &dev, "raw");
        d.size = Some(512);
        d.read_only = true;
        assert!(prepare_disk(d, &t.0, None).unwrap_err().contains("writable"));
    }

    /// `GONDOLIN_TEST_BLOCK_DEVICE`: a block device this user can open
    /// (macOS: `hdiutil attach -imagekey diskimage-class=CRawDiskImage
    /// -nomount 10m.img`; Linux: a loop device): `size` is checked against
    /// its real size.
    #[test]
    fn block_device_size_is_checked() {
        let Some(dev) = std::env::var_os("GONDOLIN_TEST_BLOCK_DEVICE").map(PathBuf::from) else {
            eprintln!("skipped: GONDOLIN_TEST_BLOCK_DEVICE not set");
            return;
        };
        let t = TempDir::new("blocksize");
        let have = block_device_size(&dev).unwrap();
        assert!(have > 0);
        let mut d = disk(None, &dev, "raw");
        d.size = Some(have);
        prepare_disk(d, &t.0, None).unwrap();
        let mut d = disk(None, &dev, "raw");
        d.size = Some(have + 512);
        let err = prepare_disk(d, &t.0, None).unwrap_err();
        assert!(err.contains("are not resized"), "{err}");
    }

    /// One writer per own disk; readers share it but not with a writer.
    #[test]
    fn own_disks_are_locked() {
        let t = TempDir::new("lock");
        let raw = t.0.join("box.raw");
        std::fs::write(&raw, vec![0u8; 4096]).unwrap();
        let alias = t.0.join("alias.raw");
        std::os::unix::fs::symlink(&raw, &alias).unwrap();
        let vm = |path: &Path, read_only: bool, mode: Option<&str>| VmConfig {
            root_disk: Some(RootDisk { read_only, ..disk(mode, path, "raw") }),
            ..crate::tests::test_vm()
        };
        let link = t.0.join("link.raw");
        std::fs::hard_link(&raw, &link).unwrap();
        let writer = lock_own_disk(&vm(&raw, false, None)).unwrap().unwrap();
        let err = lock_own_disk(&vm(&alias, false, None)).unwrap_err();
        assert!(err.contains("in use by another VM"), "{err}");
        // the lock is on the file, not on a name or a cache directory
        let err = lock_own_disk(&vm(&link, false, None)).unwrap_err();
        assert!(err.contains("in use by another VM"), "{err}");
        // a lock file beside the disk, not the disk (QEMU's own fcntl
        // locks on macOS) and not in a cache directory
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(&raw).unwrap();
        let lock = std::fs::canonicalize(&t.0).unwrap().join(format!(
            ".gondolin-disk-{}-{}.lock",
            meta.dev(),
            meta.ino()
        ));
        assert!(lock.exists());
        let probe = std::fs::File::open(&raw).unwrap();
        // SAFETY: flock on a descriptor this test owns.
        let rc = unsafe {
            libc::flock(std::os::fd::AsRawFd::as_raw_fd(&probe), libc::LOCK_EX | libc::LOCK_NB)
        };
        assert_eq!(rc, 0, "the disk itself stays unlocked");
        drop(probe);
        let err = lock_own_disk(&vm(&raw, true, None)).unwrap_err();
        assert!(err.contains("that writes it"), "{err}");
        // images and overlays (a mode) are not locked
        assert!(lock_own_disk(&vm(&raw, false, Some("cow"))).unwrap().is_none());
        drop(writer);
        assert!(!lock.exists(), "the last holder removes the lock file");
        let r1 = lock_own_disk(&vm(&raw, true, None)).unwrap().unwrap();
        let r2 = lock_own_disk(&vm(&alias, true, None)).unwrap().unwrap();
        assert!(lock_own_disk(&vm(&raw, false, None)).is_err());
        drop(r1);
        assert!(lock.exists(), "another reader still holds it");
        drop(r2);
        assert!(!lock.exists());
    }

    /// A name repointed while its lock was contended: the lock taken is the
    /// one for the file the name names once it gets it, and the VM is given
    /// exactly that file; a file replaced under its locked path is caught.
    #[test]
    fn locks_follow_the_file_the_vm_gets() {
        let t = TempDir::new("lockswap");
        let a = t.0.join("a.raw");
        let b = t.0.join("b.raw");
        std::fs::write(&a, vec![0u8; 4096]).unwrap();
        std::fs::write(&b, vec![1u8; 4096]).unwrap();
        let current = t.0.join("current.raw");
        std::os::unix::fs::symlink(&a, &current).unwrap();
        let vm = |path: &Path| VmConfig {
            root_disk: Some(RootDisk { read_only: false, ..disk(None, path, "raw") }),
            ..crate::tests::test_vm()
        };
        let holder = lock_own_disk(&vm(&a)).unwrap().unwrap();
        // while the waiter waits for A's lock, the name moves to B and A's
        // holder lets go
        let swap = {
            let (current, b) = (current.clone(), b.clone());
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(30));
                let tmp = current.with_extension("tmp");
                std::os::unix::fs::symlink(&b, &tmp).unwrap();
                std::fs::rename(&tmp, &current).unwrap();
                drop(holder);
            })
        };
        let waiter = lock_own_disk(&vm(&current)).unwrap().unwrap();
        swap.join().unwrap();
        assert_eq!(waiter.disk(), std::fs::canonicalize(&b).unwrap());
        // B is taken: nobody else writes it
        let err = lock_own_disk(&vm(&b)).unwrap_err();
        assert!(err.contains("in use by another VM"), "{err}");
        assert!(waiter.check().is_ok());
        // B replaced under its path: the next VMM start is refused (renamed
        // over it while it still exists, so the new file has another inode;
        // a delete and recreate can reuse the number on Linux)
        let replacement = t.0.join("b.new");
        std::fs::write(&replacement, vec![2u8; 4096]).unwrap();
        std::fs::rename(&replacement, &b).unwrap();
        assert!(waiter.check().unwrap_err().contains("replaced"));
    }

    /// Where the lock file cannot be made (a directory nobody may write
    /// to), a disk without one starts unlocked, writable or not. An
    /// existing lock file that cannot be opened refuses a writer (another
    /// user's VM may write the disk) but not a reader. Lock files are
    /// readable by everyone.
    #[test]
    fn locks_where_they_cannot_be_made_or_opened() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let t = TempDir::new("lockperm");
        let dir = t.0.join("disks");
        std::fs::create_dir_all(&dir).unwrap();
        let raw = dir.join("box.raw");
        std::fs::write(&raw, vec![0u8; 4096]).unwrap();
        let vm = |read_only: bool| VmConfig {
            root_disk: Some(RootDisk { read_only, ..disk(None, &raw, "raw") }),
            ..crate::tests::test_vm()
        };
        let meta = std::fs::metadata(&raw).unwrap();
        let lock = std::fs::canonicalize(&dir).unwrap().join(format!(
            ".gondolin-disk-{}-{}.lock",
            meta.dev(),
            meta.ino()
        ));
        // set explicitly (a umask of 077 would otherwise make it private)
        let held = lock_own_disk(&vm(false)).unwrap().unwrap();
        assert_eq!(std::fs::metadata(&lock).unwrap().permissions().mode() & 0o777, 0o644);
        drop(held);
        // a read-only directory without a lock file: unlocked, both ways
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let readonly_dir = (lock_own_disk(&vm(false)), lock_own_disk(&vm(true)));
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(readonly_dir.0, Ok(None)), "{:?}", readonly_dir.0);
        assert!(matches!(readonly_dir.1, Ok(None)), "{:?}", readonly_dir.1);
        // an existing lock file this process may not open
        std::fs::write(&lock, b"").unwrap();
        std::fs::set_permissions(&lock, std::fs::Permissions::from_mode(0o000)).unwrap();
        let writer = lock_own_disk(&vm(false));
        let reader = lock_own_disk(&vm(true));
        std::fs::set_permissions(&lock, std::fs::Permissions::from_mode(0o644)).unwrap();
        // SAFETY: geteuid has no preconditions
        if unsafe { libc::geteuid() } != 0 {
            let err = writer.unwrap_err();
            assert!(err.contains("not used without its lock"), "{err}");
            assert!(matches!(reader, Ok(None)), "{reader:?}");
        }
    }

    /// An own disk named through a symlink is attached (and later moved by
    /// an export) as the file itself: moving the link would leave the data
    /// behind, or make the file a link to itself when the checkpoint path
    /// is the file.
    #[test]
    fn own_disks_behind_symlinks_are_the_files_themselves() {
        let t = TempDir::new("ownlink");
        let real = t.0.join("real.qcow2");
        std::fs::write(&real, qcow2::new_image(1 << 20, None).unwrap()).unwrap();
        let alias = t.0.join("alias.qcow");
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let mut vm =
            VmConfig { root_disk: Some(disk(None, &alias, "qcow2")), ..crate::tests::test_vm() };
        let p = prepare(&mut vm, &t.0, true, None).unwrap();
        let canonical = std::fs::canonicalize(&real).unwrap();
        assert_eq!(vm.root_disk.unwrap().path, canonical.display().to_string());
        assert_eq!(p.overlay.unwrap().path, canonical);
    }

    /// A raw disk with an ext4 superblock: `recover` sets the journal's
    /// needs-recovery flag.
    fn ext4_disk(path: &Path, recover: bool) {
        let mut data = vec![0u8; 1 << 20];
        data[1024 + 0x38..1024 + 0x3a].copy_from_slice(&EXT4_MAGIC.to_le_bytes());
        let incompat: u32 = 0x2 | if recover { EXT4_INCOMPAT_RECOVER } else { 0 };
        data[1024 + 0x60..1024 + 0x64].copy_from_slice(&incompat.to_le_bytes());
        std::fs::write(path, data).unwrap();
    }

    #[test]
    fn needs_recovery_reads_ext4_superblocks_through_qcow2() {
        let t = TempDir::new("sb");
        let raw = t.0.join("box.raw");
        std::fs::write(&raw, vec![0u8; 1 << 20]).unwrap();
        assert!(!ext4_needs_recovery(&raw, Format::Raw).unwrap());
        // the flag bit without the ext4 magic is not ext4
        let mut data = vec![0u8; 1 << 20];
        data[1024 + 0x60] = 0x4;
        std::fs::write(&raw, &data).unwrap();
        assert!(!ext4_needs_recovery(&raw, Format::Raw).unwrap());
        ext4_disk(&raw, false);
        assert!(!ext4_needs_recovery(&raw, Format::Raw).unwrap());
        ext4_disk(&raw, true);
        assert!(ext4_needs_recovery(&raw, Format::Raw).unwrap());
        let top = t.0.join("top.qcow2");
        qcow2::create_overlay(&top, &raw.display().to_string(), Format::Raw, None).unwrap();
        assert!(ext4_needs_recovery(&top, Format::Qcow2).unwrap());
        // unreadable: an error, never "clean"
        assert!(ext4_needs_recovery(&t.0.join("missing"), Format::Raw).is_err());
    }

    #[test]
    fn firecracker_refuses_read_only_disks_that_need_recovery() {
        let t = TempDir::new("fcrecover");
        let raw = t.0.join("box.raw");
        ext4_disk(&raw, false);
        let mut vm = raw_vm(None, &raw);
        vm.root_disk.as_mut().unwrap().read_only = true;
        prepare_raw(&mut vm.clone(), &t.0).unwrap();
        ext4_disk(&raw, true);
        let err = prepare_raw(&mut vm.clone(), &t.0).unwrap_err();
        assert!(err.contains("needs its journal replayed") && err.contains("e2fsck"), "{err}");
        // an image rootfs in `readonly` mode, or below the guest's overlay
        // (`memory`, `cow`): attached read-only as well
        for mode in ["readonly", "memory", "cow"] {
            let err = prepare_raw(&mut raw_vm(Some(mode), &raw), &t.0).unwrap_err();
            assert!(err.contains("needs its journal replayed"), "{mode}: {err}");
        }
        // writable: the guest replays it (also a copy to grow)
        let mut rw = raw_vm(None, &raw);
        prepare_raw(&mut rw, &t.0).unwrap();
        let mut grown = raw_vm(Some("cow"), &raw);
        grown.root_disk.as_mut().unwrap().size = Some(2 << 20);
        prepare_raw(&mut grown, &t.0).unwrap();
    }

    /// Compressed clusters are read here (zlib): a compressed disk's
    /// superblock says whether it needs a replay, so on QEMU with an image
    /// that cannot take a view a dirty one is refused at once (it could
    /// not boot) and a clean one is a read-only device. One that cannot be
    /// read here (another compression type) is never taken for clean: a
    /// view on krun, a read-only device as before on QEMU without a view.
    #[test]
    fn compressed_superblocks_are_read_unreadable_ones_become_views() {
        let t = TempDir::new("compressed");
        let convert = |recover: bool, extra: &[&str], name: &str| -> Option<PathBuf> {
            let raw = t.0.join(format!("{name}.raw"));
            ext4_disk(&raw, recover);
            let out = t.0.join(format!("{name}.qcow2"));
            let ok = std::process::Command::new("qemu-img")
                .args(["convert", "-f", "raw", "-O", "qcow2", "-c"])
                .args(extra)
                .arg(&raw)
                .arg(&out)
                .status()
                .is_ok_and(|s| s.success());
            ok.then_some(out)
        };
        let Some(dirty) = convert(true, &[], "dirty") else {
            eprintln!("skipped: no qemu-img");
            return;
        };
        let clean = convert(false, &[], "clean").unwrap();
        assert!(ext4_needs_recovery(&dirty, Format::Qcow2).unwrap());
        assert!(!ext4_needs_recovery(&clean, Format::Qcow2).unwrap());
        let old_image = |path: &Path| VmConfig {
            root_disk: Some(RootDisk { read_only: true, ..disk(None, path, "qcow2") }),
            initrd_path: "/nowhere/initramfs.cpio.lz4".into(),
            ..crate::tests::test_vm()
        };
        let err = prepare(&mut old_image(&dirty), &t.0, false, None).unwrap_err();
        assert!(err.contains("needs its journal replayed") && err.contains("e2fsck"), "{err}");
        let mut vm = old_image(&clean);
        assert!(!prepare(&mut vm, &t.0, false, None).unwrap().mount_ro);
        let d = vm.root_disk.unwrap();
        assert!(d.read_only && !d.snapshot);

        let Some(zstd) = convert(true, &["-o", "compression_type=zstd"], "zstd") else {
            eprintln!("skipped: qemu-img without zstd");
            return;
        };
        let err = ext4_needs_recovery(&zstd, Format::Qcow2).unwrap_err();
        assert!(err.contains("superblock"), "{err}");
        let mut vm = VmConfig {
            root_disk: Some(RootDisk { read_only: true, ..disk(None, &zstd, "qcow2") }),
            ..crate::tests::test_vm()
        };
        assert!(prepare(&mut vm, &t.0, true, None).unwrap().mount_ro);
        let mut vm = old_image(&zstd);
        let p = prepare(&mut vm, &t.0, false, None).unwrap();
        assert!(!p.mount_ro);
        let d = vm.root_disk.unwrap();
        assert!(d.read_only && !d.snapshot);
    }

    /// A read-only disk whose journal needs replaying is a view: below a
    /// throwaway writable layer the guest's kernel replays it, the disk
    /// itself stays as it is. A clean one stays a read-only device.
    #[test]
    fn read_only_disks_that_need_recovery_become_views() {
        let t = TempDir::new("roview");
        // an own disk is its real file: compared by its canonical path
        let raw = std::fs::canonicalize(&t.0).unwrap().join("box.raw");
        ext4_disk(&raw, true);
        let before = std::fs::read(&raw).unwrap();
        let ro = |d: RootDisk| RootDisk { read_only: true, ..d };
        let vm_with = |d: RootDisk, initrd: &str| VmConfig {
            root_disk: Some(d),
            initrd_path: initrd.into(),
            ..crate::tests::test_vm()
        };

        // krun: a qcow2 overlay in the session directory, never a checkpoint
        let mut vm = vm_with(ro(disk(None, &raw, "raw")), "/k");
        let p = prepare(&mut vm, &t.0, true, None).unwrap();
        assert_eq!(p, PreparedDisk { overlay: None, mount_ro: true });
        let d = vm.root_disk.clone().unwrap();
        assert_eq!(d.path, t.0.join("rootfs-view.qcow2").display().to_string());
        assert_eq!((d.format.as_str(), d.read_only, d.snapshot), ("qcow2", false, false));
        let header = qcow2::read_header(Path::new(&d.path)).unwrap();
        assert_eq!(header.backing_file.as_deref(), Some(raw.display().to_string().as_str()));

        // QEMU: snapshot=on, only with an image whose initramfs knows `ro`
        let mut vm = vm_with(ro(disk(None, &raw, "raw")), "/k");
        let err = prepare(&mut vm, &t.0, false, None).unwrap_err();
        assert!(err.contains("no manifest.json beside the initramfs"), "{err}");
        let image = t.0.join("image");
        std::fs::create_dir_all(&image).unwrap();
        let initrd = image.join("initramfs.cpio.lz4");
        std::fs::write(&initrd, b"an initramfs").unwrap();
        let sum = gondolin_assets::manifest::sha256_file(&initrd).unwrap();
        let manifest = |features: &str, initramfs: &str, sum: &str| {
            let m = format!(
                r#"{{"features":[{features}],"assets":{{"kernel":"vmlinuz-virt","initramfs":"{initramfs}","rootfs":"rootfs.ext4"}},"checksums":{{"kernel":"","initramfs":"{sum}","rootfs":""}}}}"#
            );
            std::fs::write(image.join("manifest.json"), m).unwrap();
        };
        let refused = |why: &str| {
            let mut vm = vm_with(ro(disk(None, &raw, "raw")), initrd.to_str().unwrap());
            let err = prepare(&mut vm, &t.0, false, None).unwrap_err();
            assert!(err.contains(why), "{err}");
        };
        // the manifest beside the initramfs decides (not the kernel's): it
        // must describe this initramfs and list the feature
        manifest(r#""vsock""#, "initramfs.cpio.lz4", &sum);
        refused("lists no \"root-ro\" feature");
        manifest(r#""vsock","root-ro""#, "other.cpio.lz4", &sum);
        refused("describes another initramfs");
        manifest(r#""vsock","root-ro""#, "initramfs.cpio.lz4", &"0".repeat(64));
        refused("does not match the checksum");
        // incomplete evidence is no evidence: no checksum, no name
        manifest(r#""vsock","root-ro""#, "initramfs.cpio.lz4", "");
        refused("has no initramfs checksum");
        std::fs::write(image.join("manifest.json"), r#"{"features":["root-ro"]}"#).unwrap();
        refused("names no initramfs");
        // there but not usable: said so, not "no manifest"
        std::fs::write(image.join("manifest.json"), r#"{"features":["root-ro"],"assets":{}}"#)
            .unwrap();
        refused("cannot be read or parsed");
        std::fs::write(image.join("manifest.json"), "not json").unwrap();
        refused("cannot be read or parsed");
        manifest(r#""vsock","root-ro""#, "initramfs.cpio.lz4", &sum);
        let kernel = initrd.display().to_string();
        let mut vm = vm_with(ro(disk(None, &raw, "raw")), &kernel);
        let p = prepare(&mut vm, &t.0, false, None).unwrap();
        assert_eq!(p, PreparedDisk { overlay: None, mount_ro: true });
        let d = vm.root_disk.clone().unwrap();
        assert_eq!(
            (d.path.as_str(), d.read_only, d.snapshot),
            (raw.to_str().unwrap(), false, true)
        );

        // rootfs.mode readonly: an image rootfs a VM once used read-write
        let mut vm = vm_with(ro(disk(Some("readonly"), &raw, "raw")), &kernel);
        assert!(prepare(&mut vm, &t.0, true, None).unwrap().mount_ro);

        // a clean disk: attached read-only as before, with any image
        ext4_disk(&raw, false);
        for krun in [true, false] {
            let mut vm = vm_with(ro(disk(None, &raw, "raw")), "/k");
            assert_eq!(prepare(&mut vm, &t.0, krun, None).unwrap(), PreparedDisk::default());
            let d = vm.root_disk.clone().unwrap();
            assert!(d.read_only && !d.snapshot && d.path == raw.display().to_string());
        }
        // growing a read-only disk is refused before anything
        let mut vm = vm_with(RootDisk { size: Some(2 << 20), ..ro(disk(None, &raw, "raw")) }, "/k");
        assert!(prepare(&mut vm, &t.0, true, None).unwrap_err().contains("writable"));
        ext4_disk(&raw, true);
        assert_eq!(std::fs::read(&raw).unwrap(), before);
    }

    #[test]
    fn own_disks_and_qcow2_bases_are_validated() {
        let t = TempDir::new("own");
        let raw = t.0.join("base.raw");
        std::fs::write(&raw, vec![0u8; 1 << 20]).unwrap();
        let mine = t.0.join("mine.qcow2");
        let raw_name = raw.display().to_string();
        let mid = t.0.join("mid.qcow2");
        craft_qcow2(&mid, 1 << 20, Some((&raw_name, "raw")), data_file);
        let mid_name = mid.display().to_string();
        let cases = [
            ((raw_name.as_str(), ""), "without a backing format"),
            ((raw_name.as_str(), "vmdk"), "unsupported backing format"),
            (("nbd:localhost:10809", "raw"), "not a file path"),
            (("/dev/null", "raw"), "not a regular file"),
            ((mid_name.as_str(), "qcow2"), "external data file"),
        ];
        for ((name, format), want) in cases {
            craft_qcow2(&mine, 1 << 20, Some((name, format)), |h| {
                if format.is_empty() {
                    h.extensions.clear();
                }
            });
            for mode in [None, Some("cow"), Some("readonly"), Some("memory")] {
                let err = prepare_disk(disk(mode, &mine, "qcow2"), &t.0, None).unwrap_err();
                assert!(err.contains(want), "{name} {mode:?}: {err}");
            }
        }
        craft_qcow2(&mine, 1 << 20, None, data_file);
        let err = prepare_disk(disk(None, &mine, "qcow2"), &t.0, None).unwrap_err();
        assert!(err.contains("external data file"), "{err}");
        // a raw disk is attached as raw: nothing to follow
        prepare_disk(disk(None, &mine, "raw"), &t.0, None).unwrap();
        craft_qcow2(&mine, 1 << 20, Some((&raw_name, "raw")), |_| {});
        prepare_disk(disk(None, &mine, "qcow2"), &t.0, None).unwrap();
        prepare_disk(disk(Some("cow"), &mine, "qcow2"), &t.0, None).unwrap();
    }

    #[test]
    fn formats() {
        assert_eq!(infer_format("/x/root.QCOW2"), "qcow2");
        assert_eq!(infer_format("/x/rootfs.ext4"), "raw");
    }

    #[test]
    fn modes_without_overlay() {
        let t = TempDir::new("modes");
        let rootfs = t.0.join("rootfs.ext4");
        std::fs::write(&rootfs, b"").unwrap();
        let rootfs = rootfs.display().to_string();
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(RootDisk {
            path: rootfs.clone(),
            format: String::new(),
            read_only: false,
            snapshot: false,
            mode: Some("memory".into()),
            size: None,
        });
        let dir = std::env::temp_dir();
        prepare(&mut vm, &dir, false, None).unwrap();
        let disk = vm.root_disk.as_ref().unwrap();
        assert!(disk.snapshot && disk.format == "raw" && disk.mode.is_none());

        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(RootDisk {
            path: rootfs,
            format: "raw".into(),
            read_only: false,
            snapshot: false,
            mode: Some("readonly".into()),
            size: Some(1 << 30),
        });
        assert!(prepare(&mut vm, &dir, false, None).unwrap_err().contains("writable"));
    }

    #[test]
    fn overlays_resize_and_checkpoints() {
        let dir = std::env::temp_dir().join(format!("gondolind-rootdisk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let rootfs = dir.join("rootfs.ext4");
        std::fs::write(&rootfs, vec![0x5a; 1 << 20]).unwrap();
        let disk = |mode: &str, path: &Path, size: Option<u64>| RootDisk {
            path: path.display().to_string(),
            format: String::new(),
            read_only: false,
            snapshot: false,
            mode: Some(mode.into()),
            size,
        };

        // cow + size: an overlay on the rootfs, grown
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(disk("cow", &rootfs, Some(64 << 20)));
        let overlay = prepare(&mut vm, &dir, false, None).unwrap().overlay.unwrap();
        assert_eq!(overlay.base, Some((rootfs.clone(), Format::Raw)));
        let d = vm.root_disk.as_ref().unwrap();
        assert_eq!(
            (d.format.as_str(), d.path.clone()),
            ("qcow2", overlay.path.display().to_string())
        );
        assert_eq!(qcow2::virtual_size(&overlay.path, Format::Qcow2).unwrap(), 64 << 20);
        assert_eq!(qcow2::backing_path(&overlay.path).unwrap(), Some(rootfs.clone()));
        assert!(!collapse_onto(&overlay.path, &rootfs, Format::Raw).unwrap());

        // an imported checkpoint (trailer, foreign backing name) below a fresh overlay
        let imported = dir.join("imported.qcow2");
        std::fs::rename(&overlay.path, &imported).unwrap();
        qcow2::set_backing(&imported, Some(("/elsewhere/rootfs.ext4", Format::Raw))).unwrap();
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new().append(true).open(&imported).unwrap();
            f.write_all(b"{}GONDCPT1").unwrap();
            f.write_all(&2u64.to_be_bytes()).unwrap();
        }
        let sub = dir.join("session");
        std::fs::create_dir_all(&sub).unwrap();
        let mut vm = crate::tests::test_vm();
        vm.root_disk = Some(disk("checkpoint", &rootfs, None));
        let overlay = prepare(&mut vm, &sub, true, Some(&imported)).unwrap().overlay.unwrap();
        assert_eq!(overlay.base, Some((rootfs.clone(), Format::Raw)));
        assert_eq!(qcow2::backing_path(&imported).unwrap(), Some(rootfs.clone()));
        assert_eq!(qcow2::backing_path(&overlay.path).unwrap(), Some(imported.clone()));
        assert_eq!(qcow2::virtual_size(&overlay.path, Format::Qcow2).unwrap(), 64 << 20);
        // the export collapses the chain onto the rootfs
        assert!(overlay.collapse().unwrap());
        assert_eq!(qcow2::backing_path(&overlay.path).unwrap(), Some(rootfs.clone()));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
