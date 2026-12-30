//! Descriptor-relative private storage (`PrivateDir`), bound run-host inspection & stop,
//! HMAC-sealed runner-process verification, and coalesced OS watch hints (`kqueue` / `inotify`).

use crate::liveness::{
    hex_encode, now_iso_utc, parse_identity_provider, parse_iso_timestamp_ms,
    verify_hmac_sha256_hex, verify_process_liveness, verify_run_host_liveness, GoneReason,
    IdentityProvider, MachineContext, ProcessLiveness, ProcessProbe, RunHostCommandExpectation,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::ffi::{CStr, CString};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::io::{FromRawFd, RawFd};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Instant;
use tokio::sync::Notify;

pub const RUN_HOST_PROTOCOL_VERSION: u32 = 1;
pub const RUN_HOSTS_DIR: &str = "run-hosts";
pub const RUNNER_PROCESS_DIR: &str = "runner-processes";

pub const MAX_SPEC_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_RECORD_BYTES: usize = 512 * 1024;
pub const MAX_EXIT_BYTES: usize = MAX_SPEC_BYTES * 8;
pub const MAX_RUNNER_RECORD_BYTES: usize = 64 * 1024;
pub const MAX_RUNNER_PROCESSES: usize = 64;

const VALID_TRANSPORTS: &[&str] = &[
    "claude-stream-jsonl",
    "stream-jsonl",
    "gemini-stream-jsonl",
    "pi-stream-jsonl",
    "acp",
    "plain",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StorageError {
    NotFound,
    Untrusted(String),
    Invalid(String),
    Io(String),
}

impl std::fmt::Display for StorageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StorageError::NotFound => write!(f, "not found"),
            StorageError::Untrusted(m) => write!(f, "untrusted storage: {m}"),
            StorageError::Invalid(m) => write!(f, "invalid record: {m}"),
            StorageError::Io(m) => write!(f, "storage I/O error: {m}"),
        }
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex_encode(&Sha256::digest(bytes))
}

pub fn credential_digest(credential_hash: &str) -> String {
    sha256_hex(format!("runner-process:{credential_hash}").as_bytes())[..32].to_string()
}

pub fn runner_process_filename(runner: &str) -> String {
    format!("{}.json", &sha256_hex(runner.as_bytes())[..32])
}

pub fn parse_run_pointer_filename(name: &str) -> Option<i64> {
    let stem = name.strip_prefix("run-")?.strip_suffix(".json")?;
    (!stem.is_empty() && stem.bytes().all(|b| b.is_ascii_digit()))
        .then(|| stem.parse::<i64>().ok())
        .flatten()
        .filter(|&id| id > 0)
}

// ---- Descriptor-Relative Private Storage (`PrivateDir`) --------------------

static ATOMIC_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn current_euid() -> libc::uid_t {
    unsafe { libc::geteuid() }
}

#[allow(clippy::unnecessary_cast)]
fn stat_id(st: &libc::stat) -> (u64, u64) {
    (st.st_dev as u64, st.st_ino as u64)
}

fn map_os_err(op: &str, label: &str, untrusted_other: bool) -> StorageError {
    let e = std::io::Error::last_os_error();
    if e.kind() == std::io::ErrorKind::NotFound {
        StorageError::NotFound
    } else if untrusted_other {
        StorageError::Untrusted(format!("{op} {label}: {e}"))
    } else {
        StorageError::Io(format!("{op} {label}: {e}"))
    }
}

fn single_name_cstr(name: &str) -> Result<CString, StorageError> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(StorageError::Untrusted(format!(
            "invalid entry name {name:?}"
        )));
    }
    CString::new(name.as_bytes()).map_err(|_| StorageError::Untrusted("NUL in name".to_string()))
}

fn check_owner_private(
    st: &libc::stat,
    want: libc::mode_t,
    label: &str,
) -> Result<(), StorageError> {
    if (st.st_mode & libc::S_IFMT) != want {
        return Err(StorageError::Untrusted(format!("{label}: wrong file type")));
    }
    if (st.st_mode & (0o077 as libc::mode_t)) != 0 || st.st_uid != current_euid() {
        let m = if want == libc::S_IFDIR {
            "0700"
        } else {
            "0600"
        };
        return Err(StorageError::Untrusted(format!(
            "{label}: must be owner-only ({m})"
        )));
    }
    Ok(())
}

fn open_verified_at(
    parent_fd: RawFd,
    parent_path: &Path,
    name: &str,
    want_dir: bool,
    max_bytes: Option<usize>,
) -> Result<(RawFd, libc::stat), StorageError> {
    let c_name = single_name_cstr(name)?;
    let label = format!("{}/{name}", parent_path.display());
    let want = if want_dir {
        libc::S_IFDIR
    } else {
        libc::S_IFREG
    };

    let mut link_st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe {
        libc::fstatat(
            parent_fd,
            c_name.as_ptr(),
            &mut link_st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(map_os_err("fstatat", &label, false));
    }
    if (link_st.st_mode & libc::S_IFMT) != want {
        return Err(StorageError::Untrusted(format!(
            "{label}: symlink or wrong type"
        )));
    }
    if max_bytes.is_some_and(|m| usize::try_from(link_st.st_size).unwrap_or(usize::MAX) > m) {
        return Err(StorageError::Invalid(format!("{label}: exceeds max size")));
    }

    let flags = libc::O_RDONLY
        | libc::O_NOFOLLOW
        | libc::O_CLOEXEC
        | if want_dir {
            libc::O_DIRECTORY
        } else {
            libc::O_NONBLOCK
        };
    let fd = unsafe { libc::openat(parent_fd, c_name.as_ptr(), flags) };
    if fd < 0 {
        return Err(map_os_err("openat", &label, true));
    }

    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let check = (|| {
        if unsafe { libc::fstat(fd, &mut st) } != 0 {
            return Err(map_os_err("fstat", &label, false));
        }
        check_owner_private(&st, want, &label)?;
        if stat_id(&st) != stat_id(&link_st) {
            return Err(StorageError::Untrusted(format!(
                "{label}: changed during open"
            )));
        }
        if max_bytes.is_some_and(|m| usize::try_from(st.st_size).unwrap_or(usize::MAX) > m) {
            return Err(StorageError::Invalid(format!(
                "{label}: grew past max size"
            )));
        }
        Ok(())
    })();
    if let Err(err) = check {
        unsafe { libc::close(fd) };
        return Err(err);
    }
    Ok((fd, st))
}

/// Pinned owner-only (`0700`) directory fd; every child open/stat/scan/rename uses `*at` syscalls.
pub struct PrivateDir {
    fd: RawFd,
    path: PathBuf,
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        unsafe { libc::close(self.fd) };
    }
}

