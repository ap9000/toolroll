//! Serial P2 housekeeping coordinator, IPC routes, and CLI dispatch for Slice 3:
//! ledger chain, online + live backups, retention & notification lifecycle, check-history
//! pruning, checkout cleanup/slimming/plan, landed-work cleanup & serialized branch deletion,
//! storage sweep, and gate/after reconcile passes.

use crate::backup::{
    backup_due_conn, backup_marker_file, backup_now_conn, backup_pass_conn, iso_from_ms,
    live_backup_pass_conn, live_backup_pass_engine, now_epoch_ms, online_copy_to, parse_iso_ms,
    prune_live_copies, LiveCopyMemory,
};
use crate::checkout_cleanup::{
    checkout_plan_conn, checkout_plan_engine, clean_checkouts_conn, discard_checkout_conn,
    finished_checkouts, slim_kept_checkouts_conn, task_statuses, DeployedRelease,
};
use crate::db::{EngineDb, WritePriority};
use crate::ipc::Role;
use crate::landed_cleanup::{
    delete_branch_serialized_conn, finish_landed_conn, has_landed_backlog_conn, landed_proof_local,
    landed_summary_conn, record_branch_intent_conn, remote_landed_proof_conn,
    scan_landed_results_conn, scan_landed_results_with_deadline, sweep_remote_main_leftovers,
    LandedBranch, LandedItem, PullRequestFact, AUTO_ITEMS, AUTO_LOOKS, LANDED_PASS_MS,
};
use crate::ledger::{
    ledger_checkpoint_conn, matches_outside_checkpoint_conn, seal_ledger_conn, seal_ledger_engine,
    verify_ledger_chain_conn, CheckpointHead, VerifiedHead,
};
use crate::liveness::{machine_context_from_os, MachineContext};
use crate::retention::{
    daily_retention_conn, daily_retention_engine, notification_lifecycle_preview,
    prune_check_history_conn, prune_check_history_engine, retention_plan_conn,
    sweep_notification_lifecycle_conn, sweep_notification_lifecycle_engine, sweep_retention_conn,
    sweep_retention_engine, RetentionPeriods, CHECK_HISTORY_PRUNE_BATCH, NOTIFICATION_SWEEP_BATCH,
};
use crate::scheduler::Scheduler;
use crate::storage_sweep::{
    default_temp_roots, execute_sweep_conn_with_options, run_storage_sweep_engine,
    try_claim_idle_storage_sweep, try_claim_idle_storage_sweep_conn, SweepRunOptions,
    SWEEP_CHECK_MS,
};
use crate::worktree_pool::{
    native_probe, open_cli_rw_db, EngineDbWorktreeStore, PoolContext, SqliteWorktreeStore,
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LIVE_RETAIN_MS: i64 = 24 * 60 * 60_000;
const LIVE_FILE_BOUND: i64 = 500;
const SLIM_PASS_MS: u64 = 60_000;
const LEFTOVER_SWEEP_LIMIT: usize = 8;

/// Shared coordinator inside `toolroll-engine serve` coordinating P2 housekeeping passes.
///
/// Crucial concurrency invariant: `gate_serial` is ONLY for fast local gate maintenance and is
/// NEVER held across after-pass or remote network I/O. Landed-work network checks (`ls-remote`,
/// `fetch`) run with hard deadlines and a non-blocking per-repo in-flight set so one stalled
/// remote can NEVER wedge gates or housekeeping for any other project.
pub struct HousekeepingCoordinator {
    pub db: Arc<EngineDb>,
    pub scheduler: Arc<Scheduler>,
    pub db_path: PathBuf,
    pub state_dir: PathBuf,
    pub home_dir: PathBuf,
    pub path_env: String,
    pub machine: MachineContext,
    pub started_ms: i64,
    gate_serial: tokio::sync::Mutex<()>,
    after_repo_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    landed_in_flight: Arc<Mutex<HashSet<String>>>,
    retention_running: Arc<AtomicBool>,
    sweep_running: Arc<AtomicBool>,
    sweep_started_owed: Arc<AtomicBool>,
    sweep_last_checked_ms: Mutex<Option<i64>>,
    live_memory: Arc<Mutex<LiveCopyMemory>>,
}

impl HousekeepingCoordinator {
    pub fn new(
        db: Arc<EngineDb>,
        scheduler: Arc<Scheduler>,
        db_path: PathBuf,
        state_dir: PathBuf,
        home_dir: PathBuf,
        machine: MachineContext,
    ) -> Arc<Self> {
        Self::new_with_path_env(
            db,
            scheduler,
            db_path,
            state_dir,
            home_dir,
            std::env::var("PATH").unwrap_or_default(),
            machine,
        )
    }

    pub fn new_with_path_env(
        db: Arc<EngineDb>,
        scheduler: Arc<Scheduler>,
        db_path: PathBuf,
        state_dir: PathBuf,
        home_dir: PathBuf,
        path_env: String,
        machine: MachineContext,
    ) -> Arc<Self> {
        Arc::new(Self {
            db,
            scheduler,
            db_path,
            state_dir,
            home_dir,
            path_env,
            machine,
            started_ms: now_epoch_ms(),
            gate_serial: tokio::sync::Mutex::new(()),
            after_repo_locks: Mutex::new(HashMap::new()),
            landed_in_flight: Arc::new(Mutex::new(HashSet::new())),
            retention_running: Arc::new(AtomicBool::new(false)),
            sweep_running: Arc::new(AtomicBool::new(false)),
            sweep_started_owed: Arc::new(AtomicBool::new(false)),
            sweep_last_checked_ms: Mutex::new(None),
            live_memory: Arc::new(Mutex::new(LiveCopyMemory::default())),
        })
    }

    fn repo_local_lock(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self
            .after_repo_locks
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        map.entry(key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn effective_machine(&self, body: &Value) -> MachineContext {
        let mut m = self.machine.clone();
        if let Some(pid) = body.get("holderPid").and_then(|v| v.as_u64()) {
            if pid > 0 && pid <= u32::MAX as u64 {
                m.current_pid = pid as u32;
            }
        }
        m
    }
}

fn parse_now_ms(body: &Value) -> i64 {
    body.get("now")
        .and_then(|v| v.as_str())
        .and_then(parse_iso_ms)
        .or_else(|| body.get("nowMs").and_then(|v| v.as_i64()))
        .unwrap_or_else(now_epoch_ms)
}

/// Read-before-lock P2 gate maintenance: reaps expired claims, sweeps run_activity &
/// ceremony_nonce & expired fast_preview, seals action_ledger, and adopts worktrees.
async fn run_gate_core(
    coord: &Arc<HousekeepingCoordinator>,
    body: &Value,
) -> Result<Value, String> {
    let _guard = coord.gate_serial.lock().await;
    let now_ms = parse_now_ms(body);
    let now_iso = iso_from_ms(now_ms);
    let repo = body.get("repo").and_then(|v| v.as_str()).map(String::from);
    let pool_root = body
        .get("poolRoot")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or_else(|| coord.state_dir.join("worktrees"));

    // 1. Read-before-lock check for expired claims, stale run_activity, expired ceremony_nonce & fast_preview.
    let now_r = now_iso.clone();
    let act_cut = iso_from_ms(now_ms - LIVE_RETAIN_MS);
    let act_cut_r = act_cut.clone();
    let (has_expired_claims, has_stale_activity, has_expired_nonces, has_expired_previews) = coord
        .db
        .read(Duration::from_secs(5), true, move |conn| {
            let exp_claims = conn
                .query_row(
                    "SELECT 1 FROM claim WHERE released_at IS NULL AND expires_at <= ?1 LIMIT 1",
                    [&now_r],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .ok()
                .flatten()
                .is_some();
            let stale_act = conn
                .query_row(
                    "SELECT 1 FROM run_activity WHERE run IN (SELECT id FROM run WHERE outcome IS NOT NULL) AND at < ?1 LIMIT 1",
                    [&act_cut_r],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .ok()
                .flatten()
                .is_some()
                || conn
                    .query_row(
                        "SELECT COUNT(*) FROM run_activity WHERE run IN (SELECT id FROM run WHERE outcome IS NOT NULL)",
                        [],
                        |r| r.get::<_, i64>(0),
                    )
                    .unwrap_or(0)
                    > LIVE_FILE_BOUND;
            let exp_nonces = conn
                .query_row(
                    "SELECT 1 FROM ceremony_nonce WHERE expires_at <= ?1 LIMIT 1",
                    [&now_r],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .ok()
                .flatten()
                .is_some();
            let exp_prev = conn
                .query_row(
                    "SELECT 1 FROM fast_preview WHERE expires_at <= ?1 LIMIT 1",
                    [&now_r],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .ok()
                .flatten()
                .is_some();
            Ok((exp_claims, stale_act, exp_nonces, exp_prev))
        })
        .await?;

    let mut reaped_leases: Vec<String> = Vec::new();
    let mut activity_swept = 0usize;

    if has_expired_claims || has_stale_activity || has_expired_nonces || has_expired_previews {
        let stamp = now_iso.clone();
        let cut = act_cut.clone();
        let (leases, act_del) = coord
            .db
            .write_immediate(WritePriority::P2, move |tx| {
                let mut leases = Vec::new();
                if has_expired_claims {
                    let mut stmt = tx
                        .prepare("SELECT lease_id FROM claim WHERE released_at IS NULL AND expires_at <= ?1")
                        .map_err(|e| format!("reap select: {e}"))?;
                    leases = stmt
                        .query_map([&stamp], |r| r.get::<_, String>(0))
                        .map_err(|e| format!("reap query: {e}"))?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|e| format!("reap collect: {e}"))?;
                    if !leases.is_empty() {
                        tx.execute(
                            "UPDATE claim SET released_at = ?1, released_by = 'reaped' WHERE released_at IS NULL AND expires_at <= ?1",
                            [&stamp],
                        )
                        .map_err(|e| format!("reap update: {e}"))?;
                    }
                }
                let mut act = 0usize;
                if has_stale_activity {
                    let finished = "run IN (SELECT id FROM run WHERE outcome IS NOT NULL)";
                    act += tx
                        .execute(
                            &format!("DELETE FROM run_activity WHERE at < ?1 AND {finished}"),
                            [&cut],
                        )
                        .unwrap_or(0);
                    act += tx
                        .execute(
                            &format!(
                                "DELETE FROM run_activity WHERE {finished} AND run NOT IN \
                                 (SELECT run FROM run_activity WHERE {finished} ORDER BY at DESC, run DESC LIMIT ?1)"
                            ),
                            [LIVE_FILE_BOUND],
                        )
                        .unwrap_or(0);
                }
                if has_expired_nonces {
                    let _ = tx.execute("DELETE FROM ceremony_nonce WHERE expires_at <= ?1", [&stamp]);
                }
                if has_expired_previews {
                    let _ = tx.execute("DELETE FROM fast_preview WHERE expires_at <= ?1", [&stamp]);
                }
                Ok((leases, act))
            })
            .await?;
        reaped_leases = leases;
        activity_swept = act_del;
    }

    // 2. Seal action_ledger in P2 batches (no-op read when already sealed).
    let sealed = seal_ledger_engine(&coord.db).await.unwrap_or(0);

    // 3. Worktree adoption for `repo` (if provided and not skipped) on blocking pool via EngineDbWorktreeStore.
    let skip_adopt = body
        .get("skipAdopt")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let adoption = if !skip_adopt {
        if let Some(repo_str) = repo {
            let db_arc = coord.db.clone();
            let home = coord.home_dir.clone();
            let state_dir = coord.state_dir.clone();
            let machine = coord.effective_machine(body);
            let iso = now_iso.clone();
            let handle = tokio::runtime::Handle::current();
            tokio::task::spawn_blocking(move || {
                let store = EngineDbWorktreeStore::new(db_arc, handle);
                let pool = PoolContext::new(
                    &store,
                    pool_root,
                    home,
                    machine,
                    native_probe(),
                    Some(state_dir),
                );
                match pool.adopt(&repo_str, &iso) {
                    Ok((adopted, forgotten)) => json!({
                        "ok": true,
                        "adopted": adopted,
                        "forgotten": forgotten,
                    }),
                    Err(msg) => json!({
                        "ok": false,
                        "message": msg,
                    }),
                }
            })
            .await
            .map_err(|e| format!("adopt join: {e}"))?
        } else {
            json!({ "ok": true, "adopted": [], "forgotten": [] })
        }
    } else {
        json!({ "ok": true, "adopted": [], "forgotten": [] })
    };

    Ok(json!({
        "ok": adoption.get("ok").and_then(|v| v.as_bool()).unwrap_or(true),
        "reaped": reaped_leases,
        "activitySwept": activity_swept,
        "sealed": sealed,
        "adoption": adoption,
    }))
}

/// P2 after-gate housekeeping pass: leftover sweep, bounded landed-work teardown + scan
/// (NEVER holding any shared reconcile mutex across network I/O!), per-repo checkout cleanup +
/// slimming (persisted cursor), daily retention (no VACUUM), and idle storage sweep launch.
async fn run_after_core(
    coord: &Arc<HousekeepingCoordinator>,
    body: &Value,
) -> Result<Value, String> {
    let now_ms = parse_now_ms(body);
    let repo = body.get("repo").and_then(|v| v.as_str()).map(String::from);
    let evidence_root = body
        .get("evidenceRoot")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or_else(|| coord.state_dir.join("evidence"));
    let pool_root = body
        .get("poolRoot")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or_else(|| coord.state_dir.join("worktrees"));
    let service = body
        .get("service")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let skip_storage_sweep = body
        .get("skipStorageSweep")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    // 1. Leftover `.remote-main-*` cleanup (no shared mutex needed).
    let ev_left = evidence_root.clone();
    let started_ms = coord.started_ms;
    let leftovers = tokio::task::spawn_blocking(move || {
        sweep_remote_main_leftovers(&ev_left, started_ms, LEFTOVER_SWEEP_LIMIT)
    })
    .await
    .unwrap_or_default();

    // 2. Landed work finish + scan (may perform remote Git network I/O: bounded by LANDED_PASS_MS
    //    and guarded ONLY by a non-blocking per-repo in-flight set — NEVER holds gate_serial or
    //    any cross-project mutex!).
    let machine = coord.effective_machine(body);
    let (landed_steps, landed_scan) = if let Some(ref repo_str) = repo {
        let claimed_landed = coord
            .landed_in_flight
            .lock()
            .map(|mut set| set.insert(repo_str.clone()))
            .unwrap_or(false);
        if claimed_landed {
            struct InFlightGuard {
                set: Arc<Mutex<HashSet<String>>>,
                key: String,
            }
            impl Drop for InFlightGuard {
                fn drop(&mut self) {
                    if let Ok(mut g) = self.set.lock() {
                        g.remove(&self.key);
                    }
                }
            }
            let _landed_guard = InFlightGuard {
                set: coord.landed_in_flight.clone(),
                key: repo_str.clone(),
            };
            let db_path = coord.db_path.clone();
            let home = coord.home_dir.clone();
            let state_dir = coord.state_dir.clone();
            let machine_land = machine.clone();
            let sched = coord.scheduler.clone();
            let ev_land = evidence_root.clone();
            let pool_land = pool_root.clone();
            let repo_land = repo_str.clone();
            tokio::task::spawn_blocking(move || {
                let mut conn = open_cli_rw_db(&db_path)?;
                let store_conn = open_cli_rw_db(&db_path)?;
                let wt_store = SqliteWorktreeStore::new(&store_conn);
                let pool = PoolContext::new(
                    &wt_store,
                    pool_land,
                    home.clone(),
                    machine_land,
                    native_probe(),
                    Some(state_dir.clone()),
                );
                let mut steps = Vec::new();
                let mut scan_proven = Vec::new();
                #[cfg(test)]
                if let Some(hook) = crate::housekeeping::test_after_network_hook() {
                    hook(Some(repo_land.as_str()));
                }
                if has_landed_backlog_conn(&conn, &repo_land).unwrap_or(false) {
                    let landed_deadline = Instant::now() + Duration::from_millis(LANDED_PASS_MS);
                    if let Ok(st) = finish_landed_conn(
                        &mut conn,
                        &pool,
                        &home,
                        &ev_land,
                        now_ms,
                        Some(&repo_land),
                        Some(AUTO_ITEMS),
                        None,
                        Some(LANDED_PASS_MS),
                        Some(&sched),
                        Some(&state_dir),
                    ) {
                        steps = st;
                    }
                    if Instant::now() < landed_deadline {
                        if let Ok(sc) = scan_landed_results_with_deadline(
                            &conn,
                            &ev_land,
                            Path::new(&repo_land),
                            None,
                            Some(AUTO_LOOKS),
                            Some(&state_dir),
                            Some(landed_deadline),
                        ) {
                            scan_proven = sc.proven;
                        }
                    }
                }
                Ok::<_, String>((steps, scan_proven))
            })
            .await
            .map_err(|e| format!("after landed join: {e}"))??
        } else {
            (Vec::new(), Vec::new())
        }
    } else {
        (Vec::new(), Vec::new())
    };

    // 3. Strictly local per-repo checkout cleanup + slimming (serialized per repo only).
    let repo_lock = coord.repo_local_lock(repo.as_deref().unwrap_or("*"));
    let (cleaned, slimmed) = {
        let _repo_guard = repo_lock.lock().await;
        let db_path = coord.db_path.clone();
        let home = coord.home_dir.clone();
        let state_dir = coord.state_dir.clone();
        let machine_clean = machine.clone();
        let pool_clean = pool_root.clone();
        let repo_clean = repo.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = open_cli_rw_db(&db_path)?;
            let store_conn = open_cli_rw_db(&db_path)?;
            let wt_store = SqliteWorktreeStore::new(&store_conn);
            let pool = PoolContext::new(
                &wt_store,
                pool_clean,
                home,
                machine_clean,
                native_probe(),
                Some(state_dir),
            );
            let repo_opt = repo_clean.as_deref();
            let cleaned = clean_checkouts_conn(
                &mut conn, &pool, now_ms, false, "worker", repo_opt, None, false, false, None, None,
            )?;
            let slimmed = slim_kept_checkouts_conn(
                &mut conn,
                &pool,
                now_ms,
                "worker",
                repo_opt,
                Some(SLIM_PASS_MS),
            )?;
            Ok::<_, String>((cleaned, slimmed))
        })
        .await
        .map_err(|e| format!("after local cleanup join: {e}"))??
    };

    // 4. Daily retention (P2 100-row batches, NO VACUUM, non-blocking single-flight guard).
    let retention = if coord
        .retention_running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        let res = daily_retention_engine(&coord.db, &evidence_root, now_ms)
            .await
            .ok()
            .flatten();
        coord.retention_running.store(false, Ordering::Release);
        res
    } else {
        None
    };

    // 5. Idle storage sweep (single-flight background thread on low-priority thread I/O + normal P2 EngineDb commits)
    let mut sweep_started = false;
    if service && !skip_storage_sweep && !coord.sweep_running.load(Ordering::Acquire) {
        let started_owed = coord.sweep_started_owed.load(Ordering::Acquire);
        let throttled = coord
            .sweep_last_checked_ms
            .lock()
            .ok()
            .and_then(|g| *g)
            .is_some_and(|seen| now_ms >= seen && now_ms - seen < SWEEP_CHECK_MS);
        let check_now = !throttled
            || (!started_owed
                && coord
                    .db
                    .read(Duration::from_secs(2), true, {
                        let db_f = coord.db_path.clone();
                        move |conn| {
                            Ok(crate::checkout_cleanup::finished_once_owed_conn(
                                conn, &db_f, None,
                            ))
                        }
                    })
                    .await
                    .unwrap_or(false));
        if check_now {
            if let Ok(mut last) = coord.sweep_last_checked_ms.lock() {
                *last = Some(now_ms);
            }
            if let Ok(Some(claim)) = try_claim_idle_storage_sweep(
                &coord.db,
                coord.db_path.clone(),
                true,
                started_owed,
                false,
                now_ms,
            )
            .await
            {
                if claim.owed {
                    coord.sweep_started_owed.store(true, Ordering::Release);
                }
                if coord
                    .sweep_running
                    .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
                {
                    sweep_started = true;
                    let flag = coord.sweep_running.clone();
                    let db_arc = coord.db.clone();
                    let db_f = coord.db_path.clone();
                    let proot = Some(pool_root.clone());
                    let home_sw = coord.home_dir.clone();
                    let path_sw = Some(coord.path_env.clone());
                    let machine_sw = coord.effective_machine(body);
                    let temp_roots: Vec<PathBuf> = body
                        .get("tempRoots")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(PathBuf::from))
                                .collect()
                        })
                        .unwrap_or_else(default_temp_roots);
                    let opts = SweepRunOptions {
                        claimed_at_ms: Some(claim.claimed_at_ms),
                        ..Default::default()
                    };
                    tokio::spawn(async move {
                        struct ClearFlagOnDrop(Arc<AtomicBool>);
                        impl Drop for ClearFlagOnDrop {
                            fn drop(&mut self) {
                                self.0.store(false, Ordering::Release);
                            }
                        }
                        let _flag_guard = ClearFlagOnDrop(flag);
                        let _ = run_storage_sweep_engine(
                            &db_arc,
                            db_f,
                            proot,
                            home_sw,
                            path_sw,
                            temp_roots,
                            "worker".to_string(),
                            now_ms,
                            machine_sw,
                            true,
                            opts,
                        )
                        .await;
                    });
                }
            }
        }
    }

    // 5. Seal any new ledger rows written during cleanup.
    let _ = seal_ledger_engine(&coord.db).await;

    Ok(json!({
        "ok": true,
        "leftoversRemoved": leftovers.len(),
        "landedSteps": landed_steps,
        "landedProven": landed_scan,
        "cleaned": cleaned,
        "slimmed": slimmed,
        "retention": retention,
        "sweepStarted": sweep_started,
    }))
}

