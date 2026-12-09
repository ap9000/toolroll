//! Hardened Git execution, pinned directory-descriptor (`DirFd`) operations, and OS checkout locks.
//!
//! Shared by `worktree_pool`, `landed_cleanup`, and `checkout_cleanup` so every Git inspection,
//! worktree creation, removal, ref deletion, and broken-checkout set-aside runs through ONE
//! hardened implementation:
//! - `DirFd` wraps an open directory descriptor (`O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`)
//!   and executes `openat`, `mkdirat`, `fstatat(AT_SYMLINK_NOFOLLOW)`, `renameat`, and `unlinkat`
//!   so directory moves and file writes can never be redirected by a swapped symlink.
//! - `CheckoutLock` acquires the exact `~/.toolroll/git-views/locks/<sha256(key)>.lockdb`
//!   `BEGIN IMMEDIATE` lock shared with TS `src/git-views.ts` (released by the OS on process exit).
//! - `GitView` freezes repository config (`config` + folded `config.worktree`), `info/*`, and
//!   per-worktree `WORKTREE_STATE` into a private fenced directory under `~/.toolroll/git-views/`,
//!   runs `git_guard::{pinned_walk, check_config_include, check_lfs_config, has_nested_repo}` and
//!   a deny-by-default `git config --list` audit, and carries back state via `DirFd` `renameat`.

use crate::git_guard::{
    check_config_include, check_lfs_config, has_nested_repo, pinned_walk, SwappedEntry,
};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::ffi::{CStr, CString, OsStr};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const REFUSED_CODE: i32 = 128;
pub const REFUSED_PREFIX: &str = "Toolroll won't run git here: ";
pub const WORKTREE_TIMEOUT_MS: u64 = 60_000;
pub const INCIDENT_QUIET_MS: u64 = 10 * 60_000;
const MAX_REGULAR_FILE_BYTES: u64 = 4 * 1024 * 1024;
static NONCE_SEQ: AtomicU64 = AtomicU64::new(1);

const COMMON_NAMES: &[&str] = &[
    "branches",
    "gc.pid",
    "logs",
    "lost-found",
    "modules",
    "objects",
    "packed-refs",
    "reftable",
    "refs",
    "remotes",
    "rr-cache",
    "shallow",
    "svn",
    "worktrees",
];

const ADMIN_LINKED: &[&str] = &["index", "logs", "refs", "reftable"];

const WORKTREE_STATE: &[&str] = &[
    "HEAD",
    "ORIG_HEAD",
    "MERGE_HEAD",
    "MERGE_MSG",
    "MERGE_MODE",
    "MERGE_RR",
    "AUTO_MERGE",
    "FETCH_HEAD",
    "COMMIT_EDITMSG",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
    "SQUASH_MSG",
    "TAG_EDITMSG",
    "BISECT_LOG",
    "BISECT_START",
    "BISECT_TERMS",
    "BISECT_EXPECTED_REV",
    "BISECT_ANCESTORS_OK",
    "BISECT_NAMES",
    "BISECT_RUN",
    "BISECT_HEAD",
];

const WORKTREE_STATE_DIRS: &[&str] = &["sequencer", "rebase-merge", "rebase-apply"];

pub const TEARDOWN_FLAGS: &[&str] = &[
    "--no-optional-locks",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "credential.helper=",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "submodule.recurse=false",
];

pub const WRITE_VIEW_FLAGS: &[&str] = &[
    "-c",
    "worktree.useRelativePaths=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "core.splitIndex=false",
];

#[derive(Debug, Clone)]
pub struct GitExecResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

impl GitExecResult {
    pub fn refused(why: impl Into<String>) -> Self {
        Self {
            code: REFUSED_CODE,
            stdout: String::new(),
            stderr: format!("{REFUSED_PREFIX}{}\n", why.into()),
            timed_out: false,
        }
    }

    pub fn refusal(&self) -> Option<&str> {
        if self.code == REFUSED_CODE {
            self.stderr
                .strip_prefix(REFUSED_PREFIX)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
        } else {
            None
        }
    }

    pub fn first_stderr_line(&self) -> String {
        self.stderr
            .trim()
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .to_string()
    }
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if let Ok(mut f) = File::open("/dev/urandom") {
        let _ = f.read_exact(&mut buf);
    } else {
        let seq = NONCE_SEQ.fetch_add(1, Ordering::Relaxed);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let mut h = Sha256::new();
        h.update(std::process::id().to_le_bytes());
        h.update(seq.to_le_bytes());
        h.update(now.to_le_bytes());
        let dig = h.finalize();
        for (i, b) in buf.iter_mut().enumerate() {
            *b = dig[i % dig.len()];
        }
    }
    hex_encode(&buf)
}

pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex_encode(&h.finalize())
}

// ============================================================================
// Pinned Directory Descriptor (`DirFd`) — O_NOFOLLOW / openat / renameat / unlinkat
// ============================================================================

/// Owned directory file descriptor opened with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`.
#[derive(Debug)]
pub struct DirFd {
    fd: RawFd,
}

impl Drop for DirFd {
    fn drop(&mut self) {
        if self.fd >= 0 {
            // SAFETY: `self.fd` is an exclusively owned valid file descriptor.
            unsafe {
                libc::close(self.fd);
            }
        }
    }
}

impl AsRawFd for DirFd {
    fn as_raw_fd(&self) -> RawFd {
        self.fd
    }
}

fn validate_single_component(name: &str) -> io::Result<CString> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid single path component: {name:?}"),
        ));
    }
    CString::new(name.as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL byte in path component"))
}

fn path_to_cstring(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL byte in path"))
}