impl PrivateDir {
    pub fn open_root(parent_dir: &Path, child_name: &str) -> Result<Self, StorageError> {
        let parent_real = std::fs::canonicalize(parent_dir).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                StorageError::NotFound
            } else {
                StorageError::Io(format!("realpath {}: {e}", parent_dir.display()))
            }
        })?;
        let c_parent = CString::new(parent_real.as_os_str().as_bytes())
            .map_err(|_| StorageError::Untrusted("NUL in parent path".to_string()))?;
        let pfd = unsafe {
            libc::open(
                c_parent.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if pfd < 0 {
            return Err(map_os_err(
                "open",
                &parent_real.display().to_string(),
                false,
            ));
        }
        let res = open_verified_at(pfd, &parent_real, child_name, true, None);
        unsafe { libc::close(pfd) };
        let (fd, _) = res?;
        Ok(Self {
            fd,
            path: parent_real.join(child_name),
        })
    }

    pub fn open_subdir(&self, name: &str) -> Result<Self, StorageError> {
        let (fd, _) = open_verified_at(self.fd, &self.path, name, true, None)?;
        Ok(Self {
            fd,
            path: self.path.join(name),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn entry_exists(&self, name: &str) -> Result<bool, StorageError> {
        let c_name = single_name_cstr(name)?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatat(self.fd, c_name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) }
            == 0
        {
            return Ok(true);
        }
        match map_os_err("fstatat", name, false) {
            StorageError::NotFound => Ok(false),
            err => Err(err),
        }
    }

    pub fn read_file(&self, name: &str, max_bytes: usize) -> Result<Vec<u8>, StorageError> {
        let (fd, st) = open_verified_at(self.fd, &self.path, name, false, Some(max_bytes))?;
        let mut f = unsafe { std::fs::File::from_raw_fd(fd) };
        let mut buf = Vec::with_capacity(usize::try_from(st.st_size).unwrap_or(0).min(max_bytes));
        (&mut f)
            .take((max_bytes + 1) as u64)
            .read_to_end(&mut buf)
            .map_err(|e| StorageError::Io(format!("read {name}: {e}")))?;
        if buf.len() > max_bytes {
            return Err(StorageError::Invalid(format!("{name} exceeded max size")));
        }
        Ok(buf)
    }

    pub fn write_atomic(&self, name: &str, payload: &[u8]) -> Result<(), StorageError> {
        let c_name = single_name_cstr(name)?;
        let label = self.path.display().to_string();
        let mut dir_st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(self.fd, &mut dir_st) } != 0 {
            return Err(map_os_err("fstat", &label, false));
        }
        check_owner_private(&dir_st, libc::S_IFDIR, &label)?;

        let tmp = format!(
            "{name}.{}-{}.tmp",
            std::process::id(),
            ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        );
        let c_tmp = single_name_cstr(&tmp)?;
        let fd = unsafe {
            libc::openat(
                self.fd,
                c_tmp.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if fd < 0 {
            return Err(map_os_err("openat", &tmp, false));
        }
        let res = (|| -> std::io::Result<()> {
            let mut f = unsafe { std::fs::File::from_raw_fd(fd) };
            f.write_all(payload)?;
            f.sync_all()
        })();
        if let Err(e) = res {
            unsafe { libc::unlinkat(self.fd, c_tmp.as_ptr(), 0) };
            return Err(StorageError::Io(format!("write {tmp}: {e}")));
        }
        if unsafe { libc::renameat(self.fd, c_tmp.as_ptr(), self.fd, c_name.as_ptr()) } != 0 {
            let err = map_os_err("renameat", name, false);
            unsafe { libc::unlinkat(self.fd, c_tmp.as_ptr(), 0) };
            return Err(err);
        }
        unsafe { libc::fsync(self.fd) };
        Ok(())
    }

    pub fn list_names(&self) -> Result<Vec<String>, StorageError> {
        let sfd = unsafe {
            libc::openat(
                self.fd,
                c".".as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if sfd < 0 {
            return Err(map_os_err("openat", ".", false));
        }
        let dirp = unsafe { libc::fdopendir(sfd) };
        if dirp.is_null() {
            let err = map_os_err("fdopendir", ".", false);
            unsafe { libc::close(sfd) };
            return Err(err);
        }
        read_dir_names_from_dirp(dirp)
    }

    pub fn read_events(
        &self,
        name: &str,
        after_seq: u64,
        byte_offset: u64,
    ) -> Result<EventsRead, StorageError> {
        let (fd, st) = match open_verified_at(self.fd, &self.path, name, false, None) {
            Ok(p) => p,
            Err(StorageError::NotFound) => {
                return Ok(EventsRead {
                    complete_tail: false,
                    events: Vec::new(),
                    next_byte_offset: byte_offset,
                    last_seq: after_seq,
                })
            }
            Err(err) => return Err(err),
        };
        let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
        let len = u64::try_from(st.st_size).unwrap_or(0);
        let mut pos = if byte_offset > len { 0 } else { byte_offset };
        if len <= pos {
            return Ok(EventsRead {
                complete_tail: true,
                events: Vec::new(),
                next_byte_offset: pos,
                last_seq: after_seq,
            });
        }
        file.seek(SeekFrom::Start(pos))
            .map_err(|e| StorageError::Io(format!("seek {name}: {e}")))?;
        let mut reader = BufReader::new(file);
        let (mut events, mut last_seq, mut line) = (Vec::new(), after_seq, Vec::new());
        let mut previous = None;
        loop {
            line.clear();
            let n = (&mut reader)
                .take(64 * 1024 * 1024 + 1)
                .read_until(b'\n', &mut line)
                .map_err(|e| StorageError::Io(format!("read {name}: {e}")))?;
            if n > 64 * 1024 * 1024 {
                return Err(StorageError::Invalid(
                    "host event exceeds size limit".into(),
                ));
            }
            if n == 0 || !line.ends_with(b"\n") {
                break;
            }
            let text = std::str::from_utf8(&line)
                .map_err(|_| StorageError::Invalid("invalid UTF-8 in host log".into()))?;
            let trimmed = text.trim();
            let v: Value = serde_json::from_str(trimmed).map_err(|e| {
                StorageError::Invalid(format!("malformed JSON line in {name}: {e}"))
            })?;
            let Some(o) = v.as_object() else {
                return Err(StorageError::Invalid(format!(
                    "non-object event line in {name}"
                )));
            };
            if o.get("v").and_then(Value::as_u64) != Some(u64::from(RUN_HOST_PROTOCOL_VERSION)) {
                return Err(StorageError::Invalid(format!(
                    "unsupported or missing event version in {name}"
                )));
            }
            let Some(seq) = o.get("seq").and_then(Value::as_u64).filter(|&s| s >= 1) else {
                return Err(StorageError::Invalid(format!(
                    "missing or invalid event sequence in {name}"
                )));
            };
            let Some(kind) = o.get("kind").and_then(Value::as_str).filter(|k| {
                matches!(
                    *k,
                    "host-started"
                        | "spawn-reserved"
                        | "spawn-failed"
                        | "agent-spawned"
                        | "descendant"
                        | "descendant-exit"
                        | "session"
                        | "stream-event"
                        | "stdout"
                        | "stderr"
                        | "container"
                        | "container-empty"
                        | "unknown-process"
                        | "stop-received"
                        | "exited"
                )
            }) else {
                return Err(StorageError::Invalid(format!(
                    "missing or invalid event kind in {name}"
                )));
            };
            if let Some((prior, raw)) = &previous {
                if seq < *prior || (seq == *prior && raw != &v) {
                    return Err(StorageError::Invalid(format!(
                        "conflicting event at sequence {seq}"
                    )));
                }
            }
            previous = Some((seq, v.clone()));
            if seq <= after_seq || seq <= last_seq {
                pos += n as u64;
                continue;
            }
            let expected = last_seq.saturating_add(1);
            if seq != expected {
                return Err(StorageError::Invalid(format!(
                    "event sequence gap in {name}: expected {expected}, got {seq}"
                )));
            }
            pos += n as u64;
            let at = o
                .get("at")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            events.push(RunHostEventLine {
                seq,
                at,
                kind: kind.to_string(),
                raw: v,
            });
            last_seq = seq;
        }
        Ok(EventsRead {
            complete_tail: pos == len,
            events,
            next_byte_offset: pos,
            last_seq,
        })
    }
}

#[cfg(target_vendor = "apple")]
unsafe fn errno_ptr() -> *mut libc::c_int {
    libc::__error()
}

#[cfg(not(target_vendor = "apple"))]
unsafe fn errno_ptr() -> *mut libc::c_int {
    libc::__errno_location()
}

fn read_dir_names_from_dirp(dirp: *mut libc::DIR) -> Result<Vec<String>, StorageError> {
    let mut names = Vec::new();
    let mut read_err: Option<i32> = None;
    loop {
        unsafe { *errno_ptr() = 0 };
        let e = unsafe { libc::readdir(dirp) };
        if e.is_null() {
            let err = unsafe { *errno_ptr() };
            if err != 0 {
                read_err = Some(err);
            }
            break;
        }
        if let Ok(s) = unsafe { CStr::from_ptr((*e).d_name.as_ptr()) }.to_str() {
            if s != "." && s != ".." {
                names.push(s.to_string());
            }
        }
    }
    unsafe { libc::closedir(dirp) };
    if let Some(err) = read_err {
        return Err(StorageError::Io(format!(
            "readdir .: {}",
            std::io::Error::from_raw_os_error(err)
        )));
    }
    Ok(names)
}

// ---- Run-Host Types, Binding, Inspection & Revalidated Stop ----------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunHostRecord {
    pub v: u32,
    pub run_id: i64,
    pub host_dir: String,
    pub spec_path: String,
    pub spec_digest: String,
    pub runtime_dist: String,
    pub pid: u32,
    pub started: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub task_ref: i64,
    #[serde(default)]
    pub task_id: String,
    #[serde(default)]
    pub last_seq: u64,
}

#[allow(dead_code)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunHostSpec {
    run_id: i64,
    host_dir: String,
    transport: String,
    file: String,
    runtime_dist: String,
    args: Vec<String>,
    env: HashMap<String, String>,
    secret_env: Vec<String>,
    owner: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunHostExitRecord {
    pub v: u32,
    pub run_id: i64,
    pub host_pid: u32,
    pub host_started: Option<String>,
    pub spec_digest: String,
    pub code: i32,
    pub timed_out: bool,
    pub not_found: bool,
    pub stopped: bool,
    pub stopped_by_plane: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub containment: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transient_spawn_failure: Option<bool>,
    pub stdout: String,
    pub stderr: String,
    pub session_id: Option<String>,
    pub last_seq: u64,
    pub egress_counts: Option<Value>,
    pub finished_at: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RunHostEventLine {
    pub seq: u64,
    pub at: String,
    pub kind: String,
    pub raw: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EventsRead {
    pub complete_tail: bool,
    pub events: Vec<RunHostEventLine>,
    pub next_byte_offset: u64,
    pub last_seq: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopMode {
    SafePoint,
    Hard,
}

/// Complete durable launch identity required for every run-host pointer inspection or stop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchBinding {
    pub host_dir_name: String,
    pub spec_digest: String,
    pub pid: u32,
    pub started: String,
}

impl LaunchBinding {
    pub fn is_valid(&self) -> bool {
        !self.host_dir_name.is_empty()
            && !self.spec_digest.is_empty()
            && self.pid > 1
            && self.pid <= i32::MAX as u32
            && !self.started.is_empty()
    }
}

/// Confirm the private `run-hosts/` root is valid and contains no pointer for `run_id`.
/// Used only when durable state proves `BeforeHostSpawn`; an unexpected pointer fails closed.
pub fn confirm_no_host_pointer(state_dir: &Path, run_id: i64) -> Result<(), StorageError> {
    let root = PrivateDir::open_root(state_dir, RUN_HOSTS_DIR)?;
    if root.entry_exists(&format!("run-{run_id}.json"))? {
        return Err(StorageError::Untrusted(format!(
            "unexpected unbound pointer run-{run_id}.json"
        )));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq)]
pub enum InspectedRunHost {
    Alive {
        record: Box<RunHostRecord>,
        host_dir_name: String,
    },
    Exited {
        record: Box<RunHostRecord>,
        exit: Box<RunHostExitRecord>,
        host_dir_name: String,
    },
    Crashed {
        record: Box<RunHostRecord>,
        host_dir_name: String,
        reason: String,
    },
    UnsupportedVersion {
        record: Box<RunHostRecord>,
        host_dir_name: String,
        message: String,
        host_gone: bool,
    },
    StorageError {
        reason: String,
    },
    NoPointer,
}

pub fn scan_run_host_ids(root_dir: &PrivateDir) -> Result<Vec<i64>, StorageError> {
    let mut ids: Vec<i64> = root_dir
        .list_names()?
        .iter()
        .filter_map(|n| parse_run_pointer_filename(n))
        .collect();
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

fn bound_host_dir_name(
    root_path: &Path,
    run_id: i64,
    host_dir: &str,
) -> Result<String, StorageError> {
    let path = Path::new(host_dir);
    if !path.is_absolute() || path.parent() != Some(root_path) {
        return Err(StorageError::Untrusted(format!(
            "hostDir {host_dir} escapes pinned root"
        )));
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| StorageError::Untrusted("invalid hostDir name".to_string()))?;
    single_name_cstr(name)?;
    let suffix = name.strip_prefix(&format!("run-{run_id}-")).filter(|s| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    });
    if suffix.is_none() {
        return Err(StorageError::Untrusted(format!(
            "hostDir {name} not bound to run #{run_id}"
        )));
    }
    Ok(name.to_string())
}

fn read_bound_pointer(
    root_dir: &PrivateDir,
    run_id: i64,
    binding: &LaunchBinding,
) -> Result<(RunHostRecord, String), StorageError> {
    if !binding.is_valid() {
        return Err(StorageError::Untrusted(format!(
            "incomplete or invalid launch binding for run #{run_id}"
        )));
    }
    let bytes = root_dir.read_file(&format!("run-{run_id}.json"), MAX_RECORD_BYTES)?;
    let rec: RunHostRecord = serde_json::from_slice(&bytes)
        .map_err(|e| StorageError::Invalid(format!("invalid pointer: {e}")))?;
    if rec.v != RUN_HOST_PROTOCOL_VERSION || rec.run_id != run_id {
        return Err(StorageError::Untrusted(format!(
            "pointer failed binding checks for run #{run_id}"
        )));
    }
    let dir_name = bound_host_dir_name(root_dir.path(), run_id, &rec.host_dir)?;
    if Path::new(&rec.spec_path) != root_dir.path().join(&dir_name).join("spec.json") {
        return Err(StorageError::Untrusted(
            "specPath not bound to hostDir/spec.json".to_string(),
        ));
    }
    if dir_name != binding.host_dir_name
        || rec.spec_digest != binding.spec_digest
        || rec.pid != binding.pid
        || rec.started != binding.started
    {
        return Err(StorageError::Untrusted(
            "pointer disagrees with durable launch".to_string(),
        ));
    }
    Ok((rec, dir_name))
}

fn verify_bound_spec(
    host_dir: &PrivateDir,
    record: &RunHostRecord,
    binding: &LaunchBinding,
) -> Result<(), (bool, String)> {
    let bytes = host_dir
        .read_file("spec.json", MAX_SPEC_BYTES)
        .map_err(|e| (false, format!("unreadable spec.json: {e}")))?;
    let digest = sha256_hex(&bytes);
    if digest != binding.spec_digest || digest != record.spec_digest {
        return Err((
            false,
            "spec.json digest does not match durable launch".to_string(),
        ));
    }
    let raw: Value = serde_json::from_slice(&bytes)
        .map_err(|_| (false, "spec.json is not valid JSON".to_string()))?;
    let Some(spec_obj) = raw.as_object() else {
        return Err((false, "spec.json is not a JSON object".to_string()));
    };
    match spec_obj.get("v") {
        Some(v) if v.as_u64() == Some(u64::from(RUN_HOST_PROTOCOL_VERSION)) => {}
        Some(v) if v.as_u64().is_some_and(|n| n > 0) => {
            return Err((
                true,
                format!(
                    "Unsupported run-host protocol version {v}; runtime speaks v{RUN_HOST_PROTOCOL_VERSION}."
                ),
            ));
        }
        _ => {
            return Err((
                false,
                "spec.json is missing or has invalid protocol version".to_string(),
            ));
        }
    }
    let spec: RunHostSpec = serde_json::from_value(raw)
        .map_err(|e| (false, format!("spec.json schema invalid: {e}")))?;
    if spec.run_id != record.run_id
        || spec.host_dir != record.host_dir
        || !VALID_TRANSPORTS.contains(&spec.transport.as_str())
        || spec.file.is_empty()
        || spec.owner.is_empty()
    {
        return Err((
            false,
            "spec.json failed run/hostDir/field checks".to_string(),
        ));
    }
    Ok(())
}

fn read_bound_exit(
    host_dir: &PrivateDir,
    record: &RunHostRecord,
) -> Result<Option<RunHostExitRecord>, StorageError> {
    let bytes = match host_dir.read_file("exit.json", MAX_EXIT_BYTES) {
        Ok(b) => b,
        Err(StorageError::NotFound) => return Ok(None),
        Err(err) => return Err(err),
    };
    let exit: RunHostExitRecord = serde_json::from_slice(&bytes)
        .map_err(|e| StorageError::Invalid(format!("exit.json invalid: {e}")))?;
    if exit.v != RUN_HOST_PROTOCOL_VERSION
        || exit.run_id != record.run_id
        || exit.spec_digest != record.spec_digest
        || exit.host_pid != record.pid
        || exit.host_started.as_deref() != Some(record.started.as_str())
    {
        return Err(StorageError::Untrusted(
            "exit.json version/runId/specDigest/host mismatch".to_string(),
        ));
    }
    Ok(Some(exit))
}

fn host_cmd_expectation(record: &RunHostRecord) -> RunHostCommandExpectation<'_> {
    RunHostCommandExpectation {
        host_dir: &record.host_dir,
        spec_path: &record.spec_path,
        runtime_dist: &record.runtime_dist,
    }
}

fn inspect_run_host_with_dir(
    root_dir: &PrivateDir,
    run_id: i64,
    binding: &LaunchBinding,
    probe: &dyn ProcessProbe,
) -> (InspectedRunHost, Option<PrivateDir>) {
    let storage_err = |reason: String, dir| (InspectedRunHost::StorageError { reason }, dir);
    let (record, host_dir_name) = match read_bound_pointer(root_dir, run_id, binding) {
        Ok(p) => p,
        Err(StorageError::NotFound) => return (InspectedRunHost::NoPointer, None),
        Err(e) => return storage_err(e.to_string(), None),
    };
    // Probe PID liveness BEFORE inspecting spec.json so an unsupported protocol version or
    // damaged spec never reports without probing the host process first.
    let expected_cmd = host_cmd_expectation(&record);
    let liveness = verify_run_host_liveness(record.pid, &record.started, &expected_cmd, probe);
    let host_dir = match root_dir.open_subdir(&host_dir_name) {
        Ok(d) => d,
        Err(e) => return storage_err(format!("host dir: {e}"), None),
    };
    if let Err((unsupported, msg)) = verify_bound_spec(&host_dir, &record, binding) {
        return if unsupported {
            (
                InspectedRunHost::UnsupportedVersion {
                    record: Box::new(record),
                    host_dir_name,
                    message: msg,
                    host_gone: matches!(liveness, ProcessLiveness::ProvenGone { .. }),
                },
                None,
            )
        } else {
            storage_err(msg, None)
        };
    }
    let check_exit = |label: &str| match read_bound_exit(&host_dir, &record) {
        Ok(Some(exit)) => Some(InspectedRunHost::Exited {
            record: Box::new(record.clone()),
            exit: Box::new(exit),
            host_dir_name: host_dir_name.clone(),
        }),
        Err(e) => Some(InspectedRunHost::StorageError {
            reason: format!("{label}: {e}"),
        }),
        Ok(None) => None,
    };
    if let Some(res) = check_exit("exit.json") {
        return (res, Some(host_dir));
    }
    let state = match liveness {
        ProcessLiveness::Unknown { reason } => InspectedRunHost::StorageError { reason },
        ProcessLiveness::Alive => InspectedRunHost::Alive {
            record: Box::new(record),
            host_dir_name,
        },
        ProcessLiveness::ProvenGone { reason } => check_exit("exit.json after exit").unwrap_or_else(
            || {
                let detail = match reason {
                    GoneReason::NoSuchProcess => {
                        format!("Run host {} exited without exit.json.", record.pid)
                    }
                    GoneReason::IdentityMismatch { recorded, observed } => format!(
                        "Run host {} replaced by reused PID (recorded {recorded}, observed {observed}).",
                        record.pid
                    ),
                };
                InspectedRunHost::Crashed {
                    record: Box::new(record),
                    host_dir_name,
                    reason: detail,
                }
            },
        ),
    };
    (state, Some(host_dir))
}

/// Single host classification path operating strictly relative to a pinned `run-hosts/` fd.
pub fn inspect_run_host_in(
    root_dir: &PrivateDir,
    run_id: i64,
    binding: &LaunchBinding,
    probe: &dyn ProcessProbe,
) -> InspectedRunHost {
    inspect_run_host_with_dir(root_dir, run_id, binding, probe).0
}

pub fn inspect_run_host(
    state_dir: &Path,
    run_id: i64,
    binding: &LaunchBinding,
    probe: &dyn ProcessProbe,
) -> InspectedRunHost {
    match PrivateDir::open_root(state_dir, RUN_HOSTS_DIR) {
        Ok(root) => inspect_run_host_in(&root, run_id, binding, probe),
        Err(StorageError::NotFound) => InspectedRunHost::StorageError {
            reason: "run-hosts root is missing".to_string(),
        },
        Err(e) => InspectedRunHost::StorageError {
            reason: e.to_string(),
        },
    }
}

pub fn read_bound_exit_for_run(
    state_dir: &Path,
    run_id: i64,
    binding: &LaunchBinding,
) -> Result<Option<RunHostExitRecord>, StorageError> {
    let root_dir = PrivateDir::open_root(state_dir, RUN_HOSTS_DIR)?;
    let (record, host_dir_name) = read_bound_pointer(&root_dir, run_id, binding)?;
    let host_dir = root_dir.open_subdir(&host_dir_name)?;
    if let Err((_, msg)) = verify_bound_spec(&host_dir, &record, binding) {
        return Err(StorageError::Untrusted(msg));
    }
    read_bound_exit(&host_dir, &record)
}

/// Read-only private inspection for offline/CLI/adoption callers (never writes `stop.json` and
/// never supplies proof-of-absence; when a durable `binding` is present it is enforced strictly).
/// Returns full verified JSON objects for `record`, `spec`, and `exit` so TS callers keep all fields.
pub fn inspect_private_run_host_json(
    state_dir: &Path,
    run_id: i64,
    binding: Option<&LaunchBinding>,
    probe: &dyn ProcessProbe,
) -> Value {
    let root_dir = match PrivateDir::open_root(state_dir, RUN_HOSTS_DIR) {
        Ok(d) => d,
        Err(StorageError::NotFound) => return serde_json::json!({ "status": "no-host" }),
        Err(err) => {
            return serde_json::json!({ "status": "storage-error", "reason": err.to_string() })
        }
    };
    inspect_private_run_host_in_json(&root_dir, run_id, binding, probe)
}

fn inspect_private_run_host_in_json(
    root_dir: &PrivateDir,
    run_id: i64,
    binding: Option<&LaunchBinding>,
    probe: &dyn ProcessProbe,
) -> Value {
    let ptr_bytes = match root_dir.read_file(&format!("run-{run_id}.json"), MAX_RECORD_BYTES) {
        Ok(b) => b,
        Err(StorageError::NotFound) => return serde_json::json!({ "status": "no-host" }),
        Err(err) => {
            return serde_json::json!({ "status": "storage-error", "reason": err.to_string() })
        }
    };
    let Ok(raw_record) = serde_json::from_slice::<Value>(&ptr_bytes) else {
        return serde_json::json!({ "status": "storage-error", "reason": "pointer is not valid JSON" });
    };
    let Ok(record) = serde_json::from_value::<RunHostRecord>(raw_record.clone()) else {
        return serde_json::json!({ "status": "storage-error", "reason": "pointer failed schema validation" });
    };
    if record.v != RUN_HOST_PROTOCOL_VERSION || record.run_id != run_id || record.pid <= 1 {
        return serde_json::json!({ "status": "storage-error", "reason": "pointer failed binding checks" });
    }
    let dir_name = match bound_host_dir_name(root_dir.path(), run_id, &record.host_dir) {
        Ok(n) => n,
        Err(err) => {
            return serde_json::json!({ "status": "storage-error", "reason": err.to_string() })
        }
    };
    if Path::new(&record.spec_path) != root_dir.path().join(&dir_name).join("spec.json") {
        return serde_json::json!({ "status": "storage-error", "reason": "specPath not bound to hostDir/spec.json" });
    }
    if let Some(b) = binding {
        if !b.is_valid()
            || dir_name != b.host_dir_name
            || record.spec_digest != b.spec_digest
            || record.pid != b.pid
            || record.started != b.started
        {
            return serde_json::json!({ "status": "storage-error", "reason": "pointer disagrees with durable launch" });
        }
    }
    let effective_binding = binding.cloned().unwrap_or_else(|| LaunchBinding {
        host_dir_name: dir_name.clone(),
        spec_digest: record.spec_digest.clone(),
        pid: record.pid,
        started: record.started.clone(),
    });
    // Check PID identity FIRST before reading spec.json so missing/unreadable/malformed
    // spec.json can never retire a live run (always fails closed as storage-error).
    let expected_cmd = host_cmd_expectation(&record);
    let liveness = verify_run_host_liveness(record.pid, &record.started, &expected_cmd, probe);
    let pid_note = match &liveness {
        ProcessLiveness::Alive => format!(" (host pid {} is still alive)", record.pid),
        ProcessLiveness::Unknown { reason } => {
            format!(" (host pid {} liveness unknown: {reason})", record.pid)
        }
        ProcessLiveness::ProvenGone { .. } => String::new(),
    };
    let host_dir = match root_dir.open_subdir(&dir_name) {
        Ok(d) => d,
        Err(err) => {
            return serde_json::json!({ "status": "storage-error", "reason": format!("host dir: {err}{pid_note}") })
        }
    };
    let spec_bytes = match host_dir.read_file("spec.json", MAX_SPEC_BYTES) {
        Ok(b) => b,
        Err(err) => {
            return serde_json::json!({ "status": "storage-error", "reason": format!("unreadable spec.json: {err}{pid_note}") })
        }
    };
    let spec_digest = sha256_hex(&spec_bytes);
    // Always verify spec digest BEFORE parsing/checking protocol version (for both durable
    // bindings and legacy pointers) so a damaged/modified spec.json never becomes unsupported-version.
    if spec_digest != effective_binding.spec_digest || spec_digest != record.spec_digest {
        let label = if binding.is_some() {
            "spec.json digest does not match durable launch"
        } else {
            "Run-host spec digest does not match the recorded launch"
        };
        return serde_json::json!({ "status": "storage-error", "reason": format!("{label}{pid_note}") });
    }
    let raw_spec: Value = match serde_json::from_slice(&spec_bytes) {
        Ok(v) => v,
        Err(_) => {
            return serde_json::json!({ "status": "storage-error", "reason": format!("spec.json is not valid JSON{pid_note}") })
        }
    };
    let Some(spec_obj) = raw_spec.as_object() else {
        return serde_json::json!({ "status": "storage-error", "reason": format!("spec.json is not a JSON object{pid_note}") });
    };
    match spec_obj.get("v") {
        Some(v) if v.as_u64() == Some(u64::from(RUN_HOST_PROTOCOL_VERSION)) => {}
        Some(v) if v.as_u64().is_some_and(|n| n > 0) => {
            return serde_json::json!({
                "status": "unsupported-version",
                "record": raw_record,
                "hostGone": matches!(liveness, ProcessLiveness::ProvenGone { .. }),
                "message": format!("Unsupported run-host protocol version {v}; this runtime speaks v{RUN_HOST_PROTOCOL_VERSION}."),
            });
        }
        _ => {
            return serde_json::json!({ "status": "storage-error", "reason": format!("spec.json is missing or has invalid protocol version{pid_note}") });
        }
    }
    if let Err((_, msg)) = verify_bound_spec(&host_dir, &record, &effective_binding) {
        return serde_json::json!({ "status": "storage-error", "reason": format!("{msg}{pid_note}") });
    }
    match read_bound_exit(&host_dir, &record) {
        Ok(Some(exit)) => {
            let post_liveness = if matches!(liveness, ProcessLiveness::ProvenGone { .. }) {
                liveness
            } else {
                verify_run_host_liveness(record.pid, &record.started, &expected_cmd, probe)
            };
            return serde_json::json!({
                "status": "exited",
                "record": raw_record,
                "spec": raw_spec,
                "exit": exit,
                "hostGone": matches!(post_liveness, ProcessLiveness::ProvenGone { .. }),
                "hostAlive": matches!(post_liveness, ProcessLiveness::Alive),
                "livenessUnknown": matches!(post_liveness, ProcessLiveness::Unknown { .. }),
            });
        }
        Err(err) => {
            return serde_json::json!({
                "status": "storage-error",
                "reason": err.to_string(),
            });
        }
        Ok(None) => {}
    }
    match liveness {
        ProcessLiveness::Unknown { reason } => {
            serde_json::json!({"status":"storage-error", "reason":reason})
        }
        ProcessLiveness::Alive => serde_json::json!({
            "status": "alive",
            "record": raw_record,
            "spec": raw_spec,
        }),
        ProcessLiveness::ProvenGone { reason } => {
            let detail = match reason {
                GoneReason::NoSuchProcess => format!(
                    "Run host process {} exited without writing an exit record.",
                    record.pid
                ),
                GoneReason::IdentityMismatch { recorded, observed } => format!(
                    "Run host process {} replaced by reused PID (recorded {recorded}, observed {observed}).",
                    record.pid
                ),
            };
            serde_json::json!({
                "status": "crashed",
                "record": raw_record,
                "reason": detail,
            })
        }
    }
}

/// One native scan of `<stateDir>/run-hosts/` returning all valid records + live runtimes/pids/count.
/// Any unreadable/untrusted root, scan failure, binding error, or host `storage-error` returns
/// `status: "unknown"` (fail-closed: never mistaken for zero live hosts).
pub fn list_private_run_hosts_json(
    state_dir: &Path,
    bindings: &HashMap<i64, Result<LaunchBinding, String>>,
    probe: &dyn ProcessProbe,
) -> Value {
    list_private_run_hosts_json_lazy(state_dir, || Ok(bindings.clone()), probe)
}

/// One native scan of `<stateDir>/run-hosts/` returning all valid records + live runtimes/pids/count.
/// Census both the durable bindings and the private pointer directory, including when either is empty.
/// When at least one host pointer exists, any DB load failure, binding error, unreadable/untrusted
/// storage, or live unsupported-version host returns `status: "unknown"` (fail-closed: never zero).
pub fn list_private_run_hosts_json_lazy<F>(
    state_dir: &Path,
    load_bindings: F,
    probe: &dyn ProcessProbe,
) -> Value
where
    F: FnOnce() -> Result<HashMap<i64, Result<LaunchBinding, String>>, String>,
{
    let bindings = match load_bindings() {
        Ok(b) => b,
        Err(reason) => {
            return serde_json::json!({
                "status": "unknown",
                "reason": reason,
            })
        }
    };
    let root_dir = match PrivateDir::open_root(state_dir, RUN_HOSTS_DIR) {
        Ok(d) => d,
        Err(StorageError::NotFound) if bindings.is_empty() => {
            return serde_json::json!({
                "status": "ok",
                "records": [],
                "liveRuntimes": [],
                "livePids": [],
                "liveCount": 0,
            })
        }
        Err(err) => {
            return serde_json::json!({
                "status": "unknown",
                "reason": format!("run-hosts root: {err}"),
            })
        }
    };
    let ids = match scan_run_host_ids(&root_dir) {
        Ok(ids) => ids,
        Err(err) => {
            return serde_json::json!({
                "status": "unknown",
                "reason": format!("scan run-hosts: {err}"),
            })
        }
    };
    if let Some(missing) = bindings.keys().find(|id| !ids.contains(id)) {
        return serde_json::json!({"status":"unknown","reason":format!("run #{missing} is missing its host pointer")});
    }
    let mut records = Vec::new();
    let mut live_runtimes: Vec<String> = Vec::new();
    let mut live_pids: Vec<u32> = Vec::new();
    for id in ids {
        if let Some(Err(reason)) = bindings.get(&id) {
            return serde_json::json!({
                "status": "unknown",
                "reason": format!("run #{id} durable launch binding error: {reason}"),
            });
        }
        let bytes = match root_dir.read_file(&format!("run-{id}.json"), MAX_RECORD_BYTES) {
            Ok(b) => b,
            Err(err) => {
                return serde_json::json!({
                    "status": "unknown",
                    "reason": format!("run-{id}.json unreadable: {err}"),
                })
            }
        };
        let Ok(raw_rec) = serde_json::from_slice::<Value>(&bytes) else {
            return serde_json::json!({
                "status": "unknown",
                "reason": format!("run-{id}.json is not valid JSON"),
            });
        };
        let Ok(parsed) = serde_json::from_value::<RunHostRecord>(raw_rec.clone()) else {
            return serde_json::json!({
                "status": "unknown",
                "reason": format!("run-{id}.json failed schema validation"),
            });
        };
        if parsed.v != RUN_HOST_PROTOCOL_VERSION || parsed.run_id != id || parsed.pid <= 1 {
            return serde_json::json!({
                "status": "unknown",
                "reason": format!("run-{id}.json failed binding checks"),
            });
        }
        let binding = bindings.get(&id).and_then(|r| r.as_ref().ok());
        let inspected = inspect_private_run_host_in_json(&root_dir, id, binding, probe);
        if inspected
            .get("record")
            .is_some_and(|record| record != &raw_rec)
        {
            return serde_json::json!({"status":"unknown","reason":"Pointer changed during census"});
        }
        match inspected.get("status").and_then(Value::as_str) {
            Some("no-host") => {
                return serde_json::json!({"status":"unknown","reason":"Pointer disappeared during census"})
            }
            Some("storage-error") => {
                let reason = inspected
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("untrusted host storage");
                return serde_json::json!({
                    "status": "unknown",
                    "reason": format!("run #{id}: {reason}"),
                });
            }
            Some("unsupported-version") => {
                if !matches!(
                    verify_run_host_liveness(
                        parsed.pid,
                        &parsed.started,
                        &host_cmd_expectation(&parsed),
                        probe,
                    ),
                    ProcessLiveness::ProvenGone { .. }
                ) {
                    let msg = inspected
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("unsupported run-host protocol version");
                    return serde_json::json!({
                        "status": "unknown",
                        "reason": format!("run #{id}: {msg}"),
                    });
                }
                records.push(raw_rec);
            }
            Some("exited") => {
                if inspected.get("livenessUnknown").and_then(Value::as_bool) == Some(true) {
                    return serde_json::json!({
                        "status": "unknown",
                        "reason": format!("run #{id}: host process liveness could not be verified after exit.json"),
                    });
                }
                records.push(raw_rec);
                if inspected.get("hostAlive").and_then(Value::as_bool) == Some(true) {
                    live_pids.push(parsed.pid);
                    if let Some(dist) = inspected
                        .pointer("/spec/runtimeDist")
                        .and_then(Value::as_str)
                    {
                        if !dist.is_empty() && !live_runtimes.iter().any(|d| d == dist) {
                            live_runtimes.push(dist.to_string());
                        }
                    }
                }
            }
            Some("alive") => {
                records.push(raw_rec);
                live_pids.push(parsed.pid);
                if let Some(dist) = inspected
                    .pointer("/spec/runtimeDist")
                    .and_then(Value::as_str)
                {
                    if !dist.is_empty() && !live_runtimes.iter().any(|d| d == dist) {
                        live_runtimes.push(dist.to_string());
                    }
                }
            }
            _ => {
                records.push(raw_rec);
            }
        }
    }
    let live_count = live_pids.len();
    serde_json::json!({
        "status": "ok",
        "records": records,
        "liveRuntimes": live_runtimes,
        "livePids": live_pids,
        "liveCount": live_count,
    })
}

pub fn write_run_host_stop_verified(
    state_dir: &Path,
    run_id: i64,
    binding: &LaunchBinding,
    reason: &str,
    mode: StopMode,
    probe: &dyn ProcessProbe,
) -> Result<RunHostRecord, StorageError> {
    let root_dir = PrivateDir::open_root(state_dir, RUN_HOSTS_DIR)?;
    let (inspected, host_dir) = inspect_run_host_with_dir(&root_dir, run_id, binding, probe);
    let record = match inspected {
        InspectedRunHost::Alive { record, .. } => *record,
        InspectedRunHost::UnsupportedVersion { message, .. } => {
            return Err(StorageError::Invalid(format!(
                "refusing stop.json for unsupported host #{run_id}: {message}"
            )));
        }
        InspectedRunHost::StorageError { reason } => return Err(StorageError::Untrusted(reason)),
        other => {
            return Err(StorageError::Invalid(format!(
                "host #{run_id} not active: {other:?}"
            )))
        }
    };
    let host_dir =
        host_dir.ok_or_else(|| StorageError::Untrusted("missing verified host dir".to_string()))?;
    let bytes = serde_json::to_vec_pretty(&serde_json::json!({
        "v": RUN_HOST_PROTOCOL_VERSION,
        "mode": match mode { StopMode::SafePoint => "safe-point", StopMode::Hard => "hard" },
        "reason": reason,
        "at": now_iso_utc(),
    }))
    .map_err(|e| StorageError::Invalid(format!("serialize stop.json: {e}")))?;
    host_dir.write_atomic("stop.json", &bytes)?;
    Ok(record)
}

// ---- HMAC-Sealed Runner-Process Records ------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunnerProcessRole {
    Up,
    Console,
    Worker,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerProcessEntry {
    pub pid: u32,
    pub role: RunnerProcessRole,
    pub started: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerProcessRecord {
    pub v: u32,
    pub runner: String,
    pub host: String,
    pub registered_at: String,
    pub credential: String,
    pub processes: Vec<RunnerProcessEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerHolder {
    pub name: String,
    pub host: String,
    pub registered_at: String,
    pub credential_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "gone", rename_all = "camelCase")]
pub enum HolderGoneProof {
    Gone { detail: String },
    NotGone { why: String },
}

impl HolderGoneProof {
    pub fn is_gone(&self) -> bool {
        matches!(self, HolderGoneProof::Gone { .. })
    }
}

fn canonical_runner_payload(r: &RunnerProcessRecord) -> Result<Vec<u8>, String> {
    serde_json::to_vec(&RunnerProcessRecord {
        signature: None,
        ..r.clone()
    })
    .map_err(|e| format!("serialize runner record: {e}"))
}

fn read_runner_process_in(
    dir: &PrivateDir,
    name: &str,
) -> Result<RunnerProcessRecord, StorageError> {
    let bytes = dir.read_file(name, MAX_RUNNER_RECORD_BYTES)?;
    let rec: RunnerProcessRecord = serde_json::from_slice(&bytes)
        .map_err(|e| StorageError::Invalid(format!("invalid runner record: {e}")))?;
    let ok_str = |s: &str, max: usize| !s.is_empty() && s.len() <= max && !s.contains('\0');
    let procs_ok = !rec.processes.is_empty()
        && rec.processes.len() <= MAX_RUNNER_PROCESSES
        && rec.processes.iter().all(|p| {
            p.pid > 1
                && p.pid <= i32::MAX as u32
                && ok_str(&p.started, 80)
                && match parse_identity_provider(&p.started) {
                    Some(IdentityProvider::Proc) => p.started.starts_with("proc:"),
                    Some(IdentityProvider::DarwinLibproc) => p.started.starts_with("darwin:"),
                    Some(IdentityProvider::PsIso) => true,
                    None => false,
                }
        });
    if rec.v != 1
        || !ok_str(&rec.runner, 512)
        || !ok_str(&rec.host, 512)
        || parse_iso_timestamp_ms(&rec.registered_at).is_none()
        || !ok_str(&rec.credential, 64)
        || !procs_ok
    {
        return Err(StorageError::Invalid(
            "runner record failed validation".to_string(),
        ));
    }
    Ok(rec)
}

pub fn read_runner_process_file_in(
    db_parent_dir: &Path,
    filename: &str,
) -> Result<RunnerProcessRecord, StorageError> {
    let dir = PrivateDir::open_root(db_parent_dir, RUNNER_PROCESS_DIR)?;
    read_runner_process_in(&dir, filename)
}

/// Shared authenticity check (HMAC + host + registration + credential) used by both
/// `record_stands_for` and `holder_proved_gone`. Returns `Ok(&RunnerProcessRecord)` when valid.
pub fn record_stands_for<'a>(
    record: Option<&'a RunnerProcessRecord>,
    holder: &RunnerHolder,
    machine: &MachineContext,
) -> Result<&'a RunnerProcessRecord, String> {
    let Some(rec) = record else {
        return Err("no readable record of its processes".to_string());
    };
    let Some(ref sig) = rec.signature else {
        return Err("its process record is not authenticated".to_string());
    };
    if holder.credential_hash.is_empty() {
        return Err("missing runner credential".to_string());
    }
    let Ok(payload) = canonical_runner_payload(rec) else {
        return Err("failed to canonicalize record".to_string());
    };
    if !verify_hmac_sha256_hex(holder.credential_hash.as_bytes(), &payload, sig) {
        return Err("its process record is not authenticated".to_string());
    }
    if rec.runner != holder.name
        || rec.host != holder.host
        || !machine.is_this_machine(&rec.host, None)
    {
        return Err("its record is for another worker or machine".to_string());
    }
    if rec.registered_at != holder.registered_at
        || rec.credential != credential_digest(&holder.credential_hash)
    {
        return Err("its record is from an earlier start".to_string());
    }
    Ok(rec)
}

pub fn holder_proved_gone(
    record: Option<&RunnerProcessRecord>,
    holder: &RunnerHolder,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
) -> HolderGoneProof {
    let rec = match record_stands_for(record, holder, machine) {
        Ok(r) => r,
        Err(why) => return HolderGoneProof::NotGone { why },
    };
    if !rec
        .processes
        .iter()
        .any(|p| p.role == RunnerProcessRole::Up)
    {
        return HolderGoneProof::NotGone {
            why: "its record names no `up` process".to_string(),
        };
    }
    let left: Vec<String> = rec
        .processes
        .iter()
        .filter(|p| !verify_process_liveness(p.pid, &p.started, probe).is_proven_gone())
        .map(|p| p.pid.to_string())
        .collect();
    if !left.is_empty() {
        return HolderGoneProof::NotGone {
            why: format!("process {} is still running", left.join(", ")),
        };
    }
    let procs: Vec<String> = rec
        .processes
        .iter()
        .map(|p| {
            let role = match p.role {
                RunnerProcessRole::Up => "up",
                RunnerProcessRole::Console => "console",
                RunnerProcessRole::Worker => "worker",
            };
            format!("{} ({role})", p.pid)
        })
        .collect();
    HolderGoneProof::Gone {
        detail: format!("{}: process {} proved gone", rec.runner, procs.join(", ")),
    }
}

pub fn recorded_holder_proved_gone(
    db_parent_dir: &Path,
    holder: &RunnerHolder,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
) -> HolderGoneProof {
    let dir = match PrivateDir::open_root(db_parent_dir, RUNNER_PROCESS_DIR) {
        Ok(d) => d,
        Err(e) => {
            return HolderGoneProof::NotGone {
                why: format!("runner-processes unavailable: {e}"),
            }
        }
    };
    let fname = runner_process_filename(&holder.name);
    let first = read_runner_process_in(&dir, &fname).ok();
    let proof = holder_proved_gone(first.as_ref(), holder, machine, probe);
    if !proof.is_gone() {
        return proof;
    }
    let after = read_runner_process_in(&dir, &fname).ok();
    if after.is_none() || after != first {
        return HolderGoneProof::NotGone {
            why: "its process record changed during the exit proof".to_string(),
        };
    }
    proof
}

// ---- Coalesced OS Watch Hints (`kqueue` on macOS, `inotify` on Linux) ------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct WatchHandle(pub u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchTarget {
    StateDir,
    RunHosts,
    RunnerProcesses,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct WatchDirty {
    pub run_hosts: bool,
    pub runner_processes: bool,
    pub rearm_watches: bool,
    pub observed_at: Option<Instant>,
}

struct WatchSignal {
    dirty: Mutex<WatchDirty>,
    closed: AtomicBool,
    notify: Notify,
}

impl WatchSignal {
    fn mark(&self, run_hosts: bool, runner_processes: bool, rearm: bool, observed_at: Instant) {
        if let Ok(mut d) = self.dirty.lock() {
            d.run_hosts |= run_hosts;
            d.runner_processes |= runner_processes;
            d.rearm_watches |= rearm;
            d.observed_at.get_or_insert(observed_at);
        }
        self.notify.notify_one();
    }
    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }
}

pub struct WatchReceiver {
    signal: Arc<WatchSignal>,
}

impl WatchReceiver {
    pub async fn recv(&mut self) -> Option<WatchDirty> {
        loop {
            let notified = self.signal.notify.notified();
            if let Ok(mut d) = self.signal.dirty.lock() {
                if d.run_hosts || d.runner_processes || d.rearm_watches {
                    return Some(std::mem::take(&mut *d));
                }
            }
            if self.signal.closed.load(Ordering::Acquire) {
                return None;
            }
            notified.await;
        }
    }
}

enum WatchCmd {
    AddPath(
        WatchHandle,
        PathBuf,
        WatchTarget,
        std::sync::mpsc::Sender<Result<(), String>>,
    ),
    RemovePath(WatchHandle),
    #[cfg(target_os = "macos")]
    WatchPid(u32, std::sync::mpsc::Sender<Result<(), String>>),
    #[cfg(target_os = "macos")]
    UnwatchPid(u32),
    Shutdown,
}

pub struct RunHostWatcher {
    next_id: AtomicU64,
    cmds: Arc<Mutex<VecDeque<WatchCmd>>>,
    wake_write_fd: RawFd,
    closed: AtomicBool,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl RunHostWatcher {
    pub fn spawn() -> Result<(Self, WatchReceiver), String> {
        let (wake_r, wake_w) = create_wake_pipe()?;
        let cmds = Arc::new(Mutex::new(VecDeque::new()));
        let signal = Arc::new(WatchSignal {
            dirty: Mutex::new(WatchDirty::default()),
            closed: AtomicBool::new(false),
            notify: Notify::new(),
        });
        let (t_cmds, t_sig) = (cmds.clone(), signal.clone());
        let (init_tx, init_rx) = std::sync::mpsc::channel();
        let handle = thread::Builder::new()
            .name("engine-runhost-watch".to_string())
            .spawn(move || {
                os_watch::run_loop(wake_r, t_cmds, t_sig.clone(), init_tx);
                t_sig.close();
            })
            .map_err(|e| {
                unsafe {
                    libc::close(wake_r);
                    libc::close(wake_w);
                }
                format!("spawn watcher: {e}")
            })?;
        match init_rx.recv() {
            Ok(Ok(())) => Ok((
                Self {
                    next_id: AtomicU64::new(1),
                    cmds,
                    wake_write_fd: wake_w,
                    closed: AtomicBool::new(false),
                    thread: Mutex::new(Some(handle)),
                },
                WatchReceiver { signal },
            )),
            other => {
                unsafe { libc::close(wake_w) };
                let _ = handle.join();
                Err(match other {
                    Ok(Err(e)) => e,
                    _ => "watcher exited before init".to_string(),
                })
            }
        }
    }

    pub fn watch_path(&self, path: PathBuf, target: WatchTarget) -> Result<WatchHandle, String> {
        let h = WatchHandle(self.next_id.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = std::sync::mpsc::channel();
        self.push_cmd(WatchCmd::AddPath(h, path, target, tx))?;
        rx.recv().map_err(|_| "watcher dropped".to_string())??;
        Ok(h)
    }

    pub fn unwatch(&self, handle: WatchHandle) {
        if !self.closed.load(Ordering::Acquire) {
            let _ = self.push_cmd(WatchCmd::RemovePath(handle));
        }
    }

    pub fn watch_pid(&self, pid: u32) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let (tx, rx) = std::sync::mpsc::channel();
            self.push_cmd(WatchCmd::WatchPid(pid, tx))?;
            rx.recv().map_err(|_| "watcher dropped".to_string())?
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = pid;
            Ok(())
        }
    }

    pub fn unwatch_pid(&self, pid: u32) {
        #[cfg(target_os = "macos")]
        if !self.closed.load(Ordering::Acquire) {
            let _ = self.push_cmd(WatchCmd::UnwatchPid(pid));
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = pid;
        }
    }

    pub fn shutdown(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.push_cmd(WatchCmd::Shutdown);
        if let Ok(mut g) = self.thread.lock() {
            if let Some(h) = g.take() {
                let _ = h.join();
            }
        }
        unsafe { libc::close(self.wake_write_fd) };
    }

    fn push_cmd(&self, cmd: WatchCmd) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) && !matches!(cmd, WatchCmd::Shutdown) {
            return Err("watcher shut down".to_string());
        }
        self.cmds
            .lock()
            .map_err(|_| "queue poisoned".to_string())?
            .push_back(cmd);
        let b: u8 = 1;
        unsafe { libc::write(self.wake_write_fd, (&b as *const u8).cast(), 1) };
        Ok(())
    }
}

impl Drop for RunHostWatcher {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn set_fd_flags(fd: RawFd, nonblock: bool) {
    unsafe {
        let fl = libc::fcntl(fd, libc::F_GETFD);
        if fl >= 0 {
            libc::fcntl(fd, libc::F_SETFD, fl | libc::FD_CLOEXEC);
        }
        if nonblock {
            let st = libc::fcntl(fd, libc::F_GETFL);
            if st >= 0 {
                libc::fcntl(fd, libc::F_SETFL, st | libc::O_NONBLOCK);
            }
        }
    }
}

fn create_wake_pipe() -> Result<(RawFd, RawFd), String> {
    let mut fds = [0 as RawFd; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(format!("pipe failed: {}", std::io::Error::last_os_error()));
    }
    set_fd_flags(fds[0], true);
    set_fd_flags(fds[1], true);
    Ok((fds[0], fds[1]))
}

fn drain_pipe(fd: RawFd) {
    let mut buf = [0u8; 64];
    while unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) } > 0 {}
}

