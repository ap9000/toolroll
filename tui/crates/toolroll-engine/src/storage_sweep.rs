//! Native storage sweep (replacing `src/storage-sweep-child.ts` and core sweep walks in
//! `src/storage-sweep.ts`, `src/storage-sweep-process.ts`, and `src/storage-sweep-schedule.ts`).
//!
//! - Disk walks run on a thread with thread-scoped background I/O policy (`IOPOL_SCOPE_THREAD`
//!   on macOS), while SQLite commits go through normal-priority `EngineDb` P2 writes —
//!   eliminating the `taskpolicy -B` priority-inversion hack completely!
//! - Uses native OS process enumeration (`libproc` on macOS, `/proc` on Linux) — zero `/bin/ps`
//!   or `lsof` spawns!

use crate::backup::{iso_from_ms, parse_iso_ms, resolve_lexical};
use crate::checkout_cleanup::{
    checkout_disk_bytes, clean_checkouts_conn, clean_finished_once_conn, finished_once_done_conn,
    finished_once_owed_conn, list_worktrees_conn,
};
use crate::db::{EngineDb, WritePriority};
use crate::liveness::{
    check_worktree_occupancy, proven_dead_by_boot_change, MachineContext, NativeProcessProbe,
    ProcessExistence, ProcessProbe,
};
use crate::retention::{
    bytes_words, prune_check_history_conn, prune_check_history_engine, CHECK_HISTORY_PRUNE_BATCH,
    DAY_MS,
};
use crate::worktree_pool::{PoolContext, SqliteWorktreeStore};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, UNIX_EPOCH};

pub const SWEEP_CURSOR: &str = "storage-sweep";
pub const SWEEP_EVERY_MS: i64 = DAY_MS;
pub const SWEEP_CHECK_MS: i64 = 15 * 60_000;
pub const RETRY_MS: i64 = 60 * 60_000;
pub const SWEEP_FORCE_MS: i64 = 48 * 3_600_000;
pub const SWEEP_KEEP: usize = 30;
pub const TEMP_MAX: usize = 20_000;
pub const ITEMS_MAX: usize = 20;
pub const SHARED_UNUSED_MS: i64 = 7 * DAY_MS;
const PARTIAL_STALE_MS: i64 = DAY_MS;
const UNFINISHED_STAGE_KEEP_MS: i64 = 7 * DAY_MS;
const BIRTH_SLACK_MS: i64 = 2_000;
const ORPHAN_STOP_GRACE_MS: u64 = 10_000;
const OWNER_FILE: &str = ".toolroll-temp-owner";
const QUARANTINE_NOTE: &str = ".toolroll-sweep.json";
const QUARANTINE_PREFIX: &str = ".toolroll-trash-";
const CHECKOUT_LINK_NOTE_MAX_BYTES: usize = 16 * 1024;
const CHECKOUT_MANIFEST_MAX_BYTES: usize = 2 * 1024 * 1024;
const CHECKOUT_LOCKFILE_MAX_BYTES: usize = 32 * 1024 * 1024;
const CHECKOUT_READ_TIMEOUT: Duration = Duration::from_secs(2);
const ORD_JSON_MAX_DEPTH: usize = 128;

const TEST_TEMP_PREFIXES: &[&str] = &[
    "so-",
    "standing-orders-",
    "toolroll-",
    "no-wt",
    "epoch",
    "cancel-floor",
    "attest-",
    "budgets-",
    "chat-v66-",
    "check-levels-",
    "coding-context-",
    "console-url-",
    "console-v2-",
    "e2-attest-",
    "flow-goal-",
    "flow-scratch",
    "flows-chat-",
    "invoke-attest-",
    "knowledge-test-",
    "learning-",
    "peek-",
    "phone-origin-",
    "proposal-repo-",
    "race-",
    "refresh-migration-",
    "refresh-refusal-",
    "release-check-",
    "shared-chat-",
    "skills-test-",
    "task-status-surfaces-",
    "template-repo-",
    "template-test-",
    "v14-migrate-",
    "v17-migrate-",
    "watch-anchor-",
    "needs-you-",
    "deps-lock-",
    "deps-state-",
    "upgrade-fresh-",
    "upgrade-path-",
    "deploy-restore-",
    "result-review-",
    "one-result-page-",
    "deploy-before-swap-",
    "one-vocabulary-",
    "accept-finishes-",
    "lead-promises-",
    "lead-people-",
    "sizing-repo-",
    "batch-checks-",
    "deps-identity-",
    "playwright_chromiumdev_profile-",
    "playwright_firefoxdev_profile-",
    "playwright-artifacts-",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepPart {
    pub kind: String,
    pub count: usize,
    pub bytes: u64,
    pub failed: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    pub items: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepRecord {
    pub at: String,
    pub source: String,
    pub actor: String,
    pub parts: Vec<SweepPart>,
}

#[derive(Debug, Clone)]
pub struct NativeProcRow {
    pub pid: u32,
    pub ppid: u32,
    pub pgid: u32,
    pub name: String,
    pub born_ms: i64,
    pub has_tty: bool,
}

#[derive(Debug, Clone, Default)]
pub struct LocatedProc {
    pub cwd: Option<String>,
    pub exe: Option<String>,
}

/// Set thread-scoped background disk I/O policy on the current OS thread (macOS only).
/// Because `IOPOL_SCOPE_THREAD` only affects this thread, `EngineDb`'s WriterActor thread
/// stays at normal I/O priority with ZERO priority inversion on SQLite fsyncs!
pub fn enter_thread_background_io() {
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn setiopolicy_np(
                iotype: libc::c_int,
                scope: libc::c_int,
                policy: libc::c_int,
            ) -> libc::c_int;
        }
        unsafe {
            // IOPOL_TYPE_DISK = 0, IOPOL_SCOPE_THREAD = 1, IOPOL_THROTTLE = 3
            let _ = setiopolicy_np(0, 1, 3);
        }
    }
}

#[cfg(target_os = "macos")]
pub fn native_process_census() -> Result<Vec<NativeProcRow>, String> {
    let mut cap = 1024usize;
    let pids: Vec<u32> = loop {
        let mut buf = vec![0 as libc::pid_t; cap];
        let byte_cap = (cap * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
        let ret = unsafe { libc::proc_listallpids(buf.as_mut_ptr().cast(), byte_cap) };
        if ret < 0 {
            return Err("proc_listallpids failed".to_string());
        }
        let count = (ret as usize).min(cap);
        if count < cap || cap >= 131_072 {
            break buf
                .into_iter()
                .take(count)
                .filter_map(|p| u32::try_from(p).ok().filter(|&v| v > 0))
                .collect();
        }
        cap *= 2;
    };

    let mut out = Vec::with_capacity(pids.len());
    for pid in pids {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let expected = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let ret = unsafe {
            libc::proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast(),
                expected,
            )
        };
        if ret < expected {
            continue;
        }
        let raw_name = &info.pbi_name;
        let end = raw_name
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(raw_name.len());
        let name_bytes: Vec<u8> = raw_name[..end].iter().map(|&c| c as u8).collect();
        let name = String::from_utf8_lossy(&name_bytes).into_owned();
        let born_ms = (info.pbi_start_tvsec as i64)
            .saturating_mul(1_000)
            .saturating_add((info.pbi_start_tvusec as i64) / 1_000);
        let has_tty = info.e_tdev != 0 && info.e_tdev != !0u32;
        out.push(NativeProcRow {
            pid: info.pbi_pid,
            ppid: info.pbi_ppid,
            pgid: info.pbi_pgid,
            name,
            born_ms,
            has_tty,
        });
    }
    Ok(out)
}

#[cfg(target_os = "macos")]
pub fn native_locate_processes(pids: &[u32]) -> HashMap<u32, LocatedProc> {
    let mut out = HashMap::new();
    for &pid in pids {
        if pid == 0 || pid > i32::MAX as u32 {
            continue;
        }
        let mut loc = LocatedProc::default();
        let mut vpi: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let expected = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
        let ret = unsafe {
            libc::proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                (&mut vpi as *mut libc::proc_vnodepathinfo).cast(),
                expected,
            )
        };
        if ret >= expected {
            let cstr = unsafe {
                std::ffi::CStr::from_ptr(vpi.pvi_cdir.vip_path.as_ptr().cast::<libc::c_char>())
            };
            let s = cstr.to_string_lossy().into_owned();
            if !s.is_empty() {
                loc.cwd = Some(s);
            }
        }
        let mut path_buf = vec![0u8; 4096];
        let plen = unsafe {
            libc::proc_pidpath(
                pid as libc::c_int,
                path_buf.as_mut_ptr().cast(),
                path_buf.len() as u32,
            )
        };
        if plen > 0 {
            let len = (plen as usize).min(path_buf.len());
            loc.exe = Some(String::from_utf8_lossy(&path_buf[..len]).into_owned());
        }
        if loc.cwd.is_some() || loc.exe.is_some() {
            out.insert(pid, loc);
        }
    }
    out
}

#[cfg(target_os = "linux")]
pub fn native_process_census() -> Result<Vec<NativeProcRow>, String> {
    let btime_secs: i64 = fs::read_to_string("/proc/stat")
        .ok()
        .and_then(|s| {
            s.lines()
                .find_map(|line| line.strip_prefix("btime "))
                .and_then(|v| v.trim().parse::<i64>().ok())
        })
        .unwrap_or(0);
    let ticks_per_sec = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as i64;
    let entries = fs::read_dir("/proc").map_err(|e| format!("read /proc: {e}"))?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<u32>().ok())
            .filter(|&p| p > 0)
        else {
            continue;
        };
        let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        let Some(parsed) = crate::liveness::parse_proc_stat(&stat) else {
            continue;
        };
        let name = fs::read_to_string(format!("/proc/{pid}/comm"))
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let after_comm = stat.rsplit_once(')').map(|(_, rest)| rest).unwrap_or("");
        let fields: Vec<&str> = after_comm.split_whitespace().collect();
        let has_tty = fields
            .get(4)
            .and_then(|v| v.parse::<i64>().ok())
            .is_some_and(|tty| tty != 0);
        // Field 22 in /proc/pid/stat is starttime (index 19 after ')').
        let start_ticks = fields
            .get(19)
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        let born_ms = if btime_secs > 0 && start_ticks > 0 {
            btime_secs
                .saturating_mul(1_000)
                .saturating_add(start_ticks.saturating_mul(1_000) / ticks_per_sec)
        } else {
            0
        };
        out.push(NativeProcRow {
            pid,
            ppid: parsed.ppid,
            pgid: parsed.pgid,
            name,
            born_ms,
            has_tty,
        });
    }
    Ok(out)
}

#[cfg(target_os = "linux")]
pub fn native_locate_processes(pids: &[u32]) -> HashMap<u32, LocatedProc> {
    let mut out = HashMap::new();
    for &pid in pids {
        let cwd = fs::read_link(format!("/proc/{pid}/cwd"))
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        let exe = fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        if cwd.is_some() || exe.is_some() {
            out.insert(pid, LocatedProc { cwd, exe });
        }
    }
    out
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn native_process_census() -> Result<Vec<NativeProcRow>, String> {
    Err("process census unsupported on this OS".to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn native_locate_processes(_pids: &[u32]) -> HashMap<u32, LocatedProc> {
    HashMap::new()
}

pub fn default_temp_roots() -> Vec<PathBuf> {
    let tmp = std::env::temp_dir();
    let mut roots = vec![tmp.clone()];
    let slash_tmp = PathBuf::from("/tmp");
    if tmp != slash_tmp {
        roots.push(slash_tmp);
    }
    roots
}

fn is_test_temp(name: &str) -> bool {
    TEST_TEMP_PREFIXES.iter().any(|p| name.starts_with(p))
}

fn mtime_ms(path: &Path) -> Option<i64> {
    fs::symlink_metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

fn folder_touched_ms(path: &Path) -> Option<i64> {
    let mut newest = mtime_ms(path)?;
    if let Ok(rd) = fs::read_dir(path) {
        for entry in rd.flatten() {
            if let Some(t) = mtime_ms(&entry.path()) {
                if t > newest {
                    newest = t;
                }
            }
        }
    }
    Some(newest)
}

#[derive(Debug, PartialEq, Eq)]
enum BoundedRead {
    /// The file (or an intermediate directory component) genuinely does not exist.
    Absent,
    /// Successfully read a regular file within the size and time bounds.
    Text(String),
    /// Could not safely inspect: non-regular file (FIFO, socket, device, symlink, directory),
    /// permission/I/O error, oversized file, read timeout, or invalid UTF-8.
    /// Callers inspecting checkout-owned files MUST fail closed.
    Uninspectable,
}

/// Open an existing path nonblockingly without following symlinks, verify via `fstat` that the
/// opened descriptor is a regular file within `max_bytes`, and read it bounded by `max_bytes`
/// and `deadline`.
fn open_and_read_regular_bounded(path: &Path, max_bytes: usize, deadline: Instant) -> BoundedRead {
    use std::io::Read;
    use std::os::unix::io::AsRawFd;

    if Instant::now() >= deadline {
        return BoundedRead::Uninspectable;
    }
    let mut file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)
    {
        Ok(f) => f,
        Err(e)
            if e.kind() == std::io::ErrorKind::NotFound
                || e.raw_os_error() == Some(libc::ENOTDIR) =>
        {
            return BoundedRead::Absent;
        }
        Err(_) => return BoundedRead::Uninspectable,
    };
    let Ok(meta) = file.metadata() else {
        return BoundedRead::Uninspectable;
    };
    if !meta.file_type().is_file() || meta.len() > max_bytes as u64 {
        return BoundedRead::Uninspectable;
    }

    let cap = (meta.len() as usize).min(max_bytes).min(64 * 1024);
    let mut buf = Vec::with_capacity(cap);
    let mut chunk = [0u8; 16 * 1024];
    loop {
        if Instant::now() >= deadline {
            return BoundedRead::Uninspectable;
        }
        let allowance = max_bytes.saturating_add(1).saturating_sub(buf.len());
        if allowance == 0 {
            return BoundedRead::Uninspectable;
        }
        let to_read = chunk.len().min(allowance);
        match file.read(&mut chunk[..to_read]) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len().saturating_add(n) > max_bytes {
                    return BoundedRead::Uninspectable;
                }
                buf.extend_from_slice(&chunk[..n]);
                if Instant::now() >= deadline {
                    return BoundedRead::Uninspectable;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return BoundedRead::Uninspectable;
                }
                let timeout_ms = left.as_millis().clamp(1, 50) as libc::c_int;
                let mut pfd = libc::pollfd {
                    fd: file.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
                if rc < 0 {
                    let err = std::io::Error::last_os_error();
                    if err.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    return BoundedRead::Uninspectable;
                }
                if rc == 0 && Instant::now() >= deadline {
                    return BoundedRead::Uninspectable;
                }
            }
            Err(_) => return BoundedRead::Uninspectable,
        }
    }
    match String::from_utf8(buf) {
        Ok(text) => BoundedRead::Text(text),
        Err(_) => BoundedRead::Uninspectable,
    }
}

/// Safely read a checkout-owned (attacker-controlled) file without ever blocking on FIFOs,
/// sockets, devices, or symlinks, bounded by size and wall-clock deadline.
fn read_checkout_file_bounded(path: &Path, max_bytes: usize, deadline: Instant) -> BoundedRead {
    if Instant::now() >= deadline {
        return BoundedRead::Uninspectable;
    }
    // Check file type & size first so FIFOs, sockets, devices, directories, symlinks, and
    // oversized files are rejected before open() is ever called.
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.file_type().is_file() || meta.len() > max_bytes as u64 {
                return BoundedRead::Uninspectable;
            }
        }
        Err(e)
            if e.kind() == std::io::ErrorKind::NotFound
                || e.raw_os_error() == Some(libc::ENOTDIR) =>
        {
            return BoundedRead::Absent;
        }
        Err(_) => return BoundedRead::Uninspectable,
    }
    // Re-open with O_NONBLOCK | O_NOFOLLOW and verify the opened descriptor via fstat to
    // defeat TOCTOU replacement with a FIFO/device/symlink.
    open_and_read_regular_bounded(path, max_bytes, deadline)
}

enum TempOwnerCheck {
    None,
    Owned(u32, i64),
    Uninspectable,
}

fn temp_owner(path: &Path) -> TempOwnerCheck {
    let raw = match read_checkout_file_bounded(
        &path.join(OWNER_FILE),
        CHECKOUT_LINK_NOTE_MAX_BYTES,
        Instant::now() + CHECKOUT_READ_TIMEOUT,
    ) {
        BoundedRead::Absent => return TempOwnerCheck::None,
        BoundedRead::Uninspectable => return TempOwnerCheck::Uninspectable,
        BoundedRead::Text(s) => s,
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return TempOwnerCheck::None;
    };
    let Some(pid) = val.get("pid").and_then(|v| v.as_u64()) else {
        return TempOwnerCheck::None;
    };
    if pid <= 1 || pid > u32::MAX as u64 {
        return TempOwnerCheck::None;
    }
    let Some(started) = val
        .get("startedAt")
        .and_then(|v| v.as_str())
        .and_then(parse_iso_ms)
    else {
        return TempOwnerCheck::None;
    };
    TempOwnerCheck::Owned(pid as u32, started)
}

fn remove_tree_writable(path: &Path) -> Result<(), String> {
    if fs::remove_dir_all(path).is_ok() || fs::remove_file(path).is_ok() {
        return Ok(());
    }
    let _ = Command::new("chmod")
        .args(["-R", "u+w"])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    fs::remove_dir_all(path)
        .or_else(|_| fs::remove_file(path))
        .map_err(|e| format!("remove {}: {e}", path.display()))
}

fn path_forms(p: &Path) -> Vec<PathBuf> {
    let mut out = vec![resolve_lexical(p)];
    if let Ok(real) = fs::canonicalize(p) {
        if !out.contains(&real) {
            out.push(real);
        }
    }
    out
}

fn path_contains_any(base: &Path, targets: &[PathBuf]) -> bool {
    let outers = path_forms(base);
    for t in targets {
        for inner in path_forms(t) {
            for outer in &outers {
                if &inner == outer || inner.starts_with(outer) {
                    return true;
                }
            }
        }
    }
    false
}

#[derive(Debug, PartialEq, Eq)]
enum LinkNoteCheck {
    NotLinked,
    Linked(String),
    Uninspectable,
}

fn linked_shared_key_checked(worktree: &Path, deps_root: &Path) -> LinkNoteCheck {
    linked_shared_key_with_bounds(
        worktree,
        deps_root,
        CHECKOUT_LINK_NOTE_MAX_BYTES,
        Instant::now() + CHECKOUT_READ_TIMEOUT,
    )
}

fn linked_shared_key_with_bounds(
    worktree: &Path,
    deps_root: &Path,
    max_bytes: usize,
    deadline: Instant,
) -> LinkNoteCheck {
    let note = match read_checkout_file_bounded(
        &worktree.join("node_modules").join(".toolroll-shared"),
        max_bytes,
        deadline,
    ) {
        BoundedRead::Absent => return LinkNoteCheck::NotLinked,
        BoundedRead::Uninspectable => return LinkNoteCheck::Uninspectable,
        BoundedRead::Text(text) => text,
    };
    let trimmed = note.trim();
    if trimmed.is_empty() {
        return LinkNoteCheck::NotLinked;
    }
    let raw_target = Path::new(trimmed);
    for (target, root) in [
        (resolve_lexical(raw_target), resolve_lexical(deps_root)),
        (
            canonical_even_missing(raw_target),
            canonical_even_missing(deps_root),
        ),
    ] {
        if let Ok(rel) = target.strip_prefix(&root) {
            let mut comps = rel.components();
            let Some(key) = comps.next().and_then(|c| c.as_os_str().to_str()) else {
                continue;
            };
            let Some(folder) = comps.next().and_then(|c| c.as_os_str().to_str()) else {
                continue;
            };
            if folder == "node_modules" && comps.next().is_none() {
                return LinkNoteCheck::Linked(key.to_string());
            }
        }
    }
    LinkNoteCheck::NotLinked
}