impl DirFd {
    /// Open `path` directly with `O_NOFOLLOW` on its leaf component (refuses symlink leaf).
    pub fn open_nofollow(path: &Path) -> io::Result<Self> {
        let c = path_to_cstring(path)?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        // SAFETY: `c` is a valid NUL-terminated path.
        let fd = unsafe { libc::open(c.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { fd })
    }

    /// Verify every ancestor component from `/` to `path` is a real directory (not a symlink)
    /// using `lstat` (works even when intermediate macOS system folders like `/private/var/folders`
    /// are execute-only `0711`), then open `path` itself with `O_DIRECTORY | O_NOFOLLOW` and
    /// confirm the opened descriptor's `(dev, ino)` matches the verified leaf.
    pub fn open_strict_absolute(path: &Path) -> io::Result<Self> {
        if !path.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "path must be absolute",
            ));
        }
        let mut cur = PathBuf::from("/");
        let mut leaf_dev_ino: Option<(u64, u64)> = None;
        for comp in path.components() {
            match comp {
                Component::RootDir => {
                    let meta = fs::symlink_metadata(&cur)?;
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "root is not a dir",
                        ));
                    }
                    leaf_dev_ino = Some((meta.dev(), meta.ino()));
                }
                Component::CurDir => {}
                Component::ParentDir => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "path contains '..'",
                    ));
                }
                Component::Normal(seg) => {
                    cur.push(seg);
                    let meta = fs::symlink_metadata(&cur)?;
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            format!(
                                "component {} is a symlink or not a directory",
                                cur.display()
                            ),
                        ));
                    }
                    leaf_dev_ino = Some((meta.dev(), meta.ino()));
                }
                Component::Prefix(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "unsupported path prefix",
                    ));
                }
            }
        }
        let fd = Self::open_nofollow(&cur)?;
        let opened_id = fd.dev_ino()?;
        if leaf_dev_ino != Some(opened_id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "directory identity changed while opening",
            ));
        }
        Ok(fd)
    }

    /// Open a direct child directory without following symlinks.
    pub fn openat_dir(&self, name: &str) -> io::Result<Self> {
        let c = validate_single_component(name)?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        // SAFETY: `self.fd` is a valid dirfd; `c` is a single component name.
        let fd = unsafe { libc::openat(self.fd, c.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { fd })
    }

    /// Create a direct child directory (if absent) and open it with `O_NOFOLLOW`.
    pub fn mkdirat_and_open(&self, name: &str, mode: libc::mode_t) -> io::Result<Self> {
        let c = validate_single_component(name)?;
        // SAFETY: `self.fd` is a valid dirfd; `c` is a single component name.
        let rc = unsafe { libc::mkdirat(self.fd, c.as_ptr(), mode) };
        if rc != 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EEXIST) {
                return Err(err);
            }
        }
        self.openat_dir(name)
    }

    /// Create a brand-new direct child directory (failing if it already exists!) and open it with `O_NOFOLLOW`.
    pub fn mkdirat_excl_and_open(&self, name: &str, mode: libc::mode_t) -> io::Result<Self> {
        let c = validate_single_component(name)?;
        // SAFETY: `self.fd` is a valid dirfd; `c` is a single component name.
        let rc = unsafe { libc::mkdirat(self.fd, c.as_ptr(), mode) };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        self.openat_dir(name)
    }

    /// Device and inode of this pinned directory descriptor.
    pub fn dev_ino(&self) -> io::Result<(u64, u64)> {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: `self.fd` is valid; `st` is valid writable memory.
        if unsafe { libc::fstat(self.fd, &mut st) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((st.st_dev as u64, st.st_ino as u64))
    }

    /// `fstatat(..., AT_SYMLINK_NOFOLLOW)` on a direct child entry.
    pub fn fstatat_nofollow(&self, name: &str) -> io::Result<libc::stat> {
        let c = validate_single_component(name)?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: `self.fd` is valid; `c` is NUL-terminated; `st` is writable.
        if unsafe { libc::fstatat(self.fd, c.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(st)
    }

    /// Check if a direct child exists (without following symlinks).
    pub fn entry_exists_nofollow(&self, name: &str) -> bool {
        self.fstatat_nofollow(name).is_ok()
    }

    /// Open a direct child regular file read-only without following symlinks or blocking on FIFOs.
    pub fn openat_file_ro(&self, name: &str) -> io::Result<File> {
        let c = validate_single_component(name)?;
        let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
        // SAFETY: `self.fd` is a valid dirfd; `c` is a single component name.
        let fd = unsafe { libc::openat(self.fd, c.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `fd` is freshly opened and exclusively owned.
        let file = unsafe { File::from_raw_fd(fd) };
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "entry is not a regular file",
            ));
        }
        Ok(file)
    }

    /// Read a direct child regular file up to `max_bytes` without following symlinks.
    pub fn read_file_bounded(&self, name: &str, max_bytes: u64) -> io::Result<Vec<u8>> {
        let file = self.openat_file_ro(name)?;
        let meta = file.metadata()?;
        if meta.len() > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "file exceeds size limit",
            ));
        }
        let mut buf = Vec::with_capacity(meta.len() as usize);
        file.take(max_bytes + 1).read_to_end(&mut buf)?;
        if buf.len() as u64 > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "file exceeds size limit",
            ));
        }
        Ok(buf)
    }

    /// Create a brand-new direct child regular file exclusively (`O_CREAT | O_EXCL | O_NOFOLLOW`).
    pub fn create_file_excl(&self, name: &str, mode: libc::mode_t) -> io::Result<File> {
        let c = validate_single_component(name)?;
        let flags =
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        // SAFETY: `self.fd` is a valid dirfd; `c` is a single component name; mode passed as c_uint per variadic openat.
        let fd = unsafe { libc::openat(self.fd, c.as_ptr(), flags, mode as libc::c_uint) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `fd` is freshly opened and exclusively owned.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    /// Atomically write and publish a direct child file via `create_file_excl` + `renameat`.
    pub fn atomic_write_file(
        &self,
        name: &str,
        bytes: &[u8],
        mode: libc::mode_t,
    ) -> io::Result<()> {
        let tmp = format!(".tr-tmp-{}", random_hex(12));
        let mut f = self.create_file_excl(&tmp, mode)?;
        let write_res = f.write_all(bytes).and_then(|()| f.flush());
        drop(f);
        if let Err(err) = write_res {
            let _ = self.unlinkat(&tmp, false);
            return Err(err);
        }
        if let Err(err) = self.renameat_to(&tmp, self, name) {
            let _ = self.unlinkat(&tmp, false);
            return Err(err);
        }
        Ok(())
    }

    /// Rename `src_name` in `self` to `dst_name` in `dst_dir` using `renameat` on the two pinned dirfds.
    pub fn renameat_to(&self, src_name: &str, dst_dir: &DirFd, dst_name: &str) -> io::Result<()> {
        let c_src = validate_single_component(src_name)?;
        let c_dst = validate_single_component(dst_name)?;
        // SAFETY: both dirfds and CStrings are valid.
        if unsafe { libc::renameat(self.fd, c_src.as_ptr(), dst_dir.fd, c_dst.as_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Atomically rename `src_name` in `self` to `dst_name` in `dst_dir`, refusing to overwrite an
    /// existing destination (`RENAME_EXCL` on macOS, `RENAME_NOREPLACE` on Linux).
    pub fn renameat_noreplace(
        &self,
        src_name: &str,
        dst_dir: &DirFd,
        dst_name: &str,
    ) -> io::Result<()> {
        let c_src = validate_single_component(src_name)?;
        let c_dst = validate_single_component(dst_name)?;
        #[cfg(target_os = "macos")]
        {
            extern "C" {
                fn renameatx_np(
                    fromfd: libc::c_int,
                    from: *const libc::c_char,
                    tofd: libc::c_int,
                    to: *const libc::c_char,
                    flags: libc::c_uint,
                ) -> libc::c_int;
            }
            const RENAME_EXCL: libc::c_uint = 0x0000_0004;
            // SAFETY: both dirfds and CStrings are valid.
            if unsafe {
                renameatx_np(
                    self.fd,
                    c_src.as_ptr(),
                    dst_dir.fd,
                    c_dst.as_ptr(),
                    RENAME_EXCL,
                )
            } != 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
        #[cfg(target_os = "linux")]
        {
            const RENAME_NOREPLACE: libc::c_uint = 1;
            // SAFETY: both dirfds and CStrings are valid; Linux renameat2 syscall.
            let rc = unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    self.fd,
                    c_src.as_ptr(),
                    dst_dir.fd,
                    c_dst.as_ptr(),
                    RENAME_NOREPLACE,
                )
            };
            if rc != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            if dst_dir.entry_exists_nofollow(dst_name) {
                return Err(io::Error::from_raw_os_error(libc::EEXIST));
            }
            self.renameat_to(src_name, dst_dir, dst_name)
        }
    }

    /// Unlink a direct child file or empty directory via `unlinkat`.
    pub fn unlinkat(&self, name: &str, is_dir: bool) -> io::Result<()> {
        let c = validate_single_component(name)?;
        let flags = if is_dir { libc::AT_REMOVEDIR } else { 0 };
        // SAFETY: `self.fd` and `c` are valid.
        if unsafe { libc::unlinkat(self.fd, c.as_ptr(), flags) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// `fsync` this directory descriptor.
    pub fn fsync(&self) -> io::Result<()> {
        // SAFETY: `self.fd` is a valid open directory descriptor.
        if unsafe { libc::fsync(self.fd) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Read entry names directly from this pinned directory descriptor (`dup` + `fdopendir`).
    pub fn read_dir_names(&self) -> io::Result<Vec<String>> {
        // SAFETY: `dup` duplicates a valid open fd; `fdopendir` takes ownership of `dup_fd`.
        let dup_fd = unsafe { libc::dup(self.fd) };
        if dup_fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let dir = unsafe { libc::fdopendir(dup_fd) };
        if dir.is_null() {
            let err = io::Error::last_os_error();
            unsafe {
                libc::close(dup_fd);
            }
            return Err(err);
        }
        // Reset offset to start of directory because dup'd fd shares file description offset.
        unsafe {
            libc::rewinddir(dir);
        }
        let mut names = Vec::new();
        loop {
            // SAFETY: `dir` is a valid non-null DIR*.
            let ent = unsafe { libc::readdir(dir) };
            if ent.is_null() {
                break;
            }
            // SAFETY: `d_name` is a NUL-terminated C string inside `dirent`.
            let cstr = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
            if let Ok(s) = cstr.to_str() {
                if s != "." && s != ".." {
                    names.push(s.to_string());
                }
            }
        }
        unsafe {
            libc::closedir(dir);
        }
        Ok(names)
    }

    /// Copy every plain file and subdirectory under `self` into `dst` without following symlinks,
    /// refusing symlinks or special files, verifying SHA-256 of every copied file, fsyncing, and
    /// recording an exact `(dev, ino, size, sha256)` manifest of what was copied.
    pub fn copy_tree_nofollow_with_manifest(
        &self,
        dst: &DirFd,
        prefix: &str,
        depth: usize,
        manifest: &mut CopiedTreeManifest,
    ) -> Result<(), String> {
        if depth > 16 {
            return Err("directory nesting limit exceeded while copying admin dir".to_string());
        }
        let names = self
            .read_dir_names()
            .map_err(|e| format!("list admin dir: {e}"))?;
        for name in names {
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let st = self
                .fstatat_nofollow(&name)
                .map_err(|e| format!("stat admin entry {rel}: {e}"))?;
            let ftype = (st.st_mode as libc::mode_t) & libc::S_IFMT;
            if ftype == libc::S_IFLNK {
                return Err(format!("refusing to copy symlink in admin dir: {rel}"));
            } else if ftype == libc::S_IFDIR {
                let src_sub = self
                    .openat_dir(&name)
                    .map_err(|e| format!("open admin subdir {rel}: {e}"))?;
                let sub_id = src_sub
                    .dev_ino()
                    .map_err(|e| format!("stat admin subdir {rel}: {e}"))?;
                let dst_sub = dst
                    .mkdirat_excl_and_open(&name, 0o700 as libc::mode_t)
                    .map_err(|e| format!("mkdir admin subdir {rel}: {e}"))?;
                manifest.dirs.insert(rel.clone(), sub_id);
                src_sub.copy_tree_nofollow_with_manifest(&dst_sub, &rel, depth + 1, manifest)?;
                dst_sub
                    .fsync()
                    .map_err(|e| format!("fsync admin subdir {rel}: {e}"))?;
            } else if ftype == libc::S_IFREG {
                let mut src_file = self
                    .openat_file_ro(&name)
                    .map_err(|e| format!("open admin file {rel}: {e}"))?;
                let src_meta = src_file
                    .metadata()
                    .map_err(|e| format!("fstat admin file {rel}: {e}"))?;
                let mut dst_file = dst
                    .create_file_excl(&name, 0o600 as libc::mode_t)
                    .map_err(|e| format!("create admin file {rel}: {e}"))?;
                let mut src_hasher = Sha256::new();
                let mut total_bytes = 0u64;
                let mut buf = [0u8; 65536];
                loop {
                    let n = src_file
                        .read(&mut buf)
                        .map_err(|e| format!("read admin file {rel}: {e}"))?;
                    if n == 0 {
                        break;
                    }
                    total_bytes = total_bytes.saturating_add(n as u64);
                    src_hasher.update(&buf[..n]);
                    dst_file
                        .write_all(&buf[..n])
                        .map_err(|e| format!("write admin file {rel}: {e}"))?;
                }
                let src_digest: [u8; 32] = src_hasher.finalize().into();
                dst_file
                    .sync_all()
                    .map_err(|e| format!("fsync admin file {rel}: {e}"))?;
                drop(dst_file);
                // Re-read copied file and confirm byte-for-byte hash parity before caller removes source.
                let mut verify_file = dst
                    .openat_file_ro(&name)
                    .map_err(|e| format!("verify open admin file {rel}: {e}"))?;
                let mut dst_hasher = Sha256::new();
                loop {
                    let n = verify_file
                        .read(&mut buf)
                        .map_err(|e| format!("verify read admin file {rel}: {e}"))?;
                    if n == 0 {
                        break;
                    }
                    dst_hasher.update(&buf[..n]);
                }
                let dst_digest: [u8; 32] = dst_hasher.finalize().into();
                if src_digest != dst_digest {
                    return Err(format!("hash mismatch after copying admin file {rel}"));
                }
                manifest.files.insert(
                    rel,
                    CopiedFileInfo {
                        dev: src_meta.dev(),
                        ino: src_meta.ino(),
                        size: total_bytes,
                        sha256: src_digest,
                    },
                );
            } else {
                return Err(format!(
                    "refusing to copy non-regular entry in admin dir: {rel}"
                ));
            }
        }
        dst.fsync().map_err(|e| format!("fsync admin dir: {e}"))?;
        Ok(())
    }

    fn verify_tree_matches_manifest_inner(
        &self,
        prefix: &str,
        depth: usize,
        manifest: &CopiedTreeManifest,
        seen_files: &mut HashSet<String>,
        seen_dirs: &mut HashSet<String>,
    ) -> Result<(), String> {
        if depth > 16 {
            return Err("directory nesting limit exceeded while verifying admin dir".to_string());
        }
        let names = self
            .read_dir_names()
            .map_err(|e| format!("re-list admin dir: {e}"))?;
        let mut buf = [0u8; 65536];
        for name in names {
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let st = self
                .fstatat_nofollow(&name)
                .map_err(|e| format!("re-stat admin entry {rel}: {e}"))?;
            let ftype = (st.st_mode as libc::mode_t) & libc::S_IFMT;
            if ftype == libc::S_IFDIR {
                let Some(&expected_id) = manifest.dirs.get(&rel) else {
                    return Err(format!(
                        "unexpected subdirectory appeared after copy: {rel}"
                    ));
                };
                let sub = self
                    .openat_dir(&name)
                    .map_err(|e| format!("re-open admin subdir {rel}: {e}"))?;
                let actual_id = sub
                    .dev_ino()
                    .map_err(|e| format!("re-fstat admin subdir {rel}: {e}"))?;
                if actual_id != expected_id {
                    return Err(format!("admin subdir replaced after copy: {rel}"));
                }
                seen_dirs.insert(rel.clone());
                sub.verify_tree_matches_manifest_inner(
                    &rel,
                    depth + 1,
                    manifest,
                    seen_files,
                    seen_dirs,
                )?;
            } else if ftype == libc::S_IFREG {
                let Some(expected) = manifest.files.get(&rel) else {
                    return Err(format!("unexpected file appeared after copy: {rel}"));
                };
                let mut f = self
                    .openat_file_ro(&name)
                    .map_err(|e| format!("re-open admin file {rel}: {e}"))?;
                let meta = f
                    .metadata()
                    .map_err(|e| format!("re-fstat admin file {rel}: {e}"))?;
                if meta.dev() != expected.dev
                    || meta.ino() != expected.ino
                    || meta.len() != expected.size
                {
                    return Err(format!("admin file changed after copy: {rel}"));
                }
                let mut hasher = Sha256::new();
                let mut read_len = 0u64;
                loop {
                    let n = f
                        .read(&mut buf)
                        .map_err(|e| format!("re-read admin file {rel}: {e}"))?;
                    if n == 0 {
                        break;
                    }
                    read_len = read_len.saturating_add(n as u64);
                    hasher.update(&buf[..n]);
                }
                let digest: [u8; 32] = hasher.finalize().into();
                if read_len != expected.size || digest != expected.sha256 {
                    return Err(format!("admin file contents modified after copy: {rel}"));
                }
                seen_files.insert(rel);
            } else {
                return Err(format!(
                    "unexpected non-regular entry appeared after copy: {rel}"
                ));
            }
        }
        Ok(())
    }

    fn unlink_verified_tree_inner(
        &self,
        prefix: &str,
        depth: usize,
        manifest: &CopiedTreeManifest,
        unlinked: &mut usize,
    ) -> Result<(), String> {
        if depth > 16 {
            return Err("directory nesting limit exceeded while removing admin dir".to_string());
        }
        let mut names = self
            .read_dir_names()
            .map_err(|e| format!("list admin dir for unlink: {e}"))?;
        names.sort();
        let mut buf = [0u8; 65536];
        for name in names {
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let st = self
                .fstatat_nofollow(&name)
                .map_err(|e| format!("stat admin entry {rel} before unlink: {e}"))?;
            let ftype = (st.st_mode as libc::mode_t) & libc::S_IFMT;
            if ftype == libc::S_IFDIR {
                let Some(&expected_id) = manifest.dirs.get(&rel) else {
                    return Err(format!("refusing to delete unlisted admin subdir: {rel}"));
                };
                let sub = self
                    .openat_dir(&name)
                    .map_err(|e| format!("open admin subdir {rel} before unlink: {e}"))?;
                if sub.dev_ino().ok() != Some(expected_id) {
                    return Err(format!("refusing to delete replaced admin subdir: {rel}"));
                }
                sub.unlink_verified_tree_inner(&rel, depth + 1, manifest, unlinked)?;
                drop(sub);
                self.unlinkat(&name, true)
                    .map_err(|e| format!("rmdir admin subdir {rel}: {e}"))?;
                *unlinked += 1;
            } else if ftype == libc::S_IFREG {
                let Some(expected) = manifest.files.get(&rel) else {
                    return Err(format!("refusing to delete unlisted admin file: {rel}"));
                };
                let mut f = self
                    .openat_file_ro(&name)
                    .map_err(|e| format!("open admin file {rel} before unlink: {e}"))?;
                let meta = f
                    .metadata()
                    .map_err(|e| format!("fstat admin file {rel} before unlink: {e}"))?;
                if meta.dev() != expected.dev
                    || meta.ino() != expected.ino
                    || meta.len() != expected.size
                {
                    return Err(format!("refusing to delete changed admin file: {rel}"));
                }
                let mut hasher = Sha256::new();
                let mut read_len = 0u64;
                loop {
                    let n = f
                        .read(&mut buf)
                        .map_err(|e| format!("read admin file {rel} before unlink: {e}"))?;
                    if n == 0 {
                        break;
                    }
                    read_len = read_len.saturating_add(n as u64);
                    hasher.update(&buf[..n]);
                }
                let digest: [u8; 32] = hasher.finalize().into();
                if read_len != expected.size || digest != expected.sha256 {
                    return Err(format!("refusing to delete modified admin file: {rel}"));
                }
                // Re-confirm the directory entry still points to this exact open inode right before unlink,
                // and keep `f` open across `unlinkat` so we can detect & salvage any concurrent in-place write.
                let cur_st = self
                    .fstatat_nofollow(&name)
                    .map_err(|e| format!("re-stat admin file {rel} before unlink: {e}"))?;
                if !stat_is_reg(&cur_st) || stat_dev_ino(&cur_st) != (expected.dev, expected.ino) {
                    return Err(format!("refusing to delete replaced admin file: {rel}"));
                }
                self.unlinkat(&name, false)
                    .map_err(|e| format!("unlink admin file {rel}: {e}"))?;
                *unlinked += 1;

                // Post-unlink verification on the still-open descriptor: if a concurrent writer holding
                // an open fd mutated this inode across `unlinkat`, salvage its updated bytes back to disk
                // and fail so the caller keeps both the destination copy and the retained source.
                f.seek(SeekFrom::Start(0))
                    .map_err(|e| format!("post-unlink seek failed for admin file {rel}: {e}"))?;
                let mut post_bytes = Vec::new();
                let mut post_hasher = Sha256::new();
                let mut post_len = 0u64;
                let mut post_read_ok = true;
                loop {
                    match f.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            post_len = post_len.saturating_add(n as u64);
                            post_hasher.update(&buf[..n]);
                            if post_bytes.len() < (MAX_REGULAR_FILE_BYTES as usize) {
                                let take =
                                    ((MAX_REGULAR_FILE_BYTES as usize) - post_bytes.len()).min(n);
                                post_bytes.extend_from_slice(&buf[..take]);
                            }
                        }
                        Err(_) => {
                            post_read_ok = false;
                            break;
                        }
                    }
                }
                let post_digest: [u8; 32] = post_hasher.finalize().into();
                if !post_read_ok || post_len != expected.size || post_digest != expected.sha256 {
                    if post_read_ok && post_len <= MAX_REGULAR_FILE_BYTES {
                        let _ = self.atomic_write_file(&name, &post_bytes, 0o600 as libc::mode_t);
                    }
                    return Err(format!(
                        "admin file {rel} changed during unlink; salvaged into retained source"
                    ));
                }
                drop(f);
            } else {
                return Err(format!("refusing to delete unlisted admin entry: {rel}"));
            }
        }
        Ok(())
    }

    /// Verify a pinned child directory still matches `expected_dev_ino` and every file/subdir in
    /// `manifest` (no new files, no modified `index` or other files) BEFORE unlinking anything,
    /// then remove only manifest-verified entries bottom-up.
    ///
    /// Distinguishes pre-unlink verification failure (`PreUnlink`, source untouched) from any
    /// failure once unlinking has begun (`DuringUnlink`, caller must preserve destination copy
    /// and retained source and report both).
    pub fn remove_verified_subdir_nofollow(
        &self,
        name: &str,
        expected_dev_ino: (u64, u64),
        manifest: &CopiedTreeManifest,
    ) -> Result<(), VerifiedRemoveError> {
        let sub = self.openat_dir(name).map_err(|e| {
            VerifiedRemoveError::PreUnlink(format!("open quarantined admin dir {name}: {e}"))
        })?;
        let actual_id = sub.dev_ino().map_err(|e| {
            VerifiedRemoveError::PreUnlink(format!("stat quarantined admin dir {name}: {e}"))
        })?;
        if actual_id != expected_dev_ino {
            return Err(VerifiedRemoveError::PreUnlink(
                "quarantined admin dir inode changed before removal".to_string(),
            ));
        }
        let mut seen_files = HashSet::new();
        let mut seen_dirs = HashSet::new();
        sub.verify_tree_matches_manifest_inner("", 0, manifest, &mut seen_files, &mut seen_dirs)
            .map_err(VerifiedRemoveError::PreUnlink)?;
        if seen_files.len() != manifest.files.len() || seen_dirs.len() != manifest.dirs.len() {
            return Err(VerifiedRemoveError::PreUnlink(
                "admin dir entries changed after cross-volume copy".to_string(),
            ));
        }
        let mut unlinked = 0usize;
        if let Err(reason) = sub.unlink_verified_tree_inner("", 0, manifest, &mut unlinked) {
            return Err(VerifiedRemoveError::DuringUnlink {
                unlinked_entries: unlinked,
                reason,
            });
        }
        drop(sub);
        self.unlinkat(name, true)
            .map_err(|e| VerifiedRemoveError::DuringUnlink {
                unlinked_entries: unlinked,
                reason: format!("rmdir quarantined admin dir {name}: {e}"),
            })
    }

    /// Recursively remove a single named child directory using `openat` + `unlinkat` (never follows symlinks).
    pub fn remove_subdir_nofollow(&self, name: &str, depth: usize) -> io::Result<()> {
        if depth > 16 {
            return Err(io::Error::other("directory nesting limit exceeded"));
        }
        let sub = self.openat_dir(name)?;
        for child in sub.read_dir_names()? {
            let st = sub.fstatat_nofollow(&child)?;
            let ftype = (st.st_mode as libc::mode_t) & libc::S_IFMT;
            if ftype == libc::S_IFDIR {
                sub.remove_subdir_nofollow(&child, depth + 1)?;
            } else {
                sub.unlinkat(&child, false)?;
            }
        }
        drop(sub);
        self.unlinkat(name, true)
    }
}

#[derive(Debug, Clone)]
pub struct CopiedFileInfo {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub sha256: [u8; 32],
}

#[derive(Debug, Clone)]
pub enum VerifiedRemoveError {
    PreUnlink(String),
    DuringUnlink {
        unlinked_entries: usize,
        reason: String,
    },
}

#[derive(Debug, Default)]
pub struct CopiedTreeManifest {
    pub files: HashMap<String, CopiedFileInfo>,
    pub dirs: HashMap<String, (u64, u64)>,
}

pub fn stat_is_dir(st: &libc::stat) -> bool {
    ((st.st_mode as libc::mode_t) & libc::S_IFMT) == libc::S_IFDIR
}

pub fn stat_is_symlink(st: &libc::stat) -> bool {
    ((st.st_mode as libc::mode_t) & libc::S_IFMT) == libc::S_IFLNK
}

pub fn stat_is_reg(st: &libc::stat) -> bool {
    ((st.st_mode as libc::mode_t) & libc::S_IFMT) == libc::S_IFREG
}

#[allow(clippy::unnecessary_cast)]
fn stat_dev_ino(st: &libc::stat) -> (u64, u64) {
    (st.st_dev as u64, st.st_ino as u64)
}

// ============================================================================
// Private Git Views Root & OS Checkout Lock (interoperable with src/git-views.ts)
// ============================================================================

pub fn git_views_root(home: &Path) -> PathBuf {
    home.join(".toolroll").join("git-views")
}

pub fn ensure_git_views_root(home: &Path) -> Result<PathBuf, String> {
    let uid = unsafe { libc::geteuid() };
    let base = home.join(".toolroll");
    let root = git_views_root(home);
    for dir in [&base, &root] {
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        if let Err(err) = builder.create(dir) {
            if err.kind() != io::ErrorKind::AlreadyExists {
                return Err(format!("create {}: {err}", dir.display()));
            }
        }
        let meta = fs::symlink_metadata(dir).map_err(|e| format!("stat {}: {e}", dir.display()))?;
        if !meta.is_dir() || meta.file_type().is_symlink() || meta.uid() != uid {
            return Err(format!(
                "{} isn't a folder of this user's own",
                dir.display()
            ));
        }
    }
    Ok(root)
}

pub fn git_incident_record_path(home: &Path) -> Result<PathBuf, String> {
    let real_home = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let views = ensure_git_views_root(&real_home)?;
    Ok(views
        .parent()
        .unwrap_or(&real_home)
        .join("git-incidents.jsonl"))
}

/// Exclusive OS-backed checkout lock (`~/.toolroll/git-views/locks/<sha256(key)>.lockdb`),
/// 100% interoperable with TS `src/git-views.ts` `lockCheckout`.
pub struct CheckoutLock {
    conn: Connection,
    lock_file: PathBuf,
}

std::thread_local! {
    static HELD_LOCK_FILES: std::cell::RefCell<HashSet<PathBuf>> = std::cell::RefCell::new(HashSet::new());
}

impl Drop for CheckoutLock {
    fn drop(&mut self) {
        let _ = self.conn.execute_batch("ROLLBACK");
        HELD_LOCK_FILES.with(|set| {
            set.borrow_mut().remove(&self.lock_file);
        });
    }
}

#[derive(Debug)]
pub enum CheckoutLockError {
    Busy,
    Other(String),
}

impl CheckoutLock {
    fn lock_file_for(home: &Path, key: &str) -> Result<PathBuf, String> {
        let real_home = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
        let views = ensure_git_views_root(&real_home)?;
        Ok(views
            .join("locks")
            .join(format!("{}.lockdb", sha256_hex(key.as_bytes()))))
    }

    pub fn is_held_by_current_thread(home: &Path, key: &str) -> bool {
        let Ok(lock_file) = Self::lock_file_for(home, key) else {
            return false;
        };
        HELD_LOCK_FILES.with(|set| set.borrow().contains(&lock_file))
    }

    pub fn acquire(home: &Path, key: &str, timeout_ms: u64) -> Result<Self, CheckoutLockError> {
        let real_home = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
        let views = ensure_git_views_root(&real_home).map_err(CheckoutLockError::Other)?;
        let locks_dir = views.join("locks");
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        if let Err(err) = builder.create(&locks_dir) {
            if err.kind() != io::ErrorKind::AlreadyExists {
                return Err(CheckoutLockError::Other(format!(
                    "create {}: {err}",
                    locks_dir.display()
                )));
            }
        }
        let meta = fs::symlink_metadata(&locks_dir)
            .map_err(|e| CheckoutLockError::Other(format!("stat {}: {e}", locks_dir.display())))?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(CheckoutLockError::Other(format!(
                "{} isn't a folder of this user's own",
                locks_dir.display()
            )));
        }
        let lock_file = locks_dir.join(format!("{}.lockdb", sha256_hex(key.as_bytes())));
        if let Ok(existing) = fs::symlink_metadata(&lock_file) {
            if !existing.is_file() || existing.file_type().is_symlink() {
                return Err(CheckoutLockError::Other(format!(
                    "{} isn't a lock file",
                    lock_file.display()
                )));
            }
        }
        let conn = Connection::open_with_flags(
            &lock_file,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| CheckoutLockError::Other(format!("open lock {}: {e}", lock_file.display())))?;
        let _ = fs::set_permissions(&lock_file, fs::Permissions::from_mode(0o600));
        conn.execute_batch("PRAGMA busy_timeout = 0;")
            .map_err(|e| CheckoutLockError::Other(format!("configure lock: {e}")))?;

        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            match conn.execute_batch("BEGIN IMMEDIATE;") {
                Ok(()) => {
                    HELD_LOCK_FILES.with(|set| {
                        set.borrow_mut().insert(lock_file.clone());
                    });
                    return Ok(Self { conn, lock_file });
                }
                Err(err) => {
                    let msg = err.to_string().to_lowercase();
                    if msg.contains("locked") || msg.contains("busy") {
                        if Instant::now() >= deadline {
                            return Err(CheckoutLockError::Busy);
                        }
                        std::thread::sleep(Duration::from_millis(25));
                        continue;
                    }
                    return Err(CheckoutLockError::Other(format!("lock error: {err}")));
                }
            }
        }
    }
}

// ============================================================================
// Git Incident Recording & Quiet Check (interoperable with src/git-incident.ts)
// ============================================================================

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IncidentEntry<'a> {
    at: String,
    checkout: String,
    repository: String,
    cause: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    doing: Option<&'a str>,
    swapped: &'a [SwappedEntry],
}

fn record_git_incident(
    home: &Path,
    checkout: &Path,
    repository: &Path,
    cause: &str,
    doing: Option<&str>,
    swapped: &[SwappedEntry],
) {
    let Ok(record_path) = git_incident_record_path(home) else {
        return;
    };
    let entry = IncidentEntry {
        at: crate::projection::now_iso(),
        checkout: checkout.to_string_lossy().into_owned(),
        repository: repository.to_string_lossy().into_owned(),
        cause,
        doing,
        swapped,
    };
    let Ok(mut line) = serde_json::to_string(&entry) else {
        return;
    };
    line.push('\n');
    let mut opts = OpenOptions::new();
    opts.create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW);
    if let Ok(mut f) = opts.open(&record_path) {
        let _ = f.write_all(line.as_bytes());
    }
}

/// Whether `path` had a recorded git incident within `INCIDENT_QUIET_MS`.
pub fn quiet_after_incident(path: &Path, home: &Path) -> bool {
    let Ok(real) = fs::canonicalize(path) else {
        return false;
    };
    let Ok(record_path) = git_incident_record_path(home) else {
        return false;
    };
    let Ok(content) = fs::read_to_string(&record_path) else {
        return false;
    };
    let cutoff_ms = crate::projection::now_epoch_ms() - INCIDENT_QUIET_MS as i64;
    let real_str = real.to_string_lossy();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        let Some(at_str) = val.get("at").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(at_ms) = crate::projection::parse_utc_ms(at_str) else {
            continue;
        };
        if at_ms < cutoff_ms {
            continue;
        }
        if val.get("checkout").and_then(|v| v.as_str()) == Some(real_str.as_ref()) {
            return true;
        }
    }
    false
}