#[cfg(any(target_os = "linux", test))]
mod inotify_state {
    use super::*;

    pub const INO_DELETE_SELF: u32 = 0x0000_0400;
    pub const INO_MOVE_SELF: u32 = 0x0000_0800;
    pub const INO_Q_OVERFLOW: u32 = 0x0000_4000;
    pub const INO_IGNORED: u32 = 0x0000_8000;

    pub fn is_sqlite_sidecar_name(name: &str) -> bool {
        name.ends_with("-wal") || name.ends_with("-shm") || name.ends_with("-journal")
    }

    pub fn parse_inotify_name(buf: &[u8], start: usize, len: usize) -> Option<&str> {
        if len == 0 {
            return None;
        }
        let end = start.checked_add(len)?.min(buf.len());
        let slice = buf.get(start..end)?;
        let nul = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
        (nul > 0)
            .then(|| std::str::from_utf8(&slice[..nul]).ok())
            .flatten()
    }

    /// Tracks Linux inotify `wd`s deliberately removed via `inotify_rm_watch` so kernel-generated
    /// `IN_IGNORED` never triggers a rearm-all/reconcile loop, and ignores SQLite WAL/SHM writes.
    #[derive(Default)]
    pub struct InotifyWatchState {
        by_handle: HashMap<WatchHandle, (i32, WatchTarget)>,
        by_wd: HashMap<i32, Vec<WatchHandle>>,
        deliberately_removed: HashMap<i32, usize>,
    }

