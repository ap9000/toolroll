//! Strict private record readers/writers and native OS file watching (`kqueue` on macOS,
//! `inotify` on Linux) for Toolroll's detached `run-hosts/` and `runner-processes/` state.
//!
//! Formats strictly match:
//! - `src/run-host.ts`: `run-<id>.json` (`RunHostRecord`), `spec.json` (`RunHostSpec` + SHA-256),
//!   seq-numbered `events.jsonl` (`RunHostEvent`), `exit.json` (`RunHostExitRecord`),
//!   `adopt.json` (`RunAdoptionContext`), and atomic `stop.json`.
//! - `src/runner-process.ts`: HMAC-SHA256-sealed `<sha256(runner)[0..32]>.json`
//!   (`RunnerProcessRecord`) with constant-time signature verification and TOCTOU double-read.
//!
//! Security invariants:
//! - Owner-only (`0700` dir / `0600` file, `st_uid == geteuid()`), never follows symlinks
//!   (`O_NOFOLLOW`, `lstat` vs `fstat` inode/device match, pinned real path == literal path).
//! - Untrusted or unreadable storage is NEVER conflated with "no record" or "process gone".
//! - Zero 80 ms polling: event-driven `kqueue` (`EVFILT_VNODE` + `EVFILT_PROC` `NOTE_EXIT`) on
//!   macOS and `inotify` + `poll` on Linux, woken immediately on control commands via a wake pipe.

use crate::liveness::{
    hex_encode, hmac_sha256, now_iso_utc, parse_identity_provider, parse_iso_timestamp_ms,
    process_gone, verify_hmac_sha256_hex, IdentityProvider, MachineContext, ProcessProbe,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::CString;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::io::{FromRawFd, RawFd};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Instant;
use tokio::sync::mpsc;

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

/// Distinct filesystem failure kinds so callers NEVER treat untrusted storage as `NotFound`.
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
            StorageError::NotFound => write!(f, "file or folder not found"),
            StorageError::Untrusted(msg) => write!(f, "untrusted storage: {msg}"),
            StorageError::Invalid(msg) => write!(f, "invalid record: {msg}"),
            StorageError::Io(msg) => write!(f, "storage I/O error: {msg}"),
        }
    }
}

// ---- Strict Private Filesystem Primitives ----------------------------------

fn current_euid() -> libc::uid_t {
    // SAFETY: geteuid has no preconditions and always succeeds.
    unsafe { libc::geteuid() }
}

#[allow(clippy::unnecessary_cast)]
fn meta_mode(meta: &std::fs::Metadata) -> libc::mode_t {
    meta.mode() as libc::mode_t
}

#[allow(clippy::unnecessary_cast)]
fn same_file_identity(st: &libc::stat, meta: &std::fs::Metadata) -> bool {
    (st.st_ino as u64) == meta.ino() && (st.st_dev as u64) == meta.dev()
}

fn cstring_for_path(path: &Path) -> Result<CString, StorageError> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| StorageError::Untrusted("path contains interior NUL byte".to_string()))
}

fn resolve_lexical(path: &Path) -> Result<PathBuf, StorageError> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| StorageError::Io(format!("current_dir: {e}")))?
            .join(path)
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            std::path::Component::RootDir => out.push(comp.as_os_str()),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::Normal(seg) => out.push(seg),
            std::path::Component::Prefix(p) => out.push(p.as_os_str()),
        }
    }
    Ok(out)
}

/// Verify that `dir` is an existing real directory, not a symlink, mode `0700` (no group/other
/// bits), owned by the effective UID, and at its exact pinned real path (`realpath == resolved`).
pub fn verify_private_dir(dir: &Path) -> Result<PathBuf, StorageError> {
    let meta = match std::fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(StorageError::NotFound),
        Err(e) => {
            return Err(StorageError::Io(format!("lstat {}: {e}", dir.display())));
        }
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(StorageError::Untrusted(format!(
            "folder {} is a symlink or not a directory",
            dir.display()
        )));
    }
    let mode = meta_mode(&meta) & (0o077 as libc::mode_t);
    if mode != 0 {
        return Err(StorageError::Untrusted(format!(
            "folder {} must be owner-only (0700)",
            dir.display()
        )));
    }
    if meta.uid() != current_euid() {
        return Err(StorageError::Untrusted(format!(
            "folder {} is not owned by the current user",
            dir.display()
        )));
    }
    let real = std::fs::canonicalize(dir)
        .map_err(|e| StorageError::Io(format!("realpath {}: {e}", dir.display())))?;
    let literal = resolve_lexical(dir)?;
    if real != literal {
        return Err(StorageError::Untrusted(format!(
            "folder {} resolves to {} rather than its pinned path",
            dir.display(),
            real.display()
        )));
    }
    Ok(real)
}

/// Read a private file strictly: verifies parent dir is private, checks `lstat`, opens with
/// `O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC`, verifies `fstat` matches `(dev, ino)`,
/// owner-only mode (`0600`), current UID, and bounded size.
pub fn read_private_file_strict(file: &Path, max_bytes: usize) -> Result<Vec<u8>, StorageError> {
    let parent = file.parent().ok_or_else(|| {
        StorageError::Untrusted(format!("path {} has no parent directory", file.display()))
    })?;
    verify_private_dir(parent)?;

    let link = match std::fs::symlink_metadata(file) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(StorageError::NotFound),
        Err(e) => {
            return Err(StorageError::Io(format!("lstat {}: {e}", file.display())));
        }
    };
    if link.file_type().is_symlink() || !link.is_file() {
        return Err(StorageError::Untrusted(format!(
            "file {} is a symlink or not a regular file",
            file.display()
        )));
    }
    if link.len() as usize > max_bytes {
        return Err(StorageError::Invalid(format!(
            "file {} exceeds maximum size ({} > {max_bytes})",
            file.display(),
            link.len()
        )));
    }

    let c_path = cstring_for_path(file)?;
    // SAFETY: c_path is NUL-terminated; O_NOFOLLOW refuses symlink traversal.
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::NotFound {
            return Err(StorageError::NotFound);
        }
        return Err(StorageError::Untrusted(format!(
            "open {}: {err}",
            file.display()
        )));
    }
    // SAFETY: fd was just opened exclusively by us.
    let mut handle = unsafe { std::fs::File::from_raw_fd(fd) };

    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: fstat inspects the already-open descriptor.
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(StorageError::Io(format!(
            "fstat {}: {}",
            file.display(),
            std::io::Error::last_os_error()
        )));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return Err(StorageError::Untrusted(format!(
            "file {} is not a regular file",
            file.display()
        )));
    }
    if !same_file_identity(&st, &link) {
        return Err(StorageError::Untrusted(format!(
            "file {} changed between lstat and open",
            file.display()
        )));
    }
    if (st.st_mode & (0o077 as libc::mode_t)) != 0 || st.st_uid != current_euid() {
        return Err(StorageError::Untrusted(format!(
            "file {} must be owner-only (0600)",
            file.display()
        )));
    }
    let size = usize::try_from(st.st_size).unwrap_or(usize::MAX);
    if size > max_bytes {
        return Err(StorageError::Invalid(format!(
            "file {} grew past max size {max_bytes}",
            file.display()
        )));
    }

    let mut buf = Vec::with_capacity(size);
    let mut limited = (&mut handle).take((max_bytes + 1) as u64);
    limited
        .read_to_end(&mut buf)
        .map_err(|e| StorageError::Io(format!("read {}: {e}", file.display())))?;
    if buf.len() > max_bytes {
        return Err(StorageError::Invalid(format!(
            "file {} exceeded max size {max_bytes} during read",
            file.display()
        )));
    }
    Ok(buf)
}