// ============================================================================
// Deny-by-Default Git Config Audit (exact parity with src/teardown-git.ts)
// ============================================================================

#[derive(Debug, serde::Deserialize)]
struct LfsAllowlist {
    plain: Vec<String>,
    subsection: Vec<String>,
}

fn lfs_allowlist() -> &'static LfsAllowlist {
    static ALLOWLIST: OnceLock<LfsAllowlist> = OnceLock::new();
    ALLOWLIST.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../src/lfs-allowlist.json"))
            .expect("embedded src/lfs-allowlist.json must be valid JSON")
    })
}

fn is_boolean_value(val: &str) -> bool {
    let s = val.trim();
    if s.is_empty() {
        return true;
    }
    matches!(
        s.to_ascii_lowercase().as_str(),
        "true" | "false" | "yes" | "no" | "on" | "off"
    ) || s.parse::<i64>().is_ok()
}

fn is_helper_url(val: &str) -> bool {
    let url = val.trim();
    if url.contains("::") {
        return true;
    }
    if let Some(idx) = url.find("://") {
        let scheme = &url[..idx];
        if !scheme.is_empty()
            && scheme
                .bytes()
                .next()
                .map(|b| b.is_ascii_alphabetic())
                .unwrap_or(false)
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
        {
            return !matches!(
                scheme.to_ascii_lowercase().as_str(),
                "https" | "http" | "ssh" | "git" | "file" | "git+ssh" | "ssh+git"
            );
        }
    }
    false
}