/// Check whether live work uses `path` right now (fail closed: if OS processes cannot be read while
/// live work exists, returns `true` so nothing is removed).
fn live_work_uses(
    conn: &Connection,
    deps_root: &Path,
    now_ms: i64,
    machine: &MachineContext,
    target_path: &Path,
) -> bool {
    let now_iso = iso_from_ms(now_ms);
    let mut tasks: HashSet<i64> = HashSet::new();
    let mut paths: Vec<PathBuf> = Vec::new();

    if let Ok(mut stmt) =
        conn.prepare("SELECT task_ref, worktree FROM run WHERE finished_at IS NULL")
    {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?))
        }) {
            for (tr, wt) in rows.flatten() {
                tasks.insert(tr);
                if let Some(w) = wt.filter(|s| !s.is_empty()) {
                    paths.push(PathBuf::from(w));
                }
            }
        }
    }
    if let Ok(mut stmt) =
        conn.prepare("SELECT task_ref FROM claim WHERE released_at IS NULL AND expires_at > ?1")
    {
        if let Ok(rows) = stmt.query_map([&now_iso], |r| r.get::<_, i64>(0)) {
            for tr in rows.flatten() {
                tasks.insert(tr);
            }
        }
    }

    let mut pids: HashSet<u32> = HashSet::new();
    if let Ok(wts) = list_worktrees_conn(conn) {
        for row in wts {
            let occ = check_worktree_occupancy(Path::new(&row.path), machine, &NativeProcessProbe);
            let (occ_held, occ_by) = match occ {
                crate::liveness::WorktreeOccupancy::Unheld => (false, None),
                crate::liveness::WorktreeOccupancy::Held { by, .. } => (true, Some(by)),
                crate::liveness::WorktreeOccupancy::Unreadable { .. } => (true, None),
            };
            let active = row.released_at.is_none()
                || row.runner.is_some()
                || occ_held
                || row.task_ref.is_some_and(|t| tasks.contains(&t));
            if active {
                paths.push(PathBuf::from(&row.path));
                if let Some(by) = occ_by.filter(|&p| p > 1) {
                    pids.insert(by);
                }
            }
        }
    }

    if tasks.is_empty() && paths.is_empty() {
        return false;
    }

    if let Ok(mut stmt) = conn.prepare(
        "SELECT p.pid FROM run_process p JOIN run r ON r.id = p.run \
         WHERE r.finished_at IS NULL AND p.exited_at IS NULL AND p.pid IS NOT NULL",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, i64>(0)) {
            for p in rows.flatten() {
                if let Ok(pid) = u32::try_from(p) {
                    if pid > 1 {
                        pids.insert(pid);
                    }
                }
            }
        }
    }

    if !pids.is_empty() {
        let Ok(census) = native_process_census() else {
            return true; // blind: fail closed
        };
        let mut take: HashSet<u32> = census
            .iter()
            .filter(|r| pids.contains(&r.pid) || pids.contains(&r.pgid))
            .map(|r| r.pid)
            .collect();
        let mut grew = true;
        while grew {
            grew = false;
            for r in &census {
                if !take.contains(&r.pid) && r.ppid > 1 && take.contains(&r.ppid) {
                    take.insert(r.pid);
                    grew = true;
                }
            }
        }
        let pid_list: Vec<u32> = take.iter().copied().collect();
        let located = native_locate_processes(&pid_list);
        for &pid in &pid_list {
            let has_cwd = located.get(&pid).and_then(|l| l.cwd.as_ref()).is_some();
            if !has_cwd
                && matches!(
                    NativeProcessProbe.exists(pid),
                    ProcessExistence::Present | ProcessExistence::Unknown
                )
            {
                return true; // blind: fail closed
            }
            if let Some(loc) = located.get(&pid) {
                if let Some(ref c) = loc.cwd {
                    paths.push(PathBuf::from(c));
                }
                if let Some(ref e) = loc.exe {
                    paths.push(PathBuf::from(e));
                }
            }
        }
        let state_dir = deps_root.parent().unwrap_or(deps_root);
        match runtime_script_paths(state_dir, Some(&pid_list), Some(&census)) {
            Ok(scripts) => paths.extend(scripts.into_iter().map(PathBuf::from)),
            Err(_) => return true, // fail closed when runtime scripts cannot be read
        }
    }

    let mut extra: Vec<PathBuf> = Vec::new();
    for p in &paths {
        let mut at = resolve_lexical(p);
        for _ in 0..32 {
            match linked_shared_key_checked(&at, deps_root) {
                LinkNoteCheck::Linked(key) => {
                    extra.push(deps_root.join(key));
                    break;
                }
                LinkNoteCheck::Uninspectable => {
                    if path_contains_any(deps_root, &[target_path.to_path_buf()]) {
                        return true;
                    }
                    break;
                }
                LinkNoteCheck::NotLinked => {}
            }
            let Some(parent) = at.parent() else { break };
            if parent == at {
                break;
            }
            at = parent.to_path_buf();
        }
    }
    paths.extend(extra);

    path_contains_any(target_path, &paths)
}

/// Check whether any process on the system currently has its cwd inside `dir`.
pub fn is_dir_occupied_by_any_process(dir: &Path) -> bool {
    let Ok(census) = native_process_census() else {
        return true; // fail closed when unreadable
    };
    let pids: Vec<u32> = census.iter().map(|r| r.pid).collect();
    let located = native_locate_processes(&pids);
    let forms = path_forms(dir);
    for loc in located.values() {
        let Some(ref cwd) = loc.cwd else { continue };
        let cwd_path = Path::new(cwd);
        for base in &forms {
            if cwd_path == base || cwd_path.starts_with(base) {
                return true;
            }
        }
    }
    false
}

fn sweep_test_temp(
    roots: &[PathBuf],
    now_ms: i64,
    census: Option<&[NativeProcRow]>,
    spare: &dyn Fn(&Path) -> bool,
) -> SweepPart {
    let mut removed = Vec::new();
    let mut failed = 0usize;
    let mut more = false;
    let mut seen_dev_ino: HashSet<(u64, u64)> = HashSet::new();
    let inside_roots: HashSet<PathBuf> = roots.iter().map(|r| resolve_lexical(r)).collect();

    let mut stale = Vec::new();
    for root in roots {
        let Ok(rd) = fs::read_dir(root) else {
            continue;
        };
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !is_test_temp(&name) {
                continue;
            }
            let p = root.join(&name);
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            use std::os::unix::fs::MetadataExt;
            if !seen_dev_ino.insert((meta.dev(), meta.ino())) {
                continue;
            }
            let touched = if meta.is_dir() {
                folder_touched_ms(&p)
            } else {
                mtime_ms(&p)
            };
            if let Some(t) = touched {
                if now_ms - t > DAY_MS {
                    stale.push(p);
                }
            }
        }
    }

    for path in stale {
        if removed.len() + failed >= TEMP_MAX {
            more = true;
            break;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if path
            .parent()
            .is_none_or(|parent| !inside_roots.contains(&resolve_lexical(parent)))
        {
            continue;
        }
        let touched = if meta.is_dir() {
            folder_touched_ms(&path)
        } else {
            mtime_ms(&path)
        };
        if touched.is_none_or(|t| now_ms - t <= DAY_MS) {
            continue;
        }
        if meta.is_dir() {
            match temp_owner(&path) {
                TempOwnerCheck::Owned(owner_pid, started_at) => {
                    let alive = match census {
                        None => true, // unknown census: keep owned temp roots
                        Some(rows) => rows.iter().any(|r| {
                            r.pid == owner_pid
                                && (r.born_ms == 0 || (r.born_ms - started_at).abs() <= 10_000)
                        }),
                    };
                    if alive {
                        continue;
                    }
                }
                TempOwnerCheck::Uninspectable => continue,
                TempOwnerCheck::None => {}
            }
        }
        if spare(&path) {
            continue;
        }
        match remove_tree_writable(&path) {
            Ok(()) => removed.push(path.to_string_lossy().into_owned()),
            Err(_) => failed += 1,
        }
    }

    let count = removed.len();
    SweepPart {
        kind: "test temp".to_string(),
        count,
        bytes: 0,
        failed,
        more: if more { Some(true) } else { None },
        problem: None,
        items: removed.into_iter().take(ITEMS_MAX).collect(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharedCopyJournal {
    key: String,
    #[serde(default)]
    dir: String,
    #[serde(default)]
    repo: String,
    #[serde(default)]
    lock: String,
    #[serde(default)]
    node: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    used_at: String,
    #[serde(default)]
    retired: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct SharedReadyFile {
    version: u32,
    repo: String,
    key: String,
    lock: String,
    #[serde(default)]
    node: String,
    #[serde(rename = "createdAt", default)]
    created_at: String,
}

fn read_shared_ready(dir: &Path) -> Option<SharedReadyFile> {
    let raw = fs::read_to_string(dir.join("ready.json")).ok()?;
    let parsed: SharedReadyFile = serde_json::from_str(&raw).ok()?;
    if parsed.version == 1 && !parsed.key.is_empty() && !parsed.lock.is_empty() {
        Some(parsed)
    } else {
        None
    }
}

fn sha256_pair_hex(lock: &str, manifest: &str) -> String {
    let mut h = Sha256::new();
    h.update(lock.as_bytes());
    h.update([0u8]);
    h.update(manifest.as_bytes());
    crate::git_view::hex_encode(&h.finalize())
}

/// Minimal order-preserving JSON value so stripping root `version` matches Node's `JSON.stringify`
/// byte-for-byte without sorting object keys.
enum OrdJson {
    Null,
    Bool(bool),
    Num(String),
    Str(String),
    Arr(Vec<OrdJson>),
    Obj(Vec<(String, OrdJson)>),
}

struct OrdJsonParser<'a> {
    bytes: &'a [u8],
    src: &'a str,
    pos: usize,
    depth: usize,
    steps: usize,
    deadline: Instant,
    limit_hit: bool,
}

impl<'a> OrdJsonParser<'a> {
    fn check_budget(&mut self) -> bool {
        self.steps = self.steps.wrapping_add(1);
        if self.steps & 1023 == 0 && Instant::now() >= self.deadline {
            self.limit_hit = true;
            return false;
        }
        true
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\n' | b'\r')
        {
            self.pos += 1;
        }
    }

    fn parse_value(&mut self) -> Option<OrdJson> {
        if !self.check_budget() {
            return None;
        }
        if self.depth >= ORD_JSON_MAX_DEPTH {
            self.limit_hit = true;
            return None;
        }
        self.skip_ws();
        let b = *self.bytes.get(self.pos)?;
        match b {
            b'{' => {
                self.depth += 1;
                let res = self.parse_obj();
                self.depth -= 1;
                res
            }
            b'[' => {
                self.depth += 1;
                let res = self.parse_arr();
                self.depth -= 1;
                res
            }
            b'"' => Some(OrdJson::Str(self.parse_string()?)),
            b't' if self.src[self.pos..].starts_with("true") => {
                self.pos += 4;
                Some(OrdJson::Bool(true))
            }
            b'f' if self.src[self.pos..].starts_with("false") => {
                self.pos += 5;
                Some(OrdJson::Bool(false))
            }
            b'n' if self.src[self.pos..].starts_with("null") => {
                self.pos += 4;
                Some(OrdJson::Null)
            }
            b'-' | b'0'..=b'9' => {
                let start = self.pos;
                while self.pos < self.bytes.len()
                    && matches!(
                        self.bytes[self.pos],
                        b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9'
                    )
                {
                    self.pos += 1;
                }
                let raw = &self.src[start..self.pos];
                let parsed: serde_json::Value = serde_json::from_str(raw).ok()?;
                Some(OrdJson::Num(serde_json::to_string(&parsed).ok()?))
            }
            _ => None,
        }
    }

    fn parse_string(&mut self) -> Option<String> {
        if *self.bytes.get(self.pos)? != b'"' {
            return None;
        }
        let start = self.pos;
        self.pos += 1;
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'\\' => self.pos += 2,
                b'"' => {
                    self.pos += 1;
                    return serde_json::from_str::<String>(&self.src[start..self.pos]).ok();
                }
                _ => self.pos += 1,
            }
        }
        None
    }

    fn parse_arr(&mut self) -> Option<OrdJson> {
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b']') {
            self.pos += 1;
            return Some(OrdJson::Arr(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match *self.bytes.get(self.pos)? {
                b',' => self.pos += 1,
                b']' => {
                    self.pos += 1;
                    return Some(OrdJson::Arr(items));
                }
                _ => return None,
            }
        }
    }

    fn parse_obj(&mut self) -> Option<OrdJson> {
        self.pos += 1;
        let mut entries: Vec<(String, OrdJson)> = Vec::new();
        let mut index: HashMap<String, usize> = HashMap::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b'}') {
            self.pos += 1;
            return Some(OrdJson::Obj(entries));
        }
        loop {
            self.skip_ws();
            let k = self.parse_string()?;
            self.skip_ws();
            if self.bytes.get(self.pos) != Some(&b':') {
                return None;
            }
            self.pos += 1;
            let v = self.parse_value()?;
            if let Some(&idx) = index.get(&k) {
                entries[idx].1 = v;
            } else {
                index.insert(k.clone(), entries.len());
                entries.push((k, v));
            }
            self.skip_ws();
            match *self.bytes.get(self.pos)? {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    return Some(OrdJson::Obj(entries));
                }
                _ => return None,
            }
        }
    }
}

fn write_ord_json(val: &OrdJson, out: &mut String) {
    match val {
        OrdJson::Null => out.push_str("null"),
        OrdJson::Bool(true) => out.push_str("true"),
        OrdJson::Bool(false) => out.push_str("false"),
        OrdJson::Num(s) => out.push_str(s),
        OrdJson::Str(s) => {
            if let Ok(enc) = serde_json::to_string(s) {
                out.push_str(&enc);
            }
        }
        OrdJson::Arr(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_ord_json(item, out);
            }
            out.push(']');
        }
        OrdJson::Obj(entries) => {
            out.push('{');
            for (i, (k, v)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                if let Ok(enc) = serde_json::to_string(k) {
                    out.push_str(&enc);
                }
                out.push(':');
                write_ord_json(v, out);
            }
            out.push('}');
        }
    }
}

/// Normalize an npm manifest/lockfile JSON object by stripping root `version`.
/// Returns `Ok(Some(text))` on valid JSON object, `Ok(None)` on malformed/non-object JSON,
/// or `Err(())` if parsing exceeded the recursion depth or wall-clock deadline (fail closed).
fn normalize_npm_json_bounded(
    text: &str,
    is_lock: bool,
    deadline: Instant,
) -> Result<Option<String>, ()> {
    if Instant::now() >= deadline {
        return Err(());
    }
    let mut parser = OrdJsonParser {
        bytes: text.as_bytes(),
        src: text,
        pos: 0,
        depth: 0,
        steps: 0,
        deadline,
        limit_hit: false,
    };
    let Some(mut root) = parser.parse_value() else {
        return if parser.limit_hit { Err(()) } else { Ok(None) };
    };
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Ok(None);
    }
    let OrdJson::Obj(ref mut entries) = root else {
        return Ok(None);
    };
    entries.retain(|(k, _)| k != "version");
    if is_lock {
        if let Some((_, OrdJson::Obj(ref mut pkgs))) =
            entries.iter_mut().find(|(k, _)| k == "packages")
        {
            if let Some((_, OrdJson::Obj(ref mut root_pkg))) =
                pkgs.iter_mut().find(|(k, _)| k.is_empty())
            {
                root_pkg.retain(|(k, _)| k != "version");
            }
        }
    }
    let mut out = String::with_capacity(text.len());
    write_ord_json(&root, &mut out);
    Ok(Some(out))
}

#[cfg(test)]
fn normalize_npm_json(text: &str, is_lock: bool) -> Option<String> {
    normalize_npm_json_bounded(text, is_lock, Instant::now() + CHECKOUT_READ_TIMEOUT)
        .ok()
        .flatten()
}

fn has_workspace_link(lock_text: &str) -> bool {
    let bytes = lock_text.as_bytes();
    let needle = b"\"link\"";
    let mut pos = 0usize;
    while let Some(off) = lock_text[pos..].find("\"link\"") {
        let mut i = pos + off + needle.len();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b':' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if lock_text[i..].starts_with("true") {
                return true;
            }
        }
        pos = pos + off + needle.len();
    }
    false
}

#[derive(Debug, PartialEq, Eq)]
enum LockDigestCheck {
    NoMatch,
    Digests(String, String),
    Uninspectable,
}

fn checkout_lock_digests_checked(checkout: &Path) -> LockDigestCheck {
    checkout_lock_digests_with_bounds(
        checkout,
        CHECKOUT_LOCKFILE_MAX_BYTES,
        CHECKOUT_MANIFEST_MAX_BYTES,
        Instant::now() + CHECKOUT_READ_TIMEOUT,
    )
}

fn checkout_lock_digests_with_bounds(
    checkout: &Path,
    max_lock_bytes: usize,
    max_manifest_bytes: usize,
    deadline: Instant,
) -> LockDigestCheck {
    let lock = match read_checkout_file_bounded(
        &checkout.join("npm-shrinkwrap.json"),
        max_lock_bytes,
        deadline,
    ) {
        BoundedRead::Text(s) => s,
        BoundedRead::Uninspectable => return LockDigestCheck::Uninspectable,
        BoundedRead::Absent => match read_checkout_file_bounded(
            &checkout.join("package-lock.json"),
            max_lock_bytes,
            deadline,
        ) {
            BoundedRead::Text(s) => s,
            BoundedRead::Uninspectable => return LockDigestCheck::Uninspectable,
            BoundedRead::Absent => return LockDigestCheck::NoMatch,
        },
    };
    if has_workspace_link(&lock) {
        return LockDigestCheck::NoMatch;
    }
    let manifest = match read_checkout_file_bounded(
        &checkout.join("package.json"),
        max_manifest_bytes,
        deadline,
    ) {
        BoundedRead::Text(s) => s,
        BoundedRead::Uninspectable => return LockDigestCheck::Uninspectable,
        BoundedRead::Absent => return LockDigestCheck::NoMatch,
    };
    let norm_lock = match normalize_npm_json_bounded(&lock, true, deadline) {
        Ok(Some(s)) => s,
        Ok(None) => return LockDigestCheck::NoMatch,
        Err(()) => return LockDigestCheck::Uninspectable,
    };
    let norm_manifest = match normalize_npm_json_bounded(&manifest, false, deadline) {
        Ok(Some(s)) => s,
        Ok(None) => return LockDigestCheck::NoMatch,
        Err(()) => return LockDigestCheck::Uninspectable,
    };
    LockDigestCheck::Digests(
        sha256_pair_hex(&norm_lock, &norm_manifest),
        sha256_pair_hex(&lock, &manifest),
    )
}

fn is_shared_copy_used(
    conn: &Connection,
    real_deps_root: &Path,
    copy_dir: &Path,
    original_dir: &Path,
    journal_meta: &SharedCopyJournal,
    now_ms: i64,
    spare: &dyn Fn(&Path) -> bool,
) -> bool {
    if spare(original_dir) || spare(copy_dir) {
        return true;
    }
    // Re-read ready.json mtime from disk (a racing `linkInto` touches `ready.json`).
    let used_ms = mtime_ms(&copy_dir.join("ready.json"))
        .or_else(|| parse_iso_ms(&journal_meta.used_at))
        .or_else(|| parse_iso_ms(&journal_meta.created_at));
    if used_ms.is_none_or(|t| now_ms - t <= SHARED_UNUSED_MS) {
        return true;
    }
    let Ok(wts) = list_worktrees_conn(conn) else {
        // Fail closed if checkout list cannot be read.
        return true;
    };
    let retired = copy_dir.join("retired").exists() || journal_meta.retired;
    let ready = read_shared_ready(copy_dir);
    let expected_repo = ready
        .as_ref()
        .map(|r| r.repo.as_str())
        .unwrap_or(journal_meta.repo.as_str());
    let expected_lock = ready
        .as_ref()
        .map(|r| r.lock.as_str())
        .unwrap_or(journal_meta.lock.as_str());

    for row in wts {
        let wt_path = Path::new(&row.path);
        match linked_shared_key_checked(wt_path, real_deps_root) {
            LinkNoteCheck::Linked(linked) => {
                if linked == journal_meta.key {
                    return true;
                }
                continue;
            }
            LinkNoteCheck::Uninspectable => {
                // Fail closed: retain candidate when the checkout's link note cannot be safely inspected.
                return true;
            }
            LinkNoteCheck::NotLinked => {}
        }
        if !retired
            && !expected_repo.is_empty()
            && (row.repo == expected_repo
                || canonical_even_missing(Path::new(&row.repo))
                    == canonical_even_missing(Path::new(expected_repo)))
            && wt_path.exists()
        {
            match checkout_lock_digests_checked(wt_path) {
                LockDigestCheck::Digests(norm_dig, raw_dig) => {
                    if expected_lock == norm_dig || expected_lock == raw_dig {
                        return true;
                    }
                }
                LockDigestCheck::Uninspectable => {
                    // Fail closed: retain candidate when checkout lockfile/manifest cannot be safely inspected.
                    return true;
                }
                LockDigestCheck::NoMatch => {}
            }
        }
    }
    false
}

fn sweep_unused_dependencies(
    conn: &Connection,
    deps_root: &Path,
    now_ms: i64,
    machine: &MachineContext,
    spare: &dyn Fn(&Path) -> bool,
) -> SweepPart {
    sweep_unused_dependencies_for(conn, deps_root, now_ms, machine, spare, None)
}

