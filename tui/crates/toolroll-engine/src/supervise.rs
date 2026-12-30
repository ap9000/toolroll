//! Engine-side detached run-host supervision actor (`kqueue`/`inotify` hints + native `libproc`/`/proc`).
//!
//! Invariants:
//! - Watch notifications coalesce into `WatchDirty` hints; a periodic backstop reconciles the root
//!   and re-arms stale/missing watches.
//! - One pointer scan (`scan_run_host_ids`) and one host classification path (`reconcile_run`).
//! - Event application (`engine_event`) and cursor (`housekeeping_cursor`, keyed by launch identity
//!   and host seq) commit atomically in one `BEGIN IMMEDIATE` transaction; a DB error never advances
//!   the cursor or publishes terminal state; terminal closeout recovers gaps from offset 0.
//! - Proof routes accept IDs only (`deny_unknown_fields`), read facts + verification keys strictly
//!   from engine-owned DB/state, and revalidate under a `BEGIN IMMEDIATE` claim/takeover boundary.
//! - Console reads return status summaries only (never raw stdout/stderr).

use crate::db::{EngineDb, WritePriority};
use crate::ipc::{Role, RoleEvent};
use crate::liveness::{
    check_worktree_occupancy, now_iso_utc, parse_iso_timestamp_ms, prove_run_absent,
    AbsenceBlocker, AbsenceEvidence, AbsenceProof, DurableLaunchPhase, HostAbsenceState,
    MachineContext, ProcessProbe, RunAbsenceInput, RunAbsenceMode, RunProcessWitness,
    WorktreeAbsenceInput, WorktreeOccupancy,
};
use crate::metrics::EngineMetrics;
use crate::runhost_watch::{
    confirm_no_host_pointer, inspect_run_host, inspect_run_host_in, read_bound_exit_for_run,
    recorded_holder_proved_gone, scan_run_host_ids, sha256_hex, write_run_host_stop_verified,
    HolderGoneProof, InspectedRunHost, LaunchBinding, PrivateDir, RunHostEventLine,
    RunHostExitRecord, RunHostRecord, RunHostWatcher, RunnerHolder, StopMode, StorageError,
    WatchDirty, WatchHandle, WatchReceiver, WatchTarget, RUNNER_PROCESS_DIR, RUN_HOSTS_DIR,
};
use rusqlite::{Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc, oneshot, watch, Notify};

pub const DEFAULT_SAFETY_LIVENESS_INTERVAL: Duration = Duration::from_secs(2);
pub const DEFAULT_ABSENCE_GRACE: Duration = Duration::from_secs(30);
pub const DEFAULT_STORAGE_ERROR_WINDOW: Duration = Duration::from_secs(30);
pub const DEFAULT_EVENT_GAP_GRACE: Duration = Duration::from_secs(2);

static NEXT_ENGINE_INSTANCE_ID: AtomicU64 = AtomicU64::new(1);

/// Engine-owned live direct-child registry per run; `None` in `SupervisorConfig` fails closed.
#[derive(Debug, Default)]
pub struct OwnedSubprocessRegistry(Mutex<HashMap<i64, usize>>);

pub struct OwnedSubprocessGuard(Arc<OwnedSubprocessRegistry>, i64);

impl Drop for OwnedSubprocessGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = self.0 .0.lock() {
            if let Some(n) = g.get_mut(&self.1) {
                *n = n.saturating_sub(1);
                if *n == 0 {
                    g.remove(&self.1);
                }
            }
        }
    }
}

impl OwnedSubprocessRegistry {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn track(self: &Arc<Self>, run_id: i64) -> OwnedSubprocessGuard {
        if let Ok(mut g) = self.0.lock() {
            *g.entry(run_id).or_insert(0) += 1;
        }
        OwnedSubprocessGuard(self.clone(), run_id)
    }

    pub fn count_for_runs(&self, run_ids: &[i64]) -> Option<usize> {
        let g = self.0.lock().ok()?;
        Some(run_ids.iter().filter_map(|id| g.get(id)).sum())
    }
}

#[derive(Debug, Clone)]
pub struct SupervisorConfig {
    pub state_dir: PathBuf,
    pub machine: MachineContext,
    pub safety_liveness_interval: Duration,
    pub absence_grace: Duration,
    pub storage_error_window: Duration,
    pub event_gap_grace: Duration,
    pub owned_subprocesses: Option<Arc<OwnedSubprocessRegistry>>,
}

impl SupervisorConfig {
    pub fn new(state_dir: PathBuf, machine: MachineContext) -> Self {
        Self {
            state_dir,
            machine,
            safety_liveness_interval: DEFAULT_SAFETY_LIVENESS_INTERVAL,
            absence_grace: DEFAULT_ABSENCE_GRACE,
            storage_error_window: DEFAULT_STORAGE_ERROR_WINDOW,
            event_gap_grace: DEFAULT_EVENT_GAP_GRACE,
            owned_subprocesses: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SupervisedStatus {
    Alive,
    Exited,
    Crashed,
    UnsupportedVersion,
    StorageError,
    HandedOff,
}

impl SupervisedStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            SupervisedStatus::Exited | SupervisedStatus::Crashed | SupervisedStatus::HandedOff
        )
    }
}

/// Safe status-only exit summary (never includes stdout/stderr).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExitSummary {
    pub code: i32,
    pub timed_out: bool,
    pub not_found: bool,
    pub stopped: bool,
    pub stopped_by_plane: bool,
    pub last_seq: u64,
    pub finished_at: String,
    pub has_error: bool,
}

impl From<&RunHostExitRecord> for ExitSummary {
    fn from(e: &RunHostExitRecord) -> Self {
        Self {
            code: e.code,
            timed_out: e.timed_out,
            not_found: e.not_found,
            stopped: e.stopped,
            stopped_by_plane: e.stopped_by_plane,
            last_seq: e.last_seq,
            finished_at: e.finished_at.clone(),
            has_error: e.error.is_some(),
        }
    }
}