fn key_parts(key: &str) -> (String, Option<String>, String) {
    let Some(first) = key.find('.') else {
        return (key.to_ascii_lowercase(), None, String::new());
    };
    let last = key.rfind('.').unwrap_or(first);
    let section = key[..first].to_ascii_lowercase();
    let subsection = if first == last {
        None
    } else {
        Some(key[first + 1..last].to_string())
    };
    let variable = key[last + 1..].to_ascii_lowercase();
    (section, subsection, variable)
}

fn runs_command(key: &str, value: &str, lfs_checked: bool) -> bool {
    let (section, subsection, variable) = key_parts(key);
    if section == "core" && variable == "fsmonitor" {
        return !is_boolean_value(value);
    }
    if section == "filter" {
        if variable == "required" && is_boolean_value(value) {
            return false;
        }
        if lfs_checked && subsection.as_deref() == Some("lfs") {
            let expected = match variable.as_str() {
                "clean" => Some("git-lfs clean -- %f"),
                "smudge" => Some("git-lfs smudge -- %f"),
                "process" => Some("git-lfs filter-process"),
                "required" => Some("true"),
                _ => None,
            };
            if expected == Some(value) {
                return false;
            }
        }
        return true;
    }
    if section == "lfs" {
        let allow = lfs_allowlist();
        return match subsection {
            None => !allow.plain.iter().any(|k| k == &variable),
            Some(_) => !allow.subsection.iter().any(|k| k == &variable),
        };
    }
    if section == "remote" && (variable == "url" || variable == "pushurl") && is_helper_url(value) {
        return true;
    }
    match section.as_str() {
        "core" => !matches!(
            variable.as_str(),
            "repositoryformatversion"
                | "filemode"
                | "bare"
                | "logallrefupdates"
                | "ignorecase"
                | "precomposeunicode"
                | "autocrlf"
                | "eol"
                | "safecrlf"
                | "symlinks"
                | "hookspath"
                | "fsmonitor"
                | "excludesfile"
                | "attributesfile"
                | "quotepath"
                | "longpaths"
                | "untrackedcache"
                | "sharedrepository"
                | "compression"
                | "loosecompression"
                | "bigfilethreshold"
                | "preloadindex"
                | "checkstat"
                | "trustctime"
                | "abbrev"
                | "commentchar"
                | "commentstring"
                | "whitespace"
                | "fscache"
                | "packedgitlimit"
                | "packedgitwindowsize"
                | "deltabasecachelimit"
                | "multipackindex"
                | "commitgraph"
                | "splitindex"
                | "warnambiguousrefs"
                | "notesref"
                | "sparsecheckout"
                | "sparsecheckoutcone"
                | "filesreflocktimeout"
                | "packedrefstimeout"
                | "usereplacerefs"
                | "fsync"
                | "fsyncmethod"
                | "fsyncobjectfiles"
                | "checkroundtripencoding"
                | "protecthfs"
                | "protectntfs"
                | "restrictinheritedhandles"
                | "maxtreedepth"
                | "createobject"
        ),
        "remote" => !matches!(
            variable.as_str(),
            "url"
                | "pushurl"
                | "fetch"
                | "push"
                | "mirror"
                | "tagopt"
                | "prune"
                | "prunetags"
                | "promisor"
                | "partialclonefilter"
                | "skipdefaultupdate"
                | "skipfetchall"
                | "followremotehead"
                | "serveroption"
                | "proxy"
                | "proxyauthmethod"
        ),
        "branch" | "user" | "init" | "pull" | "push" | "fetch" | "status" | "color" | "advice"
        | "extensions" | "worktree" | "index" | "pack" | "feature" | "rerere" | "tag" | "log"
        | "format" | "i18n" | "safe" | "blame" | "column" | "grep" | "apply" | "rebase"
        | "help" | "versionsort" | "checkout" | "clean" | "notes" | "splitindex" | "transfer"
        | "fsck" | "receive" | "repack" | "maintenance" | "mailmap" | "am" | "reset" | "stash"
        | "commit" | "http" => false,
        "merge" => !matches!(
            variable.as_str(),
            "conflictstyle"
                | "ff"
                | "log"
                | "renormalize"
                | "stat"
                | "autostash"
                | "defaulttoupstream"
                | "renamelimit"
                | "renames"
                | "directoryrenames"
                | "verifysignatures"
                | "tool"
                | "guitool"
                | "branchdesc"
                | "suppressdest"
                | "name"
                | "recursive"
        ),
        "diff" => !matches!(
            variable.as_str(),
            "algorithm"
                | "renames"
                | "renamelimit"
                | "noprefix"
                | "mnemonicprefix"
                | "context"
                | "interhunkcontext"
                | "colormoved"
                | "colormovedws"
                | "indentheuristic"
                | "statgraphwidth"
                | "statnamewidth"
                | "submodule"
                | "ignoresubmodules"
                | "orderfile"
                | "tool"
                | "guitool"
                | "wserrorhighlight"
                | "relative"
                | "dirstat"
                | "suppressblankempty"
                | "autorefreshindex"
                | "srcprefix"
                | "dstprefix"
                | "xfuncname"
                | "funcname"
                | "binary"
                | "cachetextconv"
                | "wordregex"
        ),
        "submodule" => variable == "update",
        "gc" => variable == "recentobjectshook",
        "uploadpack" => variable == "packobjectshook",
        "ssh" => variable != "variant",
        _ => true,
    }
}

pub fn command_setting_in_listing(listing: &str, lfs_checked: bool) -> Option<String> {
    let fields: Vec<&str> = listing.split('\0').collect();
    let mut i = 0;
    while i + 1 < fields.len() {
        let scope = fields[i];
        let entry = fields[i + 1];
        i += 2;
        if scope != "local" && scope != "worktree" {
            continue;
        }
        let (key, value) = match entry.find('\n') {
            Some(pos) => (&entry[..pos], &entry[pos + 1..]),
            None => (entry, ""),
        };
        if runs_command(key, value, lfs_checked) {
            return Some(key.to_ascii_lowercase());
        }
    }
    None
}

// ============================================================================
// Bound Git Directories & Frozen Write/Read View (`GitView`)
// ============================================================================

#[derive(Debug, Clone)]
pub struct BoundDirs {
    pub checkout: PathBuf,
    pub gitdir: PathBuf,
    pub common: PathBuf,
    pub linked: bool,
}

fn read_regular_bytes(path: &Path) -> Option<Vec<u8>> {
    let mut opts = OpenOptions::new();
    opts.read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC);
    let file = opts.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_REGULAR_FILE_BYTES {
        return None;
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_REGULAR_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .ok()?;
    if buf.len() as u64 > MAX_REGULAR_FILE_BYTES {
        return None;
    }
    Some(buf)
}

fn read_regular_string(path: &Path) -> Option<String> {
    let bytes = read_regular_bytes(path)?;
    String::from_utf8(bytes).ok()
}

/// Resolve the checkout root (nearest ancestor holding `.git`).
pub fn checkout_root_of(cwd: &Path) -> Option<PathBuf> {
    let mut cur = cwd.to_path_buf();
    loop {
        let dotgit = cur.join(".git");
        match fs::symlink_metadata(&dotgit) {
            Ok(_) => return Some(cur),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Some(cur),
        }
        if !cur.pop() {
            return None;
        }
    }
}