#[allow(clippy::too_many_arguments)]
fn sweep_unused_dependencies_for(
    conn: &Connection,
    deps_root: &Path,
    now_ms: i64,
    machine: &MachineContext,
    spare: &dyn Fn(&Path) -> bool,
    on_quarantined: Option<QuarantineHook<'_>>,
) -> SweepPart {
    let mut removed = Vec::new();
    let mut bytes = 0u64;
    let mut failed = 0usize;
    let Ok(real_root) = fs::canonicalize(deps_root) else {
        return SweepPart {
            kind: "dependencies".to_string(),
            count: 0,
            bytes: 0,
            failed: 0,
            more: None,
            problem: None,
            items: Vec::new(),
        };
    };

    let finish_trash = |mut trash: QuarantineEntry<Option<SharedCopyJournal>>,
                        removed: &mut Vec<String>,
                        bytes: &mut u64,
                        failed: &mut usize| {
        if let Some(hook) = on_quarantined {
            hook(&trash.original, &trash.path);
        }
        let orig_str = trash.original.to_string_lossy().into_owned();
        if !trash.journal.deleting {
            let used = match trash.journal.data {
                Some(ref meta) => is_shared_copy_used(
                    conn,
                    &real_root,
                    &trash.path,
                    &trash.original,
                    meta,
                    now_ms,
                    spare,
                ),
                None => spare(&trash.original) || spare(&trash.path),
            };
            if used {
                if !restore_quarantine(&trash) {
                    *failed += 1;
                }
                release_quarantine(&trash);
                return;
            }
        }
        // Measure disk usage ONLY on the quarantined directory (already invisible to `readyCopy`
        // so no checkout can link or validate `deps/<key>` during the walk).
        let sz = if trash.journal.data.is_some() {
            checkout_disk_bytes(&trash.path)
        } else {
            0
        };
        // Re-check users right before irreversible deletion (while still restorable).
        if !trash.journal.deleting {
            let used_after_walk = match trash.journal.data {
                Some(ref meta) => is_shared_copy_used(
                    conn,
                    &real_root,
                    &trash.path,
                    &trash.original,
                    meta,
                    now_ms,
                    spare,
                ),
                None => spare(&trash.original) || spare(&trash.path),
            };
            if used_after_walk {
                if !restore_quarantine(&trash) {
                    *failed += 1;
                }
                release_quarantine(&trash);
                return;
            }
        }
        match delete_quarantine(&mut trash) {
            Ok(()) => {
                if trash.journal.data.is_some() {
                    *bytes = bytes.saturating_add(sz);
                    removed.push(orig_str);
                }
            }
            Err(_) => {
                *failed += 1;
                release_quarantine(&trash);
            }
        }
    };

    // 1. Recover any orphaned `.toolroll-trash-*` entries left by an earlier interrupted sweep.
    for entry in quarantine_entries::<Option<SharedCopyJournal>>(&real_root) {
        if let Some(claimed) = claim_quarantine(&entry, machine) {
            finish_trash(claimed, &mut removed, &mut bytes, &mut failed);
        }
    }

    let Ok(rd) = fs::read_dir(&real_root) else {
        return SweepPart {
            kind: "dependencies".to_string(),
            count: removed.len(),
            bytes,
            failed,
            more: None,
            problem: None,
            items: removed.into_iter().take(ITEMS_MAX).collect(),
        };
    };

    let mut copy_names = Vec::new();
    let mut debris_paths = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.len() == 24
            && name
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            copy_names.push(name);
        } else if name.contains(".partial-") {
            let p = real_root.join(&name);
            if mtime_ms(&p).is_some_and(|t| now_ms - t > PARTIAL_STALE_MS) {
                debris_paths.push(p);
            }
        }
    }

    // 2. Quarantine each candidate copy FIRST (writing `.toolroll-sweep.json` and renaming out
    //    of live `deps/<key>`), then re-check users/links and restore if any checkout claimed it.
    for name in copy_names {
        let dir = real_root.join(&name);
        let Some(ready) = read_shared_ready(&dir) else {
            continue;
        };
        let Some(used_ms) = mtime_ms(&dir.join("ready.json")) else {
            continue;
        };
        if now_ms - used_ms <= SHARED_UNUSED_MS {
            continue;
        }
        let meta = SharedCopyJournal {
            key: name.clone(),
            dir: dir.to_string_lossy().into_owned(),
            repo: ready.repo,
            lock: ready.lock,
            node: ready.node,
            created_at: ready.created_at,
            used_at: iso_from_ms(used_ms),
            retired: dir.join("retired").exists(),
        };
        if is_shared_copy_used(conn, &real_root, &dir, &dir, &meta, now_ms, spare) {
            continue;
        }
        match quarantine_dir(&dir, Some(meta), machine) {
            Ok(Some(trash)) => finish_trash(trash, &mut removed, &mut bytes, &mut failed),
            Ok(None) => {}
            Err(_) => failed += 1,
        }
    }

    // 3. Quarantine and remove stale `.partial-*` promotion debris.
    for debris in debris_paths {
        if spare(&debris) {
            continue;
        }
        match quarantine_dir::<Option<SharedCopyJournal>>(&debris, None, machine) {
            Ok(Some(trash)) => finish_trash(trash, &mut removed, &mut bytes, &mut failed),
            Ok(None) => {}
            Err(_) => failed += 1,
        }
    }

    let count = removed.len();
    SweepPart {
        kind: "dependencies".to_string(),
        count,
        bytes,
        failed,
        more: None,
        problem: None,
        items: removed.into_iter().take(ITEMS_MAX).collect(),
    }
}

// ---------------------------------------------------------------------------
// Sweep Quarantine (100% interoperable with src/sweep-quarantine.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuarantineJournal<T> {
    version: u32,
    name: String,
    data: T,
    deleting: bool,
    pid: u32,
    host: String,
    boot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine_id: Option<String>,
}

#[derive(Debug, Clone)]
struct QuarantineEntry<T> {
    path: PathBuf,
    original: PathBuf,
    journal: QuarantineJournal<T>,
}

fn current_owner_identity(
    machine: &MachineContext,
) -> (u32, String, Option<String>, Option<String>) {
    let pid = std::process::id();
    let host = machine
        .hosts
        .first()
        .cloned()
        .unwrap_or_else(|| "localhost".to_string());
    let boot_id = NativeProcessProbe.boot_id();
    let machine_id = machine.machine_id.clone();
    (pid, host, boot_id, machine_id)
}

fn quarantine_owner_alive<T>(j: &QuarantineJournal<T>, machine: &MachineContext) -> bool {
    if j.pid == 0 {
        return false;
    }
    if !machine.is_this_machine(&j.host, j.machine_id.as_deref()) {
        return true;
    }
    let cur_boot = NativeProcessProbe.boot_id();
    if j.boot_id.is_some()
        && proven_dead_by_boot_change(
            &j.host,
            j.boot_id.as_deref(),
            j.machine_id.as_deref(),
            machine,
            cur_boot.as_deref(),
        )
    {
        return false;
    }
    !matches!(NativeProcessProbe.exists(j.pid), ProcessExistence::Absent)
}

fn read_quarantine_journal<T: for<'de> Deserialize<'de>>(
    dir: &Path,
) -> Option<QuarantineJournal<T>> {
    let raw = fs::read_to_string(dir.join(QUARANTINE_NOTE)).ok()?;
    let j: QuarantineJournal<T> = serde_json::from_str(&raw).ok()?;
    if j.version == 1
        && !j.name.is_empty()
        && j.name != "."
        && j.name != ".."
        && !j.name.contains('/')
        && !j.name.contains('\\')
        && !j.name.contains('\0')
    {
        Some(j)
    } else {
        None
    }
}

fn write_quarantine_journal<T: Serialize>(
    dir: &Path,
    journal: &QuarantineJournal<T>,
    exclusive: bool,
) -> Result<(), String> {
    let note = dir.join(QUARANTINE_NOTE);
    let tmp = dir.join(format!(
        "{QUARANTINE_NOTE}.{}",
        crate::git_view::random_hex(8)
    ));
    let bytes = serde_json::to_vec(journal).map_err(|e| format!("serialize quarantine: {e}"))?;
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("create quarantine note tmp: {e}"))?;
    f.write_all(&bytes)
        .and_then(|()| f.sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("write quarantine note tmp: {e}")
        })?;
    drop(f);
    let res = if exclusive {
        fs::hard_link(&tmp, &note)
    } else {
        fs::rename(&tmp, &note)
    };
    let _ = fs::remove_file(&tmp);
    res.map_err(|e| format!("publish quarantine note: {e}"))
}

fn is_trash_name(name: &str) -> bool {
    name.strip_prefix(QUARANTINE_PREFIX).is_some_and(|hex| {
        hex.len() == 32
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn fresh_trash_path(root: &Path) -> PathBuf {
    root.join(format!(
        "{QUARANTINE_PREFIX}{}",
        crate::git_view::random_hex(16)
    ))
}

fn quarantine_entries<T: for<'de> Deserialize<'de>>(root: &Path) -> Vec<QuarantineEntry<T>> {
    let Ok(rd) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !is_trash_name(&name) {
            continue;
        }
        let p = root.join(&name);
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        match read_quarantine_journal::<T>(&p) {
            Some(journal) => {
                let original = root.join(&journal.name);
                out.push(QuarantineEntry {
                    path: p,
                    original,
                    journal,
                });
            }
            None => {
                if fs::read_dir(&p)
                    .ok()
                    .is_some_and(|mut r| r.next().is_none())
                {
                    let _ = fs::remove_dir(&p);
                }
            }
        }
    }
    out
}

fn quarantine_dir<T: Serialize + for<'de> Deserialize<'de> + Clone>(
    original: &Path,
    data: T,
    machine: &MachineContext,
) -> Result<Option<QuarantineEntry<T>>, String> {
    let meta = fs::symlink_metadata(original).map_err(|e| format!("stat stage: {e}"))?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Ok(None);
    }
    let (pid, host, boot_id, machine_id) = current_owner_identity(machine);
    let (journal, wrote_fresh) = match read_quarantine_journal::<T>(original) {
        Some(existing) => {
            if quarantine_owner_alive(&existing, machine) {
                return Ok(None);
            }
            let updated = QuarantineJournal {
                pid,
                host,
                boot_id,
                machine_id,
                ..existing
            };
            write_quarantine_journal(original, &updated, false)?;
            (updated, false)
        }
        None => {
            let name = original
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .ok_or_else(|| "invalid stage name".to_string())?;
            let fresh = QuarantineJournal {
                version: 1,
                name,
                data,
                deleting: false,
                pid,
                host,
                boot_id,
                machine_id,
            };
            write_quarantine_journal(original, &fresh, true)?;
            (fresh, true)
        }
    };
    let parent = original
        .parent()
        .ok_or_else(|| "stage has no parent".to_string())?;
    let trash_path = fresh_trash_path(parent);
    if let Err(e) = fs::rename(original, &trash_path) {
        if wrote_fresh {
            let _ = fs::remove_file(original.join(QUARANTINE_NOTE));
        } else {
            let mut released = journal;
            released.pid = 0;
            let _ = write_quarantine_journal(original, &released, false);
        }
        return Err(format!("quarantine rename: {e}"));
    }
    Ok(Some(QuarantineEntry {
        path: trash_path,
        original: original.to_path_buf(),
        journal,
    }))
}

fn claim_quarantine<T: Serialize + for<'de> Deserialize<'de> + Clone>(
    entry: &QuarantineEntry<T>,
    machine: &MachineContext,
) -> Option<QuarantineEntry<T>> {
    let seen = read_quarantine_journal::<T>(&entry.path)?;
    if quarantine_owner_alive(&seen, machine) {
        return None;
    }
    let (pid, host, boot_id, machine_id) = current_owner_identity(machine);
    let journal = QuarantineJournal {
        pid,
        host,
        boot_id,
        machine_id,
        ..seen
    };
    let parent = entry.path.parent()?;
    let new_path = fresh_trash_path(parent);
    write_quarantine_journal(&entry.path, &journal, false).ok()?;
    fs::rename(&entry.path, &new_path).ok()?;
    write_quarantine_journal(&new_path, &journal, false).ok()?;
    Some(QuarantineEntry {
        path: new_path,
        original: entry.original.clone(),
        journal,
    })
}

fn release_quarantine<T: Serialize + Clone>(entry: &QuarantineEntry<T>) {
    if entry.path.exists() {
        let mut released = entry.journal.clone();
        released.pid = 0;
        let _ = write_quarantine_journal(&entry.path, &released, false);
    }
}

fn restore_quarantine<T>(entry: &QuarantineEntry<T>) -> bool {
    if entry.journal.deleting || entry.original.exists() {
        return false;
    }
    if fs::rename(&entry.path, &entry.original).is_err() {
        return false;
    }
    let _ = fs::remove_file(entry.original.join(QUARANTINE_NOTE));
    true
}

fn delete_quarantine<T: Serialize + Clone>(entry: &mut QuarantineEntry<T>) -> Result<(), String> {
    entry.journal.deleting = true;
    write_quarantine_journal(&entry.path, &entry.journal, false)?;
    let rd = fs::read_dir(&entry.path).map_err(|e| format!("read trash dir: {e}"))?;
    for child in rd.flatten() {
        let name = child.file_name().to_string_lossy().into_owned();
        if name == QUARANTINE_NOTE {
            continue;
        }
        remove_tree_writable(&child.path())?;
    }
    let _ = fs::remove_file(entry.path.join(QUARANTINE_NOTE));
    fs::remove_dir(&entry.path).map_err(|e| format!("rmdir trash: {e}"))
}

// ---------------------------------------------------------------------------
// Staged Runtimes Keep-List & Re-Plan (100% parity with src/staged-runtimes.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stage {
    path: String,
    name: String,
    at: i64,
    finished: bool,
    prior: Option<String>,
    kept_aside: bool,
}

fn canonical_even_missing(p: &Path) -> PathBuf {
    let mut at = resolve_lexical(p);
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    for _ in 0..256 {
        if let Ok(real) = fs::canonicalize(&at) {
            let mut out = real;
            for seg in rest.into_iter().rev() {
                out.push(seg);
            }
            return out;
        }
        let Some(name) = at.file_name().map(|s| s.to_os_string()) else {
            break;
        };
        let Some(up) = at.parent() else { break };
        if up == at {
            break;
        }
        rest.push(name);
        at = up.to_path_buf();
    }
    resolve_lexical(p)
}

fn read_stage_dir(path: &Path, name: &str, fallback_at: Option<i64>) -> Stage {
    let journal_file = if name.starts_with("browser-") {
        path.join("deployment.json")
    } else {
        path.join("update.json")
    };
    let journal: Option<serde_json::Value> = fs::read_to_string(&journal_file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let stamp = journal
        .as_ref()
        .and_then(|j| {
            j.get("deployedAt")
                .or_else(|| j.get("startedAt"))
                .or_else(|| j.get("createdAt"))
                .and_then(|v| v.as_str())
        })
        .and_then(parse_iso_ms);
    let at = stamp.unwrap_or_else(|| fallback_at.or_else(|| mtime_ms(path)).unwrap_or(0));
    let finished = if name.starts_with("browser-") {
        journal
            .as_ref()
            .and_then(|j| j.get("phase").and_then(|v| v.as_str()))
            == Some("deployed")
    } else {
        journal
            .as_ref()
            .and_then(|j| j.get("finishedAt").and_then(|v| v.as_str()))
            .is_some()
    };
    let prior = journal.as_ref().and_then(|j| {
        j.get("priorRuntime")
            .and_then(|v| v.as_str())
            .or_else(|| {
                j.get("from")
                    .and_then(|f| f.get("dist"))
                    .and_then(|v| v.as_str())
            })
            .map(String::from)
    });
    let kept_aside = fs::read_dir(path)
        .map(|rd| {
            rd.flatten().any(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.starts_with("orders.kept.") || n.starts_with("orders.unreadable.")
            })
        })
        .unwrap_or(true);
    Stage {
        path: path.to_string_lossy().into_owned(),
        name: name.to_string(),
        at,
        finished,
        prior,
        kept_aside,
    }
}

fn list_staged_runtimes(state_dir: &Path) -> Vec<Stage> {
    let root = canonical_even_missing(&state_dir.join("staged-upgrades"));
    let Ok(rd) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut stages = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("browser-") && !name.starts_with("release-") {
            continue;
        }
        let p = root.join(&name);
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        stages.push(read_stage_dir(&p, &name, None));
    }
    stages.sort_by_key(|a| std::cmp::Reverse(a.at));
    stages
}

fn is_arg_boundary(byte: Option<u8>) -> bool {
    match byte {
        None => true,
        Some(b) => b == 0 || b == b'"' || b == b'\'' || b.is_ascii_whitespace(),
    }
}

fn is_runtime_process_name(name: &str) -> bool {
    let base = name.strip_suffix(".exe").unwrap_or(name);
    matches!(
        base,
        "node" | "nodejs" | "toolroll" | "standing-orders" | "toolroll-engine"
    )
}

