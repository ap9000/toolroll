//! Event-driven fair-share Scheduler (Slice 1 — replaces `buildLane`/`slotFacts`/`ensureLanes`
//! in `src/operate.ts` and `ProjectPasses`/`maySlotTake` in `src/project-concurrency.ts`).
//!
//! Features:
//! - In-memory per-project concurrency (read from `<stateDir>/project-concurrency.json`, default 2)
//! - Fair-share repo ordering (fewest active builds first, deterministic round-robin tie-break)
//! - Two-pass covering partial-index pop (`task_dispatch_ready_slot_idx` fast path when 0 pairs
//!   are paused for this runner; `task_dispatch_ready_provider_idx` K-unpaused-pair seek otherwise —
//!   zero `USE TEMP B-TREE FOR ORDER BY`, O(K log N) independent of paused-provider queue skew!)
//! - Short-lived in-memory `pending_dispatch` slot reservations (30 s TTL)
//! - Per-task `landing_holds` synced with TS `deleteBranchHere` (fixes Codex Round-1 HIGH 3)
//! - Trigger-cleared per-`(runner, task_ref)` refusal cooldowns (zero spin loops!)

use crate::db::EngineDb;
use crate::projection::{
    drain_engine_dirty, format_utc_ms, now_epoch_ms, now_iso, parse_utc_ms,
    rebuild_dispatch_projection, reconcile_slice, refresh_auth_keys, refresh_due_timers,
    AuthModesSnapshot, GateTable,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const PROJECT_CONCURRENCY_DEFAULT: usize = 2;
const PENDING_DISPATCH_TTL: Duration = Duration::from_secs(30);
const DEFAULT_REFUSAL_COOLDOWN_MS: u64 = 15_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchCandidate {
    pub task_ref: i64,
    pub task_id: String,
    pub repo: String,
    pub dispatch_role: String,
    pub provider_key: String,
    pub auth_key: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PopResponse {
    pub candidate: Option<DispatchCandidate>,
    pub next_wake_ms: u64,
    pub admission_open: bool,
    pub update_paused: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchReport {
    pub runner: String,
    pub task_ref: i64,
    pub outcome: String, // 'started' | 'completed' | 'skipped' | 'failed'
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub retry_after_ms: Option<u64>,
}

struct PendingSlot {
    repo: String,
    /// A build (not planning or research): only builds count against a project's limit.
    builds: bool,
    expires_at: Instant,
}

struct SchedulerInner {
    gates: GateTable,
    initialized: bool,
    project_limits: HashMap<String, usize>,
    project_limits_mtime: Option<std::time::SystemTime>,
    /// (runner, task_ref) -> active reservation while TS worker claims/launches
    pending: HashMap<(String, i64), PendingSlot>,
    /// task_ref -> active landed-branch deletion refcount
    landing_holds: HashMap<i64, usize>,
    /// (runner, task_ref) -> cooldown deadline for task-specific TS refusals (cleared on dirty/gate!)
    cooldowns: HashMap<(String, i64), Instant>,
    /// Round-robin sequence per repo for fair tie-breaking
    repo_last_served: HashMap<String, u64>,
    serve_seq: u64,
    reconcile_cursor: i64,
    last_reconcile: Instant,
    last_data_version: i64,
    last_auth_modes: AuthModesSnapshot,
    /// Earliest future `task_dispatch_state.next_eval_at` (hold/claim expiry) so wake watcher fires promptly.
    next_timer_iso: Option<String>,
}

pub struct Scheduler {
    db: Arc<EngineDb>,
    state_dir: PathBuf,
    home_dir: PathBuf,
    admission_open: AtomicBool,
    /// The projection's single writer: held by exactly one engine per state folder (an advisory `flock` on
    /// `<stateDir>/engine-ipc/projection.lock`, released by the kernel when the holder exits). Another engine on the
    /// same database (a restarted worker's, a standalone `watch` beside `up`) pops from the projection the holder keeps
    /// and takes over — with a full rebuild — only once the holder is gone.
    projection_lock: Mutex<Option<File>>,
    inner: Mutex<SchedulerInner>,
    /// Serialize rebuild/drain cycles so two concurrent pop requests don't duplicate work.
    sync_lock: tokio::sync::Mutex<()>,
}

impl Scheduler {
    pub fn new(db: Arc<EngineDb>, state_dir: PathBuf, home_dir: PathBuf) -> Arc<Self> {
        let initial_auth = AuthModesSnapshot::read(&home_dir);
        Arc::new(Self {
            db,
            state_dir,
            home_dir,
            admission_open: AtomicBool::new(false),
            projection_lock: Mutex::new(None),
            inner: Mutex::new(SchedulerInner {
                gates: GateTable::default(),
                initialized: false,
                project_limits: HashMap::new(),
                project_limits_mtime: None,
                pending: HashMap::new(),
                landing_holds: HashMap::new(),
                cooldowns: HashMap::new(),
                repo_last_served: HashMap::new(),
                serve_seq: 0,
                reconcile_cursor: 0,
                last_reconcile: Instant::now(),
                last_data_version: 0,
                last_auth_modes: initial_auth,
                next_timer_iso: None,
            }),
            sync_lock: tokio::sync::Mutex::new(()),
        })
    }

    /// True if any file-backed provider auth mode (`~/.toolroll/keys/{claude,codex,gemini}.auth`) changed since last sync.
    pub fn auth_modes_changed(&self) -> bool {
        let current = AuthModesSnapshot::read(&self.home_dir);
        self.inner
            .lock()
            .map(|g| g.last_auth_modes != current)
            .unwrap_or(false)
    }

    /// Whether this engine is the projection's single writer, taking the lock when the previous holder is gone.
    pub fn holds_projection_lock(&self) -> bool {
        let Ok(mut held) = self.projection_lock.lock() else {
            return false;
        };
        if held.is_some() {
            return true;
        }
        match try_lock_projection(&self.state_dir) {
            Some(file) => {
                *held = Some(file);
                if let Ok(mut g) = self.inner.lock() {
                    // Newly the writer: whatever another engine kept is rebuilt from a fresh snapshot first.
                    g.initialized = false;
                }
                true
            }
            None => false,
        }
    }

    pub fn is_admission_open(&self) -> bool {
        self.admission_open.load(Ordering::Acquire)
    }

    /// Ensure initial snapshot-consistent rebuild has completed; on subsequent calls drain `engine_dirty`,
    /// expire due timers, check `PRAGMA schema_version` for `update_paused`, and run periodic 60 s reconciliation.
    /// Returns `Ok(true)` if any projection row, timer, or gate changed.
    pub async fn sync_state(&self) -> Result<bool, String> {
        let _guard = self.sync_lock.lock().await;
        self.reload_project_limits_if_changed();
        if !self.holds_projection_lock() {
            return self.follow_projection().await;
        }
        let initialized = self.inner.lock().map(|g| g.initialized).unwrap_or(false);

        if !initialized {
            let has_table: bool = self
                .db
                .read(Duration::from_secs(2), false, |conn| {
                    let exists: i64 = conn
                        .query_row(
                            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'task_dispatch_state'",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or(0);
                    Ok(exists > 0)
                })
                .await?;
            if !has_table {
                return Ok(false);
            }
            self.rebuild_and_commit(None).await?;
            return Ok(true);
        }

        // Check `PRAGMA schema_version` (catches `update-gate.ts` trigger install/remove!) & `data_version`.
        let (schema_cookie, data_version): (i64, i64) = self
            .db
            .read(Duration::from_secs(2), false, |conn| {
                let sc: i64 = conn
                    .query_row("PRAGMA schema_version", [], |r| r.get(0))
                    .unwrap_or(0);
                let dv: i64 = conn
                    .query_row("PRAGMA data_version", [], |r| r.get(0))
                    .unwrap_or(0);
                Ok((sc, dv))
            })
            .await?;

        // Check for auth-mode file changes (`keys/{claude,codex,gemini}.auth`) so switching auth mode
        // immediately updates `task_dispatch_state.auth_key` and clears cooldowns (Codex HIGH b).
        let current_auth = AuthModesSnapshot::read(&self.home_dir);
        let auth_changed = self
            .inner
            .lock()
            .map(|g| g.last_auth_modes != current_auth)
            .unwrap_or(false);
        if auth_changed {
            let _ = refresh_auth_keys(&self.db, &self.home_dir).await?;
            if let Ok(mut g) = self.inner.lock() {
                g.last_auth_modes = current_auth;
                g.cooldowns.clear();
            }
        }

        let mut total_dirty = 0usize;
        let mut gates_touched = false;
        let mut updated_tasks: Vec<i64> = Vec::new();
        let mut needs_rebuild = false;
        for _ in 0..32 {
            let drained = drain_engine_dirty(&self.db, &self.home_dir).await?;
            if drained.needs_rebuild {
                needs_rebuild = true;
                break;
            }
            total_dirty += drained.processed_dirty;
            gates_touched |= drained.gates_touched;
            updated_tasks.extend(drained.updated_tasks);
            if drained.processed_dirty == 0 {
                break;
            }
        }
        if needs_rebuild {
            self.rebuild_and_commit(Some(data_version)).await?;
            return Ok(true);
        }
        let due_tasks = refresh_due_timers(&self.db, &self.home_dir).await?;
        let next_timer_iso: Option<String> = self
            .db
            .read(Duration::from_secs(2), false, |conn| {
                Ok(conn
                    .query_row(
                        "SELECT MIN(next_eval_at) FROM task_dispatch_state WHERE next_eval_at IS NOT NULL",
                        [],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .unwrap_or(None))
            })
            .await
            .unwrap_or(None);

        let prev_schema = self
            .inner
            .lock()
            .map(|g| g.gates.schema_cookie)
            .unwrap_or(0);
        let need_gate_refresh =
            gates_touched || schema_cookie != prev_schema || self.gate_wake_due();

        let refreshed_gates = if need_gate_refresh {
            let now_ms = now_epoch_ms();
            Some(
                self.db
                    .read(Duration::from_secs(3), false, move |conn| {
                        GateTable::refresh(conn, now_ms)
                    })
                    .await?,
            )
        } else {
            None
        };

        let changed =
            auth_changed || total_dirty > 0 || !due_tasks.is_empty() || refreshed_gates.is_some();

        if let Ok(mut g) = self.inner.lock() {
            g.last_data_version = data_version;
            g.next_timer_iso = next_timer_iso;
            if let Some(gates) = refreshed_gates {
                g.gates = gates;
                // Gate change can unblock previously refused tasks (quota/budget/policy/mode/runner).
                g.cooldowns.clear();
            }
            // Any dirty or timer-woken task immediately clears its task-specific cooldown!
            for task_ref in updated_tasks.into_iter().chain(due_tasks) {
                g.cooldowns.retain(|(_, tr), _| *tr != task_ref);
            }
        }

        // Periodic bounded 60 s reconciliation slice.
        let do_reconcile = self
            .inner
            .lock()
            .map(|g| g.last_reconcile.elapsed() >= Duration::from_secs(60))
            .unwrap_or(false);
        if do_reconcile {
            let cursor = self.inner.lock().map(|g| g.reconcile_cursor).unwrap_or(0);
            if let Ok((next_cur, _repaired)) =
                reconcile_slice(&self.db, &self.home_dir, cursor, 200).await
            {
                if let Ok(mut g) = self.inner.lock() {
                    g.reconcile_cursor = next_cur;
                    g.last_reconcile = Instant::now();
                }
            }
        }

        Ok(changed)
    }

    /// A follower engine never writes the projection: it refreshes its gates and reports a change whenever the
    /// database moved (`PRAGMA data_version`) or auth-mode files changed, so its executor pops again from what the writer keeps current.
    async fn follow_projection(&self) -> Result<bool, String> {
        let now_ms = now_epoch_ms();
        let current_auth = AuthModesSnapshot::read(&self.home_dir);
        let (data_version, gates, has_table) = self
            .db
            .read(Duration::from_secs(3), false, move |conn| {
                let has: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'task_dispatch_state'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                let dv: i64 = conn
                    .query_row("PRAGMA data_version", [], |r| r.get(0))
                    .unwrap_or(0);
                let gates = if has > 0 {
                    Some(GateTable::refresh(conn, now_ms)?)
                } else {
                    None
                };
                Ok((dv, gates, has > 0))
            })
            .await?;
        if !has_table {
            return Ok(false);
        }
        let mut changed = false;
        if let Ok(mut g) = self.inner.lock() {
            let auth_changed = g.last_auth_modes != current_auth;
            changed = !g.initialized || g.last_data_version != data_version || auth_changed;
            g.last_data_version = data_version;
            g.last_auth_modes = current_auth;
            g.initialized = true;
            if changed {
                g.cooldowns.clear();
            }
            if let Some(gates) = gates {
                g.gates = gates;
            }
        }
        self.admission_open.store(true, Ordering::Release);
        Ok(changed)
    }

    fn gate_wake_due(&self) -> bool {
        let next = self
            .inner
            .lock()
            .ok()
            .and_then(|g| g.gates.next_gate_wake_iso.clone());
        if let Some(iso) = next {
            iso <= now_iso()
        } else {
            false
        }
    }

    fn reload_project_limits_if_changed(&self) {
        let path = self.state_dir.join("project-concurrency.json");
        let mtime = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
        let same = self
            .inner
            .lock()
            .map(|g| g.project_limits_mtime == mtime)
            .unwrap_or(false);
        if same {
            return;
        }
        let mut limits = HashMap::new();
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                let obj = val
                    .get("projects")
                    .and_then(|v| v.as_object())
                    .or_else(|| val.as_object());
                if let Some(map) = obj {
                    for (k, v) in map {
                        if let Some(n) = v.as_u64() {
                            if n >= 1 {
                                limits.insert(k.clone(), n as usize);
                            }
                        }
                    }
                }
            }
        }
        if let Ok(mut g) = self.inner.lock() {
            g.project_limits = limits;
            g.project_limits_mtime = mtime;
        }
    }

    pub fn acquire_landing_holds(&self, task_refs: &[i64]) {
        if let Ok(mut g) = self.inner.lock() {
            for &tr in task_refs {
                *g.landing_holds.entry(tr).or_insert(0) += 1;
            }
        }
    }

    pub fn release_landing_holds(&self, task_refs: &[i64]) {
        if let Ok(mut g) = self.inner.lock() {
            for &tr in task_refs {
                if let Some(count) = g.landing_holds.get_mut(&tr) {
                    if *count <= 1 {
                        g.landing_holds.remove(&tr);
                    } else {
                        *count -= 1;
                    }
                }
            }
        }
    }

    async fn rebuild_and_commit(&self, data_version: Option<i64>) -> Result<(), String> {
        let gates =
            rebuild_dispatch_projection(&self.db, &self.home_dir, &self.admission_open).await?;
        let next_timer_iso: Option<String> = self
            .db
            .read(Duration::from_secs(2), false, |conn| {
                Ok(conn
                    .query_row(
                        "SELECT MIN(next_eval_at) FROM task_dispatch_state WHERE next_eval_at IS NOT NULL",
                        [],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .unwrap_or(None))
            })
            .await
            .unwrap_or(None);
        let current_auth = AuthModesSnapshot::read(&self.home_dir);
        if let Ok(mut g) = self.inner.lock() {
            g.gates = gates;
            g.initialized = true;
            g.last_reconcile = Instant::now();
            g.last_auth_modes = current_auth;
            g.next_timer_iso = next_timer_iso;
            g.cooldowns.clear();
            if let Some(dv) = data_version {
                g.last_data_version = dv;
            }
        }
        Ok(())
    }

    /// Release all executor-scoped in-memory reservations if the worker disconnects.
    pub fn on_executor_disconnected(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.landing_holds.clear();
            g.pending.clear();
        }
    }

    pub fn next_wake_hint_ms(&self) -> u64 {
        let timer = self
            .inner
            .lock()
            .ok()
            .and_then(|g| g.next_timer_iso.clone());
        self.compute_next_wake_ms(timer.as_deref(), now_epoch_ms())
    }

    pub fn report_dispatch(&self, report: DispatchReport) {
        if let Ok(mut g) = self.inner.lock() {
            g.pending.remove(&(report.runner.clone(), report.task_ref));
            match report.outcome.as_str() {
                "skipped" | "failed" => {
                    // Apply a bounded cooldown (cleared immediately if any trigger or gate fires!)
                    // so a refused task (unapproved, budget, attestation, policy, etc.) never spins.
                    let ms = report
                        .retry_after_ms
                        .unwrap_or(match report.reason.as_deref() {
                            Some("held") | Some("capacity") => 1_000,
                            Some("release-check") => 5_000,
                            Some("unapproved")
                            | Some("signed-out")
                            | Some("budget")
                            | Some("policy")
                            | Some("provider-unattested")
                            | Some("provider-unavailable")
                            | Some("agent-config")
                            | Some("auth-mode")
                            | Some("stale-approval")
                            | Some("rule-switched-off") => 30_000,
                            _ => DEFAULT_REFUSAL_COOLDOWN_MS,
                        });
                    g.cooldowns.insert(
                        (report.runner, report.task_ref),
                        Instant::now() + Duration::from_millis(ms),
                    );
                }
                _ => {
                    g.cooldowns.remove(&(report.runner, report.task_ref));
                }
            }
        }
    }

    /// Pop the next highest-priority eligible task for `runner` across `repos`, honoring
    /// capacity, per-project concurrency, fair-share ordering, landing holds, cooldowns,
    /// active fallback provider keys, and runner-specific gates via the covering partial indexes.
    pub async fn pop_next_for(
        &self,
        runner: &str,
        repos: &[String],
    ) -> Result<PopResponse, String> {
        self.sync_state().await?;

        if !self.is_admission_open() {
            return Ok(PopResponse {
                candidate: None,
                next_wake_ms: 500,
                admission_open: false,
                update_paused: false,
            });
        }

        let pop_start = Instant::now();
        let now_inst = Instant::now();
        let now_ms = now_epoch_ms();
        let now_str = format_utc_ms(now_ms);

        // Snapshot scheduler memory state and purge expired pending/cooldown entries.
        let (gates, capacity, project_limits, skip_refs, pending_tasks, repo_order) = {
            let mut g = self
                .inner
                .lock()
                .map_err(|_| "scheduler mutex poisoned".to_string())?;
            g.pending.retain(|_, s| s.expires_at > now_inst);
            g.cooldowns.retain(|_, until| *until > now_inst);

            if g.gates.update_paused {
                return Ok(PopResponse {
                    candidate: None,
                    next_wake_ms: 2_000,
                    admission_open: true,
                    update_paused: true,
                });
            }

            let capacity = g
                .gates
                .runner_capacity
                .get(runner)
                .copied()
                .unwrap_or(1)
                .max(1) as usize;
            let mut skip = HashSet::new();
            let mut p_tasks: Vec<(i64, String, bool)> = Vec::new();
            for ((r, tr), slot) in &g.pending {
                if r == runner {
                    skip.insert(*tr);
                    p_tasks.push((*tr, slot.repo.clone(), slot.builds));
                }
            }
            for &tr in g.landing_holds.keys() {
                skip.insert(tr);
            }
            for (r, tr) in g.cooldowns.keys() {
                if r == runner {
                    skip.insert(*tr);
                }
            }
            let repo_last = g.repo_last_served.clone();
            (
                g.gates.clone(),
                capacity,
                g.project_limits.clone(),
                skip,
                p_tasks,
                repo_last,
            )
        };

        let runner_owned = runner.to_string();
        let repos_owned = repos.to_vec();
        let now_str_read = now_str.clone();

        // Single reader query: deduplicated active task_refs (union of live claims and pending dispatches)
        // + 2-pass covering-index pop + oldest ready age + next wake.
        let (picked, oldest_age_ms, next_timer_iso): (Option<DispatchCandidate>, u64, Option<String>) =
            self.db
                .read(Duration::from_secs(3), false, move |conn| {
                    // 1. Deduplicated active task_refs for this runner (a task in BOTH `claim` and `g.pending` counts ONCE!).
                    let mut active_refs: HashSet<i64> = HashSet::new();
                    let mut active_by_repo: HashMap<String, usize> = HashMap::new();
                    // Every active task, builds or not: the fair-share order between projects.
                    let mut all_by_repo: HashMap<String, usize> = HashMap::new();
                    let pending_builds: HashMap<i64, bool> =
                        pending_tasks.iter().map(|(tr, _, b)| (*tr, *b)).collect();
                    {
                        let mut stmt = conn
                            .prepare(
                                "SELECT c.task_ref, COALESCE(tr.repo, ''),
                                        (SELECT r.role FROM run r WHERE r.task_ref = c.task_ref AND r.lease_id = c.lease_id ORDER BY r.id DESC LIMIT 1)
                                 FROM claim c
                                 JOIN task_ref tr ON tr.id = c.task_ref
                                 WHERE c.runner = ?1 AND c.released_at IS NULL AND c.expires_at > ?2
                                   AND c.lease_generation = (SELECT MAX(c2.lease_generation) FROM claim c2 WHERE c2.task_ref = c.task_ref)",
                            )
                            .map_err(|e| format!("live claims by repo: {e}"))?;
                        let rows = stmt
                            .query_map(params![&runner_owned, &now_str_read], |r| {
                                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?))
                            })
                            .map_err(|e| format!("live claims map: {e}"))?;
                        // Every live claim takes a builder slot; only builds count against the project's limit,
                        // so planning and research never hold a project's builds back.
                        // A claim whose run isn't written yet keeps the role it was popped with.
                        for (tr, repo, role) in rows.flatten() {
                            if !active_refs.insert(tr) {
                                continue;
                            }
                            let builds = match role.as_deref() {
                                Some(role) => role != "planner" && role != "scout",
                                None => pending_builds.get(&tr).copied().unwrap_or(true),
                            };
                            *all_by_repo.entry(repo.clone()).or_insert(0) += 1;
                            if builds {
                                *active_by_repo.entry(repo).or_insert(0) += 1;
                            }
                        }
                    }
                    for (tr, repo, builds) in &pending_tasks {
                        if active_refs.insert(*tr) {
                            *all_by_repo.entry(repo.clone()).or_insert(0) += 1;
                            if *builds {
                                *active_by_repo.entry(repo.clone()).or_insert(0) += 1;
                            }
                        }
                    }
                    let active_total = active_refs.len();

                    // Compute oldest eligible task age gauge.
                    let oldest_ready_at: Option<String> = conn
                        .query_row(
                            "SELECT MIN(created_at) FROM task_dispatch_state WHERE state = 'ready'",
                            [],
                            |r| r.get::<_, Option<String>>(0),
                        )
                        .unwrap_or(None);
                    let oldest_age = oldest_ready_at
                        .as_deref()
                        .and_then(parse_utc_ms)
                        .map(|ms| (now_ms - ms).max(0) as u64)
                        .unwrap_or(0);

                    let next_timer: Option<String> = conn
                        .query_row(
                            "SELECT MIN(next_eval_at) FROM task_dispatch_state WHERE next_eval_at IS NOT NULL",
                            [],
                            |r| r.get::<_, Option<String>>(0),
                        )
                        .unwrap_or(None);

                    if active_total >= capacity {
                        return Ok((None, oldest_age, next_timer));
                    }

                    // 2. Fair-share ordering of candidate repos: fewest active builds first, then least-recently served.
                    let mut eligible_repos: Vec<(usize, u64, String, bool)> = Vec::new();
                    for repo in &repos_owned {
                        let active_here = active_by_repo.get(repo).copied().unwrap_or(0);
                        let limit = project_limits
                            .get(repo)
                            .copied()
                            .unwrap_or(PROJECT_CONCURRENCY_DEFAULT)
                            .min(capacity)
                            .max(1);
                        // A project at its limit still plans and researches: only another build waits.
                        let last = repo_order.get(repo).copied().unwrap_or(0);
                        let busy = all_by_repo.get(repo).copied().unwrap_or(0);
                        eligible_repos.push((busy, last, repo.clone(), active_here >= limit));
                    }
                    eligible_repos.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));

                    // 3. For each eligible repo in fair-share order, run the 2-pass covering-index pop!
                    for (_, _, repo, planning_only) in eligible_repos {
                        if let Some(cand) = pop_best_in_repo(
                            conn,
                            &repo,
                            &runner_owned,
                            &gates,
                            &skip_refs,
                            planning_only,
                        )? {
                            return Ok((Some(cand), oldest_age, next_timer));
                        }
                    }
                    Ok((None, oldest_age, next_timer))
                })
                .await?;

        self.db
            .metrics()
            .record_dispatch_pop_us(pop_start.elapsed().as_micros() as u64);
        self.db
            .metrics()
            .set_oldest_eligible_task_age_ms(oldest_age_ms);

        if let Ok(mut g) = self.inner.lock() {
            g.next_timer_iso = next_timer_iso.clone();
            if let Some(ref cand) = picked {
                g.serve_seq += 1;
                let seq = g.serve_seq;
                g.repo_last_served.insert(cand.repo.clone(), seq);
                g.pending.insert(
                    (runner.to_string(), cand.task_ref),
                    PendingSlot {
                        repo: cand.repo.clone(),
                        builds: cand.dispatch_role == "builder",
                        expires_at: Instant::now() + PENDING_DISPATCH_TTL,
                    },
                );
            }
        }

        // Compute bounded next wake hint from timers + cooldowns + pending expiries.
        let next_wake_ms = self.compute_next_wake_ms(next_timer_iso.as_deref(), now_ms);

        Ok(PopResponse {
            candidate: picked,
            next_wake_ms,
            admission_open: true,
            update_paused: false,
        })
    }

    fn compute_next_wake_ms(&self, next_timer_iso: Option<&str>, now_ms: i64) -> u64 {
        let mut best: u64 = 5_000;
        if let Some(iso) = next_timer_iso {
            if let Some(target_ms) = parse_utc_ms(iso) {
                let delta = (target_ms - now_ms).max(50) as u64;
                best = best.min(delta);
            }
        }
        if let Ok(g) = self.inner.lock() {
            if let Some(ref gate_iso) = g.gates.next_gate_wake_iso {
                if let Some(target_ms) = parse_utc_ms(gate_iso) {
                    let delta = (target_ms - now_ms).max(50) as u64;
                    best = best.min(delta);
                }
            }
            let now_inst = Instant::now();
            for until in g.cooldowns.values() {
                if *until > now_inst {
                    best = best.min((*until - now_inst).as_millis() as u64);
                }
            }
            for slot in g.pending.values() {
                if slot.expires_at > now_inst {
                    best = best.min((slot.expires_at - now_inst).as_millis() as u64);
                }
            }
        }
        best.clamp(50, 5_000)
    }
}