/// Verify bidirectional checkout ↔ admin-dir ↔ common-dir binding (exact parity with `boundDirs`).
pub fn bound_dirs(checkout: &Path, binding_repo: Option<&Path>) -> Result<BoundDirs, String> {
    let top =
        fs::canonicalize(checkout).map_err(|_| "the checkout couldn't be resolved".to_string())?;
    let dotgit = top.join(".git");
    let meta =
        fs::symlink_metadata(&dotgit).map_err(|_| "the checkout has no .git entry".to_string())?;
    if meta.file_type().is_symlink() {
        return Err("the checkout's .git is a symlink".to_string());
    }

    let dirs = if meta.is_dir() {
        if dotgit.join("commondir").exists() {
            return Err("the main checkout's .git contains a commondir".to_string());
        }
        let real_git = fs::canonicalize(&dotgit)
            .map_err(|_| "the checkout's .git couldn't be resolved".to_string())?;
        BoundDirs {
            checkout: top,
            gitdir: real_git.clone(),
            common: real_git,
            linked: false,
        }
    } else if meta.is_file() {
        let pointer = read_regular_string(&dotgit)
            .ok_or_else(|| "the checkout's .git pointer couldn't be read".to_string())?;
        let raw_target = pointer
            .trim()
            .strip_prefix("gitdir:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "the checkout's .git file isn't a valid gitdir pointer".to_string())?;
        let resolved_gitdir = if Path::new(raw_target).is_absolute() {
            PathBuf::from(raw_target)
        } else {
            top.join(raw_target)
        };
        let gd_meta = fs::symlink_metadata(&resolved_gitdir)
            .map_err(|_| "the checkout's gitdir doesn't exist".to_string())?;
        if gd_meta.file_type().is_symlink() || !gd_meta.is_dir() {
            return Err("the checkout's gitdir is not a plain folder".to_string());
        }
        let gitdir = fs::canonicalize(&resolved_gitdir)
            .map_err(|_| "the checkout's gitdir couldn't be resolved".to_string())?;
        let commondir_raw = read_regular_string(&gitdir.join("commondir"))
            .ok_or_else(|| "the worktree's commondir couldn't be read".to_string())?;
        let commondir_trimmed = commondir_raw.trim();
        if commondir_trimmed.is_empty() {
            return Err("the worktree's commondir is empty".to_string());
        }
        let common_candidate = if Path::new(commondir_trimmed).is_absolute() {
            PathBuf::from(commondir_trimmed)
        } else {
            gitdir.join(commondir_trimmed)
        };
        let common = fs::canonicalize(&common_candidate)
            .map_err(|_| "the worktree's common directory couldn't be resolved".to_string())?;
        let back_raw = read_regular_string(&gitdir.join("gitdir"))
            .ok_or_else(|| "the worktree's back-pointer couldn't be read".to_string())?;
        let back_trimmed = back_raw.trim();
        let back_candidate = if Path::new(back_trimmed).is_absolute() {
            PathBuf::from(back_trimmed)
        } else {
            gitdir.join(back_trimmed)
        };
        let back_real = fs::canonicalize(&back_candidate)
            .map_err(|_| "the worktree's back-pointer couldn't be resolved".to_string())?;
        let dotgit_real = fs::canonicalize(&dotgit)
            .map_err(|_| "the checkout's .git couldn't be resolved".to_string())?;
        if back_real != dotgit_real {
            return Err("belongs to a git directory that names another checkout".to_string());
        }
        BoundDirs {
            checkout: top,
            gitdir,
            common,
            linked: true,
        }
    } else {
        return Err("the checkout's .git is neither a file nor a directory".to_string());
    };

    if dirs.common.file_name() != Some(OsStr::new(".git")) {
        return Err("belongs to a repository that isn't a checkout's".to_string());
    }
    let common_meta = fs::symlink_metadata(&dirs.common)
        .map_err(|_| "belongs to a repository that isn't there".to_string())?;
    if !common_meta.is_dir() || common_meta.file_type().is_symlink() {
        return Err("belongs to a repository that is a link".to_string());
    }

    if let Some(repo) = binding_repo {
        let recorded = (|| -> Option<PathBuf> {
            let real_repo = fs::canonicalize(repo).ok()?;
            let repo_dotgit = real_repo.join(".git");
            let m = fs::symlink_metadata(&repo_dotgit).ok()?;
            if !m.is_dir() || m.file_type().is_symlink() || repo_dotgit.join("commondir").exists() {
                return None;
            }
            fs::canonicalize(&repo_dotgit).ok()
        })();
        let Some(recorded_common) = recorded else {
            return Err(
                "can't be checked against the project's record: its main checkout's .git isn't a real folder"
                    .to_string(),
            );
        };
        if recorded_common != dirs.common {
            return Err("belongs to another repository than the project's".to_string());
        }
    }

    Ok(dirs)
}

pub fn resolve_git_executable() -> String {
    if let Ok(path_env) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_env) {
            let candidate = dir.join("git");
            if let Ok(m) = fs::metadata(&candidate) {
                if m.is_file() && (m.permissions().mode() & 0o111) != 0 {
                    return candidate.to_string_lossy().into_owned();
                }
            }
        }
    }
    for fallback in [
        "/opt/homebrew/bin/git",
        "/usr/bin/git",
        "/usr/local/bin/git",
    ] {
        if Path::new(fallback).is_file() {
            return fallback.to_string();
        }
    }
    "git".to_string()
}

struct DrainState {
    stdout: Option<Vec<u8>>,
    stderr: Option<Vec<u8>>,
    stdin_done: bool,
}

fn set_fd_nonblocking(fd: RawFd) {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags >= 0 {
            libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
        }
    }
}

fn read_pipe_cancellable<P: AsRawFd>(
    pipe: P,
    max_bytes: Option<usize>,
    cancel: &AtomicBool,
    shared: &(Mutex<DrainState>, Condvar),
    is_stdout: bool,
) {
    let fd = pipe.as_raw_fd();
    set_fd_nonblocking(fd);
    let mut out = Vec::new();
    let mut chunk = [0u8; 8192];
    'outer: loop {
        if cancel.load(Ordering::Acquire) {
            break;
        }
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, 50) };
        if rc == 0 {
            continue;
        }
        if rc < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        loop {
            if cancel.load(Ordering::Acquire) {
                break 'outer;
            }
            let n = unsafe { libc::read(fd, chunk.as_mut_ptr().cast(), chunk.len()) };
            if n > 0 {
                let slice = &chunk[..n as usize];
                match max_bytes {
                    Some(cap) => {
                        if out.len() < cap {
                            let take = (cap - out.len()).min(slice.len());
                            out.extend_from_slice(&slice[..take]);
                        }
                        if out.len() >= cap {
                            break 'outer;
                        }
                    }
                    None => out.extend_from_slice(slice),
                }
            } else if n == 0 {
                break 'outer;
            } else {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::WouldBlock {
                    break;
                }
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                break 'outer;
            }
        }
        if (pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)) != 0
            && (pfd.revents & libc::POLLIN) == 0
        {
            break;
        }
    }
    drop(pipe);
    let (lock, cvar) = shared;
    if let Ok(mut guard) = lock.lock() {
        if is_stdout {
            guard.stdout = Some(out);
        } else {
            guard.stderr = Some(out);
        }
        cvar.notify_all();
    }
}

fn write_stdin_cancellable<P: AsRawFd>(
    pipe: P,
    data: &[u8],
    cancel: &AtomicBool,
    shared: &(Mutex<DrainState>, Condvar),
) {
    let fd = pipe.as_raw_fd();
    set_fd_nonblocking(fd);
    let mut written = 0usize;
    while written < data.len() && !cancel.load(Ordering::Acquire) {
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLOUT,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, 50) };
        if rc == 0 {
            continue;
        }
        if rc < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if (pfd.revents & (libc::POLLERR | libc::POLLNVAL)) != 0 {
            break;
        }
        let n = unsafe { libc::write(fd, data[written..].as_ptr().cast(), data.len() - written) };
        if n > 0 {
            written += n as usize;
        } else if n < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::WouldBlock || err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        } else {
            break;
        }
    }
    drop(pipe);
    let (lock, cvar) = shared;
    if let Ok(mut guard) = lock.lock() {
        guard.stdin_done = true;
        cvar.notify_all();
    }
}

fn kill_process_group(child_pid: u32) {
    if child_pid > 1 {
        unsafe {
            libc::kill(-(child_pid as libc::pid_t), libc::SIGKILL);
        }
    }
}

/// Wait for a `process_group(0)` child AND drain its stdout/stderr/stdin under ONE shared deadline.
/// If either the child or any surviving helper holding stdout/stderr open outlives the deadline,
/// the entire process group is SIGKILLed and reader threads are cancelled cleanly so joins never stall.
pub(crate) fn wait_child_and_drain_bounded(
    mut child: std::process::Child,
    stdin_bytes: Option<&[u8]>,
    max_output_bytes: Option<usize>,
    timeout_ms: u64,
) -> GitExecResult {
    let shared = Arc::new((
        Mutex::new(DrainState {
            stdout: None,
            stderr: None,
            stdin_done: stdin_bytes.is_none(),
        }),
        Condvar::new(),
    ));
    let cancel = Arc::new(AtomicBool::new(false));

    let in_handle = if let Some(input) = stdin_bytes {
        let data = input.to_vec();
        let stdin_pipe = child.stdin.take();
        let cancel_c = cancel.clone();
        let shared_c = shared.clone();
        Some(std::thread::spawn(move || {
            if let Some(p) = stdin_pipe {
                write_stdin_cancellable(p, &data, &cancel_c, &shared_c);
            } else {
                let (lock, cvar) = &*shared_c;
                if let Ok(mut g) = lock.lock() {
                    g.stdin_done = true;
                    cvar.notify_all();
                }
            }
        }))
    } else {
        None
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = {
        let cancel_c = cancel.clone();
        let shared_c = shared.clone();
        std::thread::spawn(move || {
            if let Some(p) = stdout_pipe {
                read_pipe_cancellable(p, max_output_bytes, &cancel_c, &shared_c, true);
            } else {
                let (lock, cvar) = &*shared_c;
                if let Ok(mut g) = lock.lock() {
                    g.stdout = Some(Vec::new());
                    cvar.notify_all();
                }
            }
        })
    };
    let err_handle = {
        let cancel_c = cancel.clone();
        let shared_c = shared.clone();
        std::thread::spawn(move || {
            if let Some(p) = stderr_pipe {
                read_pipe_cancellable(p, max_output_bytes, &cancel_c, &shared_c, false);
            } else {
                let (lock, cvar) = &*shared_c;
                if let Ok(mut g) = lock.lock() {
                    g.stderr = Some(Vec::new());
                    cvar.notify_all();
                }
            }
        })
    };

    let child_pid = child.id();
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(1));
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    timed_out = true;
                    kill_process_group(child_pid);
                    let _ = child.kill();
                    let reap_dl = Instant::now() + Duration::from_millis(500);
                    break loop {
                        match child.try_wait() {
                            Ok(Some(st)) => break Some(st),
                            Ok(None) if Instant::now() < reap_dl => {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            _ => break None,
                        }
                    };
                }
                let rem = deadline.saturating_duration_since(now);
                std::thread::sleep(rem.min(Duration::from_millis(10)));
            }
            Err(_) => break None,
        }
    };

    // Wait for stdout/stderr/stdin threads under the SAME deadline so a surviving helper
    // holding stdout or stderr open after the direct child exits can never stall the caller.
    let (lock, cvar) = &*shared;
    {
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while !(guard.stdout.is_some() && guard.stderr.is_some() && guard.stdin_done) {
            let now = Instant::now();
            if now >= deadline {
                timed_out = true;
                break;
            }
            let rem = deadline.saturating_duration_since(now);
            let (g, _) = cvar
                .wait_timeout(guard, rem)
                .unwrap_or_else(|e| e.into_inner());
            guard = g;
        }
    }

    if timed_out {
        // Kill the entire process group (including helpers surviving an already-exited child).
        kill_process_group(child_pid);
        // Allow brief EOF flush after process-group SIGKILL, then cancel reader polls so
        // even an escaped grandchild in another process group can never block thread joins.
        let post_kill_dl = Instant::now() + Duration::from_millis(150);
        {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            while !(guard.stdout.is_some() && guard.stderr.is_some() && guard.stdin_done) {
                let now = Instant::now();
                if now >= post_kill_dl {
                    break;
                }
                let rem = post_kill_dl.saturating_duration_since(now);
                let (g, _) = cvar
                    .wait_timeout(guard, rem)
                    .unwrap_or_else(|e| e.into_inner());
                guard = g;
            }
        }
        cancel.store(true, Ordering::Release);
    }

    if let Some(h) = in_handle {
        let _ = h.join();
    }
    let _ = out_handle.join();
    let _ = err_handle.join();

    let (stdout_bytes, stderr_bytes) = {
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        (
            guard.stdout.take().unwrap_or_default(),
            guard.stderr.take().unwrap_or_default(),
        )
    };
    let code = if timed_out {
        124
    } else {
        status.and_then(|s| s.code()).unwrap_or(1)
    };
    GitExecResult {
        code,
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
        timed_out,
    }
}