static ATOMIC_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Write bytes atomically to a private `0600` file inside an already-verified `0700` folder.
pub fn write_atomic_private_bytes(file: &Path, payload: &[u8]) -> Result<(), StorageError> {
    let parent = file.parent().ok_or_else(|| {
        StorageError::Untrusted(format!("path {} has no parent directory", file.display()))
    })?;
    verify_private_dir(parent)?;

    let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let mut tmp_os = file.as_os_str().to_os_string();
    tmp_os.push(format!(".{pid}-{seq}.tmp"));
    let tmp_path = PathBuf::from(tmp_os);
    let c_tmp = cstring_for_path(&tmp_path)?;

    const MODE_600: libc::c_uint = 0o600;
    // SAFETY: O_CREAT | O_EXCL | O_NOFOLLOW creates a fresh 0600 file or fails cleanly.
    let fd = unsafe {
        libc::open(
            c_tmp.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            MODE_600,
        )
    };
    if fd < 0 {
        return Err(StorageError::Io(format!(
            "create temp {}: {}",
            tmp_path.display(),
            std::io::Error::last_os_error()
        )));
    }
    let write_res = (|| -> std::io::Result<()> {
        // SAFETY: fd was freshly opened exclusively by this call.
        let mut f = unsafe { std::fs::File::from_raw_fd(fd) };
        f.write_all(payload)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(StorageError::Io(format!(
            "write temp {}: {e}",
            tmp_path.display()
        )));
    }
    if let Err(e) = std::fs::rename(&tmp_path, file) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(StorageError::Io(format!(
            "rename {} -> {}: {e}",
            tmp_path.display(),
            file.display()
        )));
    }
    // Best-effort directory fsync (matches src/run-host.ts:270-275).
    if let Ok(c_dir) = cstring_for_path(parent) {
        // SAFETY: read-only directory open solely for fsync.
        let dfd = unsafe { libc::open(c_dir.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
        if dfd >= 0 {
            unsafe {
                libc::fsync(dfd);
                libc::close(dfd);
            }
        }
    }
    Ok(())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex_encode(&Sha256::digest(bytes))
}

// ---- Path Helpers ----------------------------------------------------------

/// `<realpath(stateDir)>/run-hosts` (matches `src/run-host.ts` `runHostsRoot`).
pub fn run_hosts_root(state_dir: &Path) -> PathBuf {
    let base = std::fs::canonicalize(state_dir)
        .or_else(|_| resolve_lexical(state_dir))
        .unwrap_or_else(|_| state_dir.to_path_buf());
    base.join(RUN_HOSTS_DIR)
}

pub fn run_host_pointer_path(state_dir: &Path, run_id: i64) -> PathBuf {
    run_hosts_root(state_dir).join(format!("run-{run_id}.json"))
}

pub fn run_host_spec_path(host_dir: &Path) -> PathBuf {
    host_dir.join("spec.json")
}

pub fn run_host_events_path(host_dir: &Path) -> PathBuf {
    host_dir.join("events.jsonl")
}

pub fn run_host_exit_path(host_dir: &Path) -> PathBuf {
    host_dir.join("exit.json")
}

pub fn run_host_stop_path(host_dir: &Path) -> PathBuf {
    host_dir.join("stop.json")
}

pub fn run_host_adopt_path(host_dir: &Path) -> PathBuf {
    host_dir.join("adopt.json")
}

/// `<realpath(dirname(realpath(database_file)))>/runner-processes/<sha256(runner)[0..32]>.json`.
/// Matches `src/runner-process.ts` `runnerProcessFile`.
pub fn runner_process_file(database_file: &Path, runner: &str) -> Result<PathBuf, StorageError> {
    let db_real = match std::fs::canonicalize(database_file) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => database_file.to_path_buf(),
        Err(e) => {
            return Err(StorageError::Io(format!(
                "realpath {}: {e}",
                database_file.display()
            )));
        }
    };
    let parent = db_real.parent().ok_or_else(|| {
        StorageError::Invalid(format!(
            "database path {} has no parent",
            database_file.display()
        ))
    })?;
    let parent_real = std::fs::canonicalize(parent)
        .map_err(|e| StorageError::Io(format!("realpath {}: {e}", parent.display())))?;
    let digest = &sha256_hex(runner.as_bytes())[..32];
    Ok(parent_real
        .join(RUNNER_PROCESS_DIR)
        .join(format!("{digest}.json")))
}

/// `sha256("runner-process:" + credential_hash)[0..32]` (matches `src/runner-process.ts:72-74`).
pub fn credential_digest(credential_hash: &str) -> String {
    let full = sha256_hex(format!("runner-process:{credential_hash}").as_bytes());
    full[..32].to_string()
}

// ---- Run-Host Record, Spec, Events, Exit & Inspection ----------------------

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
    pub model: Option<String>,
    #[serde(default)]
    pub task_ref: i64,
    #[serde(default)]
    pub task_id: String,
    #[serde(default)]
    pub lease_id: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub worktree: Option<String>,
    #[serde(default)]
    pub phase: String,
    #[serde(default)]
    pub last_seq: u64,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunHostSpec {
    pub v: u32,
    pub run_id: i64,
    pub runtime_dist: String,
    pub host_dir: String,
    pub transport: String,
    pub file: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub secret_env: Vec<String>,
    pub owner: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub process_group: Option<bool>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub idle_timeout_ms: Option<u64>,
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
    pub stdout: String,
    pub stderr: String,
    pub session_id: Option<String>,
    pub last_seq: u64,
    pub egress_counts: Option<Value>,
    pub finished_at: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ParseSpecResult {
    Ok {
        spec: Box<RunHostSpec>,
        digest: String,
    },
    UnsupportedVersion {
        message: String,
    },
    Invalid {
        message: String,
    },
    Unreadable {
        error: StorageError,
    },
}

/// Parse and strictly validate a `spec.json` payload (exact parity with `src/run-host.ts:369-391`).
pub fn parse_run_host_spec_value(raw: &Value, digest: String) -> ParseSpecResult {
    let Some(obj) = raw.as_object() else {
        return ParseSpecResult::Invalid {
            message: "Run-host spec is not a JSON object.".to_string(),
        };
    };
    let version = obj.get("v").and_then(Value::as_u64);
    if version != Some(u64::from(RUN_HOST_PROTOCOL_VERSION)) {
        return ParseSpecResult::UnsupportedVersion {
            message: format!(
                "Unsupported run-host protocol version {}; this runtime speaks v{}.",
                obj.get("v")
                    .map(Value::to_string)
                    .unwrap_or_else(|| "missing".to_string()),
                RUN_HOST_PROTOCOL_VERSION
            ),
        };
    }
    let valid_basic = obj
        .get("runId")
        .and_then(Value::as_i64)
        .is_some_and(|id| id > 0)
        && obj.get("runtimeDist").and_then(Value::as_str).is_some()
        && obj
            .get("hostDir")
            .and_then(Value::as_str)
            .is_some_and(|d| Path::new(d).is_absolute())
        && obj
            .get("transport")
            .and_then(Value::as_str)
            .is_some_and(|t| VALID_TRANSPORTS.contains(&t))
        && obj
            .get("file")
            .and_then(Value::as_str)
            .is_some_and(|f| !f.is_empty())
        && obj
            .get("args")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().all(Value::is_string))
        && obj
            .get("env")
            .and_then(Value::as_object)
            .is_some_and(|m| m.values().all(Value::is_string))
        && obj
            .get("secretEnv")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().all(Value::is_string))
        && obj
            .get("owner")
            .and_then(Value::as_str)
            .is_some_and(|o| !o.is_empty());

    if !valid_basic {
        return ParseSpecResult::Invalid {
            message: "Run-host spec is missing required fields or has invalid types.".to_string(),
        };
    }
    match serde_json::from_value::<RunHostSpec>(raw.clone()) {
        Ok(spec) => ParseSpecResult::Ok {
            spec: Box::new(spec),
            digest,
        },
        Err(e) => ParseSpecResult::Invalid {
            message: format!("Run-host spec failed schema deserialization: {e}"),
        },
    }
}

pub fn read_run_host_spec(spec_path: &Path) -> ParseSpecResult {
    let bytes = match read_private_file_strict(spec_path, MAX_SPEC_BYTES) {
        Ok(b) => b,
        Err(error) => return ParseSpecResult::Unreadable { error },
    };
    let digest = sha256_hex(&bytes);
    let parsed: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => {
            return ParseSpecResult::Invalid {
                message: "Run-host spec is not valid JSON.".to_string(),
            };
        }
    };
    parse_run_host_spec_value(&parsed, digest)
}

pub fn read_run_host_record_file(file: &Path) -> Result<RunHostRecord, StorageError> {
    let bytes = read_private_file_strict(file, MAX_RECORD_BYTES)?;
    let raw: Value = serde_json::from_slice(&bytes)
        .map_err(|_| StorageError::Invalid("run-host record is not valid JSON".to_string()))?;
    let Some(obj) = raw.as_object() else {
        return Err(StorageError::Invalid(
            "run-host record is not a JSON object".to_string(),
        ));
    };
    if obj.get("v").and_then(Value::as_u64) != Some(u64::from(RUN_HOST_PROTOCOL_VERSION)) {
        return Err(StorageError::Invalid(
            "run-host record has unsupported version".to_string(),
        ));
    }
    let rec: RunHostRecord = serde_json::from_value(raw)
        .map_err(|e| StorageError::Invalid(format!("invalid run-host record fields: {e}")))?;
    if rec.run_id <= 0
        || rec.pid <= 1
        || rec.host_dir.is_empty()
        || rec.spec_path.is_empty()
        || rec.spec_digest.is_empty()
        || rec.started.is_empty()
    {
        return Err(StorageError::Invalid(
            "run-host record failed invariant checks".to_string(),
        ));
    }
    Ok(rec)
}

pub fn read_run_host_record(state_dir: &Path, run_id: i64) -> Result<RunHostRecord, StorageError> {
    read_run_host_record_file(&run_host_pointer_path(state_dir, run_id))
}

pub fn read_run_host_exit(host_dir: &Path) -> Result<RunHostExitRecord, StorageError> {
    let bytes = read_private_file_strict(&run_host_exit_path(host_dir), MAX_EXIT_BYTES)?;
    let raw: Value = serde_json::from_slice(&bytes)
        .map_err(|_| StorageError::Invalid("exit.json is not valid JSON".to_string()))?;
    if raw.get("v").and_then(Value::as_u64) != Some(u64::from(RUN_HOST_PROTOCOL_VERSION)) {
        return Err(StorageError::Invalid(
            "exit.json has unsupported protocol version".to_string(),
        ));
    }
    serde_json::from_value::<RunHostExitRecord>(raw)
        .map_err(|e| StorageError::Invalid(format!("exit.json schema invalid: {e}")))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopMode {
    SafePoint,
    Hard,
}

/// Write `<hostDir>/stop.json` atomically (`0600` inside verified `0700` host dir).
pub fn write_run_host_stop(
    host_dir: &Path,
    reason: &str,
    mode: StopMode,
) -> Result<(), StorageError> {
    let payload = serde_json::json!({
        "v": RUN_HOST_PROTOCOL_VERSION,
        "mode": match mode {
            StopMode::SafePoint => "safe-point",
            StopMode::Hard => "hard",
        },
        "reason": reason,
        "at": now_iso_utc(),
    });
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|e| StorageError::Invalid(format!("serialize stop.json: {e}")))?;
    write_atomic_private_bytes(&run_host_stop_path(host_dir), &bytes)
}

/// One parsed, seq-numbered event from `events.jsonl`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunHostEventLine {
    pub v: u32,
    pub seq: u64,
    pub at: String,
    pub kind: String,
    pub raw: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EventsRead {
    pub events: Vec<RunHostEventLine>,
    pub next_byte_offset: u64,
    pub last_seq: u64,
}