    impl InotifyWatchState {
        pub fn add(&mut self, h: WatchHandle, wd: i32, target: WatchTarget) {
            self.by_wd.entry(wd).or_default().push(h);
            self.by_handle.insert(h, (wd, target));
        }

        pub fn remove(&mut self, h: WatchHandle) -> Option<i32> {
            let (wd, _) = self.by_handle.remove(&h)?;
            let list = self.by_wd.get_mut(&wd)?;
            list.retain(|&x| x != h);
            list.is_empty().then(|| {
                self.by_wd.remove(&wd);
                wd
            })
        }

        pub fn note_rm_watch_succeeded(&mut self, wd: i32) {
            *self.deliberately_removed.entry(wd).or_insert(0) += 1;
        }

        pub fn classify_event(
            &mut self,
            wd: i32,
            mask: u32,
            name: Option<&str>,
        ) -> (bool, bool, bool) {
            if (mask & INO_Q_OVERFLOW) != 0 {
                self.deliberately_removed.clear();
                return (true, true, true);
            }
            let ignored = (mask & INO_IGNORED) != 0;
            if ignored {
                if let Some(n) = self.deliberately_removed.get_mut(&wd) {
                    *n -= 1;
                    if *n == 0 {
                        self.deliberately_removed.remove(&wd);
                    }
                    return (false, false, false);
                }
            }
            let handles = if ignored {
                self.by_wd.remove(&wd)
            } else {
                self.by_wd.get(&wd).cloned()
            };
            let Some(handles) = handles else {
                return (false, false, false);
            };
            let self_gone = ignored || (mask & (INO_DELETE_SELF | INO_MOVE_SELF)) != 0;
            let (mut rh, mut rp, mut rearm) = (false, false, false);
            for h in handles {
                let entry = if ignored {
                    self.by_handle.remove(&h)
                } else {
                    self.by_handle.get(&h).copied()
                };
                let Some((_, target)) = entry else {
                    continue;
                };
                match target {
                    WatchTarget::StateDir => {
                        if self_gone {
                            rh = true;
                            rp = true;
                            rearm = true;
                        } else if name == Some(RUN_HOSTS_DIR) {
                            rh = true;
                            rearm = true;
                        } else if name == Some(RUNNER_PROCESS_DIR) {
                            rp = true;
                            rearm = true;
                        }
                    }
                    WatchTarget::RunHosts => {
                        if self_gone {
                            rh = true;
                            rearm = true;
                        } else if !name.is_some_and(is_sqlite_sidecar_name) {
                            rh = true;
                        }
                    }
                    WatchTarget::RunnerProcesses => {
                        if self_gone {
                            rp = true;
                            rearm = true;
                        } else if !name.is_some_and(is_sqlite_sidecar_name) {
                            rp = true;
                        }
                    }
                }
            }
            (rh, rp, rearm)
        }
    }
}
#[cfg(any(target_os = "linux", test))]
use inotify_state::*;