fn collect_matching_scripts(args: &str, bases: &HashSet<String>, scripts: &mut HashSet<String>) {
    const SCRIPT_SUFFIXES: &[&str] = &[
        "/runtime/dist/cli.js",
        "/runtime/dist/bin.js",
        "/runtime/dist/storage-sweep-child.js",
        "/runtime/node_modules/toolroll/dist/cli.js",
        "/runtime/node_modules/toolroll/dist/bin.js",
        "/runtime/node_modules/toolroll/dist/storage-sweep-child.js",
        "/runtime/node_modules/standing-orders/dist/cli.js",
        "/runtime/node_modules/standing-orders/dist/bin.js",
        "/runtime/node_modules/standing-orders/dist/storage-sweep-child.js",
        "/node_modules/toolroll/dist/cli.js",
        "/node_modules/toolroll/dist/bin.js",
        "/node_modules/toolroll/dist/storage-sweep-child.js",
        "/node_modules/standing-orders/dist/cli.js",
        "/node_modules/standing-orders/dist/bin.js",
        "/node_modules/standing-orders/dist/storage-sweep-child.js",
        "/dist/cli.js",
        "/dist/bin.js",
        "/dist/storage-sweep-child.js",
    ];
    const ENGINE_PREFIXES: &[&str] = &[
        "/runtime/dist/engine/",
        "/runtime/node_modules/toolroll/dist/engine/",
        "/runtime/node_modules/standing-orders/dist/engine/",
        "/node_modules/toolroll/dist/engine/",
        "/node_modules/standing-orders/dist/engine/",
        "/dist/engine/",
    ];
    let bytes = args.as_bytes();
    for base in bases {
        for suffix in SCRIPT_SUFFIXES {
            let needle = format!("{base}{suffix}");
            let mut offset = 0usize;
            while let Some(pos) = args[offset..].find(&needle) {
                let start = offset + pos;
                let end = start + needle.len();
                let before = start.checked_sub(1).and_then(|i| bytes.get(i).copied());
                let after = bytes.get(end).copied();
                if is_arg_boundary(before) && is_arg_boundary(after) {
                    scripts.insert(needle.clone());
                }
                offset = end;
            }
        }
        for ep in ENGINE_PREFIXES {
            let needle = format!("{base}{ep}");
            let mut offset = 0usize;
            while let Some(pos) = args[offset..].find(&needle) {
                let start = offset + pos;
                let before = start.checked_sub(1).and_then(|i| bytes.get(i).copied());
                let mut end = start + needle.len();
                while end < bytes.len() && !is_arg_boundary(Some(bytes[end])) {
                    end += 1;
                }
                if is_arg_boundary(before) {
                    let cand = &args[start..end];
                    if cand.ends_with("/toolroll-engine") {
                        scripts.insert(cand.to_string());
                    }
                }
                offset = end;
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn kern_argmax() -> usize {
    let mut mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
    let mut argmax: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    let rc = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            2,
            (&mut argmax as *mut libc::c_int).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc == 0 && argmax > 4096 {
        (argmax as usize).min(1024 * 1024)
    } else {
        262_144
    }
}

#[cfg(target_os = "macos")]
fn parse_kern_procargs2(buf: &[u8]) -> Option<String> {
    if buf.len() < 4 {
        return None;
    }
    let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if !(0..=65_536).contains(&argc) {
        return None;
    }
    let mut pos = 4usize;
    let mut parts: Vec<String> = Vec::new();
    // exec_path (NUL-terminated)
    let exec_end = buf[pos..]
        .iter()
        .position(|&b| b == 0)
        .map(|off| pos + off)
        .unwrap_or(buf.len());
    if exec_end > pos {
        parts.push(String::from_utf8_lossy(&buf[pos..exec_end]).into_owned());
    }
    pos = exec_end;
    // Skip NUL padding between exec_path and argv[0]
    while pos < buf.len() && buf[pos] == 0 {
        pos += 1;
    }
    // Extract ONLY the `argc` argv entries (never reading environment variables that follow).
    for _ in 0..argc {
        if pos >= buf.len() {
            break;
        }
        let end = buf[pos..]
            .iter()
            .position(|&b| b == 0)
            .map(|off| pos + off)
            .unwrap_or(buf.len());
        parts.push(String::from_utf8_lossy(&buf[pos..end]).into_owned());
        pos = end.saturating_add(1);
    }
    Some(parts.join("\0"))
}

#[cfg(target_os = "macos")]
fn read_process_args_for_pids(pids: &[u32]) -> Result<Vec<String>, String> {
    let cap = kern_argmax();
    let my_uid = unsafe { libc::geteuid() };
    let mut buf = vec![0u8; cap];
    let mut out = Vec::with_capacity(pids.len());
    for &pid in pids {
        if pid == 0 || pid > i32::MAX as u32 {
            continue;
        }
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as libc::c_int];
        let mut size = buf.len();
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                3,
                buf.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 {
            let errno = std::io::Error::last_os_error().raw_os_error();
            if matches!(errno, Some(libc::ESRCH) | Some(libc::EINVAL)) {
                // Process vanished or exited between census and sysctl.
                continue;
            }
            if matches!(errno, Some(libc::EPERM) | Some(libc::EACCES)) {
                // Check whether the target process belongs to another user (e.g. root);
                // a same-UID refusal fails closed so we never drop an unreadable Toolroll process.
                let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
                let expected = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
                let pret = unsafe {
                    libc::proc_pidinfo(
                        pid as libc::c_int,
                        libc::PROC_PIDTBSDINFO,
                        0,
                        (&mut info as *mut libc::proc_bsdinfo).cast(),
                        expected,
                    )
                };
                if pret < expected || info.pbi_uid != my_uid {
                    continue;
                }
            }
            return Err("Toolroll runtime process paths could not be read".to_string());
        }
        if let Some(args) = parse_kern_procargs2(&buf[..size]) {
            out.push(args);
        }
    }
    Ok(out)
}

#[cfg(target_os = "linux")]
fn read_process_args_for_pids(pids: &[u32]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for &pid in pids {
        match fs::read(format!("/proc/{pid}/cmdline")) {
            Ok(bytes) => out.push(String::from_utf8_lossy(&bytes).into_owned()),
            Err(e)
                if e.kind() == std::io::ErrorKind::NotFound
                    || e.raw_os_error() == Some(libc::ESRCH) => {}
            Err(_) => return Err("Toolroll runtime process paths could not be read".to_string()),
        }
    }
    Ok(out)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn read_process_args_for_pids(_pids: &[u32]) -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

/// Retain only recognized Toolroll entry scripts/binaries in candidate stages, never logging argv.
/// Fails closed with a fixed message if running process arguments cannot be read.
pub fn runtime_script_paths(
    state_dir: &Path,
    only_pids: Option<&[u32]>,
    pre_census: Option<&[NativeProcRow]>,
) -> Result<Vec<String>, String> {
    let stages = list_staged_runtimes(state_dir);
    let real_root = canonical_even_missing(&state_dir.join("staged-upgrades"));
    let trash = quarantine_entries::<Stage>(&real_root);
    let mut bases: HashSet<String> = HashSet::new();
    for one in &stages {
        bases.insert(one.path.clone());
        bases.insert(
            state_dir
                .join("staged-upgrades")
                .join(&one.name)
                .to_string_lossy()
                .into_owned(),
        );
    }
    for one in &trash {
        bases.insert(one.path.to_string_lossy().into_owned());
        bases.insert(one.original.to_string_lossy().into_owned());
        bases.insert(
            state_dir
                .join("staged-upgrades")
                .join(&one.journal.name)
                .to_string_lossy()
                .into_owned(),
        );
    }
    if bases.is_empty() {
        return Ok(Vec::new());
    }
    let owned_census;
    let census: &[NativeProcRow] = match pre_census {
        Some(c) => c,
        None => {
            owned_census = native_process_census()
                .map_err(|_| "Toolroll runtime process paths could not be read".to_string())?;
            &owned_census
        }
    };
    let pids: Vec<u32> = census
        .iter()
        .filter(|row| {
            is_runtime_process_name(&row.name)
                && only_pids.is_none_or(|only| only.contains(&row.pid))
        })
        .map(|row| row.pid)
        .collect();
    if pids.is_empty() {
        return Ok(Vec::new());
    }
    let arg_chunks = read_process_args_for_pids(&pids)?;
    let mut scripts = HashSet::new();
    for chunk in &arg_chunks {
        collect_matching_scripts(chunk, &bases, &mut scripts);
    }
    Ok(scripts.into_iter().collect())
}

/// Discover every path a staged runtime may currently be running from:
/// - `extra` paths
/// - `current_exe()`
/// - LaunchAgents (`~/Library/LaunchAgents/com.{toolroll,standing-orders}.*`) across all `homes`
/// - Installed CLI links (`PATH`, `~/.local/bin`, `~/bin`, `/usr/local/bin`, `/opt/homebrew/bin`,
///   and `~/.nvm/versions/node/*/bin` across all `homes` and `path_envs`, for `toolroll` and
///   `standing-orders`, counting symlink targets even if dangling)
/// - Running Toolroll entry scripts (`runtime_script_paths`, failing closed if unreadable!).
pub fn runtimes_in_use(
    state_dir: &Path,
    home: &Path,
    path_env: &str,
    extra: &[PathBuf],
) -> Result<Vec<PathBuf>, String> {
    runtimes_in_use_from_roots(state_dir, &[home.to_path_buf()], &[path_env], extra)
}

/// Union-based runtime discovery across one or more home roots and PATH strings.
/// Production sweeps always include the service's own home and PATH; caller-supplied roots may
/// only add to this set and never narrow it.
pub fn runtimes_in_use_from_roots(
    state_dir: &Path,
    homes: &[PathBuf],
    path_envs: &[&str],
    extra: &[PathBuf],
) -> Result<Vec<PathBuf>, String> {
    let mut found: Vec<PathBuf> = extra.to_vec();
    if let Ok(exe) = std::env::current_exe() {
        found.push(exe);
    }

    let mut unique_homes: Vec<PathBuf> = Vec::new();
    let mut seen_homes: HashSet<PathBuf> = HashSet::new();
    for h in homes {
        if !h.as_os_str().is_empty() && seen_homes.insert(h.clone()) {
            unique_homes.push(h.clone());
        }
    }

    // Installed CLI links: PATH(s) + standard link folders + nvm global node bins.
    let mut link_dirs: Vec<PathBuf> = Vec::new();
    let mut seen_dirs: HashSet<PathBuf> = HashSet::new();
    for path_env in path_envs {
        for seg in path_env.split(':').filter(|s| !s.is_empty()) {
            let p = PathBuf::from(seg);
            if seen_dirs.insert(p.clone()) {
                link_dirs.push(p);
            }
        }
    }
    for home in &unique_homes {
        let agents = home.join("Library").join("LaunchAgents");
        if let Ok(rd) = fs::read_dir(&agents) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                if n.starts_with("com.toolroll.") || n.starts_with("com.standing-orders.") {
                    if let Ok(txt) = fs::read_to_string(e.path()) {
                        for seg in txt.split("<string>").skip(1) {
                            if let Some(val) = seg.split("</string>").next() {
                                if val.contains("staged-upgrades") {
                                    found.push(PathBuf::from(val));
                                }
                            }
                        }
                    }
                }
            }
        }
        for d in [home.join(".local").join("bin"), home.join("bin")] {
            if seen_dirs.insert(d.clone()) {
                link_dirs.push(d);
            }
        }
        let nvm_nodes = home.join(".nvm").join("versions").join("node");
        if let Ok(rd) = fs::read_dir(&nvm_nodes) {
            for e in rd.flatten() {
                let bin_dir = e.path().join("bin");
                if seen_dirs.insert(bin_dir.clone()) {
                    link_dirs.push(bin_dir);
                }
            }
        }
    }
    for d in [
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/opt/homebrew/bin"),
    ] {
        if seen_dirs.insert(d.clone()) {
            link_dirs.push(d);
        }
    }
    for dir in &link_dirs {
        for bin in ["toolroll", "standing-orders"] {
            let cmd = dir.join(bin);
            if fs::symlink_metadata(&cmd).is_err() {
                continue;
            }
            found.push(cmd.clone());
            if let Ok(target) = fs::read_link(&cmd) {
                let resolved = if target.is_absolute() {
                    target
                } else {
                    resolve_lexical(&dir.join(target))
                };
                found.push(resolved);
            }
        }
    }

    for script in runtime_script_paths(state_dir, None, None)? {
        found.push(PathBuf::from(script));
    }
    Ok(found)
}

struct StagePlanResult {
    go: Vec<Stage>,
    refused: Option<String>,
}

fn stage_of_path<'a>(stages: &'a [Stage], p: &Path) -> Option<&'a Stage> {
    let cand_lex = resolve_lexical(p);
    let cand_real = canonical_even_missing(p);
    for st in stages {
        let base_lex = Path::new(&st.path);
        let base_real = canonical_even_missing(base_lex);
        for cand in [&cand_lex, &cand_real] {
            for base in [base_lex, base_real.as_path()] {
                if cand == base || cand.starts_with(base) {
                    return Some(st);
                }
            }
        }
    }
    None
}

fn compute_stage_plan(state_dir: &Path, in_use: &[PathBuf], now_ms: i64) -> StagePlanResult {
    let mut stages = list_staged_runtimes(state_dir);
    let real_root = canonical_even_missing(&state_dir.join("staged-upgrades"));
    let trash = quarantine_entries::<Stage>(&real_root);
    // Quarantined stages retain their original identity for current/previous/newest protection!
    for one in &trash {
        let orig_str = one.original.to_string_lossy().into_owned();
        if !stages.iter().any(|s| s.path == orig_str) {
            let mut facts = if one.journal.deleting {
                one.journal.data.clone()
            } else {
                read_stage_dir(&one.path, &one.journal.name, Some(one.journal.data.at))
            };
            facts.path = orig_str;
            stages.push(facts);
        }
    }
    stages.sort_by_key(|a| std::cmp::Reverse(a.at));
    if stages.is_empty() {
        return StagePlanResult {
            go: Vec::new(),
            refused: None,
        };
    }

    let mapped_paths: Vec<PathBuf> = in_use
        .iter()
        .map(|p| {
            for one in &trash {
                if p == &one.path || p.starts_with(&one.path) {
                    if let Ok(rel) = p.strip_prefix(&one.path) {
                        return one.original.join(rel);
                    }
                }
            }
            p.clone()
        })
        .collect();

    let mut current_paths: Vec<String> = Vec::new();
    let mut keep: HashSet<String> = HashSet::new();
    for p in &mapped_paths {
        if let Some(st) = stage_of_path(&stages, p) {
            if keep.insert(st.path.clone()) {
                current_paths.push(st.path.clone());
            }
        }
    }
    if current_paths.is_empty() {
        return StagePlanResult {
            go: Vec::new(),
            refused: Some(
                "no staged runtime is in use, so which one runs now is unknown".to_string(),
            ),
        };
    }
    for cur_path in &current_paths {
        let Some(cur) = stages.iter().find(|s| &s.path == cur_path) else {
            continue;
        };
        let prior = cur
            .prior
            .as_deref()
            .and_then(|p| stage_of_path(&stages, Path::new(p)))
            .or_else(|| {
                stages
                    .iter()
                    .find(|other| other.finished && other.path != cur.path && other.at < cur.at)
            });
        if let Some(p) = prior {
            keep.insert(p.path.clone());
        }
    }
    if let Some(newest) = stages.first() {
        keep.insert(newest.path.clone());
    }
    for st in &stages {
        if st.kept_aside || (!st.finished && now_ms - st.at < UNFINISHED_STAGE_KEEP_MS) {
            keep.insert(st.path.clone());
        }
    }
    let go = stages
        .into_iter()
        .filter(|s| !keep.contains(&s.path))
        .collect();
    StagePlanResult { go, refused: None }
}

type QuarantineHook<'a> = &'a dyn Fn(&Path, &Path);

#[allow(clippy::too_many_arguments)]
fn sweep_staged_runtimes_for(
    state_dir: &Path,
    now_ms: i64,
    machine: &MachineContext,
    read_in_use: &dyn Fn() -> Result<Vec<PathBuf>, String>,
    spare: &dyn Fn(&Path) -> bool,
    on_quarantined: Option<QuarantineHook<'_>>,
) -> SweepPart {
    let root = state_dir.join("staged-upgrades");
    let Ok(real_root) = fs::canonicalize(&root) else {
        return SweepPart {
            kind: "runtimes".to_string(),
            count: 0,
            bytes: 0,
            failed: 0,
            more: None,
            problem: None,
            items: Vec::new(),
        };
    };

    let mut removed: Vec<String> = Vec::new();
    let mut bytes = 0u64;
    let mut failed = 0usize;

    let finish_trash = |mut trash: QuarantineEntry<Stage>,
                        sz: u64,
                        removed: &mut Vec<String>,
                        bytes: &mut u64,
                        failed: &mut usize| {
        if let Some(hook) = on_quarantined {
            hook(&trash.original, &trash.path);
        }
        let orig_str = trash.original.to_string_lossy().into_owned();
        let should_keep = if trash.journal.deleting {
            false
        } else {
            match read_in_use() {
                Err(_) => true,
                Ok(in_use_now) => {
                    let again = compute_stage_plan(state_dir, &in_use_now, now_ms);
                    again.refused.is_some()
                        || !again.go.iter().any(|s| s.path == orig_str)
                        || spare(&trash.original)
                        || spare(&trash.path)
                }
            }
        };
        if should_keep {
            if !restore_quarantine(&trash) {
                *failed += 1;
            }
            release_quarantine(&trash);
            return;
        }
        match delete_quarantine(&mut trash) {
            Ok(()) => {
                *bytes = bytes.saturating_add(sz);
                removed.push(orig_str);
            }
            Err(_) => {
                *failed += 1;
                release_quarantine(&trash);
            }
        }
    };

    // Resume any leftover quarantined stages from earlier interrupted sweeps.
    for entry in quarantine_entries::<Stage>(&real_root) {
        if let Some(claimed) = claim_quarantine(&entry, machine) {
            let sz = checkout_disk_bytes(&claimed.path);
            finish_trash(claimed, sz, &mut removed, &mut bytes, &mut failed);
        }
    }

    let first_in_use = match read_in_use() {
        Ok(u) => u,
        Err(why) => {
            return SweepPart {
                kind: "runtimes".to_string(),
                count: removed.len(),
                bytes,
                failed,
                more: None,
                problem: Some(format!("kept every staged runtime: {why}")),
                items: removed.into_iter().take(ITEMS_MAX).collect(),
            };
        }
    };
    let first = compute_stage_plan(state_dir, &first_in_use, now_ms);
    if let Some(refused) = first.refused {
        return SweepPart {
            kind: "runtimes".to_string(),
            count: removed.len(),
            bytes,
            failed,
            more: None,
            problem: Some(format!("kept every staged runtime: {refused}")),
            items: removed.into_iter().take(ITEMS_MAX).collect(),
        };
    }

    for one in first.go {
        let one_path = PathBuf::from(&one.path);
        // Re-plan right before quarantining this stage (catches mid-scan rollback or new CLI/MCP process!).
        let again_in_use = match read_in_use() {
            Ok(u) => u,
            Err(_) => continue,
        };
        let again = compute_stage_plan(state_dir, &again_in_use, now_ms);
        if again.refused.is_some()
            || !again.go.iter().any(|s| s.path == one.path)
            || spare(&one_path)
        {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&one_path) else {
            continue;
        };
        if meta.file_type().is_symlink() || one_path.parent() != Some(real_root.as_path()) {
            continue;
        }
        let sz = checkout_disk_bytes(&one_path);
        match quarantine_dir(&one_path, one, machine) {
            Ok(Some(trash)) => finish_trash(trash, sz, &mut removed, &mut bytes, &mut failed),
            Ok(None) => {}
            Err(_) => {
                if one_path.exists() {
                    failed += 1;
                }
            }
        }
    }

    let count = removed.len();
    SweepPart {
        kind: "runtimes".to_string(),
        count,
        bytes,
        failed,
        more: None,
        problem: None,
        items: removed.into_iter().take(ITEMS_MAX).collect(),
    }
}

// ---------------------------------------------------------------------------
// Orphan Process Sweep (100% parity with src/orphan-sweep.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct OrphanSweepRoot {
    pub path: String,
    pub kind: &'static str, // "checkout" | "test temp"
    pub born_before: Option<i64>,
    pub repo: Option<String>,
    pub task_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ProtectedProcs {
    pub pids: HashSet<u32>,
    pub groups: HashSet<u32>,
}

#[derive(Debug, Clone)]
pub struct OrphanTarget {
    pub row: NativeProcRow,
    pub root: OrphanSweepRoot,
    pub orphan_pid: u32,
}

#[derive(Debug, Clone)]
pub struct OrphanLedgerEntry {
    pub at: String,
    pub actor: String,
    pub repo: Option<String>,
    pub task_id: Option<String>,
    pub detail: String,
}

pub fn duration_words(ms: i64) -> String {
    let minutes = (ms.max(0) as f64 / 60_000.0).round() as i64;
    if minutes < 60 {
        format!("{minutes} min")
    } else {
        let hours = (minutes as f64 / 60.0).round() as i64;
        if hours < 48 {
            format!("{hours} h")
        } else {
            format!("{} days", (hours as f64 / 24.0).round() as i64)
        }
    }
}

pub fn protected_processes(census: &[NativeProcRow], self_pid: u32) -> ProtectedProcs {
    let by_pid: HashMap<u32, &NativeProcRow> = census.iter().map(|r| (r.pid, r)).collect();
    let mut pids = HashSet::new();
    pids.insert(1);
    pids.insert(self_pid);
    #[cfg(unix)]
    {
        let ppid = unsafe { libc::getppid() };
        if ppid > 0 {
            pids.insert(ppid as u32);
        }
    }
    let mut cur = by_pid.get(&self_pid).copied();
    for _ in 0..64 {
        let Some(row) = cur else { break };
        pids.insert(row.pid);
        if row.ppid <= 1 {
            break;
        }
        cur = by_pid.get(&row.ppid).copied();
    }
    let mut groups = HashSet::new();
    for &pid in &pids {
        if let Some(row) = by_pid.get(&pid) {
            groups.insert(row.pgid);
        }
    }
    ProtectedProcs { pids, groups }
}

fn orphan_root_of<'a>(
    loc: Option<&LocatedProc>,
    roots: &'a [OrphanSweepRoot],
) -> Option<&'a OrphanSweepRoot> {
    let loc = loc?;
    for at_opt in [loc.cwd.as_deref(), loc.exe.as_deref()] {
        let Some(at_str) = at_opt.filter(|s| !s.is_empty()) else {
            continue;
        };
        let at_path = Path::new(at_str);
        for root in roots {
            for base in path_forms(Path::new(&root.path)) {
                if base == Path::new("/") || base.as_os_str().is_empty() {
                    continue;
                }
                if at_path == base || at_path.starts_with(&base) {
                    return Some(root);
                }
            }
        }
    }
    None
}

pub fn orphan_targets(
    census: &[NativeProcRow],
    located: &HashMap<u32, LocatedProc>,
    roots: &[OrphanSweepRoot],
    guard: &ProtectedProcs,
) -> Vec<OrphanTarget> {
    let safe = |row: &NativeProcRow| -> bool {
        row.pid > 1
            && !row.has_tty
            && !guard.pids.contains(&row.pid)
            && !guard.groups.contains(&row.pgid)
    };
    let mut out: HashMap<u32, OrphanTarget> = HashMap::new();
    for row in census {
        if row.ppid != 1 || !safe(row) {
            continue;
        }
        let Some(root) = orphan_root_of(located.get(&row.pid), roots) else {
            continue;
        };
        if let Some(born_before) = root.born_before {
            if row.born_ms <= 0 || row.born_ms > born_before + BIRTH_SLACK_MS {
                continue;
            }
        }
        out.insert(
            row.pid,
            OrphanTarget {
                row: row.clone(),
                root: root.clone(),
                orphan_pid: row.pid,
            },
        );
    }
    let mut children: HashMap<u32, Vec<&NativeProcRow>> = HashMap::new();
    for row in census {
        children.entry(row.ppid).or_default().push(row);
    }
    let tops: Vec<OrphanTarget> = out.values().cloned().collect();
    for top in tops {
        let mut stack: Vec<&NativeProcRow> =
            children.get(&top.row.pid).cloned().unwrap_or_default();
        while let Some(child) = stack.pop() {
            if out.contains_key(&child.pid) || !safe(child) {
                continue;
            }
            out.insert(
                child.pid,
                OrphanTarget {
                    row: child.clone(),
                    root: top.root.clone(),
                    orphan_pid: top.orphan_pid,
                },
            );
            if let Some(grand) = children.get(&child.pid) {
                stack.extend(grand.iter().copied());
            }
        }
    }
    let mut list: Vec<OrphanTarget> = out.into_values().collect();
    list.sort_by_key(|t| t.row.pid);
    list
}

fn owner_still_running(census: &[NativeProcRow], owner_pid: u32, started_at: i64) -> bool {
    census
        .iter()
        .find(|r| r.pid == owner_pid)
        .is_some_and(|r| r.born_ms == 0 || (r.born_ms - started_at).abs() <= BIRTH_SLACK_MS)
}