/// Explicit unrecoverable event-sequence gap recorded when terminal closeout commits past grace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventGap {
    pub committed_seq: u64,
    pub exit_last_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedRunSummary {
    pub run_id: i64,
    pub task_ref: i64,
    pub task_id: String,
    pub role: String,
    pub provider: String,
    pub pid: u32,
    pub started: String,
    pub spec_digest: String,
    pub last_seq: u64,
    #[serde(default)]
    pub applied_seq: u64,
    pub status: SupervisedStatus,
    pub stop_requested: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<ExitSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_gap: Option<EventGap>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_gone: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Engine-owned durable launch state in `housekeeping_cursor` (`run_launch:<run_id>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableLaunchRecord {
    pub phase: DurableLaunchPhase,
    #[serde(default)]
    pub host_dir_name: Option<String>,
    #[serde(default)]
    pub spec_digest: Option<String>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub started: Option<String>,
}

impl DurableLaunchRecord {
    pub fn require_binding(&self) -> Result<LaunchBinding, String> {
        if self.phase != DurableLaunchPhase::HostLaunchStarted {
            return Err(format!("launch phase {:?} has no bound host", self.phase));
        }
        let (Some(host_dir_name), Some(spec_digest), Some(pid), Some(started)) = (
            self.host_dir_name.as_ref(),
            self.spec_digest.as_ref(),
            self.pid,
            self.started.as_ref(),
        ) else {
            return Err("incomplete durable launch binding".to_string());
        };
        let binding = LaunchBinding {
            host_dir_name: host_dir_name.clone(),
            spec_digest: spec_digest.clone(),
            pid,
            started: started.clone(),
        };
        if !binding.is_valid() {
            return Err("invalid durable launch binding".to_string());
        }
        Ok(binding)
    }

    pub fn is_clean_before_spawn(&self) -> bool {
        self.phase == DurableLaunchPhase::BeforeHostSpawn
            && self.host_dir_name.is_none()
            && self.spec_digest.is_none()
            && self.pid.is_none()
            && self.started.is_none()
    }
}

fn read_cursor_json<T: for<'de> Deserialize<'de>>(
    conn: &Connection,
    key: &str,
) -> Result<Option<T>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM housekeeping_cursor WHERE key = ?1",
            [key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("read {key}: {e}"))?;
    raw.map(|s| serde_json::from_str(&s).map_err(|e| format!("parse {key}: {e}")))
        .transpose()
}

fn upsert_cursor_json<T: Serialize>(
    txn: &Transaction<'_>,
    key: &str,
    val: &T,
    now: &str,
) -> Result<(), String> {
    let s = serde_json::to_string(val).map_err(|e| format!("serialize {key}: {e}"))?;
    txn.execute(
        "INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        rusqlite::params![key, s, now],
    )
    .map_err(|e| format!("upsert {key}: {e}"))?;
    Ok(())
}

pub fn record_durable_launch(
    txn: &Transaction<'_>,
    run_id: i64,
    rec: &DurableLaunchRecord,
) -> Result<(), String> {
    upsert_cursor_json(txn, &format!("run_launch:{run_id}"), rec, &now_iso_utc())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedCursor {
    host_seq: u64,
    #[serde(default)]
    applied_seq: u64,
    engine_event_seq: Option<i64>,
    terminal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event_gap: Option<EventGap>,
}

pub fn launch_cursor_key_from_binding(run_id: i64, b: &LaunchBinding) -> String {
    let h = sha256_hex(format!("{}:{}:{}:{}", run_id, b.pid, b.started, b.spec_digest).as_bytes());
    format!("run_host_cursor:{}:{}", run_id, &h[..24])
}

pub fn launch_cursor_key(r: &RunHostRecord) -> String {
    let h =
        sha256_hex(format!("{}:{}:{}:{}", r.run_id, r.pid, r.started, r.spec_digest).as_bytes());
    format!("run_host_cursor:{}:{}", r.run_id, &h[..24])
}

fn insert_engine_event_tx(
    txn: &Transaction<'_>,
    kind: &str,
    task_ref: Option<i64>,
    run_id: Option<i64>,
    payload: &Value,
    created_at: &str,
) -> Result<i64, String> {
    let s = serde_json::to_string(payload).map_err(|e| format!("serialize payload: {e}"))?;
    txn.execute(
        "INSERT INTO engine_event (kind, repo, task_ref, run_id, payload_json, created_at)
         VALUES (?1, NULL, ?2, ?3, ?4, ?5)",
        rusqlite::params![kind, task_ref, run_id, s, created_at],
    )
    .map_err(|e| format!("insert engine_event: {e}"))?;
    Ok(txn.last_insert_rowid())
}

const CONSOLE_SUMMARY_KINDS: &[&str] = &[
    "run_host.adopted",
    "run_host.exited",
    "run_host.crashed",
    "run_host.unsupported_version",
    "run_host.storage_error",
    "run_host.stop_requested",
    "run_host.handed_off",
];

const REPLAY_BATCH_LIMIT: usize = 512;

/// Filter and project an event for `role`. Console receives only allowlisted lifecycle summaries
/// (never `run_host.event`, raw stdout/stderr, provider payloads, or raw error strings).
pub fn filter_role_event(role: Role, seq: i64, kind: &str, payload: &Value) -> Option<RoleEvent> {
    if role == Role::Executor {
        let mut p = payload.clone();
        if let Some(o) = p.as_object_mut() {
            o.entry("engineEventSeq").or_insert_with(|| json!(seq));
        }
        return Some(RoleEvent {
            event: kind.to_string(),
            payload: p,
        });
    }
    if !CONSOLE_SUMMARY_KINDS.contains(&kind) {
        return None;
    }
    let mut out = serde_json::Map::from_iter([("engineEventSeq".to_string(), json!(seq))]);
    for k in [
        "runId", "taskRef", "taskId", "role", "provider", "lastSeq", "mode",
    ] {
        if let Some(v) = payload.get(k).filter(|v| match k {
            "runId" | "taskRef" | "lastSeq" => v.is_u64(),
            _ => v.is_string(),
        }) {
            out.insert(k.to_string(), v.clone());
        }
    }
    if kind == "run_host.exited" {
        if let Some(ex) = payload.get("exit") {
            let flag = |k| ex.get(k).and_then(Value::as_bool).unwrap_or(false);
            out.insert(
                "exit".to_string(),
                json!({
                    "code": ex.get("code").and_then(Value::as_i64),
                    "timedOut": flag("timedOut"),
                    "notFound": flag("notFound"),
                    "stopped": flag("stopped"),
                    "stoppedByPlane": flag("stoppedByPlane"),
                    "lastSeq": ex.get("lastSeq").and_then(Value::as_u64).unwrap_or(0),
                    "finishedAt": ex.get("finishedAt").and_then(Value::as_str).unwrap_or(""),
                    "hasError": ex.get("error").is_some_and(|v| !v.is_null()),
                }),
            );
        }
        if let Some(gap) = payload.get("eventGap") {
            if let (Some(c), Some(e)) = (
                gap.get("committedSeq").and_then(Value::as_u64),
                gap.get("exitLastSeq").and_then(Value::as_u64),
            ) {
                out.insert(
                    "eventGap".to_string(),
                    json!({ "committedSeq": c, "exitLastSeq": e }),
                );
            }
        }
    }
    Some(RoleEvent {
        event: kind.to_string(),
        payload: Value::Object(out),
    })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SupervisionEvent {
    pub seq: i64,
    pub kind: String,
    pub run_id: Option<i64>,
    pub payload: Value,
}

struct SharedCtx {
    instance_id: String,
    config: SupervisorConfig,
    db: Arc<EngineDb>,
    metrics: Arc<EngineMetrics>,
    probe: Arc<dyn ProcessProbe>,
    event_tx: broadcast::Sender<SupervisionEvent>,
    replay_notify: Arc<Notify>,
    replay_gen: Arc<AtomicU64>,
    summaries: Mutex<HashMap<i64, TrackedRunSummary>>,
    stop_requested: Mutex<HashSet<i64>>,
    #[cfg(test)]
    reconcile_count: AtomicU64,
}

impl SharedCtx {
    fn wake_subscribers(&self) {
        self.replay_gen.fetch_add(1, Ordering::Release);
        self.replay_notify.notify_waiters();
    }
    fn list_runs(&self) -> Vec<TrackedRunSummary> {
        let mut out: Vec<_> = self
            .summaries
            .lock()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default();
        out.sort_by_key(|r| r.run_id);
        out
    }

    fn sync_summary(&self, s: &mut TrackedRunSummary) {
        if self
            .stop_requested
            .lock()
            .is_ok_and(|m| m.contains(&s.run_id))
        {
            s.stop_requested = true;
        }
        if let Ok(mut g) = self.summaries.lock() {
            g.insert(s.run_id, s.clone());
        }
    }

    async fn load_cursor<T: for<'de> Deserialize<'de> + Send + 'static>(
        &self,
        key: String,
    ) -> Result<Option<T>, String> {
        self.db
            .read(Duration::from_secs(2), false, move |conn| {
                read_cursor_json(conn, &key)
            })
            .await
    }

    async fn load_launch_binding(&self, run_id: i64) -> Result<LaunchBinding, String> {
        let Some(rec) = self
            .load_cursor::<DurableLaunchRecord>(format!("run_launch:{run_id}"))
            .await?
        else {
            return Err(format!("missing durable launch record for run #{run_id}"));
        };
        rec.require_binding()
    }

    async fn emit_event(
        &self,
        kind: &str,
        task_ref: Option<i64>,
        run_id: Option<i64>,
        payload: Value,
    ) -> Result<(), String> {
        let (k, p, now) = (kind.to_string(), payload.clone(), now_iso_utc());
        let seq = self
            .db
            .write_immediate(WritePriority::P1, move |txn| {
                insert_engine_event_tx(txn, &k, task_ref, run_id, &p, &now)
            })
            .await?;
        let _ = self.event_tx.send(SupervisionEvent {
            seq,
            kind: kind.to_string(),
            run_id,
            payload,
        });
        Ok(())
    }
}

struct WatchedPath {
    handle: WatchHandle,
    dev_ino: (u64, u64),
}

fn path_dev_ino(path: &Path) -> Option<(u64, u64)> {
    let m = std::fs::symlink_metadata(path).ok()?;
    (!m.file_type().is_symlink()).then(|| (m.dev(), m.ino()))
}

fn ensure_watch(
    watcher: &RunHostWatcher,
    slot: &mut Option<WatchedPath>,
    path: Option<&Path>,
    target: WatchTarget,
    force: bool,
) {
    let Some((p, id)) = path.and_then(|p| Some((p, path_dev_ino(p)?))) else {
        if let Some(old) = slot.take() {
            watcher.unwatch(old.handle);
        }
        return;
    };
    if !force && slot.as_ref().is_some_and(|w| w.dev_ino == id) {
        return;
    }
    if let Some(old) = slot.take() {
        watcher.unwatch(old.handle);
    }
    if let Ok(handle) = watcher.watch_path(p.to_path_buf(), target) {
        *slot = Some(WatchedPath {
            handle,
            dev_ino: id,
        });
    }
}

struct TrackedRun {
    record: RunHostRecord,
    host_dir_name: String,
    launch_key: String,
    byte_offset: u64,
    gap_first_seen: Option<Instant>,
    summary: TrackedRunSummary,
    dir_watch: Option<WatchedPath>,
    events_watch: Option<WatchedPath>,
    pid_watched: bool,
}

impl TrackedRun {
    fn new(
        record: RunHostRecord,
        host_dir_name: String,
        launch_key: String,
        last_seq: u64,
    ) -> Self {
        let summary = TrackedRunSummary {
            run_id: record.run_id,
            task_ref: record.task_ref,
            task_id: record.task_id.clone(),
            role: record.role.clone(),
            provider: record.provider.clone(),
            pid: record.pid,
            started: record.started.clone(),
            spec_digest: record.spec_digest.clone(),
            last_seq,
            applied_seq: 0,
            status: SupervisedStatus::Alive,
            stop_requested: false,
            exit: None,
            event_gap: None,
            host_gone: None,
            detail: None,
        };
        Self {
            record,
            host_dir_name,
            launch_key,
            byte_offset: 0,
            gap_first_seen: None,
            summary,
            dir_watch: None,
            events_watch: None,
            pid_watched: false,
        }
    }

    fn ensure_watches(&mut self, watcher: &RunHostWatcher, root: &Path, force: bool) {
        let hp = root.join(&self.host_dir_name);
        let ep = hp.join("events.jsonl");
        for (slot, p) in [(&mut self.dir_watch, hp), (&mut self.events_watch, ep)] {
            ensure_watch(watcher, slot, Some(&p), WatchTarget::RunHosts, force);
        }
    }

    fn ensure_pid_watch(&mut self, watcher: &RunHostWatcher) {
        if !self.pid_watched {
            self.pid_watched = watcher.watch_pid(self.record.pid).is_ok();
        }
    }

    fn unwatch(&mut self, watcher: &RunHostWatcher) {
        for slot in [&mut self.dir_watch, &mut self.events_watch] {
            if let Some(w) = slot.take() {
                watcher.unwatch(w.handle);
            }
        }
        if std::mem::take(&mut self.pid_watched) {
            watcher.unwatch_pid(self.record.pid);
        }
    }

    fn transition(
        &mut self,
        watcher: &RunHostWatcher,
        ctx: &SharedCtx,
        status: SupervisedStatus,
        exit: Option<ExitSummary>,
        detail: Option<String>,
    ) {
        self.unwatch(watcher);
        self.summary.status = status;
        self.summary.exit = exit;
        if status != SupervisedStatus::UnsupportedVersion {
            self.summary.host_gone = None;
        }
        self.summary.detail = detail;
        ctx.sync_summary(&mut self.summary);
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffRequest {
    #[serde(default)]
    pub run_id: Option<i64>,
    #[serde(default)]
    pub launch_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandedOffLaunch {
    pub run_id: i64,
    pub launch_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffResult {
    pub handed_off: Vec<i64>,
    pub handed_off_launches: Vec<HandedOffLaunch>,
}

#[derive(Serialize)]
struct ReconcileReport {
    runs: Vec<TrackedRunSummary>,
    failed: Vec<ReconcileFailure>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReconcileFailure {
    run_id: Option<i64>,
    reason: String,
    transient: bool,
}

enum SupervisorCmd {
    Reconcile {
        requested: Option<i64>,
        reply: oneshot::Sender<Result<ReconcileReport, String>>,
    },
    Handoff {
        req: HandoffRequest,
        reply: oneshot::Sender<Result<HandoffResult, (u16, String)>>,
    },
}

#[derive(Clone)]
pub struct SupervisionHandle {
    ctx: Arc<SharedCtx>,
    cmd_tx: mpsc::Sender<SupervisorCmd>,
    stop_tx: watch::Sender<bool>,
}

async fn replay_events_after(
    db: &Arc<EngineDb>,
    role: Role,
    after: i64,
) -> Result<(Vec<(i64, RoleEvent)>, i64, usize), String> {
    let is_exec = i64::from(role == Role::Executor);
    db.read(Duration::from_secs(5), false, move |conn| {
        let mut stmt = conn
            .prepare(
                "SELECT seq, kind,
                        CASE WHEN ?2 = 1 OR kind IN (
                          'run_host.adopted','run_host.exited','run_host.crashed',
                          'run_host.unsupported_version','run_host.storage_error',
                          'run_host.stop_requested','run_host.handed_off'
                        ) THEN payload_json ELSE NULL END
                 FROM engine_event WHERE seq > ?1 ORDER BY seq ASC LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                rusqlite::params![after, is_exec, REPLAY_BATCH_LIMIT as i64],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        let mut high_water = after;
        let mut scanned = 0usize;
        for row in rows {
            let (seq, kind, payload_opt) = row.map_err(|e| e.to_string())?;
            scanned += 1;
            high_water = high_water.max(seq);
            if let Some(s) = payload_opt {
                let payload = serde_json::from_str::<Value>(&s).unwrap_or_else(|_| json!({}));
                if let Some(rev) = filter_role_event(role, seq, &kind, &payload) {
                    out.push((seq, rev));
                }
            }
        }
        Ok((out, high_water, scanned))
    })
    .await
}

async fn max_engine_event_seq(db: &Arc<EngineDb>) -> Result<i64, String> {
    db.read(Duration::from_secs(2), false, |conn| {
        conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM engine_event", [], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())
    })
    .await
}

async fn send_or_stop(
    tx: &mpsc::Sender<RoleEvent>,
    stop: &mut watch::Receiver<bool>,
    rev: RoleEvent,
) -> bool {
    loop {
        tokio::select! {
            _ = stop.changed() => { if *stop.borrow() { return false; } }
            res = tx.reserve() => return res.map(|p| p.send(rev)).is_ok(),
        }
    }
}

impl SupervisionHandle {
    pub fn subscribe(&self) -> broadcast::Receiver<SupervisionEvent> {
        self.ctx.event_tx.subscribe()
    }

    /// Stream role-filtered `RoleEvent`s starting after `after_seq`.
    /// Replays from SQLite on attach (incl. startup), on broadcast lag, on seq gaps, on
    /// cross-engine wake notifications, and on periodic durable-state checks so commits by
    /// another engine process are always observed from SQLite.
    pub fn subscribe_role_events(&self, role: Role, after_seq: i64) -> mpsc::Receiver<RoleEvent> {
        let (mut rx, mut stop, db, replay_notify, replay_gen, instance_id) = (
            self.ctx.event_tx.subscribe(),
            self.stop_tx.subscribe(),
            self.ctx.db.clone(),
            self.ctx.replay_notify.clone(),
            self.ctx.replay_gen.clone(),
            self.ctx.instance_id.clone(),
        );
        let should_forward = move |rev: &RoleEvent| -> bool {
            if role == Role::Executor
                && matches!(
                    rev.event.as_str(),
                    "run_host.handed_off" | "run_host.unsupported_version"
                )
            {
                return rev.payload.get("engineInstance").and_then(Value::as_str)
                    == Some(instance_id.as_str());
            }
            true
        };
        let durable_interval = self
            .ctx
            .config
            .safety_liveness_interval
            .min(Duration::from_millis(500))
            .max(Duration::from_millis(25));
        let (tx, out_rx) = mpsc::channel(256);
        tokio::spawn(async move {
            let mut cursor = after_seq;
            let mut needs_replay = true;
            let mut seen_gen = replay_gen.load(Ordering::Acquire);
            let mut durable_tick = tokio::time::interval(durable_interval);
            durable_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let _ = durable_tick.tick().await;
            loop {
                if *stop.borrow() || tx.is_closed() {
                    break;
                }
                if needs_replay {
                    seen_gen = replay_gen.load(Ordering::Acquire);
                    match replay_events_after(&db, role, cursor).await {
                        Ok((rows, high_water, scanned)) => {
                            for (seq, rev) in rows {
                                if seq <= cursor {
                                    continue;
                                }
                                if should_forward(&rev) && !send_or_stop(&tx, &mut stop, rev).await
                                {
                                    return;
                                }
                                cursor = seq;
                            }
                            cursor = cursor.max(high_water);
                            needs_replay = scanned >= REPLAY_BATCH_LIMIT;
                        }
                        Err(_) => {
                            tokio::select! {
                                _ = stop.changed() => { if *stop.borrow() { break; } }
                                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                            }
                        }
                    }
                    continue;
                }
                let notified = replay_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if replay_gen.load(Ordering::Acquire) != seen_gen {
                    needs_replay = true;
                    continue;
                }
                tokio::select! {
                    _ = stop.changed() => { if *stop.borrow() { break; } }
                    _ = &mut notified => {
                        needs_replay = true;
                    }
                    _ = durable_tick.tick() => {
                        if max_engine_event_seq(&db).await.is_ok_and(|max| max > cursor) {
                            needs_replay = true;
                        }
                    }
                    ev = rx.recv() => match ev {
                        Ok(e) => {
                            if e.seq <= cursor { continue; }
                            if e.seq > cursor.saturating_add(1) {
                                needs_replay = true;
                                continue;
                            }
                            if let Some(rev) = filter_role_event(role, e.seq, &e.kind, &e.payload) {
                                if should_forward(&rev) && !send_or_stop(&tx, &mut stop, rev).await { break; }
                            }
                            cursor = e.seq;
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            needs_replay = true;
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        });
        out_rx
    }

    pub fn list_runs(&self) -> Vec<TrackedRunSummary> {
        self.ctx.list_runs()
    }

    #[cfg(test)]
    fn reconcile_count(&self) -> u64 {
        self.ctx
            .reconcile_count
            .load(std::sync::atomic::Ordering::Acquire)
    }

    pub fn get_run_summary(&self, run_id: i64) -> Option<TrackedRunSummary> {
        self.ctx
            .summaries
            .lock()
            .ok()
            .and_then(|g| g.get(&run_id).cloned())
    }

    async fn send_cmd<T>(
        &self,
        make: impl FnOnce(oneshot::Sender<T>) -> SupervisorCmd,
    ) -> Result<T, String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(make(tx))
            .await
            .map_err(|_| "supervisor closed".to_string())?;
        rx.await.map_err(|_| "supervisor dropped reply".to_string())
    }

    pub async fn reconcile(&self) -> Result<Vec<TrackedRunSummary>, String> {
        Ok(self.reconcile_report(None).await?.runs)
    }

    async fn reconcile_report(&self, requested: Option<i64>) -> Result<ReconcileReport, String> {
        self.send_cmd(|reply| SupervisorCmd::Reconcile { requested, reply })
            .await?
    }

    pub async fn handoff(&self) -> Result<Vec<i64>, String> {
        self.handoff_with_request(HandoffRequest::default())
            .await
            .map(|r| r.handed_off)
            .map_err(|(_, msg)| msg)
    }

    pub async fn handoff_with_request(
        &self,
        req: HandoffRequest,
    ) -> Result<HandoffResult, (u16, String)> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(SupervisorCmd::Handoff { req, reply: tx })
            .await
            .map_err(|_| (503, "supervisor closed".to_string()))?;
        rx.await
            .map_err(|_| (503, "supervisor dropped reply".to_string()))?
    }

    /// Record engine-owned durable launch binding in `housekeeping_cursor` (`run_launch:<run_id>`)
    /// under P0 `BEGIN IMMEDIATE` and immediately reconcile so OS watches arm before the host gate opens.
    pub async fn register_launch(
        &self,
        run_id: i64,
        rec: DurableLaunchRecord,
    ) -> Result<Option<TrackedRunSummary>, (u16, String)> {
        if run_id <= 0 {
            return Err((400, "invalid run id".to_string()));
        }
        match rec.phase {
            DurableLaunchPhase::BeforeHostSpawn => {
                if !rec.is_clean_before_spawn() {
                    return Err((
                        400,
                        "before-host-spawn launch must not carry host binding fields".to_string(),
                    ));
                }
            }
            DurableLaunchPhase::HostLaunchStarted => {
                let b = rec.require_binding().map_err(|e| (400, e))?;
                let prefix = format!("run-{run_id}-");
                let suffix_ok = b.host_dir_name.strip_prefix(&prefix).is_some_and(|s| {
                    !s.is_empty()
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
                });
                let digest_ok = b.spec_digest.len() == 64
                    && b.spec_digest
                        .bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c));
                if !suffix_ok || !digest_ok {
                    return Err((
                        400,
                        "invalid hostDirName or specDigest in durable launch".to_string(),
                    ));
                }
            }
            DurableLaunchPhase::Unknown => {
                return Err((400, "launch phase unknown cannot be registered".to_string()));
            }
        }
        let rec_write = rec.clone();
        let conflict = self
            .ctx
            .db
            .write_immediate(WritePriority::P0, move |txn| {
                let key = format!("run_launch:{run_id}");
                if let Some(existing) = read_cursor_json::<DurableLaunchRecord>(txn, &key)? {
                    if existing.phase == DurableLaunchPhase::HostLaunchStarted {
                        if existing == rec_write {
                            return Ok(false);
                        }
                        let prior_sealed = existing.require_binding().ok().is_some_and(|b| {
                            let lk = launch_cursor_key_from_binding(run_id, &b);
                            let seal_key = lk.replacen("run_host_cursor:", "host-sealed:", 1);
                            let sealed = txn
                                .query_row(
                                    "SELECT value FROM service_cursor WHERE key = ?",
                                    [&seal_key],
                                    |r| r.get::<_, i64>(0),
                                )
                                .ok()
                                .unwrap_or(0)
                                > 0;
                            let term_ok = read_cursor_json::<PersistedCursor>(txn, &lk)
                                .ok()
                                .flatten()
                                .is_some_and(|c| c.terminal && c.event_gap.is_none());
                            sealed && term_ok
                        });
                        if !prior_sealed {
                            return Ok(true);
                        }
                    }
                }
                record_durable_launch(txn, run_id, &rec_write)?;
                Ok(false)
            })
            .await
            .map_err(|e| (500, e))?;
        if conflict {
            return Err((
                409,
                format!("conflicting durable launch already recorded for run #{run_id}"),
            ));
        }
        if rec.phase == DurableLaunchPhase::HostLaunchStarted {
            let _ = self.reconcile().await;
        }
        Ok(self.get_run_summary(run_id))
    }

    /// Executor-only bound exit record read via pinned `PrivateDir` + `read_bound_exit_for_run`.
    pub async fn read_run_exit(
        &self,
        run_id: i64,
    ) -> Result<Option<RunHostExitRecord>, (u16, String)> {
        let binding = self
            .ctx
            .load_launch_binding(run_id)
            .await
            .map_err(|e| (409, e))?;
        let state_dir = self.ctx.config.state_dir.clone();
        tokio::task::spawn_blocking(move || read_bound_exit_for_run(&state_dir, run_id, &binding))
            .await
            .map_err(|e| (500, format!("read exit join: {e}")))?
            .map_err(|e| (409, e.to_string()))
    }

    /// Executor-only replay of committed `run_host.event` payloads for `run_id` with host `seq > after_seq`,
    /// combined with durable cursor (`appliedSeq`, `ingestedSeq`) and durable terminal state from SQLite
    /// so commits made by another engine process are always visible.
    pub async fn read_run_events_with_state(
        &self,
        run_id: i64,
        after_seq: u64,
    ) -> Result<(Vec<Value>, Option<TrackedRunSummary>, u64, u64), String> {
        let local_summary = self.get_run_summary(run_id);
        let (events, durable_term, ingested_seq, applied_seq, durable_gap) = self.ctx.db
            .read(Duration::from_secs(5), false, move |conn| {
                let binding = read_cursor_json::<DurableLaunchRecord>(conn, &format!("run_launch:{run_id}"))?
                    .ok_or("Missing durable launch")?.require_binding()?;
                let key = launch_cursor_key_from_binding(run_id, &binding);
                let Some(cursor) = read_cursor_json::<PersistedCursor>(conn, &key)? else {
                    return Ok((Vec::new(), None, 0, 0, None));
                };
                let mut events = Vec::new();
                let mut lookup = conn.prepare_cached("SELECT h.value,e.payload_json FROM housekeeping_cursor h
                    JOIN engine_event e ON e.seq = CAST(h.value AS INTEGER)
                    WHERE h.key = ? AND e.run_id = ? AND e.kind = 'run_host.event'").map_err(|e|e.to_string())?;
                for seq in after_seq.saturating_add(1)..=cursor.host_seq.min(after_seq.saturating_add(REPLAY_BATCH_LIMIT as u64)) {
                    let (engine_seq, raw): (String,String) = lookup.query_row(
                        rusqlite::params![format!("{key}:event:{seq}"),run_id], |r| Ok((r.get(0)?,r.get(1)?)))
                        .map_err(|e|format!("Missing launch event {seq}: {e}"))?;
                    let mut payload: Value = serde_json::from_str(&raw).map_err(|e|e.to_string())?;
                    if payload["seq"].as_u64() != Some(seq) || payload["launchKey"] != key {
                        return Err(format!("Conflicting launch event {seq}"));
                    }
                    payload["engineEventSeq"] = json!(engine_seq.parse::<i64>().map_err(|e| e.to_string())?);
                    events.push(payload);
                }
                let terminal = if cursor.terminal {
                    let (kind,raw): (String,String) = conn.query_row(
                        "SELECT kind,payload_json FROM engine_event WHERE seq=? AND run_id=? AND kind IN ('run_host.exited','run_host.crashed')",
                        rusqlite::params![cursor.engine_event_seq,run_id],|r| Ok((r.get(0)?,r.get(1)?))).map_err(|e|e.to_string())?;
                    Some((kind,serde_json::from_str::<Value>(&raw).map_err(|e|e.to_string())?))
                } else {None};
                Ok((events,terminal,cursor.host_seq,cursor.applied_seq,cursor.event_gap))
            }).await?;
        let mut summary = local_summary;
        if let Some((term_kind, term_payload)) = durable_term {
            let payload_gap: Option<EventGap> = term_payload
                .get("eventGap")
                .and_then(|v| serde_json::from_value::<EventGap>(v.clone()).ok());
            let effective_gap = payload_gap.or_else(|| durable_gap.clone());
            let resolved = match term_kind.as_str() {
                "run_host.exited" => {
                    let ex = term_payload.get("exit").map(|e| ExitSummary {
                        code: e.get("code").and_then(Value::as_i64).unwrap_or(0) as i32,
                        timed_out: e.get("timedOut").and_then(Value::as_bool).unwrap_or(false),
                        not_found: e.get("notFound").and_then(Value::as_bool).unwrap_or(false),
                        stopped: e.get("stopped").and_then(Value::as_bool).unwrap_or(false),
                        stopped_by_plane: e
                            .get("stoppedByPlane")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                        last_seq: e
                            .get("lastSeq")
                            .and_then(Value::as_u64)
                            .unwrap_or(ingested_seq),
                        finished_at: e
                            .get("finishedAt")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        has_error: e.get("error").is_some_and(|v| !v.is_null()),
                    });
                    Some((SupervisedStatus::Exited, ex, effective_gap, None))
                }
                "run_host.crashed" => Some((
                    SupervisedStatus::Crashed,
                    None,
                    None,
                    term_payload
                        .get("reason")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                )),
                _ => None,
            };
            if let Some((status, exit, event_gap, detail)) = resolved {
                if let Some(ref mut s) = summary {
                    s.status = status;
                    s.exit = exit;
                    s.event_gap = event_gap;
                    s.host_gone = None;
                    s.detail = detail;
                    s.last_seq = s.last_seq.max(ingested_seq);
                    s.applied_seq = applied_seq;
                } else {
                    summary = Some(TrackedRunSummary {
                        run_id,
                        task_ref: term_payload
                            .get("taskRef")
                            .and_then(Value::as_i64)
                            .unwrap_or(0),
                        task_id: term_payload
                            .get("taskId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        role: String::new(),
                        provider: String::new(),
                        pid: term_payload.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32,
                        started: String::new(),
                        spec_digest: String::new(),
                        last_seq: ingested_seq,
                        applied_seq,
                        status,
                        stop_requested: false,
                        exit,
                        event_gap,
                        host_gone: None,
                        detail,
                    });
                }
            }
        }
        if let Some(ref mut s) = summary {
            s.last_seq = s.last_seq.max(ingested_seq);
            s.applied_seq = applied_seq;
            if s.event_gap.is_none() && durable_gap.is_some() {
                s.event_gap = durable_gap;
            }
        }
        Ok((events, summary, applied_seq, ingested_seq))
    }

    /// Executor-only monotonic acknowledgement of consumer-applied host event sequence.
    pub async fn ack_applied_seq(&self, run_id: i64, seq: u64) -> Result<u64, (u16, String)> {
        if run_id <= 0 {
            return Err((400, "invalid run id".to_string()));
        }
        let binding = self
            .ctx
            .load_launch_binding(run_id)
            .await
            .map_err(|e| (409, e))?;
        let key = launch_cursor_key_from_binding(run_id, &binding);
        let now = now_iso_utc();
        let updated = self
            .ctx
            .db
            .write_immediate(WritePriority::P1, move |txn| {
                let mut cur =
                    read_cursor_json::<PersistedCursor>(txn, &key)?.unwrap_or(PersistedCursor {
                        host_seq: 0,
                        applied_seq: 0,
                        engine_event_seq: None,
                        terminal: false,
                        event_gap: None,
                    });
                if seq > cur.host_seq {
                    return Err("Acknowledgement exceeds the ingested prefix".to_string());
                }
                cur.applied_seq = cur.applied_seq.max(seq);
                upsert_cursor_json(txn, &key, &cur, &now)?;
                Ok(cur.applied_seq)
            })
            .await
            .map_err(|e| (500, e))?;
        if let Ok(mut g) = self.ctx.summaries.lock() {
            if let Some(s) = g.get_mut(&run_id) {
                s.applied_seq = s.applied_seq.max(updated);
            }
        }
        Ok(updated)
    }

    /// Executor-only replay of committed `run_host.event` payloads for `run_id` with host `seq > after_seq`.
    pub async fn read_run_events(&self, run_id: i64, after_seq: u64) -> Result<Vec<Value>, String> {
        self.read_run_events_with_state(run_id, after_seq)
            .await
            .map(|(events, _, _, _)| events)
    }

    pub async fn request_stop(
        &self,
        run_id: i64,
        reason: impl Into<String>,
        mode: StopMode,
    ) -> Result<(), String> {
        self.request_bound_stop(run_id, reason.into(), mode, None)
            .await
    }

    async fn request_bound_stop(
        &self,
        run_id: i64,
        reason: String,
        mode: StopMode,
        expected: Option<String>,
    ) -> Result<(), String> {
        let ctx = self.ctx.clone();
        let delivered = self.ctx.db.write_immediate(WritePriority::P0, move |txn| {
            let binding = read_cursor_json::<DurableLaunchRecord>(txn, &format!("run_launch:{run_id}"))?
                .ok_or("missing stop target")?.require_binding()?;
            let launch = launch_cursor_key_from_binding(run_id, &binding);
            if expected.as_ref().is_some_and(|key| key != &launch) { return Err("stop target changed".into()); }
            let id = sha256_hex(serde_json::to_string(&(&reason,mode)).map_err(|e|e.to_string())?.as_bytes());
            let receipt = format!("{launch}:stop:{id}");
            if read_cursor_json::<i64>(txn,&receipt)?.is_some() { return Ok(None); }
            let record = write_run_host_stop_verified(&ctx.config.state_dir,run_id,&binding,&reason,mode,ctx.probe.as_ref())
                .map_err(|e|e.to_string())?;
            let payload = json!({"runId":run_id,"taskRef":record.task_ref,"taskId":record.task_id,"reason":reason,"mode":mode});
            let at = now_iso_utc();
            let seq = insert_engine_event_tx(txn, "run_host.stop_requested",Some(record.task_ref),Some(run_id),&payload,&at)?;
            upsert_cursor_json(txn,&receipt,&seq,&at)?;
            Ok(Some(SupervisionEvent {seq,kind:"run_host.stop_requested".into(),run_id:Some(run_id),payload}))
        }).await?;
        if let Some(event) = delivered {
            let _ = self.ctx.event_tx.send(event);
        }
        if let Ok(mut set) = self.ctx.stop_requested.lock() {
            set.insert(run_id);
        }
        if let Ok(mut g) = self.ctx.summaries.lock() {
            if let Some(s) = g.get_mut(&run_id) {
                s.stop_requested = true;
            }
        }
        Ok(())
    }

    pub async fn prove_absence(&self, run_id: i64, mode: RunAbsenceMode) -> AbsenceProof {
        self.prove_absence_under_claim_boundary(run_id, mode, |_, _| Ok(()))
            .await
            .0
    }

    pub async fn prove_holder_gone(&self, runner: String) -> HolderGoneProof {
        self.prove_holder_gone_under_takeover_boundary(runner, |_, _| Ok(()))
            .await
            .0
    }

    /// Re-reads SQLite and re-observes owned subprocesses, worktree occupancy, and bound run-host
    /// state INSIDE the P0 `BEGIN IMMEDIATE` transaction before invoking `on_proven`.
    pub async fn prove_absence_under_claim_boundary<T, F>(
        &self,
        run_id: i64,
        mode: RunAbsenceMode,
        on_proven: F,
    ) -> (AbsenceProof, Option<T>)
    where
        T: Send + 'static,
        F: FnOnce(&Transaction<'_>, &AbsenceEvidence) -> Result<T, String> + Send + 'static,
    {
        let Ok(snap1) = self
            .ctx
            .db
            .read(Duration::from_secs(5), false, move |c| {
                read_absence_db_snapshot(c, run_id)
            })
            .await
        else {
            return (not_proven(AbsenceBlocker::EngineStateUnavailable), None);
        };
        let pre = evaluate_absence_snapshot(&snap1, run_id, mode, &self.ctx);
        if !pre.is_proven_absent() {
            return (pre, None);
        }

        let ctx = self.ctx.clone();
        match self
            .ctx
            .db
            .write_immediate(WritePriority::P0, move |txn| {
                let snap2 = read_absence_db_snapshot(txn, run_id)?;
                if snap2 != snap1 {
                    return Ok((not_proven(AbsenceBlocker::StateChangedDuringProof), None));
                }
                let proof2 = evaluate_absence_snapshot(&snap2, run_id, mode, &ctx);
                let AbsenceProof::ProvenAbsent(ev2) = proof2 else {
                    return Ok((proof2, None));
                };
                let val = on_proven(txn, &ev2)?;
                Ok((AbsenceProof::ProvenAbsent(ev2), Some(val)))
            })
            .await
        {
            Ok(pair) => pair,
            Err(_) => (not_proven(AbsenceBlocker::EngineStateUnavailable), None),
        }
    }

    /// Re-reads SQLite and re-observes the HMAC-signed runner-process file + PIDs INSIDE the P0
    /// `BEGIN IMMEDIATE` transaction before invoking `on_proven`.
    pub async fn prove_holder_gone_under_takeover_boundary<T, F>(
        &self,
        runner: String,
        on_proven: F,
    ) -> (HolderGoneProof, Option<T>)
    where
        T: Send + 'static,
        F: FnOnce(&Transaction<'_>, &str) -> Result<T, String> + Send + 'static,
    {
        let rq = runner.clone();
        let snap1 = match self
            .ctx
            .db
            .read(Duration::from_secs(5), false, move |c| {
                read_holder_db_snapshot(c, &rq)
            })
            .await
        {
            Ok(Some(s)) => s,
            Ok(None) => return (not_gone(format!("runner {runner} not registered")), None),
            Err(e) => return (not_gone(format!("engine state unavailable: {e}")), None),
        };
        let pre = recorded_holder_proved_gone(
            &snap1.db_parent_dir,
            &snap1.holder,
            &self.ctx.config.machine,
            self.ctx.probe.as_ref(),
        );
        if !pre.is_gone() {
            return (pre, None);
        }

        let ctx = self.ctx.clone();
        match self
            .ctx
            .db
            .write_immediate(WritePriority::P0, move |txn| {
                if read_holder_db_snapshot(txn, &runner)?.as_ref() != Some(&snap1) {
                    return Ok((
                        not_gone("runner registration or watch lease changed during exit proof"),
                        None,
                    ));
                }
                let proof2 = recorded_holder_proved_gone(
                    &snap1.db_parent_dir,
                    &snap1.holder,
                    &ctx.config.machine,
                    ctx.probe.as_ref(),
                );
                let HolderGoneProof::Gone { detail } = proof2 else {
                    return Ok((proof2, None));
                };
                let val = on_proven(txn, &detail)?;
                Ok((HolderGoneProof::Gone { detail }, Some(val)))
            })
            .await
        {
            Ok(pair) => pair,
            Err(e) => (not_gone(format!("takeover revalidation failed: {e}")), None),
        }
    }

    pub fn shutdown(&self) {
        let _ = self.stop_tx.send(true);
    }
}

// ---- Transactional Engine-Owned Proof Boundaries (HIGH 2) ------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct OwnedRunSnap {
    id: i64,
    lease_id: String,
    runner: String,
    started_at: String,
    finished_at: Option<String>,
    provider_started_at: Option<String>,
    worktree: Option<String>,
    outcome: Option<String>,
    claim_gen: Option<i64>,
    claim_acquired_at: Option<String>,
    claim_released_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AbsenceDbSnapshot {
    runs: Vec<OwnedRunSnap>,
    witnesses: Vec<RunProcessWitness>,
    launches: Vec<(i64, Option<DurableLaunchRecord>)>,
}

const OWNED_RUNS_CTE: &str = "WITH RECURSIVE owned(id) AS (
    SELECT id FROM run WHERE id = ?1
    UNION ALL
    SELECT r.id FROM run r JOIN owned o ON r.parent_run = o.id
)";

fn read_absence_db_snapshot(conn: &Connection, run_id: i64) -> Result<AbsenceDbSnapshot, String> {
    let run_sql = format!(
        "{OWNED_RUNS_CTE}
         SELECT r.id, r.lease_id, r.runner, r.started_at, r.finished_at, r.provider_started_at,
                r.worktree, r.outcome, c.lease_generation, c.acquired_at, c.released_at
         FROM run r JOIN owned o ON r.id = o.id LEFT JOIN claim c ON c.lease_id = r.lease_id
         ORDER BY r.id"
    );
    let mut stmt = conn.prepare(&run_sql).map_err(|e| e.to_string())?;
    let runs: Vec<OwnedRunSnap> = stmt
        .query_map([run_id], |r| {
            Ok(OwnedRunSnap {
                id: r.get(0)?,
                lease_id: r.get(1)?,
                runner: r.get(2)?,
                started_at: r.get(3)?,
                finished_at: r.get(4)?,
                provider_started_at: r.get(5)?,
                worktree: r.get(6)?,
                outcome: r.get(7)?,
                claim_gen: r.get(8)?,
                claim_acquired_at: r.get(9)?,
                claim_released_at: r.get(10)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;

    let wit_sql = format!(
        "{OWNED_RUNS_CTE}
         SELECT w.id, w.pid, w.host, w.process_group, w.observed_at, w.exited_at, w.boot_id,
                w.container, w.container_empty_at, w.machine_id
         FROM run_process w JOIN owned o ON w.run = o.id ORDER BY w.id"
    );
    let mut w_stmt = conn.prepare(&wit_sql).map_err(|e| e.to_string())?;
    let witnesses: Vec<RunProcessWitness> = w_stmt
        .query_map([run_id], |row| {
            let container: Option<String> = row.get(7)?;
            let empty_at: Option<String> = row.get(8)?;
            Ok(RunProcessWitness {
                witness_id: row.get(0)?,
                pid: row
                    .get::<_, Option<i64>>(1)?
                    .and_then(|p| u32::try_from(p).ok()),
                process_group: row.get::<_, i64>(3)? != 0,
                recorded_started: None,
                host: row.get(2)?,
                machine_id: row.get(9)?,
                boot_id: row.get(6)?,
                observed_at: row.get(4)?,
                exited_at: row.get(5)?,
                container_empty: container.map(|_| empty_at.is_some()),
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    let mut launches = Vec::with_capacity(runs.len());
    for r in &runs {
        let launch =
            read_cursor_json::<DurableLaunchRecord>(conn, &format!("run_launch:{}", r.id))?;
        if let Some(bound) = launch
            .as_ref()
            .filter(|l| l.phase == DurableLaunchPhase::HostLaunchStarted)
        {
            let key = launch_cursor_key_from_binding(r.id, &bound.require_binding()?);
            let seal = key.replacen("run_host_cursor:", "host-sealed:", 1);
            let sealed: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM service_cursor WHERE key=? AND value>0)",
                    [seal],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if !sealed {
                return Err(format!("run #{} has no applied terminal seal", r.id));
            }
        }
        launches.push((r.id, launch));
    }
    Ok(AbsenceDbSnapshot {
        runs,
        witnesses,
        launches,
    })
}

fn not_proven(b: AbsenceBlocker) -> AbsenceProof {
    AbsenceProof::NotProven { blockers: vec![b] }
}

fn not_gone(why: impl Into<String>) -> HolderGoneProof {
    HolderGoneProof::NotGone { why: why.into() }
}

fn inspect_owned_host(
    state_dir: &Path,
    run_id: i64,
    launch: Option<&DurableLaunchRecord>,
    probe: &dyn ProcessProbe,
) -> (DurableLaunchPhase, HostAbsenceState) {
    let Some(rec) = launch else {
        return (
            DurableLaunchPhase::Unknown,
            HostAbsenceState::StorageError {
                reason: format!("missing durable launch record for run #{run_id}"),
            },
        );
    };
    if rec.is_clean_before_spawn() {
        return match confirm_no_host_pointer(state_dir, run_id) {
            Ok(()) => (
                DurableLaunchPhase::BeforeHostSpawn,
                HostAbsenceState::NoPointer,
            ),
            Err(err) => (
                DurableLaunchPhase::BeforeHostSpawn,
                HostAbsenceState::StorageError {
                    reason: err.to_string(),
                },
            ),
        };
    }
    let binding = match rec.require_binding() {
        Ok(b) => b,
        Err(reason) => return (rec.phase, HostAbsenceState::StorageError { reason }),
    };
    let host_state = match inspect_run_host(state_dir, run_id, &binding, probe) {
        InspectedRunHost::Alive { record, .. } => HostAbsenceState::Alive { pid: record.pid },
        InspectedRunHost::Exited { .. } => HostAbsenceState::Exited { run_id },
        InspectedRunHost::UnsupportedVersion { message, .. } => {
            HostAbsenceState::UnsupportedVersion { message }
        }
        InspectedRunHost::StorageError { reason } => HostAbsenceState::StorageError { reason },
        InspectedRunHost::Crashed { record, reason, .. } => HostAbsenceState::Crashed {
            pid: record.pid,
            reason,
        },
        InspectedRunHost::NoPointer => HostAbsenceState::NoPointer,
    };
    (rec.phase, host_state)
}

fn evaluate_absence_snapshot(
    snap: &AbsenceDbSnapshot,
    run_id: i64,
    mode: RunAbsenceMode,
    ctx: &SharedCtx,
) -> AbsenceProof {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let grace_ms = ctx.config.absence_grace.as_millis() as i64;
    let elapsed = |ts: &str| parse_iso_timestamp_ms(ts).is_some_and(|ms| now_ms - ms >= grace_ms);
    let old_enough = !snap.runs.is_empty()
        && snap.runs.iter().all(|r| {
            elapsed(&r.started_at)
                && (r.claim_released_at.is_some()
                    || r.claim_acquired_at.as_deref().is_none_or(elapsed))
        });

    let owned_ids: Vec<i64> = snap.runs.iter().map(|r| r.id).collect();
    let owned_subprocess_count = ctx
        .config
        .owned_subprocesses
        .as_ref()
        .and_then(|reg| reg.count_for_runs(&owned_ids));

    let mut worktree = WorktreeAbsenceInput::NoWorktree;
    for wt in snap.runs.iter().filter_map(|r| r.worktree.as_deref()) {
        let occ = check_worktree_occupancy(Path::new(wt), &ctx.config.machine, ctx.probe.as_ref());
        let blocked = !matches!(occ, WorktreeOccupancy::Unheld);
        worktree = WorktreeAbsenceInput::Checked(occ);
        if blocked {
            break;
        }
    }

    let mut launch_phase = DurableLaunchPhase::Unknown;
    let mut host_record = HostAbsenceState::StorageError {
        reason: format!("missing durable launch record for run #{run_id}"),
    };
    for (id, launch) in &snap.launches {
        let (phase, state) = inspect_owned_host(
            &ctx.config.state_dir,
            *id,
            launch.as_ref(),
            ctx.probe.as_ref(),
        );
        let ok = matches!(
            (phase, &state),
            (
                DurableLaunchPhase::BeforeHostSpawn,
                HostAbsenceState::NoPointer
            ) | (
                DurableLaunchPhase::HostLaunchStarted,
                HostAbsenceState::Crashed { .. }
            )
        );
        if !ok {
            (launch_phase, host_record) = (phase, state);
            break;
        }
        if *id == run_id {
            (launch_phase, host_record) = (phase, state);
        }
    }

    let input = RunAbsenceInput {
        run_id,
        mode,
        run_record_present: !snap.runs.is_empty(),
        provider_started_at: snap.runs.iter().find_map(|r| r.provider_started_at.clone()),
        witnesses: Some(snap.witnesses.clone()),
        owned_subprocess_count,
        worktree,
        host_record,
        launch_phase,
        grace_elapsed: old_enough,
        run_finished_at: snap
            .runs
            .iter()
            .find(|r| r.id == run_id)
            .and_then(|r| r.finished_at.clone()),
    };
    prove_run_absent(&input, &ctx.config.machine, ctx.probe.as_ref())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HolderDbSnapshot {
    db_parent_dir: PathBuf,
    holder: RunnerHolder,
    retired_at: Option<String>,
    watch_leases: Vec<(String, String, i64)>,
}

fn read_holder_db_snapshot(
    conn: &Connection,
    runner: &str,
) -> Result<Option<HolderDbSnapshot>, String> {
    let db_file: String = conn
        .query_row(
            "SELECT file FROM pragma_database_list WHERE name = 'main'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let db_parent_dir = std::fs::canonicalize(&db_file)
        .unwrap_or_else(|_| PathBuf::from(&db_file))
        .parent()
        .filter(|_| !db_file.is_empty())
        .ok_or_else(|| "database path has no parent".to_string())?
        .to_path_buf();
    let Some((name, host, registered_at, credential_hash, retired_at)) = conn
        .query_row(
            "SELECT name, host, registered_at, credential_hash, retired_at FROM runner WHERE name = ?1",
            [runner],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    let mut stmt = conn
        .prepare("SELECT repo, owner, generation FROM watch_lease WHERE runner = ?1 ORDER BY repo")
        .map_err(|e| e.to_string())?;
    let watch_leases = stmt
        .query_map([runner], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(Some(HolderDbSnapshot {
        db_parent_dir,
        holder: RunnerHolder {
            name,
            host,
            registered_at,
            credential_hash,
        },
        retired_at,
        watch_leases,
    }))
}

#[derive(Default)]
struct StorageErrorGate {
    dedup: HashMap<Option<i64>, String>,
    last_emitted: HashMap<Option<i64>, Instant>,
}

impl StorageErrorGate {
    fn should_emit(&self, key: Option<i64>, reason: &str, now: Instant, window: Duration) -> bool {
        if self.dedup.get(&key).map(String::as_str) == Some(reason) {
            return false;
        }
        if !window.is_zero()
            && self
                .last_emitted
                .get(&key)
                .is_some_and(|last| now.saturating_duration_since(*last) < window)
        {
            return false;
        }
        true
    }

    fn record_emitted(&mut self, key: Option<i64>, reason: String, now: Instant) {
        self.dedup.insert(key, reason);
        self.last_emitted.insert(key, now);
    }

    fn clear_dedup(&mut self, key: Option<i64>) {
        self.dedup.remove(&key);
    }
}

// ---- RunHostSupervisor Actor -----------------------------------------------

pub struct RunHostSupervisor {
    ctx: Arc<SharedCtx>,
    watcher: RunHostWatcher,
    runs: HashMap<i64, TrackedRun>,
    storage_errors: StorageErrorGate,
    state_dir_watch: Option<WatchedPath>,
    run_hosts_root_watch: Option<WatchedPath>,
    runner_procs_root_watch: Option<WatchedPath>,
    handed_off: bool,
    handed_off_launches: HashMap<i64, String>,
}

impl RunHostSupervisor {
    pub fn spawn(
        config: SupervisorConfig,
        db: Arc<EngineDb>,
        metrics: Arc<EngineMetrics>,
        probe: Arc<dyn ProcessProbe>,
    ) -> Result<(SupervisionHandle, tokio::task::JoinHandle<()>), String> {
        Self::spawn_with_cap(config, db, metrics, probe, 512)
    }

    fn spawn_with_cap(
        config: SupervisorConfig,
        db: Arc<EngineDb>,
        metrics: Arc<EngineMetrics>,
        probe: Arc<dyn ProcessProbe>,
        broadcast_cap: usize,
    ) -> Result<(SupervisionHandle, tokio::task::JoinHandle<()>), String> {
        let (mut actor, watch_rx) = Self::prepare(config, db, metrics, probe, broadcast_cap)?;
        let (cmd_tx, cmd_rx) = mpsc::channel(128);
        let (stop_tx, stop_rx) = watch::channel(false);
        let handle = SupervisionHandle {
            ctx: actor.ctx.clone(),
            cmd_tx,
            stop_tx,
        };
        let task = tokio::spawn(async move { actor.run(watch_rx, cmd_rx, stop_rx).await });
        Ok((handle, task))
    }

    fn prepare(
        config: SupervisorConfig,
        db: Arc<EngineDb>,
        metrics: Arc<EngineMetrics>,
        probe: Arc<dyn ProcessProbe>,
        broadcast_cap: usize,
    ) -> Result<(Self, WatchReceiver), String> {
        let (watcher, watch_rx) = RunHostWatcher::spawn()?;
        let (event_tx, _) = broadcast::channel(broadcast_cap);
        let instance_id = format!(
            "{}:{}",
            std::process::id(),
            NEXT_ENGINE_INSTANCE_ID.fetch_add(1, Ordering::Relaxed)
        );
        let ctx = Arc::new(SharedCtx {
            instance_id,
            config,
            db,
            metrics,
            probe,
            event_tx,
            replay_notify: Arc::new(Notify::new()),
            replay_gen: Arc::new(AtomicU64::new(0)),
            summaries: Mutex::new(HashMap::new()),
            stop_requested: Mutex::new(HashSet::new()),
            #[cfg(test)]
            reconcile_count: AtomicU64::new(0),
        });
        let actor = Self {
            ctx,
            watcher,
            runs: HashMap::new(),
            storage_errors: StorageErrorGate::default(),
            state_dir_watch: None,
            run_hosts_root_watch: None,
            runner_procs_root_watch: None,
            handed_off: false,
            handed_off_launches: HashMap::new(),
        };
        Ok((actor, watch_rx))
    }

    async fn run(
        &mut self,
        mut watch_rx: WatchReceiver,
        mut cmd_rx: mpsc::Receiver<SupervisorCmd>,
        mut stop_rx: watch::Receiver<bool>,
    ) {
        self.rearm_watches(false);
        self.reconcile_run_hosts(None, None).await;
        let mut backstop = tokio::time::interval(self.ctx.config.safety_liveness_interval);
        backstop.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let _ = backstop.tick().await;
        loop {
            tokio::select! {
                _ = stop_rx.changed() => { if *stop_rx.borrow() { break; } }
                Some(dirty) = watch_rx.recv() => { self.handle_dirty(dirty).await; }
                Some(cmd) = cmd_rx.recv() => match cmd {
                    SupervisorCmd::Reconcile { requested, reply } => {
                        if self.handed_off {
                            let _ = reply.send(Err("supervisor has handed off".to_string()));
                        } else {
                            self.rearm_watches(false);
                            let mut failed = self.reconcile_run_hosts(None, requested).await;
                            let runs = self.ctx.list_runs();
                            if let Some(id) = requested {
                                if !runs.iter().any(|r| r.run_id == id)
                                    && !failed.iter().any(|f| f.run_id == Some(id))
                                {
                                    failed.push(ReconcileFailure {
                                        run_id: Some(id),
                                        reason: "no supervision summary available".into(),
                                        transient: true,
                                    });
                                }
                            }
                            let _ = reply.send(Ok(ReconcileReport { runs, failed }));
                        }
                    }
                    SupervisorCmd::Handoff { req, reply } => {
                        let _ = reply.send(self.handoff_inner(req).await);
                    }
                },
                _ = backstop.tick() => if !self.handed_off {
                    self.rearm_watches(false);
                    self.reconcile_run_hosts(None, None).await;
                },
            }
        }
        self.unwatch_all();
        self.watcher.shutdown();
    }

    async fn handle_dirty(&mut self, dirty: WatchDirty) {
        if self.handed_off {
            return;
        }
        if let Some(obs) = dirty.observed_at {
            self.ctx
                .metrics
                .record_run_host_event_lag_ms(obs.elapsed().as_millis() as u64);
        }
        if dirty.rearm_watches {
            self.rearm_watches(true);
        }
        if dirty.run_hosts || dirty.rearm_watches {
            self.reconcile_run_hosts(dirty.observed_at, None).await;
        }
        if dirty.runner_processes {
            let _ = self
                .ctx
                .emit_event(
                    "runner_process.changed",
                    None,
                    None,
                    json!({ "hint": true }),
                )
                .await;
        }
    }

    fn rearm_watches(&mut self, force: bool) {
        let state_real = std::fs::canonicalize(&self.ctx.config.state_dir)
            .unwrap_or_else(|_| self.ctx.config.state_dir.clone());
        ensure_watch(
            &self.watcher,
            &mut self.state_dir_watch,
            Some(&state_real),
            WatchTarget::StateDir,
            force,
        );

        let rh_dir = PrivateDir::open_root(&self.ctx.config.state_dir, RUN_HOSTS_DIR).ok();
        if let Some(ref root) = rh_dir {
            self.storage_errors.clear_dedup(None);
            for t in self
                .runs
                .values_mut()
                .filter(|t| t.summary.status == SupervisedStatus::Alive)
            {
                t.ensure_watches(&self.watcher, root.path(), force);
            }
        }
        ensure_watch(
            &self.watcher,
            &mut self.run_hosts_root_watch,
            rh_dir.as_ref().map(PrivateDir::path),
            WatchTarget::RunHosts,
            force,
        );

        let rp_dir = PrivateDir::open_root(&self.ctx.config.state_dir, RUNNER_PROCESS_DIR).ok();
        ensure_watch(
            &self.watcher,
            &mut self.runner_procs_root_watch,
            rp_dir.as_ref().map(PrivateDir::path),
            WatchTarget::RunnerProcesses,
            force,
        );
    }

    async fn reconcile_run_hosts(
        &mut self,
        observed_at: Option<Instant>,
        requested: Option<i64>,
    ) -> Vec<ReconcileFailure> {
        let mut failed = Vec::new();
        #[cfg(test)]
        self.ctx
            .reconcile_count
            .fetch_add(1, std::sync::atomic::Ordering::Release);
        let root_dir = match PrivateDir::open_root(&self.ctx.config.state_dir, RUN_HOSTS_DIR) {
            Ok(d) => {
                self.storage_errors.clear_dedup(None);
                d
            }
            Err(StorageError::NotFound) => {
                let active: Vec<i64> = self
                    .runs
                    .iter()
                    .filter(|(_, t)| t.summary.status == SupervisedStatus::Alive)
                    .map(|(&id, _)| id)
                    .collect();
                for id in active {
                    self.record_storage_error(id, "run-hosts root vanished".to_string())
                        .await;
                }
                if requested.is_some() {
                    failed.push(ReconcileFailure {
                        run_id: requested,
                        reason: "run-hosts root missing".into(),
                        transient: true,
                    });
                }
                return failed;
            }
            Err(err) => {
                let reason = err.to_string();
                let now = Instant::now();
                if self.storage_errors.should_emit(
                    None,
                    &reason,
                    now,
                    self.ctx.config.storage_error_window,
                ) && self
                    .ctx
                    .emit_event(
                        "run_host.storage_error",
                        None,
                        None,
                        json!({ "reason": reason }),
                    )
                    .await
                    .is_ok()
                {
                    self.storage_errors.record_emitted(None, reason, now);
                }
                return vec![ReconcileFailure {
                    run_id: requested,
                    reason: err.to_string(),
                    transient: false,
                }];
            }
        };
        let mut ids: BTreeSet<i64> = match scan_run_host_ids(&root_dir) {
            Ok(found) => found.into_iter().collect(),
            Err(err) => {
                let reason = format!("scan run-hosts: {err}");
                let now = Instant::now();
                if self.storage_errors.should_emit(
                    None,
                    &reason,
                    now,
                    self.ctx.config.storage_error_window,
                ) && self
                    .ctx
                    .emit_event(
                        "run_host.storage_error",
                        None,
                        None,
                        json!({ "reason": reason }),
                    )
                    .await
                    .is_ok()
                {
                    self.storage_errors.record_emitted(None, reason, now);
                }
                failed.push(ReconcileFailure {
                    run_id: None,
                    reason: format!("scan run-hosts: {err}"),
                    transient: true,
                });
                BTreeSet::new()
            }
        };
        ids.extend(
            self.runs
                .iter()
                .filter(|(_, t)| {
                    !t.summary.status.is_terminal()
                        && !(t.summary.status == SupervisedStatus::UnsupportedVersion
                            && t.summary.host_gone == Some(true))
                })
                .map(|(&id, _)| id),
        );
        // The launch caller can name its run even when the directory scan missed the pointer.
        // Inspect only against the durable binding, never an identity supplied by the caller.
        ids.extend(requested);
        for run_id in ids {
            if let Err(failure) = self.reconcile_run(&root_dir, run_id, observed_at).await {
                failed.push(failure);
            }
        }
        failed
    }

    /// Single host classification & reconciliation path for initial discovery and live updates.
    async fn reconcile_run(
        &mut self,
        root_dir: &PrivateDir,
        run_id: i64,
        observed_at: Option<Instant>,
    ) -> Result<(), ReconcileFailure> {
        let failure = |reason, transient| ReconcileFailure {
            run_id: Some(run_id),
            reason,
            transient,
        };
        let binding = match self.ctx.load_launch_binding(run_id).await {
            Ok(b) => b,
            Err(reason) => {
                if self.runs.get(&run_id).is_some_and(|t| {
                    t.summary.status.is_terminal()
                        || (t.summary.status == SupervisedStatus::UnsupportedVersion
                            && t.summary.host_gone == Some(true))
                }) {
                    // An earlier host of this run ended; a newer launch may be the one that couldn't be read.
                    return Err(failure(format!("read launch binding: {reason}"), true));
                }
                self.record_storage_error(run_id, reason.clone()).await;
                return Err(failure(format!("read launch binding: {reason}"), true));
            }
        };
        let binding_lk = launch_cursor_key_from_binding(run_id, &binding);
        if let Some(existing) = self.runs.get(&run_id) {
            if existing.launch_key != binding_lk {
                // A newer sequential launch replaced a prior sealed launch for this run_id.
                if let Some(mut old) = self.runs.remove(&run_id) {
                    old.unwatch(&self.watcher);
                }
                if let Ok(mut set) = self.ctx.stop_requested.lock() {
                    set.remove(&run_id);
                }
                if let Ok(mut g) = self.ctx.summaries.lock() {
                    g.remove(&run_id);
                }
                self.storage_errors.clear_dedup(Some(run_id));
            } else if existing.summary.status.is_terminal()
                || (existing.summary.status == SupervisedStatus::UnsupportedVersion
                    && existing.summary.host_gone == Some(true))
            {
                return Ok(());
            }
        }
        let mut inspected =
            inspect_run_host_in(root_dir, run_id, &binding, self.ctx.probe.as_ref());
        if let InspectedRunHost::Alive {
            record,
            host_dir_name,
        } = &inspected
        {
            self.track_alive(record, host_dir_name)
                .await
                .map_err(|reason| failure(reason, true))?;
            let t = self
                .runs
                .get_mut(&run_id)
                .ok_or_else(|| failure("host not tracked after adoption".into(), false))?;
            let first_watch = t.dir_watch.is_none();
            t.ensure_watches(&self.watcher, root_dir.path(), false);
            // A missing PID immediately queues another reconcile on macOS.
            // After a read error, wait for recovery before watching it again.
            if t.summary.status == SupervisedStatus::Alive {
                t.ensure_pid_watch(&self.watcher);
            }
            // Adoption can wait for the database. An exit renamed into place
            // during that wait predates both watches and produces no new hint.
            if first_watch {
                inspected =
                    inspect_run_host_in(root_dir, run_id, &binding, self.ctx.probe.as_ref());
                // Let the confirmed state arm only the watches it needs.
                if !matches!(inspected, InspectedRunHost::Alive { .. }) {
                    t.unwatch(&self.watcher);
                }
            }
        }
        match inspected {
            InspectedRunHost::Alive { .. } => self.reconcile_alive(root_dir, run_id).await,
            InspectedRunHost::NoPointer => {
                if !self.runs.contains_key(&run_id) {
                    return Err(failure(format!("run-{run_id}.json missing"), true));
                }
                if self
                    .runs
                    .get(&run_id)
                    .is_some_and(|t| t.summary.status == SupervisedStatus::Alive)
                {
                    self.record_storage_error(
                        run_id,
                        format!("run-{run_id}.json disappeared while active"),
                    )
                    .await;
                }
            }
            InspectedRunHost::StorageError { reason } => {
                self.record_storage_error(run_id, reason.clone()).await;
                if !self.runs.contains_key(&run_id) {
                    // Inspection includes binding and spec mismatches. Never retry those as busy.
                    return Err(failure(reason, false));
                }
            }
            InspectedRunHost::UnsupportedVersion {
                record,
                host_dir_name,
                message,
                host_gone,
            } => {
                if let Some(t) = self.runs.get_mut(&run_id).filter(|t| {
                    t.summary.status == SupervisedStatus::UnsupportedVersion
                        && t.summary.host_gone == Some(host_gone)
                        && t.summary.detail.as_deref() == Some(message.as_str())
                }) {
                    if !host_gone {
                        t.ensure_pid_watch(&self.watcher);
                    }
                    return Ok(());
                }
                let payload = json!({
                    "runId": run_id,
                    "taskRef": record.task_ref,
                    "taskId": record.task_id,
                    "engineInstance": self.ctx.instance_id,
                    "hostGone": host_gone,
                    "message": message,
                });
                self.ctx
                    .emit_event(
                        "run_host.unsupported_version",
                        Some(record.task_ref),
                        Some(run_id),
                        payload,
                    )
                    .await
                    .map_err(|e| failure(format!("record unsupported version: {e}"), false))?;
                self.storage_errors.clear_dedup(Some(run_id));
                let lk = launch_cursor_key(&record);
                let t = self
                    .runs
                    .entry(run_id)
                    .or_insert_with(|| TrackedRun::new(*record, host_dir_name, lk, 0));
                t.summary.host_gone = Some(host_gone);
                t.transition(
                    &self.watcher,
                    &self.ctx,
                    SupervisedStatus::UnsupportedVersion,
                    None,
                    Some(message),
                );
                if !host_gone {
                    t.ensure_pid_watch(&self.watcher);
                }
                return Ok(());
            }
            InspectedRunHost::Exited {
                record,
                exit,
                host_dir_name,
            } => {
                return self
                    .finalize_terminal_run(
                        root_dir,
                        *record,
                        host_dir_name,
                        (Some(*exit), None),
                        observed_at,
                    )
                    .await
                    .map_err(|e| failure(e, false));
            }
            InspectedRunHost::Crashed {
                record,
                host_dir_name,
                reason,
            } => {
                return self
                    .finalize_terminal_run(
                        root_dir,
                        *record,
                        host_dir_name,
                        (None, Some(reason)),
                        observed_at,
                    )
                    .await
                    .map_err(|e| failure(e, false));
            }
        }
        // A repeated read error or a missing pointer can skip transition().
        // Closeout grace and unsupported versions manage their own watches.
        if let Some(t) = self.runs.get_mut(&run_id) {
            if t.summary.status != SupervisedStatus::Alive {
                t.unwatch(&self.watcher);
            }
        }
        Ok(())
    }

    async fn track_alive(
        &mut self,
        record: &RunHostRecord,
        host_dir_name: &str,
    ) -> Result<(), String> {
        let (run_id, lk) = (record.run_id, launch_cursor_key(record));
        if self.runs.get(&run_id).is_some_and(|t| t.launch_key != lk) {
            if let Some(mut old) = self.runs.remove(&run_id) {
                old.unwatch(&self.watcher);
            }
        }
        if !self.runs.contains_key(&run_id) {
            let cursor = self
                .ctx
                .load_cursor::<PersistedCursor>(lk.clone())
                .await
                .map_err(|e| format!("read host cursor: {e}"))?;
            let seed = cursor.as_ref().map(|c| c.host_seq).unwrap_or(0);
            let applied_seed = cursor.as_ref().map(|c| c.applied_seq).unwrap_or(0);
            let adopted = json!({
                "runId": run_id, "taskRef": record.task_ref, "taskId": record.task_id,
                "pid": record.pid, "started": record.started, "runtimeDist": record.runtime_dist,
                "role": record.role, "provider": record.provider, "lastSeq": seed,
            });
            self.ctx
                .emit_event(
                    "run_host.adopted",
                    Some(record.task_ref),
                    Some(run_id),
                    adopted,
                )
                .await
                .map_err(|e| format!("save run_host.adopted: {e}"))?;
            let mut t = TrackedRun::new(record.clone(), host_dir_name.to_owned(), lk, seed);
            t.summary.applied_seq = applied_seed;
            self.ctx.sync_summary(&mut t.summary);
            self.runs.insert(run_id, t);
        }
        Ok(())
    }

    async fn reconcile_alive(&mut self, root_dir: &PrivateDir, run_id: i64) {
        let read_res = {
            let Some(t) = self.runs.get_mut(&run_id) else {
                return;
            };
            if t.summary.status == SupervisedStatus::StorageError {
                t.byte_offset = 0;
            }
            let res = root_dir
                .open_subdir(&t.host_dir_name)
                .and_then(|d| d.read_events("events.jsonl", t.summary.last_seq, t.byte_offset));
            (t.record.clone(), t.launch_key.clone(), res)
        };
        let (rec, key, res) = read_res;
        match res {
            Err(StorageError::NotFound) => {}
            Err(err) => self.record_storage_error(run_id, err.to_string()).await,
            Ok(read) => {
                self.storage_errors.clear_dedup(Some(run_id));
                if let Some(t) = self.runs.get_mut(&run_id) {
                    t.summary.status = SupervisedStatus::Alive;
                    t.summary.detail = None;
                    t.ensure_pid_watch(&self.watcher);
                    self.ctx.sync_summary(&mut t.summary);
                }
                if read.events.is_empty() {
                    if let Some(t) = self.runs.get_mut(&run_id) {
                        t.byte_offset = read.next_byte_offset;
                    }
                } else if let Ok((new_seq, committed)) =
                    self.commit_run_batch(&rec, &key, read.events, None).await
                {
                    let mut prev_seq = 0u64;
                    if let Some(t) = self.runs.get_mut(&run_id) {
                        prev_seq = t.summary.last_seq;
                        t.summary.last_seq = new_seq;
                        t.byte_offset = read.next_byte_offset;
                        self.ctx.sync_summary(&mut t.summary);
                    }
                    if committed.is_empty() && new_seq > prev_seq {
                        // Another engine committed these events to SQLite; wake local subscribers to replay.
                        self.ctx.wake_subscribers();
                    } else {
                        for ev in committed {
                            let _ = self.ctx.event_tx.send(ev);
                        }
                    }
                }
            }
        }
    }

    /// Single atomic DB commit for host events + optional terminal event + launch-scoped cursor.
    async fn commit_run_batch(
        &self,
        record: &RunHostRecord,
        launch_key: &str,
        events: Vec<RunHostEventLine>,
        terminal: Option<(&str, Value, Option<EventGap>)>,
    ) -> Result<(u64, Vec<SupervisionEvent>), String> {
        let now = now_iso_utc();
        let prepared: Vec<(u64, Value)> = events
            .into_iter()
            .map(|ev| {
                (
                    ev.seq,
                    json!({
                        "runId": record.run_id, "taskRef": record.task_ref, "taskId": record.task_id,
                        "launchKey": launch_key, "seq": ev.seq, "at": ev.at, "eventKind": ev.kind, "event": ev.raw,
                    }),
                )
            })
            .collect();
        let (key, rec, term) = (
            launch_key.to_string(),
            record.clone(),
            terminal.map(|(k, v, g)| (k.to_string(), v, g)),
        );

        self.ctx
            .db
            .write_immediate(WritePriority::P1, move |txn| {
                let binding = read_cursor_json::<DurableLaunchRecord>(txn,&format!("run_launch:{}",rec.run_id))?.ok_or("missing launch")?.require_binding()?;
                if key != launch_cursor_key_from_binding(rec.run_id,&binding) {return Err("launch changed".into());}
                let existing: Option<PersistedCursor> = read_cursor_json(txn, &key)?;
                let was_term = existing.as_ref().is_some_and(|c| c.terminal);
                let mut host_seq = existing.as_ref().map(|c| c.host_seq).unwrap_or(0);
                let applied_seq = existing.as_ref().map(|c| c.applied_seq).unwrap_or(0);
                let existing_gap = existing.as_ref().and_then(|c| c.event_gap.clone());
                if was_term {
                    return Ok((host_seq, Vec::new()));
                }
                let mut last_eng = existing.as_ref().and_then(|c| c.engine_event_seq);
                let is_term = term.is_some();
                let mut new_gap = existing_gap;
                let mut items = Vec::new();
                for (seq, payload) in prepared {
                    if seq <= host_seq {
                        let raw: String = txn.query_row("SELECT e.payload_json FROM housekeeping_cursor h JOIN engine_event e ON e.seq = CAST(h.value AS INTEGER) WHERE h.key = ?",
                            [format!("{key}:event:{seq}")], |row| row.get(0)).map_err(|e|e.to_string())?;
                        let stored:Value = serde_json::from_str(&raw).map_err(|e|e.to_string())?;
                        if stored != payload { return Err(format!("Conflicting launch event {seq}")); }
                    } else {
                        items.push((Some(seq), "run_host.event".to_string(),payload));
                    }
                }
                if let Some((kind, mut payload, gap)) = term {
                    // A terminal push can reach the executor before its first replay response.
                    payload["launchKey"] = json!(key);
                    new_gap = gap;
                    items.push((None, kind, payload));
                }
                let mut out = Vec::with_capacity(items.len());
                for (seq_opt, kind, payload) in items {
                    if seq_opt.is_none() && new_gap.is_none() && payload["lastSeq"].as_u64() != Some(host_seq) {
                        return Err("terminal frontier changed".to_owned());
                    }
                    let eng = insert_engine_event_tx(
                        txn,
                        &kind,
                        Some(rec.task_ref),
                        Some(rec.run_id),
                        &payload,
                        &now,
                    )?;
                    if let Some(s) = seq_opt {
                        if s != host_seq + 1 { return Err("Noncontiguous custody batch".into()); }
                        upsert_cursor_json(txn,&format!("{key}:event:{s}"), &eng, &now)?;
                        host_seq = s;
                    }
                    last_eng = Some(eng);
                    out.push(SupervisionEvent {
                        seq: eng,
                        kind,
                        run_id: Some(rec.run_id),
                        payload,
                    });
                }
                if !out.is_empty() {
                    let cur = PersistedCursor {
                        host_seq,
                        applied_seq,
                        engine_event_seq: last_eng,
                        terminal: is_term || was_term,
                        event_gap: new_gap,
                    };
                    upsert_cursor_json(txn, &key, &cur, &now)?;
                }
                Ok((host_seq, out))
            })
            .await
    }

    async fn finalize_terminal_run(
        &mut self,
        root_dir: &PrivateDir,
        record: RunHostRecord,
        host_dir_name: String,
        outcome: (Option<RunHostExitRecord>, Option<String>),
        observed_at: Option<Instant>,
    ) -> Result<(), String> {
        let (exit, crash_reason) = outcome;
        let (run_id, lk) = (record.run_id, launch_cursor_key(&record));
        let existing = self
            .ctx
            .load_cursor::<PersistedCursor>(lk.clone())
            .await
            .map_err(|e| format!("read terminal host cursor: {e}"))?;
        let committed_before = existing.as_ref().map(|c| c.host_seq).unwrap_or(0);
        let applied_before = existing.as_ref().map(|c| c.applied_seq).unwrap_or(0);
        let t = self.runs.entry(run_id).or_insert_with(|| {
            TrackedRun::new(
                record.clone(),
                host_dir_name.clone(),
                lk.clone(),
                committed_before,
            )
        });
        t.summary.last_seq = committed_before;
        t.summary.applied_seq = t.summary.applied_seq.max(applied_before);
        let (status, exit_summary, detail) = match (&exit, &crash_reason) {
            (Some(e), _) => (SupervisedStatus::Exited, Some(ExitSummary::from(e)), None),
            (None, Some(r)) => (SupervisedStatus::Crashed, None, Some(r.clone())),
            _ => return Err("missing terminal outcome".into()),
        };
        if existing.as_ref().is_some_and(|c| c.terminal) {
            self.storage_errors.clear_dedup(Some(run_id));
            t.summary.event_gap = existing.as_ref().and_then(|c| c.event_gap.clone());
            t.transition(&self.watcher, &self.ctx, status, exit_summary, detail);
            // Another engine already committed the terminal event in SQLite; wake local subscribers to replay it.
            self.ctx.wake_subscribers();
            return Ok(());
        }
        // Gap recovery: re-read events.jsonl from offset 0 starting at committed DB cursor.
        let (recovered_events, mut final_seq, next_offset, invalid_reason) = match root_dir
            .open_subdir(&host_dir_name)
            .and_then(|d| d.read_events("events.jsonl", 0, 0))
        {
            Ok(r) => {
                let damage = if !r.complete_tail {
                    Some("missing or partial terminal log".to_owned())
                } else if r.last_seq < committed_before {
                    Some("terminal log lost previously committed events".to_owned())
                } else {
                    None
                };
                (r.events, r.last_seq, r.next_byte_offset, damage)
            }
            Err(StorageError::Invalid(msg)) if exit.is_some() => {
                let first_seen = {
                    let t = self.runs.get_mut(&run_id).unwrap();
                    *t.gap_first_seen.get_or_insert_with(Instant::now)
                };
                if first_seen.elapsed() < self.ctx.config.event_gap_grace {
                    self.record_storage_error(run_id, format!("closeout events read: {msg}"))
                        .await;
                    if let Some(t) = self.runs.get_mut(&run_id) {
                        t.ensure_watches(&self.watcher, root_dir.path(), false);
                    }
                    return Ok(());
                }
                (Vec::new(), committed_before, 0, Some(msg))
            }
            Err(err) => {
                self.record_storage_error(run_id, format!("closeout events read: {err}"))
                    .await;
                return Ok(());
            }
        };

        let mut terminal_gap: Option<EventGap> = None;
        let batch_events = recovered_events;
        if let Some(ref e) = exit {
            if invalid_reason.is_some() || e.last_seq != final_seq {
                if invalid_reason.is_none() && e.last_seq > final_seq {
                    let first_seen = {
                        let t = self.runs.get_mut(&run_id).unwrap();
                        *t.gap_first_seen.get_or_insert_with(Instant::now)
                    };
                    if first_seen.elapsed() < self.ctx.config.event_gap_grace {
                        // Commit any contiguous events already readable without prematurely locking terminal state.
                        if !batch_events.is_empty() {
                            if let Ok((committed_seq, committed)) = self
                                .commit_run_batch(&record, &lk, batch_events, None)
                                .await
                            {
                                final_seq = final_seq.max(committed_seq);
                                if let Some(t) = self.runs.get_mut(&run_id) {
                                    t.summary.last_seq = final_seq;
                                    t.byte_offset = next_offset;
                                    self.ctx.sync_summary(&mut t.summary);
                                }
                                if committed.is_empty() && committed_seq > committed_before {
                                    self.ctx.wake_subscribers();
                                } else {
                                    for ev in committed {
                                        let _ = self.ctx.event_tx.send(ev);
                                    }
                                }
                            }
                        }
                        self.record_storage_error(
                            run_id,
                            format!(
                                "closeout event gap: committed seq {final_seq} < exit.lastSeq {}",
                                e.last_seq
                            ),
                        )
                        .await;
                        if let Some(t) = self.runs.get_mut(&run_id) {
                            t.ensure_watches(&self.watcher, root_dir.path(), false);
                        }
                        return Ok(());
                    }
                }
                terminal_gap = Some(EventGap {
                    committed_seq: final_seq,
                    exit_last_seq: e.last_seq,
                    reason: invalid_reason.clone(),
                });
            }
        }
        if exit.is_none() && invalid_reason.is_some() {
            terminal_gap = Some(EventGap {
                committed_seq: committed_before,
                exit_last_seq: final_seq,
                reason: invalid_reason.clone(),
            });
        }
        self.storage_errors.clear_dedup(Some(run_id));
        let (kind, payload) = if let Some(ref e) = exit {
            let mut p = json!({
                "runId": run_id, "taskRef": record.task_ref, "taskId": record.task_id, "lastSeq": final_seq,
                "exit": {
                    "code": e.code, "timedOut": e.timed_out, "notFound": e.not_found,
                    "stopped": e.stopped, "stoppedByPlane": e.stopped_by_plane,
                    "sessionId": e.session_id, "lastSeq": e.last_seq, "finishedAt": e.finished_at,
                    "error": e.error, "egressCounts": e.egress_counts,
                },
            });
            if let Some(ref gap) = terminal_gap {
                p["eventGap"] = serde_json::to_value(gap).unwrap_or_else(|_| {
                    json!({ "committedSeq": gap.committed_seq, "exitLastSeq": gap.exit_last_seq })
                });
            }
            ("run_host.exited", p)
        } else {
            (
                "run_host.crashed",
                json!({
                    "runId": run_id, "taskRef": record.task_ref, "taskId": record.task_id,
                    "pid": record.pid, "lastSeq": final_seq, "reason": crash_reason.as_deref().unwrap_or("crashed"),
                }),
            )
        };
        let (committed_seq, events) = self
            .commit_run_batch(
                &record,
                &lk,
                batch_events,
                Some((kind, payload, terminal_gap.clone())),
            )
            .await
            .map_err(|e| format!("save {kind}: {e}"))?;
        if let Some(obs) = observed_at {
            self.ctx
                .metrics
                .record_run_host_event_lag_ms(obs.elapsed().as_millis() as u64);
        }
        if let Some(t) = self.runs.get_mut(&run_id) {
            t.gap_first_seen = None;
            t.summary.last_seq = committed_seq.max(final_seq);
            t.summary.event_gap = terminal_gap;
            t.byte_offset = next_offset;
            t.transition(&self.watcher, &self.ctx, status, exit_summary, detail);
        }
        if events.is_empty() {
            // Another engine won the terminal commit inside the DB transaction; wake local subscribers to replay.
            self.ctx.wake_subscribers();
        } else {
            for ev in events {
                let _ = self.ctx.event_tx.send(ev);
            }
        }
        Ok(())
    }

    async fn record_storage_error(&mut self, run_id: i64, reason: String) {
        if let Some(t) = self.runs.get_mut(&run_id) {
            if t.summary.status != SupervisedStatus::StorageError
                || t.summary.detail.as_deref() != Some(reason.as_str())
            {
                t.transition(
                    &self.watcher,
                    &self.ctx,
                    SupervisedStatus::StorageError,
                    None,
                    Some(reason.clone()),
                );
            }
        }
        let now = Instant::now();
        if !self.storage_errors.should_emit(
            Some(run_id),
            &reason,
            now,
            self.ctx.config.storage_error_window,
        ) {
            return;
        }
        let task_ref = self.runs.get(&run_id).map(|t| t.record.task_ref);
        if self
            .ctx
            .emit_event(
                "run_host.storage_error",
                task_ref,
                Some(run_id),
                json!({ "runId": run_id, "reason": reason }),
            )
            .await
            .is_ok()
        {
            self.storage_errors
                .record_emitted(Some(run_id), reason, now);
        }
    }

    async fn handoff_inner(&mut self, req: HandoffRequest) -> Result<HandoffResult, (u16, String)> {
        if let Some(target_id) = req.run_id {
            if target_id <= 0 {
                return Err((400, "invalid run id".into()));
            }
            if let Some(existing_key) = self.handed_off_launches.get(&target_id) {
                if req
                    .launch_key
                    .as_deref()
                    .is_some_and(|wanted| wanted != existing_key)
                {
                    return Err((409, "handoff launch mismatch".into()));
                }
                return Ok(HandoffResult {
                    handed_off: vec![target_id],
                    handed_off_launches: vec![HandedOffLaunch {
                        run_id: target_id,
                        launch_key: existing_key.clone(),
                    }],
                });
            }
            let tracked_meta = self.runs.get(&target_id).map(|t| {
                (
                    t.record.task_ref,
                    t.record.task_id.clone(),
                    t.summary.last_seq,
                )
            });
            let expected_key = req.launch_key.clone();
            let instance_id = self.ctx.instance_id.clone();
            let (launch_key, event) = self
                .ctx
                .db
                .write_immediate(WritePriority::P0, move |txn| {
                    let binding = read_cursor_json::<DurableLaunchRecord>(
                        txn,
                        &format!("run_launch:{target_id}"),
                    )?
                    .ok_or_else(|| "409:missing handoff launch".to_string())?
                    .require_binding()
                    .map_err(|e| format!("409:{e}"))?;
                    let computed_key = launch_cursor_key_from_binding(target_id, &binding);
                    if expected_key
                        .as_deref()
                        .is_some_and(|wanted| wanted != computed_key)
                    {
                        return Err("409:handoff launch changed".into());
                    }
                    let mut task_ref = tracked_meta.as_ref().map(|m| m.0);
                    let mut task_id = tracked_meta.as_ref().map(|m| m.1.clone());
                    let has_run_table = txn
                        .query_row(
                            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='run'",
                            [],
                            |_| Ok(true),
                        )
                        .optional()
                        .map_err(|e| e.to_string())?
                        .unwrap_or(false);
                    if has_run_table {
                        let row: Option<(Option<i64>, Option<String>)> = txn
                            .query_row(
                                "SELECT task_ref, outcome FROM run WHERE id = ?1",
                                [target_id],
                                |r| Ok((r.get(0)?, r.get(1)?)),
                            )
                            .optional()
                            .map_err(|e| e.to_string())?;
                        if let Some((db_task_ref, outcome)) = row {
                            if outcome.is_some() {
                                return Err("409:run already closed".into());
                            }
                            if task_ref.is_none() {
                                task_ref = db_task_ref;
                            }
                            if task_id.is_none() {
                                if let Some(tr) = db_task_ref {
                                    task_id = txn
                                        .query_row(
                                            "SELECT external_id FROM task_ref WHERE id = ?1",
                                            [tr],
                                            |r| r.get::<_, String>(0),
                                        )
                                        .optional()
                                        .ok()
                                        .flatten();
                                }
                            }
                        }
                    }
                    let last_seq = match tracked_meta.as_ref() {
                        Some((_, _, seq)) => *seq,
                        None => read_cursor_json::<PersistedCursor>(txn, &computed_key)?
                            .map(|c| c.host_seq)
                            .unwrap_or(0),
                    };
                    let payload = json!({
                        "runId": target_id,
                        "taskRef": task_ref,
                        "taskId": task_id,
                        "pid": binding.pid,
                        "lastSeq": last_seq,
                        "launchKey": computed_key,
                        "engineInstance": instance_id,
                    });
                    let seq = insert_engine_event_tx(
                        txn,
                        "run_host.handed_off",
                        task_ref,
                        Some(target_id),
                        &payload,
                        &now_iso_utc(),
                    )?;
                    Ok((
                        computed_key,
                        SupervisionEvent {
                            seq,
                            kind: "run_host.handed_off".into(),
                            run_id: Some(target_id),
                            payload,
                        },
                    ))
                })
                .await
                .map_err(|e| {
                    if let Some(msg) = e.strip_prefix("409:") {
                        (409, msg.to_string())
                    } else {
                        (500, e)
                    }
                })?;
            self.handed_off_launches
                .insert(target_id, launch_key.clone());
            if let Some(t) = self.runs.get_mut(&target_id) {
                t.transition(
                    &self.watcher,
                    &self.ctx,
                    SupervisedStatus::HandedOff,
                    None,
                    None,
                );
            }
            let _ = self.ctx.event_tx.send(event);
            return Ok(HandoffResult {
                handed_off: vec![target_id],
                handed_off_launches: vec![HandedOffLaunch {
                    run_id: target_id,
                    launch_key,
                }],
            });
        }

        let mut pending = self
            .runs
            .values()
            .filter(|t| t.summary.status == SupervisedStatus::Alive)
            .map(|t| {
                (
                    t.record.run_id,
                    t.record.task_ref,
                    t.launch_key.clone(),
                    json!({
                        "runId": t.record.run_id, "taskRef": t.record.task_ref, "taskId": t.record.task_id,
                        "pid": t.record.pid, "lastSeq": t.summary.last_seq,
                        "launchKey": t.launch_key, "engineInstance": self.ctx.instance_id,
                    }),
                )
            })
            .collect::<Vec<_>>();
        pending.sort_by_key(|r| r.0);
        let events = self
            .ctx
            .db
            .write_immediate(WritePriority::P0, move |txn| {
                let mut events = Vec::new();
                for (id, task, key, payload) in pending {
                    let binding =
                        read_cursor_json::<DurableLaunchRecord>(txn, &format!("run_launch:{id}"))?
                            .ok_or("missing handoff launch")?
                            .require_binding()?;
                    if key != launch_cursor_key_from_binding(id, &binding) {
                        return Err("handoff launch changed".into());
                    }
                    let seq = insert_engine_event_tx(
                        txn,
                        "run_host.handed_off",
                        Some(task),
                        Some(id),
                        &payload,
                        &now_iso_utc(),
                    )?;
                    events.push((
                        id,
                        key,
                        SupervisionEvent {
                            seq,
                            kind: "run_host.handed_off".into(),
                            run_id: Some(id),
                            payload,
                        },
                    ));
                }
                Ok(events)
            })
            .await
            .map_err(|e| (500, e))?;
        self.handed_off = true;
        let mut ids = Vec::new();
        let mut launches = Vec::new();
        for (id, key, event) in events {
            ids.push(id);
            launches.push(HandedOffLaunch {
                run_id: id,
                launch_key: key.clone(),
            });
            self.handed_off_launches.insert(id, key);
            if let Some(t) = self.runs.get_mut(&id) {
                t.transition(
                    &self.watcher,
                    &self.ctx,
                    SupervisedStatus::HandedOff,
                    None,
                    None,
                );
            }
            let _ = self.ctx.event_tx.send(event);
        }
        Ok(HandoffResult {
            handed_off: ids,
            handed_off_launches: launches,
        })
    }

    fn unwatch_all(&mut self) {
        for slot in [
            &mut self.state_dir_watch,
            &mut self.run_hosts_root_watch,
            &mut self.runner_procs_root_watch,
        ] {
            if let Some(w) = slot.take() {
                self.watcher.unwatch(w.handle);
            }
        }
        for t in self.runs.values_mut() {
            t.unwatch(&self.watcher);
        }
    }
}

// ---- Narrow Domain Route Handler (Role-Isolated, ID-Only Proofs) -----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProveAbsenceReq {
    run_id: i64,
    mode: RunAbsenceMode,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProveHolderGoneReq {
    runner: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StopRunReq {
    #[serde(default)]
    launch_key: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    mode: Option<StopMode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AckAppliedReq {
    seq: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RegisterLaunchReq {
    phase: DurableLaunchPhase,
    #[serde(default)]
    host_dir_name: Option<String>,
    #[serde(default)]
    spec_digest: Option<String>,
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    started: Option<String>,
}

fn parse_query_u64(query: Option<&str>, key: &str) -> u64 {
    query
        .and_then(|q| {
            q.split('&').find_map(|pair| {
                let (k, v) = pair.split_once('=')?;
                (k == key).then(|| v.parse::<u64>().ok()).flatten()
            })
        })
        .unwrap_or(0)
}

fn ok_json<T: Serialize>(val: &T) -> (u16, Value) {
    (200, serde_json::to_value(val).unwrap_or_else(|_| json!({})))
}

fn summary_for_role(role: Role, summary: &TrackedRunSummary) -> Value {
    if role == Role::Executor {
        return json!(summary);
    }
    let mut public = json!({
        "runId": summary.run_id, "taskRef": summary.task_ref, "taskId": summary.task_id,
        "role": summary.role, "provider": summary.provider, "lastSeq": summary.last_seq,
        "status": summary.status, "stopRequested": summary.stop_requested,
    });
    if let Some(exit) = &summary.exit {
        public["exit"] = json!(exit);
    }
    if let Some(gap) = &summary.event_gap {
        public["eventGap"] =
            json!({"committedSeq": gap.committed_seq, "exitLastSeq": gap.exit_last_seq});
    }
    public
}

pub async fn handle_supervision_route(
    role: Role,
    method: &str,
    path: &str,
    body: Value,
    handle: &SupervisionHandle,
) -> Option<(u16, Value)> {
    let (clean_path, query) = match path.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path, None),
    };
    match (method, clean_path) {
        ("GET", "/v1/supervise/runs") => Some((
            200,
            json!({ "runs": handle.list_runs().iter().map(|s| summary_for_role(role,s)).collect::<Vec<_>>() }),
        )),
        ("POST", "/v1/supervise/reconcile") if role == Role::Executor => {
            let requested = body
                .get("runId")
                .and_then(Value::as_i64)
                .filter(|id| *id > 0);
            Some(match handle.reconcile_report(requested).await {
                Ok(report) => ok_json(&report),
                Err(e) if e.contains("handed off") => (503, json!({ "error": e })),
                Err(e) => (500, json!({ "error": e })),
            })
        }
        ("POST", "/v1/supervise/handoff") if role == Role::Executor => {
            let req = if body.is_null() {
                Ok(HandoffRequest::default())
            } else {
                serde_json::from_value::<HandoffRequest>(body)
            };
            Some(match req {
                Ok(r) => match handle.handoff_with_request(r).await {
                    Ok(h) => (
                        200,
                        json!({
                            "handedOff": h.handed_off,
                            "handedOffLaunches": h.handed_off_launches,
                        }),
                    ),
                    Err((st, e)) => (st, json!({ "error": e })),
                },
                Err(e) => (400, json!({ "error": format!("invalid input: {e}") })),
            })
        }
        ("POST", "/v1/liveness/prove-absence") if role == Role::Executor => {
            match serde_json::from_value::<ProveAbsenceReq>(body) {
                Ok(req) if req.run_id > 0 => {
                    Some(ok_json(&handle.prove_absence(req.run_id, req.mode).await))
                }
                Ok(_) => Some((400, json!({ "error": "invalid run id" }))),
                Err(e) => Some((400, json!({ "error": format!("invalid input: {e}") }))),
            }
        }
        ("POST", "/v1/liveness/prove-holder-gone") if role == Role::Executor => {
            match serde_json::from_value::<ProveHolderGoneReq>(body) {
                Ok(req) if !req.runner.is_empty() && !req.runner.contains('\0') => {
                    Some(ok_json(&handle.prove_holder_gone(req.runner).await))
                }
                Ok(_) => Some((400, json!({ "error": "invalid runner name" }))),
                Err(e) => Some((400, json!({ "error": format!("invalid input: {e}") }))),
            }
        }
        _ => {
            let rest = clean_path.strip_prefix("/v1/supervise/runs/")?;
            if method == "GET" && !rest.contains('/') {
                let Some(run_id) = rest.parse::<i64>().ok().filter(|&id| id > 0) else {
                    return Some((400, json!({ "error": "invalid run id" })));
                };
                return Some(handle.get_run_summary(run_id).map_or_else(
                    || (404, json!({ "error": "run not found" })),
                    |s| (200, summary_for_role(role, &s)),
                ));
            }
            if method == "GET" && role == Role::Executor {
                if let Some(id_str) = rest.strip_suffix("/exit") {
                    let Some(run_id) = id_str.parse::<i64>().ok().filter(|&id| id > 0) else {
                        return Some((400, json!({ "error": "invalid run id" })));
                    };
                    return Some(match handle.read_run_exit(run_id).await {
                        Ok(Some(exit)) => ok_json(&exit),
                        Ok(None) => (404, json!({ "error": "exit record not present" })),
                        Err((st, msg)) => (st, json!({ "error": msg })),
                    });
                }
                if let Some(id_str) = rest.strip_suffix("/events") {
                    let Some(run_id) = id_str.parse::<i64>().ok().filter(|&id| id > 0) else {
                        return Some((400, json!({ "error": "invalid run id" })));
                    };
                    let after_seq = parse_query_u64(query, "afterSeq");
                    return Some(
                        match handle.read_run_events_with_state(run_id, after_seq).await {
                            Ok((events, summary, applied_seq, ingested_seq)) => (
                                200,
                                json!({
                                    "runId": run_id,
                                    "summary": summary,
                                    "appliedSeq": applied_seq,
                                    "ingestedSeq": ingested_seq,
                                    "events": events,
                                }),
                            ),
                            Err(e) => (500, json!({ "error": e })),
                        },
                    );
                }
            }
            if method == "POST" && role == Role::Executor {
                if let Some(id_str) = rest.strip_suffix("/ack") {
                    let Some(run_id) = id_str.parse::<i64>().ok().filter(|&id| id > 0) else {
                        return Some((400, json!({ "error": "invalid run id" })));
                    };
                    let req: AckAppliedReq = match serde_json::from_value(body) {
                        Ok(v) => v,
                        Err(e) => {
                            return Some((400, json!({ "error": format!("invalid input: {e}") })))
                        }
                    };
                    return Some(match handle.ack_applied_seq(run_id, req.seq).await {
                        Ok(applied_seq) => (
                            200,
                            json!({ "ok": true, "runId": run_id, "appliedSeq": applied_seq }),
                        ),
                        Err((st, msg)) => (st, json!({ "error": msg })),
                    });
                }
                if let Some(id_str) = rest.strip_suffix("/launch") {
                    let Some(run_id) = id_str.parse::<i64>().ok().filter(|&id| id > 0) else {
                        return Some((400, json!({ "error": "invalid run id" })));
                    };
                    let req: RegisterLaunchReq = match serde_json::from_value(body) {
                        Ok(v) => v,
                        Err(e) => {
                            return Some((400, json!({ "error": format!("invalid input: {e}") })))
                        }
                    };
                    let rec = DurableLaunchRecord {
                        phase: req.phase,
                        host_dir_name: req.host_dir_name,
                        spec_digest: req.spec_digest,
                        pid: req.pid,
                        started: req.started,
                    };
                    return Some(match handle.register_launch(run_id, rec).await {
                        Ok(summary) => (
                            200,
                            json!({ "ok": true, "runId": run_id, "summary": summary }),
                        ),
                        Err((st, msg)) => (st, json!({ "error": msg })),
                    });
                }
                let id_str = rest.strip_suffix("/stop")?;
                let Some(run_id) = id_str.parse::<i64>().ok().filter(|&id| id > 0) else {
                    return Some((400, json!({ "error": "invalid run id" })));
                };
                let req = if body.is_null() {
                    StopRunReq::default()
                } else {
                    match serde_json::from_value::<StopRunReq>(body) {
                        Ok(v) => v,
                        Err(e) => {
                            return Some((400, json!({ "error": format!("invalid input: {e}") })))
                        }
                    }
                };
                let res = handle
                    .request_bound_stop(
                        run_id,
                        req.reason.unwrap_or_else(|| "operator stop".to_string()),
                        req.mode.unwrap_or(StopMode::SafePoint),
                        req.launch_key,
                    )
                    .await;
                return Some(match res {
                    Ok(()) => (200, json!({ "ok": true, "runId": run_id })),
                    Err(e) => (409, json!({ "error": e })),
                });
            }
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::liveness::test_support::FakeProbe;
    use crate::liveness::{IdentityProvider, NativeProcessProbe};
    use crate::runhost_watch::{
        credential_digest, runner_process_filename, seal_runner_process_record, RunnerProcessEntry,
        RunnerProcessRecord, RunnerProcessRole,
    };
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;

    const BOOT_A: &str = "0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b";

    fn mkdir_700(path: &Path) {
        std::fs::create_dir_all(path).expect("mkdir");
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).expect("chmod 700");
    }

    fn scratch_state_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tr-sup-{label}-{}", uuid::Uuid::new_v4()));
        mkdir_700(&dir);
        let real = std::fs::canonicalize(dir).expect("canonicalize");
        mkdir_700(&real.join(RUN_HOSTS_DIR));
        real
    }

    fn setup_host_fixture(
        state_dir: &Path,
        run_id: i64,
        pid: u32,
        started: &str,
        protocol_v: u32,
    ) -> (PathBuf, String, String) {
        let root_path = state_dir.join(RUN_HOSTS_DIR);
        if !root_path.exists() {
            mkdir_700(&root_path);
        }
        let host_name = format!("run-{run_id}-abc12345");
        let host_path = root_path.join(&host_name);
        if !host_path.exists() {
            mkdir_700(&host_path);
        }
        let root = PrivateDir::open_root(state_dir, RUN_HOSTS_DIR).expect("open root");
        let host = root.open_subdir(&host_name).expect("open host");

        let spec_json = json!({
            "v": protocol_v, "runId": run_id, "runtimeDist": "/tmp/dist",
            "hostDir": host.path().display().to_string(), "transport": "plain",
            "file": "/bin/echo", "args": ["hi"], "env": {}, "secretEnv": [],
            "owner": format!("run-{run_id}"),
        });
        let spec_bytes = serde_json::to_vec_pretty(&spec_json).unwrap();
        let digest = sha256_hex(&spec_bytes);
        host.write_atomic("spec.json", &spec_bytes)
            .expect("write spec");

        let rec = json!({
            "v": 1, "runId": run_id,
            "hostDir": host.path().display().to_string(),
            "specPath": host.path().join("spec.json").display().to_string(),
            "specDigest": digest, "runtimeDist": "/tmp/dist",
            "pid": pid, "started": started, "role": "builder", "provider": "claude",
            "taskRef": 99, "taskId": format!("t-{run_id}"), "lastSeq": 0,
        });
        root.write_atomic(
            &format!("run-{run_id}.json"),
            &serde_json::to_vec_pretty(&rec).unwrap(),
        )
        .expect("write pointer");
        (host_path, host_name, digest)
    }

    async fn open_test_db(state_dir: &Path, metrics: Arc<EngineMetrics>) -> Arc<EngineDb> {
        let db = EngineDb::open(&state_dir.join("orders.db"), 2, metrics, false).expect("open db");
        db.write_immediate(WritePriority::P0, |txn| {
            txn.execute_batch(
                "CREATE TABLE engine_event (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, repo TEXT,
                    task_ref INTEGER, run_id INTEGER, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE service_cursor (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE run (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, lease_id TEXT NOT NULL,
                    runner TEXT NOT NULL, parent_run INTEGER, worktree TEXT, outcome TEXT,
                    started_at TEXT NOT NULL, finished_at TEXT, provider_started_at TEXT
                );
                CREATE TABLE claim (
                    lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, lease_generation INTEGER NOT NULL,
                    runner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, released_at TEXT
                );
                CREATE TABLE run_process (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, pid INTEGER,
                    host TEXT NOT NULL, process_group INTEGER NOT NULL, observed_at TEXT NOT NULL,
                    exited_at TEXT, boot_id TEXT, container TEXT, container_empty_at TEXT, machine_id TEXT
                );
                CREATE TABLE runner (
                    name TEXT PRIMARY KEY, host TEXT NOT NULL, credential_hash TEXT NOT NULL,
                    registered_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, retired_at TEXT
                );
                CREATE TABLE watch_lease (
                    runner TEXT NOT NULL, repo TEXT NOT NULL, owner TEXT NOT NULL, generation INTEGER NOT NULL,
                    started_at TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL,
                    PRIMARY KEY (runner, repo)
                );",
            )
            .map_err(|e| e.to_string())
        })
        .await
        .expect("create schema");
        db
    }

    async fn next_event_matching<F>(
        rx: &mut broadcast::Receiver<SupervisionEvent>,
        pred: F,
    ) -> SupervisionEvent
    where
        F: Fn(&SupervisionEvent) -> bool,
    {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, rx.recv()).await {
                Ok(Ok(ev)) if pred(&ev) => return ev,
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                _ => break,
            }
        }
        panic!("timed out waiting for expected supervision event");
    }

    fn test_machine() -> MachineContext {
        MachineContext {
            machine_id: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()),
            hosts: vec!["workstation.local".to_string()],
            current_pid: std::process::id(),
        }
    }

    async fn record_bound_launch(
        db: &Arc<EngineDb>,
        run_id: i64,
        host_name: &str,
        digest: &str,
        pid: u32,
        started: &str,
    ) {
        let rec = DurableLaunchRecord {
            phase: DurableLaunchPhase::HostLaunchStarted,
            host_dir_name: Some(host_name.to_string()),
            spec_digest: Some(digest.to_string()),
            pid: Some(pid),
            started: Some(started.to_string()),
        };
        db.write_immediate(WritePriority::P0, move |txn| {
            record_durable_launch(txn, run_id, &rec)
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn proof_routes_accept_ids_only_read_engine_state_and_revalidate_under_boundary() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let state_dir = scratch_state_dir("high2-proofs");
        mkdir_700(&state_dir.join(RUNNER_PROCESS_DIR));
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let machine = test_machine();

        db.write_immediate(WritePriority::P0, |txn| {
            txn.execute(
                "INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at)
                 VALUES ('lease-10', 10, 1, 'w-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z')",
                [],
            ).map_err(|e| e.to_string())?;
            txn.execute(
                "INSERT INTO run (id, task_ref, lease_id, runner, started_at)
                 VALUES (10, 10, 'lease-10', 'w-1', '2026-01-01T00:00:00.000Z')",
                [],
            ).map_err(|e| e.to_string())?;
            record_durable_launch(txn, 10, &DurableLaunchRecord {
                phase: DurableLaunchPhase::BeforeHostSpawn,
                host_dir_name: None, spec_digest: None, pid: None, started: None,
            })?;
            txn.execute(
                "INSERT INTO runner (name, host, credential_hash, registered_at, heartbeat_at)
                 VALUES ('w-1', 'workstation.local', ?1, '2026-10-29T12:00:00.000Z', '2026-10-29T12:00:00.000Z')",
                ["b".repeat(64)],
            ).map_err(|e| e.to_string())?;
            Ok(())
        }).await.unwrap();

        let holder = RunnerHolder {
            name: "w-1".to_string(),
            host: "workstation.local".to_string(),
            registered_at: "2026-10-29T12:00:00.000Z".to_string(),
            credential_hash: "b".repeat(64),
        };
        let make_sealed = |pid: u32| {
            seal_runner_process_record(
                &RunnerProcessRecord {
                    v: 1,
                    runner: holder.name.clone(),
                    host: holder.host.clone(),
                    registered_at: holder.registered_at.clone(),
                    credential: credential_digest(&holder.credential_hash),
                    processes: vec![RunnerProcessEntry {
                        pid,
                        role: RunnerProcessRole::Up,
                        started: "2026-10-29T11:59:59.000Z".to_string(),
                    }],
                    signature: None,
                },
                &holder.credential_hash,
            )
        };
        PrivateDir::open_root(&state_dir, RUNNER_PROCESS_DIR)
            .unwrap()
            .write_atomic(
                &runner_process_filename("w-1"),
                &serde_json::to_vec(&make_sealed(4700)).unwrap(),
            )
            .unwrap();

        // Default config (owned_subprocesses = None) MUST refuse absence proofs — never supply Some(0).
        let (untracked_handle, untracked_task) = RunHostSupervisor::spawn(
            SupervisorConfig::new(state_dir.clone(), machine.clone()),
            db.clone(),
            metrics.clone(),
            probe.clone(),
        )
        .unwrap();
        let (st, body) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/liveness/prove-absence",
            json!({ "runId": 10, "mode": "processless-claim" }),
            &untracked_handle,
        )
        .await
        .unwrap();
        assert_eq!(
            (
                st,
                body["outcome"].as_str(),
                body["blockers"][0]["code"].as_str()
            ),
            (200, Some("not-proven"), Some("owned-subprocesses-unknown"))
        );
        untracked_handle.shutdown();
        let _ = untracked_task.await;

        // With engine-owned subprocess registry attached, prove_absence reads the real live count.
        let owned_regs = OwnedSubprocessRegistry::new();
        let mut cfg = SupervisorConfig::new(state_dir.clone(), machine.clone());
        cfg.owned_subprocesses = Some(owned_regs.clone());
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics.clone(), probe.clone()).unwrap();

        let (st, _) = handle_supervision_route(
            Role::Executor, "POST", "/v1/liveness/prove-absence",
            json!({ "runId": 10, "mode": "recovery-before-redispatch", "hostRecord": { "status": "crashed" } }),
            &handle,
        ).await.unwrap();
        assert_eq!(st, 400);

        let (st, _) = handle_supervision_route(
            Role::Executor, "POST", "/v1/liveness/prove-holder-gone",
            json!({ "runner": "w-1", "databaseFile": "/tmp/fake.db", "credentialHash": "f".repeat(64) }),
            &handle,
        ).await.unwrap();
        assert_eq!(st, 400);

        assert!(handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/liveness/process",
            json!({"pid": 1}),
            &handle
        )
        .await
        .is_none());

        let live_child = owned_regs.track(10);
        let (st, body) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/liveness/prove-absence",
            json!({ "runId": 10, "mode": "processless-claim" }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(
            (
                st,
                body["outcome"].as_str(),
                body["blockers"][0]["code"].as_str()
            ),
            (200, Some("not-proven"), Some("owned-subprocesses-active"))
        );
        drop(live_child);

        let (st, body) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/liveness/prove-absence",
            json!({ "runId": 10, "mode": "processless-claim" }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!((st, body["outcome"].as_str()), (200, Some("proven-absent")));

        db.write_immediate(WritePriority::P0, |txn| {
            record_durable_launch(
                txn,
                10,
                &DurableLaunchRecord {
                    phase: DurableLaunchPhase::HostLaunchStarted,
                    host_dir_name: None,
                    spec_digest: None,
                    pid: None,
                    started: None,
                },
            )
        })
        .await
        .unwrap();
        let (st, body) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/liveness/prove-absence",
            json!({ "runId": 10, "mode": "recovery-before-redispatch" }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!((st, body["outcome"].as_str()), (200, Some("not-proven")));

        let (st, body) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/liveness/prove-holder-gone",
            json!({ "runner": "w-1" }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!((st, body["gone"].as_str()), (200, Some("gone")));

        let wt_dir = state_dir.join("wt-race");
        std::fs::create_dir(&wt_dir).unwrap();
        let wt_str = wt_dir.display().to_string();
        db.write_immediate(WritePriority::P0, move |txn| {
            txn.execute("UPDATE run SET worktree = ?1 WHERE id = 10", [wt_str])
                .map_err(|e| e.to_string())?;
            record_durable_launch(
                txn,
                10,
                &DurableLaunchRecord {
                    phase: DurableLaunchPhase::BeforeHostSpawn,
                    host_dir_name: None,
                    spec_digest: None,
                    pid: None,
                    started: None,
                },
            )
        })
        .await
        .unwrap();

        // Shared closure-backed probe for racing file/DB mutations inside proof boundaries.
        struct HookProbe {
            on_exists: Box<dyn Fn(u32) -> crate::liveness::ProcessExistence + Send + Sync>,
            on_boot: Box<dyn Fn() -> Option<String> + Send + Sync>,
        }
        impl ProcessProbe for HookProbe {
            fn exists(&self, pid: u32) -> crate::liveness::ProcessExistence {
                (self.on_exists)(pid)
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
                (self.on_boot)()
            }
        }

        // Worktree occupancy race (NO SQLite change): file appears after preflight check_worktree_occupancy;
        // transaction re-observes worktree and refuses.
        let occ_path = state_dir.join("wt-race.occupancy");
        let (occ_w, wt_calls) = (occ_path.clone(), Arc::new(AtomicUsize::new(0)));
        let wt_probe = Arc::new(HookProbe {
            on_exists: Box::new(|pid| {
                if pid == 9191 {
                    crate::liveness::ProcessExistence::Present
                } else {
                    crate::liveness::ProcessExistence::Absent
                }
            }),
            on_boot: Box::new(move || {
                if wt_calls.fetch_add(1, Ordering::SeqCst) == 1 {
                    let _ = std::fs::write(
                        &occ_w,
                        json!({
                            "pid": 9191, "host": "workstation.local", "bootId": BOOT_A,
                            "token": "live-tok", "machineId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        })
                        .to_string(),
                    );
                }
                Some(BOOT_A.to_string())
            }),
        });
        let mut wt_cfg = SupervisorConfig::new(state_dir.clone(), machine.clone());
        wt_cfg.owned_subprocesses = Some(owned_regs.clone());
        let (wt_handle, wt_task) =
            RunHostSupervisor::spawn(wt_cfg, db.clone(), metrics.clone(), wt_probe).unwrap();
        let (wt_race_proof, wt_acted) = wt_handle
            .prove_absence_under_claim_boundary(
                10,
                RunAbsenceMode::RecoveryBeforeRedispatch,
                |_, _| Ok(true),
            )
            .await;
        assert_eq!(wt_acted, None);
        assert!(matches!(
            wt_race_proof,
            AbsenceProof::NotProven { ref blockers }
                if matches!(blockers.as_slice(), [AbsenceBlocker::WorktreeHeld { by: 9191, .. }])
        ));
        wt_handle.shutdown();
        let _ = wt_task.await;
        let _ = std::fs::remove_file(&occ_path);

        // Signed runner-process file race (NO SQLite change): preflight passes on call #1, then inside
        // BEGIN IMMEDIATE the signed file mutates and takeover refuses.
        let rp_calls = Arc::new(AtomicUsize::new(0));
        let (rp_calls_c, rp_dir_c, rp_fname) = (
            rp_calls.clone(),
            state_dir.clone(),
            runner_process_filename("w-1"),
        );
        let rp_next = serde_json::to_vec(&make_sealed(4701)).unwrap();
        let rp_probe = Arc::new(HookProbe {
            on_exists: Box::new(move |_| {
                if rp_calls_c.fetch_add(1, Ordering::SeqCst) == 1 {
                    let d = PrivateDir::open_root(&rp_dir_c, RUNNER_PROCESS_DIR).unwrap();
                    let _ = d.write_atomic(&rp_fname, &rp_next);
                }
                crate::liveness::ProcessExistence::Absent
            }),
            on_boot: Box::new(|| Some(BOOT_A.to_string())),
        });
        let (rp_handle, rp_task) = RunHostSupervisor::spawn(
            SupervisorConfig::new(state_dir.clone(), machine.clone()),
            db.clone(),
            metrics.clone(),
            rp_probe,
        )
        .unwrap();
        let (rp_race_proof, rp_acted) = rp_handle
            .prove_holder_gone_under_takeover_boundary("w-1".to_string(), |_, _| Ok(true))
            .await;
        assert_eq!(rp_acted, None);
        assert!(rp_calls.load(Ordering::SeqCst) >= 2);
        assert!(
            matches!(rp_race_proof, HolderGoneProof::NotGone { ref why } if why.contains("changed during the exit proof"))
        );
        rp_handle.shutdown();
        let _ = rp_task.await;

        // SQLite state change during proof still blocks both claim and takeover boundaries.
        let db_race = |sql: &'static str| {
            let (p1, p2) = (state_dir.join("orders.db"), state_dir.join("orders.db"));
            Arc::new(HookProbe {
                on_exists: Box::new(move |_| {
                    let _ = Connection::open(&p1).unwrap().execute_batch(sql);
                    crate::liveness::ProcessExistence::Absent
                }),
                on_boot: Box::new(move || {
                    let _ = Connection::open(&p2).unwrap().execute_batch(sql);
                    Some(BOOT_A.to_string())
                }),
            })
        };
        let mut db_race_cfg = SupervisorConfig::new(state_dir.clone(), machine.clone());
        db_race_cfg.owned_subprocesses = Some(owned_regs);
        let (claim_h, claim_t) = RunHostSupervisor::spawn(
            db_race_cfg,
            db.clone(),
            metrics.clone(),
            db_race(
                "UPDATE run SET provider_started_at = '2026-12-08T01:00:00.000Z' WHERE id = 10;",
            ),
        )
        .unwrap();
        let (race_proof, acted) = claim_h
            .prove_absence_under_claim_boundary(
                10,
                RunAbsenceMode::RecoveryBeforeRedispatch,
                |_, _| Ok(true),
            )
            .await;
        assert_eq!(acted, None);
        assert_eq!(
            race_proof,
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::StateChangedDuringProof]
            }
        );
        claim_h.shutdown();
        let _ = claim_t.await;

        let (takeover_h, takeover_t) = RunHostSupervisor::spawn(
            SupervisorConfig::new(state_dir.clone(), machine),
            db.clone(),
            metrics,
            db_race(
                "UPDATE runner SET registered_at = '2026-12-08T02:00:00.000Z' WHERE name = 'w-1';",
            ),
        )
        .unwrap();
        let (holder_race, took_over) = takeover_h
            .prove_holder_gone_under_takeover_boundary("w-1".to_string(), |_, _| Ok(true))
            .await;
        assert_eq!(took_over, None);
        assert!(
            matches!(holder_race, HolderGoneProof::NotGone { ref why } if why.contains("changed during exit proof"))
        );
        takeover_h.shutdown();
        let _ = takeover_t.await;

        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn event_cursor_commits_atomically_recovers_gaps_on_failure_and_persists_across_restart()
    {
        let state_dir = scratch_state_dir("high4-cursor");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796718000:123456");
        probe.set_alive(4100, IdentityProvider::DarwinLibproc, &started);
        let (_, host_name, digest) = setup_host_fixture(&state_dir, 101, 4100, &started, 1);
        record_bound_launch(&db, 101, &host_name, &digest, 4100, &started).await;

        let cfg = SupervisorConfig {
            state_dir: state_dir.clone(),
            machine: test_machine(),
            safety_liveness_interval: Duration::from_millis(120),
            absence_grace: DEFAULT_ABSENCE_GRACE,
            storage_error_window: DEFAULT_STORAGE_ERROR_WINDOW,
            event_gap_grace: DEFAULT_EVENT_GAP_GRACE,
            owned_subprocesses: None,
        };
        let (handle, task) =
            RunHostSupervisor::spawn(cfg.clone(), db.clone(), metrics.clone(), probe.clone())
                .unwrap();
        let mut rx = handle.subscribe();
        assert_eq!(
            handle.reconcile().await.unwrap()[0].status,
            SupervisedStatus::Alive
        );

        db.write_immediate(WritePriority::P0, |txn| {
            txn.execute_batch("CREATE TRIGGER fail_writes BEFORE INSERT ON engine_event BEGIN SELECT RAISE(ABORT, 'fault'); END;")
                .map_err(|e| e.to_string())
        }).await.unwrap();

        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let host = root.open_subdir(&host_name).unwrap();
        let ev1 = r#"{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"agent-spawned","pid":4101,"group":true}"#;
        let ev2 = r#"{"v":1,"seq":2,"at":"2026-12-08T00:00:02.000Z","kind":"session","sessionId":"sess-101"}"#;
        host.write_atomic("events.jsonl", format!("{ev1}\n{ev2}\n").as_bytes())
            .unwrap();
        let exit_json = json!({
            "v": 1, "runId": 101, "hostPid": 4100, "hostStarted": started,
            "specDigest": digest, "code": 0, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false,
            "stdout": "SECRET_STDOUT", "stderr": "SECRET_STDERR",
            "sessionId": "sess-101", "lastSeq": 2, "egressCounts": null,
            "finishedAt": "2026-12-08T00:00:03.000Z", "error": null
        });
        host.write_atomic("exit.json", &serde_json::to_vec(&exit_json).unwrap())
            .unwrap();

        let during_fault = handle.reconcile().await.unwrap();
        assert_eq!(
            (during_fault[0].last_seq, during_fault[0].status),
            (0, SupervisedStatus::Alive)
        );

        db.write_immediate(WritePriority::P0, |txn| {
            txn.execute_batch("DROP TRIGGER fail_writes;")
                .map_err(|e| e.to_string())
        })
        .await
        .unwrap();

        let after_fix = handle.reconcile().await.unwrap();
        assert_eq!(
            (after_fix[0].last_seq, after_fix[0].status),
            (2, SupervisedStatus::Exited)
        );

        let e1 = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.event" && e.payload["seq"] == 1
        })
        .await;
        let e2 = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.event" && e.payload["seq"] == 2
        })
        .await;
        let exited = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.exited" && e.run_id == Some(101)
        })
        .await;
        assert!(e1.seq < e2.seq && e2.seq < exited.seq);
        assert!(e1.payload["launchKey"].is_string());
        assert_eq!(exited.payload["launchKey"], e1.payload["launchKey"]);
        let public =
            filter_role_event(Role::Console, exited.seq, &exited.kind, &exited.payload).unwrap();
        assert!(public.payload.get("launchKey").is_none());

        let (st, detail) = handle_supervision_route(
            Role::Console,
            "GET",
            "/v1/supervise/runs/101",
            json!(null),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(
            (
                st,
                detail["status"].as_str(),
                detail["exit"]["code"].as_i64()
            ),
            (200, Some("exited"), Some(0))
        );
        let raw_detail = serde_json::to_string(&detail).unwrap();
        assert!(
            !raw_detail.contains("SECRET_STDOUT")
                && !raw_detail.contains("SECRET_STDERR")
                && !raw_detail.contains("\"stdout\"")
                && !raw_detail.contains("\"stderr\"")
        );

        let count_before: i64 = db
            .read(Duration::from_secs(2), false, |c| {
                c.query_row(
                    "SELECT COUNT(*) FROM engine_event WHERE run_id = 101",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        handle.shutdown();
        let _ = task.await;

        let (handle2, task2) = RunHostSupervisor::spawn(cfg, db.clone(), metrics, probe).unwrap();
        let runs2 = handle2.reconcile().await.unwrap();
        assert_eq!(
            (runs2[0].status, runs2[0].last_seq),
            (SupervisedStatus::Exited, 2)
        );
        let count_after: i64 = db
            .read(Duration::from_secs(2), false, |c| {
                c.query_row(
                    "SELECT COUNT(*) FROM engine_event WHERE run_id = 101",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(count_before, count_after);

        handle2.shutdown();
        let _ = task2.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn backstop_rearms_root_watch_and_role_stream_recovers_broadcast_lag_from_db() {
        let state_dir = scratch_state_dir("lag-backstop");
        std::fs::remove_dir(state_dir.join(RUN_HOSTS_DIR)).unwrap();
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796718500:0");
        probe.set_alive(4800, IdentityProvider::DarwinLibproc, &started);

        let cfg = SupervisorConfig {
            state_dir: state_dir.clone(),
            machine: test_machine(),
            safety_liveness_interval: Duration::from_millis(80),
            absence_grace: DEFAULT_ABSENCE_GRACE,
            storage_error_window: DEFAULT_STORAGE_ERROR_WINDOW,
            event_gap_grace: DEFAULT_EVENT_GAP_GRACE,
            owned_subprocesses: None,
        };
        let (handle, task) =
            RunHostSupervisor::spawn_with_cap(cfg, db.clone(), metrics, probe, 2).unwrap();
        let mut exec_rx = handle.subscribe_role_events(Role::Executor, 0);
        let mut console_rx = handle.subscribe_role_events(Role::Console, 0);

        let (_, host_name, digest) = setup_host_fixture(&state_dir, 202, 4800, &started, 1);
        record_bound_launch(&db, 202, &host_name, &digest, 4800, &started).await;
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let host = root.open_subdir(&host_name).unwrap();
        let mut lines = String::new();
        for s in 1..=8 {
            lines.push_str(&format!(
                r#"{{"v":1,"seq":{s},"at":"2026-12-08T00:00:0{s}.000Z","kind":"stdout","data":"SECRET_LAG_{s}"}}"#
            ));
            lines.push('\n');
        }
        host.write_atomic("events.jsonl", lines.as_bytes()).unwrap();
        let exit_json = json!({
            "v": 1, "runId": 202, "hostPid": 4800, "hostStarted": started,
            "specDigest": digest, "code": 1, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false,
            "stdout": "SECRET_EXIT_OUT", "stderr": "SECRET_EXIT_ERR",
            "sessionId": "sess-202", "lastSeq": 8, "egressCounts": null,
            "finishedAt": "2026-12-08T00:00:09.000Z", "error": "RAW_EXIT_ERROR"
        });
        host.write_atomic("exit.json", &serde_json::to_vec(&exit_json).unwrap())
            .unwrap();

        let mut seen = BTreeSet::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while seen.len() < 8 && tokio::time::Instant::now() < deadline {
            if let Ok(Some(ev)) =
                tokio::time::timeout(Duration::from_millis(400), exec_rx.recv()).await
            {
                if ev.event == "run_host.event" {
                    if let Some(s) = ev.payload["seq"].as_u64() {
                        seen.insert(s);
                    }
                }
            }
        }
        assert_eq!(seen, (1..=8).collect::<BTreeSet<_>>());

        // Console stream through the same lag replay must receive ONLY summary events (no stdout/stderr/raw error).
        let mut console_events = Vec::new();
        let c_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < c_deadline {
            if let Ok(Some(ev)) =
                tokio::time::timeout(Duration::from_millis(250), console_rx.recv()).await
            {
                let done = ev.event == "run_host.exited";
                console_events.push(ev);
                if done {
                    break;
                }
            }
        }
        assert!(console_events.iter().any(|e| e.event == "run_host.exited"));
        for ev in &console_events {
            assert_ne!(ev.event, "run_host.event");
            let s = serde_json::to_string(&ev.payload).unwrap();
            assert!(
                !s.contains("SECRET_LAG")
                    && !s.contains("SECRET_EXIT")
                    && !s.contains("RAW_EXIT_ERROR")
                    && !s.contains("sess-202"),
                "console event leaked raw payload: {s}"
            );
            if ev.event == "run_host.exited" {
                assert_eq!(ev.payload["exit"]["hasError"], json!(true));
            }
        }

        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn supervisor_detects_real_crash_enforces_handoff_and_serves_ipc_socketpair() {
        use crate::ipc::{make_engine_state, serve_role_stream, RoleRouter};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixStream;
        use zeroize::Zeroizing;

        let state_dir = scratch_state_dir("real-crash-ipc");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let state = make_engine_state(db.clone(), metrics.clone(), 205).unwrap();
        let probe = Arc::new(NativeProcessProbe);

        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let cpid = child.id();
        let started = probe.identity(cpid, None).unwrap();
        let (host_dir, host_name, digest) = setup_host_fixture(&state_dir, 303, cpid, &started, 1);
        record_bound_launch(&db, 303, &host_name, &digest, cpid, &started).await;

        let cfg = SupervisorConfig {
            state_dir: state_dir.clone(),
            machine: test_machine(),
            safety_liveness_interval: Duration::from_millis(120),
            absence_grace: DEFAULT_ABSENCE_GRACE,
            storage_error_window: DEFAULT_STORAGE_ERROR_WINDOW,
            event_gap_grace: DEFAULT_EVENT_GAP_GRACE,
            owned_subprocesses: None,
        };
        let (sup_handle, sup_task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics, probe).unwrap();
        let mut rx = sup_handle.subscribe();
        let role_events_rx = sup_handle.subscribe_role_events(Role::Executor, 0);

        let sup_for_router = sup_handle.clone();
        let router: RoleRouter = Arc::new(move |role, method, path, body| {
            let h = sup_for_router.clone();
            Box::pin(async move { handle_supervision_route(role, &method, &path, body, &h).await })
        });
        let (server_stream, client_stream) = UnixStream::pair().unwrap();
        let (stop_tx, stop_rx) = watch::channel(false);
        let ipc_task = tokio::spawn(serve_role_stream(
            Role::Executor,
            server_stream,
            Zeroizing::new("1:suptoken".to_string()),
            state,
            Some(router),
            Some(role_events_rx),
            stop_rx,
        ));

        assert!(handle_supervision_route(
            Role::Console,
            "POST",
            "/v1/supervise/runs/303/stop",
            json!({}),
            &sup_handle
        )
        .await
        .is_none());

        let _ = sup_handle.reconcile().await.unwrap();

        let (r, mut w) = tokio::io::split(client_stream);
        let mut lines = BufReader::new(r).lines();
        w.write_all(b"{\"id\":1,\"token\":\"1:suptoken\",\"method\":\"GET\",\"path\":\"/v1/supervise/runs\"}\n").await.unwrap();
        let mut saw_resp = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(Some(line))) =
                tokio::time::timeout(Duration::from_millis(500), lines.next_line()).await
            {
                let v: Value = serde_json::from_str(&line).unwrap();
                if v.get("id") == Some(&json!(1)) {
                    assert_eq!(
                        (v["status"].as_u64(), v["body"]["runs"][0]["runId"].as_i64()),
                        (Some(200), Some(303))
                    );
                    saw_resp = true;
                    break;
                }
            }
        }
        assert!(saw_resp);

        let _ = child.kill();
        let _ = child.wait();
        let crashed = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.crashed" && e.run_id == Some(303)
        })
        .await;
        assert_eq!(crashed.payload["pid"], cpid);

        let self_started = NativeProcessProbe
            .identity(std::process::id(), None)
            .unwrap();
        let (host_dir_2, host_name_2, digest_2) =
            setup_host_fixture(&state_dir, 404, std::process::id(), &self_started, 1);
        record_bound_launch(
            &db,
            404,
            &host_name_2,
            &digest_2,
            std::process::id(),
            &self_started,
        )
        .await;
        let _ = sup_handle.reconcile().await.unwrap();
        assert_eq!(sup_handle.handoff().await.unwrap(), vec![404]);
        assert!(!host_dir_2.join("stop.json").exists() && !host_dir.join("stop.json").exists());

        let _ = stop_tx.send(true);
        sup_handle.shutdown();
        drop(w);
        drop(lines);
        let _ = ipc_task.await;
        let _ = sup_task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn supervisor_request_stop_refuses_unbound_launch_and_writes_stop_for_valid_launch() {
        let state_dir = scratch_state_dir("stop-revalidate");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796719000:0");
        probe.set_alive(4900, IdentityProvider::DarwinLibproc, &started);
        let (host_dir, host_name, digest) = setup_host_fixture(&state_dir, 501, 4900, &started, 1);

        db.write_immediate(WritePriority::P0, |txn| {
            txn.execute(
                "INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at)
                 VALUES ('lease-501', 501, 1, 'w-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z')",
                [],
            ).map_err(|e| e.to_string())?;
            txn.execute(
                "INSERT INTO run (id, task_ref, lease_id, runner, started_at)
                 VALUES (501, 501, 'lease-501', 'w-1', '2026-01-01T00:00:00.000Z')",
                [],
            ).map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
        .unwrap();

        let mut cfg = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg.owned_subprocesses = Some(OwnedSubprocessRegistry::new());
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics, probe.clone()).unwrap();

        // 1. Missing run_launch row MUST refuse stop, reconcile (never Alive/Crashed), and absence proof.
        assert!(handle
            .request_stop(501, "stop", StopMode::SafePoint)
            .await
            .is_err());
        assert!(handle.reconcile().await.unwrap().is_empty());
        probe.remove(4900);
        assert!(matches!(
            handle.prove_absence(501, RunAbsenceMode::RecoveryBeforeRedispatch).await,
            AbsenceProof::NotProven { ref blockers }
                if blockers.iter().any(|b| matches!(b, AbsenceBlocker::HostStorageError { .. }))
        ));
        probe.set_alive(4900, IdentityProvider::DarwinLibproc, &started);

        // 2. Corrupt/unreadable run_launch row MUST refuse stop, reconcile, and absence proof.
        db.write_immediate(WritePriority::P0, |txn| {
            txn.execute(
                "INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES ('run_launch:501', '{corrupt', '2026-01-01T00:00:00.000Z')",
                [],
            ).map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
        .unwrap();
        assert!(handle
            .request_stop(501, "stop", StopMode::SafePoint)
            .await
            .is_err());
        assert!(handle.reconcile().await.unwrap().is_empty());
        assert_eq!(
            handle
                .prove_absence(501, RunAbsenceMode::RecoveryBeforeRedispatch)
                .await,
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::EngineStateUnavailable]
            }
        );

        // 3. Partial or mismatched bindings (every field required; no omitted fields) MUST refuse.
        for bad in [
            DurableLaunchRecord {
                phase: DurableLaunchPhase::HostLaunchStarted,
                host_dir_name: None,
                spec_digest: Some(digest.clone()),
                pid: Some(4900),
                started: Some(started.clone()),
            },
            DurableLaunchRecord {
                phase: DurableLaunchPhase::HostLaunchStarted,
                host_dir_name: Some(host_name.clone()),
                spec_digest: None,
                pid: Some(4900),
                started: Some(started.clone()),
            },
            DurableLaunchRecord {
                phase: DurableLaunchPhase::HostLaunchStarted,
                host_dir_name: Some(host_name.clone()),
                spec_digest: Some(digest.clone()),
                pid: None,
                started: Some(started.clone()),
            },
            DurableLaunchRecord {
                phase: DurableLaunchPhase::HostLaunchStarted,
                host_dir_name: Some(host_name.clone()),
                spec_digest: Some(digest.clone()),
                pid: Some(4900),
                started: None,
            },
            DurableLaunchRecord {
                phase: DurableLaunchPhase::HostLaunchStarted,
                host_dir_name: Some(host_name.clone()),
                spec_digest: Some("f".repeat(64)),
                pid: Some(4900),
                started: Some(started.clone()),
            },
            DurableLaunchRecord {
                phase: DurableLaunchPhase::BeforeHostSpawn,
                host_dir_name: None,
                spec_digest: None,
                pid: None,
                started: None,
            },
        ] {
            db.write_immediate(WritePriority::P0, move |txn| {
                record_durable_launch(txn, 501, &bad)
            })
            .await
            .unwrap();
            assert!(handle
                .request_stop(501, "stop", StopMode::SafePoint)
                .await
                .is_err());
            assert!(handle.reconcile().await.unwrap().is_empty());
            probe.remove(4900);
            assert!(!handle
                .prove_absence(501, RunAbsenceMode::RecoveryBeforeRedispatch)
                .await
                .is_proven_absent());
            probe.set_alive(4900, IdentityProvider::DarwinLibproc, &started);
        }
        assert!(!host_dir.join("stop.json").exists());

        // 4. Spec disagreeing with durable launch (incl. tampered v:99) or matching unsupported v:99
        //    MUST refuse stop and NEVER write stop.json.
        record_bound_launch(&db, 501, &host_name, &digest, 4900, &started).await;
        let orig_spec = std::fs::read(host_dir.join("spec.json")).unwrap();
        let root_501 = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let host_501 = root_501.open_subdir(&host_name).unwrap();
        host_501
            .write_atomic(
                "spec.json",
                &serde_json::to_vec(&json!({
                    "v": 99, "runId": 501, "runtimeDist": "/tmp/dist",
                    "hostDir": host_dir.display().to_string(), "transport": "plain",
                    "file": "/bin/echo", "args": ["tampered"], "env": {}, "secretEnv": [], "owner": "run-501",
                }))
                .unwrap(),
            )
            .unwrap();
        assert!(handle
            .request_stop(501, "stop", StopMode::SafePoint)
            .await
            .is_err());
        assert!(!host_dir.join("stop.json").exists());
        host_501.write_atomic("spec.json", &orig_spec).unwrap();

        let (host_dir_502, host_name_502, digest_502) =
            setup_host_fixture(&state_dir, 502, 4901, &started, 99);
        probe.set_alive(4901, IdentityProvider::DarwinLibproc, &started);
        record_bound_launch(&db, 502, &host_name_502, &digest_502, 4901, &started).await;
        assert!(handle
            .request_stop(502, "stop", StopMode::SafePoint)
            .await
            .is_err());
        assert!(!host_dir_502.join("stop.json").exists());

        // 5. Complete matching durable launch binding authorizes stop, adoption, and crashed-host absence.
        handle
            .request_stop(501, "stop", StopMode::SafePoint)
            .await
            .expect("stop succeeds");
        assert!(host_dir.join("stop.json").exists());
        handle
            .request_stop(501, "stop", StopMode::SafePoint)
            .await
            .expect("lost reply can retry");
        let stops: i64 = db.read(Duration::from_secs(2), false, |c| c.query_row(
            "SELECT COUNT(*) FROM engine_event WHERE kind='run_host.stop_requested' AND run_id=501", [], |row|row.get(0)
        ).map_err(|e|e.to_string())).await.unwrap();
        assert_eq!(stops, 1);
        assert!(handle
            .request_bound_stop(
                501,
                "other".into(),
                StopMode::Hard,
                Some("different-launch".into())
            )
            .await
            .is_err());

        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(host_dir.join("events.jsonl"))
            .unwrap();
        std::fs::set_permissions(
            host_dir.join("events.jsonl"),
            std::fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        writeln!(f, r#"{{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"stop-received","reason":"stop"}}"#).unwrap();
        let runs = handle.reconcile().await.unwrap();
        assert_eq!(runs.iter().find(|r| r.run_id == 501).unwrap().last_seq, 1);
        assert_eq!(
            runs.iter().find(|r| r.run_id == 502).unwrap().status,
            SupervisedStatus::UnsupportedVersion
        );

        let mut terminal = handle.subscribe();
        probe.remove(4900);
        assert!(!handle
            .prove_absence(501, RunAbsenceMode::RecoveryBeforeRedispatch)
            .await
            .is_proven_absent());
        // With the launch-scoped reducer seal present, the same process proof authorizes recovery.
        let seal = launch_cursor_key_from_binding(
            501,
            &LaunchBinding {
                pid: 4900,
                started: started.clone(),
                spec_digest: digest.clone(),
                host_dir_name: host_name.clone(),
            },
        )
        .replacen("run_host_cursor:", "host-sealed:", 1);
        db.write_immediate(WritePriority::P0, move |txn| {
            txn.execute(
                "INSERT INTO service_cursor VALUES (?,1,'2026-12-08T00:00:01Z')",
                [seal],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
        .unwrap();
        assert!(handle
            .prove_absence(501, RunAbsenceMode::RecoveryBeforeRedispatch)
            .await
            .is_proven_absent());

        handle.reconcile().await.unwrap();
        let crashed = next_event_matching(&mut terminal, |e| {
            e.kind == "run_host.crashed" && e.run_id == Some(501)
        })
        .await;
        let binding = handle.ctx.load_launch_binding(501).await.unwrap();
        assert_eq!(
            crashed.payload["launchKey"],
            launch_cursor_key_from_binding(501, &binding)
        );
        let public =
            filter_role_event(Role::Console, crashed.seq, &crashed.kind, &crashed.payload).unwrap();
        assert!(public.payload.get("launchKey").is_none());
        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn console_summary_omits_private_fields_and_rejects_nested_scalars() {
        let private = "/private/custody-sentinel";
        let summary = TrackedRunSummary {
            run_id: 5,
            task_ref: 3,
            task_id: "build".into(),
            role: "builder".into(),
            provider: "codex".into(),
            pid: 123,
            started: private.into(),
            spec_digest: private.into(),
            last_seq: 4,
            applied_seq: 2,
            status: SupervisedStatus::StorageError,
            stop_requested: false,
            exit: None,
            event_gap: Some(EventGap {
                committed_seq: 2,
                exit_last_seq: 4,
                reason: Some(private.into()),
            }),
            host_gone: None,
            detail: Some(private.into()),
        };
        assert_eq!(
            summary_for_role(Role::Console, &summary),
            json!({
                "runId":5,"taskRef":3,"taskId":"build","role":"builder","provider":"codex","lastSeq":4,
                "status":"storage-error","stopRequested":false,"eventGap":{"committedSeq":2,"exitLastSeq":4}
            })
        );
        assert_eq!(
            summary_for_role(Role::Executor, &summary)["detail"],
            private
        );
        let malformed = json!({"runId":{"path":private},"taskId":[private],"detail":private});
        for kind in CONSOLE_SUMMARY_KINDS {
            assert_eq!(
                filter_role_event(Role::Console, 11, kind, &malformed)
                    .unwrap()
                    .payload,
                json!({"engineEventSeq":11})
            );
            assert_eq!(
                filter_role_event(Role::Executor, 11, kind, &malformed)
                    .unwrap()
                    .payload["detail"],
                private
            );
        }
    }

    #[tokio::test]
    async fn role_event_stream_replays_on_attach_holds_on_replay_error_and_filters_console() {
        let state_dir = scratch_state_dir("replay-role-filter");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));

        let (handle, task) = RunHostSupervisor::spawn_with_cap(
            SupervisorConfig::new(state_dir.clone(), test_machine()),
            db.clone(),
            metrics,
            probe,
            2,
        )
        .unwrap();

        // Commit events BEFORE any subscriber attaches (including raw stdout, stderr, provider stream-event, and exited).
        let now = now_iso_utc();
        let seeded: Vec<(&str, Value)> = vec![
            (
                "run_host.adopted",
                json!({
                    "runId": 77, "taskRef": 7, "taskId": "t-77", "pid": 5100,
                    "started": "darwin:x:1:0", "runtimeDist": "/secret/dist",
                    "role": "builder", "provider": "claude", "lastSeq": 0
                }),
            ),
            (
                "run_host.event",
                json!({
                    "runId": 77, "seq": 1, "eventKind": "stdout",
                    "event": { "v": 1, "seq": 1, "kind": "stdout", "data": "SECRET_STDOUT" }
                }),
            ),
            (
                "run_host.event",
                json!({
                    "runId": 77, "seq": 2, "eventKind": "stderr",
                    "event": { "v": 1, "seq": 2, "kind": "stderr", "data": "SECRET_STDERR" }
                }),
            ),
            (
                "run_host.event",
                json!({
                    "runId": 77, "seq": 3, "eventKind": "stream-event",
                    "event": { "v": 1, "seq": 3, "kind": "stream-event", "event": { "providerSecret": "SECRET_PROVIDER" } }
                }),
            ),
            ("runner_process.changed", json!({ "hint": true })),
            (
                "run_host.exited",
                json!({
                    "runId": 77, "taskRef": 7, "taskId": "t-77", "lastSeq": 3,
                    "exit": {
                        "code": 1, "timedOut": false, "notFound": false,
                        "stopped": false, "stoppedByPlane": false,
                        "sessionId": "sess-secret", "lastSeq": 3,
                        "finishedAt": "2026-12-08T00:00:05.000Z",
                        "error": "RAW_SECRET_ERR", "egressCounts": { "blocked": 1 }
                    }
                }),
            ),
        ];
        db.write_immediate(WritePriority::P0, move |txn| {
            for (kind, payload) in seeded {
                insert_engine_event_tx(txn, kind, Some(7), Some(77), &payload, &now)?;
            }
            Ok(())
        })
        .await
        .unwrap();

        // 1. Late-attaching Executor replays all 6 pre-existing events immediately on attach (no lag needed).
        let mut exec_rx = handle.subscribe_role_events(Role::Executor, 0);
        let mut exec_seqs = Vec::new();
        for _ in 0..6 {
            let ev = tokio::time::timeout(Duration::from_secs(2), exec_rx.recv())
                .await
                .expect("executor attach replay timeout")
                .expect("open");
            exec_seqs.push(ev.payload["engineEventSeq"].as_i64().unwrap());
        }
        assert_eq!(exec_seqs, vec![1, 2, 3, 4, 5, 6]);

        // 2. Late-attaching Executor from cursor 3 replays strictly seq > 3.
        let mut exec_tail = handle.subscribe_role_events(Role::Executor, 3);
        let mut tail_seqs = Vec::new();
        for _ in 0..3 {
            let ev = tokio::time::timeout(Duration::from_secs(2), exec_tail.recv())
                .await
                .expect("tail replay timeout")
                .expect("open");
            tail_seqs.push(ev.payload["engineEventSeq"].as_i64().unwrap());
        }
        assert_eq!(tail_seqs, vec![4, 5, 6]);

        // 3. Late-attaching Console replays ONLY summary events (adopted + summary exited); zero raw payloads.
        let mut console_rx = handle.subscribe_role_events(Role::Console, 0);
        let c1 = tokio::time::timeout(Duration::from_secs(2), console_rx.recv())
            .await
            .expect("console adopted")
            .expect("open");
        let c2 = tokio::time::timeout(Duration::from_secs(2), console_rx.recv())
            .await
            .expect("console exited")
            .expect("open");
        assert_eq!(
            (c1.event.as_str(), c2.event.as_str()),
            ("run_host.adopted", "run_host.exited")
        );
        assert_eq!(c2.payload["exit"]["hasError"], json!(true));
        let console_dump = serde_json::to_string(&json!([c1.payload, c2.payload])).unwrap();
        for forbidden in [
            "SECRET_STDOUT",
            "SECRET_STDERR",
            "SECRET_PROVIDER",
            "RAW_SECRET_ERR",
            "sess-secret",
            "/secret/dist",
            "egressCounts",
        ] {
            assert!(
                !console_dump.contains(forbidden),
                "console replay leaked {forbidden}: {console_dump}"
            );
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(120), console_rx.recv())
                .await
                .is_err()
        );

        // 4. Failed lag/gap replay read MUST hold delivery and retry from cursor without letting a later live event advance past the gap.
        let now2 = now_iso_utc();
        db.write_immediate(WritePriority::P0, move |txn| {
            for seq in [7i64, 8, 9, 10] {
                let p = json!({ "runId": 77, "seq": seq, "eventKind": "stdout", "event": { "data": format!("gap-{seq}") } });
                insert_engine_event_tx(txn, "run_host.event", Some(7), Some(77), &p, &now2)?;
            }
            txn.execute_batch("ALTER TABLE engine_event RENAME TO engine_event_bak;")
                .map_err(|e| e.to_string())
        })
        .await
        .unwrap();

        // Overflow broadcast (cap=2 -> Lagged) and send live seq 10 while DB replay is failing:
        // subscriber must NOT deliver seq 10 or advance cursor past 6.
        for seq in [7i64, 8, 9, 10] {
            let _ = handle.ctx.event_tx.send(SupervisionEvent {
                seq,
                kind: "run_host.event".to_string(),
                run_id: Some(77),
                payload: json!({ "runId": 77, "seq": seq }),
            });
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(180), exec_rx.recv()) // guard: bound negative wait proving delivery stays held during failed replay
                .await
                .is_err(),
            "subscriber advanced past gap while replay failed"
        );

        // Restore engine_event: subscriber retries from cursor 6 and delivers 7, 8, 9, 10 in exact order.
        db.write_immediate(WritePriority::P0, |txn| {
            txn.execute_batch("ALTER TABLE engine_event_bak RENAME TO engine_event;")
                .map_err(|e| e.to_string())
        })
        .await
        .unwrap();
        let mut recovered = Vec::new();
        for _ in 0..4 {
            let ev = tokio::time::timeout(Duration::from_secs(2), exec_rx.recv())
                .await
                .expect("gap recovery timeout")
                .expect("open");
            recovered.push(ev.payload["engineEventSeq"].as_i64().unwrap());
        }
        assert_eq!(recovered, vec![7, 8, 9, 10]);

        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn reconcile_reports_blocked_adoption_then_lists_the_live_host() {
        let state_dir = scratch_state_dir("blocked-adoption");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let pid = std::process::id();
        let started = format!("darwin:{BOOT_A}:1796723100:22");
        probe.set_alive(pid, IdentityProvider::DarwinLibproc, &started);
        let (_, name, digest) = setup_host_fixture(&state_dir, 601, pid, &started, 1);
        record_bound_launch(&db, 601, &name, &digest, pid, &started).await;

        // Block even the initial scan. Release only after the explicit request has replied.
        let path = state_dir.join("orders.db");
        let (locked, ready) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let conn = rusqlite::Connection::open(path).unwrap();
            conn.execute_batch("BEGIN IMMEDIATE").unwrap();
            locked.send(()).unwrap();
            wait.recv().unwrap();
            conn.execute_batch("COMMIT").unwrap();
        });
        ready.await.unwrap();
        let cfg = SupervisorConfig::new(state_dir.clone(), test_machine());
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics.clone(), probe).unwrap();
        let reconcile = || {
            handle_supervision_route(
                Role::Executor,
                "POST",
                "/v1/supervise/reconcile",
                json!({"runId": 601}),
                &handle,
            )
        };
        let (status, blocked) = reconcile().await.unwrap();
        release.send(()).unwrap();
        holder.join().unwrap();
        let (_, retried) = reconcile().await.unwrap();
        handle.shutdown();
        task.await.unwrap();
        db.shutdown();
        std::fs::remove_dir_all(state_dir).unwrap();

        assert!(metrics.snapshot().sqlite_busy_retries > 0);
        assert_eq!(status, 200);
        assert_eq!(blocked["runs"], json!([]));
        assert_eq!(blocked["failed"][0]["runId"], 601, "{blocked}");
        assert_eq!(blocked["failed"][0]["transient"], true);
        assert!(blocked["failed"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("adopt"));
        assert_eq!(retried["failed"], json!([]));
        assert_eq!(retried["runs"][0]["runId"], 601);
        assert_eq!(retried["runs"][0]["status"], "alive");
    }

    #[tokio::test]
    async fn repeated_event_errors_and_missing_pointers_release_run_watches() {
        fn watches(run: &TrackedRun) -> (bool, bool, bool) {
            (
                run.dir_watch.is_some(),
                run.events_watch.is_some(),
                run.pid_watched,
            )
        }

        let state_dir = scratch_state_dir("storage-watches");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let pid = std::process::id();
        let started = format!("darwin:{BOOT_A}:1796723100:22");
        probe.set_alive(pid, IdentityProvider::DarwinLibproc, &started);
        let (_, name, digest) = setup_host_fixture(&state_dir, 601, pid, &started, 1);
        record_bound_launch(&db, 601, &name, &digest, pid, &started).await;
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let host = root.open_subdir(&name).unwrap();
        host.write_atomic("events.jsonl", b"invalid\n").unwrap();
        // Drive the actor directly so no queued watch hint can race these checks.
        let cfg = SupervisorConfig::new(state_dir.clone(), test_machine());
        let (mut actor, _rx) =
            RunHostSupervisor::prepare(cfg, db.clone(), metrics, probe, 8).unwrap();
        for _ in 0..2 {
            actor.reconcile_run(&root, 601, None).await.unwrap();
            assert_eq!(
                actor.runs[&601].summary.status,
                SupervisedStatus::StorageError
            );
        }
        let repeated_error = watches(&actor.runs[&601]);

        host.write_atomic("events.jsonl", b"").unwrap();
        actor.reconcile_run(&root, 601, None).await.unwrap();
        assert_eq!(watches(&actor.runs[&601]), (true, true, true));

        // Closeout grace deliberately watches the damaged log until the pointer vanishes.
        let exit = json!({
            "v": 1, "runId": 601, "hostPid": pid, "hostStarted": started,
            "specDigest": digest, "code": 0, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false, "stdout": "", "stderr": "",
            "lastSeq": 1, "finishedAt": "2026-12-08T00:00:04.000Z",
        });
        host.write_atomic("exit.json", exit.to_string().as_bytes())
            .unwrap();
        actor.reconcile_run(&root, 601, None).await.unwrap();
        assert_eq!(watches(&actor.runs[&601]), (true, true, false));
        std::fs::remove_file(root.path().join("run-601.json")).unwrap();
        actor.reconcile_run(&root, 601, None).await.unwrap();
        let missing_pointer = watches(&actor.runs[&601]);
        actor.watcher.shutdown();
        db.shutdown();
        std::fs::remove_dir_all(state_dir).unwrap();
        assert_eq!(
            [repeated_error, missing_pointer],
            [(false, false, false); 2]
        );
    }

    #[tokio::test]
    async fn persistent_event_log_error_dedups_rate_limits_per_host_and_does_not_retrigger_reconcile(
    ) {
        let state_dir = scratch_state_dir("storage-err-loop");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796720000:0");
        probe.set_alive(6101, IdentityProvider::DarwinLibproc, &started);
        probe.set_alive(6102, IdentityProvider::DarwinLibproc, &started);

        let (host_dir_1, host_name_1, digest_1) =
            setup_host_fixture(&state_dir, 601, 6101, &started, 1);
        let (host_dir_2, host_name_2, digest_2) =
            setup_host_fixture(&state_dir, 602, 6102, &started, 1);
        record_bound_launch(&db, 601, &host_name_1, &digest_1, 6101, &started).await;
        record_bound_launch(&db, 602, &host_name_2, &digest_2, 6102, &started).await;

        // Persistent unreadable/untrusted events.jsonl on host 601 (0644 instead of 0600).
        let ev1_path = host_dir_1.join("events.jsonl");
        std::fs::write(&ev1_path, b"").unwrap();
        std::fs::set_permissions(&ev1_path, std::fs::Permissions::from_mode(0o644)).unwrap();

        let cfg = SupervisorConfig {
            state_dir: state_dir.clone(),
            machine: test_machine(),
            safety_liveness_interval: Duration::from_secs(60),
            absence_grace: DEFAULT_ABSENCE_GRACE,
            storage_error_window: Duration::from_secs(30),
            event_gap_grace: DEFAULT_EVENT_GAP_GRACE,
            owned_subprocesses: None,
        };
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics, probe.clone()).unwrap();
        let mut rx = handle.subscribe();

        let count_errors = |run_id: i64| {
            let db = db.clone();
            async move {
                db.read(Duration::from_secs(2), false, move |c| {
                    c.query_row(
                        "SELECT COUNT(*) FROM engine_event WHERE kind = 'run_host.storage_error' AND run_id = ?1",
                        [run_id],
                        |r| r.get::<_, i64>(0),
                    )
                    .map_err(|e| e.to_string())
                })
                .await
                .unwrap()
            }
        };

        // Initial reconcile records exactly 1 storage_error for host 601.
        let runs = handle.reconcile().await.unwrap();
        assert_eq!(
            runs.iter().find(|r| r.run_id == 601).unwrap().status,
            SupervisedStatus::StorageError
        );
        assert_eq!(count_errors(601).await, 1);

        // Drain any startup broadcast events, then confirm DB WAL/SHM writes do NOT retrigger reconciliation.
        while rx.try_recv().is_ok() {}
        let before_wal_reconciles = handle.reconcile_count();
        db.write_immediate(WritePriority::P0, |txn| {
            for i in 0..5 {
                upsert_cursor_json(
                    txn,
                    &format!("wal_probe:{i}"),
                    &i,
                    "2026-12-08T00:00:00.000Z",
                )?;
            }
            Ok(())
        })
        .await
        .unwrap();
        for name in ["other.db-wal", "other.db-shm", "other.db-journal"] {
            let p = state_dir.join(name);
            std::fs::write(&p, b"wal-bytes").unwrap();
            std::fs::remove_file(&p).unwrap();
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(150), rx.recv()) // guard: bound negative wait proving DB WAL/SHM writes do not retrigger reconcile
                .await
                .is_err(),
            "DB WAL/SHM churn unexpectedly emitted supervision events"
        );
        assert_eq!(handle.reconcile_count(), before_wal_reconciles);

        // Repeated reconciles while broken must keep dedup intact and write 0 more storage_error rows.
        for _ in 0..5 {
            let r = handle.reconcile().await.unwrap();
            assert_eq!(
                r.iter().find(|x| x.run_id == 601).unwrap().status,
                SupervisedStatus::StorageError
            );
        }
        assert_eq!(count_errors(601).await, 1);

        // Changing the error reason within the rate-limit window updates summary detail truthfully
        // without writing a second storage_error for host 601.
        std::fs::remove_file(&ev1_path).unwrap();
        let decoy = state_dir.join("decoy-events.jsonl");
        std::fs::write(&decoy, b"").unwrap();
        std::os::unix::fs::symlink(&decoy, &ev1_path).unwrap();
        let r = handle.reconcile().await.unwrap();
        let s601 = r.iter().find(|x| x.run_id == 601).unwrap();
        assert_eq!(s601.status, SupervisedStatus::StorageError);
        assert!(s601
            .detail
            .as_deref()
            .is_some_and(|d| d.contains("symlink")));
        assert_eq!(count_errors(601).await, 1);

        // Successful read clears dedup and recovers host 601 to Alive; breaking again within the
        // same window is still rate-limited to at most 1 storage_error per host per window.
        std::fs::remove_file(&ev1_path).unwrap();
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let h1 = root.open_subdir(&host_name_1).unwrap();
        h1.write_atomic(
            "events.jsonl",
            br#"{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"session","sessionId":"s1"}"#,
        )
        .unwrap();
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&ev1_path)
            .unwrap();
        writeln!(f).unwrap();
        let r = handle.reconcile().await.unwrap();
        let s601 = r.iter().find(|x| x.run_id == 601).unwrap();
        assert_eq!((s601.status, s601.last_seq), (SupervisedStatus::Alive, 1));

        std::fs::set_permissions(&ev1_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let _ = handle.reconcile().await.unwrap();
        assert_eq!(count_errors(601).await, 1);

        // Rate limit is per host: host 602 still records its own 1 storage_error in the same window.
        let ev2_path = host_dir_2.join("events.jsonl");
        std::fs::write(&ev2_path, b"").unwrap();
        std::fs::set_permissions(&ev2_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        for _ in 0..3 {
            let _ = handle.reconcile().await.unwrap();
        }
        assert_eq!(count_errors(602).await, 1);
        assert_eq!(count_errors(601).await, 1);

        // Closeout path (Exited) with broken events.jsonl also preserves dedup & rate limit until readable.
        let exit_json = json!({
            "v": 1, "runId": 601, "hostPid": 6101, "hostStarted": started,
            "specDigest": digest_1, "code": 0, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false, "stdout": "", "stderr": "",
            "sessionId": "s1", "lastSeq": 1, "egressCounts": null,
            "finishedAt": "2026-12-08T00:00:02.000Z", "error": null
        });
        h1.write_atomic("exit.json", &serde_json::to_vec(&exit_json).unwrap())
            .unwrap();
        for _ in 0..3 {
            let _ = handle.reconcile().await.unwrap();
        }
        assert_eq!(count_errors(601).await, 1);
        std::fs::set_permissions(&ev1_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let r = handle.reconcile().await.unwrap();
        assert_eq!(
            r.iter().find(|x| x.run_id == 601).unwrap().status,
            SupervisedStatus::Exited
        );

        // Deterministic StorageErrorGate window checks (zero sleeps):
        let mut gate = StorageErrorGate::default();
        let t0 = Instant::now();
        let w = Duration::from_secs(30);
        assert!(gate.should_emit(Some(1), "err-a", t0, w));
        gate.record_emitted(Some(1), "err-a".to_string(), t0);
        // Same persistent error stays suppressed even after window elapses (until clear_dedup).
        assert!(!gate.should_emit(Some(1), "err-a", t0 + Duration::from_secs(60), w));
        // Different error is suppressed inside window, allowed after window.
        assert!(!gate.should_emit(Some(1), "err-b", t0 + Duration::from_secs(5), w));
        assert!(gate.should_emit(Some(1), "err-b", t0 + w, w));
        // After successful read clears dedup, same error is still rate-limited inside window, allowed after.
        gate.clear_dedup(Some(1));
        assert!(!gate.should_emit(Some(1), "err-a", t0 + Duration::from_secs(10), w));
        assert!(gate.should_emit(Some(1), "err-a", t0 + w, w));
        // Independent per host.
        assert!(gate.should_emit(Some(2), "err-a", t0 + Duration::from_secs(1), w));

        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn register_launch_events_and_exit_routes_enforce_role_isolation_and_conflict_refusal() {
        let state_dir = scratch_state_dir("wire-routes");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1700000800:123");
        probe.set_alive(9401, IdentityProvider::DarwinLibproc, &started);

        let (host_path, host_name, digest) = setup_host_fixture(&state_dir, 901, 9401, &started, 1);

        let mut cfg = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg.safety_liveness_interval = Duration::from_secs(60);
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics.clone(), probe.clone()).unwrap();

        // Console is refused on /launch, /reconcile, /events, /exit (returns None -> 403 in IPC).
        assert!(handle_supervision_route(
            Role::Console,
            "POST",
            "/v1/supervise/runs/901/launch",
            json!({ "phase": "before-host-spawn" }),
            &handle,
        )
        .await
        .is_none());
        assert!(handle_supervision_route(
            Role::Console,
            "POST",
            "/v1/supervise/reconcile",
            Value::Null,
            &handle,
        )
        .await
        .is_none());
        assert!(handle_supervision_route(
            Role::Console,
            "GET",
            "/v1/supervise/runs/901/events?afterSeq=0",
            Value::Null,
            &handle,
        )
        .await
        .is_none());
        assert!(handle_supervision_route(
            Role::Console,
            "GET",
            "/v1/supervise/runs/901/exit",
            Value::Null,
            &handle,
        )
        .await
        .is_none());

        // Executor registers BeforeHostSpawn, then upgrades to HostLaunchStarted.
        let (st, _) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/runs/901/launch",
            json!({ "phase": "before-host-spawn" }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st, 200);

        // Invalid hostDirName or digest is refused with 400.
        let (st, _) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/runs/901/launch",
            json!({
                "phase": "host-launch-started",
                "hostDirName": "run-999-wrong",
                "specDigest": digest,
                "pid": 9401,
                "started": started,
            }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st, 400);

        let (st, body) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/runs/901/launch",
            json!({
                "phase": "host-launch-started",
                "hostDirName": host_name,
                "specDigest": digest,
                "pid": 9401,
                "started": started,
            }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st, 200);
        assert_eq!(body["summary"]["status"], "alive");

        // Conflicting rebind on existing HostLaunchStarted is refused with 409.
        let (st, _) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/runs/901/launch",
            json!({
                "phase": "host-launch-started",
                "hostDirName": host_name,
                "specDigest": digest,
                "pid": 9402,
                "started": started,
            }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st, 409);

        // Write 2 host events + exit.json with raw stdout/stderr and reconcile.
        {
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(host_path.join("events.jsonl"))
                .unwrap();
            std::fs::set_permissions(
                host_path.join("events.jsonl"),
                std::fs::Permissions::from_mode(0o600),
            )
            .unwrap();
            writeln!(
                f,
                "{}",
                json!({"v":1,"seq":1,"at":"2026-12-07T00:00:01.000Z","kind":"session","sessionId":"s-wire"})
            )
            .unwrap();
            writeln!(
                f,
                "{}",
                json!({"v":1,"seq":2,"at":"2026-12-07T00:00:02.000Z","kind":"stdout","data":"secret-line"})
            )
            .unwrap();
        }
        let exit_rec = json!({
            "v": 1, "runId": 901, "hostPid": 9401, "hostStarted": started,
            "specDigest": digest, "code": 0, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false,
            "stdout": "FULL-RAW-STDOUT-901", "stderr": "RAW-STDERR-901",
            "sessionId": "s-wire", "lastSeq": 2, "egressCounts": null,
            "finishedAt": "2026-12-07T00:00:03.000Z", "error": null,
        });
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        root.open_subdir(&host_name)
            .unwrap()
            .write_atomic("exit.json", &serde_json::to_vec(&exit_rec).unwrap())
            .unwrap();

        let (st, _) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/reconcile",
            Value::Null,
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st, 200);

        // Executor /events?afterSeq=1 returns only seq 2.
        let (st, ev_body) = handle_supervision_route(
            Role::Executor,
            "GET",
            "/v1/supervise/runs/901/events?afterSeq=1",
            Value::Null,
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st, 200);
        let evs = ev_body["events"].as_array().unwrap();
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0]["seq"], 2);

        // Executor /exit returns full verified RunHostExitRecord with stdout/stderr.
        let (st, ex_body) = handle_supervision_route(
            Role::Executor,
            "GET",
            "/v1/supervise/runs/901/exit",
            Value::Null,
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st, 200);
        assert_eq!(ex_body["stdout"], "FULL-RAW-STDOUT-901");
        assert_eq!(ex_body["stderr"], "RAW-STDERR-901");

        // Console GET /v1/supervise/runs/901 still returns summary only (no stdout/stderr).
        let (st, c_body) = handle_supervision_route(
            Role::Console,
            "GET",
            "/v1/supervise/runs/901",
            Value::Null,
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st, 200);
        assert_eq!(c_body["status"], "exited");
        assert!(!c_body.to_string().contains("FULL-RAW-STDOUT-901"));

        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn two_engines_second_subscriber_observes_terminal_commit_from_sqlite() {
        let state_dir = scratch_state_dir("s2wire-f5-two-engines");
        let metrics = Arc::new(EngineMetrics::new());
        let db_a = open_test_db(&state_dir, metrics.clone()).await;
        let db_b = EngineDb::open(&state_dir.join("orders.db"), 2, metrics.clone(), false)
            .expect("open second db");
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796721000:42");
        probe.set_alive(9501, IdentityProvider::DarwinLibproc, &started);
        let (_host_path, host_name, digest) =
            setup_host_fixture(&state_dir, 951, 9501, &started, 1);
        record_bound_launch(&db_a, 951, &host_name, &digest, 9501, &started).await;

        let mut cfg_a = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg_a.safety_liveness_interval = Duration::from_secs(60);
        let (handle_a, task_a) =
            RunHostSupervisor::spawn(cfg_a, db_a.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup A");

        let mut cfg_b = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg_b.safety_liveness_interval = Duration::from_secs(60);
        let (handle_b, task_b) =
            RunHostSupervisor::spawn(cfg_b, db_b.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup B");

        handle_a.reconcile().await.unwrap();
        handle_b.reconcile().await.unwrap();

        let mut exec_b = handle_b.subscribe_role_events(Role::Executor, 0);
        let mut cons_b = handle_b.subscribe_role_events(Role::Console, 0);
        // Drain initial adopted events before terminal commit.
        let _ = tokio::time::timeout(Duration::from_secs(2), exec_b.recv()).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), cons_b.recv()).await;

        // Write exit.json and let engine A commit the terminal event first.
        let exit_rec = json!({
            "v": 1, "runId": 951, "hostPid": 9501, "hostStarted": started,
            "specDigest": digest, "code": 0, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false,
            "stdout": "ok", "stderr": "", "sessionId": null, "lastSeq": 3,
            "egressCounts": null, "finishedAt": "2026-12-08T00:00:05.000Z", "error": null,
        });
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let history = (1..=3)
            .map(|seq| format!("{}\n", json!({"v":1,"seq":seq,"kind":"stdout","data":"ok"})))
            .collect::<String>();
        root.open_subdir(&host_name)
            .unwrap()
            .write_atomic("events.jsonl", history.as_bytes())
            .unwrap();
        root.open_subdir(&host_name)
            .unwrap()
            .write_atomic("exit.json", &serde_json::to_vec(&exit_rec).unwrap())
            .unwrap();

        handle_a.reconcile().await.unwrap();
        assert_eq!(
            handle_a.get_run_summary(951).unwrap().status,
            SupervisedStatus::Exited
        );

        // Engine B now reconciles and sees existing.terminal == true committed by Engine A.
        // Its Executor and Console subscribers MUST observe run_host.exited from SQLite.
        handle_b.reconcile().await.unwrap();

        let wait_exited = |mut rx: mpsc::Receiver<RoleEvent>| async move {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while tokio::time::Instant::now() < deadline {
                let left = deadline.saturating_duration_since(tokio::time::Instant::now());
                match tokio::time::timeout(left, rx.recv()).await {
                    Ok(Some(ev)) if ev.event == "run_host.exited" => return Some(ev),
                    Ok(Some(_)) => continue,
                    _ => break,
                }
            }
            None
        };
        let got_exec = wait_exited(exec_b).await;
        let got_cons = wait_exited(cons_b).await;
        assert!(
            got_exec.is_some(),
            "second engine Executor subscriber must observe terminal commit from SQLite"
        );
        assert!(
            got_cons.is_some(),
            "second engine Console subscriber must observe terminal commit from SQLite"
        );

        // Engine B's GET /events also reflects durable terminal summary & appliedSeq straight from SQLite.
        assert!(handle_a.ack_applied_seq(951, 4).await.is_err());
        let (st_ack, ack_body) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/runs/951/ack",
            json!({ "seq": 3 }),
            &handle_a,
        )
        .await
        .unwrap();
        assert_eq!(st_ack, 200);
        assert_eq!(ack_body["appliedSeq"], 3);
        // Console is denied POST /ack (403 -> None from router).
        assert!(handle_supervision_route(
            Role::Console,
            "POST",
            "/v1/supervise/runs/951/ack",
            json!({ "seq": 3 }),
            &handle_a,
        )
        .await
        .is_none());

        let (st_ev, ev_b) = handle_supervision_route(
            Role::Executor,
            "GET",
            "/v1/supervise/runs/951/events?afterSeq=0",
            Value::Null,
            &handle_b,
        )
        .await
        .unwrap();
        assert_eq!(st_ev, 200);
        assert_eq!(ev_b["appliedSeq"], 3);
        assert_eq!(ev_b["summary"]["status"], "exited");

        handle_a.shutdown();
        handle_b.shutdown();
        let _ = task_a.await;
        let _ = task_b.await;
        db_b.shutdown();
        db_a.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn second_engine_subscriber_observes_other_engine_commit_without_local_reconcile() {
        let state_dir = scratch_state_dir("s2wire-f5-durable-tick");
        let metrics = Arc::new(EngineMetrics::new());
        let db_a = open_test_db(&state_dir, metrics.clone()).await;
        let db_b = EngineDb::open(&state_dir.join("orders.db"), 2, metrics.clone(), false)
            .expect("open second db");
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796722000:77");
        probe.set_alive(9502, IdentityProvider::DarwinLibproc, &started);
        let (_host_path, host_name, digest) =
            setup_host_fixture(&state_dir, 952, 9502, &started, 1);
        record_bound_launch(&db_a, 952, &host_name, &digest, 9502, &started).await;

        let mut cfg_a = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg_a.safety_liveness_interval = Duration::from_secs(60);
        let (handle_a, task_a) =
            RunHostSupervisor::spawn(cfg_a, db_a.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup A");

        let mut cfg_b = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg_b.safety_liveness_interval = Duration::from_millis(50);
        let (handle_b, task_b) =
            RunHostSupervisor::spawn(cfg_b, db_b.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup B");

        let mut exec_b = handle_b.subscribe_role_events(Role::Executor, 0);

        // Engine A commits terminal exit directly; Engine B's subscriber observes it via durable SQLite check.
        let exit_rec = json!({
            "v": 1, "runId": 952, "hostPid": 9502, "hostStarted": started,
            "specDigest": digest, "code": 0, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false,
            "stdout": "ok", "stderr": "", "sessionId": null, "lastSeq": 0,
            "egressCounts": null, "finishedAt": "2026-12-08T00:00:06.000Z", "error": null,
        });
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        root.open_subdir(&host_name)
            .unwrap()
            .write_atomic("exit.json", &serde_json::to_vec(&exit_rec).unwrap())
            .unwrap();
        handle_a.reconcile().await.unwrap();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let mut saw_exited = false;
        while tokio::time::Instant::now() < deadline {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, exec_b.recv()).await {
                Ok(Some(ev)) if ev.event == "run_host.exited" => {
                    saw_exited = true;
                    break;
                }
                Ok(Some(_)) => continue,
                _ => break,
            }
        }
        assert!(
            saw_exited,
            "subscriber on Engine B must observe Engine A's durable SQLite commit via periodic re-check"
        );

        handle_a.shutdown();
        handle_b.shutdown();
        let _ = task_a.await;
        let _ = task_b.await;
        db_b.shutdown();
        db_a.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn reconcile_refuses_after_handoff_and_replacement_engine_stays_alive() {
        let state_dir = scratch_state_dir("s2wire-r2-handoff");
        let metrics = Arc::new(EngineMetrics::new());
        let db_a = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796723000:11");
        probe.set_alive(9601, IdentityProvider::DarwinLibproc, &started);
        let (_host_path, host_name, digest) =
            setup_host_fixture(&state_dir, 961, 9601, &started, 1);
        record_bound_launch(&db_a, 961, &host_name, &digest, 9601, &started).await;

        let mut cfg_a = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg_a.safety_liveness_interval = Duration::from_secs(60);
        let (handle_a, task_a) =
            RunHostSupervisor::spawn(cfg_a, db_a.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup A");
        let runs_a = handle_a.reconcile().await.unwrap();
        assert_eq!(runs_a.len(), 1);
        assert_eq!(runs_a[0].status, SupervisedStatus::Alive);

        // Old engine hands off run 961 -> writes run_host.handed_off to SQLite.
        assert_eq!(handle_a.handoff().await.unwrap(), vec![961]);

        // R1-5: reconcile on a handed-off engine must fail (not return 200 with skipped reconcile).
        let (st_rec, _) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/reconcile",
            Value::Null,
            &handle_a,
        )
        .await
        .unwrap();
        assert_eq!(st_rec, 503);

        // New-1: replacement Engine B starts on same DB and adopts live host 961.
        let db_b = EngineDb::open(&state_dir.join("orders.db"), 2, metrics.clone(), false)
            .expect("open db B");
        let mut cfg_b = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg_b.safety_liveness_interval = Duration::from_secs(60);
        let (handle_b, task_b) =
            RunHostSupervisor::spawn(cfg_b, db_b.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup B");

        // Even before Engine B finishes reconcile, Engine A's historical handed_off must not make Engine B return HandedOff.
        let (_, pre_summary, _, _) = handle_b.read_run_events_with_state(961, 0).await.unwrap();
        assert!(
            pre_summary
                .as_ref()
                .is_none_or(|s| s.status != SupervisedStatus::HandedOff),
            "replacement engine before reconcile must not report HandedOff, got {pre_summary:?}"
        );

        let runs_b = handle_b.reconcile().await.unwrap();
        assert_eq!(runs_b.len(), 1);
        assert_eq!(runs_b[0].status, SupervisedStatus::Alive);

        // After Engine B adopts run 961 (emits run_host.adopted), read_run_events_with_state must remain Alive (NOT HandedOff!).
        let (_, post_summary, _, _) = handle_b.read_run_events_with_state(961, 0).await.unwrap();
        assert_eq!(
            post_summary.as_ref().map(|s| s.status),
            Some(SupervisedStatus::Alive),
            "replacement engine after adoption must stay Alive, got {post_summary:?}"
        );

        // Engine B's Executor event stream must also ignore Engine A's historical run_host.handed_off
        // while still delivering Engine B's run_host.adopted.
        let mut exec_b = handle_b.subscribe_role_events(Role::Executor, 0);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let mut saw_adopted = false;
        while tokio::time::Instant::now() < deadline {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, exec_b.recv()).await {
                Ok(Some(ev)) if ev.event == "run_host.handed_off" => {
                    panic!(
                        "Engine B Executor subscriber must not receive Engine A's run_host.handed_off: {}",
                        ev.payload
                    );
                }
                Ok(Some(ev)) if ev.event == "run_host.adopted" => {
                    saw_adopted = true;
                    break;
                }
                Ok(Some(_)) => continue,
                _ => break,
            }
        }
        assert!(saw_adopted);

        handle_a.shutdown();
        handle_b.shutdown();
        let _ = task_a.await;
        let _ = task_b.await;
        db_b.shutdown();
        db_a.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn adoption_finds_exit_published_between_inspection_and_watch_registration() {
        let state_dir = scratch_state_dir("adopt-exit");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        // Keep the watched PID alive: no process-exit hint can rescue a missed rename.
        let pid = std::process::id();
        let started = format!("darwin:{BOOT_A}:1796723100:22");
        probe.set_alive(pid, IdentityProvider::DarwinLibproc, &started);
        let (_, name, digest) = setup_host_fixture(&state_dir, 962, pid, &started, 1);
        record_bound_launch(&db, 962, &name, &digest, pid, &started).await;
        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let host = root.open_subdir(&name).unwrap();
        let exit = json!({
            "v": 1, "runId": 962, "hostPid": pid, "hostStarted": started,
            "specDigest": digest, "code": 0, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false, "stdout": "ok", "stderr": "",
            "lastSeq": 1, "finishedAt": "2026-12-08T00:00:04.000Z",
        });
        // Hold the writer until run_host.adopted is queued. Inspection already
        // returned Alive, but no per-host watch can have been installed yet.
        let (entered, held) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let writer = db.clone();
        let blocker = tokio::spawn(async move {
            writer
                .write_immediate(WritePriority::P0, move |_| {
                    entered.send(()).unwrap();
                    wait.recv_timeout(Duration::from_secs(10))
                        .map_err(|e| e.to_string())
                })
                .await
        });
        held.await.unwrap();
        let mut cfg = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg.safety_liveness_interval = Duration::from_secs(60);
        let (handle, task) = RunHostSupervisor::spawn(cfg, db.clone(), metrics, probe).unwrap();
        let mut rx = handle.subscribe();
        tokio::time::timeout(Duration::from_secs(4), async {
            while db.metrics().snapshot().writer_queue_depth == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let event = r#"{"v":1,"seq":1,"at":"2026-12-08T00:00:03.000Z","kind":"exited","code":0,"timedOut":false,"notFound":false,"stopped":false,"stoppedByPlane":false}"#;
        host.write_atomic("events.jsonl", format!("{event}\n").as_bytes())
            .unwrap();
        host.write_atomic("exit.json", exit.to_string().as_bytes())
            .unwrap();
        release.send(()).unwrap();
        blocker.await.unwrap().unwrap();
        next_event_matching(&mut rx, |ev| ev.kind == "run_host.event").await;
        assert_eq!(
            handle.read_run_exit(962).await.unwrap().unwrap().stdout,
            "ok"
        );
        let (events, summary, _, ingested) =
            handle.read_run_events_with_state(962, 0).await.unwrap();
        assert_eq!((events.len(), ingested), (1, 1));
        assert_eq!(summary.unwrap().status, SupervisedStatus::Exited);
        handle.shutdown();
        task.await.unwrap();
        db.shutdown();
        std::fs::remove_dir_all(state_dir).unwrap();
    }

    #[tokio::test]
    async fn missing_final_event_recovers_before_terminal_commit() {
        let state_dir = scratch_state_dir("s2wire-r2-gap-recover");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796723100:22");
        probe.set_alive(9602, IdentityProvider::DarwinLibproc, &started);
        let (_host_path, host_name, digest) =
            setup_host_fixture(&state_dir, 962, 9602, &started, 1);
        record_bound_launch(&db, 962, &host_name, &digest, 9602, &started).await;

        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let host = root.open_subdir(&host_name).unwrap();
        let l1 = r#"{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"host-started","hostPid":9602,"hostStarted":"s"}"#;
        let l2 = r#"{"v":1,"seq":2,"at":"2026-12-08T00:00:02.000Z","kind":"agent-spawned","pid":9603,"group":true}"#;
        let l3 = r#"{"v":1,"seq":3,"at":"2026-12-08T00:00:03.000Z","kind":"exited","code":0,"timedOut":false,"notFound":false,"stopped":false,"stoppedByPlane":false}"#;
        host.write_atomic("events.jsonl", format!("{l1}\n{l2}\n").as_bytes())
            .unwrap();
        let exit_rec = json!({
            "v": 1, "runId": 962, "hostPid": 9602, "hostStarted": started,
            "specDigest": digest, "code": 0, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false,
            "stdout": "ok", "stderr": "", "sessionId": null, "lastSeq": 3,
            "egressCounts": null, "finishedAt": "2026-12-08T00:00:04.000Z", "error": null,
        });
        host.write_atomic("exit.json", &serde_json::to_vec(&exit_rec).unwrap())
            .unwrap();

        let mut cfg = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg.safety_liveness_interval = Duration::from_secs(60);
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup");

        // Reconcile 1: seq 3 is missing -> must NOT commit terminal Exited yet (must remain recoverable).
        let runs1 = handle.reconcile().await.unwrap();
        let s1 = runs1.iter().find(|r| r.run_id == 962).unwrap();
        assert_eq!(
            s1.status,
            SupervisedStatus::StorageError,
            "missing final event must hold as recoverable StorageError before terminal commit, got {s1:?}"
        );
        assert_eq!(s1.last_seq, 2);

        // Missing event seq 3 now becomes readable -> next reconcile must ingest it and commit clean Exited.
        host.write_atomic("events.jsonl", format!("{l1}\n{l2}\n{l3}\n").as_bytes())
            .unwrap();
        let runs2 = handle.reconcile().await.unwrap();
        let s2 = runs2.iter().find(|r| r.run_id == 962).unwrap();
        assert_eq!(s2.status, SupervisedStatus::Exited);
        assert_eq!(s2.last_seq, 3);
        let (events, summary, _, ingested) =
            handle.read_run_events_with_state(962, 0).await.unwrap();
        assert_eq!(ingested, 3);
        assert_eq!(events.len(), 3);
        assert_eq!(summary.unwrap().status, SupervisedStatus::Exited);

        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn permanent_missing_final_event_commits_terminal_event_gap_after_grace() {
        let state_dir = scratch_state_dir("s2wire-r2-gap-term");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796723200:33");
        probe.set_alive(9604, IdentityProvider::DarwinLibproc, &started);
        let (_host_path, host_name, digest) =
            setup_host_fixture(&state_dir, 963, 9604, &started, 1);
        record_bound_launch(&db, 963, &host_name, &digest, 9604, &started).await;

        let root = PrivateDir::open_root(&state_dir, RUN_HOSTS_DIR).unwrap();
        let host = root.open_subdir(&host_name).unwrap();
        let l1 = r#"{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"host-started","hostPid":9604,"hostStarted":"s"}"#;
        let l2 = r#"{"v":1,"seq":2,"at":"2026-12-08T00:00:02.000Z","kind":"agent-spawned","pid":9605,"group":true}"#;
        host.write_atomic("events.jsonl", format!("{l1}\n{l2}\n").as_bytes())
            .unwrap();
        let mut cfg = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg.safety_liveness_interval = Duration::from_millis(25);
        cfg.event_gap_grace = Duration::from_millis(40);
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup");
        let _ = handle.reconcile().await.unwrap();
        let mut rx = handle.subscribe();

        let exit_rec = json!({
            "v": 1, "runId": 963, "hostPid": 9604, "hostStarted": started,
            "specDigest": digest, "code": 0, "timedOut": false, "notFound": false,
            "stopped": false, "stoppedByPlane": false,
            "stdout": "ok", "stderr": "", "sessionId": null, "lastSeq": 3,
            "egressCounts": null, "finishedAt": "2026-12-08T00:00:04.000Z", "error": null,
        });
        host.write_atomic("exit.json", &serde_json::to_vec(&exit_rec).unwrap())
            .unwrap();
        let _ = handle.reconcile().await.unwrap();

        // Fact-based wait: supervisor must first hold in StorageError during grace, then commit
        // terminal Exited with explicit eventGap once grace elapses (order-verified on rx so CPU
        // scheduling jitter never races the grace window).
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let mut saw_storage_error = false;
        let mut saw_exited_gap = false;
        while tokio::time::Instant::now() < deadline {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, rx.recv()).await {
                Ok(Ok(ev)) if ev.kind == "run_host.storage_error" && ev.run_id == Some(963) => {
                    saw_storage_error = true;
                }
                Ok(Ok(ev)) if ev.kind == "run_host.exited" && ev.run_id == Some(963) => {
                    assert!(
                        saw_storage_error,
                        "expected run_host.storage_error hold during grace before terminal eventGap"
                    );
                    assert_eq!(ev.payload["eventGap"]["committedSeq"], 2);
                    assert_eq!(ev.payload["eventGap"]["exitLastSeq"], 3);
                    saw_exited_gap = true;
                    break;
                }
                Ok(Ok(_)) => continue,
                _ => break,
            }
        }
        assert!(
            saw_exited_gap,
            "expected terminal run_host.exited with eventGap after grace"
        );
        let s2 = handle.get_run_summary(963).unwrap();
        assert_eq!(s2.status, SupervisedStatus::Exited);
        assert_eq!(
            s2.event_gap,
            Some(EventGap {
                committed_seq: 2,
                exit_last_seq: 3,
                reason: None,
            })
        );

        // Durable read on a second engine also surfaces summary.eventGap from SQLite.
        let db2 = EngineDb::open(&state_dir.join("orders.db"), 2, metrics.clone(), false).unwrap();
        let mut cfg2 = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg2.safety_liveness_interval = Duration::from_secs(60);
        let (handle2, task2) =
            RunHostSupervisor::spawn(cfg2, db2.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup 2");
        let (evs2, sum2, _, ingested2) = handle2.read_run_events_with_state(963, 0).await.unwrap();
        assert_eq!(evs2.len(), 2);
        assert_eq!(ingested2, 2);
        let sum2 = sum2.expect("durable summary from SQLite");
        assert_eq!(sum2.status, SupervisedStatus::Exited);
        assert_eq!(
            sum2.event_gap,
            Some(EventGap {
                committed_seq: 2,
                exit_last_seq: 3,
                reason: None,
            })
        );

        handle2.shutdown();
        handle.shutdown();
        let _ = task2.await;
        let _ = task.await;
        db2.shutdown();
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn earlier_engine_unsupported_version_never_overrides_compatible_engine_alive_summary() {
        let state_dir = scratch_state_dir("s2wire-r3-b2-local-unsupported");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1700000964:0");
        probe.set_alive(5964, IdentityProvider::DarwinLibproc, &started);
        let (_host_dir, host_name, digest) = setup_host_fixture(&state_dir, 964, 5964, &started, 1);
        record_bound_launch(&db, 964, &host_name, &digest, 5964, &started).await;

        // Seed an earlier engine's unsupported-version refusal in SQLite `engine_event`.
        let now = now_iso_utc();
        let foreign_payload = json!({
            "runId": 964,
            "taskRef": 964,
            "taskId": "t-964",
            "engineInstance": "older-engine-instance",
            "hostGone": false,
            "message": "Unsupported run-host protocol version 2; runtime speaks v1.",
        });
        db.write_immediate(WritePriority::P1, move |txn| {
            insert_engine_event_tx(
                txn,
                "run_host.unsupported_version",
                Some(964),
                Some(964),
                &foreign_payload,
                &now,
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let mut cfg = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg.safety_liveness_interval = Duration::from_secs(60);
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics.clone(), probe.clone())
                .expect("spawn compatible engine");

        let runs = handle.reconcile().await.unwrap();
        let local = runs.iter().find(|r| r.run_id == 964).unwrap();
        assert_eq!(local.status, SupervisedStatus::Alive);

        // Durable lookup MUST NOT let the earlier engine's version refusal override this engine's Alive summary.
        let (_evs, summary, _, _) = handle.read_run_events_with_state(964, 0).await.unwrap();
        let summary = summary.expect("alive summary");
        assert_eq!(
            summary.status,
            SupervisedStatus::Alive,
            "earlier engine's run_host.unsupported_version must not override compatible engine's Alive summary"
        );

        // Executor role stream MUST also filter out foreign-instance run_host.unsupported_version events.
        let mut exec_rx = handle.subscribe_role_events(Role::Executor, 0);
        let mut saw_adopted = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, exec_rx.recv()).await {
                Ok(Some(rev)) => {
                    assert_ne!(
                        rev.event, "run_host.unsupported_version",
                        "foreign-instance run_host.unsupported_version must not reach compatible Executor stream"
                    );
                    if rev.event == "run_host.adopted" && rev.payload["runId"] == 964 {
                        saw_adopted = true;
                        break;
                    }
                }
                _ => break,
            }
        }
        assert!(saw_adopted, "expected run_host.adopted on Executor stream");

        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn scoped_handoff_journals_launch_even_when_absent_from_reconcile_and_rejects_mismatch() {
        let state_dir = scratch_state_dir("s2wire-scoped-handoff");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796730000:1");
        probe.set_alive(9701, IdentityProvider::DarwinLibproc, &started);
        let (_host_path, host_name, digest) =
            setup_host_fixture(&state_dir, 971, 9701, &started, 1);

        let mut cfg = SupervisorConfig::new(state_dir.clone(), test_machine());
        cfg.safety_liveness_interval = Duration::from_secs(60);
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, db.clone(), metrics.clone(), probe.clone())
                .expect("spawn sup");

        // Register launch AFTER initial reconcile without reconciling again so run 971 is absent from self.runs.
        record_bound_launch(&db, 971, &host_name, &digest, 9701, &started).await;
        let binding = LaunchBinding {
            host_dir_name: host_name.clone(),
            spec_digest: digest.clone(),
            pid: 9701,
            started: started.clone(),
        };
        let launch_key = launch_cursor_key_from_binding(971, &binding);

        // Wrong launchKey MUST fail 409 and write no handoff event.
        let (st_wrong, _) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/handoff",
            json!({ "runId": 971, "launchKey": "run_host_cursor:971:deadbeef" }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st_wrong, 409);

        // Missing launch binding MUST fail 409.
        let (st_missing, _) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/handoff",
            json!({ "runId": 972, "launchKey": "run_host_cursor:972:deadbeef" }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st_missing, 409);

        // Matching scoped handoff MUST journal run_host.handed_off and confirm the exact launch.
        let (st_ok, body_ok) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/handoff",
            json!({ "runId": 971, "launchKey": launch_key }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st_ok, 200);
        assert_eq!(body_ok["handedOff"], json!([971]));
        assert_eq!(
            body_ok["handedOffLaunches"],
            json!([{ "runId": 971, "launchKey": launch_key }])
        );

        let handed_off_events: i64 = db
            .read(Duration::from_secs(2), false, |conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM engine_event WHERE run_id = 971 AND kind = 'run_host.handed_off'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(handed_off_events, 1);

        // Idempotent retry after handoff returns the exact same launch confirmation without duplicating events.
        let (st_retry, body_retry) = handle_supervision_route(
            Role::Executor,
            "POST",
            "/v1/supervise/handoff",
            json!({ "runId": 971, "launchKey": launch_key }),
            &handle,
        )
        .await
        .unwrap();
        assert_eq!(st_retry, 200);
        assert_eq!(
            body_retry["handedOffLaunches"],
            body_ok["handedOffLaunches"]
        );

        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }
}