#[cfg(target_os = "macos")]
mod os_watch {
    use super::*;

    const VNODE_FLAGS: u32 = libc::NOTE_WRITE
        | libc::NOTE_EXTEND
        | libc::NOTE_ATTRIB
        | libc::NOTE_LINK
        | libc::NOTE_DELETE
        | libc::NOTE_RENAME
        | libc::NOTE_REVOKE;
    const DEL_FLAGS: u32 = libc::NOTE_DELETE | libc::NOTE_RENAME | libc::NOTE_REVOKE;

    fn kevent_ctl(
        kq: RawFd,
        ident: libc::uintptr_t,
        filter: i16,
        flags: u16,
        fflags: u32,
        udata: usize,
    ) -> std::io::Result<()> {
        let ch = libc::kevent {
            ident,
            filter,
            flags,
            fflags,
            data: 0,
            udata: udata as *mut libc::c_void,
        };
        if unsafe { libc::kevent(kq, &ch, 1, std::ptr::null_mut(), 0, std::ptr::null()) } < 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    fn open_vnode_watch(kq: RawFd, h: WatchHandle, path: &Path) -> Result<RawFd, String> {
        let c = CString::new(path.as_os_str().as_bytes()).map_err(|_| "NUL in path".to_string())?;
        let fd = unsafe {
            libc::open(
                c.as_ptr(),
                libc::O_EVTONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(format!(
                "open O_EVTONLY: {}",
                std::io::Error::last_os_error()
            ));
        }
        let fl = libc::EV_ADD | libc::EV_ENABLE | libc::EV_CLEAR;
        if let Err(e) = kevent_ctl(
            kq,
            fd as libc::uintptr_t,
            libc::EVFILT_VNODE,
            fl,
            VNODE_FLAGS,
            h.0 as usize,
        ) {
            unsafe { libc::close(fd) };
            return Err(format!("kevent vnode: {e}"));
        }
        Ok(fd)
    }

    fn watch_pid_kq(kq: RawFd, pid: u32, signal: &WatchSignal) -> Result<(), String> {
        if pid <= 1 || pid > i32::MAX as u32 {
            return Err(format!("invalid pid {pid}"));
        }
        let fl = libc::EV_ADD | libc::EV_ENABLE | libc::EV_ONESHOT;
        match kevent_ctl(
            kq,
            pid as libc::uintptr_t,
            libc::EVFILT_PROC,
            fl,
            libc::NOTE_EXIT,
            0,
        ) {
            Ok(()) => Ok(()),
            Err(e) if e.raw_os_error() == Some(libc::ESRCH) => {
                signal.mark(true, false, false, Instant::now());
                Ok(())
            }
            Err(e) => Err(format!("kevent proc {pid}: {e}")),
        }
    }

    type ChildSig = Option<(u64, u64, u32, u32)>;

    #[allow(clippy::unnecessary_cast)]
    fn child_sig(path: &Path) -> ChildSig {
        let c = CString::new(path.as_os_str().as_bytes()).ok()?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::lstat(c.as_ptr(), &mut st) } != 0 {
            return None;
        }
        Some((
            st.st_dev as u64,
            st.st_ino as u64,
            st.st_mode as u32,
            st.st_uid as u32,
        ))
    }

    struct KqWatch {
        fd: RawFd,
        target: WatchTarget,
        state_dir_snap: Option<(PathBuf, ChildSig, ChildSig)>,
    }

    pub fn run_loop(
        wake_r: RawFd,
        cmds: Arc<Mutex<VecDeque<WatchCmd>>>,
        signal: Arc<WatchSignal>,
        init_tx: std::sync::mpsc::Sender<Result<(), String>>,
    ) {
        let kq = unsafe { libc::kqueue() };
        if kq < 0 {
            unsafe { libc::close(wake_r) };
            let _ = init_tx.send(Err(format!("kqueue: {}", std::io::Error::last_os_error())));
            return;
        }
        set_fd_flags(kq, false);
        let wake_fl = libc::EV_ADD | libc::EV_ENABLE | libc::EV_CLEAR;
        if let Err(e) = kevent_ctl(
            kq,
            wake_r as libc::uintptr_t,
            libc::EVFILT_READ,
            wake_fl,
            0,
            0,
        ) {
            unsafe {
                libc::close(kq);
                libc::close(wake_r);
            }
            let _ = init_tx.send(Err(format!("kqueue wake: {e}")));
            return;
        }
        let _ = init_tx.send(Ok(()));

        let mut by_handle: HashMap<WatchHandle, KqWatch> = HashMap::new();
        let mut events: [libc::kevent; 64] = unsafe { std::mem::zeroed() };
        let mut running = true;

        while running {
            let n = unsafe {
                libc::kevent(
                    kq,
                    std::ptr::null(),
                    0,
                    events.as_mut_ptr(),
                    64,
                    std::ptr::null(),
                )
            };
            if n < 0 {
                if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            let now = Instant::now();
            let (mut wake, mut rh, mut rp, mut rearm) = (false, false, false, false);
            for ev in &events[..(n as usize)] {
                if ev.filter == libc::EVFILT_READ && ev.ident == wake_r as libc::uintptr_t {
                    wake = true;
                } else if ev.filter == libc::EVFILT_PROC {
                    rh = true;
                } else if ev.filter == libc::EVFILT_VNODE {
                    let h = WatchHandle(ev.udata as u64);
                    let del = (ev.fflags & DEL_FLAGS) != 0;
                    if let Some(w) = by_handle.get_mut(&h) {
                        match w.target {
                            WatchTarget::StateDir => {
                                if del {
                                    rh = true;
                                    rp = true;
                                    rearm = true;
                                } else if let Some((ref dir, ref mut rh_sig, ref mut rp_sig)) =
                                    w.state_dir_snap
                                {
                                    let next_rh = child_sig(&dir.join(RUN_HOSTS_DIR));
                                    let next_rp = child_sig(&dir.join(RUNNER_PROCESS_DIR));
                                    if next_rh != *rh_sig {
                                        *rh_sig = next_rh;
                                        rh = true;
                                        rearm = true;
                                    }
                                    if next_rp != *rp_sig {
                                        *rp_sig = next_rp;
                                        rp = true;
                                        rearm = true;
                                    }
                                }
                            }
                            WatchTarget::RunHosts => {
                                rh = true;
                                rearm |= del;
                            }
                            WatchTarget::RunnerProcesses => {
                                rp = true;
                                rearm |= del;
                            }
                        }
                    }
                    if del {
                        if let Some(w) = by_handle.remove(&h) {
                            unsafe { libc::close(w.fd) };
                        }
                    }
                }
            }
            if rh || rp || rearm {
                signal.mark(rh, rp, rearm, now);
            }
            if !wake {
                continue;
            }
            drain_pipe(wake_r);
            while let Some(cmd) = cmds.lock().ok().and_then(|mut g| g.pop_front()) {
                match cmd {
                    WatchCmd::Shutdown => {
                        running = false;
                        break;
                    }
                    WatchCmd::AddPath(h, path, target, reply) => {
                        let res = open_vnode_watch(kq, h, &path).map(|fd| {
                            let state_dir_snap = (target == WatchTarget::StateDir).then(|| {
                                let rh_sig = child_sig(&path.join(RUN_HOSTS_DIR));
                                let rp_sig = child_sig(&path.join(RUNNER_PROCESS_DIR));
                                (path, rh_sig, rp_sig)
                            });
                            by_handle.insert(
                                h,
                                KqWatch {
                                    fd,
                                    target,
                                    state_dir_snap,
                                },
                            );
                        });
                        let _ = reply.send(res);
                    }
                    WatchCmd::RemovePath(h) => {
                        if let Some(w) = by_handle.remove(&h) {
                            unsafe { libc::close(w.fd) };
                        }
                    }
                    WatchCmd::WatchPid(pid, reply) => {
                        let _ = reply.send(watch_pid_kq(kq, pid, &signal));
                    }
                    WatchCmd::UnwatchPid(pid) => {
                        let _ = kevent_ctl(
                            kq,
                            pid as libc::uintptr_t,
                            libc::EVFILT_PROC,
                            libc::EV_DELETE,
                            0,
                            0,
                        );
                    }
                }
            }
        }
        for (_, w) in by_handle.drain() {
            unsafe { libc::close(w.fd) };
        }
        unsafe {
            libc::close(kq);
            libc::close(wake_r);
        }
    }
}

#[cfg(target_os = "linux")]
mod os_watch {
    use super::*;

    const _: () = {
        assert!(INO_DELETE_SELF == libc::IN_DELETE_SELF);
        assert!(INO_MOVE_SELF == libc::IN_MOVE_SELF);
        assert!(INO_Q_OVERFLOW == libc::IN_Q_OVERFLOW);
        assert!(INO_IGNORED == libc::IN_IGNORED);
    };

    const INO_MASK: u32 = libc::IN_CREATE
        | libc::IN_MODIFY
        | libc::IN_MOVED_TO
        | libc::IN_MOVED_FROM
        | libc::IN_DELETE
        | libc::IN_CLOSE_WRITE
        | libc::IN_ATTRIB
        | libc::IN_DELETE_SELF
        | libc::IN_MOVE_SELF
        | libc::IN_DONT_FOLLOW;

    /// State-dir watch omits `IN_MODIFY | IN_CLOSE_WRITE` so SQLite WAL/SHM writes in the DB's
    /// parent directory do not wake inotify; entry events are filtered to `run-hosts` / `runner-processes`.
    const INO_STATE_DIR_MASK: u32 = libc::IN_CREATE
        | libc::IN_MOVED_TO
        | libc::IN_MOVED_FROM
        | libc::IN_DELETE
        | libc::IN_ATTRIB
        | libc::IN_DELETE_SELF
        | libc::IN_MOVE_SELF
        | libc::IN_DONT_FOLLOW;

    fn add_inotify_watch(
        ino_fd: RawFd,
        path: &Path,
        target: WatchTarget,
    ) -> Result<libc::c_int, String> {
        let c = CString::new(path.as_os_str().as_bytes()).map_err(|_| "NUL in path".to_string())?;
        let mask = if target == WatchTarget::StateDir {
            INO_STATE_DIR_MASK
        } else {
            INO_MASK
        };
        let wd = unsafe { libc::inotify_add_watch(ino_fd, c.as_ptr(), mask) };
        if wd < 0 {
            Err(format!(
                "inotify_add_watch: {}",
                std::io::Error::last_os_error()
            ))
        } else {
            Ok(wd)
        }
    }

    fn drain_inotify(
        ino_fd: RawFd,
        buf: &mut [u8; 8192],
        state: &mut InotifyWatchState,
        signal: &WatchSignal,
        now: Instant,
    ) {
        let (mut rh, mut rp, mut rearm) = (false, false, false);
        let hdr = std::mem::size_of::<libc::inotify_event>();
        loop {
            let n = unsafe { libc::read(ino_fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                break;
            }
            let (total, mut off) = (n as usize, 0usize);
            while off + hdr <= total {
                let ev = unsafe {
                    std::ptr::read_unaligned(buf.as_ptr().add(off).cast::<libc::inotify_event>())
                };
                let name = parse_inotify_name(&buf[..total], off + hdr, ev.len as usize);
                off = off.saturating_add(hdr).saturating_add(ev.len as usize);
                let (e_rh, e_rp, e_rearm) = state.classify_event(ev.wd, ev.mask, name);
                rh |= e_rh;
                rp |= e_rp;
                rearm |= e_rearm;
            }
        }
        if rh || rp || rearm {
            signal.mark(rh, rp, rearm, now);
        }
    }

    pub fn run_loop(
        wake_r: RawFd,
        cmds: Arc<Mutex<VecDeque<WatchCmd>>>,
        signal: Arc<WatchSignal>,
        init_tx: std::sync::mpsc::Sender<Result<(), String>>,
    ) {
        let ino_fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        if ino_fd < 0 {
            unsafe { libc::close(wake_r) };
            let _ = init_tx.send(Err(format!(
                "inotify_init1: {}",
                std::io::Error::last_os_error()
            )));
            return;
        }
        let _ = init_tx.send(Ok(()));

        let mut state = InotifyWatchState::default();
        let (mut buf, mut running) = ([0u8; 8192], true);

        while running {
            let mut pfds = [
                libc::pollfd {
                    fd: ino_fd,
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: wake_r,
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            if unsafe { libc::poll(pfds.as_mut_ptr(), 2 as libc::nfds_t, -1) } < 0 {
                if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            if (pfds[0].revents & libc::POLLIN) != 0 {
                drain_inotify(ino_fd, &mut buf, &mut state, &signal, Instant::now());
            }
            if (pfds[1].revents & libc::POLLIN) == 0 {
                continue;
            }
            drain_pipe(wake_r);
            while let Some(cmd) = cmds.lock().ok().and_then(|mut g| g.pop_front()) {
                match cmd {
                    WatchCmd::Shutdown => {
                        running = false;
                        break;
                    }
                    WatchCmd::AddPath(h, path, target, reply) => {
                        let res = add_inotify_watch(ino_fd, &path, target).map(|wd| {
                            state.add(h, wd, target);
                        });
                        let _ = reply.send(res);
                    }
                    WatchCmd::RemovePath(h) => {
                        if let Some(wd) = state.remove(h) {
                            if unsafe { libc::inotify_rm_watch(ino_fd, wd) } == 0 {
                                state.note_rm_watch_succeeded(wd);
                            }
                        }
                    }
                }
            }
        }
        unsafe {
            libc::close(ino_fd);
            libc::close(wake_r);
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod os_watch {
    use super::*;
    pub fn run_loop(
        wake_r: RawFd,
        _cmds: Arc<Mutex<VecDeque<WatchCmd>>>,
        _signal: Arc<WatchSignal>,
        init_tx: std::sync::mpsc::Sender<Result<(), String>>,
    ) {
        unsafe { libc::close(wake_r) };
        let _ = init_tx.send(Err("native watcher unsupported".to_string()));
    }
}

#[cfg(test)]
pub fn seal_runner_process_record(
    record: &RunnerProcessRecord,
    credential_hash: &str,
) -> RunnerProcessRecord {
    let payload = canonical_runner_payload(record).unwrap_or_default();
    RunnerProcessRecord {
        signature: Some(hex_encode(&crate::liveness::hmac_sha256(
            credential_hash.as_bytes(),
            &payload,
        ))),
        ..record.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::liveness::test_support::FakeProbe;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;

    const BOOT_A: &str = "0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b";

    fn scratch_private_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tr-rhw-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("chmod 700");
        std::fs::canonicalize(dir).expect("canonicalize")
    }

    fn mkdir_700(path: &Path) {
        std::fs::create_dir(path).expect("mkdir");
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).expect("chmod 700");
    }

    fn make_machine() -> MachineContext {
        MachineContext {
            machine_id: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()),
            hosts: vec!["here".to_string()],
            current_pid: std::process::id(),
        }
    }

    fn make_holder() -> RunnerHolder {
        RunnerHolder {
            name: "w-1".to_string(),
            host: "here".to_string(),
            registered_at: "2026-10-29T12:00:00.000Z".to_string(),
            credential_hash: "a".repeat(64),
        }
    }

    fn make_signed_runner_record(
        holder: &RunnerHolder,
        processes: Vec<RunnerProcessEntry>,
    ) -> RunnerProcessRecord {
        let rec = RunnerProcessRecord {
            v: 1,
            runner: holder.name.clone(),
            host: holder.host.clone(),
            registered_at: holder.registered_at.clone(),
            credential: credential_digest(&holder.credential_hash),
            processes,
            signature: None,
        };
        seal_runner_process_record(&rec, &holder.credential_hash)
    }

    fn setup_valid_host(
        state_dir: &Path,
        run_id: i64,
        pid: u32,
        started: &str,
        protocol_v: u32,
    ) -> (PrivateDir, LaunchBinding) {
        let root_path = state_dir.join(RUN_HOSTS_DIR);
        if !root_path.exists() {
            mkdir_700(&root_path);
        }
        let host_name = format!("run-{run_id}-11112222");
        let host_path = root_path.join(&host_name);
        if !host_path.exists() {
            mkdir_700(&host_path);
        }
        let root = PrivateDir::open_root(state_dir, RUN_HOSTS_DIR).expect("open root");
        let host = root.open_subdir(&host_name).expect("open host");

        let spec = serde_json::json!({
            "v": protocol_v, "runId": run_id, "runtimeDist": "/tmp/dist",
            "hostDir": host.path().display().to_string(), "transport": "plain",
            "file": "/bin/echo", "args": [], "env": {}, "secretEnv": [],
            "owner": format!("run-{run_id}"),
        });
        let spec_bytes = serde_json::to_vec(&spec).unwrap();
        let digest = sha256_hex(&spec_bytes);
        host.write_atomic("spec.json", &spec_bytes)
            .expect("write spec");

        let ptr = serde_json::json!({
            "v": 1, "runId": run_id,
            "hostDir": host.path().display().to_string(),
            "specPath": host.path().join("spec.json").display().to_string(),
            "specDigest": digest, "runtimeDist": "/tmp/dist",
            "pid": pid, "started": started,
        });
        root.write_atomic(
            &format!("run-{run_id}.json"),
            &serde_json::to_vec(&ptr).unwrap(),
        )
        .expect("write ptr");
        let binding = LaunchBinding {
            host_dir_name: host_name,
            spec_digest: digest,
            pid,
            started: started.to_string(),
        };
        (host, binding)
    }

    #[test]
    fn storage_errors_never_classify_as_crashed_or_no_pointer() {
        let state_dir = scratch_private_dir("high1-storage");
        let probe = FakeProbe::new(Some(BOOT_A));
        let started = "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796721000:42";
        let dummy = LaunchBinding {
            host_dir_name: "run-55-11112222".to_string(),
            spec_digest: "a".repeat(64),
            pid: 4500,
            started: started.to_string(),
        };

        assert!(matches!(
            inspect_run_host(&state_dir, 55, &dummy, &probe),
            InspectedRunHost::StorageError { ref reason } if reason.contains("missing")
        ));

        probe.set_alive(4500, IdentityProvider::DarwinLibproc, started);
        let (host, binding) = setup_valid_host(&state_dir, 55, 4500, started, 1);
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &binding, &probe),
            InspectedRunHost::Alive { .. }
        ));

        host.write_atomic(
            "spec.json",
            &serde_json::to_vec(&serde_json::json!({
                "v": 1, "runId": 55, "runtimeDist": "/tmp/dist-tampered",
                "hostDir": host.path().display().to_string(), "transport": "plain",
                "file": "/bin/echo", "args": [], "env": {}, "secretEnv": [], "owner": "run-55",
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &binding, &probe),
            InspectedRunHost::StorageError { ref reason } if reason.contains("digest")
        ));

        host.write_atomic("spec.json", b"{corrupt").unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &binding, &probe),
            InspectedRunHost::StorageError { .. }
        ));

        std::fs::remove_file(host.path().join("spec.json")).unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &binding, &probe),
            InspectedRunHost::StorageError { .. }
        ));

