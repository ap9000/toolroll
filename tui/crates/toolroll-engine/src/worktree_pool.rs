//! Checkout pool, reservations, hardened Git operations, and dirfd-pinned broken-checkout recovery.
//!
//! Replaces the core TS pool implementation (`src/worktree.ts`):
//! - Deterministic `worktree_path` / `pool_root_of` layout with symlink-refusing `DirFd` validation.
//! - Cross-process reservation (`<target>.occupancy`) arbitrated by OS `CheckoutLock` and published
//!   with `openat(O_CREAT|O_EXCL|O_NOFOLLOW)` + `renameat` on the pinned project dirfd, plus an RAII
//!   in-process busy guard that never leaks on error or panic.
//! - Full lease, release, adopt, orphans, inspect, prove_recreatable, prune, slim, discard,
//!   discard_changes, freshen (fresh base), and save_work_patch.
//! - Safe automatic recovery (`set_aside_broken_checkout`) when `recover: true` (e.g. a nested
//!   repository under `evidence/`):
//!   1. Pins `<pool>`, `<project>`, `<target>`, and `<repo>/.git/worktrees` with `DirFd` (`O_NOFOLLOW`).
//!   2. Locates ONLY this checkout's admin dir from `<repo>/.git/worktrees` via bidirectional
//!      `(st_dev, st_ino)` proof; NEVER runs `git worktree prune`.
//!   3. Inspects `<admin>/HEAD`, `<admin>/index` (copied to a private temp file and diffed against
//!      `refs/heads/<branch>` via a frozen repo view — never entering the broken working tree),
//!      `<admin>/logs/HEAD` reflog reachability, and worktree-local refs / in-progress state;
//!      REFUSES if any staged-only changes, detached/off-branch HEAD, worktree-local refs, or
//!      reflog-only commits would be stranded.
//!   4. Atomically moves BOTH `<target>` → `<pool>/.set-aside/<project>/<entry>/worktree` AND
//!      `<repo>/.git/worktrees/<wt_name>` → `<entry>/git-admin` via pinned `renameat` (with
//!      SHA-256-verified `EXDEV` fallback on ONLY `<wt_name>`), preserving `HEAD`, `index`, and
//!      reflogs intact while never touching any sibling checkout.

use crate::db::{EngineDb, WritePriority};
use crate::git_view::{
    ensure_git_views_root, quiet_after_incident, random_hex, run_repo_git_no_worktree,
    run_repo_git_no_worktree_with_stdin, run_teardown_git, sha256_hex, stat_is_dir, stat_is_reg,
    CheckoutLock, CheckoutLockError, DirFd, GitExecResult,
};
use crate::liveness::{
    check_worktree_occupancy, os_hostname, proven_dead_by_boot_change, MachineContext,
    NativeProcessProbe, ProcessExistence, ProcessProbe, WorktreeOccupancy, WORKTREE_LEASE_MARKER,
};
use crate::projection::{now_epoch_ms, now_iso};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

pub const MARKER: &str = WORKTREE_LEASE_MARKER;
pub const SET_ASIDE_DIR: &str = ".set-aside";
pub const NEVER_INDEX: &str = ".metadata_never_index";
pub const SCOUT_PREFIX: &str = "toolroll-scout/";
pub const RESERVATION_LOCK_MS: u64 = 10_000;
pub const RESERVATION_RELEASE_LOCK_MS: u64 = 60_000;
pub const HANDOFF_PREFIX: &str = "STANDING-ORDERS-DONE-";
pub const MAILBOX_SUFFIX: &str = ".json";
const HANDOFF_PAYLOAD_CAP: u64 = 32 * 1024;
const LANDING_HOLD_PREFIX: &str = "landing_hold:";

pub const SLIM_NAMES: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".parcel-cache",
    "coverage",
    "target",
];

const DEPENDENCY_DIRS: &[&str] = &[
    "node_modules",
    "target",
    ".venv",
    "venv",
    "vendor",
    ".cargo",
    ".next",
    "dist",
    "build",
    "out",
];

