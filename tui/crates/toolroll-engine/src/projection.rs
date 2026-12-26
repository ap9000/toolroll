//! Derived readiness projection (`task_dispatch_state`), snapshot-cursor-first rebuild
//! with tail replay (fixes Codex Round-1 HIGH 2), `engine_dirty` incremental drainer,
//! sole-writer orphan deletion (fixes Codex Round-2 MEDIUM 2), runner-specific `GateTable`,
//! open `fallback_walk` pass-through to TS (Codex plan-3 HIGH: ambiguous fallback cases), and `update_paused`
//! detection via `PRAGMA schema_version` + `sqlite_master` (`so_desktop_update_*`).

use crate::db::{EngineDb, WritePriority};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const ENGINE_DIRTY_CURSOR_KEY: &str = "engine-dirty:v1";
pub const ENGINE_DIRTY_OVERFLOW_KEY: &str = "engine-dirty:overflow";
pub const AUTH_TRIAL_MS: i64 = 10 * 60_000;
const PROJECTION_BATCH_SIZE: usize = 50;
/// Pause briefly between projection batches so external Node lease renewals and startup
/// heartbeats can win SQLite's write lock cleanly without starving behind back-to-back chunks.
const REBUILD_BATCH_YIELD: Duration = Duration::from_millis(4);
const DIRTY_DRAIN_LIMIT: i64 = 500;
const PRODUCT_DOT_NAMES: &[&str] = &[".toolroll", ".standing-orders", ".nightorders"];

/// Format epoch milliseconds as canonical ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.sssZ`),
/// matching JS `Date.prototype.toISOString()` lexicographic ordering.
pub fn format_utc_ms(epoch_ms: i64) -> String {
    let total_secs = epoch_ms.div_euclid(1000);
    let ms = epoch_ms.rem_euclid(1000);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn now_iso() -> String {
    format_utc_ms(now_epoch_ms())
}

/// Parse RFC-3339 UTC timestamp `YYYY-MM-DDTHH:MM:SS(.sss)?Z` into epoch milliseconds.
pub fn parse_utc_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: i64 = s[5..7].parse().ok()?;
    let day: i64 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let minute: i64 = s[14..16].parse().ok()?;
    let second: i64 = s[17..19].parse().ok()?;
    let mut ms: i64 = 0;
    if b.len() >= 24 && b[19] == b'.' {
        let end = s[20..].find('Z').map(|i| 20 + i).unwrap_or(b.len());
        let frac = &s[20..end];
        let mut padded = frac.chars().take(3).collect::<String>();
        while padded.len() < 3 {
            padded.push('0');
        }
        ms = padded.parse().ok()?;
    }
    // Howard Hinnant's days-from-civil algorithm.
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m_adj = if month > 2 { month - 3 } else { month + 9 } as u64;
    let doy = (153 * m_adj + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + (doe as i64) - 719_468;
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second;
    Some(secs * 1000 + ms)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectionRow {
    pub task_ref: i64,
    pub task_id: String,
    pub repo: Option<String>,
    pub runner_slot: String,
    pub priority: i64,
    pub created_at: String,
    pub state: &'static str, // 'ready' | 'blocked' | 'running' | 'terminal'
    pub dispatch_role: Option<&'static str>, // 'builder' | 'planner' | 'scout'
    pub blocker_code: Option<&'static str>,
    pub next_eval_at: Option<String>,
    pub provider_key: String,
    pub auth_key: String,
    pub updated_at: String,
}

/// Resolve `keysDir(home)` identically to `src/keys.ts` (`namedPath(home, ["keys"], { dot: true })`):
/// the first of `~/.toolroll/keys`, `~/.standing-orders/keys`, `~/.nightorders/keys` that exists,
/// else `<namedFolder>/keys`.
pub fn resolve_keys_dir(home_dir: &Path) -> std::path::PathBuf {
    for name in PRODUCT_DOT_NAMES {
        let candidate = home_dir.join(name).join("keys");
        if candidate.exists() {
            return candidate;
        }
    }
    for name in PRODUCT_DOT_NAMES {
        let folder = home_dir.join(name);
        if folder.join("orders.db").exists() {
            return folder.join("keys");
        }
    }
    for name in PRODUCT_DOT_NAMES {
        let folder = home_dir.join(name);
        if folder.exists() {
            return folder.join("keys");
        }
    }
    home_dir.join(PRODUCT_DOT_NAMES[0]).join("keys")
}

/// Exact parity with `src/keys.ts` `readAuthModeStrict(provider, home)` (Codex HIGH b):
/// - ACP/Pi (non-keyed) providers -> `"agent-login"`
/// - `"openrouter"` -> `"api-key"` (never subscription)
/// - `"claude"`, `"codex"` -> default `"subscription"` when absent/EPERM
/// - `"gemini"` -> default `"api-key"` when absent/EPERM
/// - Corrupt/unreadable file -> `""` (fail-open to TS so TS reports the broken auth file)
pub fn read_auth_mode_hint(home_dir: &Path, provider: &str) -> String {
    if provider.is_empty() {
        return String::new();
    }
    match provider {
        "openrouter" => return "api-key".to_string(),
        "claude" | "codex" | "gemini" => {}
        _ => return "agent-login".to_string(),
    }
    let default_mode = match provider {
        "claude" | "codex" => "subscription",
        "gemini" => "api-key",
        _ => return String::new(),
    };
    let path = resolve_keys_dir(home_dir).join(format!("{provider}.auth"));
    match std::fs::read_to_string(&path) {
        Ok(raw) => match raw.trim() {
            "subscription" => "subscription".to_string(),
            "api-key" => "api-key".to_string(),
            _ => String::new(),
        },
        Err(err) => {
            if err.kind() == std::io::ErrorKind::NotFound || err.raw_os_error() == Some(libc::EPERM)
            {
                default_mode.to_string()
            } else {
                String::new()
            }
        }
    }
}

/// Snapshot of file-backed auth modes for the three switchable providers so file edits
/// immediately invalidate `task_dispatch_state.auth_key` and cooldowns (Codex HIGH b).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AuthModesSnapshot {
    pub claude: String,
    pub codex: String,
    pub gemini: String,
}

impl AuthModesSnapshot {
    pub fn read(home_dir: &Path) -> Self {
        Self {
            claude: read_auth_mode_hint(home_dir, "claude"),
            codex: read_auth_mode_hint(home_dir, "codex"),
            gemini: read_auth_mode_hint(home_dir, "gemini"),
        }
    }
}

/// Refresh `task_dispatch_state.auth_key` for every projected row of `claude`, `codex`, `gemini`
/// when any auth-mode file changes on disk.
pub async fn refresh_auth_keys(db: &Arc<EngineDb>, home_dir: &Path) -> Result<usize, String> {
    let snap = AuthModesSnapshot::read(home_dir);
    let now = now_iso();
    let changed = db
        .write_immediate(WritePriority::P1, move |tx| {
            let mut total = 0usize;
            for (provider, auth) in [
                ("claude", snap.claude.as_str()),
                ("codex", snap.codex.as_str()),
                ("gemini", snap.gemini.as_str()),
            ] {
                let prefix = format!("{provider}:%");
                let n = tx
                    .execute(
                        "UPDATE task_dispatch_state
                         SET auth_key = ?1, updated_at = ?2
                         WHERE (provider_key = ?3 OR provider_key LIKE ?4) AND auth_key <> ?1",
                        params![auth, now, provider, prefix],
                    )
                    .map_err(|e| format!("refresh auth_key for {provider}: {e}"))?;
                total += n;
            }
            Ok(total)
        })
        .await?;
    Ok(changed)
}

fn parse_leg_provider_model(route_json: &str, phase: &str) -> Option<(String, Option<String>)> {
    let val: Value = serde_json::from_str(route_json).ok()?;
    let legs = val.get("legs")?.as_array()?;
    for leg in legs {
        if leg.get("phase").and_then(Value::as_str) == Some(phase) {
            let provider = leg.get("provider").and_then(Value::as_str)?.to_string();
            let model = leg
                .get("model")
                .and_then(Value::as_str)
                .filter(|m| !m.is_empty())
                .map(|m| m.to_string());
            return Some((provider, model));
        }
    }
    None
}

fn parse_profile_provider_model(profile_json: &str) -> Option<(String, Option<String>)> {
    let val: Value = serde_json::from_str(profile_json).ok()?;
    let provider = val.get("provider").and_then(Value::as_str)?.to_string();
    let model = val
        .get("model")
        .and_then(Value::as_str)
        .filter(|m| !m.is_empty())
        .map(|m| m.to_string());
    Some((provider, model))
}

fn format_provider_key(provider: &str, model: Option<&str>) -> String {
    match model {
        Some(m) if !m.is_empty() => format!("{provider}:{m}"),
        _ => provider.to_string(),
    }
}

fn min_future_iso(a: Option<String>, b: Option<String>) -> Option<String> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if x <= y { x } else { y }),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