/// Run git directly with strictly cleared/allowlisted environment and hard timeout.
pub fn spawn_git_hardened(
    cwd: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
    timeout_ms: u64,
) -> GitExecResult {
    spawn_git_hardened_with_stdin(cwd, args, extra_env, None, timeout_ms)
}

/// Run git directly with optional piped stdin, strictly cleared/allowlisted environment, and hard timeout.
pub fn spawn_git_hardened_with_stdin(
    cwd: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
    stdin_bytes: Option<&[u8]>,
    timeout_ms: u64,
) -> GitExecResult {
    let git_bin = resolve_git_executable();
    let path_env = std::env::var("PATH")
        .unwrap_or_else(|_| "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin".to_string());
    let mut cmd = Command::new(&git_bin);
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.args(args)
        .current_dir(cwd)
        .env_clear()
        .env("PATH", path_env)
        .env("HOME", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "/usr/bin/true")
        .env("SSH_ASKPASS", "/usr/bin/true")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .env("LC_ALL", "C")
        .env("LANG", "C")
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for &(k, v) in extra_env {
        cmd.env(k, v);
    }

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return GitExecResult {
                code: 127,
                stdout: String::new(),
                stderr: format!("spawn git failed: {err}\n"),
                timed_out: false,
            };
        }
    };
    wait_child_and_drain_bounded(child, stdin_bytes, None, timeout_ms)
}

struct FrozenGitView {
    view_dir: PathBuf,
    admin_dir: PathBuf,
    dirs: BoundDirs,
    initial_state: HashMap<String, Option<Vec<u8>>>,
    prior_worktrees: HashSet<String>,
    gitdir_fd: DirFd,
    gitdir_dev_ino: (u64, u64),
    home: PathBuf,
    binding_repo: Option<PathBuf>,
    doing: Option<String>,
}

impl Drop for FrozenGitView {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.view_dir);
        let _ = fs::remove_dir_all(&self.admin_dir);
    }
}

impl FrozenGitView {
    fn open(
        checkout: &Path,
        binding_repo: Option<&Path>,
        home: &Path,
        doing: Option<&str>,
    ) -> Result<Self, String> {
        let dirs = bound_dirs(checkout, binding_repo)?;
        let real_home = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
        let views_root = ensure_git_views_root(&real_home)?;
        let nonce = random_hex(8);
        let view_dir = views_root.join(format!("write-{nonce}"));
        let admin_dir = views_root.join(format!("write-gitdir-{nonce}"));
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder
            .create(&view_dir)
            .map_err(|e| format!("create view dir: {e}"))?;
        if let Err(e) = builder.create(&admin_dir) {
            let _ = fs::remove_dir_all(&view_dir);
            return Err(format!("create admin dir: {e}"));
        }
        let view_real = fs::canonicalize(&view_dir).unwrap_or_else(|_| view_dir.clone());
        let admin_real = fs::canonicalize(&admin_dir).unwrap_or_else(|_| admin_dir.clone());

        let result = (|| -> Result<Self, String> {
            let gitdir_fd = DirFd::open_strict_absolute(&dirs.gitdir)
                .map_err(|_| "the checkout's repository has a folder that is a link".to_string())?;
            let gitdir_dev_ino = gitdir_fd
                .dev_ino()
                .map_err(|_| "the checkout's repository couldn't be pinned".to_string())?;

            let mut config = read_regular_bytes(&dirs.common.join("config")).ok_or_else(|| {
                "the checkout's git config couldn't be read as a plain file".to_string()
            })?;
            let config_path = view_real.join("config");
            fs::write(&config_path, &config).map_err(|e| format!("write frozen config: {e}"))?;
            let _ = fs::set_permissions(&config_path, fs::Permissions::from_mode(0o600));

            let config_lower = String::from_utf8_lossy(&config).to_ascii_lowercase();
            if config_lower.contains("worktreeconfig") {
                let cfg_str = config_path.to_string_lossy().into_owned();
                let flag = spawn_git_hardened(
                    Path::new("/"),
                    &[
                        "config",
                        "--file",
                        &cfg_str,
                        "--no-includes",
                        "--type=bool",
                        "--get",
                        "extensions.worktreeConfig",
                    ],
                    &[],
                    10_000,
                );
                if flag.code != 0 && flag.code != 1 {
                    return Err("the checkout's git config couldn't be read".to_string());
                }
                if flag.stdout.trim() == "true" {
                    let wt_cfg = dirs.gitdir.join("config.worktree");
                    if wt_cfg.exists() {
                        let own = read_regular_bytes(&wt_cfg).ok_or_else(|| {
                            "the checkout's config.worktree couldn't be read as a plain file"
                                .to_string()
                        })?;
                        config.push(b'\n');
                        config.extend_from_slice(&own);
                        fs::write(&config_path, &config)
                            .map_err(|e| format!("write folded config: {e}"))?;
                    }
                }
                let unset = spawn_git_hardened(
                    Path::new("/"),
                    &[
                        "config",
                        "--file",
                        &cfg_str,
                        "--unset-all",
                        "extensions.worktreeConfig",
                    ],
                    &[],
                    10_000,
                );
                if unset.code != 0 && unset.code != 5 {
                    return Err("the checkout's git config couldn't be read".to_string());
                }
            }

            if let Some(inc) = check_config_include(&config_path) {
                return Err(format!(
                    "the checkout's git config includes another file ({inc})"
                ));
            }

            let view_info = view_real.join("info");
            fs::create_dir(&view_info).map_err(|e| format!("create view info: {e}"))?;
            for name in ["exclude", "attributes", "sparse-checkout"] {
                if name == "sparse-checkout" && dirs.linked {
                    continue;
                }
                let src = dirs.common.join("info").join(name);
                if !src.exists() {
                    continue;
                }
                let data = read_regular_bytes(&src).ok_or_else(|| {
                    format!("the checkout's info/{name} couldn't be read as a plain file")
                })?;
                let dst = view_info.join(name);
                fs::write(&dst, data).map_err(|e| format!("write view info/{name}: {e}"))?;
                let _ = fs::set_permissions(&dst, fs::Permissions::from_mode(0o600));
            }

            let wt_dir = dirs.common.join("worktrees");
            if !wt_dir.exists() {
                let _ = fs::create_dir(&wt_dir);
            }
            let mut prior_worktrees = HashSet::new();
            if let Ok(rd) = fs::read_dir(&wt_dir) {
                for ent in rd.flatten() {
                    if let Ok(s) = ent.file_name().into_string() {
                        prior_worktrees.insert(s);
                    }
                }
            }

            let mut link_names: HashSet<String> =
                COMMON_NAMES.iter().map(|s| (*s).to_string()).collect();
            if let Ok(rd) = fs::read_dir(&dirs.common) {
                for ent in rd.flatten() {
                    if let Ok(s) = ent.file_name().into_string() {
                        link_names.insert(s);
                    }
                }
            }
            for name in link_names {
                if matches!(name.as_str(), "config" | "info" | "hooks" | "commondir") {
                    continue;
                }
                std::os::unix::fs::symlink(dirs.common.join(&name), view_real.join(&name))
                    .map_err(|e| format!("symlink common {name}: {e}"))?;
            }

            let gd_logs = dirs.gitdir.join("logs");
            if !gd_logs.exists() {
                let _ = fs::create_dir(&gd_logs);
            }

            let mut initial_state: HashMap<String, Option<Vec<u8>>> = HashMap::new();
            let mut admin_links: HashSet<String> =
                ADMIN_LINKED.iter().map(|s| (*s).to_string()).collect();
            if let Ok(rd) = fs::read_dir(&dirs.gitdir) {
                for ent in rd.flatten() {
                    if let Ok(s) = ent.file_name().into_string() {
                        if s.starts_with("sharedindex.") {
                            admin_links.insert(s);
                        }
                    }
                }
            }
            for name in admin_links {
                let p = dirs.gitdir.join(&name);
                if let Ok(m) = fs::symlink_metadata(&p) {
                    if m.file_type().is_symlink() {
                        return Err(format!("the checkout's git directory has {name} as a link"));
                    }
                    if let Ok(real_p) = fs::canonicalize(&p) {
                        if real_p.parent() != Some(dirs.gitdir.as_path()) {
                            return Err(format!(
                                "the checkout's git directory has {name} as a link"
                            ));
                        }
                    }
                }
                std::os::unix::fs::symlink(&p, admin_real.join(&name))
                    .map_err(|e| format!("symlink admin {name}: {e}"))?;
                initial_state.insert(name, None);
            }

            for &name in WORKTREE_STATE {
                let p = dirs.gitdir.join(name);
                if !p.exists() && name != "HEAD" {
                    continue;
                }
                let bytes = read_regular_bytes(&p).ok_or_else(|| {
                    format!("the checkout's {name} couldn't be read as a plain file")
                })?;
                let dst = admin_real.join(name);
                fs::write(&dst, &bytes).map_err(|e| format!("write admin {name}: {e}"))?;
                let _ = fs::set_permissions(&dst, fs::Permissions::from_mode(0o600));
                initial_state.insert(name.to_string(), Some(bytes));
            }

            for &name in WORKTREE_STATE_DIRS {
                let p = dirs.gitdir.join(name);
                let Ok(m) = fs::symlink_metadata(&p) else {
                    continue;
                };
                if m.file_type().is_symlink() || !m.is_dir() {
                    return Err(format!("the checkout's git directory has {name} as a link"));
                }
                std::os::unix::fs::symlink(&p, admin_real.join(name))
                    .map_err(|e| format!("symlink admin dir {name}: {e}"))?;
                initial_state.insert(name.to_string(), None);
            }

            fs::write(
                admin_real.join("commondir"),
                format!("{}\n", view_real.display()),
            )
            .map_err(|e| format!("write commondir: {e}"))?;
            fs::write(
                admin_real.join("gitdir"),
                format!("{}\n", dirs.checkout.join(".git").display()),
            )
            .map_err(|e| format!("write gitdir: {e}"))?;
            let info_target = if dirs.linked {
                dirs.gitdir.join("info")
            } else {
                view_info
            };
            std::os::unix::fs::symlink(info_target, admin_real.join("info"))
                .map_err(|e| format!("symlink info: {e}"))?;

            let proof = pinned_walk(&dirs.common, &dirs.gitdir, dirs.linked);
            if !proof.ok {
                return Err("the checkout's repository has a folder that is a link".to_string());
            }

            Ok(Self {
                view_dir: view_real,
                admin_dir: admin_real,
                dirs,
                initial_state,
                prior_worktrees,
                gitdir_fd,
                gitdir_dev_ino,
                home: real_home,
                binding_repo: binding_repo.map(|p| p.to_path_buf()),
                doing: doing.map(|s| s.to_string()),
            })
        })();

        if result.is_err() {
            let _ = fs::remove_dir_all(&view_dir);
            let _ = fs::remove_dir_all(&admin_dir);
        }
        result
    }

    fn env_pairs(&self) -> Vec<(String, String)> {
        vec![
            (
                "GIT_DIR".to_string(),
                self.admin_dir.to_string_lossy().into_owned(),
            ),
            (
                "GIT_COMMON_DIR".to_string(),
                self.view_dir.to_string_lossy().into_owned(),
            ),
            (
                "GIT_WORK_TREE".to_string(),
                self.dirs.checkout.to_string_lossy().into_owned(),
            ),
        ]
    }