/// Idempotently read newly appended complete lines from `events.jsonl` starting at `byte_offset`,
/// skipping any event with `seq <= after_seq` (exact parity with `src/run-host.ts:510-556`).
pub fn read_run_host_events(
    events_path: &Path,
    after_seq: u64,
    byte_offset: u64,
) -> Result<EventsRead, StorageError> {
    let parent = events_path.parent().ok_or_else(|| {
        StorageError::Untrusted(format!(
            "events path {} has no parent",
            events_path.display()
        ))
    })?;
    verify_private_dir(parent)?;

    let link = match std::fs::symlink_metadata(events_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(EventsRead {
                events: Vec::new(),
                next_byte_offset: byte_offset,
                last_seq: after_seq,
            });
        }
        Err(e) => {
            return Err(StorageError::Io(format!(
                "lstat {}: {e}",
                events_path.display()
            )));
        }
    };
    if link.file_type().is_symlink() || !link.is_file() {
        return Err(StorageError::Untrusted(format!(
            "events file {} is a symlink or not a regular file",
            events_path.display()
        )));
    }
    let file_len = link.len();
    let offset = if byte_offset > file_len {
        0
    } else {
        byte_offset
    };
    if file_len <= offset {
        return Ok(EventsRead {
            events: Vec::new(),
            next_byte_offset: offset,
            last_seq: after_seq,
        });
    }

    let c_path = cstring_for_path(events_path)?;
    // SAFETY: O_NOFOLLOW + O_NONBLOCK prevents symlink traversal and FIFO blocking.
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::NotFound {
            return Ok(EventsRead {
                events: Vec::new(),
                next_byte_offset: offset,
                last_seq: after_seq,
            });
        }
        return Err(StorageError::Untrusted(format!(
            "open {}: {err}",
            events_path.display()
        )));
    }
    // SAFETY: fd exclusively owned here.
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };

    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: fstat on open fd.
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(StorageError::Io(format!(
            "fstat {}: {}",
            events_path.display(),
            std::io::Error::last_os_error()
        )));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG
        || (st.st_mode & (0o077 as libc::mode_t)) != 0
        || st.st_uid != current_euid()
        || !same_file_identity(&st, &link)
    {
        return Err(StorageError::Untrusted(format!(
            "events file {} failed private ownership checks",
            events_path.display()
        )));
    }

    file.seek(SeekFrom::Start(offset))
        .map_err(|e| StorageError::Io(format!("seek {}: {e}", events_path.display())))?;
    let to_read = (file_len - offset).min(16 * 1024 * 1024);
    let mut raw_buf = Vec::with_capacity(to_read as usize);
    (&mut file)
        .take(to_read)
        .read_to_end(&mut raw_buf)
        .map_err(|e| StorageError::Io(format!("read {}: {e}", events_path.display())))?;

    let Some(last_nl) = raw_buf.iter().rposition(|&b| b == b'\n') else {
        return Ok(EventsRead {
            events: Vec::new(),
            next_byte_offset: offset,
            last_seq: after_seq,
        });
    };
    let consumed = (last_nl + 1) as u64;
    let complete = String::from_utf8_lossy(&raw_buf[..last_nl]);
    let mut events = Vec::new();
    let mut last_seq = after_seq;

    for line in complete.split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(obj) = parsed.as_object() else {
            continue;
        };
        if obj.get("v").and_then(Value::as_u64) != Some(u64::from(RUN_HOST_PROTOCOL_VERSION)) {
            continue;
        }
        let Some(seq) = obj.get("seq").and_then(Value::as_u64) else {
            continue;
        };
        if seq == 0 || seq <= after_seq || seq <= last_seq {
            continue;
        }
        let Some(kind) = obj.get("kind").and_then(Value::as_str) else {
            continue;
        };
        let at = obj
            .get("at")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        events.push(RunHostEventLine {
            v: RUN_HOST_PROTOCOL_VERSION,
            seq,
            at,
            kind: kind.to_string(),
            raw: parsed,
        });
        last_seq = seq;
    }

    Ok(EventsRead {
        events,
        next_byte_offset: offset + consumed,
        last_seq,
    })
}

/// Result of inspecting a single run's detached host on disk (`src/run-host.ts:560-606`).
#[derive(Debug, Clone, PartialEq)]
pub enum InspectedRunHost {
    Alive {
        record: Box<RunHostRecord>,
        spec: Box<RunHostSpec>,
    },
    Exited {
        record: Box<RunHostRecord>,
        spec: Box<RunHostSpec>,
        exit: Box<RunHostExitRecord>,
    },
    Crashed {
        record: Box<RunHostRecord>,
        reason: String,
    },
    UnsupportedVersion {
        record: Box<RunHostRecord>,
        message: String,
    },
    UntrustedStorage {
        reason: String,
    },
    NoHost,
}

/// Inspect `<stateDir>/run-hosts/run-<runId>.json` and its host directory fail-closed.
///
/// Crucially distinguishes `NoHost` (verified private dir + `ENOENT`) from `UntrustedStorage`
/// (symlink, public mode, wrong UID, corrupt pointer) so callers never misread storage tampering
/// or I/O failures as absence!
pub fn inspect_run_host(
    state_dir: &Path,
    run_id: i64,
    probe: &dyn ProcessProbe,
) -> InspectedRunHost {
    let root = run_hosts_root(state_dir);
    match verify_private_dir(&root) {
        Ok(_) => {}
        Err(StorageError::NotFound) => return InspectedRunHost::NoHost,
        Err(err) => {
            return InspectedRunHost::UntrustedStorage {
                reason: err.to_string(),
            };
        }
    }

    let record = match read_run_host_record(state_dir, run_id) {
        Ok(r) => r,
        Err(StorageError::NotFound) => return InspectedRunHost::NoHost,
        Err(err) => {
            return InspectedRunHost::UntrustedStorage {
                reason: err.to_string(),
            };
        }
    };

    let spec = match read_run_host_spec(Path::new(&record.spec_path)) {
        ParseSpecResult::Ok { spec, digest } => {
            if digest != record.spec_digest {
                return InspectedRunHost::Crashed {
                    record: Box::new(record),
                    reason: "Run-host spec digest does not match the recorded launch.".to_string(),
                };
            }
            spec
        }
        ParseSpecResult::UnsupportedVersion { message } => {
            return InspectedRunHost::UnsupportedVersion {
                record: Box::new(record),
                message,
            };
        }
        ParseSpecResult::Invalid { message } => {
            return InspectedRunHost::Crashed {
                record: Box::new(record),
                reason: message,
            };
        }
        ParseSpecResult::Unreadable { error } => match error {
            StorageError::Untrusted(reason) => {
                return InspectedRunHost::UntrustedStorage { reason };
            }
            other => {
                return InspectedRunHost::Crashed {
                    record: Box::new(record),
                    reason: other.to_string(),
                };
            }
        },
    };

    let host_dir = Path::new(&record.host_dir);
    if let Ok(exit) = read_run_host_exit(host_dir) {
        if exit.run_id == run_id && exit.spec_digest == record.spec_digest {
            return InspectedRunHost::Exited {
                record: Box::new(record),
                spec,
                exit: Box::new(exit),
            };
        }
    }

    if !process_gone(record.pid, &record.started, probe) {
        return InspectedRunHost::Alive {
            record: Box::new(record),
            spec,
        };
    }

    // Re-check exit.json once after observing exit to close the race between host writing
    // exit.json and terminating (`src/run-host.ts:600-604`).
    if let Ok(exit_after) = read_run_host_exit(host_dir) {
        if exit_after.run_id == run_id && exit_after.spec_digest == record.spec_digest {
            return InspectedRunHost::Exited {
                record: Box::new(record),
                spec,
                exit: Box::new(exit_after),
            };
        }
    }

    InspectedRunHost::Crashed {
        reason: format!(
            "Run host process {} exited without writing an exit record.",
            record.pid
        ),
        record: Box::new(record),
    }
}

/// List all valid `run-<id>.json` records under `<stateDir>/run-hosts/` sorted by `run_id`.
pub fn list_run_host_records(state_dir: &Path) -> Result<Vec<RunHostRecord>, StorageError> {
    let root = run_hosts_root(state_dir);
    match verify_private_dir(&root) {
        Ok(_) => {}
        Err(StorageError::NotFound) => return Ok(Vec::new()),
        Err(err) => return Err(err),
    }
    let entries = std::fs::read_dir(&root)
        .map_err(|e| StorageError::Io(format!("readdir {}: {e}", root.display())))?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(text) = name.to_str() else { continue };
        if parse_run_pointer_filename(text).is_none() {
            continue;
        }
        if let Ok(rec) = read_run_host_record_file(&entry.path()) {
            out.push(rec);
        }
    }
    out.sort_by_key(|r| r.run_id);
    Ok(out)
}

/// Parse `run-<digits>.json` to its positive run ID.
pub fn parse_run_pointer_filename(name: &str) -> Option<i64> {
    let stem = name.strip_prefix("run-")?.strip_suffix(".json")?;
    if stem.is_empty() || !stem.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let id: i64 = stem.parse().ok()?;
    (id > 0).then_some(id)
}

/// Runtime dist directories actively held by live verified run-host processes (`src/run-host.ts:624`).
pub fn live_run_host_runtimes(state_dir: &Path, probe: &dyn ProcessProbe) -> Vec<String> {
    let Ok(records) = list_run_host_records(state_dir) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut dists = Vec::new();
    for rec in records {
        if let InspectedRunHost::Alive { spec, .. } = inspect_run_host(state_dir, rec.run_id, probe)
        {
            if !spec.runtime_dist.is_empty() && seen.insert(spec.runtime_dist.clone()) {
                dists.push(spec.runtime_dist);
            }
        }
    }
    dists
}

/// Verified PIDs of live run-host processes (`src/run-host.ts:638`).
pub fn live_run_host_pids(state_dir: &Path, probe: &dyn ProcessProbe) -> Vec<u32> {
    let Ok(records) = list_run_host_records(state_dir) else {
        return Vec::new();
    };
    records
        .into_iter()
        .filter_map(|rec| match inspect_run_host(state_dir, rec.run_id, probe) {
            InspectedRunHost::Alive { record, .. } => Some(record.pid),
            _ => None,
        })
        .collect()
}

// ---- HMAC-Sealed Runner-Process Records (`src/runner-process.ts`) ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunnerProcessRole {
    Up,
    Console,
    Worker,
}

impl RunnerProcessRole {
    pub fn as_str(self) -> &'static str {
        match self {
            RunnerProcessRole::Up => "up",
            RunnerProcessRole::Console => "console",
            RunnerProcessRole::Worker => "worker",
        }
    }
}

/// Field order (`pid`, `role`, `started`) MUST match `src/runner-process.ts:151` for HMAC parity!
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerProcessEntry {
    pub pid: u32,
    pub role: RunnerProcessRole,
    pub started: String,
}