/// Pure read-only evaluation of one built-in task's projection row from authoritative source tables.
/// Returns `Ok(None)` when `task_ref` no longer exists (or is not a built-in task).
pub fn eval_task_local_state(
    conn: &Connection,
    task_ref: i64,
    state_dir: &Path,
    now_iso_str: &str,
) -> Result<Option<ProjectionRow>, String> {
    #[allow(clippy::type_complexity)]
    let base: Option<(
        String,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        String,
        i64,
        String,
    )> = conn
        .query_row(
            "SELECT tr.external_id, tr.repo, tr.assigned_runner, COALESCE(tr.plan, 'none'),
                    tr.deliverable, t.state, t.priority, t.created_at
             FROM task_ref tr
             JOIN task t ON tr.backend = 'built-in' AND t.id = tr.external_id
             WHERE tr.id = ?1",
            [task_ref],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("eval base {task_ref}: {e}"))?;

    let Some((task_id, repo, assigned_runner, plan, deliverable, task_state, priority, created_at)) =
        base
    else {
        return Ok(None);
    };

    let runner_slot = assigned_runner.unwrap_or_default();
    let updated_at = now_iso_str.to_string();
    let make_row = |state: &'static str,
                    dispatch_role: Option<&'static str>,
                    blocker_code: Option<&'static str>,
                    next_eval_at: Option<String>,
                    provider_key: String,
                    auth_key: String| ProjectionRow {
        task_ref,
        task_id: task_id.clone(),
        repo: repo.clone(),
        runner_slot: runner_slot.clone(),
        priority,
        created_at: created_at.clone(),
        state,
        dispatch_role,
        blocker_code,
        next_eval_at,
        provider_key,
        auth_key,
        updated_at: updated_at.clone(),
    };
    let blocked = |code: &'static str, next_eval_at: Option<String>| {
        make_row(
            "blocked",
            None,
            Some(code),
            next_eval_at,
            String::new(),
            String::new(),
        )
    };

    if task_state == "done" || task_state == "cancelled" || task_state == "failed" {
        let code = match task_state.as_str() {
            "done" => "complete",
            "cancelled" => "cancelled",
            _ => "failed",
        };
        return Ok(Some(make_row(
            "terminal",
            None,
            Some(code),
            None,
            String::new(),
            String::new(),
        )));
    }

    // Archived?
    let archived: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM task_archive WHERE task_ref = ?1)",
            [task_ref],
            |r| r.get::<_, i64>(0),
        )
        .map(|v| v != 0)
        .map_err(|e| format!("eval archive {task_ref}: {e}"))?;
    if archived {
        return Ok(Some(blocked("archived", None)));
    }

    // Active newest claim?
    let live_claim_expires: Option<String> = conn
        .query_row(
            "SELECT expires_at FROM claim
             WHERE task_ref = ?1 AND released_at IS NULL AND expires_at > ?2
               AND lease_generation = (SELECT MAX(lease_generation) FROM claim WHERE task_ref = ?1)
             LIMIT 1",
            params![task_ref, now_iso_str],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("eval claim {task_ref}: {e}"))?;
    if task_state == "running" || live_claim_expires.is_some() {
        return Ok(Some(make_row(
            "running",
            None,
            None,
            live_claim_expires,
            String::new(),
            String::new(),
        )));
    }

    // Active hold?
    let active_hold: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT owner_kind, until FROM hold
             WHERE task_ref = ?1 AND (until IS NULL OR until > ?2)
             ORDER BY (until IS NULL) DESC, until ASC LIMIT 1",
            params![task_ref, now_iso_str],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("eval hold {task_ref}: {e}"))?;
    if let Some((owner_kind, _)) = active_hold {
        // Compute earliest future hold expiry only if NO indefinite hold exists.
        let has_indefinite: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM hold WHERE task_ref = ?1 AND until IS NULL)",
                [task_ref],
                |r| r.get::<_, i64>(0),
            )
            .map(|v| v != 0)
            .unwrap_or(true);
        let next_hold_expiry: Option<String> = if has_indefinite {
            None
        } else {
            conn.query_row(
                "SELECT MAX(until) FROM hold WHERE task_ref = ?1 AND until > ?2",
                params![task_ref, now_iso_str],
                |r| r.get::<_, Option<String>>(0),
            )
            .unwrap_or(None)
        };
        let code = match owner_kind.as_str() {
            "decision" => "waiting-decision",
            "incident" => "waiting-incident",
            "backoff" => "retry-scheduled",
            "stop" => "stopped",
            _ => "held",
        };
        return Ok(Some(blocked(code, next_hold_expiry)));
    }

    // Unfinished dependency? Mirrors TS `unmetEdgeSql` (v216): ordinary edges clear when
    // `blocker.state = 'done'`; `until_landed = 1` edges clear only once a trusted
    // `landed_cleanup` row exists for the blocker or a revision descending from it.
    let has_blocker: bool = match conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM task_edge te
            JOIN task blocker ON blocker.id = te.blocker
            WHERE te.blocked = ?1
              AND (
                (te.until_landed = 0 AND blocker.state <> 'done')
                OR (te.until_landed = 1 AND NOT EXISTS (
                    WITH RECURSIVE until_landed_ver(ref_id, id, repo) AS (
                        SELECT ul_tr0.id, ul_tr0.external_id, ul_tr0.repo
                        FROM task_ref ul_tr0
                        WHERE ul_tr0.backend = 'built-in' AND ul_tr0.external_id = blocker.id
                        UNION
                        SELECT ul_tr.id, ul_tr.external_id, ul_tr.repo
                        FROM task_ref ul_tr
                        JOIN until_landed_ver ul_v
                          ON ul_tr.backend = 'built-in'
                         AND ul_tr.revision_of = ul_v.id
                         AND ul_tr.repo IS ul_v.repo
                    )
                    SELECT 1
                    FROM until_landed_ver ul_v
                    JOIN run ul_r ON ul_r.task_ref = ul_v.ref_id
                    JOIN landed_cleanup ul_lc ON ul_lc.run_id = ul_r.id AND ul_lc.trusted = 1
                ))
              )
         )",
        [&task_id],
        |r| r.get::<_, i64>(0),
    ) {
        Ok(v) => v != 0,
        Err(err)
            if err.to_string().contains("no such column")
                || err.to_string().contains("no such table") =>
        {
            conn.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM task_edge te
                    JOIN task blocker ON blocker.id = te.blocker
                    WHERE te.blocked = ?1 AND blocker.state <> 'done'
                 )",
                [&task_id],
                |r| r.get::<_, i64>(0),
            )
            .map(|v| v != 0)
            .map_err(|e| format!("eval edges {task_ref}: {e}"))?
        }
        Err(e) => return Err(format!("eval edges {task_ref}: {e}")),
    };
    if has_blocker {
        return Ok(Some(blocked("waiting-dependency", None)));
    }

    // Ineligible external mirror?
    let bad_mirror: bool = conn
        .query_row(
            "SELECT EXISTS(
                SELECT 1 FROM external_mirror
                WHERE local_task_id = ?1 AND (remote_state <> 'open' OR dispatch_ok = 0)
             )",
            [&task_id],
            |r| r.get::<_, i64>(0),
        )
        .map(|v| v != 0)
        .map_err(|e| format!("eval mirror {task_ref}: {e}"))?;
    if bad_mirror {
        return Ok(Some(blocked("external-mirror", None)));
    }

    // Scope approval & role classification.
    #[allow(clippy::type_complexity)]
    let scope_row: Option<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = conn
        .query_row(
            "SELECT digest, approved_at, approved_digest, approved_route_json, proposed_route_json,
                    approved_profile_json
             FROM task_scope WHERE task_id = ?1",
            [&task_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("eval scope {task_ref}: {e}"))?;

    let scope_has_seal = scope_row
        .as_ref()
        .map(|(digest, approved_at, approved_digest, ..)| {
            approved_at.is_some() && approved_digest.as_deref() == Some(digest.as_str())
        })
        .unwrap_or(false);

    let wants_plan = plan == "requested" && !scope_has_seal;
    if !wants_plan && !scope_has_seal {
        return Ok(Some(blocked("unapproved", None)));
    }

    let dispatch_role = if wants_plan {
        "planner"
    } else if deliverable.as_deref() == Some("report") {
        "scout"
    } else {
        "builder"
    };

    // Resolve the (provider_key, auth_key) the gate pre-filter may key on; an open fallback walk stays unkeyed.
    // `provider_key` carries `<provider>:<sealed_model>` when the model is sealed (matching `claim.ts`'s exact quota
    // `scope = options.model ?? ""`), or `<provider>` when the model is not sealed (failing open for quota checks).
    let mut provider_key = String::new();
    let mut auth_key = String::new();

    if let Some((_, _, _, ref approved_route, ref proposed_route, ref approved_profile)) = scope_row
    {
        let resolved = if dispatch_role == "planner" {
            proposed_route
                .as_deref()
                .and_then(|s| parse_leg_provider_model(s, "plan"))
        } else {
            // Any open fallback walk on a builder task is TypeScript's to resolve (fallback.ts dispatchEntryOf):
            // keep it unkeyed (provider_key = '') so no Rust gate pre-filter can hide it from that decision.
            let open_walk = dispatch_role == "builder"
                && conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM fallback_walk WHERE task_ref = ?1 AND state = 'open')",
                        [task_ref],
                        |r| r.get::<_, i64>(0),
                    )
                    .map(|v| v != 0)
                    .map_err(|e| format!("eval fallback_walk {task_ref}: {e}"))?;
            if open_walk {
                None
            } else {
                approved_route
                    .as_deref()
                    .and_then(|s| parse_leg_provider_model(s, "build"))
                    .or_else(|| {
                        approved_profile
                            .as_deref()
                            .and_then(parse_profile_provider_model)
                    })
            }
        };
        if let Some((provider, model)) = resolved {
            auth_key = read_auth_mode_hint(state_dir, &provider);
            provider_key = format_provider_key(&provider, model.as_deref());
        }
    }

    Ok(Some(make_row(
        "ready",
        Some(dispatch_role),
        None,
        None,
        provider_key,
        auth_key,
    )))
}