const IN_PROGRESS_GIT_ENTRIES: &[&str] = &[
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
    "BISECT_START",
    "BISECT_HEAD",
    "AUTO_MERGE",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BusyMode {
    Leasing,
    Removing,
}

static BUSY_MAP: OnceLock<Mutex<HashMap<PathBuf, BusyMode>>> = OnceLock::new();

fn busy_map() -> &'static Mutex<HashMap<PathBuf, BusyMode>> {
    BUSY_MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

struct BusyGuard {
    key: PathBuf,
}

impl BusyGuard {
    fn acquire(path: &Path, mode: BusyMode) -> Option<Self> {
        let key = path.to_path_buf();
        let mut g = busy_map().lock().ok()?;
        if g.contains_key(&key) {
            return None;
        }
        g.insert(key.clone(), mode);
        Some(Self { key })
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = busy_map().lock() {
            g.remove(&self.key);
        }
    }
}

pub fn is_busy(path: &Path) -> bool {
    busy_map()
        .lock()
        .map(|g| g.contains_key(path))
        .unwrap_or(false)
}

// ============================================================================
// Wire / Domain Types (exact JSON parity with src/worktree.ts)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRow {
    pub path: String,
    pub repo: String,
    pub branch: String,
    pub runner: Option<String>,
    pub task_ref: Option<i64>,
    pub created_at: String,
    pub leased_at: Option<String>,
    pub released_at: Option<String>,
    pub verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_epoch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunMeta {
    pub id: i64,
    pub role: String,
    pub outcome: Option<String>,
    pub reason: Option<String>,
    pub parent_run: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReclaimOption {
    pub evidence_root: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshBaseOption {
    pub main: String,
    pub recorded_base: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseRequest {
    pub repo: String,
    pub branch: String,
    pub runner: String,
    #[serde(default)]
    pub task_ref: Option<i64>,
    pub now: String,
    #[serde(default)]
    pub base: Option<String>,
    #[serde(default)]
    pub reclaim: Option<ReclaimOption>,
    #[serde(default)]
    pub reuse_branch: bool,
    #[serde(default)]
    pub fresh_base: Option<FreshBaseOption>,
    #[serde(default)]
    pub recover: bool,
    /// PID to stamp into `.standing-orders-lease` (defaults to current process if omitted;
    /// Executor RPC passes the Node worker PID so occupancy reflects the worker holding the lease).
    #[serde(default)]
    pub holder_pid: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BaseMoved {
    pub from: String,
    pub behind: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BaseStanding {
    pub head: String,
    pub main: String,
    pub behind: i64,
    pub moved: Option<BaseMoved>,
    pub kept: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
#[allow(clippy::large_enum_variant)]
pub enum LeaseResult {
    Ok {
        ok: bool,
        worktree: WorktreeRow,
        created: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        reclaimed: Option<String>,
        #[serde(rename = "resumedFromRun", skip_serializing_if = "Option::is_none")]
        resumed_from_run: Option<i64>,
        #[serde(rename = "recoveryKind", skip_serializing_if = "Option::is_none")]
        recovery_kind: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        base: Option<Option<BaseStanding>>,
        #[serde(rename = "setAside", skip_serializing_if = "Option::is_none")]
        set_aside: Option<String>,
    },
    Err {
        ok: bool,
        reason: String,
        message: String,
    },
}

impl LeaseResult {
    pub fn err(reason: &str, message: impl Into<String>) -> Self {
        Self::Err {
            ok: false,
            reason: reason.to_string(),
            message: message.into(),
        }
    }

    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok { .. })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum StatelessMutation {
    SaveWorktree {
        row: WorktreeRow,
    },
    ForgetWorktree {
        path: String,
    },
    ForgetWorktreeSetup {
        path: String,
    },
    RecordBranchBaseMove {
        #[serde(rename = "taskRef")]
        task_ref: i64,
        branch: String,
        from: String,
        to: String,
        now: String,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatelessSnapshot {
    #[serde(default)]
    pub runners: Vec<String>,
    #[serde(default)]
    pub worktrees: Vec<WorktreeRow>,
    #[serde(default)]
    pub runs: Vec<RunMeta>,
    #[serde(default)]
    pub latest_run_by_path: HashMap<String, i64>,
    #[serde(default)]
    pub latest_recoverable_run_by_path: HashMap<String, i64>,
    #[serde(default)]
    pub landing_holds: Vec<i64>,
}

// ============================================================================
// Path & Naming Helpers (exact parity with src/worktree.ts)
// ============================================================================

pub fn normalise_path(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_string()
}

pub fn basename_of(repo: &str) -> String {
    let norm = normalise_path(repo);
    norm.rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("repo")
        .to_string()
}

pub fn safe_segment(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_dash = false;
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
            in_dash = false;
        } else if !in_dash {
            out.push('-');
            in_dash = true;
        }
    }
    let trimmed = out.trim_start_matches(['.', '-']);
    if trimmed.is_empty() {
        "x".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn worktree_path(root: &Path, repo: &str, branch: &str) -> PathBuf {
    let payload = format!("{}\0{branch}", normalise_path(repo));
    let digest = &sha256_hex(payload.as_bytes())[..8];
    root.join(safe_segment(&basename_of(repo)))
        .join(format!("{}-{digest}", safe_segment(branch)))
}

pub fn pool_root_of(path: &Path, repo: &str) -> Option<PathBuf> {
    let project = path.parent()?;
    let proj_name = project.file_name()?.to_str()?;
    let leaf = path.file_name()?.to_str()?;
    if proj_name != safe_segment(&basename_of(repo)) {
        return None;
    }
    let suffix = leaf.rsplit_once('-')?.1;
    if suffix.len() == 8
        && suffix
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        project.parent().map(|p| p.to_path_buf())
    } else {
        None
    }
}

pub fn branch_created_message(branch: &str) -> String {
    format!("Toolroll created branch {branch}")
}

pub fn looks_like_protocol_file(name: &str) -> bool {
    if looks_like_steer_folder(name) || looks_like_status_file(name) {
        return true;
    }
    let known_prefix = name.starts_with("STANDING-ORDERS-PARK-")
        || name.starts_with(HANDOFF_PREFIX)
        || name.starts_with("STANDING-ORDERS-PLAN-")
        || name.starts_with("STANDING-ORDERS-REVIEW-")
        || name.starts_with("STANDING-ORDERS-REPORT-")
        || name.starts_with("STANDING-ORDERS-PROOF-")
        || name.starts_with("STANDING-ORDERS-RUBRIC-")
        || name == "STANDING-ORDERS-OBSERVATIONS.json"
        || name.starts_with("STANDING-ORDERS-PROGRESS-")
        || name.starts_with("STANDING-ORDERS-PROPOSAL-")
        || name.starts_with("NIGHTORDERS-");
    known_prefix && name.ends_with(MAILBOX_SUFFIX)
}

fn is_16_lower_hex(s: &str) -> bool {
    s.len() == 16
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn looks_like_steer_folder(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("STANDING-ORDERS-STEER-") else {
        return false;
    };
    let head = rest.split('/').next().unwrap_or("");
    is_16_lower_hex(head)
}

fn looks_like_status_file(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("STANDING-ORDERS-STATUS-") else {
        return false;
    };
    let Some(hex) = rest.strip_suffix(".jsonl") else {
        return false;
    };
    is_16_lower_hex(hex)
}

fn is_valid_oid(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64)
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_zero_oid(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b == b'0')
}

/// Resolve path lexically (without following symlinks) like Node `path.resolve`.
fn lexical_resolve(p: &Path) -> PathBuf {
    let base = if p.is_absolute() {
        PathBuf::new()
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"))
    };
    let mut out = base;
    for c in p.components() {
        match c {
            Component::RootDir => out = PathBuf::from("/"),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(seg) => out.push(seg),
            Component::Prefix(pre) => out.push(pre.as_os_str()),
        }
    }
    out
}

/// Exact parity with TS `safePoolPath`: inspects every component from `root` to `target` with `lstat`
/// (refusing symlinks, regular files, loops, or unreadable folders; ENOENT allowed before creation).
pub fn safe_pool_path(root: &Path, target: &Path) -> bool {
    let base = lexical_resolve(root);
    let tgt = lexical_resolve(target);
    let Ok(rel) = tgt.strip_prefix(&base) else {
        return false;
    };
    let mut cur = base.clone();
    // Check base itself
    match fs::symlink_metadata(&cur) {
        Ok(m) => {
            if m.file_type().is_symlink() || !m.is_dir() {
                return false;
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return false,
    }
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                cur.push(seg);
                match fs::symlink_metadata(&cur) {
                    Ok(m) => {
                        if m.file_type().is_symlink() || !m.is_dir() {
                            return false;
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(_) => return false,
                }
            }
            Component::CurDir => {}
            _ => return false,
        }
    }
    true
}

/// Exact parity with TS `insidePool`: `path` exists as a plain directory strictly under `root`.
pub fn inside_pool(root: &Path, path: &Path) -> bool {
    if !safe_pool_path(root, path) {
        return false;
    }
    let Ok(real_root) = fs::canonicalize(root) else {
        return false;
    };
    let Ok(real_path) = fs::canonicalize(path) else {
        return false;
    };
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    real_path != real_root
        && real_path.starts_with(&real_root)
        && !meta.file_type().is_symlink()
        && meta.is_dir()
}

/// Ensure pool `root` and `<root>/<project>` exist with `O_NOFOLLOW` and return pinned `DirFd`s
/// `(root_fd, project_fd, target_leaf_name)`. Refuses if `root`, `<project>`, or `<target>` is a symlink.
fn open_pool_project_fds(
    root: &Path,
    target: &Path,
    create_missing: bool,
) -> Result<(DirFd, DirFd, String), String> {
    if !safe_pool_path(root, target) {
        return Err("The checkout pool contains a symlink or an unreadable folder.".to_string());
    }
    let base = lexical_resolve(root);
    let tgt = lexical_resolve(target);
    let rel = tgt
        .strip_prefix(&base)
        .map_err(|_| "The checkout path escapes the checkout pool.".to_string())?;
    let comps: Vec<String> = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str().map(str::to_string),
            _ => None,
        })
        .collect();
    if comps.len() != 2 {
        return Err("The checkout path does not match the pool layout.".to_string());
    }
    if create_missing && !base.exists() {
        fs::create_dir_all(&base)
            .map_err(|e| format!("could not create checkout pool root: {e}"))?;
    }
    let root_meta = fs::symlink_metadata(&base)
        .map_err(|_| "The checkout pool contains a symlink or an unreadable folder.".to_string())?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Err("The checkout pool contains a symlink or an unreadable folder.".to_string());
    }
    let real_root = fs::canonicalize(&base)
        .map_err(|_| "The checkout pool contains a symlink or an unreadable folder.".to_string())?;
    let root_fd = DirFd::open_nofollow(&real_root)
        .map_err(|_| "The checkout pool contains a symlink or an unreadable folder.".to_string())?;
    let project_fd = if create_missing {
        root_fd.mkdirat_and_open(&comps[0], 0o755 as libc::mode_t)
    } else {
        root_fd.openat_dir(&comps[0])
    }
    .map_err(|_| "The checkout pool contains a symlink or an unreadable folder.".to_string())?;
    // Verify leaf itself is not a symlink if it already exists.
    match project_fd.fstatat_nofollow(&comps[1]) {
        Ok(st) => {
            if !stat_is_dir(&st) {
                return Err(
                    "The checkout pool contains a symlink or an unreadable folder.".to_string(),
                );
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(_) => {
            return Err(
                "The checkout pool contains a symlink or an unreadable folder.".to_string(),
            );
        }
    }
    Ok((root_fd, project_fd, comps[1].clone()))
}

fn mark_never_index_fd(dir_fd: &DirFd) {
    if !dir_fd.entry_exists_nofollow(NEVER_INDEX) {
        let _ = dir_fd.create_file_excl(NEVER_INDEX, 0o644 as libc::mode_t);
    }
}

// ============================================================================
// DirFd-Pinned Checkout Reservation (OS lock + O_CREAT|O_EXCL|O_NOFOLLOW + renameat)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReservationNote {
    pid: u32,
    host: String,
    boot_id: Option<String>,
    token: String,
    #[serde(default)]
    machine_id: Option<String>,
}

enum ReserveError {
    Busy(String),
    Unwritable(String),
}

struct CheckoutReservation {
    _busy: BusyGuard,
    project_fd: DirFd,
    occ_name: String,
    token: String,
    lock_key: String,
    home: PathBuf,
}

impl CheckoutReservation {
    fn acquire(
        root: &Path,
        target: &Path,
        mode: BusyMode,
        home: &Path,
        machine: &MachineContext,
        probe: &dyn ProcessProbe,
        create_parents: bool,
    ) -> Result<Self, ReserveError> {
        let busy = BusyGuard::acquire(target, mode).ok_or_else(|| {
            ReserveError::Busy(format!(
                "{} is busy; try again in a moment",
                target.display()
            ))
        })?;

        let (root_fd, project_fd, leaf) = open_pool_project_fds(root, target, create_parents)
            .map_err(ReserveError::Unwritable)?;
        if create_parents {
            mark_never_index_fd(&root_fd);
            mark_never_index_fd(&project_fd);
        }

        let occ_name = format!("{leaf}.occupancy");
        let token = random_hex(12);
        let tmp_name = format!("{occ_name}.{token}");
        let lock_key = format!("reservation:{}", target.display());

        let _lock = match CheckoutLock::acquire(home, &lock_key, RESERVATION_LOCK_MS) {
            Ok(l) => l,
            Err(CheckoutLockError::Busy) => {
                return Err(ReserveError::Busy(format!(
                    "{} is busy; try again in a moment",
                    target.display()
                )));
            }
            Err(CheckoutLockError::Other(e)) => {
                return Err(ReserveError::Unwritable(format!(
                    "{} could not be reserved ({e})",
                    target.display()
                )));
            }
        };

        // Check existing reservation via O_NOFOLLOW on pinned project_fd.
        match project_fd.read_file_bounded(&occ_name, 16 * 1024) {
            Ok(bytes) => {
                let alive = match serde_json::from_slice::<ReservationNote>(&bytes) {
                    Ok(note) => reservation_alive(&note, machine, probe),
                    Err(_) => true, // Unreadable/corrupt reservation is occupied (fail-closed).
                };
                if alive {
                    return Err(ReserveError::Busy(format!(
                        "{} is busy; try again in a moment",
                        target.display()
                    )));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => {
                // Symlink or unreadable reservation file -> fail closed as busy.
                return Err(ReserveError::Busy(format!(
                    "{} is busy; try again in a moment",
                    target.display()
                )));
            }
        }

        let note = ReservationNote {
            pid: machine.current_pid,
            host: os_hostname().unwrap_or_else(|| "localhost".to_string()),
            boot_id: probe.boot_id(),
            token: token.clone(),
            machine_id: machine.machine_id.clone(),
        };
        let payload = serde_json::to_vec(&note)
            .map_err(|e| ReserveError::Unwritable(format!("encode reservation: {e}")))?;

        let mut f = project_fd
            .create_file_excl(&tmp_name, 0o600 as libc::mode_t)
            .map_err(|e| {
                ReserveError::Unwritable(format!(
                    "{} could not be reserved ({e})",
                    target.display()
                ))
            })?;
        let write_ok = f.write_all(&payload).and_then(|()| f.flush());
        drop(f);
        if let Err(e) = write_ok {
            let _ = project_fd.unlinkat(&tmp_name, false);
            return Err(ReserveError::Unwritable(format!(
                "{} could not be reserved ({e})",
                target.display()
            )));
        }
        if let Err(e) = project_fd.renameat_to(&tmp_name, &project_fd, &occ_name) {
            let _ = project_fd.unlinkat(&tmp_name, false);
            return Err(ReserveError::Unwritable(format!(
                "{} could not be reserved ({e})",
                target.display()
            )));
        }

        Ok(Self {
            _busy: busy,
            project_fd,
            occ_name,
            token,
            lock_key,
            home: home.to_path_buf(),
        })
    }
    /// Publish a cross-process reservation owned by `machine.current_pid`, returning its token.
    /// Released via `release_external_reservation`.
    pub fn acquire_external_reservation(
        root: &Path,
        target: &Path,
        home: &Path,
        machine: &MachineContext,
        probe: &dyn ProcessProbe,
    ) -> Result<String, ReserveError> {
        let (_root_fd, project_fd, leaf) =
            open_pool_project_fds(root, target, false).map_err(ReserveError::Unwritable)?;
        let occ_name = format!("{leaf}.occupancy");
        let token = random_hex(12);
        let tmp_name = format!("{occ_name}.{token}");
        let lock_key = format!("reservation:{}", target.display());
        let _lock = match CheckoutLock::acquire(home, &lock_key, RESERVATION_LOCK_MS) {
            Ok(l) => l,
            Err(CheckoutLockError::Busy) => {
                return Err(ReserveError::Busy(format!(
                    "{} is busy; try again in a moment",
                    target.display()
                )));
            }
            Err(CheckoutLockError::Other(e)) => {
                return Err(ReserveError::Unwritable(format!(
                    "{} could not be reserved ({e})",
                    target.display()
                )));
            }
        };
        match project_fd.read_file_bounded(&occ_name, 16 * 1024) {
            Ok(bytes) => {
                let alive = match serde_json::from_slice::<ReservationNote>(&bytes) {
                    Ok(note) => reservation_alive(&note, machine, probe),
                    Err(_) => true,
                };
                if alive {
                    return Err(ReserveError::Busy(format!(
                        "{} is busy; try again in a moment",
                        target.display()
                    )));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => {
                return Err(ReserveError::Busy(format!(
                    "{} is busy; try again in a moment",
                    target.display()
                )));
            }
        }
        let note = ReservationNote {
            pid: machine.current_pid,
            host: os_hostname().unwrap_or_else(|| "localhost".to_string()),
            boot_id: probe.boot_id(),
            token: token.clone(),
            machine_id: machine.machine_id.clone(),
        };
        let payload = serde_json::to_vec(&note)
            .map_err(|e| ReserveError::Unwritable(format!("encode reservation: {e}")))?;
        let mut f = project_fd
            .create_file_excl(&tmp_name, 0o600 as libc::mode_t)
            .map_err(|e| {
                ReserveError::Unwritable(format!(
                    "{} could not be reserved ({e})",
                    target.display()
                ))
            })?;
        let write_ok = f.write_all(&payload).and_then(|()| f.flush());
        drop(f);
        if let Err(e) = write_ok {
            let _ = project_fd.unlinkat(&tmp_name, false);
            return Err(ReserveError::Unwritable(format!(
                "{} could not be reserved ({e})",
                target.display()
            )));
        }
        if let Err(e) = project_fd.renameat_to(&tmp_name, &project_fd, &occ_name) {
            let _ = project_fd.unlinkat(&tmp_name, false);
            return Err(ReserveError::Unwritable(format!(
                "{} could not be reserved ({e})",
                target.display()
            )));
        }
        Ok(token)
    }

    pub fn verify_external_reservation(
        root: &Path,
        target: &Path,
        machine: &MachineContext,
        expected_token: &str,
    ) -> bool {
        let Ok((_root_fd, project_fd, leaf)) = open_pool_project_fds(root, target, false) else {
            return false;
        };
        let occ_name = format!("{leaf}.occupancy");
        let Ok(bytes) = project_fd.read_file_bounded(&occ_name, 16 * 1024) else {
            return false;
        };
        serde_json::from_slice::<ReservationNote>(&bytes)
            .is_ok_and(|note| note.token == expected_token && note.pid == machine.current_pid)
    }

    pub fn release_external_reservation(
        root: &Path,
        target: &Path,
        home: &Path,
        machine: &MachineContext,
        expected_token: &str,
    ) {
        let Ok((_root_fd, project_fd, leaf)) = open_pool_project_fds(root, target, false) else {
            return;
        };
        let occ_name = format!("{leaf}.occupancy");
        let lock_key = format!("reservation:{}", target.display());
        let Ok(_lock) = CheckoutLock::acquire(home, &lock_key, RESERVATION_RELEASE_LOCK_MS) else {
            return;
        };
        if let Ok(bytes) = project_fd.read_file_bounded(&occ_name, 16 * 1024) {
            if let Ok(note) = serde_json::from_slice::<ReservationNote>(&bytes) {
                if note.token == expected_token && note.pid == machine.current_pid {
                    let _ = project_fd.unlinkat(&occ_name, false);
                }
            }
        }
    }
}

impl Drop for CheckoutReservation {
    fn drop(&mut self) {
        let Ok(_lock) =
            CheckoutLock::acquire(&self.home, &self.lock_key, RESERVATION_RELEASE_LOCK_MS)
        else {
            return;
        };
        if let Ok(bytes) = self.project_fd.read_file_bounded(&self.occ_name, 16 * 1024) {
            if let Ok(note) = serde_json::from_slice::<ReservationNote>(&bytes) {
                if note.token == self.token {
                    let _ = self.project_fd.unlinkat(&self.occ_name, false);
                }
            }
        }
    }
}

fn reservation_alive(
    note: &ReservationNote,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
) -> bool {
    if note.pid == 0 || !machine.is_this_machine(&note.host, note.machine_id.as_deref()) {
        return true;
    }
    if note.boot_id.is_some()
        && proven_dead_by_boot_change(
            &note.host,
            note.boot_id.as_deref(),
            note.machine_id.as_deref(),
            machine,
            probe.boot_id().as_deref(),
        )
    {
        return false;
    }
    probe.exists(note.pid) != ProcessExistence::Absent
}

// ============================================================================
// Nested Repository Diagnostic (bounded DirFd walk, dependency dirs last)
// ============================================================================

/// Locate the first nested `.git` entry inside `root` using `DirFd` (`O_NOFOLLOW`), deferring
/// dependency/build directories (`node_modules`, `target`, etc.) so `evidence/...` is found first.
pub fn nested_repository_in(root: &Path) -> Option<String> {
    const MAX_DEPTH: usize = 12;
    const MAX_ENTRIES: usize = 25_000;

    let Ok(root_fd) = DirFd::open_nofollow(root) else {
        return None;
    };
    let mut normal_q: VecDeque<(DirFd, String, usize)> = VecDeque::new();
    let mut deferred_q: VecDeque<(DirFd, String, usize)> = VecDeque::new();
    let mut seen = 0usize;

    let Ok(top_names) = root_fd.read_dir_names() else {
        return None;
    };
    for name in top_names {
        if name == ".git" {
            continue;
        }
        seen += 1;
        if seen > MAX_ENTRIES {
            return None;
        }
        let Ok(st) = root_fd.fstatat_nofollow(&name) else {
            continue;
        };
        if !stat_is_dir(&st) {
            continue;
        }
        let Ok(sub_fd) = root_fd.openat_dir(&name) else {
            continue;
        };
        if DEPENDENCY_DIRS.contains(&name.as_str()) {
            deferred_q.push_back((sub_fd, name, 1));
        } else {
            normal_q.push_back((sub_fd, name, 1));
        }
    }

    while let Some((dir_fd, rel_path, depth)) =
        normal_q.pop_front().or_else(|| deferred_q.pop_front())
    {
        if dir_fd.entry_exists_nofollow(".git") {
            return Some(rel_path);
        }
        if depth >= MAX_DEPTH {
            continue;
        }
        let Ok(names) = dir_fd.read_dir_names() else {
            continue;
        };
        for name in names {
            seen += 1;
            if seen > MAX_ENTRIES {
                return None;
            }
            let Ok(st) = dir_fd.fstatat_nofollow(&name) else {
                continue;
            };
            if !stat_is_dir(&st) {
                continue;
            }
            let Ok(sub_fd) = dir_fd.openat_dir(&name) else {
                continue;
            };
            let child_rel = format!("{rel_path}/{name}");
            if DEPENDENCY_DIRS.contains(&name.as_str()) {
                deferred_q.push_back((sub_fd, child_rel, depth + 1));
            } else {
                normal_q.push_back((sub_fd, child_rel, depth + 1));
            }
        }
    }
    None
}

// ============================================================================
// Storage Abstraction (SQLite direct, EngineDb writer/reader, Stateless JSON)
// ============================================================================

pub trait WorktreeStore {
    fn has_runner(&self, runner: &str) -> Result<bool, String>;
    fn get_worktree(&self, path: &str) -> Result<Option<WorktreeRow>, String>;
    fn list_worktrees_for_repo(&self, repo: &str) -> Result<Vec<WorktreeRow>, String>;
    fn save_worktree(&self, row: &WorktreeRow) -> Result<(), String>;
    fn forget_worktree(&self, path: &str) -> Result<(), String>;
    fn forget_worktree_if_released(
        &self,
        path: &str,
        expected_released_at: &str,
    ) -> Result<bool, String>;
    fn forget_worktree_setup(&self, path: &str) -> Result<(), String>;
    fn latest_run_in_worktree(&self, path: &str) -> Result<Option<i64>, String>;
    fn latest_recoverable_run_in_worktree(&self, path: &str) -> Result<Option<i64>, String>;
    fn get_run(&self, id: i64) -> Result<Option<RunMeta>, String>;
    fn record_branch_base_move(
        &self,
        task_ref: i64,
        branch: &str,
        from_rev: &str,
        to_rev: &str,
        moved_at: &str,
    ) -> Result<(), String>;
    fn adopt_and_forget_atomic(
        &self,
        repo: &str,
        adoptable: &[String],
        missing: &[String],
        now_iso: &str,
        is_in_use: &dyn Fn(&Path) -> bool,
    ) -> Result<(Vec<String>, Vec<String>), String>;
    fn is_landing_held(&self, task_ref: i64, now_ms: i64) -> Result<bool, String>;
}

fn read_worktree_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorktreeRow> {
    Ok(WorktreeRow {
        path: row.get("path")?,
        repo: row.get("repo")?,
        branch: row.get("branch")?,
        runner: row.get("runner")?,
        task_ref: row.get("task_ref")?,
        created_at: row.get("created_at")?,
        leased_at: row.get("leased_at")?,
        released_at: row.get("released_at")?,
        verified: row.get::<_, i64>("verified")? != 0,
        lease_epoch: row.get("lease_epoch")?,
        setup_digest: row.get("setup_digest").ok().flatten(),
    })
}

fn sql_save_worktree(conn: &Connection, row: &WorktreeRow) -> Result<(), String> {
    conn.execute(
        "INSERT INTO worktree (path, repo, branch, runner, task_ref, created_at, leased_at, released_at, verified, lease_epoch)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT (path) DO UPDATE SET
           repo = excluded.repo,
           branch = excluded.branch,
           runner = excluded.runner,
           task_ref = excluded.task_ref,
           leased_at = excluded.leased_at,
           released_at = excluded.released_at,
           verified = excluded.verified,
           lease_epoch = excluded.lease_epoch",
        params![
            row.path,
            row.repo,
            row.branch,
            row.runner,
            row.task_ref,
            row.created_at,
            row.leased_at,
            row.released_at,
            if row.verified { 1i64 } else { 0i64 },
            row.lease_epoch,
        ],
    )
    .map_err(|e| format!("save_worktree: {e}"))?;
    Ok(())
}

fn sql_is_landing_held(conn: &Connection, task_ref: i64, now_ms: i64) -> Result<bool, String> {
    let key = format!("{LANDING_HOLD_PREFIX}{task_ref}");
    let val: Option<String> = conn
        .query_row(
            "SELECT value FROM housekeeping_cursor WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .unwrap_or(None);
    let Some(raw) = val else {
        return Ok(false);
    };
    let expires: i64 = serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v.get("expiresMs").and_then(|x| x.as_i64()))
        .unwrap_or(0);
    Ok(expires > now_ms)
}

pub struct SqliteWorktreeStore<'a> {
    pub conn: &'a Connection,
}

impl<'a> SqliteWorktreeStore<'a> {
    pub fn new(conn: &'a Connection) -> Self {
        Self { conn }
    }
}

impl<'a> WorktreeStore for SqliteWorktreeStore<'a> {
    fn has_runner(&self, runner: &str) -> Result<bool, String> {
        let found: Option<String> = self
            .conn
            .query_row(
                "SELECT name FROM runner WHERE name = ?1",
                params![runner],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("has_runner: {e}"))?;
        Ok(found.is_some())
    }

    fn get_worktree(&self, path: &str) -> Result<Option<WorktreeRow>, String> {
        self.conn
            .query_row(
                "SELECT * FROM worktree WHERE path = ?1",
                params![path],
                read_worktree_row,
            )
            .optional()
            .map_err(|e| format!("get_worktree: {e}"))
    }

    fn list_worktrees_for_repo(&self, repo: &str) -> Result<Vec<WorktreeRow>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT * FROM worktree WHERE repo = ?1")
            .map_err(|e| format!("list_worktrees prepare: {e}"))?;
        let rows = stmt
            .query_map(params![repo], read_worktree_row)
            .map_err(|e| format!("list_worktrees query: {e}"))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| format!("list_worktrees row: {e}"))?);
        }
        Ok(out)
    }

    fn save_worktree(&self, row: &WorktreeRow) -> Result<(), String> {
        sql_save_worktree(self.conn, row)
    }

    fn forget_worktree(&self, path: &str) -> Result<(), String> {
        self.conn
            .execute("DELETE FROM worktree WHERE path = ?1", params![path])
            .map_err(|e| format!("forget_worktree: {e}"))?;
        Ok(())
    }

    fn forget_worktree_if_released(
        &self,
        path: &str,
        expected_released_at: &str,
    ) -> Result<bool, String> {
        let n = self
            .conn
            .execute(
                "DELETE FROM worktree WHERE path = ?1 AND runner IS NULL AND released_at = ?2",
                params![path, expected_released_at],
            )
            .map_err(|e| format!("forget_worktree_if_released: {e}"))?;
        Ok(n > 0)
    }

    fn forget_worktree_setup(&self, path: &str) -> Result<(), String> {
        self.conn
            .execute(
                "UPDATE worktree SET setup_digest = NULL WHERE path = ?1",
                params![path],
            )
            .map_err(|e| format!("forget_worktree_setup: {e}"))?;
        Ok(())
    }

    fn latest_run_in_worktree(&self, path: &str) -> Result<Option<i64>, String> {
        self.conn
            .query_row(
                "SELECT id FROM run WHERE worktree = ?1 ORDER BY id DESC LIMIT 1",
                params![path],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("latest_run_in_worktree: {e}"))
    }

    fn latest_recoverable_run_in_worktree(&self, path: &str) -> Result<Option<i64>, String> {
        self.conn
            .query_row(
                "SELECT id FROM run WHERE worktree = ?1
                 AND (outcome IS NULL OR reason IN ('interrupted', 'no-handoff') OR parent_run IS NOT NULL)
                 ORDER BY id DESC LIMIT 1",
                params![path],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("latest_recoverable_run_in_worktree: {e}"))
    }

    fn get_run(&self, id: i64) -> Result<Option<RunMeta>, String> {
        self.conn
            .query_row(
                "SELECT id, role, outcome, reason, parent_run FROM run WHERE id = ?1",
                params![id],
                |r| {
                    Ok(RunMeta {
                        id: r.get("id")?,
                        role: r.get("role")?,
                        outcome: r.get("outcome")?,
                        reason: r.get("reason")?,
                        parent_run: r.get("parent_run")?,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("get_run: {e}"))
    }

    fn record_branch_base_move(
        &self,
        task_ref: i64,
        branch: &str,
        from_rev: &str,
        to_rev: &str,
        moved_at: &str,
    ) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO branch_base_move (task_ref, branch, from_rev, to_rev, after_run, moved_at)
                 VALUES (?1, ?2, ?3, ?4, (SELECT COALESCE(MAX(id), 0) FROM run), ?5)",
                params![task_ref, branch, from_rev, to_rev, moved_at],
            )
            .map_err(|e| format!("record_branch_base_move: {e}"))?;
        Ok(())
    }

    fn adopt_and_forget_atomic(
        &self,
        repo: &str,
        adoptable: &[String],
        missing: &[String],
        now_iso: &str,
        is_in_use: &dyn Fn(&Path) -> bool,
    ) -> Result<(Vec<String>, Vec<String>), String> {
        self.conn
            .execute_batch("BEGIN IMMEDIATE")
            .map_err(|e| format!("adopt begin: {e}"))?;
        let res = (|| {
            let mut adopted = Vec::new();
            let mut forgotten = Vec::new();
            for p in adoptable {
                if self.get_worktree(p)?.is_some() || is_in_use(Path::new(p)) {
                    continue;
                }
                let row = WorktreeRow {
                    path: p.clone(),
                    repo: repo.to_string(),
                    branch: "unknown".to_string(),
                    runner: None,
                    task_ref: None,
                    created_at: now_iso.to_string(),
                    leased_at: None,
                    released_at: Some(now_iso.to_string()),
                    verified: false,
                    lease_epoch: None,
                    setup_digest: None,
                };
                sql_save_worktree(self.conn, &row)?;
                adopted.push(p.clone());
            }
            for p in missing {
                let Some(cur) = self.get_worktree(p)? else {
                    continue;
                };
                if cur.repo != repo
                    || (cur.runner.is_some() && cur.released_at.is_none())
                    || Path::new(p).exists()
                {
                    continue;
                }
                self.forget_worktree(p)?;
                forgotten.push(p.clone());
            }
            Ok((adopted, forgotten))
        })();
        match res {
            Ok(pair) => {
                self.conn
                    .execute_batch("COMMIT")
                    .map_err(|e| format!("adopt commit: {e}"))?;
                Ok(pair)
            }
            Err(err) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(err)
            }
        }
    }

    fn is_landing_held(&self, task_ref: i64, now_ms: i64) -> Result<bool, String> {
        sql_is_landing_held(self.conn, task_ref, now_ms)
    }
}

/// EngineDb-backed store used inside `toolroll-engine serve` (reads via ReaderPool, writes via P1 WriterActor).
pub struct EngineDbWorktreeStore {
    pub db: Arc<EngineDb>,
    pub rt: tokio::runtime::Handle,
    pub scheduler_hold_check: Option<Arc<dyn Fn(i64) -> bool + Send + Sync>>,
    pub write_priority: WritePriority,
}

impl EngineDbWorktreeStore {
    pub fn new(db: Arc<EngineDb>, rt: tokio::runtime::Handle) -> Self {
        Self {
            db,
            rt,
            scheduler_hold_check: None,
            write_priority: WritePriority::P2,
        }
    }
}

impl WorktreeStore for EngineDbWorktreeStore {
    fn has_runner(&self, runner: &str) -> Result<bool, String> {
        let r = runner.to_string();
        self.rt
            .block_on(self.db.read(Duration::from_secs(5), false, move |conn| {
                SqliteWorktreeStore { conn }.has_runner(&r)
            }))
    }

    fn get_worktree(&self, path: &str) -> Result<Option<WorktreeRow>, String> {
        let p = path.to_string();
        self.rt
            .block_on(self.db.read(Duration::from_secs(5), false, move |conn| {
                SqliteWorktreeStore { conn }.get_worktree(&p)
            }))
    }

    fn list_worktrees_for_repo(&self, repo: &str) -> Result<Vec<WorktreeRow>, String> {
        let r = repo.to_string();
        self.rt
            .block_on(self.db.read(Duration::from_secs(5), false, move |conn| {
                SqliteWorktreeStore { conn }.list_worktrees_for_repo(&r)
            }))
    }

    fn save_worktree(&self, row: &WorktreeRow) -> Result<(), String> {
        let r = row.clone();
        self.rt.block_on(
            self.db
                .write_immediate(self.write_priority, move |txn| sql_save_worktree(txn, &r)),
        )
    }

    fn forget_worktree(&self, path: &str) -> Result<(), String> {
        let p = path.to_string();
        self.rt
            .block_on(self.db.write_immediate(self.write_priority, move |txn| {
                txn.execute("DELETE FROM worktree WHERE path = ?1", params![p])
                    .map_err(|e| format!("forget_worktree: {e}"))?;
                Ok(())
            }))
    }

    fn forget_worktree_if_released(
        &self,
        path: &str,
        expected_released_at: &str,
    ) -> Result<bool, String> {
        let p = path.to_string();
        let rel = expected_released_at.to_string();
        self.rt
            .block_on(self.db.write_immediate(self.write_priority, move |txn| {
                let n = txn
                .execute(
                    "DELETE FROM worktree WHERE path = ?1 AND runner IS NULL AND released_at = ?2",
                    params![p, rel],
                )
                .map_err(|e| format!("forget_worktree_if_released: {e}"))?;
                Ok(n > 0)
            }))
    }

    fn forget_worktree_setup(&self, path: &str) -> Result<(), String> {
        let p = path.to_string();
        self.rt
            .block_on(self.db.write_immediate(self.write_priority, move |txn| {
                txn.execute(
                    "UPDATE worktree SET setup_digest = NULL WHERE path = ?1",
                    params![p],
                )
                .map_err(|e| format!("forget_worktree_setup: {e}"))?;
                Ok(())
            }))
    }

    fn latest_run_in_worktree(&self, path: &str) -> Result<Option<i64>, String> {
        let p = path.to_string();
        self.rt
            .block_on(self.db.read(Duration::from_secs(5), false, move |conn| {
                SqliteWorktreeStore { conn }.latest_run_in_worktree(&p)
            }))
    }

    fn latest_recoverable_run_in_worktree(&self, path: &str) -> Result<Option<i64>, String> {
        let p = path.to_string();
        self.rt
            .block_on(self.db.read(Duration::from_secs(5), false, move |conn| {
                SqliteWorktreeStore { conn }.latest_recoverable_run_in_worktree(&p)
            }))
    }

    fn get_run(&self, id: i64) -> Result<Option<RunMeta>, String> {
        self.rt
            .block_on(self.db.read(Duration::from_secs(5), false, move |conn| {
                SqliteWorktreeStore { conn }.get_run(id)
            }))
    }

    fn record_branch_base_move(
        &self,
        task_ref: i64,
        branch: &str,
        from_rev: &str,
        to_rev: &str,
        moved_at: &str,
    ) -> Result<(), String> {
        let b = branch.to_string();
        let f = from_rev.to_string();
        let t = to_rev.to_string();
        let m = moved_at.to_string();
        self.rt.block_on(self.db.write_immediate(self.write_priority, move |txn| {
            txn.execute(
                "INSERT INTO branch_base_move (task_ref, branch, from_rev, to_rev, after_run, moved_at)
                 VALUES (?1, ?2, ?3, ?4, (SELECT COALESCE(MAX(id), 0) FROM run), ?5)",
                params![task_ref, b, f, t, m],
            )
            .map_err(|e| format!("record_branch_base_move: {e}"))?;
            Ok(())
        }))
    }

    fn adopt_and_forget_atomic(
        &self,
        repo: &str,
        adoptable: &[String],
        missing: &[String],
        now_iso: &str,
        is_in_use: &dyn Fn(&Path) -> bool,
    ) -> Result<(Vec<String>, Vec<String>), String> {
        // Pre-filter occupancy outside writer transaction so WriterActor never stalls on FS.
        let ready_adopt: Vec<String> = adoptable
            .iter()
            .filter(|p| !is_in_use(Path::new(p)))
            .cloned()
            .collect();
        let missing_absent: Vec<String> = missing
            .iter()
            .filter(|p| !Path::new(p).exists())
            .cloned()
            .collect();
        let repo_s = repo.to_string();
        let now_s = now_iso.to_string();
        self.rt
            .block_on(self.db.write_immediate(self.write_priority, move |txn| {
                let mut adopted = Vec::new();
                let mut forgotten = Vec::new();
                for p in &ready_adopt {
                    let exists: Option<String> = txn
                        .query_row(
                            "SELECT path FROM worktree WHERE path = ?1",
                            params![p],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| format!("adopt check: {e}"))?;
                    if exists.is_some() {
                        continue;
                    }
                    let row = WorktreeRow {
                        path: p.clone(),
                        repo: repo_s.clone(),
                        branch: "unknown".to_string(),
                        runner: None,
                        task_ref: None,
                        created_at: now_s.clone(),
                        leased_at: None,
                        released_at: Some(now_s.clone()),
                        verified: false,
                        lease_epoch: None,
                        setup_digest: None,
                    };
                    sql_save_worktree(txn, &row)?;
                    adopted.push(p.clone());
                }
                for p in &missing_absent {
                    let cur: Option<(String, Option<String>, Option<String>)> = txn
                        .query_row(
                            "SELECT repo, runner, released_at FROM worktree WHERE path = ?1",
                            params![p],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .optional()
                        .map_err(|e| format!("forget check: {e}"))?;
                    let Some((cur_repo, cur_runner, cur_rel)) = cur else {
                        continue;
                    };
                    if cur_repo != repo_s || (cur_runner.is_some() && cur_rel.is_none()) {
                        continue;
                    }
                    txn.execute("DELETE FROM worktree WHERE path = ?1", params![p])
                        .map_err(|e| format!("forget_worktree: {e}"))?;
                    forgotten.push(p.clone());
                }
                Ok((adopted, forgotten))
            }))
    }

    fn is_landing_held(&self, task_ref: i64, now_ms: i64) -> Result<bool, String> {
        if let Some(ref check) = self.scheduler_hold_check {
            if check(task_ref) {
                return Ok(true);
            }
        }
        self.rt
            .block_on(self.db.read(Duration::from_secs(3), false, move |conn| {
                sql_is_landing_held(conn, task_ref, now_ms)
            }))
    }
}

/// Stateless store for `:memory:` TS tests: reads from snapshot and collects mutations to return.
pub struct StatelessWorktreeStore {
    runners: HashSet<String>,
    worktrees: Mutex<HashMap<String, WorktreeRow>>,
    runs: HashMap<i64, RunMeta>,
    latest_run: HashMap<String, i64>,
    latest_recoverable: HashMap<String, i64>,
    landing_holds: HashSet<i64>,
    mutations: Mutex<Vec<StatelessMutation>>,
}

impl StatelessWorktreeStore {
    pub fn from_snapshot(snap: StatelessSnapshot) -> Self {
        let mut wmap = HashMap::new();
        for w in snap.worktrees {
            wmap.insert(w.path.clone(), w);
        }
        let mut rmap = HashMap::new();
        for r in snap.runs {
            rmap.insert(r.id, r);
        }
        Self {
            runners: snap.runners.into_iter().collect(),
            worktrees: Mutex::new(wmap),
            runs: rmap,
            latest_run: snap.latest_run_by_path,
            latest_recoverable: snap.latest_recoverable_run_by_path,
            landing_holds: snap.landing_holds.into_iter().collect(),
            mutations: Mutex::new(Vec::new()),
        }
    }

    pub fn take_mutations(&self) -> Vec<StatelessMutation> {
        self.mutations
            .lock()
            .map(|mut g| std::mem::take(&mut *g))
            .unwrap_or_default()
    }
}

impl WorktreeStore for StatelessWorktreeStore {
    fn has_runner(&self, runner: &str) -> Result<bool, String> {
        Ok(self.runners.contains(runner))
    }

    fn get_worktree(&self, path: &str) -> Result<Option<WorktreeRow>, String> {
        Ok(self
            .worktrees
            .lock()
            .ok()
            .and_then(|g| g.get(path).cloned()))
    }

    fn list_worktrees_for_repo(&self, repo: &str) -> Result<Vec<WorktreeRow>, String> {
        Ok(self
            .worktrees
            .lock()
            .map(|g| g.values().filter(|w| w.repo == repo).cloned().collect())
            .unwrap_or_default())
    }

    fn save_worktree(&self, row: &WorktreeRow) -> Result<(), String> {
        if let Ok(mut g) = self.worktrees.lock() {
            g.insert(row.path.clone(), row.clone());
        }
        if let Ok(mut m) = self.mutations.lock() {
            m.push(StatelessMutation::SaveWorktree { row: row.clone() });
        }
        Ok(())
    }

    fn forget_worktree(&self, path: &str) -> Result<(), String> {
        if let Ok(mut g) = self.worktrees.lock() {
            g.remove(path);
        }
        if let Ok(mut m) = self.mutations.lock() {
            m.push(StatelessMutation::ForgetWorktree {
                path: path.to_string(),
            });
        }
        Ok(())
    }

    fn forget_worktree_if_released(
        &self,
        path: &str,
        expected_released_at: &str,
    ) -> Result<bool, String> {
        let should = self
            .worktrees
            .lock()
            .ok()
            .and_then(|g| g.get(path).cloned())
            .is_some_and(|w| {
                w.runner.is_none() && w.released_at.as_deref() == Some(expected_released_at)
            });
        if should {
            self.forget_worktree(path)?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn forget_worktree_setup(&self, path: &str) -> Result<(), String> {
        if let Ok(mut g) = self.worktrees.lock() {
            if let Some(w) = g.get_mut(path) {
                w.setup_digest = None;
            }
        }
        if let Ok(mut m) = self.mutations.lock() {
            m.push(StatelessMutation::ForgetWorktreeSetup {
                path: path.to_string(),
            });
        }
        Ok(())
    }

    fn latest_run_in_worktree(&self, path: &str) -> Result<Option<i64>, String> {
        Ok(self.latest_run.get(path).copied())
    }

    fn latest_recoverable_run_in_worktree(&self, path: &str) -> Result<Option<i64>, String> {
        Ok(self.latest_recoverable.get(path).copied())
    }

    fn get_run(&self, id: i64) -> Result<Option<RunMeta>, String> {
        Ok(self.runs.get(&id).cloned())
    }

    fn record_branch_base_move(
        &self,
        task_ref: i64,
        branch: &str,
        from_rev: &str,
        to_rev: &str,
        moved_at: &str,
    ) -> Result<(), String> {
        if let Ok(mut m) = self.mutations.lock() {
            m.push(StatelessMutation::RecordBranchBaseMove {
                task_ref,
                branch: branch.to_string(),
                from: from_rev.to_string(),
                to: to_rev.to_string(),
                now: moved_at.to_string(),
            });
        }
        Ok(())
    }

    fn adopt_and_forget_atomic(
        &self,
        repo: &str,
        adoptable: &[String],
        missing: &[String],
        now_iso: &str,
        is_in_use: &dyn Fn(&Path) -> bool,
    ) -> Result<(Vec<String>, Vec<String>), String> {
        let mut adopted = Vec::new();
        let mut forgotten = Vec::new();
        for p in adoptable {
            if self.get_worktree(p)?.is_some() || is_in_use(Path::new(p)) {
                continue;
            }
            self.save_worktree(&WorktreeRow {
                path: p.clone(),
                repo: repo.to_string(),
                branch: "unknown".to_string(),
                runner: None,
                task_ref: None,
                created_at: now_iso.to_string(),
                leased_at: None,
                released_at: Some(now_iso.to_string()),
                verified: false,
                lease_epoch: None,
                setup_digest: None,
            })?;
            adopted.push(p.clone());
        }
        for p in missing {
            let Some(cur) = self.get_worktree(p)? else {
                continue;
            };
            if cur.repo != repo
                || (cur.runner.is_some() && cur.released_at.is_none())
                || Path::new(p).exists()
            {
                continue;
            }
            self.forget_worktree(p)?;
            forgotten.push(p.clone());
        }
        Ok((adopted, forgotten))
    }

    fn is_landing_held(&self, task_ref: i64, _now_ms: i64) -> Result<bool, String> {
        Ok(self.landing_holds.contains(&task_ref))
    }
}

// ============================================================================
// Core Pool Operations (`PoolContext`)
// ============================================================================

pub struct PoolContext<'a> {
    pub root: PathBuf,
    pub home: PathBuf,
    pub machine: MachineContext,
    pub probe: &'a dyn ProcessProbe,
    pub store: &'a dyn WorktreeStore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoveCleanOutcome {
    Removed,
    Kept(&'static str),
    Skipped,
}

#[allow(clippy::large_enum_variant)]
enum LeaseAttempt {
    Done(LeaseResult),
    RecoverableFailure { message: String },
}

impl<'a> PoolContext<'a> {
    pub fn new(
        store: &'a dyn WorktreeStore,
        root: PathBuf,
        home: PathBuf,
        machine: MachineContext,
        probe: &'a dyn ProcessProbe,
        _state_dir: Option<PathBuf>,
    ) -> Self {
        Self {
            root,
            home,
            machine,
            probe,
            store,
        }
    }

    pub fn in_use(&self, path: &Path) -> (bool, u32) {
        match check_worktree_occupancy(path, &self.machine, self.probe) {
            WorktreeOccupancy::Unheld => (false, 0),
            WorktreeOccupancy::Held { by, .. } => (true, by),
            WorktreeOccupancy::Unreadable { .. } => (true, 0),
        }
    }

    fn git_cmd(
        &self,
        cwd: &Path,
        args: &[&str],
        binding_repo: Option<&Path>,
        doing: &str,
    ) -> GitExecResult {
        run_teardown_git(cwd, args, binding_repo, &self.home, Some(doing))
    }

    /// Inspect working-tree dirtiness. Returns `Ok(bool)` or `Err((message, recoverable))`.
    fn check_dirty(
        &self,
        path: &Path,
        repo: Option<&Path>,
        ignore_own_files: bool,
    ) -> Result<bool, (String, bool)> {
        let status = self.git_cmd(
            path,
            &[
                "--no-optional-locks",
                "status",
                "--porcelain",
                "--untracked-files=all",
                "--ignore-submodules=all",
            ],
            repo,
            "inspecting a checkout",
        );
        if status.code != 0 {
            if let Some(refusal) = status.refusal() {
                if refusal.contains("nested repository") {
                    let detail = match nested_repository_in(path) {
                        Some(rel) => {
                            format!("the checkout contains a nested repository under {rel}")
                        }
                        None => refusal.to_string(),
                    };
                    return Err((
                        format!("{} could not be inspected ({detail})", path.display()),
                        true,
                    ));
                }
                // Config-command or LFS refusals are repo-level policy blocks, not broken-checkout recovery targets.
                let is_repo_policy = refusal.contains("git config")
                    || refusal.contains(".lfsconfig")
                    || refusal.contains("includes another file")
                    || refusal.contains("changed while git ran");
                return Err((
                    format!("{} could not be inspected ({refusal})", path.display()),
                    !is_repo_policy,
                ));
            }
            let first = status.first_stderr_line();
            let msg = if first.is_empty() {
                format!("{} could not be inspected", path.display())
            } else {
                format!("{} could not be inspected ({first})", path.display())
            };
            return Err((msg, true));
        }
        let dirty = status.stdout.lines().any(|line| {
            if line.trim().is_empty() {
                return false;
            }
            if line.trim_end().ends_with(MARKER) {
                return false;
            }
            if ignore_own_files && line.starts_with("?? ") {
                let name = line[3..].trim();
                if looks_like_protocol_file(name) {
                    return false;
                }
            }
            true
        });
        Ok(dirty)
    }

    fn write_lease_marker(&self, path: &Path, runner: &str, pid: u32, kind: &str) -> bool {
        let Ok(dir_fd) = DirFd::open_nofollow(path) else {
            return false;
        };
        let boot = self
            .probe
            .boot_id()
            .unwrap_or_else(|| "unknown".to_string());
        let host = os_hostname().unwrap_or_else(|| "localhost".to_string());
        let mid = self.machine.machine_id.as_deref().unwrap_or("unknown");
        let line = format!("{pid} {runner} {kind} {boot} {host} {mid}\n");
        dir_fd
            .atomic_write_file(MARKER, line.as_bytes(), 0o600 as libc::mode_t)
            .is_ok()
    }

    fn remove_lease_marker(&self, path: &Path) {
        if let Ok(dir_fd) = DirFd::open_nofollow(path) {
            let _ = dir_fd.unlinkat(MARKER, false);
        }
    }

    // ------------------------------------------------------------------------
    // Lease + Safe Automatic Set-Aside Recovery
    // ------------------------------------------------------------------------

    pub fn lease(&self, request: &LeaseRequest) -> LeaseResult {
        let target = worktree_path(&self.root, &request.repo, &request.branch);
        if !safe_pool_path(&self.root, &target) {
            return LeaseResult::err(
                "git",
                "The checkout pool contains a symlink or an unreadable folder.",
            );
        }
        let _reservation = match CheckoutReservation::acquire(
            &self.root,
            &target,
            BusyMode::Leasing,
            &self.home,
            &self.machine,
            self.probe,
            true,
        ) {
            Ok(r) => r,
            Err(ReserveError::Busy(msg)) => return LeaseResult::err("in-use", msg),
            Err(ReserveError::Unwritable(msg)) => return LeaseResult::err("reservation", msg),
        };

        match self.lease_now(request, &target, None) {
            LeaseAttempt::Done(res) => res,
            LeaseAttempt::RecoverableFailure { message } => {
                if !request.recover || request.task_ref.is_none() {
                    return LeaseResult::err("git", message);
                }
                let task_ref = request.task_ref.unwrap();
                match self.set_aside_broken_checkout(request, &target, task_ref, &message) {
                    Ok(aside_path) => {
                        // Branch already exists; recreate fresh checkout of the same branch inside the SAME reservation.
                        let mut retry_req = request.clone();
                        retry_req.reuse_branch = true;
                        match self.lease_now(&retry_req, &target, Some(aside_path)) {
                            LeaseAttempt::Done(res) => res,
                            LeaseAttempt::RecoverableFailure { message: retry_msg } => {
                                LeaseResult::err("git", retry_msg)
                            }
                        }
                    }
                    Err(refusal_why) => {
                        LeaseResult::err("git", format!("{message} — {refusal_why}"))
                    }
                }
            }
        }
    }

    fn lease_now(
        &self,
        request: &LeaseRequest,
        path: &Path,
        set_aside: Option<String>,
    ) -> LeaseAttempt {
        let path_str = path.to_string_lossy().into_owned();
        match self.store.has_runner(&request.runner) {
            Ok(true) => {}
            Ok(false) => {
                return LeaseAttempt::Done(LeaseResult::err(
                    "unknown-runner",
                    format!(
                        "no runner `{}` — register it before giving it work",
                        request.runner
                    ),
                ));
            }
            Err(e) => return LeaseAttempt::Done(LeaseResult::err("git", e)),
        }

        if !safe_pool_path(&self.root, path) {
            return LeaseAttempt::Done(LeaseResult::err(
                "git",
                "The checkout pool contains a symlink or an unreadable folder.",
            ));
        }

        let existing = match self.store.get_worktree(&path_str) {
            Ok(w) => w,
            Err(e) => return LeaseAttempt::Done(LeaseResult::err("git", e)),
        };

        let (held, by) = self.in_use(path);
        if held {
            return LeaseAttempt::Done(LeaseResult::err(
                "in-use",
                format!("{path_str} is being used by process {by} — leaving it alone"),
            ));
        }

        if let Some(ref ex) = existing {
            if ex.released_at.is_none() && ex.runner.as_deref() != Some(request.runner.as_str()) {
                return LeaseAttempt::Done(LeaseResult::err(
                    "held",
                    format!(
                        "{path_str} is leased to {}",
                        ex.runner.as_deref().unwrap_or("someone")
                    ),
                ));
            }
        }

        let mut reclaimed: Option<String> = None;
        let mut resumed_from_run: Option<i64> = None;
        let mut recovery_kind: Option<String> = None;

        if let Some(ref ex) = existing {
            if ex.released_at.is_some() {
                let dirty = match self.check_dirty(path, Some(Path::new(&request.repo)), false) {
                    Ok(d) => d,
                    Err((msg, recoverable)) => {
                        if recoverable {
                            return LeaseAttempt::RecoverableFailure { message: msg };
                        }
                        return LeaseAttempt::Done(LeaseResult::err("git", msg));
                    }
                };
                if dirty {
                    let own = request.reclaim.is_some()
                        && request.task_ref.is_some()
                        && ex.task_ref == request.task_ref;
                    if !own {
                        return LeaseAttempt::Done(LeaseResult::err(
                            "dirty",
                            format!("{path_str} has uncommitted or untracked work from a previous run — look before reusing it"),
                        ));
                    }
                    let previous_run = self.store.latest_run_in_worktree(&path_str).ok().flatten();
                    let recovery_run = self
                        .store
                        .latest_recoverable_run_in_worktree(&path_str)
                        .ok()
                        .flatten();
                    let recovery = recovery_run
                        .and_then(|rid| self.recoverable_draft(path, rid, previous_run));
                    let evidence_root = &request.reclaim.as_ref().unwrap().evidence_root;
                    match self.keep_leftover(
                        path,
                        Path::new(&request.repo),
                        Path::new(evidence_root),
                        &request.now,
                    ) {
                        Ok(file) => reclaimed = Some(file),
                        Err(msg) => {
                            return LeaseAttempt::RecoverableFailure { message: msg };
                        }
                    }
                    if let Some((rid, kind)) = recovery {
                        resumed_from_run = Some(rid);
                        recovery_kind = Some(kind);
                    } else if let Err(msg) = self.reset_tree(path, Path::new(&request.repo)) {
                        return LeaseAttempt::RecoverableFailure { message: msg };
                    }
                }
            }
        }

        let created = existing.is_none();
        if created {
            let repo_path = Path::new(&request.repo);
            let branch_exists = if request.base.is_some() && request.reuse_branch {
                let res = self.git_cmd(
                    repo_path,
                    &[
                        "--no-optional-locks",
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        &format!("refs/heads/{}", request.branch),
                    ],
                    Some(repo_path),
                    "checking branch",
                );
                res.code == 0
            } else {
                false
            };
            let from_base = request.base.is_some() && !branch_exists;

            if let Err(msg) = open_pool_project_fds(&self.root, path, true) {
                return LeaseAttempt::Done(LeaseResult::err("git", msg));
            }
            if let Ok((root_fd, project_fd, _)) = open_pool_project_fds(&self.root, path, false) {
                mark_never_index_fd(&root_fd);
                mark_never_index_fd(&project_fd);
            }

            let mut made: Option<String> = None;
            if from_base {
                let base_ref = request.base.as_deref().unwrap();
                let base_res = self.git_cmd(
                    repo_path,
                    &[
                        "--no-optional-locks",
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        &format!("{base_ref}^{{commit}}"),
                    ],
                    Some(repo_path),
                    "resolving base commit",
                );
                let oid = base_res.stdout.trim().to_string();
                if base_res.code != 0 || !is_valid_oid(&oid) {
                    return LeaseAttempt::Done(LeaseResult::err(
                        "git",
                        format!("git couldn't find {base_ref}"),
                    ));
                }
                let zeros = "0".repeat(oid.len());
                let msg = branch_created_message(&request.branch);
                let ref_name = format!("refs/heads/{}", request.branch);
                let br = self.git_cmd(
                    repo_path,
                    &[
                        "update-ref",
                        "--create-reflog",
                        "-m",
                        &msg,
                        &ref_name,
                        &oid,
                        &zeros,
                    ],
                    Some(repo_path),
                    "creating branch",
                );
                if br.code != 0 {
                    return LeaseAttempt::Done(LeaseResult::err("git", br.first_stderr_line()));
                }
                made = Some(oid);
            }

            if !safe_pool_path(&self.root, path) {
                if let Some(ref oid) = made {
                    let ref_name = format!("refs/heads/{}", request.branch);
                    let _ = self.git_cmd(
                        repo_path,
                        &["update-ref", "-d", &ref_name, oid],
                        Some(repo_path),
                        "cleaning up branch",
                    );
                }
                return LeaseAttempt::Done(LeaseResult::err(
                    "git",
                    "The checkout pool contains a symlink or an unreadable folder.",
                ));
            }

            let add = self.git_cmd(
                repo_path,
                &["worktree", "add", &path_str, &request.branch],
                Some(repo_path),
                "creating checkout",
            );
            if add.code != 0 {
                if let Some(ref oid) = made {
                    let ref_name = format!("refs/heads/{}", request.branch);
                    let _ = self.git_cmd(
                        repo_path,
                        &["update-ref", "-d", &ref_name, oid],
                        Some(repo_path),
                        "cleaning up branch",
                    );
                }
                return LeaseAttempt::Done(LeaseResult::err("git", add.first_stderr_line()));
            }
        }

        let mut base_standing: Option<Option<BaseStanding>> = None;
        if let (Some(ref fb), Some(task_ref)) = (&request.fresh_base, request.task_ref) {
            match self.freshen(
                Path::new(&request.repo),
                path,
                &request.branch,
                task_ref,
                fb,
                &request.now,
            ) {
                Ok(standing) => base_standing = Some(standing),
                Err(msg) => return LeaseAttempt::Done(LeaseResult::err("git", msg)),
            }
        }

        let row = WorktreeRow {
            path: path_str.clone(),
            repo: request.repo.clone(),
            branch: request.branch.clone(),
            runner: Some(request.runner.clone()),
            task_ref: request.task_ref,
            created_at: existing
                .as_ref()
                .map(|e| e.created_at.clone())
                .unwrap_or_else(|| request.now.clone()),
            leased_at: Some(request.now.clone()),
            released_at: None,
            verified: true,
            lease_epoch: Some(random_hex(12)),
            setup_digest: existing.as_ref().and_then(|e| e.setup_digest.clone()),
        };

        let holder_pid = request
            .holder_pid
            .filter(|&p| p > 0)
            .unwrap_or_else(std::process::id);
        if !self.write_lease_marker(path, &request.runner, holder_pid, "process") {
            return LeaseAttempt::Done(LeaseResult::err(
                "git",
                format!("{path_str} could not be marked as in use, so it is not safe to hand out"),
            ));
        }

        if let Err(e) = self.store.save_worktree(&row) {
            self.remove_lease_marker(path);
            return LeaseAttempt::Done(LeaseResult::err("git", e));
        }

        LeaseAttempt::Done(LeaseResult::Ok {
            ok: true,
            worktree: row,
            created,
            reclaimed,
            resumed_from_run,
            recovery_kind,
            base: base_standing,
            set_aside,
        })
    }

    // ------------------------------------------------------------------------
    // Safe Automatic Recovery: DirFd-Pinned Set-Aside (Zero `git worktree prune`)
    // ------------------------------------------------------------------------

    fn set_aside_broken_checkout(
        &self,
        request: &LeaseRequest,
        target: &Path,
        task_ref: i64,
        trigger_reason: &str,
    ) -> Result<String, String> {
        #[cfg(test)]
        {
            self.set_aside_broken_checkout_with_hooks(
                request,
                target,
                task_ref,
                trigger_reason,
                &SetAsideTestHooks::default(),
            )
        }
        #[cfg(not(test))]
        {
            self.set_aside_broken_checkout_impl(request, target, task_ref, trigger_reason)
        }
    }

    #[cfg(not(test))]
    fn set_aside_broken_checkout_impl(
        &self,
        request: &LeaseRequest,
        target: &Path,
        task_ref: i64,
        trigger_reason: &str,
    ) -> Result<String, String> {
        self.set_aside_broken_checkout_inner(request, target, task_ref, trigger_reason)
    }

    #[cfg(test)]
    fn set_aside_broken_checkout_with_hooks(
        &self,
        request: &LeaseRequest,
        target: &Path,
        task_ref: i64,
        trigger_reason: &str,
        hooks: &SetAsideTestHooks<'_>,
    ) -> Result<String, String> {
        self.set_aside_broken_checkout_inner(request, target, task_ref, trigger_reason, hooks)
    }

    fn set_aside_broken_checkout_inner(
        &self,
        request: &LeaseRequest,
        target: &Path,
        task_ref: i64,
        trigger_reason: &str,
        #[cfg(test)] hooks: &SetAsideTestHooks<'_>,
    ) -> Result<String, String> {
        let target_str = target.to_string_lossy().into_owned();

        // 1. Canonicalize & acquire CheckoutLocks on repo and target FIRST in deterministic
        //    lexicographical order so every DB, occupancy, DirFd, and Git check runs serialized.
        if !inside_pool(&self.root, target) {
            return Err("cannot set aside: checkout is not strictly inside pool".to_string());
        }
        let repo_path = Path::new(&request.repo);
        let real_repo = fs::canonicalize(repo_path)
            .map_err(|e| format!("cannot set aside: repository unavailable: {e}"))?;
        let real_target = fs::canonicalize(target)
            .map_err(|e| format!("cannot set aside: canonicalize checkout: {e}"))?;
        let k_repo = real_repo.to_string_lossy().into_owned();
        let k_target = real_target.to_string_lossy().into_owned();
        let (first_key, second_key) = if k_repo <= k_target {
            (k_repo.as_str(), k_target.as_str())
        } else {
            (k_target.as_str(), k_repo.as_str())
        };
        let _lock1 = CheckoutLock::acquire(&self.home, first_key, 30_000)
            .map_err(|_| "cannot set aside: checkout lock busy".to_string())?;
        let _lock2 = if first_key != second_key {
            Some(
                CheckoutLock::acquire(&self.home, second_key, 30_000)
                    .map_err(|_| "cannot set aside: checkout lock busy".to_string())?,
            )
        } else {
            None
        };

        // 2. Verify row ownership & release state under CheckoutLock.
        let existing = self
            .store
            .get_worktree(&target_str)?
            .ok_or_else(|| "cannot set aside: checkout is not recorded in pool".to_string())?;
        let Some(expected_released_at) = existing.released_at.clone() else {
            return Err("cannot set aside: checkout is still leased".to_string());
        };
        if existing.runner.is_some()
            || existing.task_ref != Some(task_ref)
            || existing.repo != request.repo
            || existing.branch != request.branch
        {
            return Err("cannot set aside: checkout belongs to another task or runner".to_string());
        }
        if self.store.is_landing_held(task_ref, now_epoch_ms())? {
            return Err("cannot set aside: task branch has an active landing hold".to_string());
        }
        if self.in_use(target).0 {
            return Err("cannot set aside: checkout is currently in use".to_string());
        }

        // 3. Pin pool root, project dir, target dir, and trusted main repo `.git/worktrees` via DirFd (O_NOFOLLOW).
        //    (NEVER letting build-writable `target/.git` choose what repository is trusted).
        let (root_fd, project_fd, target_name) = open_pool_project_fds(&self.root, target, false)?;
        let target_fd = project_fd
            .openat_dir(&target_name)
            .map_err(|e| format!("cannot set aside: open checkout dir: {e}"))?;
        let target_dev_ino = target_fd
            .dev_ino()
            .map_err(|e| format!("cannot set aside: stat checkout dir: {e}"))?;
        let real_root = fs::canonicalize(&self.root)
            .map_err(|e| format!("cannot set aside: canonicalize pool root: {e}"))?;
        let project_name = target
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
            .ok_or_else(|| "cannot set aside: invalid project folder".to_string())?
            .to_string();

        let repo_fd = DirFd::open_nofollow(&real_repo)
            .map_err(|e| format!("cannot set aside: open repo: {e}"))?;
        let repo_common_fd = repo_fd
            .openat_dir(".git")
            .map_err(|e| format!("cannot set aside: repo .git is not a plain folder: {e}"))?;
        if repo_common_fd.entry_exists_nofollow("commondir") {
            return Err("cannot set aside: repo is itself a linked worktree".to_string());
        }
        let worktrees_fd = repo_common_fd
            .openat_dir("worktrees")
            .map_err(|e| format!("cannot set aside: open .git/worktrees: {e}"))?;

        // 4. Discover THIS checkout's exact admin dir strictly from `<repo>/.git/worktrees`.
        let mut matched: Vec<(String, DirFd, (u64, u64))> = Vec::new();
        for wt_name in worktrees_fd
            .read_dir_names()
            .map_err(|e| format!("cannot set aside: list worktrees admin dir: {e}"))?
        {
            let Ok(st) = worktrees_fd.fstatat_nofollow(&wt_name) else {
                continue;
            };
            if !stat_is_dir(&st) {
                continue;
            }
            let Ok(cand_fd) = worktrees_fd.openat_dir(&wt_name) else {
                continue;
            };
            let Ok(gitdir_bytes) = cand_fd.read_file_bounded("gitdir", 4096) else {
                continue;
            };
            let Ok(gitdir_text) = String::from_utf8(gitdir_bytes) else {
                continue;
            };
            let back = Path::new(gitdir_text.trim());
            if !back.is_absolute() || back.file_name() != Some(OsStr::new(".git")) {
                continue;
            }
            let Some(back_parent) = back.parent() else {
                continue;
            };
            let Ok(back_parent_fd) = DirFd::open_nofollow(back_parent) else {
                continue;
            };
            if back_parent_fd.dev_ino().ok() == Some(target_dev_ino) {
                if let Ok(admin_id) = cand_fd.dev_ino() {
                    matched.push((wt_name, cand_fd, admin_id));
                }
            }
        }
        if matched.len() != 1 {
            return Err(format!(
                "cannot set aside: expected 1 worktree admin entry for checkout, found {}",
                matched.len()
            ));
        }
        let (wt_name, admin_fd, admin_dev_ino) = matched.pop().unwrap();

        // Confirm bidirectional binding: `target/.git` must be a regular file pointing to this exact admin dir.
        let dotgit_bytes = target_fd.read_file_bounded(".git", 4096).map_err(|_| {
            "cannot set aside: checkout .git pointer is missing or unreadable".to_string()
        })?;
        let dotgit_str = String::from_utf8(dotgit_bytes)
            .map_err(|_| "cannot set aside: checkout .git pointer is not UTF-8".to_string())?;
        let raw_ptr = dotgit_str
            .trim()
            .strip_prefix("gitdir:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "cannot set aside: checkout .git is not a valid gitdir pointer".to_string()
            })?;
        let ptr_path = if Path::new(raw_ptr).is_absolute() {
            PathBuf::from(raw_ptr)
        } else {
            real_target.join(raw_ptr)
        };
        let ptr_fd = DirFd::open_nofollow(&ptr_path).map_err(|_| {
            "cannot set aside: checkout .git target could not be opened".to_string()
        })?;
        if ptr_fd.dev_ino().ok() != Some(admin_dev_ino) {
            return Err(
                "cannot set aside: checkout .git points to a different admin dir".to_string(),
            );
        }
        if admin_fd.entry_exists_nofollow("locked") {
            return Err("cannot set aside: worktree is locked".to_string());
        }

        // 5. Git-only state preservation guard: NEVER run git inside `target`'s working tree!
        //    Refuse if HEAD is detached/off-branch, index has staged changes, worktree-local refs or
        //    in-progress merge/rebase exist, or `logs/HEAD` holds commits unreachable from branches/tags/remotes.
        self.verify_safe_to_set_aside_admin(&real_repo, &admin_fd, &request.branch)?;

        // 6. Create `<pool>/.set-aside/<project>/<target>-<stamp>-<nonce>/` via pinned DirFd (O_NOFOLLOW).
        let aside_root_fd = root_fd
            .mkdirat_and_open(SET_ASIDE_DIR, 0o700 as libc::mode_t)
            .map_err(|e| format!("cannot set aside: open .set-aside root: {e}"))?;
        mark_never_index_fd(&aside_root_fd);
        let aside_proj_fd = aside_root_fd
            .mkdirat_and_open(&project_name, 0o700 as libc::mode_t)
            .map_err(|e| format!("cannot set aside: open .set-aside project folder: {e}"))?;
        mark_never_index_fd(&aside_proj_fd);

        let stamp = now_iso().replace([':', '.'], "-");
        let entry_name = format!("{target_name}-{stamp}-{}", random_hex(4));
        let entry_fd = aside_proj_fd
            .mkdirat_excl_and_open(&entry_name, 0o700 as libc::mode_t)
            .map_err(|e| format!("cannot set aside: create entry dir: {e}"))?;

        // Re-verify pinned target & occupancy right before renameat.
        let cur_target = project_fd
            .fstatat_nofollow(&target_name)
            .map_err(|e| format!("cannot set aside: re-stat checkout: {e}"))?;
        if !stat_is_dir(&cur_target) || stat_dev_ino(&cur_target) != target_dev_ino {
            let _ = aside_proj_fd.unlinkat(&entry_name, true);
            return Err("cannot set aside: checkout directory changed before move".to_string());
        }
        if self.in_use(target).0 {
            let _ = aside_proj_fd.unlinkat(&entry_name, true);
            return Err("cannot set aside: checkout became occupied before move".to_string());
        }

        // Move working tree via pinned renameat_noreplace.
        #[cfg(test)]
        if let Some(f) = hooks.before_worktree_rename {
            f(target);
        }
        if let Err(e) = project_fd.renameat_noreplace(&target_name, &entry_fd, "worktree") {
            let _ = aside_proj_fd.unlinkat(&entry_name, true);
            return Err(format!("cannot set aside: move worktree: {e}"));
        }
        let moved_wt_st = match entry_fd.fstatat_nofollow("worktree") {
            Ok(st) => st,
            Err(e) => {
                let _ = entry_fd.renameat_noreplace("worktree", &project_fd, &target_name);
                let _ = aside_proj_fd.unlinkat(&entry_name, true);
                return Err(format!("cannot set aside: verify moved worktree: {e}"));
            }
        };
        if stat_dev_ino(&moved_wt_st) != target_dev_ino {
            // Entry was replaced between fstatat and renameat: put the replacement back untouched!
            let _ = entry_fd.renameat_noreplace("worktree", &project_fd, &target_name);
            let _ = aside_proj_fd.unlinkat(&entry_name, true);
            return Err("cannot set aside: moved worktree inode mismatch".to_string());
        }

        // Re-verify pinned admin dir right before moving ONLY `wt_name` (NEVER `git worktree prune`!).
        let cur_admin = match worktrees_fd.fstatat_nofollow(&wt_name) {
            Ok(st) => st,
            Err(e) => {
                let _ = entry_fd.renameat_noreplace("worktree", &project_fd, &target_name);
                let _ = aside_proj_fd.unlinkat(&entry_name, true);
                return Err(format!("cannot set aside: re-stat admin dir: {e}"));
            }
        };
        if !stat_is_dir(&cur_admin) || stat_dev_ino(&cur_admin) != admin_dev_ino {
            let _ = entry_fd.renameat_noreplace("worktree", &project_fd, &target_name);
            let _ = aside_proj_fd.unlinkat(&entry_name, true);
            return Err("cannot set aside: admin directory changed before move".to_string());
        }

        #[cfg(test)]
        if let Some(f) = hooks.before_admin_rename {
            f(&real_repo.join(".git").join("worktrees").join(&wt_name));
        }

        #[cfg(test)]
        let rename_res = if hooks.force_admin_exdev {
            Err(std::io::Error::from_raw_os_error(libc::EXDEV))
        } else {
            worktrees_fd.renameat_noreplace(&wt_name, &entry_fd, "git-admin")
        };
        #[cfg(not(test))]
        let rename_res = worktrees_fd.renameat_noreplace(&wt_name, &entry_fd, "git-admin");

        enum AdminMoveError {
            /// Source was never unlinked and has been restored cleanly (or never moved);
            /// roll back `entry_fd/worktree` and remove the empty set-aside entry.
            Rollback(String),
            /// Cross-volume retirement failed after verifying the destination copy (or
            /// untouched source could not be restored without colliding with a replacement).
            /// Keep BOTH the destination copy in `entry_fd` and the retained source, and report both.
            KeepBoth(String),
        }

        let aside_full = real_root
            .join(SET_ASIDE_DIR)
            .join(&project_name)
            .join(&entry_name);

        let admin_moved: Result<(), AdminMoveError> = match rename_res {
            Ok(()) => {
                let st_ok = entry_fd
                    .fstatat_nofollow("git-admin")
                    .ok()
                    .is_some_and(|st| stat_is_dir(&st) && stat_dev_ino(&st) == admin_dev_ino);
                if !st_ok {
                    // Roll back the wrong admin dir before rolling back worktree!
                    let _ = entry_fd.renameat_noreplace("git-admin", &worktrees_fd, &wt_name);
                    Err(AdminMoveError::Rollback(
                        "moved admin dir inode mismatch".to_string(),
                    ))
                } else {
                    // Post-move re-verification on the now-detached admin dir: catches any index,
                    // HEAD, lock, or reflog modification made between initial inspection and move.
                    match entry_fd.openat_dir("git-admin") {
                        Ok(moved_admin_fd)
                            if moved_admin_fd.dev_ino().ok() == Some(admin_dev_ino) =>
                        {
                            if moved_admin_fd.entry_exists_nofollow("locked") {
                                drop(moved_admin_fd);
                                let _ = entry_fd.renameat_noreplace(
                                    "git-admin",
                                    &worktrees_fd,
                                    &wt_name,
                                );
                                Err(AdminMoveError::Rollback(
                                    "worktree became locked before move".to_string(),
                                ))
                            } else if let Err(msg) = self.verify_safe_to_set_aside_admin(
                                &real_repo,
                                &moved_admin_fd,
                                &request.branch,
                            ) {
                                drop(moved_admin_fd);
                                let _ = entry_fd.renameat_noreplace(
                                    "git-admin",
                                    &worktrees_fd,
                                    &wt_name,
                                );
                                Err(AdminMoveError::Rollback(msg))
                            } else {
                                Ok(())
                            }
                        }
                        _ => {
                            let _ =
                                entry_fd.renameat_noreplace("git-admin", &worktrees_fd, &wt_name);
                            Err(AdminMoveError::Rollback(
                                "moved admin dir could not be re-verified".to_string(),
                            ))
                        }
                    }
                }
            }
            Err(e) if e.raw_os_error() == Some(libc::EXDEV) => {
                // Cross-filesystem move:
                // 1. Atomically detach `wt_name` on the SAME filesystem into a private `0700`
                //    quarantine dir inside `<repo>/.git` so Git can no longer reach it under
                //    `.git/worktrees/<wt_name>` and we NEVER touch `.git/worktrees/<wt_name>`
                //    during deletion (protecting any replacement registration!).
                // 2. Verify inode and re-run `verify_safe_to_set_aside_admin` on the detached dir.
                // 3. Copy with SHA-256 + `(dev, ino, size)` manifest into `entry_fd/git-admin`,
                //    fsync destination copy, and verify parity.
                // 4. Re-verify EVERY entry in the detached dir against the manifest BEFORE unlinking
                //    anything; then retire the source while keeping open fds across `unlinkat`.
                // 5. On any failure once unlinking starts (or if an untouched source cannot be
                //    restored safely), NEVER delete the verified destination copy and NEVER restore
                //    a partially emptied source — keep both and report both paths.
                let retire_name = format!(".toolroll-retire-{}", random_hex(8));
                let retire_dir_full = real_repo.join(".git").join(&retire_name);
                let retire_admin_full = retire_dir_full.join("git-admin");
                let dst_admin_full = aside_full.join("git-admin");
                let retire_fd = repo_common_fd
                    .mkdirat_excl_and_open(&retire_name, 0o700 as libc::mode_t)
                    .map_err(|err| format!("create admin retire dir: {err}"))?;
                let mut retain_retire_dir = false;
                let exdev_res: Result<(), AdminMoveError> = (|| {
                    worktrees_fd
                        .renameat_noreplace(&wt_name, &retire_fd, "git-admin")
                        .map_err(|err| {
                            AdminMoveError::Rollback(format!(
                                "detach admin dir on repo volume: {err}"
                            ))
                        })?;
                    let restore_or_keep = |reason: String, retain: &mut bool| -> AdminMoveError {
                        if retire_fd
                            .renameat_noreplace("git-admin", &worktrees_fd, &wt_name)
                            .is_ok()
                        {
                            AdminMoveError::Rollback(reason)
                        } else {
                            *retain = true;
                            AdminMoveError::KeepBoth(format!(
                                "{reason}; detached source could not be restored and is retained at {}",
                                retire_admin_full.display()
                            ))
                        }
                    };
                    let detached_ok = retire_fd
                        .fstatat_nofollow("git-admin")
                        .ok()
                        .is_some_and(|st| stat_is_dir(&st) && stat_dev_ino(&st) == admin_dev_ino);
                    if !detached_ok {
                        return Err(restore_or_keep(
                            "detached admin dir inode mismatch".to_string(),
                            &mut retain_retire_dir,
                        ));
                    }
                    let q_admin_fd = match retire_fd.openat_dir("git-admin") {
                        Ok(fd) => fd,
                        Err(err) => {
                            return Err(restore_or_keep(
                                format!("open detached admin dir: {err}"),
                                &mut retain_retire_dir,
                            ));
                        }
                    };
                    if q_admin_fd.dev_ino().ok() != Some(admin_dev_ino) {
                        drop(q_admin_fd);
                        return Err(restore_or_keep(
                            "detached admin dir inode changed".to_string(),
                            &mut retain_retire_dir,
                        ));
                    }
                    if q_admin_fd.entry_exists_nofollow("locked") {
                        drop(q_admin_fd);
                        return Err(restore_or_keep(
                            "worktree became locked before move".to_string(),
                            &mut retain_retire_dir,
                        ));
                    }
                    if let Err(msg) = self.verify_safe_to_set_aside_admin(
                        &real_repo,
                        &q_admin_fd,
                        &request.branch,
                    ) {
                        drop(q_admin_fd);
                        return Err(restore_or_keep(msg, &mut retain_retire_dir));
                    }
                    let dst_admin_fd =
                        match entry_fd.mkdirat_excl_and_open("git-admin", 0o700 as libc::mode_t) {
                            Ok(fd) => fd,
                            Err(err) => {
                                drop(q_admin_fd);
                                return Err(restore_or_keep(
                                    format!("create git-admin dir: {err}"),
                                    &mut retain_retire_dir,
                                ));
                            }
                        };
                    let mut manifest = crate::git_view::CopiedTreeManifest::default();
                    if let Err(copy_err) = q_admin_fd.copy_tree_nofollow_with_manifest(
                        &dst_admin_fd,
                        "",
                        0,
                        &mut manifest,
                    ) {
                        drop(dst_admin_fd);
                        let _ = entry_fd.remove_subdir_nofollow("git-admin", 0);
                        drop(q_admin_fd);
                        if retire_fd
                            .renameat_noreplace("git-admin", &worktrees_fd, &wt_name)
                            .is_err()
                        {
                            retain_retire_dir = true;
                            return Err(AdminMoveError::KeepBoth(format!(
                                "cross-volume copy failed ({copy_err}) and detached source could not be restored; retained source at {}",
                                retire_admin_full.display()
                            )));
                        }
                        return Err(AdminMoveError::Rollback(copy_err));
                    }
                    drop(dst_admin_fd);
                    let _ = entry_fd.fsync();
                    let _ = aside_proj_fd.fsync();

                    #[cfg(test)]
                    if let Some(f) = hooks.after_exdev_copy {
                        f(
                            &real_repo.join(".git").join("worktrees").join(&wt_name),
                            &q_admin_fd,
                        );
                    }
                    drop(q_admin_fd);

                    match retire_fd.remove_verified_subdir_nofollow(
                        "git-admin",
                        admin_dev_ino,
                        &manifest,
                    ) {
                        Ok(()) => Ok(()),
                        Err(crate::git_view::VerifiedRemoveError::PreUnlink(rem_err)) => {
                            // Zero entries were unlinked from source! Restore intact source if
                            // `wt_name` is still free (never overwriting a replacement registration).
                            if retire_fd
                                .renameat_noreplace("git-admin", &worktrees_fd, &wt_name)
                                .is_ok()
                            {
                                let _ = entry_fd.remove_subdir_nofollow("git-admin", 0);
                                Err(AdminMoveError::Rollback(format!(
                                    "admin directory changed after cross-volume copy: {rem_err}"
                                )))
                            } else {
                                // Replacement registration occupies `wt_name`: keep BOTH copies and report.
                                retain_retire_dir = true;
                                let receipt = serde_json::json!({
                                    "at": now_iso(),
                                    "repo": request.repo,
                                    "branch": request.branch,
                                    "taskRef": task_ref,
                                    "originalPath": target_str,
                                    "worktreeAdminName": wt_name,
                                    "reason": trigger_reason,
                                    "partialSourceRetirement": true,
                                    "retainedSource": retire_admin_full.to_string_lossy(),
                                    "error": rem_err,
                                    "preserved": ["worktree", "git-admin"],
                                });
                                if let Ok(bytes) = serde_json::to_vec_pretty(&receipt) {
                                    let _ = entry_fd.atomic_write_file(
                                        "set-aside.json",
                                        &bytes,
                                        0o600 as libc::mode_t,
                                    );
                                }
                                let _ = entry_fd.fsync();
                                let _ = aside_proj_fd.fsync();
                                Err(AdminMoveError::KeepBoth(format!(
                                    "admin directory changed after cross-volume copy ({rem_err}) and source could not be restored; preserved destination copy at {} and retained source at {}",
                                    dst_admin_full.display(),
                                    retire_admin_full.display()
                                )))
                            }
                        }
                        Err(crate::git_view::VerifiedRemoveError::DuringUnlink {
                            unlinked_entries,
                            reason,
                        }) => {
                            // Partial source retirement: NEVER delete the verified destination copy
                            // and NEVER restore the partially emptied source into `.git/worktrees/`.
                            retain_retire_dir = true;
                            let receipt = serde_json::json!({
                                "at": now_iso(),
                                "repo": request.repo,
                                "branch": request.branch,
                                "taskRef": task_ref,
                                "originalPath": target_str,
                                "worktreeAdminName": wt_name,
                                "reason": trigger_reason,
                                "partialSourceRetirement": true,
                                "unlinkedSourceEntries": unlinked_entries,
                                "retainedSource": retire_admin_full.to_string_lossy(),
                                "error": reason,
                                "preserved": ["worktree", "git-admin"],
                            });
                            if let Ok(bytes) = serde_json::to_vec_pretty(&receipt) {
                                let _ = entry_fd.atomic_write_file(
                                    "set-aside.json",
                                    &bytes,
                                    0o600 as libc::mode_t,
                                );
                            }
                            let _ = entry_fd.fsync();
                            let _ = aside_proj_fd.fsync();
                            Err(AdminMoveError::KeepBoth(format!(
                                "cross-volume admin retirement failed after verifying destination copy ({unlinked_entries} source entries unlinked): {reason}; preserved destination copy at {} and retained source at {}",
                                dst_admin_full.display(),
                                retire_admin_full.display()
                            )))
                        }
                    }
                })();
                drop(retire_fd);
                if !retain_retire_dir {
                    let _ = repo_common_fd.unlinkat(&retire_name, true);
                }
                exdev_res
            }
            Err(e) => Err(AdminMoveError::Rollback(format!("move admin dir: {e}"))),
        };

        if let Err(err) = admin_moved {
            match err {
                AdminMoveError::Rollback(msg) => {
                    // Roll back working tree move so nothing is stranded.
                    let _ = entry_fd.renameat_noreplace("worktree", &project_fd, &target_name);
                    let _ = aside_proj_fd.unlinkat(&entry_name, true);
                    return Err(format!("cannot set aside: {msg}"));
                }
                AdminMoveError::KeepBoth(msg) => {
                    // Preserve BOTH the set-aside bundle (`worktree` + verified `git-admin`)
                    // and the retained source under `<repo>/.git/.toolroll-retire-*`.
                    return Err(format!("cannot set aside: {msg}"));
                }
            }
        }

        // Write human-readable receipt into set-aside folder.
        let receipt = serde_json::json!({
            "at": now_iso(),
            "repo": request.repo,
            "branch": request.branch,
            "taskRef": task_ref,
            "originalPath": target_str,
            "worktreeAdminName": wt_name,
            "reason": trigger_reason,
            "preserved": ["worktree", "git-admin"],
        });
        if let Ok(bytes) = serde_json::to_vec_pretty(&receipt) {
            let _ = entry_fd.atomic_write_file("set-aside.json", &bytes, 0o600 as libc::mode_t);
        }
        let _ = entry_fd.fsync();
        let _ = aside_proj_fd.fsync();
        let _ = project_fd.fsync();
        let _ = worktrees_fd.fsync();

        // Forget ONLY this worktree row (guarded by runner IS NULL AND released_at = expected).
        let forgot = self
            .store
            .forget_worktree_if_released(&target_str, &expected_released_at)?;
        if !forgot {
            return Err("cannot set aside: checkout row changed concurrently".to_string());
        }

        Ok(aside_full.to_string_lossy().into_owned())
    }

    fn verify_safe_to_set_aside_admin(
        &self,
        real_repo: &Path,
        admin_fd: &DirFd,
        expected_branch: &str,
    ) -> Result<(), String> {
        // 1. HEAD must point symbolically to `refs/heads/<expected_branch>` (never detached or another branch).
        let head_bytes = admin_fd
            .read_file_bounded("HEAD", 4096)
            .map_err(|_| "cannot set aside: worktree HEAD could not be read".to_string())?;
        let head_str = String::from_utf8(head_bytes)
            .map_err(|_| "cannot set aside: worktree HEAD is not UTF-8".to_string())?;
        let expected_head = format!("ref: refs/heads/{expected_branch}");
        if head_str.trim() != expected_head {
            return Err(format!(
                "cannot set aside: checkout HEAD is detached or not on refs/heads/{expected_branch}"
            ));
        }

        // Verify branch ref actually resolves to a commit in the main repo.
        let branch_ref = format!("refs/heads/{expected_branch}");
        let rev_ok = run_repo_git_no_worktree(
            real_repo,
            &self.home,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{branch_ref}^{{commit}}"),
            ],
            None,
            15_000,
        );
        if rev_ok.code != 0 || !is_valid_oid(rev_ok.stdout.trim()) {
            return Err(format!(
                "cannot set aside: branch {expected_branch} could not be verified in repository"
            ));
        }

        // 2. Refuse if any in-progress git operation marker exists in admin dir.
        for &entry in IN_PROGRESS_GIT_ENTRIES {
            if admin_fd.entry_exists_nofollow(entry) {
                return Err(format!(
                    "cannot set aside: checkout has in-progress git state ({entry})"
                ));
            }
        }

        // 3. Refuse if any worktree-local refs exist (`refs/worktree`, `refs/bisect`, `refs/rewritten`).
        if let Ok(refs_fd) = admin_fd.openat_dir("refs") {
            for sub in ["worktree", "bisect", "rewritten"] {
                if let Ok(sub_fd) = refs_fd.openat_dir(sub) {
                    if dir_has_any_non_empty_entry(&sub_fd, 0)? {
                        return Err(format!(
                            "cannot set aside: checkout holds worktree-local refs under refs/{sub}"
                        ));
                    }
                }
            }
        }

        // 4. Refuse if split index exists (`sharedindex.*`) or staged-only changes exist in `index`.
        if let Ok(names) = admin_fd.read_dir_names() {
            if names.iter().any(|n| n.starts_with("sharedindex.")) {
                return Err("cannot set aside: checkout uses split-index state".to_string());
            }
        }
        if admin_fd.entry_exists_nofollow("index") {
            let st = admin_fd.fstatat_nofollow("index").map_err(|_| {
                "cannot set aside: checkout index could not be inspected".to_string()
            })?;
            if !stat_is_reg(&st) {
                return Err("cannot set aside: checkout index is not a regular file".to_string());
            }
            let views_root = ensure_git_views_root(&self.home)?;
            let tmp_idx = views_root.join(format!("set-aside-idx-{}", random_hex(12)));
            let copy_res = (|| -> Result<(), String> {
                let mut src = admin_fd
                    .openat_file_ro("index")
                    .map_err(|e| format!("open worktree index: {e}"))?;
                let mut dst = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                    .open(&tmp_idx)
                    .map_err(|e| format!("create temp index: {e}"))?;
                io::copy(&mut src, &mut dst).map_err(|e| format!("copy worktree index: {e}"))?;
                dst.flush().map_err(|e| format!("flush temp index: {e}"))?;
                Ok(())
            })();
            if let Err(e) = copy_res {
                let _ = fs::remove_file(&tmp_idx);
                return Err(format!("cannot set aside: {e}"));
            }

            let check_res = (|| -> Result<(), String> {
                let unmerged = run_repo_git_no_worktree(
                    real_repo,
                    &self.home,
                    &["ls-files", "--unmerged"],
                    Some(&tmp_idx),
                    15_000,
                );
                if unmerged.code != 0 {
                    return Err(
                        "cannot set aside: checkout index could not be inspected".to_string()
                    );
                }
                if !unmerged.stdout.trim().is_empty() {
                    return Err(
                        "cannot set aside: checkout index holds unmerged entries".to_string()
                    );
                }

                let diff = run_repo_git_no_worktree(
                    real_repo,
                    &self.home,
                    &["diff-index", "--cached", "--quiet", &branch_ref, "--"],
                    Some(&tmp_idx),
                    15_000,
                );
                match diff.code {
                    0 => Ok(()),
                    1 => Err(
                        "cannot set aside: checkout holds staged changes in its index".to_string(),
                    ),
                    _ => Err(
                        "cannot set aside: checkout index could not be compared with its branch"
                            .to_string(),
                    ),
                }
            })();
            let _ = fs::remove_file(&tmp_idx);
            check_res?;
        }

        // 5. Check worktree reflog (`logs/HEAD`): refuse if any commit reachable from it is not
        //    reachable from any branch, tag, or remote!
        if let Ok(logs_fd) = admin_fd.openat_dir("logs") {
            match logs_fd.read_file_bounded("HEAD", 4 * 1024 * 1024) {
                Ok(log_bytes) => {
                    let log_text = String::from_utf8_lossy(&log_bytes);
                    let mut candidate_oids: Vec<String> = Vec::new();
                    let mut seen: HashSet<String> = HashSet::new();
                    for line in log_text.lines() {
                        let mut parts = line.split_whitespace();
                        for tok in [parts.next(), parts.next()].into_iter().flatten() {
                            if is_valid_oid(tok)
                                && !is_zero_oid(tok)
                                && seen.insert(tok.to_string())
                            {
                                candidate_oids.push(tok.to_string());
                            }
                        }
                    }
                    if !candidate_oids.is_empty() {
                        let stdin_data = format!("{}\n", candidate_oids.join("\n"));
                        let batch = run_repo_git_no_worktree_with_stdin(
                            real_repo,
                            &self.home,
                            &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
                            None,
                            Some(stdin_data.as_bytes()),
                            15_000,
                        );
                        if batch.code != 0 {
                            return Err(
                                "cannot set aside: checkout reflog objects could not be inspected"
                                    .to_string(),
                            );
                        }
                        let mut live_commits: Vec<String> = Vec::new();
                        for line in batch.stdout.lines() {
                            let mut parts = line.split_whitespace();
                            if let (Some(oid), Some(kind)) = (parts.next(), parts.next()) {
                                if kind == "commit" && is_valid_oid(oid) {
                                    live_commits.push(oid.to_string());
                                }
                            }
                        }
                        if !live_commits.is_empty() {
                            let mut args: Vec<&str> = vec!["rev-list", "-1"];
                            for c in &live_commits {
                                args.push(c.as_str());
                            }
                            args.extend_from_slice(&["--not", "--branches", "--tags", "--remotes"]);
                            let unheld = run_repo_git_no_worktree(
                                real_repo, &self.home, &args, None, 15_000,
                            );
                            if unheld.code != 0 {
                                return Err("cannot set aside: checkout reflog reachability could not be verified".to_string());
                            }
                            if !unheld.stdout.trim().is_empty() {
                                return Err("cannot set aside: checkout reflog holds commits reachable only from this checkout".to_string());
                            }
                        }
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(_) => {
                    return Err("cannot set aside: checkout reflog could not be read".to_string());
                }
            }
        }

        Ok(())
    }

    // ------------------------------------------------------------------------
    // Fresh Base, Leftover Patch, Recoverable Draft, Reset Tree
    // ------------------------------------------------------------------------

    fn freshen(
        &self,
        repo: &Path,
        path: &Path,
        branch: &str,
        task_ref: i64,
        fresh: &FreshBaseOption,
        now: &str,
    ) -> Result<Option<BaseStanding>, String> {
        let read = |args: &[&str]| -> Option<String> {
            let mut full = vec!["--no-optional-locks"];
            full.extend_from_slice(args);
            let out = self.git_cmd(path, &full, Some(repo), "checking base");
            (out.code == 0).then(|| out.stdout.trim().to_string())
        };
        let Some(main_oid) = read(&[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{}^{{commit}}", fresh.main),
        ]) else {
            return Ok(None);
        };
        let Some(head_oid) = read(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) else {
            return Ok(None);
        };
        let behind: i64 = match read(&["rev-list", "--count", &format!("{head_oid}..{main_oid}")])
            .and_then(|s| s.parse::<i64>().ok())
        {
            Some(n) if n >= 0 => n,
            _ => return Ok(None),
        };
        let stay = |kept: Option<&str>| {
            Ok(Some(BaseStanding {
                head: head_oid.clone(),
                main: main_oid.clone(),
                behind,
                moved: None,
                kept: kept.map(str::to_string),
            }))
        };
        if behind == 0 {
            return stay(None);
        }
        if read(&["symbolic-ref", "-q", "HEAD"]).as_deref() != Some(&format!("refs/heads/{branch}"))
        {
            return stay(Some("not on its branch"));
        }
        if let Some(ref rec) = fresh.recorded_base {
            if rec != &head_oid {
                return stay(Some("has commits"));
            }
        }
        let contained = self.git_cmd(
            path,
            &[
                "--no-optional-locks",
                "merge-base",
                "--is-ancestor",
                &head_oid,
                &main_oid,
            ],
            Some(repo),
            "checking base ancestry",
        );
        if contained.code != 0 {
            return stay(Some("has commits"));
        }
        if self.check_dirty(path, Some(repo), false).ok() != Some(false) {
            return stay(Some("has changes"));
        }

        self.store
            .record_branch_base_move(task_ref, branch, &head_oid, &main_oid, now)?;
        let moved = self.git_cmd(
            path,
            &["reset", "--keep", &main_oid],
            Some(repo),
            "updating base",
        );
        let after = read(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
        let branch_now = read(&[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}^{{commit}}"),
        ]);
        let clean_after = self.check_dirty(path, Some(repo), false).ok() == Some(false);
        if moved.code != 0
            || after.as_deref() != Some(main_oid.as_str())
            || branch_now.as_deref() != Some(main_oid.as_str())
            || !clean_after
        {
            let why = moved.first_stderr_line();
            let detail = if why.is_empty() {
                "it changed during the move".to_string()
            } else {
                why
            };
            return Err(format!(
                "{} could not be moved to current main ({detail}) — leaving it for a person",
                path.display()
            ));
        }
        Ok(Some(BaseStanding {
            head: main_oid.clone(),
            main: main_oid,
            behind: 0,
            moved: Some(BaseMoved {
                from: head_oid,
                behind,
            }),
            kept: None,
        }))
    }

    fn recoverable_draft(
        &self,
        path: &Path,
        run_id: i64,
        latest_run: Option<i64>,
    ) -> Option<(i64, String)> {
        let ended_interrupted = |r: &RunMeta| {
            r.outcome.as_deref() == Some("failed") && r.reason.as_deref() == Some("interrupted")
        };
        let prior = self.store.get_run(run_id).ok().flatten()?;
        if let Some(parent_id) = prior.parent_run {
            if let Some(source) = self.store.get_run(parent_id).ok().flatten() {
                if ended_interrupted(&source) {
                    return Some((source.id, "partial".to_string()));
                }
            }
        }
        let attempt_of = |one: Option<RunMeta>| -> Option<RunMeta> {
            let r = one?;
            if r.role == "repair" {
                if let Some(pid) = r.parent_run {
                    return self.store.get_run(pid).ok().flatten().or(Some(r));
                }
            }
            Some(r)
        };
        let broke_tree = |one: &Option<RunMeta>| -> bool {
            one.as_ref().is_some_and(|r| {
                r.outcome.as_deref() == Some("failed")
                    && !matches!(
                        r.reason.as_deref(),
                        Some("no-handoff") | Some("interrupted") | Some("auth-expired")
                    )
            })
        };
        let attempt = attempt_of(Some(prior.clone()))?;
        let later = latest_run
            .filter(|&lr| lr > run_id)
            .and_then(|lr| attempt_of(self.store.get_run(lr).ok().flatten()));
        let unhanded = if attempt.outcome.as_deref() == Some("failed")
            && attempt.reason.as_deref() == Some("no-handoff")
        {
            Some(attempt.clone())
        } else {
            attempt
                .parent_run
                .and_then(|pid| self.store.get_run(pid).ok().flatten())
        };
        if let Some(uh) = unhanded {
            if uh.outcome.as_deref() == Some("failed") && uh.reason.as_deref() == Some("no-handoff")
            {
                return if broke_tree(&Some(attempt)) || broke_tree(&later) {
                    None
                } else {
                    Some((uh.id, "partial".to_string()))
                };
            }
        }
        if prior.outcome.is_some() && !ended_interrupted(&prior) {
            return None;
        }
        let Ok(dir_fd) = DirFd::open_nofollow(path) else {
            return Some((run_id, "partial".to_string()));
        };
        let Ok(names) = dir_fd.read_dir_names() else {
            return Some((run_id, "partial".to_string()));
        };
        let handoffs: Vec<String> = names
            .into_iter()
            .filter(|n| n.starts_with(HANDOFF_PREFIX) && n.ends_with(MAILBOX_SUFFIX))
            .collect();
        if handoffs.len() != 1 {
            return Some((run_id, "partial".to_string()));
        }
        let Ok(bytes) = dir_fd.read_file_bounded(&handoffs[0], HANDOFF_PAYLOAD_CAP) else {
            return Some((run_id, "partial".to_string()));
        };
        let Ok(text) = String::from_utf8(bytes) else {
            return Some((run_id, "partial".to_string()));
        };
        let kind = if is_completed_handoff_json(&text) {
            "completed"
        } else {
            "partial"
        };
        Some((run_id, kind.to_string()))
    }

    pub fn save_work_patch(
        &self,
        path: &Path,
        repo: Option<&Path>,
        file: &Path,
        header: &str,
    ) -> Result<String, String> {
        let status = self.git_cmd(
            path,
            &[
                "--no-optional-locks",
                "status",
                "--porcelain",
                "--untracked-files=all",
                "--ignore-submodules=all",
            ],
            repo,
            "saving work patch",
        );
        if status.code != 0 {
            return Err(format!(
                "{} could not be inspected before its work was saved",
                path.display()
            ));
        }
        let untracked: Vec<String> = status
            .stdout
            .lines()
            .filter(|l| l.starts_with("?? ") && !l.trim_end().ends_with(MARKER))
            .map(|l| l[3..].trim().to_string())
            .collect();
        let tracked = self.git_cmd(
            path,
            &[
                "--no-optional-locks",
                "diff",
                "--binary",
                "--ignore-submodules=all",
                "HEAD",
            ],
            repo,
            "saving work patch",
        );
        if tracked.code != 0 {
            return Err(format!(
                "{}: git diff failed while saving its work ({})",
                path.display(),
                tracked.first_stderr_line()
            ));
        }
        let mut parts = vec![header.to_string(), tracked.stdout];
        for one in untracked {
            let diff = self.git_cmd(
                path,
                &[
                    "--no-optional-locks",
                    "diff",
                    "--binary",
                    "--no-index",
                    "--ignore-submodules=all",
                    "--",
                    "/dev/null",
                    &one,
                ],
                repo,
                "saving work patch",
            );
            if diff.code > 1 {
                return Err(format!(
                    "{}: {one} could not be captured ({})",
                    path.display(),
                    diff.first_stderr_line()
                ));
            }
            parts.push(diff.stdout);
        }
        if let Some(parent) = file.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "{}: its work could not be written to {} ({e})",
                    path.display(),
                    file.display()
                )
            })?;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
        let content = parts.concat();
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(file)
            .map_err(|e| {
                format!(
                    "{}: its work could not be written to {} ({e})",
                    path.display(),
                    file.display()
                )
            })?;
        f.write_all(content.as_bytes()).map_err(|e| {
            format!(
                "{}: its work could not be written to {} ({e})",
                path.display(),
                file.display()
            )
        })?;
        Ok(file.to_string_lossy().into_owned())
    }

    fn keep_leftover(
        &self,
        path: &Path,
        repo: &Path,
        evidence_root: &Path,
        now: &str,
    ) -> Result<String, String> {
        let path_str = path.to_string_lossy();
        let last_run = self.store.latest_run_in_worktree(&path_str).ok().flatten();
        let (dir, fname) = match last_run {
            None => (
                evidence_root.join("leftover"),
                format!("{}.patch", now.replace([':', '.'], "-")),
            ),
            Some(id) => (
                evidence_root.join(id.to_string()),
                "leftover.patch".to_string(),
            ),
        };
        let file = dir.join(fname);
        let header = format!(
            "# leftover from {}\n# kept {now} before the tree was reset for the next attempt\n",
            path.display()
        );
        self.save_work_patch(path, Some(repo), &file, &header)
    }

    fn reset_tree(&self, path: &Path, repo: &Path) -> Result<(), String> {
        let co = self.git_cmd(
            path,
            &["checkout", "--", "."],
            Some(repo),
            "resetting checkout",
        );
        if co.code != 0 {
            return Err(format!(
                "{}: git checkout failed while resetting ({})",
                path.display(),
                co.first_stderr_line()
            ));
        }
        let cl = self.git_cmd(
            path,
            &["clean", "-fd", "-e", MARKER],
            Some(repo),
            "cleaning checkout",
        );
        if cl.code != 0 {
            return Err(format!(
                "{}: git clean failed while resetting ({})",
                path.display(),
                cl.first_stderr_line()
            ));
        }
        if self.check_dirty(path, Some(repo), false).ok() != Some(false) {
            return Err(format!(
                "{} is still not clean after the reset — leaving it for a person",
                path.display()
            ));
        }
        Ok(())
    }

    // ------------------------------------------------------------------------
    // Release, Discard, Discard Changes, Orphans, Adopt
    // ------------------------------------------------------------------------

    pub fn release(&self, path: &Path, now: &str) -> LeaseResult {
        let path_str = path.to_string_lossy().into_owned();
        let existing = match self.store.get_worktree(&path_str) {
            Ok(Some(row)) => row,
            Ok(None) => {
                return LeaseResult::err("git", format!("{path_str} is not a worktree we made"));
            }
            Err(e) => return LeaseResult::err("git", e),
        };
        let dirty_opt = self
            .check_dirty(path, Some(Path::new(&existing.repo)), false)
            .ok();
        self.remove_lease_marker(path);
        let row = WorktreeRow {
            runner: None,
            released_at: Some(now.to_string()),
            verified: dirty_opt == Some(false),
            lease_epoch: Some(random_hex(12)),
            ..existing
        };
        if let Err(e) = self.store.save_worktree(&row) {
            return LeaseResult::err("git", e);
        }
        match dirty_opt {
            None => LeaseResult::err(
                "git",
                format!("{path_str} could not be inspected on release"),
            ),
            Some(true) => LeaseResult::err(
                "dirty",
                format!(
                    "{path_str} still has uncommitted or untracked work — it is kept, not cleaned"
                ),
            ),
            Some(false) => LeaseResult::Ok {
                ok: true,
                worktree: row,
                created: false,
                reclaimed: None,
                resumed_from_run: None,
                recovery_kind: None,
                base: None,
                set_aside: None,
            },
        }
    }

    pub fn discard(&self, path: &Path) -> Result<(), String> {
        let path_str = path.to_string_lossy().into_owned();
        let existing = self
            .store
            .get_worktree(&path_str)?
            .ok_or_else(|| format!("{path_str} is not a worktree we made"))?;
        if existing.released_at.is_none() {
            return Err(format!("{path_str} is still leased — release it first"));
        }
        let (held, by) = self.in_use(path);
        if held {
            return Err(format!(
                "{path_str} is being used by process {by} — leaving it alone"
            ));
        }
        let repo_path = Path::new(&existing.repo);
        let removed = self.git_cmd(
            repo_path,
            &["worktree", "remove", "--force", &path_str],
            Some(repo_path),
            "removing disposable checkout",
        );
        if removed.code != 0 {
            let detail = if removed.stderr.trim().is_empty() {
                format!("exit {}", removed.code)
            } else {
                removed.stderr.trim().to_string()
            };
            return Err(format!("git worktree remove: {detail}"));
        }
        let _ = self.git_cmd(
            repo_path,
            &["branch", "-D", &existing.branch],
            Some(repo_path),
            "deleting disposable branch",
        );
        self.store.forget_worktree(&path_str)?;
        Ok(())
    }

    pub fn discard_changes(&self, path: &Path) -> Result<WorktreeRow, String> {
        let path_str = path.to_string_lossy().into_owned();
        let row = self
            .store
            .get_worktree(&path_str)?
            .ok_or_else(|| format!("{path_str} is not a checkout Toolroll made"))?;
        let Some(expected_rel) = row.released_at.clone() else {
            return Err(format!("{path_str} is in use — it can't be discarded now"));
        };
        if row.runner.is_some() || is_busy(path) {
            return Err(format!("{path_str} is in use — it can't be discarded now"));
        }
        let (held, by) = self.in_use(path);
        if held {
            return Err(format!(
                "{path_str} is being used by process {by} — it can't be discarded now"
            ));
        }
        let _reservation = CheckoutReservation::acquire(
            &self.root,
            path,
            BusyMode::Removing,
            &self.home,
            &self.machine,
            self.probe,
            false,
        )
        .map_err(|_| format!("{path_str} is in use"))?;

        let fresh = self.store.get_worktree(&path_str)?;
        let still_idle = fresh.as_ref().is_some_and(|w| {
            w.runner.is_none() && w.released_at.as_deref() == Some(expected_rel.as_str())
        });
        if !still_idle || self.in_use(path).0 {
            return Err(format!("{path_str} is in use"));
        }
        if !path.exists() {
            let _ = self
                .store
                .forget_worktree_if_released(&path_str, &expected_rel)?;
            return Ok(row);
        }
        if !self.write_lease_marker(path, "storage-retention", std::process::id(), "removing") {
            return Err(format!("git would not remove {path_str}"));
        }
        let repo_path = Path::new(&row.repo);
        let gone = self.git_cmd(
            repo_path,
            &["worktree", "remove", "--force", &path_str],
            Some(repo_path),
            "discarding checkout",
        );
        if gone.code != 0 {
            self.remove_lease_marker(path);
            return Err(format!("git would not remove {path_str}"));
        }
        let _ = self
            .store
            .forget_worktree_if_released(&path_str, &expected_rel)?;
        Ok(row)
    }

    pub fn orphans(&self, repo: &str) -> Result<(Vec<String>, Vec<String>), String> {
        let repo_path = Path::new(repo);
        let listed = self.git_cmd(
            repo_path,
            &["worktree", "list", "--porcelain"],
            Some(repo_path),
            "listing worktrees",
        );
        if listed.code != 0 {
            let detail = if listed.stderr.trim().is_empty() {
                format!("exit {}", listed.code)
            } else {
                listed.stderr.trim().to_string()
            };
            return Err(format!("git could not list {repo}'s worktrees — {detail}"));
        }
        let mut on_disk: Vec<String> = Vec::new();
        let mut on_disk_set: HashSet<String> = HashSet::new();
        for line in listed.stdout.lines() {
            if let Some(rest) = line.strip_prefix("worktree ") {
                let p = rest.trim().to_string();
                if on_disk_set.insert(p.clone()) {
                    on_disk.push(p);
                }
            }
        }
        let ours = self.store.list_worktrees_for_repo(repo)?;
        let known: HashSet<String> = ours.iter().map(|w| w.path.clone()).collect();
        let real_repo = fs::canonicalize(repo_path)
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        let untracked: Vec<String> = on_disk
            .into_iter()
            .filter(|p| !known.contains(p) && p != repo && real_repo.as_deref() != Some(p.as_str()))
            .collect();
        let missing: Vec<String> = ours
            .into_iter()
            .filter(|w| !on_disk_set.contains(&w.path))
            .map(|w| w.path)
            .collect();
        Ok((untracked, missing))
    }

    pub fn adopt(&self, repo: &str, now: &str) -> Result<(Vec<String>, Vec<String>), String> {
        let (untracked, missing) = self.orphans(repo)?;
        let real_root = fs::canonicalize(&self.root).unwrap_or_else(|_| self.root.clone());
        let root_prefix = format!("{}/", normalise_path(&real_root.to_string_lossy()));
        let adoptable: Vec<String> = untracked
            .into_iter()
            .filter(|p| {
                let rp = fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
                normalise_path(&rp.to_string_lossy()).starts_with(&root_prefix)
            })
            .collect();
        if adoptable.is_empty() && missing.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }
        self.store
            .adopt_and_forget_atomic(repo, &adoptable, &missing, now, &|p| self.in_use(p).0)
    }

    // ------------------------------------------------------------------------
    // Inspect, Prove Recreatable, Remove Clean Copy, Slim
    // ------------------------------------------------------------------------

    pub fn inspect(&self, path: &Path, repo: Option<&Path>) -> &'static str {
        if quiet_after_incident(path, &self.home) {
            return "unreadable";
        }
        match self.check_dirty(path, repo, true) {
            Ok(false) => {}
            Ok(true) => return "has changes",
            Err(_) => return "unreadable",
        }
        let own = self.git_cmd(
            path,
            &[
                "--no-optional-locks",
                "rev-list",
                "-1",
                "HEAD",
                "--not",
                "--branches",
                "--tags",
                "--remotes",
            ],
            repo,
            "inspecting checkout commits",
        );
        if own.code != 0 {
            return "unreadable";
        }
        if own.stdout.trim().is_empty() {
            "clean"
        } else {
            "has commits"
        }
    }

    pub fn prove_recreatable(&self, row: &WorktreeRow, heads: &[String]) -> &'static str {
        let path = Path::new(&row.path);
        let repo = Path::new(&row.repo);
        if quiet_after_incident(path, &self.home) {
            return "unreadable";
        }
        if row.branch == "unknown"
            || !inside_pool(&self.root, path)
            || heads.iter().any(|h| !is_valid_oid(h))
        {
            return "unreadable";
        }
        let head = self.git_cmd(
            path,
            &["--no-optional-locks", "symbolic-ref", "-q", "HEAD"],
            Some(repo),
            "proving checkout branch",
        );
        if head.code == 1 {
            return "not on its branch";
        }
        if head.code != 0 {
            return "unreadable";
        }
        if head.stdout.trim() != format!("refs/heads/{}", row.branch) {
            return "not on its branch";
        }
        let branch = self.git_cmd(
            repo,
            &[
                "--no-optional-locks",
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/heads/{}^{{commit}}", row.branch),
            ],
            Some(repo),
            "proving branch commit",
        );
        if branch.code != 0 {
            return "unreadable";
        }
        if !heads.is_empty() {
            let mut args: Vec<&str> = vec!["--no-optional-locks", "rev-list", "-1"];
            for h in heads {
                args.push(h.as_str());
            }
            args.extend_from_slice(&["--not", "--branches"]);
            let unheld = self.git_cmd(repo, &args, Some(repo), "proving task commits");
            if unheld.code != 0 {
                return "unreadable";
            }
            if !unheld.stdout.trim().is_empty() {
                return "has commits";
            }
        }
        let own = self.git_cmd(
            path,
            &[
                "--no-optional-locks",
                "for-each-ref",
                "--count=1",
                "refs/worktree",
                "refs/bisect",
                "refs/rewritten",
            ],
            Some(repo),
            "proving worktree refs",
        );
        if own.code != 0 {
            return "unreadable";
        }
        if own.stdout.trim().is_empty() {
            "clean"
        } else {
            "has commits"
        }
    }

    pub fn remove_clean_if_still_clean(
        &self,
        row: &WorktreeRow,
        recheck_wanted: impl FnOnce(&WorktreeRow) -> bool,
        proof: Option<impl FnOnce(&WorktreeRow) -> &'static str>,
    ) -> RemoveCleanOutcome {
        self.remove_clean_with_reservation(row, None, recheck_wanted, proof)
    }

    pub fn remove_clean_with_reservation(
        &self,
        row: &WorktreeRow,
        external_token: Option<&str>,
        recheck_wanted: impl FnOnce(&WorktreeRow) -> bool,
        proof: Option<impl FnOnce(&WorktreeRow) -> &'static str>,
    ) -> RemoveCleanOutcome {
        let Some(ref expected_rel) = row.released_at else {
            return RemoveCleanOutcome::Skipped;
        };
        if row.runner.is_some() || is_busy(Path::new(&row.path)) {
            return RemoveCleanOutcome::Skipped;
        }
        let path = Path::new(&row.path);
        let repo = Path::new(&row.repo);
        if !path.exists() || self.in_use(path).0 {
            return RemoveCleanOutcome::Skipped;
        }
        let pre = self.inspect(path, Some(repo));
        if pre != "clean" {
            return RemoveCleanOutcome::Kept(pre);
        }
        let _owned_res = match external_token {
            Some(tok) => {
                if !CheckoutReservation::verify_external_reservation(
                    &self.root,
                    path,
                    &self.machine,
                    tok,
                ) {
                    return RemoveCleanOutcome::Skipped;
                }
                None
            }
            None => match CheckoutReservation::acquire(
                &self.root,
                path,
                BusyMode::Removing,
                &self.home,
                &self.machine,
                self.probe,
                false,
            ) {
                Ok(r) => Some(r),
                Err(_) => return RemoveCleanOutcome::Skipped,
            },
        };
        let Ok(Some(fresh)) = self.store.get_worktree(&row.path) else {
            return RemoveCleanOutcome::Skipped;
        };
        if fresh.runner.is_some()
            || fresh.released_at.as_deref() != Some(expected_rel.as_str())
            || self.in_use(path).0
        {
            return RemoveCleanOutcome::Skipped;
        }
        if !recheck_wanted(&fresh) {
            return RemoveCleanOutcome::Skipped;
        }
        if let Some(p_fn) = proof {
            let p = p_fn(&fresh);
            if p != "clean" {
                return RemoveCleanOutcome::Kept(p);
            }
        }
        let again = self.inspect(path, Some(repo));
        if again != "clean" {
            return RemoveCleanOutcome::Kept(again);
        }
        // Remove ONLY Toolroll's own marker & protocol files right before non-forced `worktree remove`.
        let status = self.git_cmd(
            path,
            &[
                "--no-optional-locks",
                "status",
                "--porcelain",
                "--untracked-files=all",
                "--ignore-submodules=all",
            ],
            Some(repo),
            "cleaning protocol files",
        );
        if status.code != 0 {
            return RemoveCleanOutcome::Kept("unreadable");
        }
        for line in status.stdout.lines() {
            if let Some(rest) = line.strip_prefix("?? ") {
                let name = rest.trim();
                if name == MARKER || (!name.is_empty() && looks_like_protocol_file(name)) {
                    let target_file = path.join(name);
                    let _ =
                        fs::remove_dir_all(&target_file).or_else(|_| fs::remove_file(&target_file));
                }
            }
        }
        let gone = self.git_cmd(
            repo,
            &["worktree", "remove", &row.path],
            Some(repo),
            "removing clean checkout",
        );
        if gone.code != 0 {
            let still_clean = self.check_dirty(path, Some(repo), false).ok() == Some(false);
            return RemoveCleanOutcome::Kept(if still_clean {
                "git refused"
            } else {
                "has changes"
            });
        }
        let _ = self
            .store
            .forget_worktree_if_released(&row.path, expected_rel);
        RemoveCleanOutcome::Removed
    }

    pub fn slim(
        &self,
        row: &WorktreeRow,
        deps: bool,
        recheck_wanted: impl FnOnce(&WorktreeRow) -> bool,
    ) -> Result<(Vec<String>, u64), String> {
        let Some(ref expected_rel) = row.released_at else {
            return Err(format!("{} is in use", row.path));
        };
        let path = Path::new(&row.path);
        let repo = Path::new(&row.repo);
        let is_idle = |w: Option<&WorktreeRow>| -> bool {
            w.is_some_and(|r| {
                r.runner.is_none()
                    && r.released_at.as_deref() == Some(expected_rel.as_str())
                    && !self.in_use(path).0
            })
        };
        let cur = self.store.get_worktree(&row.path)?;
        if is_busy(path) || !path.exists() || !is_idle(cur.as_ref()) {
            return Err(format!("{} is in use", row.path));
        }
        let listed = self.git_cmd(
            path,
            &[
                "--no-optional-locks",
                "ls-files",
                "--others",
                "--ignored",
                "--exclude-standard",
                "--directory",
                "-z",
            ],
            Some(repo),
            "listing ignored folders to slim",
        );
        if listed.code != 0 {
            return Err(format!("git couldn't list {}", row.path));
        }
        let drop_rel: Vec<String> = listed
            .stdout
            .split('\0')
            .filter(|s| s.ends_with('/'))
            .map(|s| s.trim_end_matches('/').to_string())
            .filter(|rel| {
                let leaf = rel.rsplit('/').next().unwrap_or("");
                SLIM_NAMES.contains(&leaf) && (deps || leaf != "node_modules")
            })
            .collect();
        if drop_rel.is_empty() {
            return Ok((Vec::new(), 0));
        }
        // Measure non-node_modules bytes before taking reservation so hold stays brief.
        let mut bytes = 0u64;
        for rel in &drop_rel {
            if rel.rsplit('/').next() != Some("node_modules") {
                bytes = bytes.saturating_add(tree_bytes_nofollow(&path.join(rel)));
            }
        }
        let _res = CheckoutReservation::acquire(
            &self.root,
            path,
            BusyMode::Removing,
            &self.home,
            &self.machine,
            self.probe,
            false,
        )
        .map_err(|_| format!("{} is in use", row.path))?;
        let now_row = self.store.get_worktree(&row.path)?;
        if !is_idle(now_row.as_ref()) || !recheck_wanted(now_row.as_ref().unwrap()) {
            return Err(format!("{} is in use", row.path));
        }
        if !self.write_lease_marker(path, "storage-retention", std::process::id(), "slimming") {
            return Err(format!("{} couldn't be held", row.path));
        }
        let res = (|| -> Result<(Vec<String>, u64), String> {
            self.store.forget_worktree_setup(&row.path)?;
            for rel in &drop_rel {
                let target = path.join(rel);
                if target.starts_with(path) {
                    let _ = fs::remove_dir_all(&target);
                }
            }
            Ok((drop_rel, bytes))
        })();
        self.remove_lease_marker(path);
        res
    }
}

// ============================================================================
// Helpers
// ============================================================================

#[allow(clippy::unnecessary_cast)]
fn stat_dev_ino(st: &libc::stat) -> (u64, u64) {
    (st.st_dev as u64, st.st_ino as u64)
}

fn dir_has_any_non_empty_entry(dir: &DirFd, depth: usize) -> Result<bool, String> {
    if depth > 8 {
        return Ok(true); // Fail closed on deep nesting under refs/worktree.
    }
    let names = dir
        .read_dir_names()
        .map_err(|e| format!("cannot set aside: inspect worktree refs: {e}"))?;
    for name in names {
        let st = dir
            .fstatat_nofollow(&name)
            .map_err(|e| format!("cannot set aside: stat worktree ref: {e}"))?;
        if stat_is_dir(&st) {
            let sub = dir
                .openat_dir(&name)
                .map_err(|e| format!("cannot set aside: open worktree ref dir: {e}"))?;
            if dir_has_any_non_empty_entry(&sub, depth + 1)? {
                return Ok(true);
            }
        } else {
            return Ok(true);
        }
    }
    Ok(false)
}

fn is_completed_handoff_json(raw: &str) -> bool {
    let trimmed = raw.trim().trim_start_matches('\u{feff}');
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    let ver_ok = matches!(obj.get("version").and_then(|v| v.as_i64()), Some(1 | 2));
    let status_ok = obj.get("status").and_then(|v| v.as_str()) == Some("completed");
    let conclusion_ok = obj
        .get("conclusion")
        .and_then(|v| v.as_str())
        .is_some_and(|c| {
            !c.trim().is_empty()
                && !c.chars().any(|ch| {
                    let u = ch as u32;
                    (u <= 0x08) || u == 0x0b || u == 0x0c || (0x0e..=0x1f).contains(&u) || u == 0x7f
                })
        });
    ver_ok && status_ok && conclusion_ok
}

/// Allocated disk bytes of a directory tree without following symlinks (exact parity with `storage.ts:treeBytes`).
pub fn tree_bytes_nofollow(path: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(meta) = fs::symlink_metadata(&cur) else {
            continue;
        };
        total = total.saturating_add(meta.blocks().saturating_mul(512));
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let Ok(rd) = fs::read_dir(&cur) else {
            continue;
        };
        for ent in rd.flatten() {
            stack.push(ent.path());
        }
    }
    total
}

/// Open a SQLite connection for one-shot CLI `toolroll-engine worktree ...` invocations.
pub fn open_cli_rw_db(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("open db {}: {e}", path.display()))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = FULL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| format!("configure db: {e}"))?;
    Ok(conn)
}