/// Canonical unsigned shape matching `JSON.stringify(plain)` in `src/runner-process.ts:56-57`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UnsignedRunnerProcessRecord<'a> {
    v: u32,
    runner: &'a str,
    host: &'a str,
    registered_at: &'a str,
    credential: &'a str,
    processes: &'a [RunnerProcessEntry],
}

/// Signed runner process record (`<stateDir>/runner-processes/<sha>.json`).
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

/// Expected active runner registration from the plane database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerHolder {
    pub name: String,
    pub host: String,
    pub registered_at: String,
    pub credential_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

fn canonical_runner_record_payload(record: &RunnerProcessRecord) -> Result<Vec<u8>, String> {
    let unsigned = UnsignedRunnerProcessRecord {
        v: record.v,
        runner: &record.runner,
        host: &record.host,
        registered_at: &record.registered_at,
        credential: &record.credential,
        processes: &record.processes,
    };
    serde_json::to_vec(&unsigned).map_err(|e| format!("serialize runner record: {e}"))
}

/// Seal a runner process record with HMAC-SHA256 using `credential_hash` (UTF-8 key),
/// byte-for-byte compatible with `src/runner-process.ts:55-58`.
pub fn seal_runner_process_record(
    record: &RunnerProcessRecord,
    credential_hash: &str,
) -> RunnerProcessRecord {
    let payload = canonical_runner_record_payload(record).unwrap_or_default();
    let sig = hex_encode(&hmac_sha256(credential_hash.as_bytes(), &payload));
    RunnerProcessRecord {
        v: record.v,
        runner: record.runner.clone(),
        host: record.host.clone(),
        registered_at: record.registered_at.clone(),
        credential: record.credential.clone(),
        processes: record.processes.clone(),
        signature: Some(sig),
    }
}

/// Strictly parse and validate a `RunnerProcessRecord` JSON value (parity with `src/runner-process.ts:138-155`).
pub fn parse_runner_process_record(raw: &Value) -> Result<RunnerProcessRecord, StorageError> {
    let Some(obj) = raw.as_object() else {
        return Err(StorageError::Invalid(
            "runner process record is not an object".to_string(),
        ));
    };
    let valid_text = |key: &str, max: usize| -> Option<String> {
        let s = obj.get(key)?.as_str()?;
        if s.is_empty() || s.len() > max || s.contains('\0') {
            return None;
        }
        Some(s.to_string())
    };
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return Err(StorageError::Invalid(
            "runner process record version must be 1".to_string(),
        ));
    }
    let Some(runner) = valid_text("runner", 512) else {
        return Err(StorageError::Invalid("invalid runner field".to_string()));
    };
    let Some(host) = valid_text("host", 512) else {
        return Err(StorageError::Invalid("invalid host field".to_string()));
    };
    let Some(registered_at) = valid_text("registeredAt", 512) else {
        return Err(StorageError::Invalid(
            "invalid registeredAt field".to_string(),
        ));
    };
    if parse_iso_timestamp_ms(&registered_at).is_none() {
        return Err(StorageError::Invalid(
            "registeredAt must be an ISO UTC timestamp".to_string(),
        ));
    }
    let Some(credential) = valid_text("credential", 64) else {
        return Err(StorageError::Invalid(
            "invalid credential field".to_string(),
        ));
    };
    let Some(list) = obj.get("processes").and_then(Value::as_array) else {
        return Err(StorageError::Invalid(
            "processes must be an array".to_string(),
        ));
    };
    if list.is_empty() || list.len() > MAX_RUNNER_PROCESSES {
        return Err(StorageError::Invalid(
            "processes count out of bounds".to_string(),
        ));
    }
    let mut processes = Vec::with_capacity(list.len());
    for item in list {
        let Some(p) = item.as_object() else {
            return Err(StorageError::Invalid(
                "process entry is not an object".to_string(),
            ));
        };
        let Some(pid_u64) = p.get("pid").and_then(Value::as_u64) else {
            return Err(StorageError::Invalid("invalid process pid".to_string()));
        };
        if pid_u64 <= 1 || pid_u64 > u64::from(i32::MAX as u32) {
            return Err(StorageError::Invalid(
                "process pid out of range".to_string(),
            ));
        }
        let role = match p.get("role").and_then(Value::as_str) {
            Some("up") => RunnerProcessRole::Up,
            Some("console") => RunnerProcessRole::Console,
            Some("worker") => RunnerProcessRole::Worker,
            _ => return Err(StorageError::Invalid("invalid process role".to_string())),
        };
        let Some(started) = p.get("started").and_then(Value::as_str) else {
            return Err(StorageError::Invalid("invalid started field".to_string()));
        };
        if started.is_empty() || started.len() > 80 || started.contains('\0') {
            return Err(StorageError::Invalid(
                "started field length/content invalid".to_string(),
            ));
        }
        // Must be a valid identity from a known provider, and NOT raw ps words
        // (matching src/runner-process.ts:150: strict ISO, proc:, or native darwin:).
        let Some(provider) = parse_identity_provider(started) else {
            return Err(StorageError::Invalid(
                "unknown process identity format".to_string(),
            ));
        };
        let allowed_wire = match provider {
            IdentityProvider::Proc => started.starts_with("proc:"),
            IdentityProvider::DarwinLibproc => started.starts_with("darwin:"),
            IdentityProvider::PsIso => parse_iso_timestamp_ms(started).is_some(),
        };
        if !allowed_wire {
            return Err(StorageError::Invalid(
                "started identity is not in canonical record format".to_string(),
            ));
        }
        processes.push(RunnerProcessEntry {
            pid: pid_u64 as u32,
            role,
            started: started.to_string(),
        });
    }
    let signature = obj
        .get("signature")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(RunnerProcessRecord {
        v: 1,
        runner,
        host,
        registered_at,
        credential,
        processes,
        signature,
    })
}

pub fn read_runner_process_record(file: &Path) -> Result<RunnerProcessRecord, StorageError> {
    let bytes = read_private_file_strict(file, MAX_RUNNER_RECORD_BYTES)?;
    let raw: Value = serde_json::from_slice(&bytes).map_err(|_| {
        StorageError::Invalid("runner process record is not valid JSON".to_string())
    })?;
    parse_runner_process_record(&raw)
}

/// Verify that `record` is authenticated for `holder` on `host` (parity with `recordStandsFor`).
pub fn record_stands_for(
    record: Option<&RunnerProcessRecord>,
    holder: &RunnerHolder,
    host: &str,
    machine: &MachineContext,
) -> Result<(), String> {
    let Some(rec) = record else {
        return Err("no readable record of its processes".to_string());
    };
    let Some(ref sig) = rec.signature else {
        return Err("its process record is not authenticated".to_string());
    };
    let payload = canonical_runner_record_payload(rec)?;
    if !verify_hmac_sha256_hex(holder.credential_hash.as_bytes(), &payload, sig) {
        return Err("its process record is not authenticated".to_string());
    }
    if rec.runner != holder.name
        || rec.host != holder.host
        || !machine.same_machine_host(&rec.host, host)
    {
        return Err("its record is for another worker or machine".to_string());
    }
    if rec.registered_at != holder.registered_at
        || rec.credential != credential_digest(&holder.credential_hash)
    {
        return Err("its record is from an earlier start".to_string());
    }
    Ok(())
}

/// Prove whether every process in an authenticated runner record has exited (`src/runner-process.ts:172-184`).
/// A missing, unsigned, forged, stale, or incomplete record NEVER proves the holder gone!
pub fn holder_proved_gone(
    record: Option<&RunnerProcessRecord>,
    holder: &RunnerHolder,
    host: &str,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
) -> HolderGoneProof {
    if let Err(why) = record_stands_for(record, holder, host, machine) {
        return HolderGoneProof::NotGone { why };
    }
    let rec = record.expect("verified Some by record_stands_for");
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
        .filter(|p| !process_gone(p.pid, &p.started, probe))
        .map(|p| p.pid.to_string())
        .collect();
    if !left.is_empty() {
        return HolderGoneProof::NotGone {
            why: format!("process {} is still running", left.join(", ")),
        };
    }
    let detail_procs: Vec<String> = rec
        .processes
        .iter()
        .map(|p| format!("{} ({})", p.pid, p.role.as_str()))
        .collect();
    HolderGoneProof::Gone {
        detail: format!(
            "{}: process {} proved gone",
            rec.runner,
            detail_procs.join(", ")
        ),
    }
}

/// Re-read the runner process record after observing exit to close the race where `up` appends a
/// child between the first read and its own exit (`src/runner-process.ts:187-195`).
pub fn recorded_holder_proved_gone(
    file: &Path,
    holder: &RunnerHolder,
    host: &str,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
) -> HolderGoneProof {
    let first = read_runner_process_record(file).ok();
    let proof = holder_proved_gone(first.as_ref(), holder, host, machine, probe);
    if !proof.is_gone() {
        return proof;
    }
    let after = read_runner_process_record(file).ok();
    if after.is_none() || after != first {
        return HolderGoneProof::NotGone {
            why: "its process record changed during the exit proof".to_string(),
        };
    }
    proof
}

// ---- Native Event-Driven File & Process Watcher (kqueue / inotify) ---------

/// Opaque handle returned when registering a watch path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct WatchHandle(pub u64);

/// Logical ownership tag attached to each OS watch registration.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WatchTargetKind {
    RunHostsRoot,
    RunHostDir { run_id: i64 },
    RunHostEventsFile { run_id: i64 },
    RunnerProcessesRoot,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchEventKind {
    PathChanged,
    PathDeletedOrRenamed,
    ProcessExited { pid: u32, run_id: i64 },
    QueueOverflow,
}

#[derive(Debug, Clone)]
pub struct WatchEvent {
    pub handle: Option<WatchHandle>,
    pub target: Option<WatchTargetKind>,
    pub path: Option<PathBuf>,
    pub file_name: Option<String>,
    pub kind: WatchEventKind,
    pub observed_at: Instant,
}

