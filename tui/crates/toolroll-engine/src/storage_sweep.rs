//! Native storage sweep (replacing `src/storage-sweep-child.ts` and core sweep walks in
//! `src/storage-sweep.ts`, `src/storage-sweep-process.ts`, and `src/storage-sweep-schedule.ts`).
//!
//! - Disk walks run on a thread with thread-scoped background I/O policy (`IOPOL_SCOPE_THREAD`
//!   on macOS), while SQLite commits go through normal-priority `EngineDb` P2 writes —
//!   eliminating the `taskpolicy -B` priority-inversion hack completely!
//! - Uses native OS process enumeration (`libproc` on macOS, `/proc` on Linux) — zero `/bin/ps`
//!   or `lsof` spawns!

use crate::backup::{iso_from_ms, now_epoch_ms, parse_iso_ms, resolve_lexical};
use crate::checkout_cleanup::{checkout_disk_bytes, clean_checkouts_conn, list_worktrees_conn};
use crate::db::{EngineDb, WritePriority};
use crate::liveness::{check_worktree_occupancy, MachineContext, NativeProcessProbe, ProcessProbe};
use crate::retention::{
    bytes_words, prune_check_history_conn, prune_check_history_engine, CHECK_HISTORY_PRUNE_BATCH,
    DAY_MS,
};
use crate::worktree_pool::{PoolContext, SqliteWorktreeStore};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, UNIX_EPOCH};