/// Write a `File` for testing or helpers without unused warnings.
#[allow(dead_code)]
fn _touch_unused(_: Option<File>) {}

/// Default native probe accessor for callers.
pub fn native_probe() -> &'static dyn ProcessProbe {
    &NativeProcessProbe
}

// ============================================================================
// Shared JSON Dispatcher (used by BOTH Executor IPC routes & CLI subcommand)
// ============================================================================

pub fn dispatch_worktree_op(
    op: &str,
    body: &serde_json::Value,
    home: &Path,
    machine: &MachineContext,
    store: &dyn WorktreeStore,
) -> Result<serde_json::Value, (u16, String)> {
    let root_str = body
        .get("root")
        .and_then(|v| v.as_str())
        .ok_or_else(|| (400, "missing root".to_string()))?;
    let mut eff_machine = machine.clone();
    if let Some(pid) = body
        .get("holderPid")
        .or_else(|| body.get("request").and_then(|r| r.get("holderPid")))
        .and_then(|v| v.as_u64())
        .and_then(|p| u32::try_from(p).ok())
        .filter(|&p| p > 0)
    {
        eff_machine.current_pid = pid;
    }
    let ctx = PoolContext {
        root: PathBuf::from(root_str),
        home: home.to_path_buf(),
        machine: eff_machine,
        probe: native_probe(),
        store,
    };

    match op {
        "lease" => {
            let req_val = body.get("request").unwrap_or(body);
            let req: LeaseRequest = serde_json::from_value(req_val.clone())
                .map_err(|e| (400, format!("invalid lease request: {e}")))?;
            let res = ctx.lease(&req);
            Ok(serde_json::to_value(res).unwrap_or_else(|_| serde_json::json!({"ok": false})))
        }
        "release" => {
            let path = body
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing path".to_string()))?;
            let now = body
                .get("now")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(now_iso);
            let res = ctx.release(Path::new(path), &now);
            Ok(serde_json::to_value(res).unwrap_or_else(|_| serde_json::json!({"ok": false})))
        }
        "discard" => {
            let path = body
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing path".to_string()))?;
            match ctx.discard(Path::new(path)) {
                Ok(()) => Ok(serde_json::json!({"ok": true})),
                Err(message) => Ok(serde_json::json!({"ok": false, "message": message})),
            }
        }
        "discard-changes" => {
            let path = body
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing path".to_string()))?;
            match ctx.discard_changes(Path::new(path)) {
                Ok(row) => Ok(serde_json::json!({"ok": true, "row": row})),
                Err(message) => Ok(serde_json::json!({"ok": false, "message": message})),
            }
        }
        "orphans" => {
            let repo = body
                .get("repo")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing repo".to_string()))?;
            match ctx.orphans(repo) {
                Ok((untracked, missing)) => {
                    Ok(serde_json::json!({"ok": true, "untracked": untracked, "missing": missing}))
                }
                Err(message) => Ok(serde_json::json!({"ok": false, "message": message})),
            }
        }
        "adopt" => {
            let repo = body
                .get("repo")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing repo".to_string()))?;
            let now = body
                .get("now")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(now_iso);
            match ctx.adopt(repo, &now) {
                Ok((adopted, forgotten)) => {
                    Ok(serde_json::json!({"ok": true, "adopted": adopted, "forgotten": forgotten}))
                }
                Err(message) => Ok(serde_json::json!({"ok": false, "message": message})),
            }
        }
        "inspect" => {
            let path = body
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing path".to_string()))?;
            let repo = body.get("repo").and_then(|v| v.as_str()).map(Path::new);
            let result = ctx.inspect(Path::new(path), repo);
            Ok(serde_json::json!({"result": result}))
        }
        "prove-recreatable" => {
            let row: WorktreeRow = serde_json::from_value(
                body.get("row")
                    .cloned()
                    .ok_or_else(|| (400, "missing row".to_string()))?,
            )
            .map_err(|e| (400, format!("invalid row: {e}")))?;
            let heads: Vec<String> = body
                .get("heads")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let result = ctx.prove_recreatable(&row, &heads);
            Ok(serde_json::json!({"result": result}))
        }
        "slim" => {
            let row: WorktreeRow = serde_json::from_value(
                body.get("row")
                    .cloned()
                    .ok_or_else(|| (400, "missing row".to_string()))?,
            )
            .map_err(|e| (400, format!("invalid row: {e}")))?;
            let deps = body.get("deps").and_then(|v| v.as_bool()).unwrap_or(true);
            match ctx.slim(&row, deps, |_| true) {
                Ok((dropped, bytes)) => {
                    Ok(serde_json::json!({"ok": true, "dropped": dropped, "bytes": bytes}))
                }
                Err(message) => Ok(serde_json::json!({"ok": false, "message": message})),
            }
        }
        "reserve" => {
            let path = body
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing path".to_string()))?;
            match CheckoutReservation::acquire_external_reservation(
                &ctx.root,
                Path::new(path),
                &ctx.home,
                &ctx.machine,
                ctx.probe,
            ) {
                Ok(token) => Ok(serde_json::json!({"ok": true, "token": token})),
                Err(ReserveError::Busy(message)) => {
                    Ok(serde_json::json!({"ok": false, "reason": "in-use", "message": message}))
                }
                Err(ReserveError::Unwritable(message)) => Ok(
                    serde_json::json!({"ok": false, "reason": "reservation", "message": message}),
                ),
            }
        }
        "unreserve" => {
            let path = body
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing path".to_string()))?;
            let token = body
                .get("token")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing token".to_string()))?;
            CheckoutReservation::release_external_reservation(
                &ctx.root,
                Path::new(path),
                &ctx.home,
                &ctx.machine,
                token,
            );
            Ok(serde_json::json!({"ok": true}))
        }
        "remove-clean" => {
            let row: WorktreeRow = serde_json::from_value(
                body.get("row")
                    .cloned()
                    .ok_or_else(|| (400, "missing row".to_string()))?,
            )
            .map_err(|e| (400, format!("invalid row: {e}")))?;
            let proof_heads: Option<Vec<String>> = body
                .get("proofHeads")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let ext_token = body.get("reservationToken").and_then(|v| v.as_str());
            let res = match proof_heads {
                Some(heads) => ctx.remove_clean_with_reservation(
                    &row,
                    ext_token,
                    |_| true,
                    Some(|fresh: &WorktreeRow| ctx.prove_recreatable(fresh, &heads)),
                ),
                None => ctx.remove_clean_with_reservation(
                    &row,
                    ext_token,
                    |_| true,
                    None::<fn(&WorktreeRow) -> &'static str>,
                ),
            };
            match res {
                RemoveCleanOutcome::Removed => Ok(serde_json::json!({"status": "removed"})),
                RemoveCleanOutcome::Kept(why) => {
                    Ok(serde_json::json!({"status": "kept", "why": why}))
                }
                RemoveCleanOutcome::Skipped => Ok(serde_json::json!({"status": "skipped"})),
            }
        }
        "save-patch" => {
            let path = body
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing path".to_string()))?;
            let repo = body.get("repo").and_then(|v| v.as_str()).map(Path::new);
            let file = body
                .get("file")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400, "missing file".to_string()))?;
            let header = body.get("header").and_then(|v| v.as_str()).unwrap_or("");
            match ctx.save_work_patch(Path::new(path), repo, Path::new(file), header) {
                Ok(f) => Ok(serde_json::json!({"ok": true, "file": f})),
                Err(message) => Ok(serde_json::json!({"ok": false, "message": message})),
            }
        }
        _ => Err((404, format!("unknown worktree op {op}"))),
    }
}

