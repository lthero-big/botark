//! Durable file access for the management directories.

use super::types::{ManageCode, ManageResult};
use crate::crypto::random_hex;
use std::collections::BTreeMap;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    /// Nothing has been written yet.
    Before,
    /// The new file is in place, its directory entry is not synced yet.
    Renamed,
    /// File and directory entry are durable.
    Synced,
    /// Decrypted content is in memory and has not been returned yet.
    Decrypted,
}

type Fault = Arc<dyn Fn(&str, Stage) -> bool + Send + Sync>;

/// Test hook. Production code never sets one.
#[derive(Clone, Default)]
pub struct FaultHook(pub Option<Fault>);

impl fmt::Debug for FaultHook {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "FaultHook({})", self.0.is_some())
    }
}

/// Bytes handed to the filesystem, by kind of file. `watermark` lives in tmpfs.
#[derive(Debug, Clone, Default)]
pub struct IoStats {
    pub writes: BTreeMap<&'static str, (u64, u64)>,
    pub renames: u64,
    pub dir_syncs: u64,
}

pub(super) struct Io {
    fault: FaultHook,
    stats: Mutex<IoStats>,
}

fn failed<E>(_: E) -> ManageCode {
    ManageCode::StorageFailed
}

impl Io {
    pub fn new(fault: FaultHook) -> Self {
        Self {
            fault,
            stats: Mutex::default(),
        }
    }

    pub fn stats(&self) -> IoStats {
        self.stats.lock().unwrap().clone()
    }

    pub fn step(&self, kind: &'static str, stage: Stage) -> ManageResult<()> {
        if self.fault.0.as_ref().is_some_and(|f| f(kind, stage)) {
            return Err(ManageCode::StorageFailed.into());
        }
        Ok(())
    }

    fn count(&self, kind: &'static str, bytes: usize) {
        let mut stats = self.stats.lock().unwrap();
        let entry = stats.writes.entry(kind).or_default();
        entry.0 += 1;
        entry.1 += bytes as u64;
    }

    /// Replaces `path`. The file and its directory are both synced before this returns, so a power
    /// cut cannot bring the previous content back.
    pub fn replace(&self, kind: &'static str, path: &Path, bytes: &[u8]) -> ManageResult<()> {
        self.step(kind, Stage::Before)?;
        let parent = path.parent().ok_or(ManageCode::StorageFailed)?;
        let tmp = parent.join(format!(".{}.tmp", random_hex(16)));
        let written = (|| -> std::io::Result<()> {
            let mut file = private_file(&tmp)?;
            file.write_all(bytes)?;
            match_owner(&tmp, parent)?;
            file.sync_all()?;
            fs::rename(&tmp, path)
        })();
        if written.is_err() {
            let _ = fs::remove_file(&tmp);
            return Err(ManageCode::StorageFailed.into());
        }
        self.count(kind, bytes.len());
        self.stats.lock().unwrap().renames += 1;
        self.step(kind, Stage::Renamed)?;
        self.sync_dir(parent)?;
        self.step(kind, Stage::Synced)
    }

    /// Removes files that may already be gone, then syncs their directory once.
    pub fn remove_all<'a>(
        &self,
        kind: &'static str,
        dir: &Path,
        names: impl IntoIterator<Item = &'a str>,
    ) -> ManageResult<()> {
        self.step(kind, Stage::Before)?;
        let mut any = false;
        for name in names {
            match fs::remove_file(dir.join(name)) {
                Ok(()) => any = true,
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(failed(e).into()),
            }
            self.step(kind, Stage::Renamed)?;
        }
        if any {
            self.sync_dir(dir)?;
        }
        self.step(kind, Stage::Synced)
    }

    pub fn append(&self, kind: &'static str, path: &Path, bytes: &[u8]) -> ManageResult<()> {
        self.step(kind, Stage::Before)?;
        let created = !path.exists();
        let mut options = OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(path).map_err(failed)?;
        file.write_all(bytes).map_err(failed)?;
        file.sync_all().map_err(failed)?;
        self.count(kind, bytes.len());
        if created {
            self.sync_dir(path.parent().ok_or(ManageCode::StorageFailed)?)?;
        }
        Ok(())
    }

    pub fn sync_dir(&self, dir: &Path) -> ManageResult<()> {
        File::open(dir).and_then(|d| d.sync_all()).map_err(failed)?;
        self.stats.lock().unwrap().dir_syncs += 1;
        Ok(())
    }
}