/// `<stateDir>/engine-ipc/projection.lock`, held with a non-blocking exclusive `flock`, or None while another engine
/// holds it (or the folder can't be used).
fn try_lock_projection(state_dir: &Path) -> Option<File> {
    let dir = state_dir.join(crate::ipc::ENGINE_IPC_DIR);
    if !dir.exists() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .ok()?;
    }
    let meta = std::fs::symlink_metadata(&dir).ok()?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return None;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(dir.join("projection.lock"))
        .ok()?;
    // SAFETY: flock on a file descriptor this function owns; no memory is shared.
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc == 0 {
        Some(file)
    } else {
        None
    }
}

/// Two-pass O(K log N) covering-index pop for one repo:
/// - Pass 1: assigned to this runner (`runner_slot = runner`)
/// - Pass 2: shared queue (`runner_slot = ''`), only if Pass 1 found nothing
///
/// When 0 `(provider_key, auth_key)` pairs are paused for `runner`, uses `task_dispatch_ready_slot_idx`.
/// When >= 1 pair is paused for `runner`, seeks `task_dispatch_ready_provider_idx` over each unpaused pair,
/// NEVER scanning paused rows regardless of queue skew!
fn pop_best_in_repo(
    conn: &Connection,
    repo: &str,
    runner: &str,
    gates: &GateTable,
    skip_refs: &HashSet<i64>,
    planning_only: bool,
) -> Result<Option<DispatchCandidate>, String> {
    // Check distinct (provider_key, auth_key) pairs ready in this repo (typically 1..5 pairs).
    let mut pair_stmt = conn
        .prepare(
            "SELECT DISTINCT provider_key, auth_key FROM task_dispatch_state
             WHERE state = 'ready' AND repo = ?1",
        )
        .map_err(|e| format!("distinct pairs: {e}"))?;
    let pairs: Vec<(String, String)> = pair_stmt
        .query_map([repo], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| format!("distinct pairs map: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("distinct pairs collect: {e}"))?;
    drop(pair_stmt);

    if pairs.is_empty() {
        return Ok(None);
    }

    let mut unpaused_pairs = Vec::with_capacity(pairs.len());
    let mut any_paused = false;
    for (prov, auth) in pairs {
        if gates.is_pair_paused_for_runner(runner, &prov, &auth) {
            any_paused = true;
        } else {
            unpaused_pairs.push((prov, auth));
        }
    }
    if unpaused_pairs.is_empty() {
        return Ok(None);
    }

    // Release-check quiet is NOT pre-filtered here: release-quiet.ts runningReleaseCheck (inside acquireIfReady) is the
    // one authority, and a stale run row must never hide every build. A refusal comes back as `release-check`.
    // Pass 1 (assigned to this runner), then Pass 2 (shared queue '').
    for slot in [runner, ""] {
        let mut best: Option<CandidateRow> = None;
        if !any_paused {
            // Fast path: single seek on `task_dispatch_ready_slot_idx` (read a tiny window to skip pending/held/cooldown).
            let limit = (skip_refs.len() + 4) as i64;
            let mut stmt = conn
                .prepare(
                    "SELECT task_ref, task_id, priority, created_at, COALESCE(dispatch_role, 'builder'),
                            provider_key, auth_key
                     FROM task_dispatch_state
                     WHERE state = 'ready' AND repo = ?1 AND runner_slot = ?2
                       AND (?4 = 0 OR COALESCE(dispatch_role, 'builder') <> 'builder')
                     ORDER BY priority DESC, created_at ASC, task_ref ASC
                     LIMIT ?3",
                )
                .map_err(|e| format!("slot pop: {e}"))?;
            let rows = stmt
                .query_map(
                    params![repo, slot, limit, planning_only as i64],
                    read_candidate_row,
                )
                .map_err(|e| format!("slot pop map: {e}"))?;
            for row in rows.flatten() {
                if skip_refs.contains(&row.task_ref) {
                    continue;
                }
                best = Some(row);
                break;
            }
        } else {
            // Provider-filtered path: K covering seeks on `task_dispatch_ready_provider_idx` over unpaused pairs only!
            let limit = (skip_refs.len() + 4) as i64;
            let mut stmt = conn
                .prepare(
                    "SELECT task_ref, task_id, priority, created_at, COALESCE(dispatch_role, 'builder'),
                            provider_key, auth_key
                     FROM task_dispatch_state
                     WHERE state = 'ready' AND repo = ?1 AND runner_slot = ?2
                       AND provider_key = ?3 AND auth_key = ?4
                       AND (?6 = 0 OR COALESCE(dispatch_role, 'builder') <> 'builder')
                     ORDER BY priority DESC, created_at ASC, task_ref ASC
                     LIMIT ?5",
                )
                .map_err(|e| format!("provider pop: {e}"))?;
            for (prov, auth) in &unpaused_pairs {
                let rows = stmt
                    .query_map(
                        params![repo, slot, prov, auth, limit, planning_only as i64],
                        read_candidate_row,
                    )
                    .map_err(|e| format!("provider pop map: {e}"))?;
                for row in rows.flatten() {
                    if skip_refs.contains(&row.task_ref) {
                        continue;
                    }
                    let better = match &best {
                        None => true,
                        Some(cur) => row.beats(cur),
                    };
                    if better {
                        best = Some(row);
                    }
                    break;
                }
            }
        }

        if let Some(winner) = best {
            return Ok(Some(DispatchCandidate {
                task_ref: winner.task_ref,
                task_id: winner.task_id,
                repo: repo.to_string(),
                dispatch_role: winner.dispatch_role,
                provider_key: winner.provider_key,
                auth_key: winner.auth_key,
            }));
        }
    }

    Ok(None)
}

struct CandidateRow {
    task_ref: i64,
    task_id: String,
    priority: i64,
    created_at: String,
    dispatch_role: String,
    provider_key: String,
    auth_key: String,
}

impl CandidateRow {
    fn beats(&self, other: &Self) -> bool {
        (other.priority, &self.created_at, self.task_ref)
            < (self.priority, &other.created_at, other.task_ref)
    }
}

fn read_candidate_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<CandidateRow> {
    Ok(CandidateRow {
        task_ref: r.get(0)?,
        task_id: r.get(1)?,
        priority: r.get(2)?,
        created_at: r.get(3)?,
        dispatch_role: r.get(4)?,
        provider_key: r.get(5)?,
        auth_key: r.get(6)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metrics::EngineMetrics;

    #[tokio::test]
    async fn skewed_queue_pop_uses_covering_index_and_respects_assigned_first_and_landing_holds() {
        let dir = std::env::temp_dir().join(format!("tr-sched-skew-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, assigned_runner TEXT, plan TEXT, deliverable TEXT);
                 CREATE TABLE task_scope (task_id TEXT PRIMARY KEY, digest TEXT NOT NULL, approved_at TEXT, approved_digest TEXT, approved_route_json TEXT, proposed_route_json TEXT, approved_profile_json TEXT, approved_chain_json TEXT);
                 CREATE TABLE task_archive (task_ref INTEGER PRIMARY KEY);
                 CREATE TABLE hold (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, reason TEXT NOT NULL, until TEXT, held_at TEXT NOT NULL);
                 CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, lease_generation INTEGER NOT NULL, runner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, released_at TEXT);
                 CREATE TABLE task_edge (blocked TEXT NOT NULL, blocker TEXT NOT NULL, PRIMARY KEY (blocked, blocker));
                 CREATE TABLE external_mirror (local_task_id TEXT PRIMARY KEY, remote_state TEXT NOT NULL, dispatch_ok INTEGER NOT NULL);
                 CREATE TABLE fallback_walk (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, scope_digest TEXT NOT NULL, chain_digest TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, tail_run INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open');
                 CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, outcome TEXT, lease_id TEXT, role TEXT NOT NULL DEFAULT 'builder');
                 CREATE TABLE run_check (run INTEGER PRIMARY KEY, release INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE runner (name TEXT PRIMARY KEY, capacity INTEGER NOT NULL, repos TEXT NOT NULL, retired_at TEXT);
                 CREATE TABLE quota (runner TEXT NOT NULL, provider TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', auth_mode TEXT NOT NULL DEFAULT 'subscription', credential_fp TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, reset_at TEXT);
                 CREATE TABLE provider_readiness (runner TEXT NOT NULL, provider TEXT NOT NULL, state TEXT NOT NULL, probe TEXT);
                 CREATE TABLE provider_auth_pause (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, opened_at TEXT NOT NULL, lifted_at TEXT, last_trial_at TEXT);
                 CREATE TABLE task_dispatch_state (
                   task_ref INTEGER PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, repo TEXT, runner_slot TEXT NOT NULL DEFAULT '',
                   priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, state TEXT NOT NULL, dispatch_role TEXT,
                   blocker_code TEXT, next_eval_at TEXT, provider_key TEXT NOT NULL DEFAULT '', auth_key TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
                 );
                 CREATE INDEX task_dispatch_ready_slot_idx ON task_dispatch_state (repo, runner_slot, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_ready_provider_idx ON task_dispatch_state (repo, runner_slot, provider_key, auth_key, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_next_eval_idx ON task_dispatch_state (next_eval_at) WHERE next_eval_at IS NOT NULL;
                 CREATE TABLE engine_dirty (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key_id TEXT NOT NULL, created_at TEXT NOT NULL);
                 CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                 INSERT INTO runner VALUES ('mac', 4, '[\"/repo\"]', NULL);
                 INSERT INTO quota VALUES ('mac', 'claude', 'sonnet', 'subscription', '', 'exhausted', NULL);",
            )
            .unwrap();
            // Seed 500 high-priority paused claude tasks + 1 low-priority shared codex + 1 low-priority assigned codex.
            let tx = conn.unchecked_transaction().unwrap();
            let claude_route =
                r#"{"legs":[{"phase":"build","provider":"claude","model":"sonnet"}]}"#;
            let codex_route =
                r#"{"legs":[{"phase":"build","provider":"codex","model":"gpt-5-codex"}]}"#;
            for i in 1..=500 {
                let id = format!("paused-{i}");
                tx.execute(
                    "INSERT INTO task VALUES (?1, ?1, 'queued', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 100)",
                    [&id],
                ).unwrap();
                tx.execute(
                    "INSERT INTO task_ref (backend, external_id, repo) VALUES ('built-in', ?1, '/repo')",
                    [&id],
                ).unwrap();
                tx.execute(
                    "INSERT INTO task_scope (task_id, digest, approved_at, approved_digest, approved_route_json) VALUES (?1, 'd', '2026-12-07T00:00:00.000Z', 'd', ?2)",
                    params![&id, claude_route],
                ).unwrap();
            }
            for (id, prio, assigned) in [
                ("shared-codex", 10, None),
                ("assigned-codex", 1, Some("mac")),
            ] {
                tx.execute(
                    "INSERT INTO task VALUES (?1, ?1, 'queued', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', ?2)",
                    params![id, prio],
                ).unwrap();
                tx.execute(
                    "INSERT INTO task_ref (backend, external_id, repo, assigned_runner) VALUES ('built-in', ?1, '/repo', ?2)",
                    params![id, assigned],
                ).unwrap();
                tx.execute(
                    "INSERT INTO task_scope (task_id, digest, approved_at, approved_digest, approved_route_json) VALUES (?1, 'd', '2026-12-07T00:00:00.000Z', 'd', ?2)",
                    params![id, codex_route],
                ).unwrap();
            }
            tx.commit().unwrap();

            // Verify EXPLAIN QUERY PLAN uses COVERING INDEX with ZERO TEMP B-TREE!
            let plan: Vec<String> = conn
                .prepare(
                    "EXPLAIN QUERY PLAN SELECT task_ref, task_id, priority, created_at, dispatch_role, provider_key, auth_key
                     FROM task_dispatch_state
                     WHERE state = 'ready' AND repo = '/repo' AND runner_slot = 'mac' AND provider_key = 'codex' AND auth_key = 'subscription'
                     ORDER BY priority DESC, created_at ASC, task_ref ASC LIMIT 4",
                )
                .unwrap()
                .query_map([], |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            let joined = plan.join(" | ");
            assert!(
                joined.contains("task_dispatch_ready_provider_idx")
                    && !joined.contains("TEMP B-TREE"),
                "unexpected plan: {joined}"
            );
        }

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let sched = Scheduler::new(db.clone(), dir.clone(), dir.clone());
        let repos = vec!["/repo".to_string()];

        // 1. Assigned-runner task wins over higher-priority shared task (store.ts:2626 ordering!).
        let first = sched.pop_next_for("mac", &repos).await.expect("pop1");
        let c1 = first.candidate.expect("assigned-codex");
        assert_eq!(c1.task_id, "assigned-codex");

        // 2. While c1 is pending, shared-codex pops next.
        let second = sched.pop_next_for("mac", &repos).await.expect("pop2");
        let c2 = second.candidate.expect("shared-codex");
        assert_eq!(c2.task_id, "shared-codex");

        // 3. Report c1 skipped (held) + acquire landing hold on c1 -> must NOT pop while held!
        sched.report_dispatch(DispatchReport {
            runner: "mac".to_string(),
            task_ref: c1.task_ref,
            outcome: "completed".to_string(),
            reason: None,
            retry_after_ms: None,
        });
        sched.acquire_landing_holds(&[c1.task_ref]);
        let third = sched.pop_next_for("mac", &repos).await.expect("pop3");
        assert!(third.candidate.is_none(), "landing hold must block c1");
        sched.release_landing_holds(&[c1.task_ref]);
        let fourth = sched.pop_next_for("mac", &repos).await.expect("pop4");
        assert_eq!(fourth.candidate.expect("c1 back").task_id, "assigned-codex");

        // 4. A second engine on the same database (a restarted worker's, a standalone watch beside `up`) never writes
        //    the projection while the first holds it: it pops from what the writer keeps, and takes over only after.
        assert!(sched.holds_projection_lock());
        let follower = Scheduler::new(db.clone(), dir.clone(), dir.clone());
        assert!(
            !follower.holds_projection_lock(),
            "one projection writer per state folder"
        );
        let followed = follower
            .pop_next_for("mac", &repos)
            .await
            .expect("follower pop");
        assert!(followed.admission_open);
        assert!(
            followed.candidate.is_some(),
            "a follower still pops from the writer's projection"
        );
        drop(sched);
        assert!(
            follower.holds_projection_lock(),
            "the follower takes over once the writer is gone"
        );
        follower
            .pop_next_for("mac", &repos)
            .await
            .expect("rebuild after takeover");
        assert!(follower.is_admission_open());

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// HIGH (b): Changing a provider's auth-mode file (`~/.toolroll/keys/claude.auth`) MUST
    /// invalidate `task_dispatch_state.auth_key` and unblock the task without any DB write.
    #[tokio::test]
    async fn high_b_auth_mode_file_change_invalidates_projection_and_unblocks_pop() {
        let dir = std::env::temp_dir().join(format!("tr-sched-auth-{}", uuid::Uuid::new_v4()));
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, assigned_runner TEXT, plan TEXT, deliverable TEXT);
                 CREATE TABLE task_scope (task_id TEXT PRIMARY KEY, digest TEXT NOT NULL, approved_at TEXT, approved_digest TEXT, approved_route_json TEXT, proposed_route_json TEXT, approved_profile_json TEXT, approved_chain_json TEXT);
                 CREATE TABLE task_archive (task_ref INTEGER PRIMARY KEY);
                 CREATE TABLE hold (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, reason TEXT NOT NULL, until TEXT, held_at TEXT NOT NULL);
                 CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, lease_generation INTEGER NOT NULL, runner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, released_at TEXT);
                 CREATE TABLE task_edge (blocked TEXT NOT NULL, blocker TEXT NOT NULL, PRIMARY KEY (blocked, blocker));
                 CREATE TABLE external_mirror (local_task_id TEXT PRIMARY KEY, remote_state TEXT NOT NULL, dispatch_ok INTEGER NOT NULL);
                 CREATE TABLE fallback_walk (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, scope_digest TEXT NOT NULL, chain_digest TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, tail_run INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open');
                 CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, outcome TEXT, lease_id TEXT, role TEXT NOT NULL DEFAULT 'builder');
                 CREATE TABLE run_check (run INTEGER PRIMARY KEY, release INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE runner (name TEXT PRIMARY KEY, capacity INTEGER NOT NULL, repos TEXT NOT NULL, retired_at TEXT);
                 CREATE TABLE quota (runner TEXT NOT NULL, provider TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', auth_mode TEXT NOT NULL DEFAULT 'subscription', credential_fp TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, reset_at TEXT);
                 CREATE TABLE provider_readiness (runner TEXT NOT NULL, provider TEXT NOT NULL, state TEXT NOT NULL, probe TEXT);
                 CREATE TABLE provider_auth_pause (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, opened_at TEXT NOT NULL, lifted_at TEXT, last_trial_at TEXT);
                 CREATE TABLE task_dispatch_state (
                   task_ref INTEGER PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, repo TEXT, runner_slot TEXT NOT NULL DEFAULT '',
                   priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, state TEXT NOT NULL, dispatch_role TEXT,
                   blocker_code TEXT, next_eval_at TEXT, provider_key TEXT NOT NULL DEFAULT '', auth_key TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
                 );
                 CREATE INDEX task_dispatch_ready_slot_idx ON task_dispatch_state (repo, runner_slot, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_ready_provider_idx ON task_dispatch_state (repo, runner_slot, provider_key, auth_key, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_next_eval_idx ON task_dispatch_state (next_eval_at) WHERE next_eval_at IS NOT NULL;
                 CREATE TABLE engine_dirty (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key_id TEXT NOT NULL, created_at TEXT NOT NULL);
                 CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                 INSERT INTO runner VALUES ('mac', 2, '[\"/repo\"]', NULL);
                 INSERT INTO provider_readiness VALUES ('mac', 'claude', 'unavailable', 'login');
                 INSERT INTO task VALUES ('t-claude', 'Claude build', 'queued', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 10);
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-claude', '/repo');",
            )
            .unwrap();
            let route =
                r#"{"legs":[{"phase":"build","provider":"claude","model":"claude-sonnet"}]}"#;
            conn.execute(
                "INSERT INTO task_scope (task_id, digest, approved_at, approved_digest, approved_route_json) VALUES ('t-claude', 'd1', '2026-12-07T00:00:00.000Z', 'd1', ?1)",
                [route],
            )
            .unwrap();
        }

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let sched = Scheduler::new(db.clone(), dir.clone(), home.clone());
        let repos = vec!["/repo".to_string()];

        // Initially Claude defaults to subscription -> login failure pauses it.
        let p1 = sched.pop_next_for("mac", &repos).await.expect("pop1");
        assert!(p1.candidate.is_none());
        assert!(!sched.auth_modes_changed());

        // Switch Claude to api-key via file write ONLY (no SQLite mutation).
        let keys_dir = home.join(".toolroll").join("keys");
        std::fs::create_dir_all(&keys_dir).unwrap();
        std::fs::write(keys_dir.join("claude.auth"), "api-key").unwrap();
        assert!(sched.auth_modes_changed());

        // Next pop invalidates auth_key in task_dispatch_state and returns the task immediately!
        let p2 = sched.pop_next_for("mac", &repos).await.expect("pop2");
        let cand = p2
            .candidate
            .expect("claude task must unblock after auth-mode file switches to api-key");
        assert_eq!(cand.task_id, "t-claude");
        assert_eq!(cand.auth_key, "api-key");

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn planning_never_counts_against_a_project_limit() {
        let dir = std::env::temp_dir().join(format!("tr-sched-plan-{}", uuid::Uuid::new_v4()));
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, assigned_runner TEXT, plan TEXT, deliverable TEXT);
                 CREATE TABLE task_scope (task_id TEXT PRIMARY KEY, digest TEXT NOT NULL, approved_at TEXT, approved_digest TEXT, approved_route_json TEXT, proposed_route_json TEXT, approved_profile_json TEXT, approved_chain_json TEXT);
                 CREATE TABLE task_archive (task_ref INTEGER PRIMARY KEY);
                 CREATE TABLE hold (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, reason TEXT NOT NULL, until TEXT, held_at TEXT NOT NULL);
                 CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, lease_generation INTEGER NOT NULL, runner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, released_at TEXT);
                 CREATE TABLE task_edge (blocked TEXT NOT NULL, blocker TEXT NOT NULL, PRIMARY KEY (blocked, blocker));
                 CREATE TABLE external_mirror (local_task_id TEXT PRIMARY KEY, remote_state TEXT NOT NULL, dispatch_ok INTEGER NOT NULL);
                 CREATE TABLE fallback_walk (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, scope_digest TEXT NOT NULL, chain_digest TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, tail_run INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open');
                 CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, outcome TEXT, lease_id TEXT, role TEXT NOT NULL DEFAULT 'builder');
                 CREATE TABLE run_check (run INTEGER PRIMARY KEY, release INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE runner (name TEXT PRIMARY KEY, capacity INTEGER NOT NULL, repos TEXT NOT NULL, retired_at TEXT);
                 CREATE TABLE quota (runner TEXT NOT NULL, provider TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', auth_mode TEXT NOT NULL DEFAULT 'subscription', credential_fp TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, reset_at TEXT);
                 CREATE TABLE provider_readiness (runner TEXT NOT NULL, provider TEXT NOT NULL, state TEXT NOT NULL, probe TEXT);
                 CREATE TABLE provider_auth_pause (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, opened_at TEXT NOT NULL, lifted_at TEXT, last_trial_at TEXT);
                 CREATE TABLE task_dispatch_state (
                   task_ref INTEGER PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, repo TEXT, runner_slot TEXT NOT NULL DEFAULT '',
                   priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, state TEXT NOT NULL, dispatch_role TEXT,
                   blocker_code TEXT, next_eval_at TEXT, provider_key TEXT NOT NULL DEFAULT '', auth_key TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
                 );
                 CREATE INDEX task_dispatch_ready_slot_idx ON task_dispatch_state (repo, runner_slot, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_ready_provider_idx ON task_dispatch_state (repo, runner_slot, provider_key, auth_key, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_next_eval_idx ON task_dispatch_state (next_eval_at) WHERE next_eval_at IS NOT NULL;
                 CREATE TABLE engine_dirty (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key_id TEXT NOT NULL, created_at TEXT NOT NULL);
                 CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                 INSERT INTO runner VALUES ('mac', 3, '[\"/repo\"]', NULL);
                 INSERT INTO task VALUES ('t-1', 'First', 'queued', '2026-12-07T00:00:01.000Z', '2026-12-07T00:00:01.000Z', 0);
                 INSERT INTO task VALUES ('t-2', 'Second', 'queued', '2026-12-07T00:00:02.000Z', '2026-12-07T00:00:02.000Z', 0);
                 INSERT INTO task VALUES ('t-3', 'Third', 'queued', '2026-12-07T00:00:03.000Z', '2026-12-07T00:00:03.000Z', 0);
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-1', '/repo');
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (2, 'built-in', 't-2', '/repo');
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (3, 'built-in', 't-3', '/repo');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t-1', 'd1', '2026-12-07T00:00:01.000Z', 'd1');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t-2', 'd2', '2026-12-07T00:00:02.000Z', 'd2');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t-3', 'd3', '2026-12-07T00:00:03.000Z', 'd3');",
            )
            .unwrap();
        }

        std::fs::write(dir.join("project-concurrency.json"), r#"{"/repo":1}"#).unwrap();
        {
            // t-1 is being planned: a live claim whose run is a planner.
            let conn = Connection::open(&db_path).unwrap();
            let now_ms = now_epoch_ms();
            let now_s = format_utc_ms(now_ms);
            let exp_s = format_utc_ms(now_ms + 900_000);
            conn.execute(
                "INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at)
                 VALUES ('lease-plan', 1, 1, 'mac', ?1, ?2, ?1)",
                params![&now_s, &exp_s],
            )
            .unwrap();
            conn.execute("INSERT INTO run (task_ref, outcome, lease_id, role) VALUES (1, NULL, 'lease-plan', 'planner')", []).unwrap();
            conn.execute(
                "INSERT INTO engine_dirty (kind, key_id, created_at) VALUES ('task', '1', ?1)",
                params![&now_s],
            )
            .unwrap();
        }

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let sched = Scheduler::new(db.clone(), dir.clone(), home.clone());
        let repos = vec!["/repo".to_string()];

        // The project builds one at a time, and planning t-1 takes none of it: t-2 builds.
        let p1 = sched.pop_next_for("mac", &repos).await.expect("pop1");
        assert_eq!(
            p1.candidate
                .expect("a build must start beside planning")
                .task_id,
            "t-2"
        );
        // Now one build runs: t-3, another build, waits for it.
        let p2 = sched.pop_next_for("mac", &repos).await.expect("pop2");
        assert!(
            p2.candidate.is_none(),
            "a second build must wait for the project's one"
        );

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Regression for shadow dispatch-proof latency failure (0.9.157):
    /// A popped task that already acquired its live SQLite `claim` (while still in-flight before
    /// `/v1/dispatch/report`) MUST be counted ONCE against runner capacity and project concurrency,
    /// not twice (once in `claim` and once in `g.pending`).
    #[tokio::test]
    async fn pop_does_not_double_count_pending_task_that_already_acquired_claim() {
        let dir = std::env::temp_dir().join(format!("tr-sched-cap-{}", uuid::Uuid::new_v4()));
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, assigned_runner TEXT, plan TEXT, deliverable TEXT);
                 CREATE TABLE task_scope (task_id TEXT PRIMARY KEY, digest TEXT NOT NULL, approved_at TEXT, approved_digest TEXT, approved_route_json TEXT, proposed_route_json TEXT, approved_profile_json TEXT, approved_chain_json TEXT);
                 CREATE TABLE task_archive (task_ref INTEGER PRIMARY KEY);
                 CREATE TABLE hold (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, reason TEXT NOT NULL, until TEXT, held_at TEXT NOT NULL);
                 CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, lease_generation INTEGER NOT NULL, runner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, released_at TEXT);
                 CREATE TABLE task_edge (blocked TEXT NOT NULL, blocker TEXT NOT NULL, PRIMARY KEY (blocked, blocker));
                 CREATE TABLE external_mirror (local_task_id TEXT PRIMARY KEY, remote_state TEXT NOT NULL, dispatch_ok INTEGER NOT NULL);
                 CREATE TABLE fallback_walk (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, scope_digest TEXT NOT NULL, chain_digest TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, tail_run INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open');
                 CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, outcome TEXT, lease_id TEXT, role TEXT NOT NULL DEFAULT 'builder');
                 CREATE TABLE run_check (run INTEGER PRIMARY KEY, release INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE runner (name TEXT PRIMARY KEY, capacity INTEGER NOT NULL, repos TEXT NOT NULL, retired_at TEXT);
                 CREATE TABLE quota (runner TEXT NOT NULL, provider TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', auth_mode TEXT NOT NULL DEFAULT 'subscription', credential_fp TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, reset_at TEXT);
                 CREATE TABLE provider_readiness (runner TEXT NOT NULL, provider TEXT NOT NULL, state TEXT NOT NULL, probe TEXT);
                 CREATE TABLE provider_auth_pause (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, opened_at TEXT NOT NULL, lifted_at TEXT, last_trial_at TEXT);
                 CREATE TABLE task_dispatch_state (
                   task_ref INTEGER PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, repo TEXT, runner_slot TEXT NOT NULL DEFAULT '',
                   priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, state TEXT NOT NULL, dispatch_role TEXT,
                   blocker_code TEXT, next_eval_at TEXT, provider_key TEXT NOT NULL DEFAULT '', auth_key TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
                 );
                 CREATE INDEX task_dispatch_ready_slot_idx ON task_dispatch_state (repo, runner_slot, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_ready_provider_idx ON task_dispatch_state (repo, runner_slot, provider_key, auth_key, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_next_eval_idx ON task_dispatch_state (next_eval_at) WHERE next_eval_at IS NOT NULL;
                 CREATE TABLE engine_dirty (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key_id TEXT NOT NULL, created_at TEXT NOT NULL);
                 CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                 INSERT INTO runner VALUES ('mac', 2, '[\"/repo\"]', NULL);
                 INSERT INTO task VALUES ('t-1', 'First', 'queued', '2026-12-07T00:00:01.000Z', '2026-12-07T00:00:01.000Z', 0);
                 INSERT INTO task VALUES ('t-2', 'Second', 'queued', '2026-12-07T00:00:02.000Z', '2026-12-07T00:00:02.000Z', 0);
                 INSERT INTO task VALUES ('t-3', 'Third', 'queued', '2026-12-07T00:00:03.000Z', '2026-12-07T00:00:03.000Z', 0);
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-1', '/repo');
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (2, 'built-in', 't-2', '/repo');
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (3, 'built-in', 't-3', '/repo');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t-1', 'd1', '2026-12-07T00:00:01.000Z', 'd1');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t-2', 'd2', '2026-12-07T00:00:02.000Z', 'd2');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t-3', 'd3', '2026-12-07T00:00:03.000Z', 'd3');",
            )
            .unwrap();
        }

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let sched = Scheduler::new(db.clone(), dir.clone(), home.clone());
        let repos = vec!["/repo".to_string()];

        // 1. Pop t-1 (enters g.pending).
        let p1 = sched.pop_next_for("mac", &repos).await.expect("pop1");
        let c1 = p1.candidate.expect("t-1 must pop");
        assert_eq!(c1.task_id, "t-1");

        // 2. Simulate DispatchWorker claiming t-1 in SQLite BEFORE t-1 finishes and calls report_dispatch.
        {
            let conn = Connection::open(&db_path).unwrap();
            let now_ms = now_epoch_ms();
            let now_s = format_utc_ms(now_ms);
            let exp_s = format_utc_ms(now_ms + 900_000);
            conn.execute(
                "INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at)
                 VALUES ('lease-1', ?1, 1, 'mac', ?2, ?3, ?2)",
                params![c1.task_ref, &now_s, &exp_s],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO engine_dirty (kind, key_id, created_at) VALUES ('task', ?1, ?2)",
                params![c1.task_ref.to_string(), &now_s],
            )
            .unwrap();
        }

        // 3. Runner has capacity=2 and project concurrency=2: only 1 distinct task (t-1) is active,
        //    so t-2 MUST pop immediately while t-1 is still running!
        let p2 = sched.pop_next_for("mac", &repos).await.expect("pop2");
        let c2 = p2
            .candidate
            .expect("t-2 must pop while t-1 is both pending and claimed (capacity 2)");
        assert_eq!(c2.task_id, "t-2");

        // 4. Now 2 distinct tasks (t-1, t-2) are active -> t-3 MUST wait (capacity 2 respected).
        let p3 = sched.pop_next_for("mac", &repos).await.expect("pop3");
        assert!(
            p3.candidate.is_none(),
            "t-3 must wait when 2 distinct tasks are active"
        );

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Wake watcher hint must honor the earliest `task_dispatch_state.next_eval_at` timer
    /// (e.g. a hold expiring in <1s) instead of defaulting to 5000ms.
    #[tokio::test]
    async fn next_wake_hint_honors_earliest_next_eval_at_timer() {
        let dir = std::env::temp_dir().join(format!("tr-sched-wake-{}", uuid::Uuid::new_v4()));
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let db_path = dir.join("orders.db");
        // Under the 5 s a wake falls back to, and far enough ahead that a busy disk can't outlast it.
        let now_ms = now_epoch_ms();
        let until_ms = now_ms + 4_000;
        {
            let conn = Connection::open(&db_path).unwrap();
            let hold_until = format_utc_ms(until_ms);
            let now_s = format_utc_ms(now_ms);
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, assigned_runner TEXT, plan TEXT, deliverable TEXT);
                 CREATE TABLE task_scope (task_id TEXT PRIMARY KEY, digest TEXT NOT NULL, approved_at TEXT, approved_digest TEXT, approved_route_json TEXT, proposed_route_json TEXT, approved_profile_json TEXT, approved_chain_json TEXT);
                 CREATE TABLE task_archive (task_ref INTEGER PRIMARY KEY);
                 CREATE TABLE hold (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, reason TEXT NOT NULL, until TEXT, held_at TEXT NOT NULL);
                 CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, lease_generation INTEGER NOT NULL, runner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, released_at TEXT);
                 CREATE TABLE task_edge (blocked TEXT NOT NULL, blocker TEXT NOT NULL, PRIMARY KEY (blocked, blocker));
                 CREATE TABLE external_mirror (local_task_id TEXT PRIMARY KEY, remote_state TEXT NOT NULL, dispatch_ok INTEGER NOT NULL);
                 CREATE TABLE fallback_walk (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, scope_digest TEXT NOT NULL, chain_digest TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, tail_run INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open');
                 CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, outcome TEXT, lease_id TEXT, role TEXT NOT NULL DEFAULT 'builder');
                 CREATE TABLE run_check (run INTEGER PRIMARY KEY, release INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE runner (name TEXT PRIMARY KEY, capacity INTEGER NOT NULL, repos TEXT NOT NULL, retired_at TEXT);
                 CREATE TABLE quota (runner TEXT NOT NULL, provider TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', auth_mode TEXT NOT NULL DEFAULT 'subscription', credential_fp TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, reset_at TEXT);
                 CREATE TABLE provider_readiness (runner TEXT NOT NULL, provider TEXT NOT NULL, state TEXT NOT NULL, probe TEXT);
                 CREATE TABLE provider_auth_pause (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, opened_at TEXT NOT NULL, lifted_at TEXT, last_trial_at TEXT);
                 CREATE TABLE task_dispatch_state (
                   task_ref INTEGER PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, repo TEXT, runner_slot TEXT NOT NULL DEFAULT '',
                   priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, state TEXT NOT NULL, dispatch_role TEXT,
                   blocker_code TEXT, next_eval_at TEXT, provider_key TEXT NOT NULL DEFAULT '', auth_key TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
                 );
                 CREATE INDEX task_dispatch_ready_slot_idx ON task_dispatch_state (repo, runner_slot, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_ready_provider_idx ON task_dispatch_state (repo, runner_slot, provider_key, auth_key, priority DESC, created_at ASC, task_ref ASC) WHERE state = 'ready';
                 CREATE INDEX task_dispatch_next_eval_idx ON task_dispatch_state (next_eval_at) WHERE next_eval_at IS NOT NULL;
                 CREATE TABLE engine_dirty (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key_id TEXT NOT NULL, created_at TEXT NOT NULL);
                 CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                 INSERT INTO runner VALUES ('mac', 2, '[\"/repo\"]', NULL);
                 INSERT INTO task VALUES ('t-held', 'Held', 'queued', '2026-12-07T00:00:01.000Z', '2026-12-07T00:00:01.000Z', 0);
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-held', '/repo');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t-held', 'd1', '2026-12-07T00:00:01.000Z', 'd1');",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO hold (task_ref, owner_kind, owner_id, reason, until, held_at) VALUES (1, 'operator', '1', 'short hold', ?1, ?2)",
                params![&hold_until, &now_s],
            )
            .unwrap();
        }

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let sched = Scheduler::new(db.clone(), dir.clone(), home.clone());
        sched.sync_state().await.expect("sync");
        let before = now_epoch_ms();
        let hint = sched.next_wake_hint_ms() as i64;
        let after = now_epoch_ms();
        assert!(
            (until_ms - after..=until_ms - before).contains(&hint),
            "next_wake_hint_ms must wake when the hold ends, got {hint}ms for {}ms",
            until_ms - before
        );

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