/// Async Executor-only IPC route handler for `/v1/worktrees/*`.
pub async fn handle_worktree_route(
    role: crate::ipc::Role,
    method: &str,
    path: &str,
    body: serde_json::Value,
    db: Arc<EngineDb>,
    scheduler: Arc<crate::scheduler::Scheduler>,
    machine: MachineContext,
) -> Option<(u16, serde_json::Value)> {
    let op = path.strip_prefix("/v1/worktrees/")?;
    if role != crate::ipc::Role::Executor {
        return Some((
            403,
            serde_json::json!({"error": "worktree routes are executor-only"}),
        ));
    }
    if method != "POST" {
        return Some((405, serde_json::json!({"error": "method not allowed"})));
    }
    let op_owned = op.to_string();
    let home = scheduler.home_dir().to_path_buf();
    let rt = tokio::runtime::Handle::current();
    let hold_sched = scheduler.clone();
    let res = tokio::task::spawn_blocking(move || {
        let store = EngineDbWorktreeStore {
            db,
            rt,
            scheduler_hold_check: Some(Arc::new(move |tr| hold_sched.is_landing_held(tr))),
            write_priority: WritePriority::P1,
        };
        dispatch_worktree_op(&op_owned, &body, &home, &machine, &store)
    })
    .await;
    match res {
        Ok(Ok(val)) => Some((200, val)),
        Ok(Err((status, msg))) => Some((status, serde_json::json!({"error": msg}))),
        Err(err) => Some((
            500,
            serde_json::json!({"error": format!("worktree task join: {err}")}),
        )),
    }
}