fn private_file(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

/// The operator tool runs as root and must not leave files the Hub user cannot read.
pub(super) fn match_owner(path: &Path, parent: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let (dir, file) = (fs::metadata(parent)?, fs::metadata(path)?);
        if (dir.uid(), dir.gid()) != (file.uid(), file.gid()) && file.uid() == 0 {
            std::os::unix::fs::chown(path, Some(dir.uid()), Some(dir.gid()))?;
        }
    }
    #[cfg(not(unix))]
    let _ = (path, parent);
    Ok(())
}

pub(super) fn read_optional(path: &Path) -> ManageResult<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(failed(e).into()),
    }
}

pub(super) fn list(dir: &Path) -> ManageResult<Vec<String>> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(failed(e).into()),
    };
    let mut names = Vec::new();
    for entry in entries {
        let name = entry.map_err(failed)?.file_name();
        // A name we could not have written is reported, not skipped.
        names.push(name.to_string_lossy().into_owned());
    }
    names.sort();
    Ok(names)
}

pub(super) fn private_dir(dir: &Path) -> ManageResult<()> {
    if dir.is_dir() {
        return Ok(());
    }
    let parent = dir.parent().ok_or(ManageCode::StorageFailed)?;
    if !parent.is_dir() {
        private_dir(parent)?;
    }
    fs::create_dir(dir).map_err(failed)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(failed)?;
    }
    match_owner(dir, parent).map_err(failed)?;
    File::open(parent)
        .and_then(|d| d.sync_all())
        .map_err(failed)?;
    Ok(())
}

/// Checks the running kernel offers what the gate relies on. Linux with glibc only: elsewhere the
/// feature stays off.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub(super) mod sys {
    use std::ffi::CString;
    use std::fs::File;
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::Path;

    fn c_path(path: &Path) -> Option<CString> {
        CString::new(path.as_os_str().as_bytes()).ok()
    }

    /// For reading, a file or a directory, but not through a symlink and never waiting for a pipe.
    /// What is then asked about the descriptor cannot be exchanged in between.
    pub fn open(path: &Path) -> Option<File> {
        let mut options = File::options();
        options.read(true);
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        options.open(path).ok()
    }

    pub fn is_tmpfs(file: &File) -> bool {
        // SAFETY: statfs is plain old data, the descriptor is open for the duration of the call.
        unsafe {
            let mut out: libc::statfs = std::mem::zeroed();
            libc::fstatfs(file.as_raw_fd(), &mut out) == 0
                && out.f_type as i64 == libc::TMPFS_MAGIC as i64
        }
    }

    /// Whether this process could create or replace entries here right now.
    pub fn writable(path: &Path) -> bool {
        let Some(path) = c_path(path) else {
            return true;
        };
        // SAFETY: `path` is NUL terminated and outlives the call.
        unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
    }

    /// Advisory lock, released when the file is closed (also when the process dies).
    pub fn lock(file: &File, wait: bool) -> bool {
        let op = libc::LOCK_EX | if wait { 0 } else { libc::LOCK_NB };
        // SAFETY: the descriptor is open for the duration of the call.
        unsafe { libc::flock(file.as_raw_fd(), op) == 0 }
    }

    pub const SUPPORTED: bool = true;
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub(super) mod sys {
    use std::fs::File;
    use std::path::Path;
    pub fn open(_: &Path) -> Option<File> {
        None
    }
    pub fn is_tmpfs(_: &File) -> bool {
        false
    }
    pub fn writable(_: &Path) -> bool {
        true
    }
    pub fn lock(_: &File, _: bool) -> bool {
        false
    }
    pub const SUPPORTED: bool = false;
}

pub(super) fn open_lock(path: &Path, wait: bool) -> Option<File> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(path).ok()?;
    let _ = match_owner(path, path.parent()?);
    sys::lock(&file, wait).then_some(file)
}
