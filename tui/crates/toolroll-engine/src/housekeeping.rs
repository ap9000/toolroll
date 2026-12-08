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
    scan_landed_results_conn, sweep_remote_main_leftovers, LandedBranch, LandedItem,
    PullRequestFact, AUTO_ITEMS, AUTO_LOOKS, LANDED_PASS_MS,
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
    default_temp_roots, execute_sweep_conn, run_storage_sweep_engine, try_claim_idle_storage_sweep,
};
use crate::worktree_pool::{
    native_probe, open_cli_rw_db, EngineDbWorktreeStore, PoolContext, SqliteWorktreeStore,
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const LIVE_RETAIN_MS: i64 = 24 * 60 * 60_000;
const LIVE_FILE_BOUND: i64 = 500;
const SLIM_PASS_MS: u64 = 60_000;
const LEFTOVER_SWEEP_LIMIT: usize = 8;

/// Shared coordinator inside `toolroll-engine serve` serializing heavy P2 housekeeping passes.
pub struct HousekeepingCoordinator {
    pub db: Arc<EngineDb>,
    pub scheduler: Arc<Scheduler>,
    pub db_path: PathBuf,
    pub state_dir: PathBuf,
    pub home_dir: PathBuf,
    pub machine: MachineContext,
    pub started_ms: i64,
    serial: tokio::sync::Mutex<()>,
    sweep_running: Arc<AtomicBool>,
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
        Arc::new(Self {
            db,
            scheduler,
            db_path,
            state_dir,
            home_dir,
            machine,
            started_ms: now_epoch_ms(),
            serial: tokio::sync::Mutex::new(()),
            sweep_running: Arc::new(AtomicBool::new(false)),
            live_memory: Arc::new(Mutex::new(LiveCopyMemory::default())),
        })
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
    let _guard = coord.serial.lock().await;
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

/// Serial P2 after-gate housekeeping pass: leftover sweep, landed-work teardown + scan,
/// checkout cleanup + slimming (persisted cursor), daily retention (no VACUUM), and idle
/// storage sweep launch.
async fn run_after_core(
    coord: &Arc<HousekeepingCoordinator>,
    body: &Value,
) -> Result<Value, String> {
    let _guard = coord.serial.lock().await;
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

    // 1. Leftover `.remote-main-*` cleanup
    let ev_left = evidence_root.clone();
    let started_ms = coord.started_ms;
    let leftovers = tokio::task::spawn_blocking(move || {
        sweep_remote_main_leftovers(&ev_left, started_ms, LEFTOVER_SWEEP_LIMIT)
    })
    .await
    .unwrap_or_default();

    // 2. Landed work finish + scan, checkout clean + slim (on blocking pool with short RW tx + Scheduler lock)
    let db_path = coord.db_path.clone();
    let home = coord.home_dir.clone();
    let state_dir = coord.state_dir.clone();
    let machine = coord.effective_machine(body);
    let sched = coord.scheduler.clone();
    let ev_land = evidence_root.clone();
    let pool_land = pool_root.clone();
    let repo_land = repo.clone();
    let (landed_steps, landed_scan, cleaned, slimmed) = tokio::task::spawn_blocking(move || {
        let mut conn = open_cli_rw_db(&db_path)?;
        let store_conn = open_cli_rw_db(&db_path)?;
        let wt_store = SqliteWorktreeStore::new(&store_conn);
        let pool = PoolContext::new(
            &wt_store,
            pool_land,
            home.clone(),
            machine,
            native_probe(),
            Some(state_dir.clone()),
        );
        let repo_opt = repo_land.as_deref();

        // Landed finish + scan (only when project has backlog)
        let mut steps = Vec::new();
        let mut scan_proven = Vec::new();
        if let Some(r) = repo_opt {
            if has_landed_backlog_conn(&conn, r).unwrap_or(false) {
                if let Ok(st) = finish_landed_conn(
                    &mut conn,
                    &pool,
                    &home,
                    &ev_land,
                    now_ms,
                    Some(r),
                    Some(AUTO_ITEMS),
                    None,
                    Some(LANDED_PASS_MS),
                    Some(&sched),
                    Some(&state_dir),
                ) {
                    steps = st;
                }
                if let Ok(sc) = scan_landed_results_conn(
                    &conn,
                    &ev_land,
                    Path::new(r),
                    None,
                    Some(AUTO_LOOKS),
                    Some(&state_dir),
                ) {
                    scan_proven = sc.proven;
                }
            }
        }

        // Checkout cleanup (auto mode)
        let cleaned = clean_checkouts_conn(
            &mut conn, &pool, now_ms, false, "worker", repo_opt, None, false, false, None, None,
        )?;

        // Slim kept checkouts (persisted cursor across restarts!)
        let slimmed = slim_kept_checkouts_conn(
            &mut conn,
            &pool,
            now_ms,
            "worker",
            repo_opt,
            Some(SLIM_PASS_MS),
        )?;

        Ok::<_, String>((steps, scan_proven, cleaned, slimmed))
    })
    .await
    .map_err(|e| format!("after blocking join: {e}"))??;

    // 3. Daily retention (P2 100-row batches, NO VACUUM)
    let retention = daily_retention_engine(&coord.db, &evidence_root, now_ms)
        .await
        .ok()
        .flatten();

    // 4. Idle storage sweep (single-flight background thread on low-priority thread I/O + normal P2 EngineDb commits)
    let mut sweep_started = false;
    if service
        && !skip_storage_sweep
        && !coord.sweep_running.load(Ordering::Acquire)
        && try_claim_idle_storage_sweep(&coord.db, now_ms)
            .await
            .unwrap_or(false)
        && coord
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
        tokio::spawn(async move {
            let _ = run_storage_sweep_engine(
                &db_arc,
                db_f,
                proot,
                home_sw,
                temp_roots,
                "worker".to_string(),
                now_ms,
                machine_sw,
            )
            .await;
            flag.store(false, Ordering::Release);
        });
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
            let machine = coord.effective_machine(&body);
            Some(
                match run_storage_sweep_engine(
                    &coord.db,
                    coord.db_path.clone(),
                    pool_root,
                    coord.home_dir.clone(),
                    temp_roots,
                    actor,
                    now_ms,
                    machine,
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
            let state_dir = coord.state_dir.clone();
            let machine = coord.effective_machine(&body);
            let sched = coord.scheduler.clone();
            let (group, sub) = match op_owned.split_once('/') {
                Some((g, s)) => (g.to_string(), s.to_string()),
                None => return None,
            };
            Some(
                match tokio::task::spawn_blocking(move || {
                    dispatch_cli_housekeeping_op(
                        &group,
                        &sub,
                        &body,
                        Some(&db_path),
                        &home,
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
            let rec = execute_sweep_conn(
                &mut conn,
                db,
                pool_root.as_deref(),
                &home,
                &temp_roots,
                actor,
                now_ms,
                &eff_machine,
                save,
            )?;
            serde_json::to_value(rec).map_err(|e| e.to_string())
        }
        _ => Err(format!("unknown housekeeping command {group} {op}")),
    }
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
    let machine = machine_context_from_os(Vec::new());
    match dispatch_cli_housekeeping_op(group, op, &body, None, &home, None, &machine, None) {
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