fn collect_orphan_roots(
    conn: &Connection,
    pool_root: Option<&Path>,
    temp_roots: &[PathBuf],
    census: &[NativeProcRow],
    now_ms: i64,
    machine: &MachineContext,
) -> Vec<OrphanSweepRoot> {
    let mut roots = Vec::new();
    if pool_root.is_some() {
        if let Ok(wts) = list_worktrees_conn(conn) {
            for row in wts {
                if row.released_at.is_none()
                    || row.runner.is_some()
                    || !Path::new(&row.path).exists()
                {
                    continue;
                }
                if !matches!(
                    check_worktree_occupancy(Path::new(&row.path), machine, &NativeProcessProbe),
                    crate::liveness::WorktreeOccupancy::Unheld
                ) {
                    continue;
                }
                if let Some(tr) = row.task_ref {
                    let has_open_run = conn
                        .query_row(
                            "SELECT 1 FROM run WHERE task_ref = ?1 AND finished_at IS NULL LIMIT 1",
                            [tr],
                            |r| r.get::<_, i64>(0),
                        )
                        .optional()
                        .ok()
                        .flatten()
                        .is_some();
                    if has_open_run {
                        continue;
                    }
                }
                let Some(released_ms) = row.released_at.as_deref().and_then(parse_iso_ms) else {
                    continue;
                };
                let task_id: Option<String> = row.task_ref.and_then(|tr| {
                    conn.query_row(
                        "SELECT external_id FROM task_ref WHERE id = ?1",
                        [tr],
                        |r| r.get(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
                });
                roots.push(OrphanSweepRoot {
                    path: row.path,
                    kind: "checkout",
                    born_before: Some(released_ms),
                    repo: Some(row.repo),
                    task_id,
                });
            }
        }
    }

    let mut seen_dev_ino: HashSet<(u64, u64)> = HashSet::new();
    for root in temp_roots {
        let Ok(rd) = fs::read_dir(root) else {
            continue;
        };
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !is_test_temp(&name) {
                continue;
            }
            let p = root.join(&name);
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
            use std::os::unix::fs::MetadataExt;
            if !seen_dev_ino.insert((meta.dev(), meta.ino())) {
                continue;
            }
            let gone = match temp_owner(&p) {
                TempOwnerCheck::Owned(owner_pid, started_at) => {
                    !owner_still_running(census, owner_pid, started_at)
                }
                TempOwnerCheck::Uninspectable => false,
                TempOwnerCheck::None => folder_touched_ms(&p).is_some_and(|t| now_ms - t > DAY_MS),
            };
            if gone {
                roots.push(OrphanSweepRoot {
                    path: p.to_string_lossy().into_owned(),
                    kind: "test temp",
                    born_before: None,
                    repo: None,
                    task_id: None,
                });
            }
        }
    }
    roots
}

type LocateProcsFn<'a> = &'a dyn Fn(&[u32]) -> Result<HashMap<u32, LocatedProc>, String>;

#[allow(clippy::too_many_arguments)]
fn sweep_orphans_with_obs(
    conn: &Connection,
    pool_root: Option<&Path>,
    temp_roots: &[PathBuf],
    actor: &str,
    now_ms: i64,
    machine: &MachineContext,
    spare: &dyn Fn(&Path) -> bool,
    read_census: &dyn Fn() -> Result<Vec<NativeProcRow>, String>,
    locate: LocateProcsFn<'_>,
    send_signal: &dyn Fn(u32, libc::c_int) -> Result<(), String>,
    self_pid: u32,
    grace_ms: u64,
) -> (SweepPart, Vec<OrphanLedgerEntry>) {
    let empty_with_problem = |prob: String| {
        (
            SweepPart {
                kind: "orphans".to_string(),
                count: 0,
                bytes: 0,
                failed: 0,
                more: None,
                problem: Some(prob),
                items: Vec::new(),
            },
            Vec::new(),
        )
    };
    let census = match read_census() {
        Ok(c) => c,
        Err(_) => return empty_with_problem("the process list couldn't be read".to_string()),
    };
    let roots_now = |rows: &[NativeProcRow]| -> Vec<OrphanSweepRoot> {
        collect_orphan_roots(conn, pool_root, temp_roots, rows, now_ms, machine)
            .into_iter()
            .filter(|r| !spare(Path::new(&r.path)))
            .collect()
    };
    let roots = roots_now(&census);
    if roots.is_empty() {
        return (
            SweepPart {
                kind: "orphans".to_string(),
                count: 0,
                bytes: 0,
                failed: 0,
                more: None,
                problem: None,
                items: Vec::new(),
            },
            Vec::new(),
        );
    }
    let guard = protected_processes(&census, self_pid);
    let orphan_pids: Vec<u32> = census
        .iter()
        .filter(|r| {
            r.ppid == 1
                && r.pid > 1
                && !r.has_tty
                && !guard.pids.contains(&r.pid)
                && !guard.groups.contains(&r.pgid)
        })
        .map(|r| r.pid)
        .collect();
    let located = match locate(&orphan_pids) {
        Ok(l) => l,
        Err(e) => return empty_with_problem(format!("working folders couldn't be read: {e}")),
    };
    let first = orphan_targets(&census, &located, &roots, &guard);
    if first.is_empty() {
        return (
            SweepPart {
                kind: "orphans".to_string(),
                count: 0,
                bytes: 0,
                failed: 0,
                more: None,
                problem: None,
                items: Vec::new(),
            },
            Vec::new(),
        );
    }

    // Second look right before signaling: same pid, same birth time, still an orphan (or child of one),
    // still inside the same root, and still not spared.
    let fresh = match read_census() {
        Ok(c) => c,
        Err(e) => return empty_with_problem(format!("a second look failed: {e}")),
    };
    let fresh_guard = protected_processes(&fresh, self_pid);
    let fresh_orphan_pids: Vec<u32> = fresh
        .iter()
        .filter(|r| r.ppid == 1)
        .map(|r| r.pid)
        .collect();
    let fresh_located = match locate(&fresh_orphan_pids) {
        Ok(l) => l,
        Err(e) => return empty_with_problem(format!("a second look failed: {e}")),
    };
    let before: HashMap<u32, &OrphanTarget> = first.iter().map(|t| (t.row.pid, t)).collect();
    let again: Vec<OrphanTarget> =
        orphan_targets(&fresh, &fresh_located, &roots_now(&fresh), &fresh_guard)
            .into_iter()
            .filter(|one| {
                before.get(&one.row.pid).is_some_and(|was| {
                    (was.row.born_ms - one.row.born_ms).abs() <= BIRTH_SLACK_MS
                        && was.root.path == one.root.path
                })
            })
            .collect();
    if again.is_empty() {
        return (
            SweepPart {
                kind: "orphans".to_string(),
                count: 0,
                bytes: 0,
                failed: 0,
                more: None,
                problem: None,
                items: Vec::new(),
            },
            Vec::new(),
        );
    }

    // Send SIGTERM, wait up to grace_ms checking same-pid+birth, then SIGKILL ONLY confirmed stragglers.
    // If the final process census fails, NEVER escalate to SIGKILL (PIDs could have been reused);
    // stop escalation and surface a partial result.
    for t in &again {
        let _ = send_signal(t.row.pid, libc::SIGTERM);
    }
    let remaining = || -> Result<Vec<&OrphanTarget>, String> {
        let rows = read_census()?;
        let alive: HashMap<u32, &NativeProcRow> = rows.iter().map(|r| (r.pid, r)).collect();
        Ok(again
            .iter()
            .filter(|one| {
                alive
                    .get(&one.row.pid)
                    .is_some_and(|now| (now.born_ms - one.row.born_ms).abs() <= BIRTH_SLACK_MS)
            })
            .collect())
    };
    let deadline = Instant::now() + Duration::from_millis(grace_ms);
    let mut census_error: Option<String>;
    let mut left: Vec<&OrphanTarget>;
    loop {
        match remaining() {
            Ok(still_alive) => {
                census_error = None;
                left = still_alive;
                if left.is_empty() || Instant::now() >= deadline {
                    break;
                }
            }
            Err(err) => {
                census_error = Some(err);
                left = Vec::new();
                if Instant::now() >= deadline {
                    break;
                }
            }
        }
        let rem = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(rem.min(Duration::from_millis(100)));
    }
    let killed_pids: HashSet<u32> = if census_error.is_none() {
        for t in &left {
            let _ = send_signal(t.row.pid, libc::SIGKILL);
        }
        left.iter().map(|t| t.row.pid).collect()
    } else {
        HashSet::new()
    };

    let at_iso = iso_from_ms(now_ms);
    let mut items = Vec::new();
    let mut ledger = Vec::new();
    for one in &again {
        let ran_ms = (now_ms - one.row.born_ms).max(0);
        let where_base = Path::new(&one.root.path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&one.root.path);
        let was_killed = killed_pids.contains(&one.row.pid);
        if census_error.is_none() {
            items.push(format!(
                "{} ({}), {}, in {}",
                one.row.name,
                one.row.pid,
                duration_words(ran_ms),
                one.root.path
            ));
        }
        let kind_word = if one.root.kind == "checkout" {
            "checkout"
        } else {
            "test temp folder"
        };
        let ancestry = if one.orphan_pid == one.row.pid {
            "; its parent had gone".to_string()
        } else {
            format!("; started by orphan {}", one.orphan_pid)
        };
        let sigkill_note = if census_error.is_some() {
            "; sent SIGTERM; skipped SIGKILL (process census failed)"
        } else if was_killed {
            "; needed SIGKILL"
        } else {
            ""
        };
        ledger.push(OrphanLedgerEntry {
            at: at_iso.clone(),
            actor: actor.to_string(),
            repo: one.root.repo.clone(),
            task_id: one.root.task_id.clone(),
            detail: format!(
                "{} ({}) running {} from {kind_word} {where_base}{ancestry}{sigkill_note}",
                one.row.name,
                one.row.pid,
                duration_words(ran_ms),
            ),
        });
    }

    if let Some(err) = census_error {
        return (
            SweepPart {
                kind: "orphans".to_string(),
                count: 0,
                bytes: 0,
                failed: 0,
                more: None,
                problem: Some(format!(
                    "couldn't confirm process identity before SIGKILL: {err}"
                )),
                items: Vec::new(),
            },
            ledger,
        );
    }

    (
        SweepPart {
            kind: "orphans".to_string(),
            count: again.len(),
            bytes: 0,
            failed: 0,
            more: None,
            problem: None,
            items: items.into_iter().take(ITEMS_MAX).collect(),
        },
        ledger,
    )
}

fn os_send_signal(pid: u32, sig: libc::c_int) -> Result<(), String> {
    if pid <= 1 || pid > i32::MAX as u32 {
        return Ok(());
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, sig) };
    if rc == 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    if matches!(err.raw_os_error(), Some(libc::ESRCH) | Some(libc::EPERM)) {
        Ok(())
    } else {
        Err(err.to_string())
    }
}

fn record_orphan_ledger_entries_in_tx(
    tx: &Connection,
    entries: &[OrphanLedgerEntry],
) -> Result<(), String> {
    for entry in entries {
        tx.execute(
            "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) \
             VALUES (?1, ?2, ?3, ?4, NULL, 'orphan process stopped', 'stopped', 'work', ?5)",
            params![entry.at, entry.actor, entry.repo, entry.task_id, entry.detail],
        )
        .map_err(|e| format!("orphan ledger insert: {e}"))?;
    }
    Ok(())
}

pub fn sweep_words(parts: &[SweepPart]) -> String {
    let noun = |kind: &str, n: usize| -> &'static str {
        match (kind, n == 1) {
            ("test temp", true) => "test temp folder",
            ("test temp", false) => "test temp folders",
            ("orphans", true) => "leftover process",
            ("orphans", false) => "leftover processes",
            ("finished checkouts", true) => "finished task folder (one-time clean-up)",
            ("finished checkouts", false) => "finished task folders (one-time clean-up)",
            ("checkouts", true) => "task folder",
            ("checkouts", false) => "task folders",
            ("runtimes", true) => "staged runtime",
            ("runtimes", false) => "staged runtimes",
            ("dependencies", true) => "unused dependency install",
            ("dependencies", false) => "unused dependency installs",
            ("check history", true) => "old test result",
            ("check history", false) => "old test results",
            _ => "items",
        }
    };
    let checked = |kind: &str| -> &'static str {
        match kind {
            "test temp" => "test temp folders",
            "orphans" => "processes",
            "finished checkouts" => "finished task folders",
            "checkouts" => "task folders",
            "runtimes" => "staged runtimes",
            "dependencies" => "dependency installs",
            "check history" => "old test results",
            _ => "items",
        }
    };
    let list = |items: &[String]| -> String {
        if items.len() <= 1 {
            items.join("")
        } else {
            format!(
                "{} and {}",
                items[..items.len() - 1].join(", "),
                items.last().unwrap()
            )
        }
    };

    let removed: Vec<String> = parts
        .iter()
        .filter(|p| p.kind != "orphans" && p.count > 0)
        .map(|p| format!("{} {}", p.count, noun(&p.kind, p.count)))
        .collect();
    let stopped = parts.iter().find(|p| p.kind == "orphans" && p.count > 0);
    let bytes: u64 = parts
        .iter()
        .filter(|p| p.kind != "orphans" && p.count > 0)
        .map(|p| p.bytes)
        .sum();
    let failed: usize = parts.iter().map(|p| p.failed).sum();
    let problems: Vec<String> = parts
        .iter()
        .filter(|p| p.problem.is_some())
        .map(|p| checked(&p.kind).to_string())
        .collect();

    let mut said = Vec::new();
    if !removed.is_empty() {
        let b = if bytes > 0 {
            format!(", about {}", bytes_words(bytes))
        } else {
            String::new()
        };
        said.push(format!("Removed {}{b}.", list(&removed)));
    }
    if let Some(st) = stopped {
        said.push(format!(
            "Stopped {} {}.",
            st.count,
            noun("orphans", st.count)
        ));
    }
    if failed > 0 {
        said.push(format!("{failed} couldn't be removed."));
    }
    if !problems.is_empty() {
        said.push(format!("Couldn't check {}.", list(&problems)));
    }
    if said.is_empty() {
        "Nothing was due.".to_string()
    } else {
        said.join(" ")
    }
}

pub fn save_sweep_in_tx(conn: &Connection, record: &SweepRecord) -> Result<(), String> {
    let json_parts = serde_json::to_string(&record.parts).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "INSERT INTO storage_sweep (at, source, actor, result) VALUES (?1, ?2, ?3, ?4)",
        params![record.at, record.source, record.actor, json_parts],
    )
    .map_err(|e| format!("insert storage_sweep: {e}"))?;
    conn.execute(
        "DELETE FROM storage_sweep WHERE id NOT IN (SELECT id FROM storage_sweep ORDER BY id DESC LIMIT ?1)",
        [SWEEP_KEEP as i64],
    )
    .map_err(|e| format!("prune storage_sweep: {e}"))?;
    let did = record.parts.iter().any(|p| p.count > 0);
    let failed = record
        .parts
        .iter()
        .any(|p| p.failed > 0 || p.problem.is_some());
    let outcome = if failed {
        "partial"
    } else if did {
        "removed"
    } else {
        "nothing due"
    };
    let source = if record.source == "automatic" {
        "policy"
    } else {
        "request"
    };
    let detail = sweep_words(&record.parts);
    conn.execute(
        "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) \
         VALUES (?1, ?2, NULL, NULL, NULL, 'storage sweep', ?3, ?4, ?5)",
        params![record.at, record.actor, outcome, source, detail],
    )
    .map_err(|e| format!("storage sweep ledger: {e}"))?;
    Ok(())
}