enum WatchCmd {
    AddPath {
        handle: WatchHandle,
        path: PathBuf,
        target: WatchTargetKind,
        reply: std::sync::mpsc::Sender<Result<(), String>>,
    },
    RemovePath {
        handle: WatchHandle,
    },
    WatchPid {
        pid: u32,
        run_id: i64,
        reply: std::sync::mpsc::Sender<Result<(), String>>,
    },
    UnwatchPid {
        pid: u32,
    },
    Shutdown,
}

/// Native OS watcher thread (`kqueue` on macOS, `inotify` on Linux) for `run-hosts/` and
/// `runner-processes/` records. Wakes immediately via an internal non-blocking pipe.
pub struct RunHostWatcher {
    next_id: AtomicU64,
    cmds: Arc<Mutex<VecDeque<WatchCmd>>>,
    wake_write_fd: RawFd,
    closed: AtomicBool,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl RunHostWatcher {
    pub fn spawn() -> Result<(Self, mpsc::Receiver<WatchEvent>), String> {
        let (wake_read_fd, wake_write_fd) = create_wake_pipe()?;
        let cmds: Arc<Mutex<VecDeque<WatchCmd>>> = Arc::new(Mutex::new(VecDeque::new()));
        let (tx, rx) = mpsc::channel::<WatchEvent>(1024);

        let thread_cmds = cmds.clone();
        let (init_tx, init_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        let handle = thread::Builder::new()
            .name("engine-runhost-watch".to_string())
            .spawn(move || {
                os_watch::run_loop(wake_read_fd, thread_cmds, tx, init_tx);
            })
            .map_err(|e| {
                unsafe {
                    libc::close(wake_read_fd);
                    libc::close(wake_write_fd);
                }
                format!("spawn engine-runhost-watch thread: {e}")
            })?;

        match init_rx.recv() {
            Ok(Ok(())) => Ok((
                Self {
                    next_id: AtomicU64::new(1),
                    cmds,
                    wake_write_fd,
                    closed: AtomicBool::new(false),
                    thread: Mutex::new(Some(handle)),
                },
                rx,
            )),
            Ok(Err(err)) => {
                unsafe { libc::close(wake_write_fd) };
                let _ = handle.join();
                Err(err)
            }
            Err(_) => {
                unsafe { libc::close(wake_write_fd) };
                let _ = handle.join();
                Err("watcher thread exited before initialization".to_string())
            }
        }
    }

    pub fn watch_path(
        &self,
        path: PathBuf,
        target: WatchTargetKind,
    ) -> Result<WatchHandle, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("run-host watcher is shut down".to_string());
        }
        let handle = WatchHandle(self.next_id.fetch_add(1, Ordering::Relaxed));
        let (reply_tx, reply_rx) = std::sync::mpsc::channel();
        self.push_cmd(WatchCmd::AddPath {
            handle,
            path,
            target,
            reply: reply_tx,
        })?;
        reply_rx
            .recv()
            .map_err(|_| "watcher thread dropped while adding watch".to_string())??;
        Ok(handle)
    }

    pub fn unwatch(&self, handle: WatchHandle) {
        if !self.closed.load(Ordering::Acquire) {
            let _ = self.push_cmd(WatchCmd::RemovePath { handle });
        }
    }

    /// Register a kernel process-exit notification (`EVFILT_PROC | NOTE_EXIT` on macOS).
    /// On Linux this is a no-op returning `Ok(())`; the supervisor's native `/proc` check backs it.
    pub fn watch_pid(&self, pid: u32, run_id: i64) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("run-host watcher is shut down".to_string());
        }
        let (reply_tx, reply_rx) = std::sync::mpsc::channel();
        self.push_cmd(WatchCmd::WatchPid {
            pid,
            run_id,
            reply: reply_tx,
        })?;
        reply_rx
            .recv()
            .map_err(|_| "watcher thread dropped while watching pid".to_string())?
    }

    pub fn unwatch_pid(&self, pid: u32) {
        if !self.closed.load(Ordering::Acquire) {
            let _ = self.push_cmd(WatchCmd::UnwatchPid { pid });
        }
    }

    pub fn shutdown(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.push_cmd(WatchCmd::Shutdown);
        if let Ok(mut guard) = self.thread.lock() {
            if let Some(h) = guard.take() {
                let _ = h.join();
            }
        }
        // SAFETY: wake_write_fd is owned by Self and only closed once guarded by `closed`.
        unsafe { libc::close(self.wake_write_fd) };
    }

    fn push_cmd(&self, cmd: WatchCmd) -> Result<(), String> {
        if let Ok(mut g) = self.cmds.lock() {
            g.push_back(cmd);
        } else {
            return Err("watcher command queue poisoned".to_string());
        }
        let byte: u8 = 1;
        // SAFETY: writing a single non-blocking wake byte to our internal pipe.
        unsafe {
            let _ = libc::write(self.wake_write_fd, (&byte as *const u8).cast(), 1);
        }
        Ok(())
    }
}

impl Drop for RunHostWatcher {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn create_wake_pipe() -> Result<(RawFd, RawFd), String> {
    let mut fds = [0 as RawFd; 2];
    // SAFETY: pipe writes two new fds into `fds`.
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(format!("pipe failed: {}", std::io::Error::last_os_error()));
    }
    for &fd in &fds {
        // SAFETY: configure FD_CLOEXEC and O_NONBLOCK on our newly created pipe fds.
        unsafe {
            let fd_flags = libc::fcntl(fd, libc::F_GETFD);
            if fd_flags >= 0 {
                libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC);
            }
            let fl = libc::fcntl(fd, libc::F_GETFL);
            if fl >= 0 {
                libc::fcntl(fd, libc::F_SETFL, fl | libc::O_NONBLOCK);
            }
        }
    }
    Ok((fds[0], fds[1]))
}

fn drain_pipe(fd: RawFd) {
    let mut buf = [0u8; 64];
    loop {
        // SAFETY: non-blocking read draining wake bytes from our internal pipe.
        let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
        if n <= 0 {
            break;
        }
    }
}

fn emit_nonblocking(tx: &mpsc::Sender<WatchEvent>, ev: WatchEvent) {
    if let Err(mpsc::error::TrySendError::Full(_)) = tx.try_send(ev) {
        let _ = tx.try_send(WatchEvent {
            handle: None,
            target: None,
            path: None,
            file_name: None,
            kind: WatchEventKind::QueueOverflow,
            observed_at: Instant::now(),
        });
    }
}

#[cfg(target_os = "macos")]
mod os_watch {
    use super::*;

    struct VnodeEntry {
        fd: RawFd,
        path: PathBuf,
        target: WatchTargetKind,
    }