/// Dispatch Slice 3 housekeeping & read-only checkout-plan routes over daemon IPC.
pub async fn handle_housekeeping_route(
    role: Role,
    method: &str,
    path: &str,
    body: Value,
    coord: Arc<HousekeepingCoordinator>,
) -> Option<(u16, Value)> {
    // Console + Executor read-only route: `/v1/checkout-plan`
    if method == "POST" && path == "/v1/checkout-plan" {
        let now_ms = parse_now_ms(&body);
        let manual = body.get("manual").and_then(|v| v.as_bool()).unwrap_or(true);
        let repo = body.get("repo").and_then(|v| v.as_str()).map(String::from);
        let pool_root = body
            .get("poolRoot")
            .and_then(|v| v.as_str())
            .map(PathBuf::from)
            .unwrap_or_else(|| coord.state_dir.join("worktrees"));
        let machine = coord.effective_machine(&body);
        return Some(
            match checkout_plan_engine(
                &coord.db,
                pool_root,
                coord.home_dir.clone(),
                machine,
                now_ms,
                manual,
                repo,
            )
            .await
            {
                Ok(plan) => (
                    200,
                    serde_json::to_value(plan).unwrap_or_else(|_| json!({})),
                ),
                Err(err) => (500, json!({ "error": err })),
            },
        );
    }

    if !path.starts_with("/v1/housekeeping/") {
        return None;
    }
    if role != Role::Executor {
        return Some((
            403,
            json!({ "error": "forbidden for role", "role": role.as_str(), "path": path }),
        ));
    }
    if method != "POST" {
        return Some((405, json!({ "error": "method not allowed" })));
    }

    let op = &path["/v1/housekeeping/".len()..];
    match op {
        "gate" => Some(match run_gate_core(&coord, &body).await {
            Ok(v) => (200, v),
            Err(err) => (500, json!({ "error": err })),
        }),
        "after" => Some(match run_after_core(&coord, &body).await {
            Ok(v) => (200, v),
            Err(err) => (500, json!({ "error": err })),
        }),
        "ledger/seal" => Some(match seal_ledger_engine(&coord.db).await {
            Ok(n) => (200, json!({ "ok": true, "sealed": n })),
            Err(err) => (500, json!({ "error": err })),
        }),
        "ledger/verify" => {
            let from: Option<VerifiedHead> = body
                .get("from")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let checked_at = body
                .get("checkedAt")
                .and_then(|v| v.as_str())
                .map(String::from);
            Some(
                match coord
                    .db
                    .read(Duration::from_secs(30), true, move |conn| {
                        verify_ledger_chain_conn(conn, from.as_ref(), checked_at)
                    })
                    .await
                {
                    Ok(report) => (
                        200,
                        serde_json::to_value(report).unwrap_or_else(|_| json!({})),
                    ),
                    Err(err) => (500, json!({ "error": err })),
                },
            )
        }
        "ledger/match" => {
            let checkpoint = body
                .get("checkpoint")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            Some(
                match coord
                    .db
                    .read(Duration::from_secs(5), true, move |conn| {
                        matches_outside_checkpoint_conn(conn, &checkpoint)
                    })
                    .await
                {
                    Ok(res) => (200, serde_json::to_value(res).unwrap_or_else(|_| json!({}))),
                    Err(err) => (500, json!({ "error": err })),
                },
            )
        }
        "live-backup/pass" => {
            let holder = body
                .get("holder")
                .and_then(|v| v.as_str())
                .unwrap_or("engine")
                .to_string();
            let forbidden: Vec<String> = body
                .get("forbidden")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let now_ms = parse_now_ms(&body);
            Some(
                match live_backup_pass_engine(
                    &coord.db,
                    &coord.db_path,
                    &holder,
                    forbidden,
                    now_ms,
                    &coord.live_memory,
                )
                .await
                {
                    Ok(out) => (200, serde_json::to_value(out).unwrap_or_else(|_| json!({}))),
                    Err(err) => (500, json!({ "error": err })),
                },
            )
        }
        "retention/daily" => {
            let evidence_root = body
                .get("evidenceRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .unwrap_or_else(|| coord.state_dir.join("evidence"));
            let now_ms = parse_now_ms(&body);
            Some(
                match daily_retention_engine(&coord.db, &evidence_root, now_ms).await {
                    Ok(out) => (200, serde_json::to_value(out).unwrap_or(Value::Null)),
                    Err(err) => (500, json!({ "error": err })),
                },
            )
        }
        "retention/sweep" => {
            let evidence_root = body
                .get("evidenceRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .unwrap_or_else(|| coord.state_dir.join("evidence"));
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("worker");
            let now_ms = parse_now_ms(&body);
            Some(
                match sweep_retention_engine(&coord.db, &evidence_root, now_ms, actor).await {
                    Ok(out) => (200, serde_json::to_value(out).unwrap_or_else(|_| json!({}))),
                    Err(err) => (500, json!({ "error": err })),
                },
            )
        }
        "retention/lifecycle-sweep" => {
            let now_ms = parse_now_ms(&body);
            let batch = body
                .get("batch")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(NOTIFICATION_SWEEP_BATCH);
            Some(
                match sweep_notification_lifecycle_engine(&coord.db, now_ms, batch).await {
                    Ok(out) => (200, serde_json::to_value(out).unwrap_or_else(|_| json!({}))),
                    Err(err) => (500, json!({ "error": err })),
                },
            )
        }
        "retention/prune-history" => {
            let now_ms = parse_now_ms(&body);
            let batch = body
                .get("batch")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(CHECK_HISTORY_PRUNE_BATCH);
            Some(
                match prune_check_history_engine(&coord.db, now_ms, batch).await {
                    Ok(n) => (200, json!({ "removed": n })),
                    Err(err) => (500, json!({ "error": err })),
                },
            )
        }
        "landed/delete-branch" => {
            let Ok(item) = serde_json::from_value::<LandedItem>(
                body.get("item").cloned().unwrap_or(Value::Null),
            ) else {
                return Some((400, json!({ "error": "missing or invalid landed item" })));
            };
            let now_ms = parse_now_ms(&body);
            let db_path = coord.db_path.clone();
            let home = coord.home_dir.clone();
            let state_dir = coord.state_dir.clone();
            let sched = coord.scheduler.clone();
            Some(
                match tokio::task::spawn_blocking(move || {
                    let mut conn = open_cli_rw_db(&db_path)?;
                    Ok::<_, String>(delete_branch_serialized_conn(
                        &mut conn,
                        &home,
                        &item,
                        now_ms,
                        Some(&sched),
                        Some(&state_dir),
                    ))
                })
                .await
                {
                    Ok(Ok(res)) => (200, serde_json::to_value(res).unwrap_or_else(|_| json!({}))),
                    Ok(Err(err)) => (500, json!({ "error": err })),
                    Err(err) => (500, json!({ "error": err.to_string() })),
                },
            )
        }
        "sweep/run" => {
            let now_ms = parse_now_ms(&body);
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("worker")
                .to_string();
            let pool_root = body
                .get("poolRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from);
            let temp_roots: Vec<PathBuf> = body
                .get("tempRoots")
                .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
                .map(|v| v.into_iter().map(PathBuf::from).collect())
                .unwrap_or_else(default_temp_roots);
            let save = body.get("save").and_then(|v| v.as_bool()).unwrap_or(true);
            let opts = match parse_sweep_run_options(&body) {
                Ok(o) => o,
                Err(err) => return Some((400, json!({ "error": err }))),
            };
            let machine = coord.effective_machine(&body);
            Some(
                match run_storage_sweep_engine(
                    &coord.db,
                    coord.db_path.clone(),
                    pool_root,
                    coord.home_dir.clone(),
                    Some(coord.path_env.clone()),
                    temp_roots,
                    actor,
                    now_ms,
                    machine,
                    save,
                    opts,
                )
                .await
                {
                    Ok(rec) => (200, serde_json::to_value(rec).unwrap_or_else(|_| json!({}))),
                    Err(err) => (500, json!({ "error": err })),
                },
            )
        }
        "sweep/idle" => {
            let now_ms = parse_now_ms(&body);
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("worker")
                .to_string();
            let pool_root = body
                .get("poolRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from);
            let temp_roots: Vec<PathBuf> = body
                .get("tempRoots")
                .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
                .map(|v| v.into_iter().map(PathBuf::from).collect())
                .unwrap_or_else(default_temp_roots);
            let started_owed = body
                .get("startedOwed")
                .and_then(|v| v.as_bool())
                .unwrap_or_else(|| coord.sweep_started_owed.load(Ordering::Acquire));
            let ready_busy = body
                .get("readyBusy")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut opts = match parse_sweep_run_options(&body) {
                Ok(o) => o,
                Err(err) => return Some((400, json!({ "error": err }))),
            };
            let claim = match try_claim_idle_storage_sweep(
                &coord.db,
                coord.db_path.clone(),
                pool_root.is_some(),
                started_owed,
                ready_busy,
                now_ms,
            )
            .await
            {
                Ok(Some(c)) => c,
                Ok(None) => return Some((200, Value::Null)),
                Err(err) => return Some((500, json!({ "error": err }))),
            };
            if claim.owed {
                coord.sweep_started_owed.store(true, Ordering::Release);
            }
            opts.claimed_at_ms = Some(claim.claimed_at_ms);
            let machine = coord.effective_machine(&body);
            Some(
                match run_storage_sweep_engine(
                    &coord.db,
                    coord.db_path.clone(),
                    pool_root,
                    coord.home_dir.clone(),
                    Some(coord.path_env.clone()),
                    temp_roots,
                    actor,
                    now_ms,
                    machine,
                    true,
                    opts,
                )
                .await
                {
                    Ok(rec) => (200, serde_json::to_value(rec).unwrap_or_else(|_| json!({}))),
                    Err(err) => (500, json!({ "error": err })),
                },
            )
        }
        _ => {
            // Fall through to stateless/CLI-equivalent synchronous handler on blocking pool for remaining ops!
            let op_owned = op.to_string();
            let db_path = coord.db_path.clone();
            let home = coord.home_dir.clone();
            let path_env = coord.path_env.clone();
            let state_dir = coord.state_dir.clone();
            let machine = coord.effective_machine(&body);
            let sched = coord.scheduler.clone();
            let (group, sub) = match op_owned.split_once('/') {
                Some((g, s)) => (g.to_string(), s.to_string()),
                None => return None,
            };
            Some(
                match tokio::task::spawn_blocking(move || {
                    dispatch_cli_housekeeping_op_with_path(
                        &group,
                        &sub,
                        &body,
                        Some(&db_path),
                        &home,
                        Some(path_env.as_str()),
                        Some(&state_dir),
                        &machine,
                        Some(&sched),
                    )
                })
                .await
                {
                    Ok(Ok(val)) => (200, val),
                    Ok(Err(err)) => (500, json!({ "error": err })),
                    Err(err) => (500, json!({ "error": err.to_string() })),
                },
            )
        }
    }
}

fn open_db_with_timeout(path: &Path, timeout_ms: Option<u64>) -> Result<Connection, String> {
    let conn = open_cli_rw_db(path)?;
    if let Some(ms) = timeout_ms {
        let _ = conn.busy_timeout(Duration::from_millis(ms));
    }
    Ok(conn)
}

/// Shared synchronous dispatcher for both CLI (`toolroll-engine <group> <op> --json ...`)
/// and daemon fallback routes.
#[allow(clippy::too_many_arguments)]
pub fn dispatch_cli_housekeeping_op(
    group: &str,
    op: &str,
    body: &Value,
    default_db: Option<&Path>,
    default_home: &Path,
    default_state_dir: Option<&Path>,
    machine: &MachineContext,
    scheduler: Option<&Scheduler>,
) -> Result<Value, String> {
    dispatch_cli_housekeeping_op_with_path(
        group,
        op,
        body,
        default_db,
        default_home,
        None,
        default_state_dir,
        machine,
        scheduler,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn dispatch_cli_housekeeping_op_with_path(
    group: &str,
    op: &str,
    body: &Value,
    default_db: Option<&Path>,
    default_home: &Path,
    default_path_env: Option<&str>,
    default_state_dir: Option<&Path>,
    machine: &MachineContext,
    scheduler: Option<&Scheduler>,
) -> Result<Value, String> {
    let db_path = body
        .get("db")
        .or_else(|| body.get("databaseFile"))
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .or_else(|| default_db.map(Path::to_path_buf));
    let home = body
        .get("home")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_home.to_path_buf());
    let state_dir = default_state_dir.map(Path::to_path_buf).or_else(|| {
        db_path
            .as_deref()
            .and_then(|p| p.parent().map(Path::to_path_buf))
    });
    let now_ms = parse_now_ms(body);
    let busy_ms = body.get("busyTimeoutMs").and_then(|v| v.as_u64());

    let mut eff_machine = machine.clone();
    if let Some(pid) = body.get("holderPid").and_then(|v| v.as_u64()) {
        if pid > 0 && pid <= u32::MAX as u64 {
            eff_machine.current_pid = pid as u32;
        }
    }

    match (group, op) {
        ("ledger", "seal") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            match seal_ledger_conn(&mut conn) {
                Ok(n) => Ok(json!({ "ok": true, "sealed": n })),
                Err(rusqlite::Error::SqliteFailure(err, msg))
                    if err.code == rusqlite::ErrorCode::DatabaseBusy
                        || err.code == rusqlite::ErrorCode::DatabaseLocked =>
                {
                    Ok(json!({
                        "ok": false,
                        "busy": true,
                        "errcode": err.extended_code,
                        "error": msg.unwrap_or_else(|| "database is locked".to_string())
                    }))
                }
                Err(e) => Err(format!("ledger seal: {e}")),
            }
        }
        ("ledger", "verify") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let from: Option<VerifiedHead> = body
                .get("from")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let checked_at = body
                .get("checkedAt")
                .and_then(|v| v.as_str())
                .map(String::from);
            let rep = verify_ledger_chain_conn(&conn, from.as_ref(), checked_at)?;
            serde_json::to_value(rep).map_err(|e| e.to_string())
        }
        ("ledger", "match") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let cp = body
                .get("checkpoint")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let res = matches_outside_checkpoint_conn(&conn, cp)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("ledger", "checkpoint") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let by = body.get("by").and_then(|v| v.as_str()).unwrap_or("system");
            let automatic = body
                .get("automatic")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let head: Option<CheckpointHead> = body
                .get("head")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let res = ledger_checkpoint_conn(
                &mut conn,
                by,
                &iso_from_ms(now_ms),
                automatic,
                head.as_ref(),
            )?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("backup", "online-copy") => {
            let src = body
                .get("source")
                .and_then(|v| v.as_str())
                .ok_or("missing source")?;
            let dst = body
                .get("target")
                .and_then(|v| v.as_str())
                .ok_or("missing target")?;
            let (bytes, schema_version) = online_copy_to(Path::new(src), Path::new(dst))?;
            Ok(json!({ "ok": true, "bytes": bytes, "schemaVersion": schema_version }))
        }
        ("backup", "now") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let trigger = body
                .get("trigger")
                .and_then(|v| v.as_str())
                .unwrap_or("manual");
            let res = backup_now_conn(&mut conn, db, trigger, now_ms)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("backup", "pass") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let holder = body
                .get("holder")
                .and_then(|v| v.as_str())
                .unwrap_or("console");
            let res = backup_pass_conn(&mut conn, db, holder, now_ms)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("backup", "due") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let due = backup_due_conn(&conn, now_ms)?;
            Ok(json!({ "due": due }))
        }
        ("backup", "live-marker") => {
            let src = body
                .get("source")
                .and_then(|v| v.as_str())
                .ok_or("missing source")?;
            match backup_marker_file(Path::new(src)) {
                Ok(marker) => Ok(json!({ "ok": true, "marker": marker })),
                Err(problem) => Ok(json!({ "ok": false, "problem": problem })),
            }
        }
        ("backup", "live-pass") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let holder = body
                .get("holder")
                .and_then(|v| v.as_str())
                .unwrap_or("worker");
            let forbidden: Vec<String> = body
                .get("forbidden")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let mut memory: LiveCopyMemory = body
                .get("memory")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let outcome =
                live_backup_pass_conn(&mut conn, db, holder, &forbidden, now_ms, &mut memory)?;
            Ok(json!({ "outcome": outcome, "memory": memory }))
        }
        ("backup", "live-prune") => {
            let folder = body
                .get("folder")
                .and_then(|v| v.as_str())
                .ok_or("missing folder")?;
            let tag = body
                .get("tag")
                .and_then(|v| v.as_str())
                .ok_or("missing tag")?;
            let keep = body.get("keep").and_then(|v| v.as_u64()).unwrap_or(24) as usize;
            let protect: Vec<String> = body
                .get("protect")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let removed = prune_live_copies(Path::new(folder), tag, keep, now_ms, &protect);
            Ok(json!({ "removed": removed }))
        }
        ("retention", "plan") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let ev = body
                .get("evidenceRoot")
                .and_then(|v| v.as_str())
                .ok_or("missing evidenceRoot")?;
            let periods: Option<RetentionPeriods> = body
                .get("periods")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let plan = retention_plan_conn(&conn, Path::new(ev), now_ms, periods)?;
            serde_json::to_value(plan).map_err(|e| e.to_string())
        }
        ("retention", "sweep") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let ev = body
                .get("evidenceRoot")
                .and_then(|v| v.as_str())
                .ok_or("missing evidenceRoot")?;
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("worker");
            let reclaim = body
                .get("reclaim")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let res = sweep_retention_conn(&mut conn, Path::new(ev), now_ms, actor, reclaim)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("retention", "daily") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let ev = body
                .get("evidenceRoot")
                .and_then(|v| v.as_str())
                .ok_or("missing evidenceRoot")?;
            let reclaim = body
                .get("reclaim")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let res = daily_retention_conn(&mut conn, Path::new(ev), now_ms, reclaim)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("retention", "lifecycle-preview") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let res = notification_lifecycle_preview(&conn, now_ms)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("retention", "lifecycle-sweep") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let batch = body
                .get("batch")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(NOTIFICATION_SWEEP_BATCH);
            let res = sweep_notification_lifecycle_conn(&mut conn, now_ms, batch)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("retention", "prune-history") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let batch = body
                .get("batch")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(CHECK_HISTORY_PRUNE_BATCH);
            let n = prune_check_history_conn(&mut conn, now_ms, batch)?;
            Ok(json!({ "removed": n }))
        }
        ("checkout", "statuses") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let deployed_override: Option<Option<DeployedRelease>> = match body.get("deployed") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(v) => Some(serde_json::from_value(v.clone()).ok()),
            };
            let res = task_statuses(&conn, now_ms, deployed_override)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("checkout", "finished") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let repo = body.get("repo").and_then(|v| v.as_str());
            let res = finished_checkouts(&conn, now_ms, repo)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("checkout", "plan") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let pool_root = body
                .get("poolRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .or_else(|| state_dir.as_ref().map(|s| s.join("worktrees")))
                .ok_or("missing poolRoot")?;
            let manual = body.get("manual").and_then(|v| v.as_bool()).unwrap_or(true);
            let repo = body.get("repo").and_then(|v| v.as_str());
            let store = SqliteWorktreeStore::new(&conn);
            let pool = PoolContext::new(
                &store,
                pool_root,
                home,
                eff_machine,
                native_probe(),
                state_dir,
            );
            let plan = checkout_plan_conn(&conn, &pool, now_ms, manual, repo)?;
            serde_json::to_value(plan).map_err(|e| e.to_string())
        }
        ("checkout", "clean") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let store_conn = open_db_with_timeout(db, busy_ms)?;
            let pool_root = body
                .get("poolRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .or_else(|| state_dir.as_ref().map(|s| s.join("worktrees")))
                .ok_or("missing poolRoot")?;
            let manual = body
                .get("manual")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let uncapped = body
                .get("uncapped")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let include_idle = body
                .get("includeIdle")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("worker");
            let repo = body.get("repo").and_then(|v| v.as_str());
            let only: Option<HashSet<String>> = body
                .get("only")
                .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
                .map(|v| v.into_iter().collect());
            let store = SqliteWorktreeStore::new(&store_conn);
            let pool = PoolContext::new(
                &store,
                pool_root,
                home,
                eff_machine,
                native_probe(),
                state_dir,
            );
            let res = clean_checkouts_conn(
                &mut conn,
                &pool,
                now_ms,
                manual,
                actor,
                repo,
                only.as_ref(),
                uncapped,
                include_idle,
                None,
                None,
            )?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("checkout", "slim") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let store_conn = open_db_with_timeout(db, busy_ms)?;
            let pool_root = body
                .get("poolRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .or_else(|| state_dir.as_ref().map(|s| s.join("worktrees")))
                .ok_or("missing poolRoot")?;
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("worker");
            let repo = body.get("repo").and_then(|v| v.as_str());
            let budget_ms = body.get("budgetMs").and_then(|v| v.as_u64());
            let store = SqliteWorktreeStore::new(&store_conn);
            let pool = PoolContext::new(
                &store,
                pool_root,
                home,
                eff_machine,
                native_probe(),
                state_dir,
            );
            let res = slim_kept_checkouts_conn(&mut conn, &pool, now_ms, actor, repo, budget_ms)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("checkout", "discard") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let store_conn = open_db_with_timeout(db, busy_ms)?;
            let pool_root = body
                .get("poolRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .or_else(|| state_dir.as_ref().map(|s| s.join("worktrees")))
                .ok_or("missing poolRoot")?;
            let target = body
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or("missing path")?;
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("operator");
            let store = SqliteWorktreeStore::new(&store_conn);
            let pool = PoolContext::new(
                &store,
                pool_root,
                home,
                eff_machine,
                native_probe(),
                state_dir,
            );
            match discard_checkout_conn(&mut conn, &pool, target, now_ms, actor) {
                Ok(bytes) => Ok(json!({ "ok": true, "bytes": bytes })),
                Err(message) => Ok(json!({ "ok": false, "message": message })),
            }
        }
        ("landed", "proof") => {
            let repo = body
                .get("repo")
                .and_then(|v| v.as_str())
                .ok_or("missing repo")?;
            let head = body.get("head").and_then(|v| v.as_str());
            let pr: Option<PullRequestFact> = body
                .get("pullRequest")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let res = landed_proof_local(Path::new(repo), head, pr.as_ref(), state_dir.as_deref());
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("landed", "remote-proof") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let ev = body
                .get("evidenceRoot")
                .and_then(|v| v.as_str())
                .ok_or("missing evidenceRoot")?;
            let repo = body
                .get("repo")
                .and_then(|v| v.as_str())
                .ok_or("missing repo")?;
            let head = body.get("head").and_then(|v| v.as_str());
            let pr: Option<PullRequestFact> = body
                .get("pullRequest")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let res =
                remote_landed_proof_conn(&conn, Path::new(ev), Path::new(repo), head, pr.as_ref());
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("landed", "delete-branch") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let item: LandedItem =
                serde_json::from_value(body.get("item").cloned().ok_or("missing item")?)
                    .map_err(|e| format!("invalid item: {e}"))?;
            let res = delete_branch_serialized_conn(
                &mut conn,
                &home,
                &item,
                now_ms,
                scheduler,
                state_dir.as_deref(),
            );
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("landed", "finish") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let store_conn = open_db_with_timeout(db, busy_ms)?;
            let ev = body
                .get("evidenceRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .or_else(|| state_dir.as_ref().map(|s| s.join("evidence")))
                .ok_or("missing evidenceRoot")?;
            let pool_root = body
                .get("poolRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .or_else(|| state_dir.as_ref().map(|s| s.join("worktrees")))
                .ok_or("missing poolRoot")?;
            let repo = body.get("repo").and_then(|v| v.as_str());
            let limit = body
                .get("limit")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            let budget_ms = body.get("budgetMs").and_then(|v| v.as_u64());
            let only: Option<HashSet<i64>> = body
                .get("only")
                .and_then(|v| serde_json::from_value::<Vec<i64>>(v.clone()).ok())
                .map(|v| v.into_iter().collect());
            let store = SqliteWorktreeStore::new(&store_conn);
            let pool = PoolContext::new(
                &store,
                pool_root,
                home.clone(),
                eff_machine,
                native_probe(),
                state_dir.clone(),
            );
            let steps = finish_landed_conn(
                &mut conn,
                &pool,
                &home,
                &ev,
                now_ms,
                repo,
                limit,
                only.as_ref(),
                budget_ms,
                scheduler,
                state_dir.as_deref(),
            )?;
            serde_json::to_value(steps).map_err(|e| e.to_string())
        }
        ("landed", "scan") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let ev = body
                .get("evidenceRoot")
                .and_then(|v| v.as_str())
                .ok_or("missing evidenceRoot")?;
            let repo = body
                .get("repo")
                .and_then(|v| v.as_str())
                .ok_or("missing repo")?;
            let before = body.get("before").and_then(|v| v.as_str());
            let limit = body
                .get("limit")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            let res = scan_landed_results_conn(
                &conn,
                Path::new(ev),
                Path::new(repo),
                before,
                limit,
                state_dir.as_deref(),
            )?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("landed", "record-branch") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let branch: LandedBranch =
                serde_json::from_value(body.get("branch").cloned().ok_or("missing branch")?)
                    .map_err(|e| format!("invalid branch: {e}"))?;
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("operator");
            let id = record_branch_intent_conn(&mut conn, &branch, now_ms, actor)?;
            Ok(json!({ "id": id }))
        }
        ("landed", "summary") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let res = landed_summary_conn(&conn)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        ("landed", "has-backlog") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let conn = open_db_with_timeout(db, busy_ms)?;
            let repo = body
                .get("repo")
                .and_then(|v| v.as_str())
                .ok_or("missing repo")?;
            let has = has_landed_backlog_conn(&conn, repo)?;
            Ok(json!({ "hasBacklog": has }))
        }
        ("landed", "sweep-leftovers") => {
            let ev = body
                .get("evidenceRoot")
                .and_then(|v| v.as_str())
                .ok_or("missing evidenceRoot")?;
            let older_ms = body
                .get("olderThan")
                .and_then(|v| v.as_str())
                .and_then(parse_iso_ms)
                .unwrap_or(now_ms);
            let limit = body.get("limit").and_then(|v| v.as_u64()).unwrap_or(8) as usize;
            let removed = sweep_remote_main_leftovers(Path::new(ev), older_ms, limit);
            Ok(json!({ "removed": removed }))
        }
        ("sweep", "run") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let pool_root = body
                .get("poolRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from);
            let temp_roots: Vec<PathBuf> = body
                .get("tempRoots")
                .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
                .map(|v| v.into_iter().map(PathBuf::from).collect())
                .unwrap_or_else(default_temp_roots);
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("worker");
            let save = body.get("save").and_then(|v| v.as_bool()).unwrap_or(false);
            let opts = parse_sweep_run_options(body)?;
            let rec = execute_sweep_conn_with_options(
                &mut conn,
                db,
                pool_root.as_deref(),
                default_home,
                default_path_env,
                &temp_roots,
                actor,
                now_ms,
                &eff_machine,
                save,
                &opts,
            )?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        }
        ("sweep", "idle") => {
            let db = db_path.as_deref().ok_or("missing db")?;
            let mut conn = open_db_with_timeout(db, busy_ms)?;
            let pool_root = body
                .get("poolRoot")
                .and_then(|v| v.as_str())
                .map(PathBuf::from);
            let started_owed = body
                .get("startedOwed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let ready_busy = body
                .get("readyBusy")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut opts = parse_sweep_run_options(body)?;
            let Some(claim) = try_claim_idle_storage_sweep_conn(
                &mut conn,
                db,
                pool_root.is_some(),
                started_owed,
                ready_busy,
                now_ms,
            )?
            else {
                return Ok(Value::Null);
            };
            let temp_roots: Vec<PathBuf> = body
                .get("tempRoots")
                .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
                .map(|v| v.into_iter().map(PathBuf::from).collect())
                .unwrap_or_else(default_temp_roots);
            let actor = body
                .get("actor")
                .and_then(|v| v.as_str())
                .unwrap_or("worker");
            opts.claimed_at_ms = Some(claim.claimed_at_ms);
            let rec = execute_sweep_conn_with_options(
                &mut conn,
                db,
                pool_root.as_deref(),
                default_home,
                default_path_env,
                &temp_roots,
                actor,
                now_ms,
                &eff_machine,
                true,
                &opts,
            )?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        }
        _ => Err(format!("unknown housekeeping command {group} {op}")),
    }
}

fn parse_sweep_run_options(body: &Value) -> Result<SweepRunOptions, String> {
    if body.get("inUse").is_some() {
        return Err(
            "sweep does not accept an inUse override; runtime preservation always uses fresh discovery"
                .to_string(),
        );
    }
    let extra_homes = body
        .get("home")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| vec![PathBuf::from(s)])
        .unwrap_or_default();
    let extra_path_env = body
        .get("pathEnv")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let grace_ms = body.get("graceMs").and_then(|v| v.as_u64());
    Ok(SweepRunOptions {
        extra_homes,
        extra_path_env,
        claimed_at_ms: None,
        grace_ms,
    })
}