fn upsert_projection_row(
    tx: &rusqlite::Transaction<'_>,
    row: &ProjectionRow,
) -> Result<(), String> {
    // Evict any stale projection row that still owns this UNIQUE `task_id` under a deleted `task_ref`
    // before inserting/updating the replacement reference (Codex HIGH c).
    tx.execute(
        "DELETE FROM task_dispatch_state WHERE task_id = ?1 AND task_ref <> ?2",
        params![row.task_id, row.task_ref],
    )
    .map_err(|e| {
        format!(
            "evict stale task_id {} for {}: {e}",
            row.task_id, row.task_ref
        )
    })?;
    tx.execute(
        "INSERT INTO task_dispatch_state
          (task_ref, task_id, repo, runner_slot, priority, created_at, state, dispatch_role,
           blocker_code, next_eval_at, provider_key, auth_key, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT (task_ref) DO UPDATE SET
           task_id = excluded.task_id,
           repo = excluded.repo,
           runner_slot = excluded.runner_slot,
           priority = excluded.priority,
           created_at = excluded.created_at,
           state = excluded.state,
           dispatch_role = excluded.dispatch_role,
           blocker_code = excluded.blocker_code,
           next_eval_at = excluded.next_eval_at,
           provider_key = excluded.provider_key,
           auth_key = excluded.auth_key,
           updated_at = excluded.updated_at",
        params![
            row.task_ref,
            row.task_id,
            row.repo,
            row.runner_slot,
            row.priority,
            row.created_at,
            row.state,
            row.dispatch_role,
            row.blocker_code,
            row.next_eval_at,
            row.provider_key,
            row.auth_key,
            row.updated_at,
        ],
    )
    .map_err(|e| format!("upsert task_dispatch_state {}: {e}", row.task_ref))?;
    Ok(())
}

/// Global + runner-specific gate snapshot refreshed from DB tables + `PRAGMA schema_version`.
#[derive(Debug, Default, Clone)]
pub struct GateTable {
    pub schema_cookie: i64,
    pub update_paused: bool,
    pub runner_capacity: HashMap<String, i64>,
    pub runner_repos: HashMap<String, HashSet<String>>,
    /// (runner, provider, scope, auth_mode) -> exhausted (ONLY `credential_fp = ''` with future/null reset,
    /// matching `src/claim.ts` `store.quotaState(runner, provider, model ?? "", now, authMode)`).
    pub exhausted_quotas: HashSet<(String, String, String, String)>,
    /// (runner, provider) -> probe (only `state = 'unavailable'`).
    pub unavailable_readiness: HashMap<(String, String), String>,
    /// provider -> paused without a trial currently due.
    pub auth_paused_providers: HashSet<String>,
    /// Earliest time-based gate wake (quota reset, auth trial due).
    pub next_gate_wake_iso: Option<String>,
}

impl GateTable {
    pub fn refresh(conn: &Connection, now_ms: i64) -> Result<Self, String> {
        let now_str = format_utc_ms(now_ms);
        let schema_cookie: i64 = conn
            .query_row("PRAGMA schema_version", [], |r| r.get(0))
            .map_err(|e| format!("schema_version pragma: {e}"))?;
        let update_triggers: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'so_desktop_update_*'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);

        let mut runner_capacity = HashMap::new();
        let mut runner_repos = HashMap::new();
        {
            let mut stmt = conn
                .prepare("SELECT name, capacity, repos FROM runner WHERE retired_at IS NULL")
                .map_err(|e| format!("gate runner: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| format!("gate runner map: {e}"))?;
            for row in rows.flatten() {
                runner_capacity.insert(row.0.clone(), row.1.max(1));
                let parsed: Vec<String> = serde_json::from_str(&row.2).unwrap_or_default();
                runner_repos.insert(row.0, parsed.into_iter().collect());
            }
        }

        let mut next_gate_wake_iso: Option<String> = None;

        // Runner-keyed quotas matching `claim.ts`'s exact live claim key (`credential_fp = ''` and `state = 'exhausted'`).
        // Fingerprinted rows (`credential_fp <> ''`) and `half-open` rows are NOT loaded here so authoritative TS policy
        // evaluates them without hiding eligible tasks (Codex HIGH b).
        let mut exhausted_quotas = HashSet::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT runner, provider, scope, auth_mode, reset_at FROM quota
                     WHERE credential_fp = '' AND state = 'exhausted' AND (reset_at IS NULL OR reset_at > ?1)",
                )
                .map_err(|e| format!("gate quota: {e}"))?;
            let rows = stmt
                .query_map([&now_str], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                    ))
                })
                .map_err(|e| format!("gate quota map: {e}"))?;
            for row in rows.flatten() {
                exhausted_quotas.insert((row.0, row.1, row.2, row.3));
                if let Some(reset) = row.4 {
                    next_gate_wake_iso = min_future_iso(next_gate_wake_iso, Some(reset));
                }
            }
        }

        // Runner-keyed provider readiness (`state = 'unavailable'`).
        let mut unavailable_readiness = HashMap::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT runner, provider, COALESCE(probe, '') FROM provider_readiness
                     WHERE state = 'unavailable'",
                )
                .map_err(|e| format!("gate readiness: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| format!("gate readiness map: {e}"))?;
            for row in rows.flatten() {
                unavailable_readiness.insert((row.0, row.1), row.2);
            }
        }

        // Global provider auth pauses — pause ONLY while no trial is due (`COALESCE(last_trial_at, opened_at) > now - AUTH_TRIAL_MS`).
        let mut auth_paused_providers = HashSet::new();
        {
            let due_cutoff = format_utc_ms(now_ms - AUTH_TRIAL_MS);
            let mut stmt = conn
                .prepare(
                    "SELECT provider, COALESCE(last_trial_at, opened_at) FROM provider_auth_pause
                     WHERE lifted_at IS NULL",
                )
                .map_err(|e| format!("gate auth_pause: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| format!("gate auth_pause map: {e}"))?;
            for row in rows.flatten() {
                if row.1 > due_cutoff {
                    auth_paused_providers.insert(row.0);
                    if let Some(last_ms) = parse_utc_ms(&row.1) {
                        next_gate_wake_iso = min_future_iso(
                            next_gate_wake_iso,
                            Some(format_utc_ms(last_ms + AUTH_TRIAL_MS)),
                        );
                    }
                }
            }
        }

        Ok(Self {
            schema_cookie,
            update_paused: update_triggers > 0,
            runner_capacity,
            runner_repos,
            exhausted_quotas,
            unavailable_readiness,
            auth_paused_providers,
            next_gate_wake_iso,
        })
    }

    /// True ONLY when `(provider_key, auth_mode)` is unambiguously blocked for THIS runner.
    /// Empty `provider_key` (legacy/unrouted/dynamic/open fallback) always returns `false` (fail-open to TS).
    /// `provider_key` is `<provider>:<sealed_model>` when the model is sealed or `<provider>` otherwise;
    /// quota rows filter ONLY when both `sealed_model` and `auth_mode` are known and match `claim.ts`'s exact key.
    pub fn is_pair_paused_for_runner(
        &self,
        runner: &str,
        provider_key: &str,
        auth_mode: &str,
    ) -> bool {
        if provider_key.is_empty() {
            return false;
        }
        let (provider, sealed_model) = match provider_key.split_once(':') {
            Some((p, m)) => (p, Some(m)),
            None => (provider_key, None),
        };
        if self.auth_paused_providers.contains(provider) {
            return true;
        }
        if let Some(model) = sealed_model {
            if !auth_mode.is_empty()
                && self.exhausted_quotas.contains(&(
                    runner.to_string(),
                    provider.to_string(),
                    model.to_string(),
                    auth_mode.to_string(),
                ))
            {
                return true;
            }
        }
        if let Some(probe) = self
            .unavailable_readiness
            .get(&(runner.to_string(), provider.to_string()))
        {
            // Exact parity with `src/phase-routing.ts` `readinessRefuses`:
            // a login probe failure refuses subscription only; unknown/empty auth_mode fails open to TS.
            if probe == "login" {
                if auth_mode == "subscription" {
                    return true;
                }
            } else {
                return true;
            }
        }
        false
    }
}

#[derive(Debug, Default)]
pub struct DrainSummary {
    pub processed_dirty: usize,
    pub updated_tasks: Vec<i64>,
    pub gates_touched: bool,
    pub last_seq: i64,
    pub needs_rebuild: bool,
}

/// Delete orphans before replacements (task IDs can be reused). Keep dirty events
/// replayable until the final batch commits, including after a partial failure.
async fn write_projection_batches(
    db: &EngineDb,
    priority: WritePriority,
    deletes: Vec<i64>,
    rows: Vec<ProjectionRow>,
    dirty_through: Option<i64>,
) -> Result<(), String> {
    let mut deletes = deletes.into_iter();
    let mut rows = rows.into_iter();
    loop {
        let orphans: Vec<_> = deletes.by_ref().take(PROJECTION_BATCH_SIZE).collect();
        let batch: Vec<_> = rows
            .by_ref()
            .take(PROJECTION_BATCH_SIZE - orphans.len())
            .collect();
        let last = deletes.len() + rows.len() == 0;
        let started = Instant::now();
        db.write_immediate(priority, move |tx| {
            for task_ref in orphans {
                tx.execute("DELETE FROM task_dispatch_state WHERE task_ref = ?1", [task_ref])
                    .map_err(|e| format!("delete orphan projection {task_ref}: {e}"))?;
            }
            for row in &batch {
                upsert_projection_row(tx, row)?;
            }
            if let Some(seq) = dirty_through.filter(|_| last) {
                tx.execute("DELETE FROM engine_dirty WHERE seq <= ?1", [seq])
                    .map_err(|e| format!("delete drained dirty <= {seq}: {e}"))?;
                tx.execute(
                    "INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?1, ?2, ?3)
                     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    params![ENGINE_DIRTY_CURSOR_KEY, seq.to_string(), now_iso()],
                )
                .map_err(|e| format!("advance cursor {seq}: {e}"))?;
            }
            Ok(())
        }).await?;
        if last {
            return Ok(());
        }
        // Other processes cannot signal our queue. Give them a turn between commits,
        // capped at the existing rebuild pause even when the writer was busy.
        let pause = match priority {
            WritePriority::P2 => REBUILD_BATCH_YIELD,
            _ => started.elapsed().min(REBUILD_BATCH_YIELD),
        };
        tokio::time::sleep(pause).await;
    }
}

/// Snapshot-consistent full rebuild (Fixes Codex Round-1 HIGH 2):
/// 1. Pauses admission (`admission_open = false`).
/// 2. Inside ONE read transaction (`BEGIN DEFERRED`), captures `cursor_0 = MAX(seq)` from `engine_dirty`
///    TOGETHER with all source rows and evaluates every task's projection row in memory.
/// 3. Removes stale rows, commits bounded `BEGIN IMMEDIATE` batches, and persists `cursor_0`.
/// 4. Replays every `engine_dirty` entry with `seq > cursor_0` until drained before returning `GateTable`
///    and reopening admission (`admission_open = true`).
pub async fn rebuild_dispatch_projection(
    db: &Arc<EngineDb>,
    home_dir: &Path,
    admission_open: &AtomicBool,
) -> Result<GateTable, String> {
    rebuild_dispatch_projection_with_hook(db, home_dir, admission_open, None).await
}

pub async fn rebuild_dispatch_projection_with_hook(
    db: &Arc<EngineDb>,
    home_dir: &Path,
    admission_open: &AtomicBool,
    mut after_snapshot_hook: Option<Box<dyn FnOnce() + Send>>,
) -> Result<GateTable, String> {
    admission_open.store(false, Ordering::Release);
    let started = Instant::now();

    for attempt in 0..8 {
        let home_dir_owned = home_dir.to_path_buf();
        let now_str = now_iso();
        let now_str_read = now_str.clone();

        // Step 1: Single consistent WAL read transaction capturing cursor_0, overflow_0, AND all source rows together.
        let (cursor_0, overflow_0, orphans, computed_rows) = db
            .read(Duration::from_secs(15), false, move |conn| {
                conn.execute_batch("BEGIN DEFERRED;")
                    .map_err(|e| format!("rebuild begin: {e}"))?;
                let res = (|| {
                    let cursor_0: i64 = conn
                        .query_row("SELECT COALESCE(MAX(seq), 0) FROM engine_dirty", [], |r| {
                            r.get(0)
                        })
                        .map_err(|e| format!("rebuild max seq: {e}"))?;
                    let overflow_0: i64 = conn
                        .query_row(
                            "SELECT COALESCE(CAST(value AS INTEGER), 0) FROM housekeeping_cursor WHERE key = ?1",
                            [ENGINE_DIRTY_OVERFLOW_KEY],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| format!("rebuild overflow read: {e}"))?
                        .unwrap_or(0);
                    let mut stmt = conn
                        .prepare(
                            "SELECT id FROM task_ref WHERE backend = 'built-in' ORDER BY id ASC",
                        )
                        .map_err(|e| format!("rebuild list refs: {e}"))?;
                    let refs: Vec<i64> = stmt
                        .query_map([], |r| r.get::<_, i64>(0))
                        .map_err(|e| format!("rebuild map refs: {e}"))?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|e| format!("rebuild collect refs: {e}"))?;
                    drop(stmt);

                    let mut rows = Vec::with_capacity(refs.len());
                    for task_ref in refs {
                        if let Some(row) =
                            eval_task_local_state(conn, task_ref, &home_dir_owned, &now_str_read)?
                        {
                            rows.push(row);
                        }
                    }
                    // Scan on the snapshot reader so pruning never scans the table under a write lock.
                    let live: HashSet<_> = rows.iter().map(|row| row.task_ref).collect();
                    let mut stmt = conn.prepare("SELECT task_ref FROM task_dispatch_state")
                        .map_err(|e| format!("prune select: {e}"))?;
                    let mut orphans = stmt.query_map([], |r| r.get::<_, i64>(0))
                        .map_err(|e| format!("prune map: {e}"))?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|e| format!("prune collect: {e}"))?;
                    orphans.retain(|id| !live.contains(id));
                    Ok((cursor_0, overflow_0, orphans, rows))
                })();
                let _ = conn.execute_batch("COMMIT;");
                res
            })
            .await?;

        if attempt == 0 {
            if let Some(hook) = after_snapshot_hook.take() {
                hook();
            }
        }

        // Steps 2–3: prune stale rows and write the snapshot at background priority.
        if !orphans.is_empty() || !computed_rows.is_empty() {
            write_projection_batches(db, WritePriority::P2, orphans, computed_rows, None).await?;
        }

        // Step 4: Persist cursor_0, trim drained engine_dirty <= cursor_0, and clear overflow ONLY
        // if no newer overflow happened after our snapshot (`CAST(value AS INTEGER) <= overflow_0`).
        let now_cursor = now_iso();
        db.write_immediate(WritePriority::P2, move |tx| {
            tx.execute(
                "INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![ENGINE_DIRTY_CURSOR_KEY, cursor_0.to_string(), now_cursor],
            )
            .map_err(|e| format!("save cursor_0: {e}"))?;
            tx.execute("DELETE FROM engine_dirty WHERE seq <= ?1", [cursor_0])
                .map_err(|e| format!("delete drained <= cursor_0: {e}"))?;
            if overflow_0 > 0 {
                tx.execute(
                    "DELETE FROM housekeeping_cursor
                     WHERE key = ?1 AND CAST(value AS INTEGER) <= ?2",
                    params![ENGINE_DIRTY_OVERFLOW_KEY, overflow_0],
                )
                .map_err(|e| format!("clear overflow <= {overflow_0}: {e}"))?;
            }
            Ok(())
        })
        .await?;

        // Step 5: Replay all subsequent engine_dirty changes (seq > cursor_0) BEFORE reopening admission!
        // If another overflow occurred concurrently before Step 4 trimmed engine_dirty, rebuild again cleanly.
        let mut overflowed_again = false;
        loop {
            let drained = drain_engine_dirty(db, home_dir).await?;
            if drained.needs_rebuild {
                overflowed_again = true;
                break;
            }
            if drained.processed_dirty == 0 {
                break;
            }
        }
        if !overflowed_again {
            break;
        }
    }

    let now_ms = now_epoch_ms();
    let gate_table = db
        .read(Duration::from_secs(5), false, move |conn| {
            GateTable::refresh(conn, now_ms)
        })
        .await?;

    db.metrics()
        .record_projection_recompute_us(started.elapsed().as_micros() as u64);
    admission_open.store(true, Ordering::Release);
    Ok(gate_table)
}