    pub fn run_loop(
        wake_read_fd: RawFd,
        cmds: Arc<Mutex<VecDeque<WatchCmd>>>,
        tx: mpsc::Sender<WatchEvent>,
        init_tx: std::sync::mpsc::Sender<Result<(), String>>,
    ) {
        // SAFETY: create a kqueue descriptor.
        let kq = unsafe { libc::kqueue() };
        if kq < 0 {
            let err = format!("kqueue failed: {}", std::io::Error::last_os_error());
            unsafe { libc::close(wake_read_fd) };
            let _ = init_tx.send(Err(err));
            return;
        }
        // SAFETY: mark kq FD_CLOEXEC so children never inherit it.
        unsafe {
            let flags = libc::fcntl(kq, libc::F_GETFD);
            if flags >= 0 {
                libc::fcntl(kq, libc::F_SETFD, flags | libc::FD_CLOEXEC);
            }
        }

        // Register wake pipe on EVFILT_READ.
        let wake_change = libc::kevent {
            ident: wake_read_fd as libc::uintptr_t,
            filter: libc::EVFILT_READ,
            flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_CLEAR,
            fflags: 0,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        // SAFETY: registering wake_read_fd with valid kq.
        let reg = unsafe {
            libc::kevent(
                kq,
                &wake_change,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        };
        if reg < 0 {
            let err = format!(
                "kqueue register wake pipe failed: {}",
                std::io::Error::last_os_error()
            );
            unsafe {
                libc::close(kq);
                libc::close(wake_read_fd);
            }
            let _ = init_tx.send(Err(err));
            return;
        }

        let _ = init_tx.send(Ok(()));

        let mut by_handle: HashMap<WatchHandle, VnodeEntry> = HashMap::new();
        let mut by_fd: HashMap<RawFd, WatchHandle> = HashMap::new();
        let mut watched_pids: HashMap<u32, i64> = HashMap::new();
        let mut events: [libc::kevent; 64] = unsafe { std::mem::zeroed() };
        let mut running = true;

        while running {
            // SAFETY: kevent blocks cleanly until an OS notification or wake byte arrives.
            let n = unsafe {
                libc::kevent(
                    kq,
                    std::ptr::null(),
                    0,
                    events.as_mut_ptr(),
                    events.len() as libc::c_int,
                    std::ptr::null(),
                )
            };
            if n < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            let observed_at = Instant::now();
            let mut wake_seen = false;

            for ev in &events[..(n as usize)] {
                if ev.filter == libc::EVFILT_READ && ev.ident == wake_read_fd as libc::uintptr_t {
                    wake_seen = true;
                    continue;
                }
                if ev.filter == libc::EVFILT_PROC {
                    let pid = ev.ident as u32;
                    let run_id = watched_pids
                        .remove(&pid)
                        .unwrap_or(ev.udata as usize as i64);
                    emit_nonblocking(
                        &tx,
                        WatchEvent {
                            handle: None,
                            target: None,
                            path: None,
                            file_name: None,
                            kind: WatchEventKind::ProcessExited { pid, run_id },
                            observed_at,
                        },
                    );
                    continue;
                }
                if ev.filter == libc::EVFILT_VNODE {
                    let fd = ev.ident as RawFd;
                    let Some(&handle) = by_fd.get(&fd) else {
                        continue;
                    };
                    let deleted = (ev.fflags
                        & (libc::NOTE_DELETE | libc::NOTE_RENAME | libc::NOTE_REVOKE))
                        != 0;
                    if let Some(entry) = by_handle.get(&handle) {
                        emit_nonblocking(
                            &tx,
                            WatchEvent {
                                handle: Some(handle),
                                target: Some(entry.target.clone()),
                                path: Some(entry.path.clone()),
                                file_name: None,
                                kind: if deleted {
                                    WatchEventKind::PathDeletedOrRenamed
                                } else {
                                    WatchEventKind::PathChanged
                                },
                                observed_at,
                            },
                        );
                    }
                    if deleted {
                        if let Some(removed) = by_handle.remove(&handle) {
                            by_fd.remove(&removed.fd);
                            // Closing the FD automatically removes its vnode knote from kq.
                            unsafe { libc::close(removed.fd) };
                        }
                    }
                }
            }

            if wake_seen {
                drain_pipe(wake_read_fd);
                loop {
                    let next = cmds.lock().ok().and_then(|mut g| g.pop_front());
                    let Some(cmd) = next else { break };
                    match cmd {
                        WatchCmd::Shutdown => {
                            running = false;
                            break;
                        }
                        WatchCmd::AddPath {
                            handle,
                            path,
                            target,
                            reply,
                        } => {
                            let res = register_vnode(
                                kq,
                                handle,
                                path,
                                target,
                                &mut by_handle,
                                &mut by_fd,
                            );
                            let _ = reply.send(res);
                        }
                        WatchCmd::RemovePath { handle } => {
                            if let Some(removed) = by_handle.remove(&handle) {
                                by_fd.remove(&removed.fd);
                                unsafe { libc::close(removed.fd) };
                            }
                        }
                        WatchCmd::WatchPid { pid, run_id, reply } => {
                            let res = register_pid(kq, pid, run_id, &mut watched_pids, &tx);
                            let _ = reply.send(res);
                        }
                        WatchCmd::UnwatchPid { pid } => {
                            if watched_pids.remove(&pid).is_some() {
                                let del = libc::kevent {
                                    ident: pid as libc::uintptr_t,
                                    filter: libc::EVFILT_PROC,
                                    flags: libc::EV_DELETE,
                                    fflags: 0,
                                    data: 0,
                                    udata: std::ptr::null_mut(),
                                };
                                unsafe {
                                    let _ = libc::kevent(
                                        kq,
                                        &del,
                                        1,
                                        std::ptr::null_mut(),
                                        0,
                                        std::ptr::null(),
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }

        for (_, entry) in by_handle.drain() {
            unsafe { libc::close(entry.fd) };
        }
        unsafe {
            libc::close(kq);
            libc::close(wake_read_fd);
        }
    }

    fn register_vnode(
        kq: RawFd,
        handle: WatchHandle,
        path: PathBuf,
        target: WatchTargetKind,
        by_handle: &mut HashMap<WatchHandle, VnodeEntry>,
        by_fd: &mut HashMap<RawFd, WatchHandle>,
    ) -> Result<(), String> {
        let c_path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| "watch path contains NUL".to_string())?;
        // O_EVTONLY opens files and directories solely for kqueue notifications without
        // blocking unmount; O_NOFOLLOW refuses symlinks.
        // SAFETY: c_path is NUL-terminated.
        let fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                libc::O_EVTONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(format!(
                "open O_EVTONLY {}: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let change = libc::kevent {
            ident: fd as libc::uintptr_t,
            filter: libc::EVFILT_VNODE,
            flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_CLEAR,
            fflags: libc::NOTE_WRITE
                | libc::NOTE_EXTEND
                | libc::NOTE_ATTRIB
                | libc::NOTE_LINK
                | libc::NOTE_DELETE
                | libc::NOTE_RENAME
                | libc::NOTE_REVOKE,
            data: 0,
            udata: handle.0 as usize as *mut libc::c_void,
        };
        // SAFETY: registering a freshly opened valid vnode FD with kq.
        let rc = unsafe { libc::kevent(kq, &change, 1, std::ptr::null_mut(), 0, std::ptr::null()) };
        if rc < 0 {
            let err = std::io::Error::last_os_error();
            unsafe { libc::close(fd) };
            return Err(format!("kevent EVFILT_VNODE {}: {err}", path.display()));
        }
        by_fd.insert(fd, handle);
        by_handle.insert(handle, VnodeEntry { fd, path, target });
        Ok(())
    }

    fn register_pid(
        kq: RawFd,
        pid: u32,
        run_id: i64,
        watched_pids: &mut HashMap<u32, i64>,
        tx: &mpsc::Sender<WatchEvent>,
    ) -> Result<(), String> {
        if pid <= 1 || pid > i32::MAX as u32 {
            return Err(format!("invalid pid {pid} for EVFILT_PROC"));
        }
        let change = libc::kevent {
            ident: pid as libc::uintptr_t,
            filter: libc::EVFILT_PROC,
            flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_ONESHOT,
            fflags: libc::NOTE_EXIT,
            data: 0,
            udata: run_id as usize as *mut libc::c_void,
        };
        // SAFETY: registering EVFILT_PROC NOTE_EXIT on a validated pid.
        let rc = unsafe { libc::kevent(kq, &change, 1, std::ptr::null_mut(), 0, std::ptr::null()) };
        if rc < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ESRCH) {
                // Process already exited before registration: emit immediately so nothing is missed!
                emit_nonblocking(
                    tx,
                    WatchEvent {
                        handle: None,
                        target: None,
                        path: None,
                        file_name: None,
                        kind: WatchEventKind::ProcessExited { pid, run_id },
                        observed_at: Instant::now(),
                    },
                );
                return Ok(());
            }
            return Err(format!("kevent EVFILT_PROC pid {pid}: {err}"));
        }
        watched_pids.insert(pid, run_id);
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod os_watch {
    use super::*;

    struct InotifyEntry {
        wd: libc::c_int,
        path: PathBuf,
        target: WatchTargetKind,
    }

    pub fn run_loop(
        wake_read_fd: RawFd,
        cmds: Arc<Mutex<VecDeque<WatchCmd>>>,
        tx: mpsc::Sender<WatchEvent>,
        init_tx: std::sync::mpsc::Sender<Result<(), String>>,
    ) {
        // SAFETY: create non-blocking CLOEXEC inotify instance.
        let inotify_fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        if inotify_fd < 0 {
            let err = format!("inotify_init1 failed: {}", std::io::Error::last_os_error());
            unsafe { libc::close(wake_read_fd) };
            let _ = init_tx.send(Err(err));
            return;
        }
        let _ = init_tx.send(Ok(()));

        let mut by_handle: HashMap<WatchHandle, InotifyEntry> = HashMap::new();
        let mut by_wd: HashMap<libc::c_int, Vec<WatchHandle>> = HashMap::new();
        let mut buf = [0u8; 8192];
        let mut running = true;

        while running {
            let mut pfds = [
                libc::pollfd {
                    fd: inotify_fd,
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: wake_read_fd,
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            // SAFETY: poll waits on two valid descriptors with infinite timeout (-1).
            let rc = unsafe { libc::poll(pfds.as_mut_ptr(), pfds.len() as libc::nfds_t, -1) };
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            let observed_at = Instant::now();

            if (pfds[0].revents & libc::POLLIN) != 0 {
                loop {
                    // SAFETY: non-blocking read from inotify_fd into aligned stack buffer.
                    let n = unsafe { libc::read(inotify_fd, buf.as_mut_ptr().cast(), buf.len()) };
                    if n <= 0 {
                        break;
                    }
                    let total = n as usize;
                    let mut offset = 0usize;
                    let header_size = std::mem::size_of::<libc::inotify_event>();
                    while offset + header_size <= total {
                        // SAFETY: reading unaligned POD struct within bounds of `buf[..total]`.
                        let ev = unsafe {
                            std::ptr::read_unaligned(
                                buf.as_ptr().add(offset).cast::<libc::inotify_event>(),
                            )
                        };
                        offset += header_size;
                        let name_len = ev.len as usize;
                        let file_name = if name_len > 0 && offset + name_len <= total {
                            let slice = &buf[offset..offset + name_len];
                            let nul = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
                            if nul > 0 {
                                Some(String::from_utf8_lossy(&slice[..nul]).into_owned())
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                        offset = offset.saturating_add(name_len);

                        if (ev.mask & libc::IN_Q_OVERFLOW) != 0 {
                            emit_nonblocking(
                                &tx,
                                WatchEvent {
                                    handle: None,
                                    target: None,
                                    path: None,
                                    file_name: None,
                                    kind: WatchEventKind::QueueOverflow,
                                    observed_at,
                                },
                            );
                            continue;
                        }
                        let removed_self = (ev.mask
                            & (libc::IN_DELETE_SELF | libc::IN_MOVE_SELF | libc::IN_IGNORED))
                            != 0;
                        let handles = by_wd.get(&ev.wd).cloned().unwrap_or_default();
                        for h in &handles {
                            if let Some(entry) = by_handle.get(h) {
                                emit_nonblocking(
                                    &tx,
                                    WatchEvent {
                                        handle: Some(*h),
                                        target: Some(entry.target.clone()),
                                        path: Some(entry.path.clone()),
                                        file_name: file_name.clone(),
                                        kind: if removed_self {
                                            WatchEventKind::PathDeletedOrRenamed
                                        } else {
                                            WatchEventKind::PathChanged
                                        },
                                        observed_at,
                                    },
                                );
                            }
                        }
                        if (ev.mask & libc::IN_IGNORED) != 0 {
                            if let Some(dead_handles) = by_wd.remove(&ev.wd) {
                                for h in dead_handles {
                                    by_handle.remove(&h);
                                }
                            }
                        }
                    }
                }
            }

            if (pfds[1].revents & libc::POLLIN) != 0 {
                drain_pipe(wake_read_fd);
                loop {
                    let next = cmds.lock().ok().and_then(|mut g| g.pop_front());
                    let Some(cmd) = next else { break };
                    match cmd {
                        WatchCmd::Shutdown => {
                            running = false;
                            break;
                        }
                        WatchCmd::AddPath {
                            handle,
                            path,
                            target,
                            reply,
                        } => {
                            let res = register_inotify(
                                inotify_fd,
                                handle,
                                path,
                                target,
                                &mut by_handle,
                                &mut by_wd,
                            );
                            let _ = reply.send(res);
                        }
                        WatchCmd::RemovePath { handle } => {
                            if let Some(removed) = by_handle.remove(&handle) {
                                if let Some(list) = by_wd.get_mut(&removed.wd) {
                                    list.retain(|&h| h != handle);
                                    if list.is_empty() {
                                        by_wd.remove(&removed.wd);
                                        unsafe {
                                            let _ = libc::inotify_rm_watch(inotify_fd, removed.wd);
                                        }
                                    }
                                }
                            }
                        }
                        WatchCmd::WatchPid { reply, .. } => {
                            // On Linux, inotify covers host dir/events/exit and native /proc covers crash detection.
                            let _ = reply.send(Ok(()));
                        }
                        WatchCmd::UnwatchPid { .. } => {}
                    }
                }
            }
        }

        unsafe {
            libc::close(inotify_fd);
            libc::close(wake_read_fd);
        }
    }

    fn register_inotify(
        inotify_fd: RawFd,
        handle: WatchHandle,
        path: PathBuf,
        target: WatchTargetKind,
        by_handle: &mut HashMap<WatchHandle, InotifyEntry>,
        by_wd: &mut HashMap<libc::c_int, Vec<WatchHandle>>,
    ) -> Result<(), String> {
        let c_path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| "watch path contains NUL".to_string())?;
        let mask = libc::IN_CREATE
            | libc::IN_MODIFY
            | libc::IN_MOVED_TO
            | libc::IN_MOVED_FROM
            | libc::IN_DELETE
            | libc::IN_CLOSE_WRITE
            | libc::IN_ATTRIB
            | libc::IN_DELETE_SELF
            | libc::IN_MOVE_SELF
            | libc::IN_DONT_FOLLOW;
        // SAFETY: valid inotify fd and NUL-terminated path; IN_DONT_FOLLOW refuses symlinks.
        let wd = unsafe { libc::inotify_add_watch(inotify_fd, c_path.as_ptr(), mask) };
        if wd < 0 {
            return Err(format!(
                "inotify_add_watch {}: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        by_wd.entry(wd).or_default().push(handle);
        by_handle.insert(handle, InotifyEntry { wd, path, target });
        Ok(())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod os_watch {
    use super::*;
    pub fn run_loop(
        wake_read_fd: RawFd,
        _cmds: Arc<Mutex<VecDeque<WatchCmd>>>,
        _tx: mpsc::Sender<WatchEvent>,
        init_tx: std::sync::mpsc::Sender<Result<(), String>>,
    ) {
        unsafe { libc::close(wake_read_fd) };
        let _ = init_tx.send(Err(
            "native run-host watcher is only supported on macOS and Linux".to_string(),
        ));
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

    fn write_mode_600(path: &Path, text: &str) {
        std::fs::write(path, text).expect("write");
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).expect("chmod 600");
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

    #[test]
    fn runner_process_hmac_and_pid_reuse_proof_match_ts_contract() {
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

        // Cross-language golden HMAC parity with Node `src/runner-process.ts` `sealRunnerProcessRecord`!
        assert_eq!(
            credential_digest(&holder.credential_hash),
            "77751caa1ca2fd7013be814c0d919936"
        );
        assert_eq!(
            rec.signature.as_deref(),
            Some("e2182b6f1a5c1d15afdacf92738b18d57e265cd5efa10c94f43e365b863ad958")
        );

        // Missing record -> NEVER proves gone!
        let empty_probe = FakeProbe::new(Some(BOOT_A));
        assert!(!holder_proved_gone(None, &holder, "here", &machine, &empty_probe).is_gone());

        // Unsigned / forged record -> NEVER proves gone!
        let mut unsigned = rec.clone();
        unsigned.signature = None;
        assert!(
            !holder_proved_gone(Some(&unsigned), &holder, "here", &machine, &empty_probe).is_gone()
        );
        let mut forged = rec.clone();
        forged.processes[0].pid = 9999;
        assert!(
            !holder_proved_gone(Some(&forged), &holder, "here", &machine, &empty_probe).is_gone()
        );

        // All processes exited (ESRCH) -> Gone!
        assert!(holder_proved_gone(Some(&rec), &holder, "here", &machine, &empty_probe).is_gone());

        // PID reused by processes started later -> Gone!
        let reused_probe = FakeProbe::new(Some(BOOT_A));
        reused_probe.set_alive(4200, IdentityProvider::PsIso, "2026-10-29T13:00:00.000Z");
        reused_probe.set_alive(4201, IdentityProvider::PsIso, "2026-10-29T13:00:01.000Z");
        assert!(holder_proved_gone(Some(&rec), &holder, "here", &machine, &reused_probe).is_gone());

        // One process still alive with matching start time -> NotGone!
        let alive_probe = FakeProbe::new(Some(BOOT_A));
        alive_probe.set_alive(4201, IdentityProvider::PsIso, "2026-10-29T12:00:01.000Z");
        assert!(!holder_proved_gone(Some(&rec), &holder, "here", &machine, &alive_probe).is_gone());

        // Present process whose start cannot be read (EPERM / unreadable) -> NotGone!
        let eperm_probe = FakeProbe::new(Some(BOOT_A));
        eperm_probe.set_existence(4200, crate::liveness::ProcessExistence::Present);
        assert!(!holder_proved_gone(Some(&rec), &holder, "here", &machine, &eperm_probe).is_gone());

        // Record without an `up` process -> NotGone!
        let no_up = make_signed_runner_record(
            &holder,
            vec![RunnerProcessEntry {
                pid: 4201,
                role: RunnerProcessRole::Worker,
                started: "2026-10-29T12:00:01.000Z".to_string(),
            }],
        );
        assert!(
            !holder_proved_gone(Some(&no_up), &holder, "here", &machine, &empty_probe).is_gone()
        );
    }

    #[test]
    fn untrusted_symlink_or_world_readable_storage_is_rejected_not_treated_as_absent() {
        let state_dir = scratch_private_dir("untrusted");
        let probe = FakeProbe::new(Some(BOOT_A));

        // 1. World-readable run-hosts folder -> UntrustedStorage (NEVER NoHost!).
        let root = run_hosts_root(&state_dir);
        std::fs::create_dir(&root).expect("mkdir run-hosts");
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).expect("chmod 755");
        assert!(matches!(
            inspect_run_host(&state_dir, 1, &probe),
            InspectedRunHost::UntrustedStorage { .. }
        ));

        // 2. Symlinked run-hosts folder -> UntrustedStorage.
        std::fs::remove_dir_all(&root).expect("rm");
        let target = scratch_private_dir("target");
        std::os::unix::fs::symlink(&target, &root).expect("symlink");
        assert!(matches!(
            inspect_run_host(&state_dir, 1, &probe),
            InspectedRunHost::UntrustedStorage { .. }
        ));

        // 3. Valid 0700 folder with missing run-1.json -> NoHost.
        std::fs::remove_file(&root).expect("unlink");
        std::fs::create_dir(&root).expect("mkdir");
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).expect("chmod 700");
        assert_eq!(
            inspect_run_host(&state_dir, 1, &probe),
            InspectedRunHost::NoHost
        );

        // 4. World-readable run-1.json -> UntrustedStorage (NOT NoHost!).
        let ptr = run_host_pointer_path(&state_dir, 1);
        std::fs::write(&ptr, "{}").expect("write");
        std::fs::set_permissions(&ptr, std::fs::Permissions::from_mode(0o644)).expect("chmod 644");
        assert!(matches!(
            inspect_run_host(&state_dir, 1, &probe),
            InspectedRunHost::UntrustedStorage { .. }
        ));

        let _ = std::fs::remove_dir_all(&state_dir);
        let _ = std::fs::remove_dir_all(&target);
    }

    #[test]
    fn events_jsonl_reader_is_idempotent_and_ignores_partial_trailing_lines() {
        let dir = scratch_private_dir("events");
        let events_path = run_host_events_path(&dir);
        let l1 = r#"{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"host-started","hostPid":4200,"hostStarted":"2026-12-08T00:00:00.000Z"}"#;
        let l2 = r#"{"v":1,"seq":2,"at":"2026-12-08T00:00:02.000Z","kind":"session","sessionId":"sess-1"}"#;
        let partial =
            r#"{"v":1,"seq":3,"at":"2026-12-08T00:00:03.000Z","kind":"stdout","data":"half"#;
        write_mode_600(&events_path, &format!("{l1}\n{l2}\n{partial}"));

        let first = read_run_host_events(&events_path, 0, 0).expect("read first");
        assert_eq!(
            first.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert_eq!(first.last_seq, 2);
        // Offset stopped at end of l2\n, not inside partial!
        assert_eq!(first.next_byte_offset, (l1.len() + 1 + l2.len() + 1) as u64);

        // Replay from byte 0 with after_seq=2 yields zero duplicates.
        let replay = read_run_host_events(&events_path, 2, 0).expect("replay");
        assert!(replay.events.is_empty());
        assert_eq!(replay.last_seq, 2);

        // Complete line 3 and read from previous byte offset.
        let l3 =
            r#"{"v":1,"seq":3,"at":"2026-12-08T00:00:03.000Z","kind":"stdout","data":"half-done"}"#;
        write_mode_600(&events_path, &format!("{l1}\n{l2}\n{l3}\n"));
        let second = read_run_host_events(&events_path, first.last_seq, first.next_byte_offset)
            .expect("read second");
        assert_eq!(
            second.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![3]
        );
        assert_eq!(second.last_seq, 3);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn native_kqueue_or_inotify_watcher_notifies_on_file_append_rename_and_pid_exit() {
        let dir = scratch_private_dir("watch");
        let events_path = run_host_events_path(&dir);
        write_mode_600(&events_path, "");

        let (watcher, mut rx) = RunHostWatcher::spawn().expect("spawn watcher");
        let dir_h = watcher
            .watch_path(dir.clone(), WatchTargetKind::RunHostDir { run_id: 77 })
            .expect("watch dir");
        let file_h = watcher
            .watch_path(
                events_path.clone(),
                WatchTargetKind::RunHostEventsFile { run_id: 77 },
            )
            .expect("watch events file");

        // 1. Append to events.jsonl -> watcher fires immediately (no polling!).
        {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&events_path)
                .expect("open append");
            writeln!(
                f,
                r#"{{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"session","sessionId":"s-77"}}"#
            )
            .expect("append");
        }
        let ev = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("append event timeout")
            .expect("channel open");
        assert_eq!(ev.kind, WatchEventKind::PathChanged);

        // 2. Atomic write of exit.json inside host dir -> directory watch fires!
        write_atomic_private_bytes(&run_host_exit_path(&dir), b"{\"v\":1}\n")
            .expect("write exit.json");
        let mut saw_dir = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(e)) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
                if matches!(e.target, Some(WatchTargetKind::RunHostDir { run_id: 77 })) {
                    saw_dir = true;
                    break;
                }
            }
        }
        assert!(
            saw_dir,
            "expected directory notification for atomic exit.json rename"
        );

        // 3. On macOS, EVFILT_PROC NOTE_EXIT wakes immediately when a watched child exits.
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
            watcher.watch_pid(cpid, 77).expect("watch pid");
            let _ = child.kill();
            let _ = child.wait();
            let mut saw_exit = false;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while tokio::time::Instant::now() < deadline {
                if let Ok(Some(e)) =
                    tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
                {
                    if e.kind
                        == (WatchEventKind::ProcessExited {
                            pid: cpid,
                            run_id: 77,
                        })
                    {
                        saw_exit = true;
                        break;
                    }
                }
            }
            assert!(saw_exit, "expected kqueue EVFILT_PROC NOTE_EXIT for child");
        }

        watcher.unwatch(file_h);
        watcher.unwatch(dir_h);
        watcher.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recorded_holder_proved_gone_fails_closed_if_record_changes_during_exit_proof() {
        let dir = scratch_private_dir("toctou");
        let db_file = dir.join("orders.db");
        std::fs::write(&db_file, "").expect("touch db");
        let rp_dir = dir.join(RUNNER_PROCESS_DIR);
        std::fs::create_dir(&rp_dir).expect("mkdir runner-processes");
        std::fs::set_permissions(&rp_dir, std::fs::Permissions::from_mode(0o700))
            .expect("chmod 700");

        // Symlinked DB alias resolves to the exact same real runner-processes file.
        let alias = dir.join("alias.db");
        std::os::unix::fs::symlink(&db_file, &alias).expect("symlink db");
        let file = runner_process_file(&db_file, "w-1").expect("rp file");
        assert_eq!(
            runner_process_file(&alias, "w-1").expect("alias rp file"),
            file
        );

        let holder = make_holder();
        let machine = make_machine();
        let rec1 = make_signed_runner_record(
            &holder,
            vec![RunnerProcessEntry {
                pid: 4200,
                role: RunnerProcessRole::Up,
                started: "2026-10-29T11:59:59.000Z".to_string(),
            }],
        );
        let rec2 = make_signed_runner_record(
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
        write_atomic_private_bytes(&file, &serde_json::to_vec(&rec1).unwrap()).expect("write rec1");

        // Probe that rewrites the runner-process file mid-check (simulating `up` registering a child).
        struct MutatingProbe {
            file: PathBuf,
            next_bytes: Vec<u8>,
        }
        impl ProcessProbe for MutatingProbe {
            fn exists(&self, _pid: u32) -> crate::liveness::ProcessExistence {
                let _ = write_atomic_private_bytes(&self.file, &self.next_bytes);
                crate::liveness::ProcessExistence::Absent
            }
            fn pgid_exists(&self, _pgid: u32) -> crate::liveness::ProcessExistence {
                crate::liveness::ProcessExistence::Absent
            }
            fn identity(&self, _pid: u32, _provider: Option<IdentityProvider>) -> Option<String> {
                None
            }
            fn inspect(&self, _pid: u32) -> Option<crate::liveness::ProcessInfo> {
                None
            }
            fn cwd(&self, _pid: u32) -> Option<PathBuf> {
                None
            }
            fn boot_id(&self) -> Option<String> {
                Some(BOOT_A.to_string())
            }
            fn census(&self) -> Result<Vec<crate::liveness::ProcessInfo>, String> {
                Ok(vec![])
            }
        }

        let racing = MutatingProbe {
            file: file.clone(),
            next_bytes: serde_json::to_vec(&rec2).unwrap(),
        };
        let res = recorded_holder_proved_gone(&file, &holder, "here", &machine, &racing);
        assert!(!res.is_gone());
        assert!(matches!(
            res,
            HolderGoneProof::NotGone { ref why } if why.contains("changed during the exit proof")
        ));

        // Once stable and all processes exited -> Gone.
        let empty = FakeProbe::new(Some(BOOT_A));
        assert!(recorded_holder_proved_gone(&file, &holder, "here", &machine, &empty).is_gone());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspect_run_host_handles_unsupported_version_digest_mismatch_and_exit_race() {
        let state_dir = scratch_private_dir("inspect");
        let root = run_hosts_root(&state_dir);
        std::fs::create_dir(&root).expect("mkdir run-hosts");
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).expect("chmod 700");

        let host_dir = root.join("run-55-11112222");
        std::fs::create_dir(&host_dir).expect("mkdir host");
        std::fs::set_permissions(&host_dir, std::fs::Permissions::from_mode(0o700))
            .expect("chmod 700");
        let spec_path = run_host_spec_path(&host_dir);

        // 1. Unsupported protocol version -> UnsupportedVersion.
        let bad_spec = serde_json::json!({
            "v": 99,
            "runId": 55,
            "runtimeDist": "/tmp/dist",
            "hostDir": host_dir.display().to_string(),
            "transport": "plain",
            "file": "/bin/echo",
            "args": [],
            "env": {},
            "secretEnv": [],
            "owner": "run-55",
        });
        write_atomic_private_bytes(&spec_path, &serde_json::to_vec(&bad_spec).unwrap()).unwrap();
        let rec = serde_json::json!({
            "v": 1,
            "runId": 55,
            "hostDir": host_dir.display().to_string(),
            "specPath": spec_path.display().to_string(),
            "specDigest": "0".repeat(64),
            "runtimeDist": "/tmp/dist",
            "pid": 4500,
            "started": "2026-12-08T00:00:00.000Z",
        });
        write_atomic_private_bytes(
            &run_host_pointer_path(&state_dir, 55),
            &serde_json::to_vec(&rec).unwrap(),
        )
        .unwrap();
        let probe = FakeProbe::new(Some(BOOT_A));
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &probe),
            InspectedRunHost::UnsupportedVersion { .. }
        ));

        // 2. Valid spec v1, wrong specDigest -> Crashed.
        let good_spec = serde_json::json!({
            "v": 1,
            "runId": 55,
            "runtimeDist": "/tmp/dist-live",
            "hostDir": host_dir.display().to_string(),
            "transport": "plain",
            "file": "/bin/echo",
            "args": [],
            "env": {},
            "secretEnv": [],
            "owner": "run-55",
        });
        let good_bytes = serde_json::to_vec(&good_spec).unwrap();
        write_atomic_private_bytes(&spec_path, &good_bytes).unwrap();
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &probe),
            InspectedRunHost::Crashed { ref reason, .. } if reason.contains("digest")
        ));

        // 3. Matching digest + live process -> Alive + listed in live_run_host_runtimes / pids!
        let digest = sha256_hex(&good_bytes);
        let rec_ok = serde_json::json!({
            "v": 1,
            "runId": 55,
            "hostDir": host_dir.display().to_string(),
            "specPath": spec_path.display().to_string(),
            "specDigest": digest,
            "runtimeDist": "/tmp/dist-live",
            "pid": 4500,
            "started": "2026-12-08T00:00:00.000Z",
        });
        write_atomic_private_bytes(
            &run_host_pointer_path(&state_dir, 55),
            &serde_json::to_vec(&rec_ok).unwrap(),
        )
        .unwrap();
        probe.set_alive(4500, IdentityProvider::PsIso, "2026-12-08T00:00:00.000Z");
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &probe),
            InspectedRunHost::Alive { .. }
        ));
        assert_eq!(
            live_run_host_runtimes(&state_dir, &probe),
            vec!["/tmp/dist-live"]
        );
        assert_eq!(live_run_host_pids(&state_dir, &probe), vec![4500]);

        // 4. Exit race: exit.json written right as process probe observes ESRCH -> Exited (NOT Crashed!).
        let exit_payload = serde_json::to_vec(&serde_json::json!({
            "v": 1,
            "runId": 55,
            "hostPid": 4500,
            "hostStarted": "2026-12-08T00:00:00.000Z",
            "specDigest": digest,
            "code": 0,
            "timedOut": false,
            "notFound": false,
            "stopped": false,
            "stoppedByPlane": false,
            "stdout": "ok",
            "stderr": "",
            "sessionId": null,
            "lastSeq": 1,
            "egressCounts": null,
            "finishedAt": "2026-12-08T00:00:05.000Z",
            "error": null,
        }))
        .unwrap();

        struct WriteExitOnExitProbe {
            exit_path: PathBuf,
            payload: Vec<u8>,
        }
        impl ProcessProbe for WriteExitOnExitProbe {
            fn exists(&self, _pid: u32) -> crate::liveness::ProcessExistence {
                let _ = write_atomic_private_bytes(&self.exit_path, &self.payload);
                crate::liveness::ProcessExistence::Absent
            }
            fn pgid_exists(&self, _pgid: u32) -> crate::liveness::ProcessExistence {
                crate::liveness::ProcessExistence::Absent
            }
            fn identity(&self, _pid: u32, _provider: Option<IdentityProvider>) -> Option<String> {
                None
            }
            fn inspect(&self, _pid: u32) -> Option<crate::liveness::ProcessInfo> {
                None
            }
            fn cwd(&self, _pid: u32) -> Option<PathBuf> {
                None
            }
            fn boot_id(&self) -> Option<String> {
                Some(BOOT_A.to_string())
            }
            fn census(&self) -> Result<Vec<crate::liveness::ProcessInfo>, String> {
                Ok(vec![])
            }
        }
        let race_probe = WriteExitOnExitProbe {
            exit_path: run_host_exit_path(&host_dir),
            payload: exit_payload,
        };
        assert!(matches!(
            inspect_run_host(&state_dir, 55, &race_probe),
            InspectedRunHost::Exited { .. }
        ));

        let _ = std::fs::remove_dir_all(&state_dir);
    }
}