    fn restore(&self, text: &str, args: &[&str]) -> String {
        let view_s = self.view_dir.to_string_lossy();
        let admin_s = self.admin_dir.to_string_lossy();
        if !text.contains(view_s.as_ref()) && !text.contains(admin_s.as_ref()) {
            return text.to_string();
        }
        let main_wt = self
            .dirs
            .common
            .parent()
            .unwrap_or(&self.dirs.common)
            .to_string_lossy();
        let common_s = self.dirs.common.to_string_lossy();
        let gitdir_s = self.dirs.gitdir.to_string_lossy();
        let as_wt = args.contains(&"worktree");
        let s1 = text.replace(admin_s.as_ref(), gitdir_s.as_ref());
        let s2 = s1.replace(&format!("{view_s}/"), &format!("{common_s}/"));
        s2.replace(
            view_s.as_ref(),
            if as_wt {
                main_wt.as_ref()
            } else {
                common_s.as_ref()
            },
        )
    }

    fn config_problem(&self, cwd: &Path, timeout_ms: u64) -> Option<String> {
        if check_lfs_config(&self.dirs.checkout) {
            return Some(
                "the checkout's .lfsconfig sets a git-lfs key that can run a command".to_string(),
            );
        }
        let env_owned = self.env_pairs();
        let env_refs: Vec<(&str, &str)> = env_owned
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let cfg = spawn_git_hardened(
            cwd,
            &[
                "--no-optional-locks",
                "config",
                "--list",
                "--no-includes",
                "--show-scope",
                "-z",
            ],
            &env_refs,
            timeout_ms.clamp(1, WORKTREE_TIMEOUT_MS),
        );
        if cfg.code != 0 {
            return Some("its config couldn't be read".to_string());
        }
        if let Some(key) = command_setting_in_listing(&cfg.stdout, true) {
            return Some(format!(
                "the project's git config sets {key}, which can run a command"
            ));
        }
        None
    }

    fn settle(&self) -> Option<String> {
        let still_bound = bound_dirs(&self.dirs.checkout, self.binding_repo.as_deref())
            .map(|again| again.gitdir == self.dirs.gitdir && again.common == self.dirs.common)
            .unwrap_or(false);
        if !still_bound {
            record_git_incident(
                &self.home,
                &self.dirs.checkout,
                &self.dirs.common,
                "rebound",
                self.doing.as_deref(),
                &[SwappedEntry {
                    path: self
                        .dirs
                        .checkout
                        .join(".git")
                        .to_string_lossy()
                        .into_owned(),
                    leads_to: None,
                }],
            );
            return Some("the checkout's repository changed while git ran".to_string());
        }
        let proof = pinned_walk(&self.dirs.common, &self.dirs.gitdir, self.dirs.linked);
        if !proof.ok {
            let swapped = if proof.swapped.is_empty() {
                vec![SwappedEntry {
                    path: self
                        .dirs
                        .checkout
                        .join(".git")
                        .to_string_lossy()
                        .into_owned(),
                    leads_to: None,
                }]
            } else {
                proof.swapped
            };
            record_git_incident(
                &self.home,
                &self.dirs.checkout,
                &self.dirs.common,
                "swapped",
                self.doing.as_deref(),
                &swapped,
            );
            return Some("the checkout's repository changed while git ran".to_string());
        }

        // Verify the directory path still resolves strictly to our pinned gitdir inode before carrying back.
        let check_anchor = || -> Result<(), ()> {
            let fresh = DirFd::open_strict_absolute(&self.dirs.gitdir).map_err(|_| ())?;
            let dev_ino = fresh.dev_ino().map_err(|_| ())?;
            if dev_ino != self.gitdir_dev_ino {
                return Err(());
            }
            Ok(())
        };

        for &name in WORKTREE_STATE {
            let src = self.admin_dir.join(name);
            let meta = fs::symlink_metadata(&src).ok();
            let was = self.initial_state.get(name).and_then(|v| v.as_ref());
            match meta {
                None => {
                    if was.is_some() {
                        if check_anchor().is_err() {
                            record_git_incident(
                                &self.home,
                                &self.dirs.checkout,
                                &self.dirs.common,
                                "moved",
                                self.doing.as_deref(),
                                &[SwappedEntry {
                                    path: self.dirs.gitdir.to_string_lossy().into_owned(),
                                    leads_to: None,
                                }],
                            );
                            return Some(
                                "the checkout's repository changed while git ran".to_string(),
                            );
                        }
                        let _ = self.gitdir_fd.unlinkat(name, false);
                    }
                }
                Some(m) if !m.file_type().is_symlink() && m.is_file() => {
                    let Ok(bytes) = fs::read(&src) else { continue };
                    if was.map(|b| b.as_slice()) == Some(bytes.as_slice()) {
                        continue;
                    }
                    if check_anchor().is_err() {
                        record_git_incident(
                            &self.home,
                            &self.dirs.checkout,
                            &self.dirs.common,
                            "moved",
                            self.doing.as_deref(),
                            &[SwappedEntry {
                                path: self.dirs.gitdir.to_string_lossy().into_owned(),
                                leads_to: None,
                            }],
                        );
                        return Some("the checkout's repository changed while git ran".to_string());
                    }
                    if self
                        .gitdir_fd
                        .atomic_write_file(name, &bytes, 0o600 as libc::mode_t)
                        .is_err()
                    {
                        return Some(
                            "the checkout's git state couldn't be carried back after git ran"
                                .to_string(),
                        );
                    }
                }
                _ => {}
            }
        }

        // Relink any newly created worktree `.git` file if older git pointed it at the temp view.
        if let Some(err) = self.relink_added() {
            return Some(err);
        }
        None
    }

    fn relink_added(&self) -> Option<String> {
        let wt_root = self.dirs.common.join("worktrees");
        let Ok(rd) = fs::read_dir(&wt_root) else {
            return None;
        };
        for ent in rd.flatten() {
            let Ok(id) = ent.file_name().into_string() else {
                continue;
            };
            if self.prior_worktrees.contains(&id) {
                continue;
            }
            let admin = wt_root.join(&id);
            let Some(named_raw) = read_regular_string(&admin.join("gitdir")) else {
                continue;
            };
            let named = named_raw.trim();
            let named_path = Path::new(named);
            if !named_path.is_absolute() || named_path.file_name() != Some(OsStr::new(".git")) {
                continue;
            }
            let stale = format!(
                "gitdir: {}",
                self.view_dir.join("worktrees").join(&id).display()
            );
            let Some(folder_raw) = named_path.parent() else {
                continue;
            };
            let Ok(folder) = fs::canonicalize(folder_raw) else {
                continue;
            };
            let dotgit = folder.join(".git");
            if read_regular_string(&dotgit).map(|s| s.trim().to_string()) != Some(stale.clone()) {
                continue;
            }
            let Ok(folder_fd) = DirFd::open_strict_absolute(&folder) else {
                return Some(
                    "the new checkout's folder changed before it could be pointed at its repository"
                        .to_string(),
                );
            };
            let replacement = format!("gitdir: {}\n", admin.display());
            if folder_fd
                .atomic_write_file(".git", replacement.as_bytes(), 0o644 as libc::mode_t)
                .is_err()
            {
                return Some(
                    "the new checkout's .git couldn't be pointed at its repository".to_string(),
                );
            }
            if let Err(err) = bound_dirs(&folder, self.dirs.common.parent()) {
                return Some(err);
            }
        }
        None
    }
}

/// Run a hardened teardown/checkout git command through a frozen private view and OS checkout lock.
/// Matches `src/teardown-git.ts` `teardownGit` security invariants (nested repo, gitlink, config, LFS, pinned walk).
pub fn run_teardown_git(
    cwd: &Path,
    args: &[&str],
    binding_repo: Option<&Path>,
    home: &Path,
    doing: Option<&str>,
) -> GitExecResult {
    run_teardown_git_with_timeout(cwd, args, binding_repo, home, doing, WORKTREE_TIMEOUT_MS)
}