/// CLI entrypoint helper for `toolroll-engine <group> <op> --json <raw> | --json-file <path>`.
/// NEVER reads stdin.
pub fn run_housekeeping_cli(group: &str, args: &[String]) -> ! {
    if args.is_empty() {
        eprintln!("usage: toolroll-engine {group} <op> [--json <payload> | --json-file <path>]");
        std::process::exit(2);
    }
    let op = args[0].as_str();
    let mut json_raw: Option<String> = None;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--json" if i + 1 < args.len() => {
                json_raw = Some(args[i + 1].clone());
                i += 2;
            }
            "--json-file" if i + 1 < args.len() => {
                match std::fs::read_to_string(&args[i + 1]) {
                    Ok(s) => json_raw = Some(s),
                    Err(e) => {
                        eprintln!("toolroll-engine {group} {op}: read --json-file: {e}");
                        std::process::exit(2);
                    }
                }
                i += 2;
            }
            other => {
                eprintln!("toolroll-engine {group} {op}: unknown argument {other}");
                std::process::exit(2);
            }
        }
    }
    let body: Value = match json_raw {
        Some(raw) => match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("toolroll-engine {group} {op}: invalid json: {e}");
                std::process::exit(2);
            }
        },
        None => json!({}),
    };
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    let path_env = std::env::var("PATH").unwrap_or_default();
    let machine = machine_context_from_os(Vec::new());
    match dispatch_cli_housekeeping_op_with_path(
        group,
        op,
        &body,
        None,
        &home,
        Some(path_env.as_str()),
        None,
        &machine,
        None,
    ) {
        Ok(val) => {
            println!(
                "{}",
                serde_json::to_string(&val).unwrap_or_else(|_| "{}".into())
            );
            std::process::exit(0);
        }
        Err(err) => {
            eprintln!("toolroll-engine {group} {op}: {err}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
type AfterNetworkHook = Arc<dyn Fn(Option<&str>) + Send + Sync>;

#[cfg(test)]
static TEST_AFTER_NETWORK_HOOK: std::sync::Mutex<Option<AfterNetworkHook>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
fn test_after_network_hook() -> Option<AfterNetworkHook> {
    TEST_AFTER_NETWORK_HOOK.lock().ok().and_then(|g| g.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metrics::EngineMetrics;

    #[tokio::test]
    async fn stalled_after_pass_does_not_wedge_gate_for_other_projects() {
        let dir = std::env::temp_dir().join(format!("tr-hk-mutex-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, lease_generation INTEGER NOT NULL, runner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, released_at TEXT, released_by TEXT);
                 CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, outcome TEXT, finished_at TEXT, role TEXT, branch TEXT, head_revision TEXT, base_revision TEXT);
                 CREATE TABLE run_activity (run INTEGER PRIMARY KEY, at TEXT NOT NULL);
                 CREATE TABLE ceremony_nonce (nonce TEXT PRIMARY KEY, expires_at TEXT NOT NULL);
                 CREATE TABLE fast_preview (token TEXT PRIMARY KEY, expires_at TEXT NOT NULL);
                 CREATE TABLE action_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, repo TEXT, task_id TEXT, run_id INTEGER, action TEXT NOT NULL, outcome TEXT NOT NULL, source TEXT NOT NULL, detail TEXT, prev_hash TEXT, hash TEXT);
                 CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);
                 CREATE TABLE landed_cleanup (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, task_id TEXT, run_id INTEGER, receipt TEXT, head TEXT NOT NULL, how TEXT NOT NULL, reason TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0, actor TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT);
                 CREATE TABLE landed_cleanup_item (id INTEGER PRIMARY KEY AUTOINCREMENT, cleanup INTEGER NOT NULL, kind TEXT NOT NULL, repo TEXT NOT NULL, target TEXT NOT NULL, expect TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', why TEXT, done_at TEXT);
                 CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, revision_of TEXT);
                 CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE service_cursor (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE checkout_cleanup_setting (singleton INTEGER PRIMARY KEY, policy TEXT NOT NULL);
                 CREATE TABLE checkout_idle_setting (singleton INTEGER PRIMARY KEY, days INTEGER);
                 CREATE TABLE retention_setting (singleton INTEGER PRIMARY KEY, periods_json TEXT NOT NULL);",
            )
            .unwrap();
        }
        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let sched = Scheduler::new(db.clone(), dir.clone(), dir.clone());
        let coord = HousekeepingCoordinator::new(
            db.clone(),
            sched,
            db_path.clone(),
            dir.clone(),
            dir.clone(),
            machine_context_from_os(Vec::new()),
        );

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let entered_tx = Arc::new(std::sync::Mutex::new(Some(entered_tx)));
        let release = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
        let release_hook = release.clone();
        *TEST_AFTER_NETWORK_HOOK.lock().unwrap() = Some(Arc::new(move |repo: Option<&str>| {
            if repo == Some("/repo-stalled") {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let (lock, cvar) = &*release_hook;
                let mut done = lock.lock().unwrap();
                while !*done {
                    let (g, _) = cvar.wait_timeout(done, Duration::from_secs(5)).unwrap();
                    done = g;
                }
            }
        }));

        let coord_a = coord.clone();
        let after_a = tokio::spawn(async move {
            run_after_core(
                &coord_a,
                &json!({ "repo": "/repo-stalled", "skipStorageSweep": true }),
            )
            .await
        });

        // Wait for Project A's after-pass to reach its landed network phase.
        tokio::time::timeout(Duration::from_secs(3), entered_rx)
            .await
            .expect("after-pass did not enter landed phase")
            .expect("entered channel closed");

        // While Project A is stalled in network I/O, Project B's gate AND Project B's after-pass
        // MUST BOTH complete immediately!
        let gate_b = tokio::time::timeout(
            Duration::from_millis(800),
            run_gate_core(
                &coord,
                &json!({ "repo": "/repo-healthy", "skipAdopt": true }),
            ),
        )
        .await;
        let after_b = tokio::time::timeout(
            Duration::from_millis(800),
            run_after_core(
                &coord,
                &json!({ "repo": "/repo-healthy", "skipStorageSweep": true }),
            ),
        )
        .await;

        // Release Project A so task cleans up regardless of assertion outcome.
        {
            let (lock, cvar) = &*release;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
        *TEST_AFTER_NETWORK_HOOK.lock().unwrap() = None;
        let _ = after_a.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);

        let gate_res =
            gate_b.expect("Project B gate was wedged by Project A's stalled after-pass!");
        assert!(gate_res.is_ok(), "Project B gate failed: {:?}", gate_res);
        let after_res =
            after_b.expect("Project B after-pass was wedged by Project A's stalled after-pass!");
        assert!(
            after_res.is_ok(),
            "Project B after-pass failed: {:?}",
            after_res
        );
    }

    #[tokio::test]
    async fn sweep_handlers_reject_in_use_override_and_preserve_freshly_discovered_runtime() {
        let raw_dir =
            std::env::temp_dir().join(format!("tr-hk-inuse-reject-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&raw_dir).unwrap();
        let dir = std::fs::canonicalize(&raw_dir).unwrap();
        let db_path = dir.join("orders.db");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join(".local").join("bin")).unwrap();

        let staged = dir.join("staged-upgrades");
        let now_ms = 1_800_000_000_000i64;
        for (name, age_days) in [
            ("browser-0", 12i64),
            ("browser-a", 9),
            ("browser-b", 5),
            ("browser-c", 1),
        ] {
            let rt_dist = staged.join(name).join("runtime").join("dist");
            std::fs::create_dir_all(&rt_dist).unwrap();
            std::fs::write(rt_dist.join("cli.js"), "// cli\n").unwrap();
            std::fs::write(
                staged.join(name).join("deployment.json"),
                json!({
                    "phase": "deployed",
                    "deployedAt": crate::backup::iso_from_ms(now_ms - age_days * 86_400_000),
                })
                .to_string(),
            )
            .unwrap();
        }
        // `browser-0` is freshly discoverable via the installed CLI link `~/.local/bin/toolroll`!
        let cli_link = home.join(".local").join("bin").join("toolroll");
        std::os::unix::fs::symlink(
            staged
                .join("browser-0")
                .join("runtime")
                .join("dist")
                .join("cli.js"),
            &cli_link,
        )
        .unwrap();

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);
                 CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, role TEXT, outcome TEXT, branch TEXT, head_revision TEXT, started_at TEXT, finished_at TEXT, worktree TEXT);
                 CREATE TABLE run_process (id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, pid INTEGER, exited_at TEXT);
                 CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, released_at TEXT, expires_at TEXT NOT NULL);
                 CREATE TABLE storage_sweep (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source TEXT NOT NULL, actor TEXT NOT NULL, result TEXT NOT NULL);
                 CREATE TABLE service_cursor (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at TEXT NOT NULL);
                 CREATE TABLE action_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, repo TEXT, task_id TEXT, run_id INTEGER, action TEXT NOT NULL, outcome TEXT NOT NULL, source TEXT NOT NULL, detail TEXT);
                 CREATE TABLE check_result (id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at TEXT NOT NULL);
                 CREATE TABLE local_observation (id INTEGER PRIMARY KEY AUTOINCREMENT, observed_at TEXT NOT NULL);
                 CREATE TABLE ci_flaky_observation (id INTEGER PRIMARY KEY AUTOINCREMENT, observed_at TEXT NOT NULL);
                 CREATE TABLE ci_pairing_rejected (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL);",
            )
            .unwrap();
        }

        let stale_override_body = json!({
            "db": db_path.to_string_lossy(),
            "home": home.to_string_lossy(),
            "pathEnv": "/usr/bin:/bin",
            "tempRoots": [],
            "now": crate::backup::iso_from_ms(now_ms),
            "save": false,
            "inUse": [staged.join("browser-b").join("runtime").join("dist").join("cli.js").to_string_lossy()],
        });

        let machine = machine_context_from_os(Vec::new());
        let cli_res = dispatch_cli_housekeeping_op(
            "sweep",
            "run",
            &stale_override_body,
            Some(&db_path),
            &home,
            None,
            &machine,
            None,
        );
        assert!(
            cli_res.is_err(),
            "production CLI sweep/run must reject inUse override, got: {cli_res:?}"
        );
        assert!(
            staged.join("browser-0").is_dir(),
            "freshly discoverable CLI runtime browser-0 must NOT be deleted when caller passes stale inUse"
        );

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let sched = Scheduler::new(db.clone(), dir.clone(), dir.clone());
        let coord = HousekeepingCoordinator::new(
            db.clone(),
            sched,
            db_path.clone(),
            dir.clone(),
            home.clone(),
            machine,
        );
        let http_run = handle_housekeeping_route(
            Role::Executor,
            "POST",
            "/v1/housekeeping/sweep/run",
            stale_override_body.clone(),
            coord.clone(),
        )
        .await;
        assert!(
            matches!(http_run, Some((400, _))),
            "production HTTP sweep/run must return 400 on inUse override, got: {http_run:?}"
        );
        let http_idle = handle_housekeeping_route(
            Role::Executor,
            "POST",
            "/v1/housekeeping/sweep/idle",
            stale_override_body,
            coord.clone(),
        )
        .await;
        assert!(
            matches!(http_idle, Some((400, _))),
            "production HTTP sweep/idle must return 400 on inUse override, got: {http_idle:?}"
        );
        assert!(
            staged.join("browser-0").is_dir(),
            "browser-0 must remain intact after rejected sweep requests"
        );

        let clean_body = json!({
            "db": db_path.to_string_lossy(),
            "home": home.to_string_lossy(),
            "pathEnv": "/usr/bin:/bin",
            "tempRoots": [],
            "now": crate::backup::iso_from_ms(now_ms),
            "save": false,
        });
        let http_ok = handle_housekeeping_route(
            Role::Executor,
            "POST",
            "/v1/housekeeping/sweep/run",
            clean_body,
            coord.clone(),
        )
        .await;
        assert!(
            matches!(http_ok, Some((200, _))),
            "sweep/run without inUse override must succeed via fresh discovery, got: {http_ok:?}"
        );
        assert!(
            staged.join("browser-0").is_dir(),
            "freshly discovered CLI runtime browser-0 must be preserved"
        );
        assert!(
            staged.join("browser-c").is_dir(),
            "newest staged runtime browser-c must be preserved"
        );
        assert!(
            !staged.join("browser-a").exists() && !staged.join("browser-b").exists(),
            "unreferenced middle staged runtimes must be swept"
        );

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sweep_handlers_preserve_service_home_and_custom_path_when_request_narrows_roots() {
        for mode in ["http-run", "http-idle", "cli-run", "cli-idle"] {
            let raw_dir =
                std::env::temp_dir().join(format!("tr-hk-narrow-{mode}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&raw_dir).unwrap();
            let dir = std::fs::canonicalize(&raw_dir).unwrap();
            let db_path = dir.join("orders.db");
            let service_home = dir.join("service-home");
            let custom_path_bin = dir.join("custom-path-bin");
            let caller_home = dir.join("caller-home");
            let caller_path_bin = dir.join("caller-path-bin");
            std::fs::create_dir_all(service_home.join(".local").join("bin")).unwrap();
            std::fs::create_dir_all(&custom_path_bin).unwrap();
            std::fs::create_dir_all(caller_home.join(".local").join("bin")).unwrap();
            std::fs::create_dir_all(&caller_path_bin).unwrap();

            let staged = dir.join("staged-upgrades");
            let now_ms = 1_800_000_000_000i64;
            for (name, age_days) in [
                ("browser-svc-home", 18i64),
                ("browser-svc-path", 16),
                ("browser-caller-path", 14),
                ("browser-dead", 12),
                ("browser-a", 9),
                ("browser-b", 5),
                ("browser-c", 1),
            ] {
                let rt_dist = staged.join(name).join("runtime").join("dist");
                std::fs::create_dir_all(&rt_dist).unwrap();
                std::fs::write(rt_dist.join("cli.js"), "// cli\n").unwrap();
                std::fs::write(
                    staged.join(name).join("deployment.json"),
                    json!({
                        "phase": "deployed",
                        "deployedAt": crate::backup::iso_from_ms(now_ms - age_days * 86_400_000),
                    })
                    .to_string(),
                )
                .unwrap();
            }
            // Service's own home links `browser-svc-home`.
            std::os::unix::fs::symlink(
                staged
                    .join("browser-svc-home")
                    .join("runtime")
                    .join("dist")
                    .join("cli.js"),
                service_home.join(".local").join("bin").join("toolroll"),
            )
            .unwrap();
            // Service's own custom PATH dir links `browser-svc-path`.
            std::os::unix::fs::symlink(
                staged
                    .join("browser-svc-path")
                    .join("runtime")
                    .join("dist")
                    .join("cli.js"),
                custom_path_bin.join("toolroll"),
            )
            .unwrap();
            // Caller's additional home links `browser-b` (so planner sees a current stage even if
            // service roots were mistakenly dropped!) and caller's pathEnv links `browser-caller-path`.
            std::os::unix::fs::symlink(
                staged
                    .join("browser-b")
                    .join("runtime")
                    .join("dist")
                    .join("cli.js"),
                caller_home.join(".local").join("bin").join("toolroll"),
            )
            .unwrap();
            std::os::unix::fs::symlink(
                staged
                    .join("browser-caller-path")
                    .join("runtime")
                    .join("dist")
                    .join("cli.js"),
                caller_path_bin.join("standing-orders"),
            )
            .unwrap();

            {
                let conn = Connection::open(&db_path).unwrap();
                conn.execute_batch(
                    "PRAGMA journal_mode = WAL;
                     CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);
                     CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, role TEXT, outcome TEXT, branch TEXT, head_revision TEXT, started_at TEXT, finished_at TEXT, worktree TEXT);
                     CREATE TABLE run_process (id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, pid INTEGER, exited_at TEXT);
                     CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, released_at TEXT, expires_at TEXT NOT NULL);
                     CREATE TABLE storage_sweep (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source TEXT NOT NULL, actor TEXT NOT NULL, result TEXT NOT NULL);
                     CREATE TABLE service_cursor (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at TEXT NOT NULL);
                     CREATE TABLE action_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, repo TEXT, task_id TEXT, run_id INTEGER, action TEXT NOT NULL, outcome TEXT NOT NULL, source TEXT NOT NULL, detail TEXT);
                     CREATE TABLE installation_fact (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                     CREATE TABLE check_result (id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at TEXT NOT NULL);
                     CREATE TABLE local_observation (id INTEGER PRIMARY KEY AUTOINCREMENT, observed_at TEXT NOT NULL);
                     CREATE TABLE ci_flaky_observation (id INTEGER PRIMARY KEY AUTOINCREMENT, observed_at TEXT NOT NULL);
                     CREATE TABLE ci_pairing_rejected (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL);",
                )
                .unwrap();
            }

            let service_path_env = format!("{}:/usr/bin:/bin", custom_path_bin.display());
            let caller_path_env = format!("{}:/usr/bin:/bin", caller_path_bin.display());
            let body = json!({
                "db": db_path.to_string_lossy(),
                "home": caller_home.to_string_lossy(),
                "pathEnv": caller_path_env,
                "tempRoots": [],
                "now": crate::backup::iso_from_ms(now_ms),
                "save": false,
            });

            let machine = machine_context_from_os(Vec::new());
            match mode {
                "http-run" | "http-idle" => {
                    let metrics = Arc::new(EngineMetrics::new());
                    let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
                    let sched = Scheduler::new(db.clone(), dir.clone(), service_home.clone());
                    let coord = HousekeepingCoordinator::new_with_path_env(
                        db.clone(),
                        sched,
                        db_path.clone(),
                        dir.clone(),
                        service_home.clone(),
                        service_path_env.clone(),
                        machine,
                    );
                    let route = if mode == "http-run" {
                        "/v1/housekeeping/sweep/run"
                    } else {
                        "/v1/housekeeping/sweep/idle"
                    };
                    let res = handle_housekeeping_route(
                        Role::Executor,
                        "POST",
                        route,
                        body,
                        coord.clone(),
                    )
                    .await;
                    db.shutdown();
                    assert!(
                        matches!(res, Some((200, Value::Object(_)))),
                        "{mode} must succeed with sweep record, got: {res:?}"
                    );
                }
                "cli-run" | "cli-idle" => {
                    let sub = if mode == "cli-run" { "run" } else { "idle" };
                    let res = dispatch_cli_housekeeping_op_with_path(
                        "sweep",
                        sub,
                        &body,
                        Some(&db_path),
                        &service_home,
                        Some(service_path_env.as_str()),
                        None,
                        &machine,
                        None,
                    );
                    assert!(
                        matches!(res, Ok(Value::Object(_))),
                        "{mode} must succeed with sweep record, got: {res:?}"
                    );
                }
                _ => unreachable!(),
            }

            let svc_home_kept = staged.join("browser-svc-home").is_dir();
            let svc_path_kept = staged.join("browser-svc-path").is_dir();
            let caller_path_kept = staged.join("browser-caller-path").is_dir();
            let caller_home_kept = staged.join("browser-b").is_dir();
            let prior_kept = staged.join("browser-a").is_dir();
            let newest_kept = staged.join("browser-c").is_dir();
            let dead_swept = !staged.join("browser-dead").exists();

            let _ = std::fs::remove_dir_all(&dir);

            assert!(
                svc_home_kept,
                "{mode}: runtime linked from service home MUST NOT be hidden by caller-supplied home"
            );
            assert!(
                svc_path_kept,
                "{mode}: runtime linked from custom service PATH dir MUST NOT be hidden by narrower caller pathEnv"
            );
            assert!(
                caller_home_kept && caller_path_kept && prior_kept && newest_kept,
                "{mode}: additive caller roots, prior, and newest must be preserved"
            );
            assert!(
                dead_swept,
                "{mode}: genuinely unused browser-dead must be swept"
            );
        }
    }
}