// ============================================================================
// Unit & Security Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_view::spawn_git_hardened;
    use crate::liveness::machine_context_from_os;
    use std::os::unix::fs::symlink;

    fn tmp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("tr-wtpool-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&p).unwrap();
        fs::canonicalize(&p).unwrap()
    }

    fn git_ok(cwd: &Path, args: &[&str]) -> String {
        let res = spawn_git_hardened(
            cwd,
            args,
            &[
                ("GIT_AUTHOR_NAME", "Test"),
                ("GIT_AUTHOR_EMAIL", "test@example.com"),
                ("GIT_COMMITTER_NAME", "Test"),
                ("GIT_COMMITTER_EMAIL", "test@example.com"),
            ],
            15_000,
        );
        assert_eq!(
            res.code,
            0,
            "git {:?} failed in {}: {}",
            args,
            cwd.display(),
            res.stderr
        );
        res.stdout
    }

    fn init_repo(dir: &Path) -> PathBuf {
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();
        git_ok(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("README.md"), "hello\n").unwrap();
        git_ok(&repo, &["add", "README.md"]);
        git_ok(&repo, &["commit", "-m", "initial"]);
        repo
    }

    fn setup_db(dir: &Path) -> Connection {
        let db_path = dir.join("orders.db");
        let conn = open_cli_rw_db(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE runner (name TEXT PRIMARY KEY);
             INSERT INTO runner (name) VALUES ('mac');
             CREATE TABLE worktree (
               path TEXT PRIMARY KEY,
               repo TEXT NOT NULL,
               branch TEXT NOT NULL,
               runner TEXT,
               task_ref INTEGER,
               created_at TEXT NOT NULL,
               leased_at TEXT,
               released_at TEXT,
               verified INTEGER NOT NULL DEFAULT 0,
               lease_epoch TEXT,
               setup_digest TEXT
             );
             CREATE TABLE run (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               worktree TEXT,
               role TEXT NOT NULL,
               outcome TEXT,
               reason TEXT,
               parent_run INTEGER
             );
             CREATE TABLE branch_base_move (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               task_ref INTEGER NOT NULL,
               branch TEXT NOT NULL,
               from_rev TEXT NOT NULL,
               to_rev TEXT NOT NULL,
               after_run INTEGER NOT NULL,
               moved_at TEXT NOT NULL
             );
             CREATE TABLE housekeeping_cursor (
               key TEXT PRIMARY KEY,
               value TEXT NOT NULL,
               updated_at TEXT NOT NULL
             );",
        )
        .unwrap();
        conn
    }

    fn make_ctx<'a>(
        root: &Path,
        home: &Path,
        store: &'a SqliteWorktreeStore<'a>,
    ) -> PoolContext<'a> {
        PoolContext {
            root: root.to_path_buf(),
            home: home.to_path_buf(),
            machine: machine_context_from_os(Vec::new()),
            probe: native_probe(),
            store,
        }
    }

    #[test]
    fn nested_repo_under_evidence_recovers_safely_and_preserves_admin_and_siblings() {
        let base = tmp_dir("recover");
        let home = base.join("home");
        let pool = base.join("pool");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        // 1. Lease checkout for task 1 on branch feat/nested.
        let req = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/nested".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(1),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: false,
            holder_pid: None,
        };
        let first = ctx.lease(&req);
        let wt_path = match first {
            LeaseResult::Ok {
                worktree, created, ..
            } => {
                assert!(created);
                PathBuf::from(worktree.path)
            }
            LeaseResult::Err {
                reason, message, ..
            } => panic!("first lease failed: {reason}: {message}"),
        };

        // Create a SECOND sibling worktree, delete its working tree dir on disk (simulating a
        // sibling broken/unmounted checkout whose `.git/worktrees/<sibling>` holds precious state).
        let sib_req = LeaseRequest {
            branch: "feat/sibling".to_string(),
            task_ref: Some(2),
            ..req.clone()
        };
        let sib_path = match ctx.lease(&sib_req) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("sib lease failed: {reason}: {message}"),
        };
        let _ = ctx.release(&sib_path, &now_iso());
        let sib_admin_ptr = fs::read_to_string(sib_path.join(".git")).unwrap();
        let sib_admin_dir =
            PathBuf::from(sib_admin_ptr.trim().strip_prefix("gitdir:").unwrap().trim());
        assert!(sib_admin_dir.is_dir());
        // Simulate unmounted/moved sibling working tree — a repository-wide `git worktree prune` WOULD DELETE sib_admin_dir!
        fs::remove_dir_all(&sib_path).unwrap();

        // 2. Release task 1's checkout cleanly, then plant a nested git repo under `evidence/subrepo`.
        assert!(ctx.release(&wt_path, &now_iso()).is_ok());
        let nested = wt_path.join("evidence").join("subrepo");
        fs::create_dir_all(&nested).unwrap();
        git_ok(&nested, &["init", "-b", "main"]);
        fs::write(nested.join("note.txt"), "artifact\n").unwrap();

        // 3. Without `recover: true`, lease MUST fail with exact nested path diagnostic!
        let fail_no_recover = ctx.lease(&req);
        match fail_no_recover {
            LeaseResult::Err {
                reason, message, ..
            } => {
                assert_eq!(reason, "git");
                assert!(
                    message.contains("evidence/subrepo"),
                    "expected nested path in error, got: {message}"
                );
            }
            LeaseResult::Ok { .. } => panic!("expected failure without recover"),
        }

        // 4. With `recover: true`, lease MUST recover automatically via dirfd set-aside!
        let mut recover_req = req.clone();
        recover_req.recover = true;
        let recovered = ctx.lease(&recover_req);
        let aside_dir = match recovered {
            LeaseResult::Ok {
                worktree,
                created,
                set_aside,
                ..
            } => {
                assert!(created);
                assert_eq!(worktree.path, wt_path.to_string_lossy());
                PathBuf::from(set_aside.expect("setAside path must be reported"))
            }
            LeaseResult::Err {
                reason, message, ..
            } => {
                panic!("recovery lease failed: {reason}: {message}");
            }
        };

        // Verify BOTH working tree (including evidence/subrepo) AND git-admin (HEAD, index, logs) were preserved!
        assert!(aside_dir
            .join("worktree/evidence/subrepo/note.txt")
            .is_file());
        assert!(aside_dir.join("git-admin/HEAD").is_file());
        assert!(aside_dir.join("git-admin/index").is_file());
        assert!(aside_dir.join("set-aside.json").is_file());
        // Verify fresh checkout is clean and usable!
        assert!(!wt_path.join("evidence/subrepo").exists());
        assert!(wt_path.join("README.md").is_file());
        // Verify sibling checkout's admin dir in `<repo>/.git/worktrees/` is STILL INTACT (proving NO `git worktree prune`!).
        assert!(
            sib_admin_dir.is_dir(),
            "sibling admin dir was dropped — git worktree prune must NEVER run!"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_aside_refuses_when_index_has_staged_only_changes() {
        let base = tmp_dir("staged");
        let home = base.join("home");
        let pool = base.join("pool");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        let req = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/staged".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(10),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_path = match ctx.lease(&req) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };
        assert!(ctx.release(&wt_path, &now_iso()).is_ok());

        // Stage a file into index (without committing), AND add a nested repo under evidence/.
        fs::write(wt_path.join("staged.txt"), "precious staged work\n").unwrap();
        git_ok(&wt_path, &["add", "staged.txt"]);
        let nested = wt_path.join("evidence").join("bad");
        fs::create_dir_all(&nested).unwrap();
        git_ok(&nested, &["init", "-b", "main"]);

        // Recovery MUST REFUSE because index holds staged-only changes!
        match ctx.lease(&req) {
            LeaseResult::Err {
                reason, message, ..
            } => {
                assert_eq!(reason, "git");
                assert!(
                    message.contains("staged changes"),
                    "expected staged changes refusal, got: {message}"
                );
            }
            LeaseResult::Ok { .. } => {
                panic!("must refuse set-aside when index has staged-only changes")
            }
        }
        // Original checkout must still be untouched in place!
        assert!(wt_path.join("staged.txt").is_file());
        assert!(!pool.join(SET_ASIDE_DIR).exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_aside_refuses_when_reflog_holds_orphan_commit() {
        let base = tmp_dir("reflog");
        let home = base.join("home");
        let pool = base.join("pool");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        let req = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/reflog".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(11),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_path = match ctx.lease(&req) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };
        // Make a commit and reset back one commit so the commit lives ONLY in this checkout's reflog (`logs/HEAD`).
        fs::write(wt_path.join("ephemeral.txt"), "reflog only\n").unwrap();
        git_ok(&wt_path, &["add", "ephemeral.txt"]);
        git_ok(&wt_path, &["commit", "-m", "ephemeral commit"]);
        git_ok(&wt_path, &["reset", "--hard", "HEAD~1"]);
        assert!(ctx.release(&wt_path, &now_iso()).is_ok());

        // Plant nested repo under evidence/ so recover is triggered.
        let nested = wt_path.join("evidence").join("bad");
        fs::create_dir_all(&nested).unwrap();
        git_ok(&nested, &["init", "-b", "main"]);

        // Recovery MUST REFUSE because logs/HEAD holds a commit reachable only from this checkout's reflog!
        match ctx.lease(&req) {
            LeaseResult::Err {
                reason, message, ..
            } => {
                assert_eq!(reason, "git");
                assert!(
                    message.contains("reflog holds commits"),
                    "expected reflog refusal, got: {message}"
                );
            }
            LeaseResult::Ok { .. } => {
                panic!("must refuse set-aside when reflog holds orphan commit")
            }
        }
        assert!(!pool.join(SET_ASIDE_DIR).exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_aside_refuses_symlink_at_set_aside_dir_and_landing_hold() {
        let base = tmp_dir("symlink");
        let home = base.join("home");
        let pool = base.join("pool");
        let outside = base.join("outside");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        let req = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/sym".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(12),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_path = match ctx.lease(&req) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };
        assert!(ctx.release(&wt_path, &now_iso()).is_ok());

        // Plant nested repo under evidence/.
        let nested = wt_path.join("evidence").join("bad");
        fs::create_dir_all(&nested).unwrap();
        git_ok(&nested, &["init", "-b", "main"]);

        // 1. Active landing hold blocks set-aside.
        let future_ms = now_epoch_ms() + 60_000;
        conn.execute(
            "INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?1, ?2, ?3)",
            params![
                format!("{LANDING_HOLD_PREFIX}12"),
                format!("{{\"expiresMs\":{future_ms}}}"),
                now_iso()
            ],
        )
        .unwrap();
        match ctx.lease(&req) {
            LeaseResult::Err { message, .. } => {
                assert!(message.contains("landing hold"), "got: {message}");
            }
            LeaseResult::Ok { .. } => panic!("landing hold must block set-aside"),
        }
        conn.execute("DELETE FROM housekeeping_cursor", []).unwrap();

        // 2. Symlink planted at `<pool>/.set-aside` MUST be refused by O_NOFOLLOW!
        symlink(&outside, pool.join(SET_ASIDE_DIR)).unwrap();
        match ctx.lease(&req) {
            LeaseResult::Err { message, .. } => {
                assert!(
                    message.contains(".set-aside") || message.contains("cannot set aside"),
                    "got: {message}"
                );
            }
            LeaseResult::Ok { .. } => panic!("symlink .set-aside must be refused"),
        }
        assert!(fs::read_dir(&outside).unwrap().next().is_none());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_aside_refuses_detached_head_and_worktree_local_refs() {
        let base = tmp_dir("detached");
        let home = base.join("home");
        let pool = base.join("pool");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        let req = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/det".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(13),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_path = match ctx.lease(&req) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };

        // 1. Add a worktree-local ref (`refs/worktree/keep`), release, plant nested repo.
        git_ok(&wt_path, &["update-ref", "refs/worktree/keep", "HEAD"]);
        assert!(ctx.release(&wt_path, &now_iso()).is_ok());
        let nested = wt_path.join("evidence").join("bad");
        fs::create_dir_all(&nested).unwrap();
        git_ok(&nested, &["init", "-b", "main"]);

        match ctx.lease(&req) {
            LeaseResult::Err { message, .. } => {
                assert!(message.contains("worktree-local refs"), "got: {message}");
            }
            LeaseResult::Ok { .. } => panic!("must refuse set-aside when refs/worktree exists"),
        }
        // Remove the worktree-local ref and detach HEAD instead -> must STILL refuse!
        let _ = fs::remove_dir_all(&nested);
        git_ok(&wt_path, &["update-ref", "-d", "refs/worktree/keep"]);
        git_ok(&wt_path, &["checkout", "--detach", "HEAD"]);
        fs::create_dir_all(&nested).unwrap();
        git_ok(&nested, &["init", "-b", "main"]);

        match ctx.lease(&req) {
            LeaseResult::Err { message, .. } => {
                assert!(message.contains("detached"), "got: {message}");
            }
            LeaseResult::Ok { .. } => panic!("must refuse set-aside when HEAD is detached"),
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_aside_rolls_back_replacement_dir_when_worktree_swapped_before_rename() {
        let base = tmp_dir("swap-wt");
        let home = base.join("home");
        let pool = base.join("pool");
        let parked = base.join("parked-orig");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        let req = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/swap-wt".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(21),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_path = match ctx.lease(&req) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };
        assert!(ctx.release(&wt_path, &now_iso()).is_ok());

        let parked_clone = parked.clone();
        let swap = move |target: &Path| {
            fs::rename(target, &parked_clone).unwrap();
            fs::create_dir_all(target).unwrap();
            fs::write(target.join("replacement.txt"), "do not move me\n").unwrap();
        };
        let hooks = SetAsideTestHooks {
            before_worktree_rename: Some(&swap),
            ..Default::default()
        };
        let res = ctx.set_aside_broken_checkout_with_hooks(&req, &wt_path, 21, "test swap", &hooks);
        assert!(res.is_err(), "swapped checkout must refuse set-aside");
        assert!(
            wt_path.join("replacement.txt").is_file(),
            "replacement directory must be restored in place, not left moved into .set-aside"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_aside_exdev_never_deletes_replacement_admin_registration_or_updated_index() {
        let base = tmp_dir("exdev-race");
        let home = base.join("home");
        let pool = base.join("pool");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        // Case A: replacement registration placed at `<repo>/.git/worktrees/<wt_name>` after copy MUST survive.
        let req_a = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/exdev-replace".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(22),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_a = match ctx.lease(&req_a) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };
        assert!(ctx.release(&wt_a, &now_iso()).is_ok());

        let admin_a_ptr = fs::read_to_string(wt_a.join(".git")).unwrap();
        let admin_a_path =
            PathBuf::from(admin_a_ptr.trim().strip_prefix("gitdir:").unwrap().trim());
        let parked_admin = base.join("parked-admin");
        let parked_admin_c = parked_admin.clone();
        let plant_replacement = move |live_admin_path: &Path, _pinned: &DirFd| {
            if live_admin_path.exists() {
                fs::rename(live_admin_path, &parked_admin_c).unwrap();
            }
            fs::create_dir_all(live_admin_path).unwrap();
            fs::write(live_admin_path.join("replacement-marker"), "new reg\n").unwrap();
        };
        let hooks_a = SetAsideTestHooks {
            force_admin_exdev: true,
            after_exdev_copy: Some(&plant_replacement),
            ..Default::default()
        };
        let _ =
            ctx.set_aside_broken_checkout_with_hooks(&req_a, &wt_a, 22, "exdev replace", &hooks_a);
        assert!(
            admin_a_path.join("replacement-marker").is_file(),
            "EXDEV cleanup must NEVER delete a replacement registration at .git/worktrees/<wt_name>"
        );

        // Case B: index updated in the pinned admin dir AFTER copy MUST NOT be deleted and MUST fail closed.
        let req_b = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/exdev-index".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(23),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_b = match ctx.lease(&req_b) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };
        assert!(ctx.release(&wt_b, &now_iso()).is_ok());
        let admin_b_ptr = fs::read_to_string(wt_b.join(".git")).unwrap();
        let admin_b_path =
            PathBuf::from(admin_b_ptr.trim().strip_prefix("gitdir:").unwrap().trim());

        let mutate_index = |_live_admin_path: &Path, pinned: &DirFd| {
            pinned
                .atomic_write_file("index", b"UPDATED-POST-COPY-INDEX", 0o600 as libc::mode_t)
                .unwrap();
        };
        let hooks_b = SetAsideTestHooks {
            force_admin_exdev: true,
            after_exdev_copy: Some(&mutate_index),
            ..Default::default()
        };
        let res_b =
            ctx.set_aside_broken_checkout_with_hooks(&req_b, &wt_b, 23, "exdev index", &hooks_b);
        assert!(
            res_b.is_err(),
            "EXDEV set-aside must fail closed when index changes after copy"
        );
        assert_eq!(
            fs::read(admin_b_path.join("index")).unwrap(),
            b"UPDATED-POST-COPY-INDEX",
            "updated uncopied index must be preserved and restored, never deleted"
        );
        assert!(
            wt_b.is_dir(),
            "worktree must be rolled back when EXDEV post-copy verification fails"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_aside_same_volume_refuses_and_rolls_back_if_index_modified_before_admin_move() {
        let base = tmp_dir("late-index");
        let home = base.join("home");
        let pool = base.join("pool");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        let req = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/late-index".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(24),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_path = match ctx.lease(&req) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };
        assert!(ctx.release(&wt_path, &now_iso()).is_ok());

        let admin_ptr = fs::read_to_string(wt_path.join(".git")).unwrap();
        let admin_path = PathBuf::from(admin_ptr.trim().strip_prefix("gitdir:").unwrap().trim());

        // Simulate an uncopied/late index write (or locked marker / staged change) right before admin rename.
        let stage_late = |live_admin: &Path| {
            fs::write(live_admin.join("MERGE_HEAD"), "deadbeef\n").unwrap();
        };
        let hooks = SetAsideTestHooks {
            before_admin_rename: Some(&stage_late),
            ..Default::default()
        };
        let res =
            ctx.set_aside_broken_checkout_with_hooks(&req, &wt_path, 24, "late index", &hooks);
        assert!(
            res.is_err(),
            "post-move re-verification must refuse when admin dir gained git state before move"
        );
        assert!(
            admin_path.join("MERGE_HEAD").is_file(),
            "admin dir with late git state must be rolled back intact"
        );
        assert!(
            wt_path.is_dir(),
            "worktree must be rolled back intact when post-move verification refuses"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_aside_rolls_back_replacement_admin_dir_when_swapped_before_rename() {
        let base = tmp_dir("swap-admin");
        let home = base.join("home");
        let pool = base.join("pool");
        let parked = base.join("parked-admin");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        let req = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/swap-admin".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(25),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_path = match ctx.lease(&req) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };
        assert!(ctx.release(&wt_path, &now_iso()).is_ok());

        let admin_ptr = fs::read_to_string(wt_path.join(".git")).unwrap();
        let admin_path = PathBuf::from(admin_ptr.trim().strip_prefix("gitdir:").unwrap().trim());
        let parked_c = parked.clone();
        let swap_admin = move |live_admin: &Path| {
            fs::rename(live_admin, &parked_c).unwrap();
            fs::create_dir_all(live_admin).unwrap();
            fs::write(live_admin.join("replacement-admin.txt"), "keep me\n").unwrap();
        };
        let hooks = SetAsideTestHooks {
            before_admin_rename: Some(&swap_admin),
            ..Default::default()
        };
        let res =
            ctx.set_aside_broken_checkout_with_hooks(&req, &wt_path, 25, "swap admin", &hooks);
        assert!(res.is_err(), "swapped admin dir must fail set-aside");
        assert!(
            admin_path.join("replacement-admin.txt").is_file(),
            "replacement admin dir must be rolled back in place"
        );
        assert!(
            wt_path.is_dir(),
            "worktree must also be rolled back when admin dir inode mismatches"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_aside_exdev_partial_source_unlink_keeps_destination_copy_and_source() {
        let base = tmp_dir("exdev-partial-unlink");
        let home = base.join("home");
        let pool = base.join("pool");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&pool).unwrap();
        let repo = init_repo(&base);
        let conn = setup_db(&base);
        let store = SqliteWorktreeStore { conn: &conn };
        let ctx = make_ctx(&pool, &home, &store);

        let req = LeaseRequest {
            repo: repo.to_string_lossy().into_owned(),
            branch: "feat/exdev-partial".to_string(),
            runner: "mac".to_string(),
            task_ref: Some(26),
            now: now_iso(),
            base: Some("main".to_string()),
            reclaim: None,
            reuse_branch: false,
            fresh_base: None,
            recover: true,
            holder_pid: None,
        };
        let wt_path = match ctx.lease(&req) {
            LeaseResult::Ok { worktree, .. } => PathBuf::from(worktree.path),
            LeaseResult::Err {
                reason, message, ..
            } => panic!("lease failed: {reason}: {message}"),
        };
        assert!(ctx.release(&wt_path, &now_iso()).is_ok());

        let admin_ptr = fs::read_to_string(wt_path.join(".git")).unwrap();
        let admin_path = PathBuf::from(admin_ptr.trim().strip_prefix("gitdir:").unwrap().trim());
        let orig_head = fs::read(admin_path.join("HEAD")).unwrap();
        let orig_index = fs::read(admin_path.join("index")).unwrap();
        // Ensure a subdirectory (`logs/HEAD`) exists in the admin dir and becomes non-writable
        // after copy: pre-unlink read-only verification succeeds, earlier files (`HEAD`/`index`)
        // unlink, and unlinking inside `logs/` fails with EACCES.
        assert!(admin_path.join("logs").join("HEAD").is_file());

        let make_logs_readonly = |_live_admin_path: &Path, pinned: &DirFd| {
            use std::os::unix::io::AsRawFd;
            let logs_fd = pinned.openat_dir("logs").unwrap();
            let rc = unsafe { libc::fchmod(logs_fd.as_raw_fd(), 0o500 as libc::mode_t) };
            assert_eq!(rc, 0, "fchmod 0500 on detached logs dir must succeed");
        };
        let hooks = SetAsideTestHooks {
            force_admin_exdev: true,
            after_exdev_copy: Some(&make_logs_readonly),
            ..Default::default()
        };
        let res = ctx.set_aside_broken_checkout_with_hooks(
            &req,
            &wt_path,
            26,
            "exdev partial unlink",
            &hooks,
        );
        // Restore writable perms before assertions/cleanup so cleanup never leaks temp files.
        let restore_perms = |dir: &Path| {
            if let Ok(rd) = fs::read_dir(dir) {
                for ent in rd.flatten() {
                    let p = ent.path();
                    if p.is_dir() {
                        let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o700));
                        let sub_logs = p.join("git-admin").join("logs");
                        if sub_logs.exists() {
                            let _ =
                                fs::set_permissions(&sub_logs, fs::Permissions::from_mode(0o700));
                        }
                    }
                }
            }
        };
        let _ = fs::set_permissions(admin_path.join("logs"), fs::Permissions::from_mode(0o700));
        restore_perms(&repo.join(".git"));

        let err = res.expect_err("partial source unlink must fail closed and report");

        // Find the preserved destination copy under `<pool>/.set-aside/<project>/<entry>/git-admin`.
        let aside_proj = pool
            .join(SET_ASIDE_DIR)
            .join(wt_path.parent().unwrap().file_name().unwrap());
        let mut preserved_dst_admins = Vec::new();
        if let Ok(rd) = fs::read_dir(&aside_proj) {
            for ent in rd.flatten() {
                let candidate = ent.path().join("git-admin");
                if candidate.is_dir() {
                    preserved_dst_admins.push(candidate);
                }
            }
        }
        assert_eq!(
            preserved_dst_admins.len(),
            1,
            "complete destination git-admin copy MUST be preserved on partial source-unlink failure; err={err}"
        );
        let dst_admin = &preserved_dst_admins[0];
        assert_eq!(
            fs::read(dst_admin.join("HEAD")).unwrap(),
            orig_head,
            "destination copy must keep HEAD intact"
        );
        assert_eq!(
            fs::read(dst_admin.join("index")).unwrap(),
            orig_index,
            "destination copy must keep index intact"
        );

        // Source must be kept in its retire dir (NOT restored half-emptied into .git/worktrees/<wt_name>).
        assert!(
            !admin_path.exists(),
            "partially emptied source must NOT be restored to .git/worktrees/<wt_name>"
        );
        let retained_retire: Vec<PathBuf> = fs::read_dir(repo.join(".git"))
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|n| n.starts_with(".toolroll-retire-"))
            })
            .collect();
        assert_eq!(
            retained_retire.len(),
            1,
            "retained source retire dir must remain for operator inspection"
        );
        assert!(
            retained_retire[0]
                .join("git-admin")
                .join("logs")
                .join("HEAD")
                .is_file(),
            "unremoved source files must remain in retained retire dir"
        );
        assert!(
            err.contains(&dst_admin.to_string_lossy().into_owned())
                && err.contains(&retained_retire[0].to_string_lossy().into_owned()),
            "error must report both preserved destination and retained source paths; got: {err}"
        );

        let _ = fs::remove_dir_all(&base);
    }
}

#[cfg(test)]
type ExdevCopyHook<'a> = &'a dyn Fn(&Path, &DirFd);

#[cfg(test)]
#[derive(Default)]
struct SetAsideTestHooks<'a> {
    before_worktree_rename: Option<&'a dyn Fn(&Path)>,
    before_admin_rename: Option<&'a dyn Fn(&Path)>,
    force_admin_exdev: bool,
    after_exdev_copy: Option<ExdevCopyHook<'a>>,
}