        let (_, good_binding) = setup_valid_host(&state_dir, 55, 4500, started, 1);
        assert_eq!(good_binding, binding);

        host.write_atomic("exit.json", b"{not valid json").unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &binding, &probe),
            InspectedRunHost::StorageError { ref reason } if reason.contains("exit.json")
        ));
        probe.remove(4500);
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &binding, &probe),
            InspectedRunHost::StorageError { ref reason } if reason.contains("exit.json")
        ));

        host.write_atomic(
            "exit.json",
            &serde_json::to_vec(&serde_json::json!({
                "v": 1, "runId": 55, "hostPid": 4500, "hostStarted": started,
                "specDigest": "0".repeat(64), "code": 0, "timedOut": false,
                "notFound": false, "stopped": false, "stoppedByPlane": false,
                "stdout": "", "stderr": "", "sessionId": null, "lastSeq": 0,
                "egressCounts": null, "finishedAt": started, "error": null
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &binding, &probe),
            InspectedRunHost::StorageError { ref reason } if reason.contains("exit.json")
        ));

        std::fs::remove_file(host.path().join("exit.json")).unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &binding, &probe),
            InspectedRunHost::Crashed { .. }
        ));

        let (host56, binding56) = setup_valid_host(&state_dir, 56, 4501, started, 99);
        probe.set_alive(4501, IdentityProvider::DarwinLibproc, started);
        assert!(matches!(
            inspect_run_host(&state_dir, 56, &binding56, &probe),
            InspectedRunHost::UnsupportedVersion { .. }
        ));
        assert!(matches!(
            write_run_host_stop_verified(
                &state_dir,
                56,
                &binding56,
                "stop",
                StopMode::SafePoint,
                &probe,
            ),
            Err(StorageError::Invalid(_))
        ));
        assert!(!host56.path().join("stop.json").exists());

        // Tampering spec.json to an unsupported version that disagrees with durable launch MUST
        // fail on digest BEFORE any version branch and NEVER write stop.json.
        let (host57, binding57) = setup_valid_host(&state_dir, 57, 4502, started, 1);
        probe.set_alive(4502, IdentityProvider::DarwinLibproc, started);
        host57
            .write_atomic(
                "spec.json",
                &serde_json::to_vec(&serde_json::json!({
                    "v": 99, "runId": 57, "runtimeDist": "/tmp/dist",
                    "hostDir": host57.path().display().to_string(), "transport": "plain",
                    "file": "/bin/echo", "args": [], "env": {}, "secretEnv": [], "owner": "run-57",
                }))
                .unwrap(),
            )
            .unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 57, &binding57, &probe),
            InspectedRunHost::StorageError { ref reason } if reason.contains("digest")
        ));
        assert!(matches!(
            write_run_host_stop_verified(
                &state_dir,
                57,
                &binding57,
                "stop",
                StopMode::SafePoint,
                &probe,
            ),
            Err(StorageError::Untrusted(ref reason)) if reason.contains("digest")
        ));
        assert!(!host57.path().join("stop.json").exists());

        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn private_dir_pins_descriptor_and_binds_pointer_host_dir_spec_and_stop_target() {
        let state_dir = scratch_private_dir("high3-bind");
        let probe = FakeProbe::new(Some(BOOT_A));
        let started = "darwin:0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b:1796721000:42";
        probe.set_alive(4600, IdentityProvider::DarwinLibproc, started);

        let dir_a = state_dir.join("pinned");
        mkdir_700(&dir_a);
        let decoy = scratch_private_dir("decoy");
        let pinned = PrivateDir::open_root(&state_dir, "pinned").expect("open pinned");
        pinned
            .write_atomic("hello.txt", b"real")
            .expect("write real");
        let moved = state_dir.join("pinned-moved");
        std::fs::rename(&dir_a, &moved).expect("rename dir_a");
        std::os::unix::fs::symlink(&decoy, &dir_a).expect("swap symlink");

        assert_eq!(pinned.read_file("hello.txt", 1024).unwrap(), b"real");
        pinned
            .write_atomic("stop.json", b"{\"v\":1}")
            .expect("write stop");
        assert!(moved.join("stop.json").exists());
        assert!(!decoy.join("stop.json").exists());

        let (host, right_binding) = setup_valid_host(&state_dir, 10, 4600, started, 1);
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        assert!(confirm_no_host_pointer(&state_dir, 10).is_err());
        assert!(confirm_no_host_pointer(&state_dir, 777).is_ok());

        root.write_atomic(
            "run-10.json",
            &serde_json::to_vec(&serde_json::json!({
                "v": 1, "runId": 99, "hostDir": host.path().display().to_string(),
                "specPath": host.path().join("spec.json").display().to_string(),
                "specDigest": right_binding.spec_digest, "runtimeDist": "/tmp/dist", "pid": 4600, "started": started
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 10, &right_binding, &probe),
            InspectedRunHost::StorageError { .. }
        ));

        let decoy_spec = serde_json::to_vec(&serde_json::json!({
            "v": 1, "runId": 10, "runtimeDist": "/tmp/dist",
            "hostDir": decoy.display().to_string(), "transport": "plain",
            "file": "/bin/echo", "args": [], "env": {}, "secretEnv": [], "owner": "run-10"
        }))
        .unwrap();
        let decoy_dir = PrivateDir::open_root(
            decoy.parent().unwrap(),
            decoy.file_name().unwrap().to_str().unwrap(),
        )
        .unwrap();
        decoy_dir.write_atomic("spec.json", &decoy_spec).unwrap();
        root.write_atomic(
            "run-10.json",
            &serde_json::to_vec(&serde_json::json!({
                "v": 1, "runId": 10, "hostDir": decoy.display().to_string(),
                "specPath": decoy.join("spec.json").display().to_string(),
                "specDigest": sha256_hex(&decoy_spec), "runtimeDist": "/tmp/dist",
                "pid": 4600, "started": started
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 10, &right_binding, &probe),
            InspectedRunHost::StorageError { .. }
        ));
        assert!(write_run_host_stop_verified(
            &state_dir,
            10,
            &right_binding,
            "stop",
            StopMode::SafePoint,
            &probe
        )
        .is_err());
        assert!(!decoy.join("stop.json").exists());

        let _ = setup_valid_host(&state_dir, 99, 4600, started, 1);
        let other_host = root.path().join("run-99-11112222");
        root.write_atomic(
            "run-10.json",
            &serde_json::to_vec(&serde_json::json!({
                "v": 1, "runId": 10, "hostDir": other_host.display().to_string(),
                "specPath": other_host.join("spec.json").display().to_string(),
                "specDigest": right_binding.spec_digest, "runtimeDist": "/tmp/dist", "pid": 4600, "started": started
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 10, &right_binding, &probe),
            InspectedRunHost::StorageError { .. }
        ));

        root.write_atomic(
            "run-10.json",
            &serde_json::to_vec(&serde_json::json!({
                "v": 1, "runId": 10, "hostDir": host.path().display().to_string(),
                "specPath": decoy.join("spec.json").display().to_string(),
                "specDigest": sha256_hex(&decoy_spec), "runtimeDist": "/tmp/dist",
                "pid": 4600, "started": started
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 10, &right_binding, &probe),
            InspectedRunHost::StorageError { .. }
        ));

        let (_, valid_binding) = setup_valid_host(&state_dir, 10, 4600, started, 1);
        for bad in [
            LaunchBinding {
                host_dir_name: "run-10-deadbeef".to_string(),
                ..valid_binding.clone()
            },
            LaunchBinding {
                spec_digest: "f".repeat(64),
                ..valid_binding.clone()
            },
            LaunchBinding {
                pid: 4601,
                ..valid_binding.clone()
            },
            LaunchBinding {
                started: "2026-12-08T00:00:01.000Z".to_string(),
                ..valid_binding.clone()
            },
            LaunchBinding {
                started: String::new(),
                ..valid_binding.clone()
            },
        ] {
            assert!(matches!(
                inspect_run_host(&state_dir, 10, &bad, &probe),
                InspectedRunHost::StorageError { .. }
            ));
            assert!(write_run_host_stop_verified(
                &state_dir,
                10,
                &bad,
                "stop",
                StopMode::SafePoint,
                &probe
            )
            .is_err());
        }
        assert!(!host.path().join("stop.json").exists());

        write_run_host_stop_verified(
            &state_dir,
            10,
            &valid_binding,
            "stop",
            StopMode::SafePoint,
            &probe,
        )
        .expect("verified stop");
        assert!(host.path().join("stop.json").exists());

        let _ = std::fs::remove_dir_all(&state_dir);
        let _ = std::fs::remove_dir_all(&decoy);
    }

    #[test]
    fn runner_process_hmac_and_toctou_proof_match_ts_contract() {
        let holder = make_holder();
        let machine = make_machine();
        let rec = make_signed_runner_record(
            &holder,
            vec![
                RunnerProcessEntry {
                    pid: 4200,
                    role: RunnerProcessRole::Up,
                    started: "2026-10-29T11:59:59.000Z".to_string(),
                },
                RunnerProcessEntry {
                    pid: 4201,
                    role: RunnerProcessRole::Worker,
                    started: "2026-10-29T12:00:01.000Z".to_string(),
                },
            ],
        );
        assert_eq!(
            credential_digest(&holder.credential_hash),
            "77751caa1ca2fd7013be814c0d919936"
        );
        assert_eq!(
            rec.signature.as_deref(),
            Some("e2182b6f1a5c1d15afdacf92738b18d57e265cd5efa10c94f43e365b863ad958")
        );

        let empty_probe = FakeProbe::new(Some(BOOT_A));
        assert!(!holder_proved_gone(None, &holder, &machine, &empty_probe).is_gone());
        let mut forged = rec.clone();
        forged.processes[0].pid = 9999;
        assert!(!holder_proved_gone(Some(&forged), &holder, &machine, &empty_probe).is_gone());
        assert!(holder_proved_gone(Some(&rec), &holder, &machine, &empty_probe).is_gone());

        let reused = FakeProbe::new(Some(BOOT_A));
        reused.set_alive(4200, IdentityProvider::PsIso, "2026-10-29T13:00:00.000Z");
        reused.set_alive(4201, IdentityProvider::PsIso, "2026-10-29T13:00:01.000Z");
        assert!(holder_proved_gone(Some(&rec), &holder, &machine, &reused).is_gone());

        let alive = FakeProbe::new(Some(BOOT_A));
        alive.set_alive(4201, IdentityProvider::PsIso, "2026-10-29T12:00:01.000Z");
        assert!(!holder_proved_gone(Some(&rec), &holder, &machine, &alive).is_gone());

        let dir = scratch_private_dir("rp-toctou");
        mkdir_700(&dir.join(RUNNER_PROCESS_DIR));
        let rp_dir = PrivateDir::open_root(&dir, RUNNER_PROCESS_DIR).unwrap();
        let fname = runner_process_filename(&holder.name);
        let rec1 = make_signed_runner_record(
            &holder,
            vec![RunnerProcessEntry {
                pid: 4200,
                role: RunnerProcessRole::Up,
                started: "2026-10-29T11:59:59.000Z".to_string(),
            }],
        );
        rp_dir
            .write_atomic(&fname, &serde_json::to_vec(&rec1).unwrap())
            .unwrap();

        struct MutatingProbe {
            parent: PathBuf,
            fname: String,
            next: Vec<u8>,
        }
        impl ProcessProbe for MutatingProbe {
            fn exists(&self, _pid: u32) -> crate::liveness::ProcessExistence {
                let d = PrivateDir::open_root(&self.parent, RUNNER_PROCESS_DIR).unwrap();
                let _ = d.write_atomic(&self.fname, &self.next);
                crate::liveness::ProcessExistence::Absent
            }
            fn pgid_exists(&self, _pgid: u32) -> crate::liveness::ProcessExistence {
                crate::liveness::ProcessExistence::Absent
            }
            fn identity(&self, _pid: u32, _p: Option<IdentityProvider>) -> Option<String> {
                None
            }
            fn inspect(&self, _pid: u32) -> Option<crate::liveness::ProcessInfo> {
                None
            }
            fn boot_id(&self) -> Option<String> {
                Some(BOOT_A.to_string())
            }
        }
        let racing = MutatingProbe {
            parent: dir.clone(),
            fname,
            next: serde_json::to_vec(&rec).unwrap(),
        };
        let res = recorded_holder_proved_gone(&dir, &holder, &machine, &racing);
        assert!(
            matches!(res, HolderGoneProof::NotGone { ref why } if why.contains("changed during the exit proof"))
        );
        assert!(recorded_holder_proved_gone(&dir, &holder, &machine, &empty_probe).is_gone());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn untrusted_storage_and_events_jsonl_idempotency() {
        let state_dir = scratch_private_dir("untrusted-ev");
        let probe = FakeProbe::new(Some(BOOT_A));

        let root_path = state_dir.join(RUN_HOSTS_DIR);
        let b = LaunchBinding {
            host_dir_name: "run-1-11112222".to_string(),
            spec_digest: "a".repeat(64),
            pid: 4500,
            started: "2026-12-08T00:00:00.000Z".to_string(),
        };
        std::fs::create_dir(&root_path).unwrap();
        std::fs::set_permissions(&root_path, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 1, &b, &probe),
            InspectedRunHost::StorageError { .. }
        ));

        std::fs::set_permissions(&root_path, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            inspect_run_host(&state_dir, 1, &b, &probe),
            InspectedRunHost::NoPointer
        );

        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let l1 = r#"{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"host-started"}"#;
        let l2 = r#"{"v":1,"seq":2,"at":"2026-12-08T00:00:02.000Z","kind":"session"}"#;
        let partial = r#"{"v":1,"seq":3,"at":"2026-12-08T00:00:03.000Z","kind":"stdout"#;
        root.write_atomic("events.jsonl", format!("{l1}\n{l2}\n{partial}").as_bytes())
            .unwrap();
        let first = root.read_events("events.jsonl", 0, 0).unwrap();
        assert_eq!(
            first.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert_eq!(first.next_byte_offset, (l1.len() + 1 + l2.len() + 1) as u64);
        assert!(root
            .read_events("events.jsonl", 2, 0)
            .unwrap()
            .events
            .is_empty());

        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn coalesced_watcher_notifies_on_write_rename_and_pid_exit() {
        let state_dir = scratch_private_dir("watch");
        let root_path = state_dir.join(RUN_HOSTS_DIR);
        mkdir_700(&root_path);
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();

        let (watcher, mut rx) = RunHostWatcher::spawn().expect("spawn watcher");
        let h = watcher
            .watch_path(root_path.clone(), WatchTarget::RunHosts)
            .expect("watch root");

        for i in 0..20 {
            root.write_atomic(&format!("f-{i}.tmp"), b"x").unwrap();
        }
        let dirty = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("watch timeout")
            .expect("open");
        assert!(dirty.run_hosts);

        let moved = state_dir.join("run-hosts-old");
        std::fs::rename(&root_path, &moved).unwrap();
        let mut saw_rearm = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(d)) = tokio::time::timeout(Duration::from_millis(400), rx.recv()).await {
                if d.rearm_watches {
                    saw_rearm = true;
                    break;
                }
            }
        }
        assert!(saw_rearm);

        #[cfg(target_os = "macos")]
        {
            let mut child = std::process::Command::new("/bin/sleep")
                .arg("30")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn child");
            let cpid = child.id();
            watcher.watch_pid(cpid).expect("watch pid");
            let _ = child.kill();
            let _ = child.wait();
            let exit_dirty = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .expect("pid exit timeout")
                .expect("open");
            assert!(exit_dirty.run_hosts);
        }

        watcher.unwatch(h);

        // StateDir watch must ignore DB / WAL / SHM / journal churn and still fire on run-hosts creation.
        let sd = scratch_private_dir("watch-statedir");
        let sh = watcher
            .watch_path(sd.clone(), WatchTarget::StateDir)
            .expect("watch state dir");
        for name in [
            "orders.db",
            "orders.db-wal",
            "orders.db-shm",
            "orders.db-journal",
        ] {
            let p = sd.join(name);
            std::fs::write(&p, b"wal-frame-1").unwrap();
            std::fs::write(&p, b"wal-frame-2").unwrap();
            std::fs::remove_file(&p).unwrap();
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(120), rx.recv()) // guard: bound negative wait proving DB/WAL/SHM writes do not wake watcher
                .await
                .is_err(),
            "DB WAL/SHM churn in state_dir unexpectedly woke watcher"
        );
        mkdir_700(&sd.join(RUN_HOSTS_DIR));
        let created = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("run-hosts creation timeout")
            .expect("open");
        assert!(created.run_hosts && created.rearm_watches);

        watcher.unwatch(sh);
        watcher.shutdown();
        let _ = std::fs::remove_dir_all(&sd);
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn inotify_deliberate_rm_watch_ignored_does_not_rearm_and_handles_unexpected_and_overflow() {
        let mut st = InotifyWatchState::default();
        let (h1, h2, h3, h4, h5) = (
            WatchHandle(1),
            WatchHandle(2),
            WatchHandle(3),
            WatchHandle(4),
            WatchHandle(5),
        );
        // Shared wd refcounting: removing only one of two handles keeps wd active.
        st.add(h1, 10, WatchTarget::RunHosts);
        st.add(h2, 10, WatchTarget::RunnerProcesses);
        assert_eq!(st.remove(h1), None);
        assert_eq!(
            st.classify_event(10, 0x0000_0002, Some("r.json")),
            (false, true, false)
        );
        // Removing final handle returns wd; kernel IN_IGNORED after rm_watch must NOT rearm or reconcile.
        assert_eq!(st.remove(h2), Some(10));
        st.note_rm_watch_succeeded(10);
        assert_eq!(
            st.classify_event(10, INO_IGNORED, None),
            (false, false, false)
        );

        // Reuse of wd=10 before delayed IN_IGNORED from a deliberate remove must not kill new handle or rearm.
        st.add(h3, 10, WatchTarget::RunHosts);
        assert_eq!(st.remove(h3), Some(10));
        st.note_rm_watch_succeeded(10);
        st.add(h4, 10, WatchTarget::RunHosts);
        assert_eq!(
            st.classify_event(10, INO_IGNORED, None),
            (false, false, false)
        );
        assert_eq!(
            st.classify_event(10, 0x0000_0002, Some("events.jsonl")),
            (true, false, false)
        );
        // SQLite WAL/SHM/journal names are ignored even on RunHosts watches.
        for sidecar in ["orders.db-wal", "orders.db-shm", "orders.db-journal"] {
            assert_eq!(
                st.classify_event(10, 0x0000_0002, Some(sidecar)),
                (false, false, false)
            );
        }

        // Unexpected kernel IN_IGNORED (e.g. unmount) on an active watch DOES trigger rearm and removes it.
        assert_eq!(
            st.classify_event(10, INO_IGNORED, None),
            (true, false, true)
        );
        assert_eq!(
            st.classify_event(10, INO_IGNORED, None),
            (false, false, false)
        );

        // Active IN_DELETE_SELF / IN_MOVE_SELF triggers rearm; if rm_watch then fails (EINVAL), trailing IN_IGNORED does not double-rearm.
        st.add(h1, 20, WatchTarget::RunHosts);
        assert_eq!(
            st.classify_event(20, INO_DELETE_SELF, None),
            (true, false, true)
        );
        assert_eq!(st.remove(h1), Some(20)); // rm_watch returns -1 so note_rm_watch_succeeded is NOT called
        assert_eq!(
            st.classify_event(20, INO_IGNORED, None),
            (false, false, false)
        );

        // StateDir watch ignores DB/WAL/SHM/journal/other entries and only wakes on run-hosts, runner-processes, or self deletion.
        st.add(h5, 40, WatchTarget::StateDir);
        for ignored_name in [
            Some("orders.db"),
            Some("orders.db-wal"),
            Some("orders.db-shm"),
            Some("orders.db-journal"),
            Some("other.tmp"),
            None,
        ] {
            assert_eq!(
                st.classify_event(40, 0x0000_0102, ignored_name),
                (false, false, false)
            );
        }
        assert_eq!(
            st.classify_event(40, 0x0000_0100, Some(RUN_HOSTS_DIR)),
            (true, false, true)
        );
        assert_eq!(
            st.classify_event(40, 0x0000_0100, Some(RUNNER_PROCESS_DIR)),
            (false, true, true)
        );
        assert_eq!(
            st.classify_event(40, INO_MOVE_SELF, None),
            (true, true, true)
        );
        assert_eq!(
            parse_inotify_name(b"xxxxorders.db-wal\0\0\0", 4, 16),
            Some("orders.db-wal")
        );
        assert_eq!(parse_inotify_name(b"xxxx\0\0\0\0", 4, 4), None);
        assert_eq!(parse_inotify_name(b"xxxx", 4, 0), None);

        // IN_Q_OVERFLOW clears stale pending deliberate removals and triggers full rearm + reconcile.
        st.add(h2, 30, WatchTarget::RunnerProcesses);
        assert_eq!(st.remove(h2), Some(30));
        st.note_rm_watch_succeeded(30);
        assert_eq!(
            st.classify_event(-1, INO_Q_OVERFLOW, None),
            (true, true, true)
        );
        st.add(h3, 30, WatchTarget::RunnerProcesses);
        assert_eq!(
            st.classify_event(30, INO_IGNORED, None),
            (false, true, true)
        );
    }

    #[test]
    fn offline_inspect_fails_closed_on_missing_or_malformed_spec_and_null_exit_host_started() {
        let state_dir = scratch_private_dir("s2wire-f1-f2");
        let probe = FakeProbe::new(Some(BOOT_A));
        let started = format!("darwin:{BOOT_A}:1796718000:123456");
        probe.set_alive(4700, IdentityProvider::DarwinLibproc, &started);
        let (host, binding) = setup_valid_host(&state_dir, 77, 4700, &started, 1);

        // Finding 2: exit.json with hostStarted: null must be rejected by read_bound_exit.
        let null_started_exit = serde_json::json!({
            "v": 1, "runId": 77, "hostPid": 4700, "hostStarted": null,
            "specDigest": binding.spec_digest, "code": 0,
            "timedOut": false, "notFound": false, "stopped": false, "stoppedByPlane": false,
            "stdout": "", "stderr": "", "sessionId": null, "lastSeq": 0,
            "egressCounts": null, "finishedAt": "2026-12-08T00:00:01.000Z", "error": null,
        });
        host.write_atomic(
            "exit.json",
            &serde_json::to_vec(&null_started_exit).unwrap(),
        )
        .unwrap();
        assert!(matches!(
            read_bound_exit_for_run(&state_dir, 77, &binding),
            Err(StorageError::Untrusted(_))
        ));
        let _ = std::fs::remove_file(host.path().join("exit.json"));

        // Finding 1: malformed spec.json with a live PID must return storage-error, NEVER crashed.
        host.write_atomic("spec.json", b"{not valid json").unwrap();
        let malformed = inspect_private_run_host_json(&state_dir, 77, None, &probe);
        assert_eq!(malformed["status"], "storage-error");

        // Finding 1: missing/unreadable spec.json with a live PID must return storage-error, NEVER crashed.
        std::fs::remove_file(host.path().join("spec.json")).unwrap();
        let missing = inspect_private_run_host_json(&state_dir, 77, None, &probe);
        assert_eq!(missing["status"], "storage-error");

        // Finding 1: even when PID is gone, missing spec.json fails closed as storage-error, NEVER crashed.
        probe.remove(4700);
        let missing_gone = inspect_private_run_host_json(&state_dir, 77, None, &probe);
        assert_eq!(missing_gone["status"], "storage-error");

        // Finding 7: census reports status="unknown" on corrupt/untrusted host storage or binding error, never empty/zero.
        let census_corrupt = list_private_run_hosts_json(&state_dir, &HashMap::new(), &probe);
        assert_eq!(census_corrupt["status"], "unknown");

        // Restore valid spec and verify a durable binding lookup error still makes census "unknown".
        let (_host2, _binding2) = setup_valid_host(&state_dir, 77, 4700, &started, 1);
        let mut bad_bindings: HashMap<i64, Result<LaunchBinding, String>> = HashMap::new();
        bad_bindings.insert(77, Err("corrupt run_launch:77".to_string()));
        let census_bad_binding = list_private_run_hosts_json(&state_dir, &bad_bindings, &probe);
        assert_eq!(census_bad_binding["status"], "unknown");

        // When host pointers exist, a failing DB loader fails closed as "unknown".
        let census_db_err = list_private_run_hosts_json_lazy(
            &state_dir,
            || Err("file is not a database".to_string()),
            &probe,
        );
        assert_eq!(census_db_err["status"], "unknown");

        // With no pointer root an unavailable database still leaves the inventory unknown.
        let empty_dir = scratch_private_dir("s2wire-f7-empty");
        let census_empty = list_private_run_hosts_json_lazy(
            &empty_dir,
            || Err("file is not a database".to_string()),
            &probe,
        );
        assert_eq!(census_empty["status"], "unknown");
        assert!(census_empty.get("liveCount").is_none());
        let census_empty = list_private_run_hosts_json(&empty_dir, &HashMap::new(), &probe);
        assert_eq!(census_empty["status"], "ok");
        assert_eq!(census_empty["liveCount"], 0);
        let _ = std::fs::remove_dir_all(&empty_dir);

        std::fs::set_permissions(
            state_dir.join(RUN_HOSTS_DIR),
            std::fs::Permissions::from_mode(0o777),
        )
        .unwrap();
        let census_untrusted = list_private_run_hosts_json(&state_dir, &HashMap::new(), &probe);
        assert_eq!(census_untrusted["status"], "unknown");

        let _ = std::fs::set_permissions(
            state_dir.join(RUN_HOSTS_DIR),
            std::fs::Permissions::from_mode(0o700),
        );
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn offline_inspect_legacy_pointer_checks_digest_and_valid_version_before_unsupported_version() {
        let state_dir = scratch_private_dir("s2wire-r2-r1-1");
        let probe = FakeProbe::new(Some(BOOT_A));
        let started = format!("darwin:{BOOT_A}:1796719000:111111");
        probe.set_alive(4711, IdentityProvider::DarwinLibproc, &started);
        let (host, _binding) = setup_valid_host(&state_dir, 81, 4711, &started, 1);

        // Legacy pointer (no DB binding): valid JSON missing `v` (mismatched digest) must return
        // storage-error, NEVER unsupported-version.
        host.write_atomic("spec.json", b"{}").unwrap();
        let empty_obj = inspect_private_run_host_json(&state_dir, 81, None, &probe);
        assert_eq!(empty_obj["status"], "storage-error");

        // Legacy pointer: valid JSON with v:99 but mismatched digest must also return storage-error.
        host.write_atomic("spec.json", br#"{"v":99}"#).unwrap();
        let wrong_digest_v99 = inspect_private_run_host_json(&state_dir, 81, None, &probe);
        assert_eq!(wrong_digest_v99["status"], "storage-error");

        // Even with a matching pointer digest, JSON missing `v` is damaged (storage-error), not unsupported-version.
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let host_dir_str = host.path().to_string_lossy().to_string();
        let spec_path_str = host.path().join("spec.json").to_string_lossy().to_string();
        let write_ptr_for = |spec_bytes: &[u8]| {
            host.write_atomic("spec.json", spec_bytes).unwrap();
            let digest = sha256_hex(spec_bytes);
            let ptr = serde_json::json!({
                "v": 1, "runId": 81, "hostDir": host_dir_str, "specPath": spec_path_str,
                "specDigest": digest, "runtimeDist": "/tmp/dist", "pid": 4711, "started": started,
            });
            root.write_atomic("run-81.json", &serde_json::to_vec(&ptr).unwrap())
                .unwrap();
        };
        write_ptr_for(b"{}");
        let missing_v_matching_digest = inspect_private_run_host_json(&state_dir, 81, None, &probe);
        assert_eq!(missing_v_matching_digest["status"], "storage-error");

        // Genuine future protocol version (v: 99) with matching digest returns unsupported-version
        // and accurately reports hostGone=false while live, hostGone=true once gone.
        write_ptr_for(br#"{"v":99}"#);
        let live_v99 = inspect_private_run_host_json(&state_dir, 81, None, &probe);
        assert_eq!(live_v99["status"], "unsupported-version");
        assert_eq!(live_v99["hostGone"], false);

        probe.remove(4711);
        let gone_v99 = inspect_private_run_host_json(&state_dir, 81, None, &probe);
        assert_eq!(gone_v99["status"], "unsupported-version");
        assert_eq!(gone_v99["hostGone"], true);

        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn read_events_rejects_malformed_line_and_interior_sequence_gap() {
        let state_dir = scratch_private_dir("s2wire-r2-r1-6");
        let root_path = state_dir.join(RUN_HOSTS_DIR);
        mkdir_700(&root_path);
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let l1 = r#"{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"host-started"}"#;
        let l3 = r#"{"v":1,"seq":3,"at":"2026-12-08T00:00:03.000Z","kind":"descendant","pid":7002,"group":false}"#;

        // Malformed line 2 between seq 1 and seq 3 must fail closed, never skip line 2 and emit [1, 3].
        root.write_atomic(
            "events.jsonl",
            format!("{l1}\n{{corrupt\n{l3}\n").as_bytes(),
        )
        .unwrap();
        assert!(matches!(
            root.read_events("events.jsonl", 0, 0),
            Err(StorageError::Invalid(_))
        ));

        // Direct interior sequence gap [1, 3] (missing seq 2) must also fail closed.
        root.write_atomic("events.jsonl", format!("{l1}\n{l3}\n").as_bytes())
            .unwrap();
        assert!(matches!(
            root.read_events("events.jsonl", 0, 0),
            Err(StorageError::Invalid(_))
        ));

        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn list_names_fails_closed_when_readdir_sets_errno() {
        let state_dir = scratch_private_dir("s2wire-r2-r1-8");
        let root_path = state_dir.join(RUN_HOSTS_DIR);
        mkdir_700(&root_path);
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        // Create enough entries to exceed one getdirentries buffer so readdir must refill from dfd.
        for i in 0..600 {
            let p = root_path.join(format!(
                "entry-{i:04}-padding-filename-for-dirent-buffer.json"
            ));
            std::fs::File::create(&p).unwrap();
        }

        let sfd = unsafe {
            libc::openat(
                root.fd,
                c".".as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        assert!(sfd >= 0);
        let dirp = unsafe { libc::fdopendir(sfd) };
        assert!(!dirp.is_null());
        // Closing the underlying fd causes readdir(dirp)'s buffer refill to fail with EBADF and return NULL.
        let dfd = unsafe { libc::dirfd(dirp) };
        assert!(dfd >= 0);
        assert_eq!(unsafe { libc::close(dfd) }, 0);

        let res = read_dir_names_from_dirp(dirp);
        assert!(
            matches!(res, Err(StorageError::Io(_))),
            "expected StorageError::Io on readdir EBADF, got {res:?}"
        );

        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn inspect_run_host_probes_pid_before_unsupported_version() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingProbe {
            inner: FakeProbe,
            calls: AtomicUsize,
        }
        impl ProcessProbe for CountingProbe {
            fn exists(&self, pid: u32) -> crate::liveness::ProcessExistence {
                self.calls.fetch_add(1, Ordering::SeqCst);
                self.inner.exists(pid)
            }
            fn pgid_exists(&self, pgid: u32) -> crate::liveness::ProcessExistence {
                self.inner.pgid_exists(pgid)
            }
            fn identity(&self, pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
                self.calls.fetch_add(1, Ordering::SeqCst);
                self.inner.identity(pid, provider)
            }
            fn inspect(&self, pid: u32) -> Option<crate::liveness::ProcessInfo> {
                self.inner.inspect(pid)
            }
            fn boot_id(&self) -> Option<String> {
                self.inner.boot_id()
            }
            fn command_line(&self, pid: u32) -> Option<crate::liveness::ProcessCommandLine> {
                self.inner.command_line(pid)
            }
        }

        let state_dir = scratch_private_dir("s2wire-r3-b2-probe");
        let started = "2026-12-08T12:00:00.000Z";
        let probe = CountingProbe {
            inner: FakeProbe::new(Some("11111111-1111-1111-1111-111111111111")),
            calls: AtomicUsize::new(0),
        };
        let (_host, binding) = setup_valid_host(&state_dir, 88, 4888, started, 99);
        probe
            .inner
            .set_alive(4888, IdentityProvider::PsIso, started);

        let inspected = inspect_run_host(&state_dir, 88, &binding, &probe);
        assert!(
            matches!(
                inspected,
                InspectedRunHost::UnsupportedVersion {
                    host_gone: false,
                    ..
                }
            ),
            "expected UnsupportedVersion with host_gone=false while live, got {inspected:?}"
        );
        assert!(
            probe.calls.load(Ordering::SeqCst) > 0,
            "inspect_run_host must probe the host PID before emitting UnsupportedVersion"
        );

        probe.inner.remove(4888);
        let gone_inspected = inspect_run_host(&state_dir, 88, &binding, &probe);
        assert!(
            matches!(
                gone_inspected,
                InspectedRunHost::UnsupportedVersion {
                    host_gone: true,
                    ..
                }
            ),
            "expected UnsupportedVersion with host_gone=true after exit, got {gone_inspected:?}"
        );

        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn census_preserves_live_or_unknown_host_after_exit_file() {
        let state_dir = scratch_private_dir("s2wire-c16-exit-liveness");
        let started = format!("darwin:{BOOT_A}:1700000000:123456");
        let probe = FakeProbe::new(Some(BOOT_A));
        let (host, binding) = setup_valid_host(&state_dir, 91, 4911, &started, 1);
        let exit = serde_json::json!({
            "v": 1, "runId": 91, "hostPid": 4911, "hostStarted": started,
            "specDigest": binding.spec_digest, "code": 0, "timedOut": false,
            "notFound": false, "stopped": false, "stoppedByPlane": false,
            "containment": {"backend": "cgroup2", "id": "fixture", "empty": true},
            "transientSpawnFailure": false,
            "stdout": "", "stderr": "", "sessionId": null, "lastSeq": 1,
            "finishedAt": "2026-12-08T12:00:01.000Z", "error": null,
        });
        host.write_atomic("exit.json", &serde_json::to_vec(&exit).unwrap())
            .expect("write exit");
        let saved = read_bound_exit_for_run(&state_dir, 91, &binding)
            .unwrap()
            .unwrap();
        let returned = serde_json::to_value(saved).unwrap();
        for key in ["containment", "transientSpawnFailure"] {
            assert_eq!(returned[key], exit[key]);
        }
        let mut bindings = HashMap::new();
        bindings.insert(91, Ok(binding));

        // Still alive after publishing exit.json: status is exited, but census still protects pid + runtimeDist.
        probe.set_alive(4911, IdentityProvider::DarwinLibproc, &started);
        let live_census = list_private_run_hosts_json(&state_dir, &bindings, &probe);
        assert_eq!(live_census["status"], "ok");
        assert_eq!(live_census["livePids"], serde_json::json!([4911]));
        assert_eq!(
            live_census["liveRuntimes"],
            serde_json::json!(["/tmp/dist"])
        );

        // Unknown liveness after publishing exit.json: census fails closed as unknown.
        probe.remove(4911);
        probe.set_existence(4911, crate::liveness::ProcessExistence::Unknown);
        let unknown_census = list_private_run_hosts_json(&state_dir, &bindings, &probe);
        assert_eq!(unknown_census["status"], "unknown");

        // Proven gone after publishing exit.json: census clears livePids + liveRuntimes.
        probe.remove(4911);
        let gone_census = list_private_run_hosts_json(&state_dir, &bindings, &probe);
        assert_eq!(gone_census["status"], "ok");
        assert_eq!(gone_census["livePids"], serde_json::json!([]));
        assert_eq!(gone_census["liveRuntimes"], serde_json::json!([]));

        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn legacy_macos_ps_iso_live_host_is_adoptable_and_census_stays_ok() {
        use crate::liveness::ProcessCommandLine;

        let state_dir = scratch_private_dir("s2wire-b10-ps-iso");
        let started = "2026-10-29T13:00:00.000Z";
        let probe = FakeProbe::new(Some(BOOT_A));
        let (host, binding) = setup_valid_host(&state_dir, 92, 4922, started, 1);
        let spec_path = host.path().join("spec.json").display().to_string();
        probe.set_alive(4922, IdentityProvider::PsIso, started);

        // Without command-line corroboration, second-resolution PsIso MUST NOT read as Alive.
        assert!(matches!(
            crate::liveness::verify_process_liveness(4922, started, &probe),
            ProcessLiveness::Unknown { .. }
        ));
        assert_eq!(
            inspect_private_run_host_json(&state_dir, 92, Some(&binding), &probe)["status"],
            "storage-error"
        );

        // With matching run-host executable + argv for THIS run, legacy macOS PsIso host stays adoptable and census is ok.
        probe.set_command_line(
            4922,
            Some(ProcessCommandLine {
                exec_path: Some("/opt/homebrew/bin/node".to_string()),
                argv: vec![
                    "/opt/homebrew/bin/node".to_string(),
                    "/tmp/dist/cli.js".to_string(),
                    "internal".to_string(),
                    "run-host".to_string(),
                    "--spec".to_string(),
                    spec_path.clone(),
                    "--gate".to_string(),
                ],
            }),
        );
        let inspected = inspect_private_run_host_json(&state_dir, 92, Some(&binding), &probe);
        assert_eq!(inspected["status"], "alive", "got {inspected}");

        let mut bindings = HashMap::new();
        bindings.insert(92, Ok(binding.clone()));
        let census = list_private_run_hosts_json(&state_dir, &bindings, &probe);
        assert_eq!(census["status"], "ok", "got {census}");
        assert_eq!(census["liveCount"], 1);
        assert_eq!(census["livePids"], serde_json::json!([4922]));

        // Same-second PID reuse by unrelated processes or another run's host MUST NOT read as Alive.
        let strangers = vec![
            // Unrelated binary
            ProcessCommandLine {
                exec_path: Some("/bin/sleep".to_string()),
                argv: vec!["/bin/sleep".to_string(), "60".to_string()],
            },
            // Spoofed argv[0] with non-node executable
            ProcessCommandLine {
                exec_path: Some("/bin/sleep".to_string()),
                argv: vec![
                    "node".to_string(),
                    "/tmp/dist/cli.js".to_string(),
                    "internal".to_string(),
                    "run-host".to_string(),
                    "--spec".to_string(),
                    spec_path.clone(),
                ],
            },
            // Unrelated node script
            ProcessCommandLine {
                exec_path: Some("/opt/homebrew/bin/node".to_string()),
                argv: vec![
                    "/opt/homebrew/bin/node".to_string(),
                    "-e".to_string(),
                    format!("internal run-host --spec {spec_path}"),
                ],
            },
            // Another run's host (different hostDir / specPath)
            ProcessCommandLine {
                exec_path: Some("/opt/homebrew/bin/node".to_string()),
                argv: vec![
                    "/opt/homebrew/bin/node".to_string(),
                    "/tmp/dist/cli.js".to_string(),
                    "internal".to_string(),
                    "run-host".to_string(),
                    "--spec".to_string(),
                    state_dir
                        .join(RUN_HOSTS_DIR)
                        .join("run-999-99999999")
                        .join("spec.json")
                        .display()
                        .to_string(),
                    "--gate".to_string(),
                ],
            },
        ];
        for stranger in strangers {
            probe.set_command_line(4922, Some(stranger.clone()));
            let reused_insp = inspect_private_run_host_json(&state_dir, 92, Some(&binding), &probe);
            assert_eq!(
                reused_insp["status"], "storage-error",
                "stranger {stranger:?} must not be Alive: {reused_insp}"
            );
            let reused_census = list_private_run_hosts_json(&state_dir, &bindings, &probe);
            assert_eq!(
                reused_census["status"], "unknown",
                "stranger {stranger:?} must not pass census as live: {reused_census}"
            );
        }

        // Mismatched ISO-second identity still proves PID reuse (crashed / gone).
        probe.set_alive(4922, IdentityProvider::PsIso, "2026-10-29T13:00:01.000Z");
        assert!(crate::liveness::verify_process_liveness(4922, started, &probe).is_proven_gone());

        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn ps_iso_same_second_pid_reuse_by_unrelated_process_is_not_alive() {
        let state_dir = scratch_private_dir("s2wire-b10-ps-iso-reuse");
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .expect("spawn unrelated sleep");
        let child_pid = child.id();
        let res = std::panic::catch_unwind(|| {
            let started =
                crate::liveness::compat_process_identity(child_pid, Some(IdentityProvider::PsIso))
                    .expect("ps-iso start identity for sleep");
            let (_host, binding) = setup_valid_host(&state_dir, 93, child_pid, &started, 1);

            // General verify_process_liveness MUST NOT return Alive on ambiguous second-resolution PsIso.
            let general = crate::liveness::verify_process_liveness(
                child_pid,
                &started,
                &crate::liveness::NativeProcessProbe,
            );
            assert!(
                matches!(general, ProcessLiveness::Unknown { .. }),
                "expected Unknown for PsIso without run-host verification, got {general:?}"
            );

            // Same-second PID reuse by unrelated /bin/sleep MUST NOT be Alive in host inspection or census.
            let inspected = inspect_run_host(
                &state_dir,
                93,
                &binding,
                &crate::liveness::NativeProcessProbe,
            );
            assert!(
                !matches!(inspected, InspectedRunHost::Alive { .. }),
                "same-second PID reuse by /bin/sleep must not be Alive, got {inspected:?}"
            );
            let priv_json = inspect_private_run_host_json(
                &state_dir,
                93,
                Some(&binding),
                &crate::liveness::NativeProcessProbe,
            );
            assert_ne!(priv_json["status"], "alive", "got {priv_json}");

            let mut bindings = HashMap::new();
            bindings.insert(93, Ok(binding));
            let census = list_private_run_hosts_json(
                &state_dir,
                &bindings,
                &crate::liveness::NativeProcessProbe,
            );
            assert_ne!(
                census["status"], "ok",
                "unrelated process must not pass census as live: {census}"
            );
        });
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&state_dir);
        if let Err(payload) = res {
            std::panic::resume_unwind(payload);
        }
    }
}