#[derive(Debug, Clone, Default)]
pub struct SweepRunOptions {
    /// Additional home roots to include alongside the service's own home during runtime
    /// discovery (additive only — never replaces or narrows the service's own home).
    pub extra_homes: Vec<PathBuf>,
    /// Additional PATH entries to include alongside the service's own PATH during runtime
    /// discovery (additive only — never replaces or narrows the service's own PATH).
    pub extra_path_env: Option<String>,
    /// Cursor timestamp claimed by the scheduler (used to guard 1h retry rescheduling).
    pub claimed_at_ms: Option<i64>,
    /// Grace window in ms between SIGTERM and SIGKILL for orphan processes (default 10s).
    pub grace_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SweepClaim {
    pub claimed_at_ms: i64,
    pub owed: bool,
}

#[allow(clippy::too_many_arguments)]
fn run_sweep_walk(
    conn: &Connection,
    db_file: &Path,
    pool_root: Option<&Path>,
    home: &Path,
    service_path_env: Option<&str>,
    temp_roots: &[PathBuf],
    actor: &str,
    now_ms: i64,
    machine: &MachineContext,
    opts: &SweepRunOptions,
) -> Result<(Vec<SweepPart>, Vec<OrphanLedgerEntry>), String> {
    let state_dir = db_file.parent().unwrap_or_else(|| Path::new("/"));
    let deps_root = state_dir.join("deps");
    let census = native_process_census().ok();
    let spare = |p: &Path| live_work_uses(conn, &deps_root, now_ms, machine, p);

    let mut parts = Vec::new();
    parts.push(sweep_test_temp(
        temp_roots,
        now_ms,
        census.as_deref(),
        &spare,
    ));

    let locate_native = |pids: &[u32]| Ok(native_locate_processes(pids));
    let (orphan_part, orphan_ledger) = sweep_orphans_with_obs(
        conn,
        pool_root,
        temp_roots,
        actor,
        now_ms,
        machine,
        &spare,
        &native_process_census,
        &locate_native,
        &os_send_signal,
        std::process::id(),
        opts.grace_ms.unwrap_or(ORPHAN_STOP_GRACE_MS),
    );
    parts.push(orphan_part);

    if let Some(proot) = pool_root {
        let store = SqliteWorktreeStore::new(conn);
        let pool = PoolContext::new(
            &store,
            proot.to_path_buf(),
            home.to_path_buf(),
            machine.clone(),
            &NativeProcessProbe,
            Some(state_dir.to_path_buf()),
        );
        let mut clean_conn = crate::worktree_pool::open_cli_rw_db(db_file)?;
        let spare_str = |p: &str| live_work_uses(conn, &deps_root, now_ms, machine, Path::new(p));

        // One-time cleanup of finished tasks' checkouts (runs once, before regular "checkouts").
        if !finished_once_done_conn(&clean_conn) {
            match clean_finished_once_conn(
                &mut clean_conn,
                &pool,
                db_file,
                now_ms,
                actor,
                None,
                Some(&spare_str),
            ) {
                Ok(once) => {
                    if !once.removed.is_empty() || once.failed > 0 {
                        parts.push(SweepPart {
                            kind: "finished checkouts".to_string(),
                            count: once.removed.len(),
                            bytes: once.freed,
                            failed: once.failed,
                            more: None,
                            problem: None,
                            items: once
                                .removed
                                .into_iter()
                                .map(|r| r.path)
                                .take(ITEMS_MAX)
                                .collect(),
                        });
                    }
                }
                Err(err) => {
                    parts.push(SweepPart {
                        kind: "finished checkouts".to_string(),
                        count: 0,
                        bytes: 0,
                        failed: 0,
                        more: None,
                        problem: Some(err),
                        items: Vec::new(),
                    });
                }
            }
        }

        let occupied = |p: &str| is_dir_occupied_by_any_process(Path::new(p));
        let part = match clean_checkouts_conn(
            &mut clean_conn,
            &pool,
            now_ms,
            false,
            actor,
            None,
            None,
            false,
            true,
            Some(&spare_str),
            Some(&occupied),
        ) {
            Ok(done) => SweepPart {
                kind: "checkouts".to_string(),
                count: done.removed.len(),
                bytes: done.freed,
                failed: done.kept.iter().filter(|k| k.why == "git refused").count(),
                more: done.more,
                problem: None,
                items: done
                    .removed
                    .into_iter()
                    .map(|r| r.path)
                    .take(ITEMS_MAX)
                    .collect(),
            },
            Err(err) => SweepPart {
                kind: "checkouts".to_string(),
                count: 0,
                bytes: 0,
                failed: 0,
                more: None,
                problem: Some(err),
                items: Vec::new(),
            },
        };
        parts.push(part);
    }

    // Runtime discovery ALWAYS includes the service's own home and PATH (plus process PATH);
    // request options may only add extra roots, never narrow or replace them.
    let mut discovery_homes: Vec<PathBuf> = Vec::new();
    if !home.as_os_str().is_empty() {
        discovery_homes.push(home.to_path_buf());
    }
    for extra_home in &opts.extra_homes {
        if !extra_home.as_os_str().is_empty() && !discovery_homes.contains(extra_home) {
            discovery_homes.push(extra_home.clone());
        }
    }
    let process_path_env = std::env::var("PATH").unwrap_or_default();
    let mut path_envs: Vec<&str> = Vec::new();
    if !process_path_env.is_empty() {
        path_envs.push(process_path_env.as_str());
    }
    if let Some(svc_path) = service_path_env {
        if !svc_path.is_empty() {
            path_envs.push(svc_path);
        }
    }
    if let Some(ref extra_path) = opts.extra_path_env {
        if !extra_path.is_empty() {
            path_envs.push(extra_path.as_str());
        }
    }
    let read_in_use = || -> Result<Vec<PathBuf>, String> {
        runtimes_in_use_from_roots(state_dir, &discovery_homes, &path_envs, &[])
    };
    parts.push(sweep_staged_runtimes_for(
        state_dir,
        now_ms,
        machine,
        &read_in_use,
        &spare,
        None,
    ));
    parts.push(sweep_unused_dependencies(
        conn, &deps_root, now_ms, machine, &spare,
    ));

    Ok((parts, orphan_ledger))
}

fn should_retry_soon(parts: &[SweepPart]) -> bool {
    parts
        .iter()
        .any(|p| p.failed > 0 || p.more == Some(true) || p.problem.is_some())
}

fn update_retry_cursor_if_mine_in_tx(
    tx: &Connection,
    claimed_at_ms: i64,
    now_ms: i64,
) -> Result<(), String> {
    let cur: i64 = tx
        .query_row(
            "SELECT value FROM service_cursor WHERE key = ?1",
            [SWEEP_CURSOR],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("read retry cursor: {e}"))?
        .unwrap_or(0);
    if cur == claimed_at_ms {
        let retry_cursor = (now_ms - SWEEP_EVERY_MS + RETRY_MS).max(1);
        let retry_iso = iso_from_ms(now_ms);
        tx.execute(
            "INSERT INTO service_cursor (key, value, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![SWEEP_CURSOR, retry_cursor, retry_iso],
        )
        .map_err(|e| format!("retry cursor: {e}"))?;
    }
    Ok(())
}

/// Run the full storage sweep synchronously (used by CLI `toolroll-engine sweep run` and `sweep idle`).
#[allow(clippy::too_many_arguments)]
pub fn execute_sweep_conn(
    conn: &mut Connection,
    db_file: &Path,
    pool_root: Option<&Path>,
    home: &Path,
    temp_roots: &[PathBuf],
    actor: &str,
    now_ms: i64,
    machine: &MachineContext,
    save: bool,
) -> Result<SweepRecord, String> {
    execute_sweep_conn_with_options(
        conn,
        db_file,
        pool_root,
        home,
        None,
        temp_roots,
        actor,
        now_ms,
        machine,
        save,
        &SweepRunOptions::default(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn execute_sweep_conn_with_options(
    conn: &mut Connection,
    db_file: &Path,
    pool_root: Option<&Path>,
    home: &Path,
    service_path_env: Option<&str>,
    temp_roots: &[PathBuf],
    actor: &str,
    now_ms: i64,
    machine: &MachineContext,
    save: bool,
    opts: &SweepRunOptions,
) -> Result<SweepRecord, String> {
    let (mut parts, orphan_ledger) = run_sweep_walk(
        conn,
        db_file,
        pool_root,
        home,
        service_path_env,
        temp_roots,
        actor,
        now_ms,
        machine,
        opts,
    )?;

    let hist_part = match prune_check_history_conn(conn, now_ms, CHECK_HISTORY_PRUNE_BATCH) {
        Ok(count) => SweepPart {
            kind: "check history".to_string(),
            count,
            bytes: 0,
            failed: 0,
            more: None,
            problem: None,
            items: Vec::new(),
        },
        Err(err) => SweepPart {
            kind: "check history".to_string(),
            count: 0,
            bytes: 0,
            failed: 0,
            more: None,
            problem: Some(err),
            items: Vec::new(),
        },
    };
    parts.push(hist_part);

    let record = SweepRecord {
        at: iso_from_ms(now_ms),
        source: "automatic".to_string(),
        actor: actor.to_string(),
        parts,
    };

    if save || !orphan_ledger.is_empty() {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("save sweep tx: {e}"))?;
        if !orphan_ledger.is_empty() {
            record_orphan_ledger_entries_in_tx(&tx, &orphan_ledger)?;
        }
        if save {
            save_sweep_in_tx(&tx, &record)?;
            if let Some(claimed) = opts.claimed_at_ms {
                if should_retry_soon(&record.parts) {
                    update_retry_cursor_if_mine_in_tx(&tx, claimed, now_ms)?;
                }
            }
        }
        tx.commit().map_err(|e| format!("save sweep commit: {e}"))?;
    }
    Ok(record)
}

/// Engine-native storage sweep: disk walks run on a thread with `IOPOL_SCOPE_THREAD` background I/O,
/// while check-history pruning, orphan ledger rows, and `storage_sweep` commit run through
/// normal-priority `EngineDb` P2!
#[allow(clippy::too_many_arguments)]
pub async fn run_storage_sweep_engine(
    db: &EngineDb,
    db_file: PathBuf,
    pool_root: Option<PathBuf>,
    home: PathBuf,
    service_path_env: Option<String>,
    temp_roots: Vec<PathBuf>,
    actor: String,
    now_ms: i64,
    machine: MachineContext,
    save: bool,
    opts: SweepRunOptions,
) -> Result<SweepRecord, String> {
    let db_f = db_file.clone();
    let act = actor.clone();
    let opts_walk = opts.clone();
    let started = Instant::now();
    let (walk_parts, orphan_ledger) = tokio::task::spawn_blocking(
        move || -> Result<(Vec<SweepPart>, Vec<OrphanLedgerEntry>), String> {
            enter_thread_background_io();
            let conn = crate::worktree_pool::open_cli_rw_db(&db_f)?;
            run_sweep_walk(
                &conn,
                &db_f,
                pool_root.as_deref(),
                &home,
                service_path_env.as_deref(),
                &temp_roots,
                &act,
                now_ms,
                &machine,
                &opts_walk,
            )
        },
    )
    .await
    .map_err(|e| format!("sweep walk join: {e}"))??;

    // Normal-priority P2 commits on EngineDb (zero background-IO priority inversion!).
    let mut parts = walk_parts;
    let hist_part = match prune_check_history_engine(db, now_ms, CHECK_HISTORY_PRUNE_BATCH).await {
        Ok(count) => SweepPart {
            kind: "check history".to_string(),
            count,
            bytes: 0,
            failed: 0,
            more: None,
            problem: None,
            items: Vec::new(),
        },
        Err(err) => SweepPart {
            kind: "check history".to_string(),
            count: 0,
            bytes: 0,
            failed: 0,
            more: None,
            problem: Some(err),
            items: Vec::new(),
        },
    };
    parts.push(hist_part);

    let done_ms = now_ms + started.elapsed().as_millis() as i64;
    let record = SweepRecord {
        at: iso_from_ms(done_ms),
        source: "automatic".to_string(),
        actor,
        parts,
    };
    let rec_for_tx = record.clone();
    let retry_soon = should_retry_soon(&record.parts);
    let claimed_at = opts.claimed_at_ms;
    if save || !orphan_ledger.is_empty() {
        db.write_immediate(WritePriority::P2, move |tx| {
            if !orphan_ledger.is_empty() {
                record_orphan_ledger_entries_in_tx(tx, &orphan_ledger)?;
            }
            if save {
                save_sweep_in_tx(tx, &rec_for_tx)?;
                if retry_soon {
                    if let Some(claimed) = claimed_at {
                        update_retry_cursor_if_mine_in_tx(tx, claimed, done_ms)?;
                    } else {
                        let retry_cursor = (done_ms - SWEEP_EVERY_MS + RETRY_MS).max(1);
                        let retry_iso = iso_from_ms(done_ms);
                        tx.execute(
                            "INSERT INTO service_cursor (key, value, updated_at) VALUES (?1, ?2, ?3) \
                             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                            params![SWEEP_CURSOR, retry_cursor, retry_iso],
                        )
                        .map_err(|e| format!("retry cursor: {e}"))?;
                    }
                }
            }
            Ok(())
        })
        .await?;
    }

    Ok(record)
}

fn storage_sweep_off() -> bool {
    std::env::var("TOOLROLL_STORAGE_SWEEP")
        .map(|v| v.trim().eq_ignore_ascii_case("off"))
        .unwrap_or(false)
}

/// Core transactional sweep-claim check shared by BOTH daemon (`EngineDb`) and CLI (`sweep idle`).
/// Exact parity with `src/storage-sweep-schedule.ts`:
/// - Anchors `installation_fact('installed-at')` once on first service pass if missing.
/// - One-time finished-checkout cleanup owed bypasses both the 24h cursor and busy gates (once per service).
/// - 48h forced sweep measures from last automatic sweep OR `installation_fact('installed-at')` when no
///   automatic sweep has completed yet.
pub fn try_claim_idle_storage_sweep_in_tx(
    tx: &Connection,
    db_file: &Path,
    has_pool: bool,
    started_owed: bool,
    ready_busy: bool,
    now_ms: i64,
) -> Result<Option<SweepClaim>, String> {
    let now_iso = iso_from_ms(now_ms);
    // Anchor installation time once on older DBs that lack it (ignore if table absent in minimal fixtures).
    let _ = tx.execute(
        "INSERT OR IGNORE INTO installation_fact (key, value, created_at) VALUES ('installed-at', ?1, ?1)",
        [&now_iso],
    );

    let owed_now = has_pool && !started_owed && finished_once_owed_conn(tx, db_file, None);
    let cursor: i64 = tx
        .query_row(
            "SELECT value FROM service_cursor WHERE key = ?1",
            [SWEEP_CURSOR],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("claim sweep cursor: {e}"))?
        .unwrap_or(0);

    if !owed_now && now_ms < cursor + SWEEP_EVERY_MS {
        return Ok(None);
    }

    if !owed_now {
        let last_auto_at: Option<String> = tx
            .query_row(
                "SELECT at FROM storage_sweep WHERE source = 'automatic' ORDER BY id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("last sweep: {e}"))?;
        let forced_from_ms: Option<i64> = match last_auto_at {
            Some(ref s) => parse_iso_ms(s),
            None => tx
                .query_row(
                    "SELECT value FROM installation_fact WHERE key = 'installed-at'",
                    [],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
                .and_then(|s| parse_iso_ms(&s)),
        };
        let forced = forced_from_ms.is_some_and(|t| now_ms - t >= SWEEP_FORCE_MS);
        if !forced {
            let open_run: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM run WHERE finished_at IS NULL LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("sweep busy run: {e}"))?;
            if open_run.is_some() {
                return Ok(None);
            }
            let live_claim: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM claim WHERE released_at IS NULL AND expires_at > ?1 LIMIT 1",
                    [&now_iso],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("sweep busy claim: {e}"))?;
            if live_claim.is_some() {
                return Ok(None);
            }
            if ready_busy {
                return Ok(None);
            }
            let ready_task: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM task_dispatch_state WHERE state = 'ready' LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .optional()
                .ok()
                .flatten();
            if ready_task.is_some() {
                return Ok(None);
            }
        }
    }

    tx.execute(
        "INSERT INTO service_cursor (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![SWEEP_CURSOR, now_ms, now_iso],
    )
    .map_err(|e| format!("update sweep cursor: {e}"))?;
    Ok(Some(SweepClaim {
        claimed_at_ms: now_ms,
        owed: owed_now,
    }))
}

pub fn try_claim_idle_storage_sweep_conn(
    conn: &mut Connection,
    db_file: &Path,
    has_pool: bool,
    started_owed: bool,
    ready_busy: bool,
    now_ms: i64,
) -> Result<Option<SweepClaim>, String> {
    if storage_sweep_off() {
        return Ok(None);
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("sweep claim tx: {e}"))?;
    let claimed = try_claim_idle_storage_sweep_in_tx(
        &tx,
        db_file,
        has_pool,
        started_owed,
        ready_busy,
        now_ms,
    )?;
    tx.commit()
        .map_err(|e| format!("sweep claim commit: {e}"))?;
    Ok(claimed)
}

/// Check if an automatic storage sweep is due/owed and idle (or 48h forced), and atomically claim
/// `service_cursor('storage-sweep')`.
pub async fn try_claim_idle_storage_sweep(
    db: &EngineDb,
    db_file: PathBuf,
    has_pool: bool,
    started_owed: bool,
    ready_busy: bool,
    now_ms: i64,
) -> Result<Option<SweepClaim>, String> {
    if storage_sweep_off() {
        return Ok(None);
    }
    let db_f_read = db_file.clone();
    let maybe_due = db
        .read(Duration::from_secs(5), true, move |conn| {
            let has_installed = conn
                .query_row(
                    "SELECT 1 FROM installation_fact WHERE key = 'installed-at' LIMIT 1",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .ok()
                .flatten()
                .is_some();
            if !has_installed {
                return Ok(true);
            }
            if has_pool && !started_owed && finished_once_owed_conn(conn, &db_f_read, None) {
                return Ok(true);
            }
            let cursor: i64 = conn
                .query_row(
                    "SELECT value FROM service_cursor WHERE key = ?1",
                    [SWEEP_CURSOR],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("read sweep cursor: {e}"))?
                .unwrap_or(0);
            Ok(now_ms >= cursor + SWEEP_EVERY_MS)
        })
        .await?;
    if !maybe_due {
        return Ok(None);
    }

    db.write_immediate(WritePriority::P2, move |tx| {
        try_claim_idle_storage_sweep_in_tx(tx, &db_file, has_pool, started_owed, ready_busy, now_ms)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::liveness::machine_context_from_os;

    #[test]
    fn native_process_census_finds_current_process() {
        let rows = native_process_census().unwrap();
        let me = std::process::id();
        assert!(rows.iter().any(|r| r.pid == me));
        let locs = native_locate_processes(&[me]);
        assert!(locs.contains_key(&me));
        assert!(locs[&me].cwd.is_some());
    }

    #[test]
    fn sweep_words_formats_summary() {
        assert_eq!(sweep_words(&[]), "Nothing was due.");
        let parts = vec![
            SweepPart {
                kind: "test temp".to_string(),
                count: 3,
                bytes: 0,
                failed: 0,
                more: None,
                problem: None,
                items: vec![],
            },
            SweepPart {
                kind: "checkouts".to_string(),
                count: 1,
                bytes: 2 * 1024 * 1024,
                failed: 0,
                more: None,
                problem: None,
                items: vec![],
            },
        ];
        assert_eq!(
            sweep_words(&parts),
            "Removed 3 test temp folders and 1 task folder, about 2 MB."
        );
    }

    #[tokio::test]
    async fn sweep_48h_forced_uses_installed_at_when_no_prior_automatic_sweep() {
        let dir = std::env::temp_dir().join(format!("tr-sweep-48h-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("orders.db");
        let now_ms = 1_800_000_000_000i64;
        let installed_iso = iso_from_ms(now_ms - 49 * 3_600_000);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE service_cursor (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE storage_sweep (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source TEXT NOT NULL, actor TEXT NOT NULL, result TEXT NOT NULL);
                 CREATE TABLE installation_fact (key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at TEXT NOT NULL);
                 CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, finished_at TEXT);
                 CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, released_at TEXT, expires_at TEXT NOT NULL);
                 CREATE TABLE task_dispatch_state (task_ref INTEGER PRIMARY KEY, state TEXT NOT NULL);
                 CREATE TABLE action_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, repo TEXT, task_id TEXT, run_id INTEGER, action TEXT NOT NULL, outcome TEXT NOT NULL, source TEXT NOT NULL, detail TEXT);
                 CREATE TABLE checkout_cleanup_setting (id INTEGER PRIMARY KEY, cleanup TEXT NOT NULL, idle TEXT);",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO installation_fact (key, value, created_at) VALUES ('installed-at', ?1, ?1)",
                [&installed_iso],
            )
            .unwrap();
            // Continuously busy installation: open run prevents ordinary idle sweep, but 48h forced sweep MUST claim.
            conn.execute(
                "INSERT INTO run (task_ref, finished_at) VALUES (1, NULL)",
                [],
            )
            .unwrap();
        }
        let metrics = std::sync::Arc::new(crate::metrics::EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let claimed =
            try_claim_idle_storage_sweep(&db, db_path.clone(), false, false, false, now_ms)
                .await
                .unwrap();
        db.shutdown();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(
            claimed,
            Some(SweepClaim {
                claimed_at_ms: now_ms,
                owed: false,
            }),
            "48h forced sweep must trigger from installation_fact('installed-at') even with no prior automatic sweep"
        );
    }

    #[test]
    fn staged_runtimes_keeps_installed_cli_link_and_running_entry_script() {
        let dir = std::env::temp_dir().join(format!("tr-sweep-rt-{}", uuid::Uuid::new_v4()));
        let home = dir.join("home");
        let state = dir.join("state");
        let staged = state.join("staged-upgrades");
        let agents = home.join("Library").join("LaunchAgents");
        let bin_dir = home.join(".local").join("bin");
        fs::create_dir_all(&agents).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();
        let now_ms = 1_800_000_000_000i64;

        let make_stage = |name: &str, age_days: i64, prior: Option<&Path>| -> PathBuf {
            let p = staged.join(name);
            let dist = p.join("runtime").join("dist");
            fs::create_dir_all(&dist).unwrap();
            fs::write(dist.join("cli.js"), "setInterval(() => {}, 1000);\n").unwrap();
            let deployed_at = iso_from_ms(now_ms - age_days * DAY_MS);
            let mut body = serde_json::json!({
                "phase": "deployed",
                "deployedAt": deployed_at,
            });
            if let Some(pr) = prior {
                body["priorRuntime"] = serde_json::Value::String(pr.to_string_lossy().into_owned());
            }
            fs::write(p.join("deployment.json"), body.to_string()).unwrap();
            p
        };

        let s_garbage = make_stage("browser-garbage", 12, None);
        let s_cli_prior = make_stage("browser-cli-prior", 10, None);
        let s_cli = make_stage("browser-old-cli", 8, Some(&s_cli_prior));
        let s_mcp = make_stage("browser-old-mcp", 6, Some(&s_cli_prior));
        let s_cur = make_stage("browser-current", 2, Some(&s_cli_prior));
        let s_new = make_stage("browser-newest", 1, Some(&s_cur));

        // LaunchAgent points at browser-current.
        fs::write(
            agents.join("com.toolroll.worker.plist"),
            format!(
                "<plist><array><string>{}</string></array></plist>",
                s_cur.join("runtime/dist/cli.js").display()
            ),
        )
        .unwrap();

        // Installed CLI link under ~/.local/bin/toolroll points at browser-old-cli.
        std::os::unix::fs::symlink(s_cli.join("runtime/dist/cli.js"), bin_dir.join("toolroll"))
            .unwrap();

        // Live node process running entry script from browser-old-mcp!
        let mcp_child = Command::new("node")
            .arg(s_mcp.join("runtime/dist/cli.js"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn node mcp stand-in");
        struct KillOnDrop(std::process::Child);
        impl Drop for KillOnDrop {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let _guard = KillOnDrop(mcp_child);
        // Fact-based wait until runtime_script_paths sees our spawned node process (bounded).
        let wait_deadline = Instant::now() + Duration::from_secs(5);
        let mut saw_mcp_script = false;
        while Instant::now() < wait_deadline {
            if runtime_script_paths(&state, None, None)
                .ok()
                .is_some_and(|v| v.iter().any(|s| s.contains("browser-old-mcp")))
            {
                saw_mcp_script = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(
            saw_mcp_script,
            "runtime_script_paths must detect running node entry script inside staged-upgrades/browser-old-mcp"
        );

        let machine = machine_context_from_os(Vec::new());
        let read_in_use = || runtimes_in_use(&state, &home, "", &[]);
        let part =
            sweep_staged_runtimes_for(&state, now_ms, &machine, &read_in_use, &|_| false, None);
        drop(_guard);
        let garbage_gone = !s_garbage.exists();
        let cli_kept = s_cli.exists();
        let mcp_kept = s_mcp.exists();
        let cur_kept = s_cur.exists();
        let new_kept = s_new.exists();
        let _ = fs::remove_dir_all(&dir);

        assert!(
            cli_kept,
            "staged runtime referenced by ~/.local/bin/toolroll must be kept"
        );
        assert!(
            mcp_kept,
            "staged runtime with running entry script must be kept"
        );
        assert!(cur_kept, "current LaunchAgent staged runtime must be kept");
        assert!(new_kept, "newest staged runtime must be kept");
        assert!(
            garbage_gone,
            "unreferenced old staged runtime should be removed"
        );
        assert_eq!(
            part.count, 1,
            "only browser-garbage should be removed: {:?}",
            part
        );
    }

    #[test]
    fn staged_runtimes_replans_and_restores_stage_selected_for_rollback_mid_scan() {
        let dir = std::env::temp_dir().join(format!("tr-sweep-rb-{}", uuid::Uuid::new_v4()));
        let home = dir.join("home");
        let state = dir.join("state");
        let staged = state.join("staged-upgrades");
        let agents = home.join("Library").join("LaunchAgents");
        fs::create_dir_all(&agents).unwrap();
        let now_ms = 1_800_000_000_000i64;

        let make_stage = |name: &str, age_days: i64| -> PathBuf {
            let p = staged.join(name);
            let dist = p.join("runtime").join("dist");
            fs::create_dir_all(&dist).unwrap();
            fs::write(dist.join("cli.js"), "console.log('ok');\n").unwrap();
            let deployed_at = iso_from_ms(now_ms - age_days * DAY_MS);
            fs::write(
                p.join("deployment.json"),
                serde_json::json!({ "phase": "deployed", "deployedAt": deployed_at }).to_string(),
            )
            .unwrap();
            p
        };

        let s_target = make_stage("browser-rollback-target", 10);
        let s_cur = make_stage("browser-current", 2);
        let _s_new = make_stage("browser-newest", 1);
        let plist = agents.join("com.toolroll.worker.plist");
        fs::write(
            &plist,
            format!(
                "<plist><array><string>{}</string></array></plist>",
                s_cur.join("runtime/dist/cli.js").display()
            ),
        )
        .unwrap();

        // Simulate rollback selecting `browser-rollback-target` right after it was quarantined!
        let plist_c = plist.clone();
        let s_target_c = s_target.clone();
        let select_rollback = move |_orig: &Path, _trash: &Path| {
            fs::write(
                &plist_c,
                format!(
                    "<plist><array><string>{}</string></array></plist>",
                    s_target_c.join("runtime/dist/cli.js").display()
                ),
            )
            .unwrap();
        };
        let machine = machine_context_from_os(Vec::new());
        let read_in_use = || runtimes_in_use(&state, &home, "", &[]);
        let part = sweep_staged_runtimes_for(
            &state,
            now_ms,
            &machine,
            &read_in_use,
            &|_| false,
            Some(&select_rollback),
        );
        let target_still_exists = s_target.join("runtime/dist/cli.js").is_file();
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(
            part.count, 0,
            "rolled-back stage must NOT be removed: {:?}",
            part
        );
        assert_eq!(part.failed, 0);
        assert!(
            target_still_exists,
            "stage selected for rollback mid-scan must be restored intact"
        );
    }

    #[test]
    fn sweep_orphans_stops_orphan_and_descendant_records_ledger_and_skips_protected_or_spared() {
        let dir = std::env::temp_dir().join(format!("tr-sweep-orph-{}", uuid::Uuid::new_v4()));
        let wt_dir = dir.join("wt-done");
        let spared_dir = dir.join("wt-spared");
        fs::create_dir_all(&wt_dir).unwrap();
        fs::create_dir_all(&spared_dir).unwrap();
        let wt_real = fs::canonicalize(&wt_dir).unwrap();
        let spared_real = fs::canonicalize(&spared_dir).unwrap();

        let now_ms = 1_800_000_000_000i64;
        let released_iso = iso_from_ms(now_ms - 3_600_000);
        let born_before_release = now_ms - 7_200_000;
        let born_after_release = now_ms - 60_000;

        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);
             CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, finished_at TEXT);
             CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL);
             CREATE TABLE action_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, repo TEXT, task_id TEXT, run_id INTEGER, action TEXT NOT NULL, outcome TEXT NOT NULL, source TEXT NOT NULL, detail TEXT);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_ref (id, backend, external_id) VALUES (7, 'built-in', 't-orph')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, released_at) VALUES (?1, '/repo', 'toolroll/t-orph', NULL, 7, ?2, ?2)",
            params![wt_real.to_string_lossy().as_ref(), released_iso],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, released_at) VALUES (?1, '/repo', 'toolroll/t-spare', NULL, 8, ?2, ?2)",
            params![spared_real.to_string_lossy().as_ref(), released_iso],
        )
        .unwrap();

        let killed_state = std::sync::Mutex::new(HashSet::<u32>::new());
        let signals = std::sync::Mutex::new(Vec::<(u32, libc::c_int)>::new());

        let base_rows = [
            // Orphan in released checkout born before release -> MUST stop!
            NativeProcRow {
                pid: 5001,
                ppid: 1,
                pgid: 5001,
                name: "astro".into(),
                born_ms: born_before_release,
                has_tty: false,
            },
            // Child of that orphan -> MUST also stop!
            NativeProcRow {
                pid: 5002,
                ppid: 5001,
                pgid: 5001,
                name: "esbuild".into(),
                born_ms: born_before_release + 500,
                has_tty: false,
            },
            // Process with live parent -> MUST NOT stop!
            NativeProcRow {
                pid: 5003,
                ppid: 999,
                pgid: 5003,
                name: "zsh".into(),
                born_ms: born_before_release,
                has_tty: false,
            },
            // Orphan born AFTER release -> MUST NOT stop!
            NativeProcRow {
                pid: 5004,
                ppid: 1,
                pgid: 5004,
                name: "node".into(),
                born_ms: born_after_release,
                has_tty: false,
            },
            // Orphan at a terminal -> MUST NOT stop!
            NativeProcRow {
                pid: 5005,
                ppid: 1,
                pgid: 5005,
                name: "vim".into(),
                born_ms: born_before_release,
                has_tty: true,
            },
            // Orphan in spared checkout -> MUST NOT stop!
            NativeProcRow {
                pid: 5006,
                ppid: 1,
                pgid: 5006,
                name: "vite".into(),
                born_ms: born_before_release,
                has_tty: false,
            },
            // Self (protected)
            NativeProcRow {
                pid: 9000,
                ppid: 1,
                pgid: 9000,
                name: "toolroll-engine".into(),
                born_ms: born_before_release,
                has_tty: false,
            },
        ];

        let read_census = || -> Result<Vec<NativeProcRow>, String> {
            let dead = killed_state.lock().unwrap();
            Ok(base_rows
                .iter()
                .filter(|r| !dead.contains(&r.pid))
                .cloned()
                .collect())
        };
        let locate = |_pids: &[u32]| -> Result<HashMap<u32, LocatedProc>, String> {
            let mut m = HashMap::new();
            for pid in [5001, 5002, 5003, 5004, 5005] {
                m.insert(
                    pid,
                    LocatedProc {
                        cwd: Some(wt_real.to_string_lossy().into_owned()),
                        exe: None,
                    },
                );
            }
            m.insert(
                5006,
                LocatedProc {
                    cwd: Some(spared_real.to_string_lossy().into_owned()),
                    exe: None,
                },
            );
            Ok(m)
        };
        let send_signal = |pid: u32, sig: libc::c_int| -> Result<(), String> {
            signals.lock().unwrap().push((pid, sig));
            killed_state.lock().unwrap().insert(pid);
            Ok(())
        };
        let spare = |p: &Path| p == spared_real.as_path();
        let machine = machine_context_from_os(Vec::new());

        let (part, ledger) = sweep_orphans_with_obs(
            &conn,
            Some(&dir),
            &[],
            "worker",
            now_ms,
            &machine,
            &spare,
            &read_census,
            &locate,
            &send_signal,
            9000,
            50,
        );
        {
            let tx = conn.transaction().unwrap();
            record_orphan_ledger_entries_in_tx(&tx, &ledger).unwrap();
            tx.commit().unwrap();
        }
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(part.kind, "orphans");
        assert_eq!(
            part.count, 2,
            "must stop orphan 5001 and descendant 5002 only: {:?}",
            part
        );
        let sigs = signals.lock().unwrap();
        assert_eq!(*sigs, vec![(5001, libc::SIGTERM), (5002, libc::SIGTERM)]);
        let ledger_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM action_ledger WHERE action = 'orphan process stopped' AND task_id = 't-orph'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ledger_count, 2);
    }

    #[test]
    fn native_sweep_performs_one_time_finished_checkout_cleanup_and_records_once_marker() {
        let raw_dir = std::env::temp_dir().join(format!("tr-sweep-once-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&raw_dir).unwrap();
        let dir = fs::canonicalize(&raw_dir).unwrap();
        let home = dir.join("home");
        let repo = dir.join("repo");
        let pool_root = dir.join("pool");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&pool_root).unwrap();
        let real_repo = fs::canonicalize(&repo).unwrap();

        let git = |cwd: &Path, args: &[&str]| {
            let st = Command::new("git")
                .args(args)
                .current_dir(cwd)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .unwrap();
            assert!(st.success(), "git {args:?} failed");
        };
        git(&real_repo, &["init", "-b", "main"]);
        git(&real_repo, &["config", "user.email", "t@example.com"]);
        git(&real_repo, &["config", "user.name", "Test"]);
        fs::write(real_repo.join("README.md"), "hello\n").unwrap();
        git(&real_repo, &["add", "README.md"]);
        git(&real_repo, &["commit", "-m", "init"]);

        let db_path = dir.join("orders.db");
        let now_ms = 1_800_000_000_000i64;
        let finished_iso = iso_from_ms(now_ms - 10 * DAY_MS);
        let wt_path = pool_root.join("repo").join("t-done-1");
        fs::create_dir_all(wt_path.parent().unwrap()).unwrap();
        git(
            &real_repo,
            &[
                "worktree",
                "add",
                "-b",
                "toolroll/t-done-1",
                &wt_path.to_string_lossy(),
                "main",
            ],
        );
        let wt_real = fs::canonicalize(&wt_path).unwrap();

        let mut conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);
             CREATE TABLE worktree_setup (repo TEXT PRIMARY KEY, revoked_at TEXT);
             CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, revision_of TEXT, deliverable TEXT);
             CREATE TABLE task_archive (task_ref INTEGER PRIMARY KEY, at TEXT NOT NULL);
             CREATE TABLE task_scope (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, candidate TEXT);
             CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, role TEXT NOT NULL, outcome TEXT, branch TEXT, head_revision TEXT, started_at TEXT NOT NULL, finished_at TEXT, worktree TEXT);
             CREATE TABLE run_process (id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, pid INTEGER, exited_at TEXT);
             CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, acquired_at TEXT, heartbeat_at TEXT, released_at TEXT, expires_at TEXT NOT NULL);
             CREATE TABLE hold (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, held_at TEXT, until TEXT);
             CREATE TABLE task_steer (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, created_at TEXT NOT NULL);
             CREATE TABLE task_act (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, at TEXT NOT NULL);
             CREATE TABLE run_note (id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, created_at TEXT NOT NULL);
             CREATE TABLE diff_comment (id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, created_at TEXT NOT NULL);
             CREATE TABLE decision (id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, created_at TEXT NOT NULL, answered_at TEXT);
             CREATE TABLE publication (id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, head_sha TEXT NOT NULL, pr_number INTEGER, github_repo TEXT, state TEXT NOT NULL, remote_state TEXT, updated_at TEXT);
             CREATE TABLE pull_request_follow (id INTEGER PRIMARY KEY AUTOINCREMENT, publication INTEGER NOT NULL, merged_at TEXT);
             CREATE TABLE merge_intent (id INTEGER PRIMARY KEY AUTOINCREMENT, publication INTEGER NOT NULL, state TEXT NOT NULL, head_sha TEXT NOT NULL, settled_at TEXT, created_at TEXT NOT NULL);
             CREATE TABLE ci_observation (id INTEGER PRIMARY KEY AUTOINCREMENT, github_repo TEXT NOT NULL, pr_number INTEGER NOT NULL, state TEXT NOT NULL, head_sha TEXT NOT NULL);
             CREATE TABLE action_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, repo TEXT, task_id TEXT, run_id INTEGER, action TEXT NOT NULL, outcome TEXT NOT NULL, source TEXT NOT NULL, detail TEXT);
             CREATE TABLE checkout_cleanup_setting (id INTEGER PRIMARY KEY, cleanup TEXT NOT NULL, idle TEXT);
             CREATE TABLE storage_sweep (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source TEXT NOT NULL, actor TEXT NOT NULL, result TEXT NOT NULL);
             CREATE TABLE service_cursor (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at TEXT NOT NULL);
             CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
             CREATE TABLE check_result (id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at TEXT NOT NULL);
             CREATE TABLE local_observation (id INTEGER PRIMARY KEY AUTOINCREMENT, observed_at TEXT NOT NULL);
             CREATE TABLE ci_flaky_observation (id INTEGER PRIMARY KEY AUTOINCREMENT, observed_at TEXT NOT NULL);
             CREATE TABLE ci_pairing_rejected (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO checkout_cleanup_setting (id, cleanup, idle) VALUES (1, 'finished', '14d')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-done-1', 'Done', 'done', ?1, ?1)",
            [&finished_iso],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-done-1', ?1)",
            [real_repo.to_string_lossy().as_ref()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) VALUES (?1, 'alex', ?2, 't-done-1', NULL, ?3, 'completed', 'work', 'done')",
            params![finished_iso, real_repo.to_string_lossy().as_ref(), crate::retention::COMPLETION_ACTION],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, released_at) VALUES (?1, ?2, 'toolroll/t-done-1', NULL, 1, ?3, ?3)",
            params![
                wt_real.to_string_lossy().as_ref(),
                real_repo.to_string_lossy().as_ref(),
                finished_iso
            ],
        )
        .unwrap();

        let machine = machine_context_from_os(Vec::new());
        let opts = SweepRunOptions::default();
        let rec = execute_sweep_conn_with_options(
            &mut conn,
            &db_path,
            Some(&pool_root),
            &home,
            None,
            &[],
            "worker",
            now_ms,
            &machine,
            true,
            &opts,
        )
        .unwrap();

        let kinds: Vec<&str> = rec.parts.iter().map(|p| p.kind.as_str()).collect();
        let once_part = rec
            .parts
            .iter()
            .find(|p| p.kind == "finished checkouts")
            .unwrap_or_else(|| {
                let once_file = crate::checkout_cleanup::once_file_for(&db_path);
                let inv_text = fs::read_to_string(&once_file).unwrap_or_else(|e| format!("<missing: {e}>"));
                panic!(
                    "native sweep must include one-time 'finished checkouts' part; parts={:?}; once_inv={}",
                    rec.parts, inv_text
                )
            });
        assert_eq!(once_part.count, 1);
        assert!(
            kinds.iter().position(|&k| k == "finished checkouts")
                < kinds.iter().position(|&k| k == "checkouts"),
            "finished checkouts part must appear before checkouts: {kinds:?}"
        );
        assert!(!wt_real.exists(), "finished checkout must be removed");
        assert!(
            finished_once_done_conn(&conn),
            "once marker must be recorded in action_ledger"
        );
        let once_file = crate::checkout_cleanup::once_file_for(&db_path);
        assert!(
            once_file.is_file(),
            "once inventory file must be written beside DB"
        );

        // Second sweep MUST NOT emit 'finished checkouts' again.
        let rec2 = execute_sweep_conn_with_options(
            &mut conn,
            &db_path,
            Some(&pool_root),
            &home,
            None,
            &[],
            "worker",
            now_ms + DAY_MS,
            &machine,
            false,
            &opts,
        )
        .unwrap();
        assert!(
            !rec2.parts.iter().any(|p| p.kind == "finished checkouts"),
            "one-time finished checkouts must not run twice"
        );
        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sweep_unused_dependencies_quarantines_and_restores_when_checkout_links_during_walk() {
        let raw_dir =
            std::env::temp_dir().join(format!("tr-sweep-deps-race-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&raw_dir).unwrap();
        let dir = fs::canonicalize(&raw_dir).unwrap();
        let deps_root = dir.join("deps");
        let key = "a".repeat(24);
        let dep_dir = deps_root.join(&key);
        let dep_nm = dep_dir.join("node_modules");
        fs::create_dir_all(dep_nm.join("left-pad")).unwrap();
        fs::write(
            dep_nm.join("left-pad").join("index.js"),
            "module.exports = 1;\n",
        )
        .unwrap();
        let now_ms = 1_800_000_000_000i64;
        let old_ms = now_ms - (SHARED_UNUSED_MS + DAY_MS);
        fs::write(
            dep_dir.join("ready.json"),
            serde_json::json!({
                "version": 1,
                "repo": "/repo",
                "key": key,
                "lock": "lock-digest",
                "node": "v26",
                "setup": "setup-digest",
                "tree": null,
                "createdAt": iso_from_ms(old_ms),
            })
            .to_string(),
        )
        .unwrap();
        let ready_file = fs::OpenOptions::new()
            .write(true)
            .open(dep_dir.join("ready.json"))
            .unwrap();
        ready_file
            .set_modified(UNIX_EPOCH + Duration::from_millis(old_ms as u64))
            .unwrap();
        drop(ready_file);

        let wt = dir.join("wt-linking");
        fs::create_dir_all(&wt).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, released_at) VALUES (?1, '/repo', 'feat/link', NULL, 1, ?2, ?2)",
            params![wt.to_string_lossy().as_ref(), iso_from_ms(old_ms)],
        )
        .unwrap();

        // Simulate a checkout linking `deps/<key>` during the sweep's walk (right when `spare`
        // runs on the candidate before removal): just like `src/shared-deps.ts` `linkInto()`,
        // it only validates its link if `deps/<key>` is still live and has no `.toolroll-sweep.json`.
        let linked_during_walk = std::sync::atomic::AtomicBool::new(false);
        let did_attempt_link = std::sync::atomic::AtomicBool::new(false);
        let spare = |p: &Path| -> bool {
            if !did_attempt_link.swap(true, std::sync::atomic::Ordering::SeqCst)
                && p == dep_dir.as_path()
            {
                let live_without_quarantine =
                    dep_dir.is_dir() && !dep_dir.join(QUARANTINE_NOTE).exists();
                if live_without_quarantine {
                    let wt_nm = wt.join("node_modules");
                    fs::create_dir_all(&wt_nm).unwrap();
                    fs::write(
                        wt_nm.join(".toolroll-shared"),
                        format!("{}\n", dep_nm.display()),
                    )
                    .unwrap();
                    std::os::unix::fs::symlink(dep_nm.join("left-pad"), wt_nm.join("left-pad"))
                        .unwrap();
                    linked_during_walk.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            }
            false
        };

        let machine = machine_context_from_os(Vec::new());
        let part = sweep_unused_dependencies(&conn, &deps_root, now_ms, &machine, &spare);
        let linked = linked_during_walk.load(std::sync::atomic::Ordering::SeqCst);
        let target_still_readable = wt
            .join("node_modules")
            .join("left-pad")
            .join("index.js")
            .is_file();
        let dep_still_live = dep_dir.is_dir();
        let _ = fs::remove_dir_all(&dir);

        if linked {
            assert!(
                dep_still_live && target_still_readable,
                "sweep deleted shared dependency after checkout linked and validated it during walk! part={part:?}"
            );
            assert_eq!(part.count, 0);
        }
    }

    #[test]
    fn sweep_orphans_skips_sigkill_and_surfaces_partial_problem_when_final_census_fails() {
        let dir =
            std::env::temp_dir().join(format!("tr-sweep-orph-census-{}", uuid::Uuid::new_v4()));
        let wt_dir = dir.join("wt-done");
        fs::create_dir_all(&wt_dir).unwrap();
        let wt_real = fs::canonicalize(&wt_dir).unwrap();

        let now_ms = 1_800_000_000_000i64;
        let released_iso = iso_from_ms(now_ms - 3_600_000);
        let born_before_release = now_ms - 7_200_000;

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);
             CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, finished_at TEXT);
             CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_ref (id, backend, external_id) VALUES (7, 'built-in', 't-orph-fail')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, released_at) VALUES (?1, '/repo', 'toolroll/t-orph-fail', NULL, 7, ?2, ?2)",
            params![wt_real.to_string_lossy().as_ref(), released_iso],
        )
        .unwrap();

        let census_calls = std::sync::atomic::AtomicUsize::new(0);
        let signals = std::sync::Mutex::new(Vec::<(u32, libc::c_int)>::new());

        let orphan_row = NativeProcRow {
            pid: 61234,
            ppid: 1,
            pgid: 61234,
            name: "node".into(),
            born_ms: born_before_release,
            has_tty: false,
        };
        let self_row = NativeProcRow {
            pid: 9000,
            ppid: 1,
            pgid: 9000,
            name: "toolroll-engine".into(),
            born_ms: born_before_release,
            has_tty: false,
        };

        let read_census = || -> Result<Vec<NativeProcRow>, String> {
            let n = census_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if n < 2 {
                // First look + second look before SIGTERM succeed.
                Ok(vec![orphan_row.clone(), self_row.clone()])
            } else {
                // Post-SIGTERM census fails: identity of PID 61234 can NO LONGER be confirmed!
                Err("process table unavailable".to_string())
            }
        };
        let locate = |_pids: &[u32]| -> Result<HashMap<u32, LocatedProc>, String> {
            let mut m = HashMap::new();
            m.insert(
                61234,
                LocatedProc {
                    cwd: Some(wt_real.to_string_lossy().into_owned()),
                    exe: None,
                },
            );
            Ok(m)
        };
        let send_signal = |pid: u32, sig: libc::c_int| -> Result<(), String> {
            signals.lock().unwrap().push((pid, sig));
            Ok(())
        };
        let spare = |_p: &Path| false;
        let machine = machine_context_from_os(Vec::new());

        let (part, _ledger) = sweep_orphans_with_obs(
            &conn,
            Some(&dir),
            &[],
            "worker",
            now_ms,
            &machine,
            &spare,
            &read_census,
            &locate,
            &send_signal,
            9000,
            50,
        );
        let _ = fs::remove_dir_all(&dir);

        let sigs = signals.lock().unwrap();
        assert_eq!(
            *sigs,
            vec![(61234, libc::SIGTERM)],
            "failed post-SIGTERM census MUST NEVER escalate to SIGKILL"
        );
        assert!(
            part.problem.is_some(),
            "failed post-SIGTERM census must surface a partial problem; got {part:?}"
        );
        assert_eq!(
            part.count, 0,
            "unconfirmed orphan stop must not claim count > 0; got {part:?}"
        );
    }

    #[test]
    fn sweep_unused_dependencies_quarantine_blocks_new_link_and_recovers_partial_trash() {
        let raw_dir =
            std::env::temp_dir().join(format!("tr-sweep-deps-quar-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&raw_dir).unwrap();
        let dir = fs::canonicalize(&raw_dir).unwrap();
        let deps_root = dir.join("deps");
        let key = "b".repeat(24);
        let dep_dir = deps_root.join(&key);
        let dep_nm = dep_dir.join("node_modules");
        fs::create_dir_all(dep_nm.join("left-pad")).unwrap();
        fs::write(
            dep_nm.join("left-pad").join("index.js"),
            "module.exports = 1;\n",
        )
        .unwrap();
        let lock_txt = "{\"name\":\"demo\",\"version\":\"1.0.0\",\"lockfileVersion\":3,\"packages\":{\"\":{\"version\":\"1.0.0\"}}}\n";
        let pkg_txt = "{\"name\":\"demo\",\"version\":\"1.0.0\"}\n";
        let norm_lock = normalize_npm_json(lock_txt, true).unwrap();
        let norm_pkg = normalize_npm_json(pkg_txt, false).unwrap();
        let lock_dig = sha256_pair_hex(&norm_lock, &norm_pkg);

        let now_ms = 1_800_000_000_000i64;
        let old_ms = now_ms - (SHARED_UNUSED_MS + DAY_MS);
        fs::write(
            dep_dir.join("ready.json"),
            serde_json::json!({
                "version": 1,
                "repo": "/repo",
                "key": key,
                "lock": lock_dig,
                "node": "v26",
                "setup": "setup-digest",
                "tree": null,
                "createdAt": iso_from_ms(old_ms),
            })
            .to_string(),
        )
        .unwrap();
        let rf = fs::OpenOptions::new()
            .write(true)
            .open(dep_dir.join("ready.json"))
            .unwrap();
        rf.set_modified(UNIX_EPOCH + Duration::from_millis(old_ms as u64))
            .unwrap();
        drop(rf);

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);",
        )
        .unwrap();
        let late_wt = dir.join("wt-late");
        let machine = machine_context_from_os(Vec::new());
        let saw_quarantined = std::sync::atomic::AtomicBool::new(false);

        let on_quarantined = |original: &Path, trash: &Path| {
            assert_eq!(original, dep_dir.as_path());
            // While quarantined, live `deps/<key>` MUST NOT exist (so `readyCopy` returns null)
            // and the trash directory MUST hold `.toolroll-sweep.json`.
            assert!(
                !original.exists(),
                "live deps/<key> must be moved out during quarantine"
            );
            assert!(trash.join(QUARANTINE_NOTE).is_file());
            saw_quarantined.store(true, std::sync::atomic::Ordering::SeqCst);

            // Simulate a late checkout with matching lockfile (different version!) arriving at quarantine.
            fs::create_dir_all(&late_wt).unwrap();
            fs::write(
                late_wt.join("package-lock.json"),
                "{\"name\":\"demo\",\"version\":\"2.0.0\",\"lockfileVersion\":3,\"packages\":{\"\":{\"version\":\"2.0.0\"}}}\n",
            )
            .unwrap();
            fs::write(
                late_wt.join("package.json"),
                "{\"name\":\"demo\",\"version\":\"2.0.0\"}\n",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, released_at) VALUES (?1, '/repo', 'feat/late', NULL, 2, ?2, ?2)",
                params![late_wt.to_string_lossy().as_ref(), iso_from_ms(now_ms)],
            )
            .unwrap();
        };

        let spare = |_p: &Path| false;
        let part = sweep_unused_dependencies_for(
            &conn,
            &deps_root,
            now_ms,
            &machine,
            &spare,
            Some(&on_quarantined),
        );
        assert!(saw_quarantined.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(part.count, 0);
        assert_eq!(part.failed, 0);
        assert!(
            dep_dir.is_dir(),
            "late matching checkout must restore quarantined shared dependency"
        );
        assert!(
            !dep_dir.join(QUARANTINE_NOTE).exists(),
            "restored shared dependency must not retain quarantine journal"
        );

        // Now simulate a crashed mid-delete trash entry (`deleting: true`, dead PID 0):
        // next sweep MUST finish deleting it and never restore it!
        let orphan_trash = deps_root.join(format!("{QUARANTINE_PREFIX}{}", "c".repeat(32)));
        fs::create_dir_all(orphan_trash.join("node_modules")).unwrap();
        let crashed_journal = QuarantineJournal {
            version: 1,
            name: "c".repeat(24),
            data: Some(SharedCopyJournal {
                key: "c".repeat(24),
                dir: deps_root
                    .join("c".repeat(24))
                    .to_string_lossy()
                    .into_owned(),
                repo: "/repo".to_string(),
                lock: lock_dig,
                node: "v26".to_string(),
                created_at: iso_from_ms(old_ms),
                used_at: iso_from_ms(old_ms),
                retired: false,
            }),
            deleting: true,
            pid: 0,
            host: "localhost".to_string(),
            boot_id: None,
            machine_id: None,
        };
        write_quarantine_journal(&orphan_trash, &crashed_journal, true).unwrap();

        let retry = sweep_unused_dependencies(&conn, &deps_root, now_ms, &machine, &spare);
        assert_eq!(retry.count, 1);
        assert_eq!(retry.failed, 0);
        assert!(
            !orphan_trash.exists(),
            "interrupted deleting trash must be cleaned up"
        );
        assert!(
            !deps_root.join("c".repeat(24)).exists(),
            "deleting trash must never be restored"
        );
        assert!(
            dep_dir.is_dir(),
            "restored live dependency still matched by checkout must stay"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sweep_orphans_skips_sigkill_when_pid_is_reused_after_sigterm() {
        let dir =
            std::env::temp_dir().join(format!("tr-sweep-orph-reuse-{}", uuid::Uuid::new_v4()));
        let wt_dir = dir.join("wt-done");
        fs::create_dir_all(&wt_dir).unwrap();
        let wt_real = fs::canonicalize(&wt_dir).unwrap();

        let now_ms = 1_800_000_000_000i64;
        let released_iso = iso_from_ms(now_ms - 3_600_000);
        let born_before_release = now_ms - 7_200_000;

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);
             CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, finished_at TEXT);
             CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_ref (id, backend, external_id) VALUES (7, 'built-in', 't-orph-reuse')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, released_at) VALUES (?1, '/repo', 'toolroll/t-orph-reuse', NULL, 7, ?2, ?2)",
            params![wt_real.to_string_lossy().as_ref(), released_iso],
        )
        .unwrap();

        let census_calls = std::sync::atomic::AtomicUsize::new(0);
        let signals = std::sync::Mutex::new(Vec::<(u32, libc::c_int)>::new());
        let orig_row = NativeProcRow {
            pid: 62345,
            ppid: 1,
            pgid: 62345,
            name: "node".into(),
            born_ms: born_before_release,
            has_tty: false,
        };
        let reused_row = NativeProcRow {
            pid: 62345,
            ppid: 1,
            pgid: 62345,
            name: "unrelated".into(),
            born_ms: now_ms, // Different birth time -> PID was reused!
            has_tty: false,
        };
        let self_row = NativeProcRow {
            pid: 9000,
            ppid: 1,
            pgid: 9000,
            name: "toolroll-engine".into(),
            born_ms: born_before_release,
            has_tty: false,
        };

        let read_census = || -> Result<Vec<NativeProcRow>, String> {
            let n = census_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if n < 2 {
                Ok(vec![orig_row.clone(), self_row.clone()])
            } else {
                Ok(vec![reused_row.clone(), self_row.clone()])
            }
        };
        let locate = |_pids: &[u32]| -> Result<HashMap<u32, LocatedProc>, String> {
            let mut m = HashMap::new();
            m.insert(
                62345,
                LocatedProc {
                    cwd: Some(wt_real.to_string_lossy().into_owned()),
                    exe: None,
                },
            );
            Ok(m)
        };
        let send_signal = |pid: u32, sig: libc::c_int| -> Result<(), String> {
            signals.lock().unwrap().push((pid, sig));
            Ok(())
        };
        let spare = |_p: &Path| false;
        let machine = machine_context_from_os(Vec::new());

        let (part, _ledger) = sweep_orphans_with_obs(
            &conn,
            Some(&dir),
            &[],
            "worker",
            now_ms,
            &machine,
            &spare,
            &read_census,
            &locate,
            &send_signal,
            9000,
            50,
        );
        let _ = fs::remove_dir_all(&dir);

        let sigs = signals.lock().unwrap();
        assert_eq!(
            *sigs,
            vec![(62345, libc::SIGTERM)],
            "reused PID with different birth time must NEVER receive SIGKILL"
        );
        assert!(part.problem.is_none());
        assert_eq!(part.count, 1);
    }

    #[test]
    fn sweep_unused_dependencies_does_not_block_on_checkout_fifo_lockfile_or_link_note() {
        for case in ["package-lock", "shrinkwrap", "package-json", "link-note"] {
            let raw_dir =
                std::env::temp_dir().join(format!("tr-sweep-fifo-{case}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&raw_dir).unwrap();
            let dir = fs::canonicalize(&raw_dir).unwrap();
            let deps_root = dir.join("deps");
            let key = "f".repeat(24);
            let dep_dir = deps_root.join(&key);
            fs::create_dir_all(dep_dir.join("node_modules").join("left-pad")).unwrap();
            let now_ms = 1_800_000_000_000i64;
            let old_ms = now_ms - (SHARED_UNUSED_MS + DAY_MS);
            fs::write(
                dep_dir.join("ready.json"),
                serde_json::json!({
                    "version": 1,
                    "repo": "/repo",
                    "key": key,
                    "lock": "some-lock-digest",
                    "node": "v26",
                    "setup": "setup-digest",
                    "tree": null,
                    "createdAt": iso_from_ms(old_ms),
                })
                .to_string(),
            )
            .unwrap();
            let rf = fs::OpenOptions::new()
                .write(true)
                .open(dep_dir.join("ready.json"))
                .unwrap();
            rf.set_modified(UNIX_EPOCH + Duration::from_millis(old_ms as u64))
                .unwrap();
            drop(rf);

            let wt = dir.join("wt-fifo");
            fs::create_dir_all(wt.join("node_modules")).unwrap();
            let fifo_path = match case {
                "package-lock" => {
                    fs::write(wt.join("package.json"), "{\"name\":\"demo\"}\n").unwrap();
                    wt.join("package-lock.json")
                }
                "shrinkwrap" => {
                    fs::write(wt.join("package.json"), "{\"name\":\"demo\"}\n").unwrap();
                    wt.join("npm-shrinkwrap.json")
                }
                "package-json" => {
                    fs::write(
                        wt.join("package-lock.json"),
                        "{\"name\":\"demo\",\"lockfileVersion\":3}\n",
                    )
                    .unwrap();
                    wt.join("package.json")
                }
                "link-note" => wt.join("node_modules").join(".toolroll-shared"),
                _ => unreachable!(),
            };
            let c_fifo = std::ffi::CString::new(fifo_path.to_string_lossy().as_bytes()).unwrap();
            assert_eq!(
                unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600 as libc::mode_t) },
                0,
                "mkfifo {case} failed"
            );

            let db_path = dir.join("orders.db");
            {
                let conn = Connection::open(&db_path).unwrap();
                conn.execute_batch(
                    "CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);",
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, released_at) VALUES (?1, '/repo', 'feat/fifo', NULL, 1, ?2, ?2)",
                    params![wt.to_string_lossy().as_ref(), iso_from_ms(old_ms)],
                )
                .unwrap();
            }

            let (tx, rx) = std::sync::mpsc::channel();
            let db_for_thread = db_path.clone();
            let deps_for_thread = deps_root.clone();
            let handle = std::thread::spawn(move || {
                let conn = Connection::open(&db_for_thread).unwrap();
                let machine = machine_context_from_os(Vec::new());
                let spare = |_p: &Path| false;
                let part =
                    sweep_unused_dependencies(&conn, &deps_for_thread, now_ms, &machine, &spare);
                let _ = tx.send(part);
            });

            let result = rx.recv_timeout(Duration::from_secs(2));
            if result.is_err() {
                // Unblock the single FIFO reader before removing temp dir and failing fast.
                let _ = fs::OpenOptions::new()
                    .write(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open(&fifo_path);
                let _ = fs::remove_dir_all(&dir);
                panic!(
                    "sweep_unused_dependencies blocked on checkout FIFO ({case}, timed out after 2s)"
                );
            }
            let part = result.unwrap();
            let _ = handle.join();
            let retained = dep_dir.is_dir();
            let _ = fs::remove_dir_all(&dir);

            assert_eq!(
                part.count, 0,
                "uninspectable checkout FIFO ({case}) must retain candidate shared dependency; part={part:?}"
            );
            assert!(
                retained,
                "shared dependency directory must stay intact when checkout FIFO ({case}) cannot be inspected"
            );
        }
    }

    #[test]
    fn checkout_file_reader_rejects_sockets_devices_symlinks_oversize_and_expired_deadlines() {
        let raw_dir =
            std::env::temp_dir().join(format!("tr-sweep-bounds-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&raw_dir).unwrap();
        let dir = fs::canonicalize(&raw_dir).unwrap();
        let deps_root = dir.join("deps");
        let key = "e".repeat(24);
        let dep_dir = deps_root.join(&key);
        fs::create_dir_all(dep_dir.join("node_modules").join("left-pad")).unwrap();
        let now_ms = 1_800_000_000_000i64;
        let old_ms = now_ms - (SHARED_UNUSED_MS + DAY_MS);
        let write_ready = || {
            fs::create_dir_all(dep_dir.join("node_modules").join("left-pad")).unwrap();
            fs::write(
                dep_dir.join("ready.json"),
                serde_json::json!({
                    "version": 1,
                    "repo": "/repo",
                    "key": key,
                    "lock": "some-lock-digest",
                    "node": "v26",
                    "setup": "setup-digest",
                    "tree": null,
                    "createdAt": iso_from_ms(old_ms),
                })
                .to_string(),
            )
            .unwrap();
            let rf = fs::OpenOptions::new()
                .write(true)
                .open(dep_dir.join("ready.json"))
                .unwrap();
            rf.set_modified(UNIX_EPOCH + Duration::from_millis(old_ms as u64))
                .unwrap();
        };

        // 1. Direct O_NONBLOCK + fstat TOCTOU check on a raw FIFO (bypassing lstat pre-check).
        let raw_fifo = dir.join("direct.fifo");
        let c_fifo = std::ffi::CString::new(raw_fifo.to_string_lossy().as_bytes()).unwrap();
        assert_eq!(
            unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600 as libc::mode_t) },
            0
        );
        let (tx, rx) = std::sync::mpsc::channel();
        let raw_fifo_t = raw_fifo.clone();
        std::thread::spawn(move || {
            let res = open_and_read_regular_bounded(
                &raw_fifo_t,
                1024,
                Instant::now() + Duration::from_secs(2),
            );
            let _ = tx.send(res);
        });
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(2))
                .expect("open_and_read_regular_bounded must not block on FIFO"),
            BoundedRead::Uninspectable
        );

        // 2. Unix socket, /dev/zero symlink, oversized .toolroll-shared, and deeply nested JSON.
        let sock_dir = std::env::temp_dir().join(format!(
            "tr-sock-{}",
            &uuid::Uuid::new_v4().to_string()[..8]
        ));
        fs::create_dir_all(&sock_dir).unwrap();
        let sock_wt = sock_dir.join("wt");
        fs::create_dir_all(&sock_wt).unwrap();
        let _sock_listener =
            std::os::unix::net::UnixListener::bind(sock_wt.join("package-lock.json")).unwrap();
        fs::write(sock_wt.join("package.json"), "{\"name\":\"demo\"}\n").unwrap();

        let dev_wt = dir.join("wt-dev-zero");
        fs::create_dir_all(&dev_wt).unwrap();
        std::os::unix::fs::symlink("/dev/zero", dev_wt.join("package-lock.json")).unwrap();
        fs::write(dev_wt.join("package.json"), "{\"name\":\"demo\"}\n").unwrap();

        let oversize_wt = dir.join("wt-oversize-note");
        fs::create_dir_all(oversize_wt.join("node_modules")).unwrap();
        fs::write(
            oversize_wt.join("node_modules").join(".toolroll-shared"),
            vec![b'x'; CHECKOUT_LINK_NOTE_MAX_BYTES + 128],
        )
        .unwrap();

        let deep_wt = dir.join("wt-deep-json");
        fs::create_dir_all(&deep_wt).unwrap();
        let mut deep_json = String::new();
        for _ in 0..(ORD_JSON_MAX_DEPTH + 64) {
            deep_json.push('[');
        }
        for _ in 0..(ORD_JSON_MAX_DEPTH + 64) {
            deep_json.push(']');
        }
        fs::write(deep_wt.join("package-lock.json"), &deep_json).unwrap();
        fs::write(deep_wt.join("package.json"), "{\"name\":\"demo\"}\n").unwrap();

        let machine = machine_context_from_os(Vec::new());
        let spare = |_p: &Path| false;
        for (label, wt_path) in [
            ("unix-socket", sock_wt.as_path()),
            ("dev-zero-symlink", dev_wt.as_path()),
            ("oversize-link-note", oversize_wt.as_path()),
            ("deep-json", deep_wt.as_path()),
        ] {
            write_ready();
            let conn = Connection::open_in_memory().unwrap();
            conn.execute_batch(
                "CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, released_at) VALUES (?1, '/repo', 'feat/bad', NULL, 1, ?2, ?2)",
                params![wt_path.to_string_lossy().as_ref(), iso_from_ms(old_ms)],
            )
            .unwrap();
            let part = sweep_unused_dependencies(&conn, &deps_root, now_ms, &machine, &spare);
            assert_eq!(
                part.count, 0,
                "{label} must fail closed and retain candidate shared dependency: {part:?}"
            );
            assert!(
                dep_dir.is_dir(),
                "{label}: shared dependency directory must remain intact"
            );
        }

        // 3. Explicit size bound and expired time bound on regular files.
        let reg_wt = dir.join("wt-regular");
        fs::create_dir_all(reg_wt.join("node_modules")).unwrap();
        fs::write(reg_wt.join("package-lock.json"), "{\"name\":\"demo\"}\n").unwrap();
        fs::write(reg_wt.join("package.json"), "{\"name\":\"demo\"}\n").unwrap();
        fs::write(
            reg_wt.join("node_modules").join(".toolroll-shared"),
            format!("{}\n", dep_dir.join("node_modules").display()),
        )
        .unwrap();

        assert_eq!(
            checkout_lock_digests_with_bounds(
                &reg_wt,
                4, // smaller than package-lock.json
                1024,
                Instant::now() + Duration::from_secs(2),
            ),
            LockDigestCheck::Uninspectable
        );
        assert_eq!(
            checkout_lock_digests_with_bounds(
                &reg_wt,
                1024,
                1024,
                Instant::now() - Duration::from_millis(1),
            ),
            LockDigestCheck::Uninspectable
        );
        assert_eq!(
            linked_shared_key_with_bounds(
                &reg_wt,
                &deps_root,
                4,
                Instant::now() + Duration::from_secs(2),
            ),
            LinkNoteCheck::Uninspectable
        );
        assert_eq!(
            linked_shared_key_with_bounds(
                &reg_wt,
                &deps_root,
                1024,
                Instant::now() - Duration::from_millis(1),
            ),
            LinkNoteCheck::Uninspectable
        );

        // 4. live_work_uses with a FIFO link note in an active worktree never blocks and fails closed for deps.
        let live_wt = dir.join("wt-live-fifo");
        fs::create_dir_all(live_wt.join("node_modules")).unwrap();
        let live_fifo = live_wt.join("node_modules").join(".toolroll-shared");
        let c_live_fifo = std::ffi::CString::new(live_fifo.to_string_lossy().as_bytes()).unwrap();
        assert_eq!(
            unsafe { libc::mkfifo(c_live_fifo.as_ptr(), 0o600 as libc::mode_t) },
            0
        );
        let live_conn = Connection::open_in_memory().unwrap();
        live_conn
            .execute_batch(
                "CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, finished_at TEXT, worktree TEXT);
                 CREATE TABLE run_process (id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, pid INTEGER, exited_at TEXT);
                 CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, released_at TEXT, expires_at TEXT NOT NULL);
                 CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);",
            )
            .unwrap();
        live_conn
            .execute(
                "INSERT INTO run (task_ref, finished_at, worktree) VALUES (1, NULL, ?1)",
                [live_wt.to_string_lossy().as_ref()],
            )
            .unwrap();
        assert!(
            live_work_uses(&live_conn, &deps_root, now_ms, &machine, &dep_dir),
            "live_work_uses must fail closed for deps targets when active worktree has FIFO link note"
        );
        assert!(
            !live_work_uses(
                &live_conn,
                &deps_root,
                now_ms,
                &machine,
                &dir.join("unrelated-temp"),
            ),
            "FIFO link note in active worktree must not falsely spare unrelated paths"
        );

        let _ = fs::remove_dir_all(&sock_dir);
        let _ = fs::remove_dir_all(&dir);
    }
}