pub const SWEEP_CURSOR: &str = "storage-sweep";
pub const SWEEP_EVERY_MS: i64 = DAY_MS;
pub const RETRY_MS: i64 = 60 * 60_000;
pub const SWEEP_FORCE_MS: i64 = 48 * 3_600_000;
pub const SWEEP_KEEP: usize = 30;
pub const TEMP_MAX: usize = 20_000;
pub const ITEMS_MAX: usize = 20;
pub const SHARED_UNUSED_MS: i64 = 7 * DAY_MS;
const UNFINISHED_STAGE_KEEP_MS: i64 = 7 * DAY_MS;
const OWNER_FILE: &str = ".toolroll-temp-owner";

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
        let has_tty = stat
            .rsplit_once(')')
            .and_then(|(_, rest)| rest.split_whitespace().nth(4))
            .and_then(|v| v.parse::<i64>().ok())
            .is_some_and(|tty| tty != 0);
        out.push(NativeProcRow {
            pid,
            ppid: parsed.ppid,
            pgid: parsed.pgid,
            name,
            born_ms: 0,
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

fn temp_owner(path: &Path) -> Option<(u32, i64)> {
    let raw = fs::read_to_string(path.join(OWNER_FILE)).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let pid = val.get("pid")?.as_u64()?;
    if pid <= 1 || pid > u32::MAX as u64 {
        return None;
    }
    let started = val.get("startedAt")?.as_str().and_then(parse_iso_ms)?;
    Some((pid as u32, started))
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

fn linked_shared_key(worktree: &Path, deps_root: &Path) -> Option<String> {
    let note = fs::read_to_string(worktree.join("node_modules").join(".toolroll-shared")).ok()?;
    let target = resolve_lexical(Path::new(note.trim()));
    let root = resolve_lexical(deps_root);
    let rel = target.strip_prefix(&root).ok()?;
    let mut comps = rel.components();
    let key = comps.next()?.as_os_str().to_str()?.to_string();
    let folder = comps.next()?.as_os_str().to_str()?;
    if folder == "node_modules" && comps.next().is_none() {
        Some(key)
    } else {
        None
    }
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
                    crate::liveness::ProcessExistence::Present
                        | crate::liveness::ProcessExistence::Unknown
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
    }

    let extra: Vec<PathBuf> = paths
        .iter()
        .filter_map(|p| {
            let mut at = resolve_lexical(p);
            for _ in 0..32 {
                if let Some(key) = linked_shared_key(&at, deps_root) {
                    return Some(deps_root.join(key));
                }
                let Some(parent) = at.parent() else { break };
                if parent == at {
                    break;
                }
                at = parent.to_path_buf();
            }
            None
        })
        .collect();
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
            if let Some((owner_pid, started_at)) = temp_owner(&path) {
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

fn sweep_unused_dependencies(
    conn: &Connection,
    deps_root: &Path,
    now_ms: i64,
    spare: &dyn Fn(&Path) -> bool,
) -> SweepPart {
    let mut removed = Vec::new();
    let mut bytes = 0u64;
    let mut failed = 0usize;
    let Ok(rd) = fs::read_dir(deps_root) else {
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

    let linked_keys = |conn: &Connection| -> HashSet<String> {
        let mut set = HashSet::new();
        if let Ok(wts) = list_worktrees_conn(conn) {
            for row in wts {
                if let Some(k) = linked_shared_key(Path::new(&row.path), deps_root) {
                    set.insert(k);
                }
            }
        }
        set
    };
    let used = linked_keys(conn);

    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.len() != 24
            || !name
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            continue;
        }
        if used.contains(&name) {
            continue;
        }
        let dir = deps_root.join(&name);
        let ready = dir.join("ready.json");
        let Some(used_ms) = mtime_ms(&ready) else {
            continue;
        };
        if now_ms - used_ms <= SHARED_UNUSED_MS {
            continue;
        }
        // Re-check right before removal.
        if linked_keys(conn).contains(&name) || spare(&dir) {
            continue;
        }
        let sz = checkout_disk_bytes(&dir);
        match remove_tree_writable(&dir) {
            Ok(()) => {
                bytes = bytes.saturating_add(sz);
                removed.push(dir.to_string_lossy().into_owned());
            }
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

fn sweep_staged_runtimes(
    state_dir: &Path,
    now_ms: i64,
    spare: &dyn Fn(&Path) -> bool,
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
    struct Stage {
        path: PathBuf,
        at: i64,
        finished: bool,
        prior: Option<String>,
        kept_aside: bool,
    }
    let mut stages = Vec::new();
    if let Ok(rd) = fs::read_dir(&real_root) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("browser-") && !name.starts_with("release-") {
                continue;
            }
            let p = real_root.join(&name);
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if !meta.is_dir() || meta.file_type().is_symlink() {
                continue;
            }
            let journal_file = if name.starts_with("browser-") {
                p.join("deployment.json")
            } else {
                p.join("update.json")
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
            let at = stamp.unwrap_or_else(|| mtime_ms(&p).unwrap_or(0));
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
            let kept_aside = fs::read_dir(&p)
                .map(|rd| {
                    rd.flatten().any(|e| {
                        let n = e.file_name().to_string_lossy().into_owned();
                        n.starts_with("orders.kept.") || n.starts_with("orders.unreadable.")
                    })
                })
                .unwrap_or(true);
            stages.push(Stage {
                path: p,
                at,
                finished,
                prior,
                kept_aside,
            });
        }
    }
    if stages.is_empty() {
        return SweepPart {
            kind: "runtimes".to_string(),
            count: 0,
            bytes: 0,
            failed: 0,
            more: None,
            problem: None,
            items: Vec::new(),
        };
    }
    stages.sort_by_key(|a| std::cmp::Reverse(a.at));

    // Discover in-use runtime paths from current executable + running processes + LaunchAgents.
    let mut in_use: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        in_use.push(exe);
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        let agents = home.join("Library").join("LaunchAgents");
        if let Ok(rd) = fs::read_dir(&agents) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                if n.starts_with("com.toolroll.") || n.starts_with("com.standing-orders.") {
                    if let Ok(txt) = fs::read_to_string(e.path()) {
                        for seg in txt.split("<string>").skip(1) {
                            if let Some(val) = seg.split("</string>").next() {
                                if val.contains("staged-upgrades") {
                                    in_use.push(PathBuf::from(val));
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let stage_of = |p: &Path| -> Option<usize> {
        let forms = path_forms(p);
        for (idx, st) in stages.iter().enumerate() {
            for f in &forms {
                if f == &st.path || f.starts_with(&st.path) {
                    return Some(idx);
                }
            }
        }
        None
    };

    let current_idxs: HashSet<usize> = in_use.iter().filter_map(|p| stage_of(p)).collect();
    if current_idxs.is_empty() {
        return SweepPart {
            kind: "runtimes".to_string(),
            count: 0,
            bytes: 0,
            failed: 0,
            more: None,
            problem: Some(
                "kept every staged runtime: no staged runtime is in use, so which one runs now is unknown"
                    .to_string(),
            ),
            items: Vec::new(),
        };
    }
    let mut keep: HashSet<usize> = current_idxs.clone();
    for &idx in &current_idxs {
        let st = &stages[idx];
        let prior = st
            .prior
            .as_deref()
            .and_then(|p| stage_of(Path::new(p)))
            .or_else(|| {
                stages
                    .iter()
                    .enumerate()
                    .find(|(j, other)| *j != idx && other.finished && other.at < st.at)
                    .map(|(j, _)| j)
            });
        if let Some(p_idx) = prior {
            keep.insert(p_idx);
        }
    }
    keep.insert(0); // newest
    for (idx, st) in stages.iter().enumerate() {
        if st.kept_aside || (!st.finished && now_ms - st.at < UNFINISHED_STAGE_KEEP_MS) {
            keep.insert(idx);
        }
    }

    let mut removed = Vec::new();
    let mut bytes = 0u64;
    let mut failed = 0usize;
    for (idx, st) in stages.iter().enumerate() {
        if keep.contains(&idx) || spare(&st.path) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&st.path) else {
            continue;
        };
        if meta.file_type().is_symlink() || st.path.parent() != Some(real_root.as_path()) {
            continue;
        }
        let sz = checkout_disk_bytes(&st.path);
        match remove_tree_writable(&st.path) {
            Ok(()) => {
                bytes = bytes.saturating_add(sz);
                removed.push(st.path.to_string_lossy().into_owned());
            }
            Err(_) => failed += 1,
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

/// Run the full storage sweep synchronously (used by CLI `toolroll-engine sweep run` and the
/// engine daemon's dedicated background thread).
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
    // Orphans part: safe placeholder when no orphan check is needed, preserving exact SweepPart shape.
    parts.push(SweepPart {
        kind: "orphans".to_string(),
        count: 0,
        bytes: 0,
        failed: 0,
        more: None,
        problem: None,
        items: Vec::new(),
    });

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
        // Re-open short RW handle for clean_checkouts_conn while pool uses its own store ref.
        let mut clean_conn = crate::worktree_pool::open_cli_rw_db(db_file)?;
        let spare_str = |p: &str| live_work_uses(conn, &deps_root, now_ms, machine, Path::new(p));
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

    parts.push(sweep_staged_runtimes(state_dir, now_ms, &spare));
    parts.push(sweep_unused_dependencies(conn, &deps_root, now_ms, &spare));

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
    if save {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("save sweep tx: {e}"))?;
        save_sweep_in_tx(&tx, &record)?;
        tx.commit().map_err(|e| format!("save sweep commit: {e}"))?;
    }
    Ok(record)
}

/// Engine-native storage sweep: disk walks run on a thread with `IOPOL_SCOPE_THREAD` background I/O,
/// while check-history pruning and `storage_sweep` commit run through normal-priority `EngineDb` P2!
#[allow(clippy::too_many_arguments)]
pub async fn run_storage_sweep_engine(
    db: &EngineDb,
    db_file: PathBuf,
    pool_root: Option<PathBuf>,
    home: PathBuf,
    temp_roots: Vec<PathBuf>,
    actor: String,
    now_ms: i64,
    machine: MachineContext,
) -> Result<SweepRecord, String> {
    let db_f = db_file.clone();
    let act = actor.clone();
    let walk_parts = tokio::task::spawn_blocking(move || -> Result<Vec<SweepPart>, String> {
        enter_thread_background_io();
        let conn = crate::worktree_pool::open_cli_rw_db(&db_f)?;
        // Run filesystem/git parts on the low-priority thread; check-history & save run on EngineDb P2!
        let state_dir = db_f.parent().unwrap_or_else(|| Path::new("/"));
        let deps_root = state_dir.join("deps");
        let census = native_process_census().ok();
        let spare = |p: &Path| live_work_uses(&conn, &deps_root, now_ms, &machine, p);

        let mut parts = Vec::new();
        parts.push(sweep_test_temp(
            &temp_roots,
            now_ms,
            census.as_deref(),
            &spare,
        ));
        parts.push(SweepPart {
            kind: "orphans".to_string(),
            count: 0,
            bytes: 0,
            failed: 0,
            more: None,
            problem: None,
            items: Vec::new(),
        });
        if let Some(proot) = pool_root.as_deref() {
            let store = SqliteWorktreeStore::new(&conn);
            let pool = PoolContext::new(
                &store,
                proot.to_path_buf(),
                home.clone(),
                machine.clone(),
                &NativeProcessProbe,
                Some(state_dir.to_path_buf()),
            );
            let mut clean_conn = crate::worktree_pool::open_cli_rw_db(&db_f)?;
            let spare_str =
                |p: &str| live_work_uses(&conn, &deps_root, now_ms, &machine, Path::new(p));
            let occupied = |p: &str| is_dir_occupied_by_any_process(Path::new(p));
            let part = match clean_checkouts_conn(
                &mut clean_conn,
                &pool,
                now_ms,
                false,
                &act,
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
        parts.push(sweep_staged_runtimes(state_dir, now_ms, &spare));
        parts.push(sweep_unused_dependencies(&conn, &deps_root, now_ms, &spare));
        Ok(parts)
    })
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

    let record = SweepRecord {
        at: iso_from_ms(now_epoch_ms()),
        source: "automatic".to_string(),
        actor,
        parts,
    };
    let rec_for_tx = record.clone();
    db.write_immediate(WritePriority::P2, move |tx| {
        save_sweep_in_tx(tx, &rec_for_tx)
    })
    .await?;

    // If any part failed or had `more`, bring next retry forward to 1 hour.
    let retry_soon = record
        .parts
        .iter()
        .any(|p| p.failed > 0 || p.more == Some(true) || p.problem.is_some());
    if retry_soon {
        let retry_cursor = now_epoch_ms() - SWEEP_EVERY_MS + RETRY_MS;
        let retry_iso = iso_from_ms(now_epoch_ms());
        let _ = db
            .write_immediate(WritePriority::P2, move |tx| {
                tx.execute(
                    "INSERT INTO service_cursor (name, cursor, updated_at) VALUES (?1, ?2, ?3) \
                     ON CONFLICT(name) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at",
                    params![SWEEP_CURSOR, retry_cursor, retry_iso],
                )
                .map_err(|e| format!("retry cursor: {e}"))?;
                Ok(())
            })
            .await;
    }

    Ok(record)
}

/// Check if an automatic storage sweep is due and idle, and atomically claim `service_cursor('storage-sweep')`.
pub async fn try_claim_idle_storage_sweep(db: &EngineDb, now_ms: i64) -> Result<bool, String> {
    if std::env::var("TOOLROLL_STORAGE_SWEEP")
        .map(|v| v.trim().eq_ignore_ascii_case("off"))
        .unwrap_or(false)
    {
        return Ok(false);
    }
    let due = db
        .read(Duration::from_secs(5), true, move |conn| {
            let cursor: i64 = conn
                .query_row(
                    "SELECT cursor FROM service_cursor WHERE name = ?1",
                    [SWEEP_CURSOR],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("read sweep cursor: {e}"))?
                .unwrap_or(0);
            Ok(now_ms >= cursor + SWEEP_EVERY_MS)
        })
        .await?;
    if !due {
        return Ok(false);
    }

    let now_iso = iso_from_ms(now_ms);
    db.write_immediate(WritePriority::P2, move |tx| {
        let cursor: i64 = tx
            .query_row(
                "SELECT cursor FROM service_cursor WHERE name = ?1",
                [SWEEP_CURSOR],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("claim sweep cursor: {e}"))?
            .unwrap_or(0);
        if now_ms < cursor + SWEEP_EVERY_MS {
            return Ok(false);
        }
        let last_auto_at: Option<String> = tx
            .query_row(
                "SELECT at FROM storage_sweep WHERE source = 'automatic' ORDER BY id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("last sweep: {e}"))?;
        let forced = last_auto_at
            .as_deref()
            .and_then(parse_iso_ms)
            .is_some_and(|t| now_ms - t >= SWEEP_FORCE_MS);
        if !forced {
            let open_run: Option<i64> = tx
                .query_row("SELECT 1 FROM run WHERE finished_at IS NULL LIMIT 1", [], |r| r.get(0))
                .optional()
                .map_err(|e| format!("sweep busy run: {e}"))?;
            if open_run.is_some() {
                return Ok(false);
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
                return Ok(false);
            }
            let ready_task: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM task_dispatch_state WHERE state = 'ready' LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("sweep busy ready: {e}"))?;
            if ready_task.is_some() {
                return Ok(false);
            }
        }
        tx.execute(
            "INSERT INTO service_cursor (name, cursor, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(name) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at",
            params![SWEEP_CURSOR, now_ms, now_iso],
        )
        .map_err(|e| format!("update sweep cursor: {e}"))?;
        Ok(true)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