/// Drain up to `DIRTY_DRAIN_LIMIT` entries from `engine_dirty`, recompute affected rows,
/// delete orphaned `task_dispatch_state` rows (sole writer!), and advance `housekeeping_cursor`.
/// If `housekeeping_cursor('engine-dirty:overflow')` is present, returns `needs_rebuild = true`
/// immediately so the caller runs a snapshot-consistent full rebuild instead of missing updates.
pub async fn drain_engine_dirty(
    db: &Arc<EngineDb>,
    home_dir: &Path,
) -> Result<DrainSummary, String> {
    let started = Instant::now();
    let home_dir_owned = home_dir.to_path_buf();
    let now_str = now_iso();

    let (overflow_pending, batch, lag_rows): (bool, Vec<(i64, String, String)>, i64) = db
        .read(Duration::from_secs(5), false, |conn| {
            let overflow: i64 = conn
                .query_row(
                    "SELECT COALESCE(CAST(value AS INTEGER), 0) FROM housekeeping_cursor WHERE key = ?1",
                    [ENGINE_DIRTY_OVERFLOW_KEY],
                    |r| r.get(0),
                )
                .optional()
                .unwrap_or(None)
                .unwrap_or(0);
            let lag: i64 = conn
                .query_row("SELECT COUNT(*) FROM engine_dirty", [], |r| r.get(0))
                .unwrap_or(0);
            if overflow > 0 {
                return Ok((true, Vec::new(), lag));
            }
            if lag == 0 {
                return Ok((false, Vec::new(), 0));
            }
            let mut stmt = conn
                .prepare("SELECT seq, kind, key_id FROM engine_dirty ORDER BY seq ASC LIMIT ?1")
                .map_err(|e| format!("drain select: {e}"))?;
            let rows = stmt
                .query_map([DIRTY_DRAIN_LIMIT], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| format!("drain map: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("drain collect: {e}"))?;
            Ok((false, rows, lag))
        })
        .await?;

    db.metrics()
        .set_engine_dirty_lag_rows(lag_rows.max(0) as u64);
    if overflow_pending {
        return Ok(DrainSummary {
            needs_rebuild: true,
            ..DrainSummary::default()
        });
    }
    if batch.is_empty() {
        return Ok(DrainSummary::default());
    }

    let last_seq = batch.last().map(|r| r.0).unwrap_or(0);
    let processed_dirty = batch.len();

    let mut direct_refs: HashSet<i64> = HashSet::new();
    let mut task_ids: HashSet<String> = HashSet::new();
    let mut blocker_ids: HashSet<String> = HashSet::new();
    let mut gates_touched = false;

    for (_seq, kind, key_id) in &batch {
        match kind.as_str() {
            "task" => {
                if let Ok(r) = key_id.parse::<i64>() {
                    direct_refs.insert(r);
                }
            }
            "task_id" => {
                task_ids.insert(key_id.clone());
            }
            "blocker_task" => {
                blocker_ids.insert(key_id.clone());
            }
            "gate" => {
                gates_touched = true;
            }
            _ => {}
        }
    }

    // Resolve task_ids and blocker_ids + compute fresh ProjectionRows on a reader connection.
    let (to_upsert, to_delete_refs, affected_refs): (Vec<ProjectionRow>, Vec<i64>, Vec<i64>) = db
        .read(Duration::from_secs(5), false, move |conn| {
            let mut refs = direct_refs;
            for blocker_id in &blocker_ids {
                // Walk revision_of upward so a trusted landing on a descending revision invalidates
                // tasks waiting on an earlier version in the same family via `until_landed = 1`.
                let prepared = conn.prepare(
                    "WITH RECURSIVE anc(id, repo, rev_of, depth) AS (
                         SELECT tr0.external_id, tr0.repo, tr0.revision_of, 0
                         FROM task_ref tr0
                         WHERE tr0.backend = 'built-in' AND tr0.external_id = ?1
                         UNION
                         SELECT tr.external_id, tr.repo, tr.revision_of, anc.depth + 1
                         FROM task_ref tr
                         JOIN anc
                           ON tr.backend = 'built-in'
                          AND tr.external_id = anc.rev_of
                          AND tr.repo IS anc.repo
                         WHERE anc.depth < 64
                     )
                     SELECT DISTINCT te.blocked FROM task_edge te
                     WHERE te.blocker = ?1 OR te.blocker IN (SELECT id FROM anc)",
                );
                let mut stmt = match prepared {
                    Ok(st) => st,
                    Err(_) => {
                        match conn.prepare("SELECT blocked FROM task_edge WHERE blocker = ?1") {
                            Ok(st) => st,
                            Err(_) => continue,
                        }
                    }
                };
                if let Ok(iter) = stmt.query_map([blocker_id], |r| r.get::<_, String>(0)) {
                    for blocked in iter.flatten() {
                        task_ids.insert(blocked);
                    }
                };
            }
            let mut deleted_task_ids = Vec::new();
            for tid in &task_ids {
                let found: Option<i64> = conn
                    .query_row(
                        "SELECT id FROM task_ref WHERE backend = 'built-in' AND external_id = ?1",
                        [tid],
                        |r| r.get(0),
                    )
                    .optional()
                    .unwrap_or(None);
                match found {
                    Some(r) => {
                        refs.insert(r);
                    }
                    None => {
                        // Task may have been deleted; check task_dispatch_state by task_id for orphan cleanup.
                        if let Ok(Some(orphan_ref)) = conn
                            .query_row(
                                "SELECT task_ref FROM task_dispatch_state WHERE task_id = ?1",
                                [tid],
                                |r| r.get::<_, i64>(0),
                            )
                            .optional()
                        {
                            deleted_task_ids.push(orphan_ref);
                        }
                    }
                }
            }

            let mut upserts = Vec::new();
            let mut deletes = deleted_task_ids;
            let mut affected = Vec::with_capacity(refs.len() + deletes.len());
            for task_ref in refs {
                affected.push(task_ref);
                match eval_task_local_state(conn, task_ref, &home_dir_owned, &now_str)? {
                    Some(row) => upserts.push(row),
                    None => deletes.push(task_ref),
                }
            }
            affected.extend(deletes.iter().copied());
            Ok((upserts, deletes, affected))
        })
        .await?;

    write_projection_batches(
        db,
        WritePriority::P1,
        to_delete_refs,
        to_upsert,
        Some(last_seq),
    )
    .await?;

    db.metrics()
        .record_projection_recompute_us(started.elapsed().as_micros() as u64);

    Ok(DrainSummary {
        processed_dirty,
        updated_tasks: affected_refs,
        gates_touched,
        last_seq,
        needs_rebuild: false,
    })
}

/// Re-evaluate any `task_dispatch_state` rows whose `next_eval_at <= now` (e.g. hold/claim expiry).
pub async fn refresh_due_timers(db: &Arc<EngineDb>, home_dir: &Path) -> Result<Vec<i64>, String> {
    let now_str = now_iso();
    let now_read = now_str.clone();
    let home_dir_owned = home_dir.to_path_buf();

    let (upserts, deletes, touched): (Vec<ProjectionRow>, Vec<i64>, Vec<i64>) = db
        .read(Duration::from_secs(5), false, move |conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT task_ref FROM task_dispatch_state
                     WHERE next_eval_at IS NOT NULL AND next_eval_at <= ?1
                     ORDER BY next_eval_at ASC LIMIT 200",
                )
                .map_err(|e| format!("due timers select: {e}"))?;
            let refs: Vec<i64> = stmt
                .query_map([&now_read], |r| r.get::<_, i64>(0))
                .map_err(|e| format!("due timers map: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("due timers collect: {e}"))?;
            drop(stmt);

            let mut up = Vec::new();
            let mut del = Vec::new();
            for task_ref in &refs {
                match eval_task_local_state(conn, *task_ref, &home_dir_owned, &now_read)? {
                    Some(row) => up.push(row),
                    None => del.push(*task_ref),
                }
            }
            Ok((up, del, refs))
        })
        .await?;

    if touched.is_empty() {
        return Ok(Vec::new());
    }

    write_projection_batches(db, WritePriority::P1, deletes, upserts, None).await?;

    Ok(touched)
}

/// Bounded 60 s reconciliation slice (max 200 tasks per slice), repairing any drift and incrementing
/// `projection_drift_repaired_total`.
pub async fn reconcile_slice(
    db: &Arc<EngineDb>,
    home_dir: &Path,
    after_task_ref: i64,
    limit: i64,
) -> Result<(i64, usize), String> {
    let home_dir_owned = home_dir.to_path_buf();
    let now_str = now_iso();
    let (next_cursor, drifts, orphans): (i64, Vec<ProjectionRow>, Vec<i64>) = db
        .read(Duration::from_secs(5), true, move |conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT tr.id FROM task_ref tr
                     JOIN task t ON tr.backend = 'built-in' AND t.id = tr.external_id
                     WHERE tr.id > ?1 AND t.state IN ('queued', 'running')
                     ORDER BY tr.id ASC LIMIT ?2",
                )
                .map_err(|e| format!("reconcile select: {e}"))?;
            let refs: Vec<i64> = stmt
                .query_map(params![after_task_ref, limit], |r| r.get::<_, i64>(0))
                .map_err(|e| format!("reconcile map: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("reconcile collect: {e}"))?;
            drop(stmt);

            let next_cur = refs.last().copied().unwrap_or(0);
            let mut to_fix = Vec::new();
            for task_ref in refs {
                let Some(expected) =
                    eval_task_local_state(conn, task_ref, &home_dir_owned, &now_str)?
                else {
                    continue;
                };
                #[allow(clippy::type_complexity)]
                let stored: Option<(
                    String,
                    Option<String>,
                    Option<String>,
                    String,
                    String,
                    String,
                )> = conn
                    .query_row(
                        "SELECT state, repo, dispatch_role, runner_slot, provider_key, auth_key
                         FROM task_dispatch_state WHERE task_ref = ?1",
                        [task_ref],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                            ))
                        },
                    )
                    .optional()
                    .unwrap_or(None);
                let matches = stored
                    .map(|(st, rp, role, slot, prov, auth)| {
                        st == expected.state
                            && rp == expected.repo
                            && role.as_deref() == expected.dispatch_role
                            && slot == expected.runner_slot
                            && prov == expected.provider_key
                            && auth == expected.auth_key
                    })
                    .unwrap_or(false);
                if !matches {
                    to_fix.push(expected);
                }
            }

            // Also detect orphaned task_dispatch_state rows whose task_ref no longer exists.
            let mut orph_stmt = conn
                .prepare(
                    "SELECT tds.task_ref FROM task_dispatch_state tds
                     WHERE NOT EXISTS (SELECT 1 FROM task_ref tr WHERE tr.id = tds.task_ref)
                     LIMIT 50",
                )
                .map_err(|e| format!("reconcile orphans: {e}"))?;
            let orphans: Vec<i64> = orph_stmt
                .query_map([], |r| r.get::<_, i64>(0))
                .map_err(|e| format!("reconcile orphan map: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("reconcile orphan collect: {e}"))?;
            Ok((next_cur, to_fix, orphans))
        })
        .await?;

    let repaired = drifts.len() + orphans.len();
    if repaired > 0 {
        write_projection_batches(db, WritePriority::P2, orphans, drifts, None).await?;
        db.metrics().add_projection_drift_repaired(repaired as u64);
    }
    Ok((next_cursor, repaired))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metrics::EngineMetrics;
    use std::path::PathBuf;

    fn seed_minimal_schema(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, assigned_runner TEXT, plan TEXT, deliverable TEXT, revision_of TEXT);
             CREATE TABLE task_scope (task_id TEXT PRIMARY KEY, digest TEXT NOT NULL, approved_at TEXT, approved_digest TEXT, approved_route_json TEXT, proposed_route_json TEXT, approved_profile_json TEXT, approved_chain_json TEXT);
             CREATE TABLE task_archive (task_ref INTEGER PRIMARY KEY);
             CREATE TABLE hold (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, reason TEXT NOT NULL, until TEXT, held_at TEXT NOT NULL);
             CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, lease_generation INTEGER NOT NULL, runner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, released_at TEXT);
             CREATE TABLE task_edge (blocked TEXT NOT NULL, blocker TEXT NOT NULL, until_landed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (blocked, blocker));
             CREATE TABLE landed_cleanup (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, task_id TEXT, run_id INTEGER, receipt TEXT, head TEXT NOT NULL, how TEXT NOT NULL, reason TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0, actor TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT, trusted INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE external_mirror (local_task_id TEXT PRIMARY KEY, remote_state TEXT NOT NULL, dispatch_ok INTEGER NOT NULL);
             CREATE TABLE fallback_walk (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, scope_digest TEXT NOT NULL, chain_digest TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, tail_run INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open');
             CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, outcome TEXT);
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
             CREATE TRIGGER engine_dirty_hold_ins AFTER INSERT ON hold BEGIN
               INSERT INTO engine_dirty(kind, key_id, created_at) VALUES ('task', CAST(NEW.task_ref AS TEXT), NEW.held_at);
             END;",
        )
        .expect("seed schema");
    }

    #[tokio::test]
    async fn dirty_drain_yields_to_a_hold_and_replays_it_after_the_batch() {
        let dir = std::env::temp_dir().join(format!("tr-drain-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("orders.db");
        let conn = Connection::open(&path).unwrap();
        seed_minimal_schema(&conn);
        conn.execute_batch(
            "WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<500)
             INSERT INTO task_ref(id,backend,external_id) SELECT n,'built-in','t'||n FROM ids;
             INSERT INTO task SELECT external_id,'Task','queued','now','now',0 FROM task_ref;
             INSERT INTO task_scope(task_id,digest,approved_at,approved_digest)
               SELECT id,'d','now','d' FROM task;
             INSERT INTO engine_dirty(kind,key_id,created_at) SELECT 'task',id,'now' FROM task_ref;
             CREATE TRIGGER fail_later BEFORE INSERT ON housekeeping_cursor
               BEGIN SELECT RAISE(ABORT,'interrupted drain'); END;",
        )
        .unwrap();
        let db = EngineDb::open(&path, 2, Arc::new(EngineMetrics::new()), false).unwrap();
        // Queue a hold once the writer has taken the first projection write.
        let hold = async {
            let deadline = Instant::now() + Duration::from_secs(2); // guard: bound writer wait
            while db.metrics().snapshot().writer_queue_age_p1_ms.count == 0 {
                assert!(Instant::now() < deadline);
                tokio::task::yield_now().await;
            }
            let start = Instant::now();
            let rows: i64 = db
                .write_immediate(WritePriority::P0, |tx| {
                    tx.execute(
                        "INSERT INTO hold(task_ref,owner_kind,owner_id,reason,held_at)
                            VALUES(1,'operator','1','pause','now')",
                        [],
                    )
                    .map_err(|e| e.to_string())?;
                    tx.query_row("SELECT count(*) FROM task_dispatch_state", [], |r| r.get(0))
                        .map_err(|e| e.to_string())
                })
                .await
                .unwrap();
            eprintln!("hold completed in {:?} after {rows} rows", start.elapsed());
            rows
        };
        let (hold, drain) = tokio::join!(biased; hold, drain_engine_dirty(&db, &dir));
        assert!(drain.unwrap_err().contains("interrupted drain"));
        // The partial projection must leave the original prefix and concurrent hold replayable.
        let pending: (i64, i64) = conn
            .query_row(
                "SELECT count(*), (SELECT count(*) FROM housekeeping_cursor) FROM engine_dirty",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(pending, (501, 0));
        conn.execute_batch("DROP TRIGGER fail_later").unwrap();
        let retried = drain_engine_dirty(&db, &dir).await.unwrap();
        assert_eq!((retried.processed_dirty, retried.last_seq), (500, 500));
        let tail = drain_engine_dirty(&db, &dir).await.unwrap();
        assert_eq!((tail.processed_dirty, tail.last_seq), (1, 501));
        let counts: (i64, i64) = conn
            .query_row(
                "SELECT count(*),sum(task_ref=1 AND state='blocked') FROM task_dispatch_state",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(counts, (500, 1));
        db.shutdown();
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(hold, 50);
    }

    /// Proves Codex Round-1 HIGH 2 fix: a concurrent `hold` committed AFTER the rebuild snapshot
    /// scanned task 1 (but BEFORE rebuild commits its chunks) MUST be replayed before admission opens!
    #[tokio::test]
    async fn rebuild_captures_cursor_with_snapshot_and_replays_concurrent_hold() {
        let dir = std::env::temp_dir().join(format!("tr-rebuild-race-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
            seed_minimal_schema(&conn);
            conn.execute_batch(
                "INSERT INTO task VALUES ('t1', 'Task 1', 'queued', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 10);
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't1', '/repo');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t1', 'd1', '2026-12-07T00:00:00.000Z', 'd1');",
            )
            .unwrap();
        }

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let admission = AtomicBool::new(false);

        // Hook fires strictly AFTER the rebuild's snapshot read (which saw t1 = ready at cursor_0 = 0),
        // and BEFORE the rebuild's batch upserts and tail replay!
        let concurrent_path: PathBuf = db_path.clone();
        let hook = Box::new(move || {
            let ext = Connection::open(&concurrent_path).unwrap();
            ext.execute(
                "INSERT INTO hold (task_ref, owner_kind, owner_id, reason, until, held_at)
                 VALUES (1, 'operator', '1', 'paused during rebuild', NULL, '2026-12-07T00:01:00.000Z')",
                [],
            )
            .expect("concurrent hold insert");
        });

        let _gates = rebuild_dispatch_projection_with_hook(&db, &dir, &admission, Some(hook))
            .await
            .expect("rebuild");
        assert!(admission.load(Ordering::Acquire));

        let state: String = db
            .read(Duration::from_secs(2), false, |conn| {
                conn.query_row(
                    "SELECT state FROM task_dispatch_state WHERE task_ref = 1",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .await
            .expect("read projection");
        assert_eq!(
            state, "blocked",
            "concurrent hold after snapshot must be replayed before admission opens"
        );

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Proves Codex plan-3 HIGH (ambiguous fallback cases): a task with an open `fallback_walk` is left unkeyed
    /// (`provider_key = ''`) so no gate pre-filter hides it — e.g. a paused paid fallback whose grant was revoked must
    /// still reach TS, which closes the walk and retries the base route — while runner-specific `GateTable` keys
    /// still isolate runner A's quota exhaustion from runner B.
    #[tokio::test]
    async fn open_fallback_walk_passes_through_and_gates_stay_runner_specific() {
        let dir = std::env::temp_dir().join(format!("tr-fb-gate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
            seed_minimal_schema(&conn);
            let route_json =
                r#"{"legs":[{"phase":"build","provider":"claude","model":"claude-sonnet"}]}"#;
            let chain_json = r#"{"version":2,"entries":[{"profile":{"provider":"claude","model":"claude-sonnet"},"authMode":"subscription"},{"profile":{"provider":"codex","model":"gpt-5-codex"},"authMode":"api-key"}]}"#;
            conn.execute(
                "INSERT INTO task VALUES ('t-fb', 'Fallback task', 'queued', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 5)",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-fb', '/repo')",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO task_scope (task_id, digest, approved_at, approved_digest, approved_route_json, approved_chain_json)
                 VALUES ('t-fb', 'dig1', '2026-12-07T00:00:00.000Z', 'dig1', ?1, ?2)",
                params![route_json, chain_json],
            ).unwrap();
            conn.execute(
                "INSERT INTO fallback_walk (task_ref, scope_digest, chain_digest, cursor, tail_run, state)
                 VALUES (1, 'dig1', 'c1', 1, 99, 'open')",
                [],
            ).unwrap();
            // Runner A has claude/claude-sonnet/subscription exhausted AND codex login unavailable; runner B is unaffected.
            conn.execute(
                "INSERT INTO quota (runner, provider, scope, auth_mode, credential_fp, state, reset_at) VALUES ('runner-a', 'claude', 'claude-sonnet', 'subscription', '', 'exhausted', NULL)",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO provider_readiness (runner, provider, state, probe) VALUES ('runner-a', 'codex', 'unavailable', 'login')",
                [],
            ).unwrap();
        }

        let conn = Connection::open(&db_path).unwrap();
        let row = eval_task_local_state(&conn, 1, &dir, "2026-12-07T00:05:00.000Z")
            .unwrap()
            .expect("row");
        assert_eq!(row.state, "ready");
        assert_eq!(
            row.provider_key, "",
            "an open walk is TS's to resolve: never keyed for the pre-filter"
        );
        assert_eq!(row.auth_key, "");

        let gates0 =
            GateTable::refresh(&conn, parse_utc_ms("2026-12-07T00:05:00.000Z").unwrap()).unwrap();
        // runner-a's codex login probe failure refuses subscription, but MUST NOT refuse api-key!
        assert!(gates0.is_pair_paused_for_runner("runner-a", "codex", "subscription"));
        assert!(!gates0.is_pair_paused_for_runner("runner-a", "codex", "api-key"));

        // The fallback entry's provider is paused (its paid grant revoked, its login gone): still never filtered.
        conn.execute(
            "INSERT INTO provider_auth_pause (provider, opened_at) VALUES ('codex', '2026-12-07T00:04:00.000Z')",
            [],
        )
        .unwrap();
        let gates =
            GateTable::refresh(&conn, parse_utc_ms("2026-12-07T00:05:00.000Z").unwrap()).unwrap();
        assert!(gates.is_pair_paused_for_runner("runner-a", "codex", "api-key"));
        assert!(!gates.is_pair_paused_for_runner("runner-a", &row.provider_key, &row.auth_key));

        // Without the walk the same task keys on its sealed build leg (claude) and runner-a's exhaustion applies.
        conn.execute(
            "UPDATE fallback_walk SET state = 'closed' WHERE task_ref = 1",
            [],
        )
        .unwrap();
        let base = eval_task_local_state(&conn, 1, &dir, "2026-12-07T00:05:00.000Z")
            .unwrap()
            .expect("row");
        assert_eq!(base.provider_key, "claude:claude-sonnet");

        // runner-a's claude:claude-sonnet/subscription is paused, while runner-b's is NOT!
        assert!(gates.is_pair_paused_for_runner(
            "runner-a",
            "claude:claude-sonnet",
            "subscription"
        ));
        assert!(!gates.is_pair_paused_for_runner(
            "runner-b",
            "claude:claude-sonnet",
            "subscription"
        ));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// HIGH (b): Gemini defaults to api-key (matching src/keys.ts), and quota rows must filter
    /// ONLY when the projected (model, credential_fp) matches claim.ts's exact live claim key.
    #[test]
    fn high_b_gemini_default_api_key_and_exact_quota_key_matching() {
        let dir = std::env::temp_dir().join(format!("tr-high-b-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("orders.db");
        let conn = Connection::open(&db_path).unwrap();
        seed_minimal_schema(&conn);

        let gemini_route =
            r#"{"legs":[{"phase":"build","provider":"gemini","model":"gemini-2.5-pro"}]}"#;
        let claude_route =
            r#"{"legs":[{"phase":"build","provider":"claude","model":"claude-sonnet"}]}"#;
        conn.execute_batch(
            "INSERT INTO task VALUES ('t-gem', 'Gemini task', 'queued', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 5);
             INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-gem', '/repo');
             INSERT INTO task VALUES ('t-cla', 'Claude task', 'queued', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 5);
             INSERT INTO task_ref (id, backend, external_id, repo) VALUES (2, 'built-in', 't-cla', '/repo');",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_scope (task_id, digest, approved_at, approved_digest, approved_route_json)
             VALUES ('t-gem', 'd1', '2026-12-07T00:00:00.000Z', 'd1', ?1)",
            [gemini_route],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_scope (task_id, digest, approved_at, approved_digest, approved_route_json)
             VALUES ('t-cla', 'd2', '2026-12-07T00:00:00.000Z', 'd2', ?1)",
            [claude_route],
        )
        .unwrap();
        // Gemini login unavailable MUST NOT hide a default Gemini (api-key) task.
        conn.execute(
            "INSERT INTO provider_readiness (runner, provider, state, probe) VALUES ('r1', 'gemini', 'unavailable', 'login')",
            [],
        )
        .unwrap();
        // Provider-wide quota (scope = '') and fingerprinted quota (credential_fp != '') MUST NOT hide a model-sealed task.
        conn.execute(
            "INSERT INTO quota (runner, provider, scope, auth_mode, credential_fp, state, reset_at)
             VALUES ('r1', 'claude', '', 'subscription', '', 'exhausted', NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO quota (runner, provider, scope, auth_mode, credential_fp, state, reset_at)
             VALUES ('r1', 'claude', 'claude-sonnet', 'subscription', 'fp-old', 'exhausted', NULL)",
            [],
        )
        .unwrap();

        let gem_row = eval_task_local_state(&conn, 1, &dir, "2026-12-07T00:05:00.000Z")
            .unwrap()
            .expect("gemini row");
        assert_eq!(
            gem_row.auth_key, "api-key",
            "Gemini defaults to api-key in TS"
        );

        let cla_row = eval_task_local_state(&conn, 2, &dir, "2026-12-07T00:05:00.000Z")
            .unwrap()
            .expect("claude row");
        let gates =
            GateTable::refresh(&conn, parse_utc_ms("2026-12-07T00:05:00.000Z").unwrap()).unwrap();
        assert!(
            !gates.is_pair_paused_for_runner("r1", &gem_row.provider_key, &gem_row.auth_key),
            "Gemini api-key task must not be hidden by subscription login failure"
        );
        assert!(
            !gates.is_pair_paused_for_runner("r1", &cla_row.provider_key, &cla_row.auth_key),
            "model-sealed task must not be hidden by scope='' or non-empty credential_fp quota"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// HIGH (c): Deleting a task and reusing its task_id under a new task_ref must NOT wedge
    /// incremental drain or full rebuild (including after restart).
    #[tokio::test]
    async fn high_c_reused_deleted_task_id_does_not_wedge_drain_or_rebuild() {
        let dir = std::env::temp_dir().join(format!("tr-high-c-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
            seed_minimal_schema(&conn);
            conn.execute_batch(
                "CREATE TRIGGER engine_dirty_tr_ins AFTER INSERT ON task_ref BEGIN
                   INSERT INTO engine_dirty(kind, key_id, created_at) VALUES ('task', CAST(NEW.id AS TEXT), '2026-12-07T00:00:00.000Z');
                 END;
                 CREATE TRIGGER engine_dirty_tr_del AFTER DELETE ON task_ref BEGIN
                   INSERT INTO engine_dirty(kind, key_id, created_at) VALUES ('task', CAST(OLD.id AS TEXT), '2026-12-07T00:00:00.000Z');
                 END;
                 INSERT INTO task VALUES ('t-reuse', 'First', 'queued', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 5);
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-reuse', '/repo');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t-reuse', 'd1', '2026-12-07T00:00:00.000Z', 'd1');",
            )
            .unwrap();
        }

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let admission = AtomicBool::new(false);
        rebuild_dispatch_projection(&db, &dir, &admission)
            .await
            .expect("initial rebuild");

        // Delete task_ref 1 and reuse external_id 't-reuse' under task_ref 2.
        {
            let ext = Connection::open(&db_path).unwrap();
            ext.execute_batch(
                "DELETE FROM task_ref WHERE id = 1;
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (2, 'built-in', 't-reuse', '/repo');",
            )
            .unwrap();
        }
        // Incremental drain MUST succeed without UNIQUE(task_id) collision!
        let drained = drain_engine_dirty(&db, &dir)
            .await
            .expect("incremental drain must handle deleted+reused task_id");
        assert!(drained.processed_dirty >= 2);

        let cur_ref: i64 = db
            .read(Duration::from_secs(2), false, |conn| {
                conn.query_row(
                    "SELECT task_ref FROM task_dispatch_state WHERE task_id = 't-reuse'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .await
            .expect("read after drain");
        assert_eq!(cur_ref, 2);

        // Now simulate restart: task_ref 2 replaced by task_ref 3 while task_dispatch_state still holds 2.
        {
            let ext = Connection::open(&db_path).unwrap();
            ext.execute_batch(
                "DELETE FROM task_ref WHERE id = 2;
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (3, 'built-in', 't-reuse', '/repo');",
            )
            .unwrap();
        }
        rebuild_dispatch_projection(&db, &dir, &admission)
            .await
            .expect("restart rebuild must handle deleted+reused task_id");

        let after_restart: i64 = db
            .read(Duration::from_secs(2), false, |conn| {
                conn.query_row(
                    "SELECT task_ref FROM task_dispatch_state WHERE task_id = 't-reuse'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .await
            .expect("read after restart rebuild");
        assert_eq!(after_restart, 3);

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// MEDIUM: Dirty-queue overflow marker triggers a full rebuild instead of silently dropping
    /// invalidations, and a concurrent overflow increment during rebuild is not lost.
    #[tokio::test]
    async fn medium_dirty_overflow_triggers_full_rebuild_including_concurrent_overflow() {
        let dir = std::env::temp_dir().join(format!("tr-overflow-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
            seed_minimal_schema(&conn);
            conn.execute_batch(
                "INSERT INTO task VALUES ('t-ov', 'Overflow task', 'queued', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 5);
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-ov', '/repo');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('t-ov', 'd1', '2026-12-07T00:00:00.000Z', 'd1');",
            )
            .unwrap();
        }

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let admission = AtomicBool::new(false);
        rebuild_dispatch_projection(&db, &dir, &admission)
            .await
            .expect("initial rebuild");

        // Simulate dirty-queue overflow: mutate task state directly (without engine_dirty row) and set overflow marker.
        {
            let ext = Connection::open(&db_path).unwrap();
            ext.execute_batch(
                "INSERT INTO task_archive (task_ref) VALUES (1);
                 INSERT INTO housekeeping_cursor (key, value, updated_at)
                   VALUES ('engine-dirty:overflow', '1', '2026-12-07T00:01:00.000Z');",
            )
            .unwrap();
        }
        let drained = drain_engine_dirty(&db, &dir).await.expect("drain check");
        assert!(
            drained.needs_rebuild,
            "overflow marker must request a full rebuild"
        );

        // Concurrent overflow during rebuild: hook unarchives task 1 and increments overflow to 2 AFTER snapshot read!
        let concurrent_path = db_path.clone();
        let hook = Box::new(move || {
            let ext = Connection::open(&concurrent_path).unwrap();
            ext.execute_batch(
                "DELETE FROM task_archive WHERE task_ref = 1;
                 UPDATE housekeeping_cursor SET value = '2' WHERE key = 'engine-dirty:overflow';",
            )
            .expect("concurrent overflow mutation");
        });
        rebuild_dispatch_projection_with_hook(&db, &dir, &admission, Some(hook))
            .await
            .expect("rebuild with concurrent overflow");

        let (state, remaining_overflow): (String, i64) = db
            .read(Duration::from_secs(2), false, |conn| {
                let st: String = conn
                    .query_row(
                        "SELECT state FROM task_dispatch_state WHERE task_ref = 1",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                let ov: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM housekeeping_cursor WHERE key = 'engine-dirty:overflow'",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                Ok((st, ov))
            })
            .await
            .expect("verify after rebuild");
        assert_eq!(
            state, "ready",
            "concurrent overflow unarchive must be picked up by second rebuild pass"
        );
        assert_eq!(remaining_overflow, 0);

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn until_landed_edge_waits_for_trusted_landing_and_invalidates_on_trust_promotion() {
        let dir = std::env::temp_dir().join(format!("tr-until-landed-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("orders.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
            seed_minimal_schema(&conn);
            conn.execute_batch(
                "CREATE TRIGGER engine_dirty_landed_cleanup_upd AFTER UPDATE OF trusted, run_id ON landed_cleanup
                 WHEN OLD.trusted IS NOT NEW.trusted OR OLD.run_id IS NOT NEW.run_id BEGIN
                   INSERT INTO engine_dirty(kind, key_id, created_at)
                     SELECT 'blocker_task', tr.external_id, '2026-12-07T00:02:00.000Z'
                     FROM run r JOIN task_ref tr ON tr.id = r.task_ref
                     WHERE r.id = NEW.run_id AND tr.backend = 'built-in';
                 END;
                 INSERT INTO task VALUES ('p-1', 'Parent v1', 'done', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 0);
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 'p-1', '/repo');
                 INSERT INTO task VALUES ('p-2', 'Parent v2', 'done', '2026-12-07T00:00:01.000Z', '2026-12-07T00:00:01.000Z', 0);
                 INSERT INTO task_ref (id, backend, external_id, repo, revision_of) VALUES (2, 'built-in', 'p-2', '/repo', 'p-1');
                 INSERT INTO run (id, task_ref, outcome) VALUES (10, 2, 'built');
                 INSERT INTO landed_cleanup (id, repo, task_id, run_id, head, how, reason, completed, actor, created_at, trusted)
                   VALUES (1, '/repo', 'p-1', 10, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'in-main', 'local main', 0, 'landed', '2026-12-07T00:00:02.000Z', 0);
                 INSERT INTO task VALUES ('c-1', 'Child', 'queued', '2026-12-07T00:00:03.000Z', '2026-12-07T00:00:03.000Z', 0);
                 INSERT INTO task_ref (id, backend, external_id, repo) VALUES (3, 'built-in', 'c-1', '/repo');
                 INSERT INTO task_scope (task_id, digest, approved_at, approved_digest) VALUES ('c-1', 'd1', '2026-12-07T00:00:03.000Z', 'd1');
                 INSERT INTO task_edge (blocked, blocker, until_landed) VALUES ('c-1', 'p-1', 1);",
            )
            .unwrap();
        }

        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).unwrap();
        let admission = AtomicBool::new(false);
        rebuild_dispatch_projection(&db, &dir, &admission)
            .await
            .expect("initial rebuild");

        let read_child = || {
            let db_ref = db.clone();
            async move {
                db_ref
                    .read(Duration::from_secs(2), false, |conn| {
                        conn.query_row(
                            "SELECT state, blocker_code FROM task_dispatch_state WHERE task_ref = 3",
                            [],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                        )
                        .map_err(|e| e.to_string())
                    })
                    .await
                    .expect("read child state")
            }
        };

        // Parent is 'done' with only an untrusted cleanup: child MUST remain blocked on waiting-dependency.
        assert_eq!(
            read_child().await,
            (
                "blocked".to_string(),
                Some("waiting-dependency".to_string())
            ),
            "done parent with trusted = 0 must not unblock until_landed waiter"
        );

        // Promote trusted = 1 on descending revision p-2: dirty trigger + ancestor walk must flip c-1 to ready.
        {
            let ext = Connection::open(&db_path).unwrap();
            ext.execute("UPDATE landed_cleanup SET trusted = 1 WHERE id = 1", [])
                .unwrap();
        }
        let drained = drain_engine_dirty(&db, &dir).await.expect("drain dirty");
        assert!(drained.processed_dirty >= 1);
        assert_eq!(
            read_child().await,
            ("ready".to_string(), None),
            "trusted landing on descending revision must unblock until_landed waiter"
        );

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