pub fn run_teardown_git_with_timeout(
    cwd: &Path,
    args: &[&str],
    binding_repo: Option<&Path>,
    home: &Path,
    doing: Option<&str>,
    timeout_ms: u64,
) -> GitExecResult {
    run_teardown_git_checked(
        cwd,
        args,
        binding_repo,
        home,
        doing,
        timeout_ms,
        timeout_ms,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn run_teardown_git_checked(
    cwd: &Path,
    args: &[&str],
    binding_repo: Option<&Path>,
    home: &Path,
    doing: Option<&str>,
    timeout_ms: u64,
    preflight_timeout_ms: u64,
    before_exec: Option<&dyn Fn() -> Result<(), String>>,
) -> GitExecResult {
    let Some(root) = checkout_root_of(cwd) else {
        return GitExecResult {
            code: 128,
            stdout: String::new(),
            stderr: "fatal: not a git repository (or any of the parent directories): .git\n"
                .to_string(),
            timed_out: false,
        };
    };
    let Ok(real_root) = fs::canonicalize(&root) else {
        return GitExecResult::refused("the checkout couldn't be found");
    };
    let _lock = if CheckoutLock::is_held_by_current_thread(home, &real_root.to_string_lossy()) {
        None
    } else {
        match CheckoutLock::acquire(home, &real_root.to_string_lossy(), 10 * 60_000) {
            Ok(l) => Some(l),
            Err(CheckoutLockError::Busy) => {
                return GitExecResult::refused(
                    "another of Toolroll's git commands on this checkout is still running",
                );
            }
            Err(CheckoutLockError::Other(e)) => return GitExecResult::refused(e),
        }
    };

    let preflight_deadline = Instant::now() + Duration::from_millis(preflight_timeout_ms.max(1));
    let view = match FrozenGitView::open(&root, binding_repo, home, doing) {
        Ok(v) => v,
        Err(e) => return GitExecResult::refused(e),
    };
    let rem_cfg_ms = preflight_deadline
        .saturating_duration_since(Instant::now())
        .as_millis() as u64;
    if rem_cfg_ms == 0 {
        if let Some(check) = before_exec {
            if let Err(reason) = check() {
                return GitExecResult::refused(reason);
            }
        }
        return GitExecResult::refused("git config preflight timed out");
    }
    if let Some(problem) = view.config_problem(cwd, rem_cfg_ms) {
        return GitExecResult::refused(problem);
    }
    #[cfg(test)]
    run_test_after_preflight_delay();

    let removal = args.len() >= 2 && args[0] == "worktree" && args[1] == "remove";
    let forced = removal && args.contains(&"--force");
    let inspection = args.contains(&"status") || args.contains(&"diff");
    let mut safe_args: Vec<String> = Vec::with_capacity(args.len() + 20);
    for &f in TEARDOWN_FLAGS {
        safe_args.push(f.to_string());
    }
    for &f in WRITE_VIEW_FLAGS {
        safe_args.push(f.to_string());
    }
    safe_args.push("-c".to_string());
    safe_args.push("diff.ignoreSubmodules=all".to_string());
    safe_args.push("-c".to_string());
    safe_args.push("commit.gpgsign=false".to_string());
    safe_args.push("-c".to_string());
    safe_args.push("tag.gpgsign=false".to_string());
    let mut inserted_submod = false;
    for &a in args {
        safe_args.push(a.to_string());
        if inspection
            && !inserted_submod
            && (a == "status" || a == "diff")
            && !args.contains(&"--ignore-submodules=all")
        {
            safe_args.push("--ignore-submodules=all".to_string());
            inserted_submod = true;
        }
    }

    let needs_target_check =
        removal || inspection || args.contains(&"checkout") || args.contains(&"clean");

    let run_with_env = |env_pairs: &[(String, String)]| -> GitExecResult {
        if let Some(check) = before_exec {
            if let Err(reason) = check() {
                return GitExecResult::refused(reason);
            }
        }
        let arg_refs: Vec<&str> = safe_args.iter().map(String::as_str).collect();
        let env_refs: Vec<(&str, &str)> = env_pairs
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let mut res = spawn_git_hardened(cwd, &arg_refs, &env_refs, timeout_ms);
        res.stdout = view.restore(&res.stdout, args);
        res.stderr = view.restore(&res.stderr, args);
        res
    };

    let result = if !needs_target_check {
        run_with_env(&view.env_pairs())
    } else {
        let target = if removal {
            let raw = args.last().copied().unwrap_or("");
            if Path::new(raw).is_absolute() {
                PathBuf::from(raw)
            } else {
                cwd.join(raw)
            }
        } else {
            cwd.to_path_buf()
        };
        let target_binding = binding_repo.or_else(|| view.dirs.common.parent());
        let target_root = match checkout_root_of(&target) {
            Some(r) => r,
            None => {
                return GitExecResult {
                    code: 128,
                    stdout: String::new(),
                    stderr:
                        "fatal: not a git repository (or any of the parent directories): .git\n"
                            .to_string(),
                    timed_out: false,
                };
            }
        };
        let target_real = fs::canonicalize(&target_root).ok();
        let _target_lock = if target_real.as_ref() != Some(&real_root) {
            let Some(tr) = target_real else {
                return GitExecResult::refused("the checkout couldn't be found");
            };
            if CheckoutLock::is_held_by_current_thread(home, &tr.to_string_lossy()) {
                None
            } else {
                match CheckoutLock::acquire(home, &tr.to_string_lossy(), 10 * 60_000) {
                    Ok(l) => Some(l),
                    Err(CheckoutLockError::Busy) => {
                        return GitExecResult::refused(
                            "another of Toolroll's git commands on this checkout is still running",
                        );
                    }
                    Err(CheckoutLockError::Other(e)) => return GitExecResult::refused(e),
                }
            }
        } else {
            None
        };

        let target_view = match FrozenGitView::open(&target_root, target_binding, home, doing) {
            Ok(v) => v,
            Err(e) => return GitExecResult::refused(e),
        };
        if removal {
            let rem_target_cfg_ms = preflight_deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .max(1) as u64;
            if let Some(problem) = target_view.config_problem(&target, rem_target_cfg_ms) {
                return GitExecResult::refused(problem);
            }
        }
        if target.exists() {
            match has_nested_repo(&target) {
                Ok(true) => {
                    return GitExecResult::refused("the checkout contains a nested repository")
                }
                Ok(false) => {}
                Err(_) => {
                    return GitExecResult::refused(
                        "the checkout couldn't be inspected for nested repositories",
                    );
                }
            }
        }
        // Check for gitlinks in index without invoking filters.
        let tv_env = target_view.env_pairs();
        let tv_env_refs: Vec<(&str, &str)> = tv_env
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let mut ls_args: Vec<&str> = Vec::new();
        ls_args.extend_from_slice(TEARDOWN_FLAGS);
        ls_args.extend_from_slice(WRITE_VIEW_FLAGS);
        ls_args.extend_from_slice(&["ls-files", "--stage", "-z"]);
        let idx = spawn_git_hardened(&target, &ls_args, &tv_env_refs, WORKTREE_TIMEOUT_MS);
        if idx.code != 0 {
            return GitExecResult::refused("the checkout's index couldn't be read");
        }
        if idx.stdout.split('\0').any(|e| e.starts_with("160000 ")) {
            return GitExecResult::refused("the checkout contains a gitlink");
        }

        let mut env_for_cmd = view.env_pairs();
        if removal && !forced {
            for (k, v) in &mut env_for_cmd {
                if k == "GIT_COMMON_DIR" {
                    *v = target_view.view_dir.to_string_lossy().into_owned();
                }
            }
        }
        let ran = run_with_env(&env_for_cmd);
        if !removal {
            if let Some(why) = target_view.settle() {
                return GitExecResult::refused(why);
            }
        }
        ran
    };

    if let Some(why) = view.settle() {
        return GitExecResult::refused(why);
    }
    result
}

/// Run a hardened read-only git command strictly against a main repository's frozen git view
/// (NEVER entering any worktree working tree, optional temporary `GIT_INDEX_FILE` copy).
/// Used to inspect a broken checkout's staged index and reflog commits safely before set-aside
/// without touching the working tree or trusting unaudited `.git/config`.
/// Caller is expected to hold `CheckoutLock` on `repo` when called during set-aside.
pub fn run_repo_git_no_worktree(
    repo: &Path,
    home: &Path,
    args: &[&str],
    index_file: Option<&Path>,
    timeout_ms: u64,
) -> GitExecResult {
    run_repo_git_no_worktree_with_stdin(repo, home, args, index_file, None, timeout_ms)
}

pub fn run_repo_git_no_worktree_with_stdin(
    repo: &Path,
    home: &Path,
    args: &[&str],
    index_file: Option<&Path>,
    stdin_bytes: Option<&[u8]>,
    timeout_ms: u64,
) -> GitExecResult {
    let view = match FrozenGitView::open(repo, Some(repo), home, Some("set-aside")) {
        Ok(v) => v,
        Err(e) => return GitExecResult::refused(e),
    };
    if let Some(problem) = view.config_problem(repo, timeout_ms) {
        return GitExecResult::refused(problem);
    }
    let mut full_args: Vec<&str> = Vec::with_capacity(args.len() + TEARDOWN_FLAGS.len() + 6);
    full_args.extend_from_slice(TEARDOWN_FLAGS);
    full_args.extend_from_slice(&["-c", "protocol.allow=never", "-c", "core.splitIndex=false"]);
    full_args.extend_from_slice(args);
    let admin_s = view.admin_dir.to_string_lossy().into_owned();
    let common_s = view.view_dir.to_string_lossy().into_owned();
    let idx_s = index_file.map(|p| p.to_string_lossy().into_owned());
    let mut env: Vec<(&str, &str)> = vec![
        ("GIT_DIR", admin_s.as_str()),
        ("GIT_COMMON_DIR", common_s.as_str()),
    ];
    if let Some(ref idx) = idx_s {
        env.push(("GIT_INDEX_FILE", idx.as_str()));
    }
    let mut res =
        spawn_git_hardened_with_stdin(Path::new("/"), &full_args, &env, stdin_bytes, timeout_ms);
    res.stdout = view.restore(&res.stdout, args);
    res.stderr = view.restore(&res.stderr, args);
    if let Some(why) = view.settle() {
        return GitExecResult::refused(why);
    }
    res
}

#[cfg(test)]
std::thread_local! {
    static TEST_AFTER_PREFLIGHT_DELAY_MS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn set_test_after_preflight_delay_ms(ms: u64) {
    TEST_AFTER_PREFLIGHT_DELAY_MS.with(|c| c.set(ms));
}

#[cfg(test)]
fn run_test_after_preflight_delay() {
    let ms = TEST_AFTER_PREFLIGHT_DELAY_MS.with(|c| c.get());
    if ms > 0 {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn tmp(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("tr-gitview-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&p).unwrap();
        fs::canonicalize(&p).unwrap()
    }

    #[test]
    fn dirfd_refuses_symlinks_and_performs_pinned_renameat() {
        let root = tmp("dirfd");
        let root_fd = DirFd::open_nofollow(&root).unwrap();
        let src = root_fd
            .mkdirat_and_open("proj", 0o700 as libc::mode_t)
            .unwrap();
        let wt = src.mkdirat_and_open("wt-1", 0o700 as libc::mode_t).unwrap();
        wt.atomic_write_file("hello.txt", b"world\n", 0o600 as libc::mode_t)
            .unwrap();
        let pinned_id = wt.dev_ino().unwrap();
        drop(wt);

        // Symlink inside root cannot be opened as a DirFd.
        let outside = tmp("outside");
        symlink(&outside, root.join("sneaky")).unwrap();
        assert!(root_fd.openat_dir("sneaky").is_err());

        // Rename via pinned fds preserves exact inode.
        let aside = root_fd
            .mkdirat_and_open(".set-aside", 0o700 as libc::mode_t)
            .unwrap();
        src.renameat_to("wt-1", &aside, "moved").unwrap();
        let moved_fd = aside.openat_dir("moved").unwrap();
        assert_eq!(moved_fd.dev_ino().unwrap(), pinned_id);
        assert_eq!(
            moved_fd.read_file_bounded("hello.txt", 1024).unwrap(),
            b"world\n"
        );
        assert!(!src.entry_exists_nofollow("wt-1"));

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn checkout_lock_excludes_concurrent_acquirer_and_releases_on_drop() {
        let home = tmp("lock");
        let lock1 = CheckoutLock::acquire(&home, "/repo/a", 1_000).unwrap();
        assert!(matches!(
            CheckoutLock::acquire(&home, "/repo/a", 60),
            Err(CheckoutLockError::Busy)
        ));
        drop(lock1);
        assert!(CheckoutLock::acquire(&home, "/repo/a", 1_000).is_ok());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn teardown_git_rev_parse_works_on_fresh_repo() {
        let base = tmp("td");
        let home = base.join("home");
        let repo = base.join("repo");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&repo).unwrap();
        let init = spawn_git_hardened(&repo, &["init", "-b", "main"], &[], 15_000);
        assert_eq!(init.code, 0, "init: {}", init.stderr);
        fs::write(repo.join("a.txt"), "hi\n").unwrap();
        let add = spawn_git_hardened(&repo, &["add", "a.txt"], &[], 15_000);
        assert_eq!(add.code, 0, "add: {}", add.stderr);
        let commit = spawn_git_hardened(
            &repo,
            &["commit", "-m", "init"],
            &[
                ("GIT_AUTHOR_NAME", "T"),
                ("GIT_AUTHOR_EMAIL", "t@e"),
                ("GIT_COMMITTER_NAME", "T"),
                ("GIT_COMMITTER_EMAIL", "t@e"),
            ],
            15_000,
        );
        assert_eq!(commit.code, 0, "commit: {}", commit.stderr);
        let res = run_teardown_git(
            &repo,
            &[
                "--no-optional-locks",
                "rev-parse",
                "--verify",
                "--quiet",
                "main^{commit}",
            ],
            Some(&repo),
            &home,
            Some("test"),
        );
        assert_eq!(
            res.code, 0,
            "rev-parse failed: code={} stdout={:?} stderr={:?}",
            res.code, res.stdout, res.stderr
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn spawn_git_hardened_deadline_covers_helper_holding_stdout_and_stderr() {
        let base = tmp("helper-pipe");
        let pid_file = base.join("helper.pid");
        let cmd_str = format!(
            "alias.linger=!sh -c 'sleep 30 & echo $! > {}; exit 0'",
            pid_file.display()
        );
        let base_c = base.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let started = Instant::now();
        std::thread::spawn(move || {
            let res = spawn_git_hardened(&base_c, &["-c", &cmd_str, "linger"], &[], 300);
            let _ = tx.send(res);
        });
        let res = match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(r) => r,
            Err(_) => {
                if let Ok(pid_txt) = fs::read_to_string(&pid_file) {
                    if let Ok(pid) = pid_txt.trim().parse::<libc::pid_t>() {
                        unsafe {
                            libc::kill(pid, libc::SIGKILL);
                        }
                    }
                }
                let _ = fs::remove_dir_all(&base);
                panic!("spawn_git_hardened stalled past deadline while helper held pipes open");
            }
        };
        let elapsed = started.elapsed();
        assert!(res.timed_out);
        assert_eq!(res.code, 124);
        assert!(elapsed < Duration::from_secs(2), "took {elapsed:?}");
        let pid: libc::pid_t = fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        // guard: bound ceiling for kernel reaping the SIGKILLed process-group member
        let reap_dl = Instant::now() + Duration::from_millis(500);
        let mut alive_rc = unsafe { libc::kill(pid, 0) };
        while alive_rc == 0 && Instant::now() < reap_dl {
            std::thread::sleep(Duration::from_millis(10));
            alive_rc = unsafe { libc::kill(pid, 0) };
        }
        if alive_rc == 0 {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
        let _ = fs::remove_dir_all(&base);
        assert_ne!(
            alive_rc, 0,
            "helper {pid} must be killed with process group"
        );
    }
}
