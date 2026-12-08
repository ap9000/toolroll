//! Retention & check-history pruning (replacing core sweep/plan logic in
//! `src/retention.ts`, `src/notification-retention.ts`, and check-history batching in
//! `src/storage-sweep.ts`).
//!
//! - All DB mutations run in short P2 batches (100 rows for retention, 500 rows for
//!   check history), never holding SQLite's write lock across directory walks or
//!   unbounded backlogs.
//! - Daemon passes NEVER run `VACUUM` on the hot path; manual CLI `reclaim: true` still
//!   reclaims when > 25% of pages are free.

use crate::backup::iso_from_ms;
use crate::db::{EngineDb, WritePriority};
use rusqlite::{named_params, params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::Duration;

pub const DAY_MS: i64 = 86_400_000;
pub const SWEEP_EVERY_MS: i64 = DAY_MS;
pub const SWEEP_BATCH: usize = 2_000;
pub const RETENTION_TX_BATCH: usize = 100;
pub const CHECK_HISTORY_PRUNE_BATCH: usize = 500;
pub const CHECK_HISTORY_RETAIN_MS: i64 = 180 * DAY_MS;
pub const SWEEP_CURSOR: &str = "retention:last-sweep";
pub const RETENTION_NOTE: &str = "REMOVED-BY-RETENTION";
pub const COMPLETION_ACTION: &str = "assignment handoff checked";

pub const LIFECYCLE_RETENTION_DAYS: i64 = 30;
pub const NOTIFICATION_SWEEP_BATCH: usize = 2_000;
pub const LIFECYCLE_KEY_PREFIX: &str = "life:";
pub const LEGACY_DESTINATION: &str = "legacy:single-destination";
pub const LEGACY_SETTLED_RECEIPT: &str = "skipped:legacy-undeliverable";

const LIFECYCLE_KINDS_SQL: &str = "'task-filed', 'scope-approved', 'approval-withdrawn', \
'task-held', 'task-released', 'task-queued', 'task-requeued', 'task-cancelled', \
'run-started', 'run-phase', 'check-progress', 'run-finished', 'run-stopping', \
'run-stopped', 'run-resumed', 'review-requested', 'review-finished', \
'acceptance-evidence', 'acceptance-ready'";

/// Exact parity with `finishedTask(r)` in `src/finished-task-sql.ts`.
pub fn finished_task_sql(r: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM task t WHERE t.id = {r}.external_id AND {r}.backend = 'built-in' AND (t.state = 'cancelled' OR (t.state = 'done' AND EXISTS ( \
          SELECT 1 FROM action_ledger a WHERE a.action = '{COMPLETION_ACTION}' AND (a.task_id = {r}.external_id OR a.run_id IN (SELECT id FROM run WHERE task_ref = {r}.id)))))) \
        AND NOT EXISTS (SELECT 1 FROM hold h WHERE h.task_ref = {r}.id) \
        AND NOT EXISTS (SELECT 1 FROM run live WHERE live.task_ref = {r}.id AND live.finished_at IS NULL) \
        AND NOT EXISTS (SELECT 1 FROM task_scope s WHERE s.task_id = {r}.external_id AND s.candidate IS NOT NULL) \
        AND NOT EXISTS (WITH RECURSIVE family(ext) AS ( \
            SELECT rv.external_id FROM task_ref rv WHERE rv.revision_of = {r}.external_id \
            UNION SELECT rv.external_id FROM task_ref rv JOIN family ON rv.revision_of = family.ext) \
          SELECT 1 FROM family JOIN task tv ON tv.id = family.ext \
          WHERE NOT (tv.state = 'cancelled' OR (tv.state = 'done' AND EXISTS (SELECT 1 FROM action_ledger a WHERE a.action = '{COMPLETION_ACTION}' \
            AND (a.task_id = family.ext OR a.run_id IN (SELECT run.id FROM run JOIN task_ref x ON x.id = run.task_ref WHERE x.external_id = family.ext))))))"
    )
}

fn kept_queue_row_sql(msg_col: &str) -> String {
    format!(
        "lead_queue lq WHERE lq.message = {msg_col} \
         AND (lq.status IN ('queued', 'running', 'uncertain') \
         OR EXISTS (SELECT 1 FROM lead_session ls WHERE ls.id = lq.session AND ls.ended_at IS NULL))"
    )
}

fn lifecycle_ping_sql(n: &str) -> String {
    format!(
        "({n}.kind IN ({LIFECYCLE_KINDS_SQL}) \
         AND substr({n}.dedupe_key, 1, length('{LIFECYCLE_KEY_PREFIX}' || {n}.kind || ':')) = '{LIFECYCLE_KEY_PREFIX}' || {n}.kind || ':' \
         AND length({n}.dedupe_key) - length(replace({n}.dedupe_key, ':', '')) = 3 \
         AND rtrim({n}.dedupe_key, '0123456789') <> {n}.dedupe_key \
         AND substr(rtrim({n}.dedupe_key, '0123456789'), -1) = ':')"
    )
}

fn under_lifecycle_key_sql(n: &str) -> String {
    format!(
        "substr({n}.dedupe_key, 1, {}) = '{LIFECYCLE_KEY_PREFIX}'",
        LIFECYCLE_KEY_PREFIX.len()
    )
}

fn family_expr(n: &str) -> String {
    format!("rtrim({n}.dedupe_key, '0123456789')")
}

fn unsettled_sql(d: &str) -> String {
    format!(
        "(({d}.delivered_at IS NULL AND ({d}.receipt IS NULL OR {d}.receipt NOT LIKE 'skipped:%')) \
          OR ({d}.claim_owner IS NOT NULL AND {d}.claim_expires_at > :now))"
    )
}

fn ping_may_go_sql(n: &str) -> String {
    format!(
        "({} AND {n}.created_at < :cutoff \
          AND NOT EXISTS (SELECT 1 FROM notification_delivery d WHERE d.notification = {n}.id AND {}) \
          AND (EXISTS (SELECT 1 FROM notification_delivery d WHERE d.notification = {n}.id) \
            OR NOT EXISTS (SELECT 1 FROM chat_binding b WHERE b.revoked IS NULL)) \
          AND NOT EXISTS (SELECT 1 FROM push_delivery p WHERE p.notification = {n}.id AND p.state IN ('pending', 'claimed')) \
          AND {n}.id NOT IN (SELECT i.notification FROM chat_batch_item i JOIN chat_batch b ON b.id = i.batch WHERE i.notification IS NOT NULL AND b.opened_at >= :cutoff) \
          AND ({n}.task_ref IS NULL OR {n}.task_ref IN (SELECT value FROM json_each(:finished))))",
        lifecycle_ping_sql(n),
        unsettled_sql("d")
    )
}

pub fn bytes_words(bytes: u64) -> String {
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    if (bytes as f64) >= GB {
        format!("{:.1} GB", (bytes as f64) / GB)
    } else if (bytes as f64) >= MB {
        format!("{} MB", ((bytes as f64) / MB).round() as u64)
    } else {
        format!("{} KB", ((bytes as f64) / 1024.0).round() as u64)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RetentionPeriods {
    pub evidence: Option<i64>,
    pub checkouts: Option<i64>,
    pub chat: Option<i64>,
    pub notifications: Option<i64>,
}

impl Default for RetentionPeriods {
    fn default() -> Self {
        Self {
            evidence: Some(28),
            checkouts: None,
            chat: None,
            notifications: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeferredFamilies {
    pub families: usize,
    pub pings: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationLifecycleSweep {
    pub settled: usize,
    pub pings: usize,
    pub legacy_cleared: usize,
    pub bytes: u64,
    pub more: bool,
    pub deferred: DeferredFamilies,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationLifecyclePreview {
    pub settle: usize,
    pub pings: usize,
    pub legacy: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RetentionCount {
    pub kind: String,
    pub days: Option<i64>,
    pub count: usize,
    pub bytes: u64,
    pub more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceItem {
    pub run: i64,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutRecordItem {
    pub path: String,
    pub released_at: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IdBytesItem {
    pub id: i64,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RetentionItems {
    pub evidence: Vec<EvidenceItem>,
    pub checkouts: Vec<CheckoutRecordItem>,
    pub chat: Vec<IdBytesItem>,
    pub notifications: Vec<IdBytesItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RetentionPlan {
    pub at: String,
    pub counts: Vec<RetentionCount>,
    pub items: RetentionItems,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RetentionSweep {
    pub at: String,
    pub counts: Vec<RetentionCount>,
    pub freed: u64,
    pub ledger_id: Option<i64>,
    pub lifecycle: NotificationLifecycleSweep,
}

pub fn read_retention_periods(conn: &Connection) -> Result<RetentionPeriods, String> {
    let mut periods = RetentionPeriods::default();
    let mut stmt = conn
        .prepare("SELECT kind, days FROM retention_setting")
        .map_err(|e| format!("read retention_setting: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?))
        })
        .map_err(|e| format!("query retention_setting: {e}"))?;
    for row in rows.flatten() {
        match row.0.as_str() {
            "evidence" => periods.evidence = row.1,
            "checkouts" => periods.checkouts = row.1,
            "chat" => periods.chat = row.1,
            "notifications" => periods.notifications = row.1,
            _ => {}
        }
    }
    Ok(periods)
}

fn read_service_cursor(conn: &Connection, name: &str) -> Result<i64, String> {
    let val: Option<i64> = conn
        .query_row(
            "SELECT value FROM service_cursor WHERE key = ?1",
            [name],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("read service_cursor {name}: {e}"))?;
    Ok(val.unwrap_or(0))
}

fn set_service_cursor_tx(
    conn: &Connection,
    name: &str,
    cursor: i64,
    now_iso: &str,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO service_cursor (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![name, cursor, now_iso],
    )
    .map_err(|e| format!("set service_cursor {name}: {e}"))?;
    Ok(())
}

/// Bounded tree size walk without following symlinks (parity with `treeBytesAsync`).
pub fn tree_bytes_nofollow(path: &Path) -> u64 {
    const MAX_ENTRIES: usize = 200_000;
    let mut total = 0u64;
    let mut visited = 0usize;
    let mut stack = vec![path.to_path_buf()];
    while let Some(cur) = stack.pop() {
        if visited >= MAX_ENTRIES {
            break;
        }
        visited += 1;
        let Ok(meta) = fs::symlink_metadata(&cur) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_file() {
            total = total.saturating_add(meta.len());
        } else if meta.is_dir() {
            if let Ok(rd) = fs::read_dir(&cur) {
                for entry in rd.flatten() {
                    stack.push(entry.path());
                }
            }
        }
    }
    total
}

fn holds_evidence_files(dir: &Path) -> bool {
    let Ok(rd) = fs::read_dir(dir) else {
        return false;
    };
    for entry in rd.flatten() {
        if entry.file_name() != RETENTION_NOTE {
            return true;
        }
    }
    false
}

fn evidence_folder_bytes(dir: &Path) -> u64 {
    let Ok(rd) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in rd.flatten() {
        if entry.file_name() != RETENTION_NOTE {
            total = total.saturating_add(tree_bytes_nofollow(&entry.path()));
        }
    }
    total
}

fn finished_refs_json(
    conn: &Connection,
    cutoff: &str,
    only: Option<&[i64]>,
) -> Result<String, String> {
    let finished_sql = finished_task_sql("r");
    let ids: Vec<i64> = if let Some(list) = only {
        let only_json = serde_json::to_string(list).unwrap_or_else(|_| "[]".to_string());
        let sql = format!(
            "SELECT r.id FROM task_ref r WHERE r.id IN (SELECT value FROM json_each(:only)) AND {finished_sql}"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("finished_refs prep: {e}"))?;
        let rows = stmt
            .query_map(named_params! { ":only": only_json }, |r| r.get::<_, i64>(0))
            .map_err(|e| format!("finished_refs query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("finished_refs collect: {e}"))?;
        rows
    } else {
        let prefix_len = LIFECYCLE_KEY_PREFIX.len();
        let sql = format!(
            "SELECT r.id FROM task_ref r WHERE r.id IN (\
                SELECT DISTINCT n.task_ref FROM notification n \
                WHERE substr(n.dedupe_key, 1, {prefix_len}) = '{LIFECYCLE_KEY_PREFIX}' \
                  AND n.created_at < :cutoff AND n.task_ref IS NOT NULL\
             ) AND {finished_sql}"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("finished_refs all prep: {e}"))?;
        let rows = stmt
            .query_map(named_params! { ":cutoff": cutoff }, |r| r.get::<_, i64>(0))
            .map_err(|e| format!("finished_refs all query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("finished_refs all collect: {e}"))?;
        rows
    };
    Ok(serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_string()))
}

fn families_that_may_go(
    conn: &Connection,
    now_iso: &str,
    cutoff: &str,
    limit: i64,
) -> Result<Vec<(String, usize)>, String> {
    let finished = finished_refs_json(conn, cutoff, None)?;
    let fam = family_expr("n");
    let pmg = ping_may_go_sql("n");
    let prefix_len = LIFECYCLE_KEY_PREFIX.len();
    let sql = format!(
        "SELECT {fam} AS family, COUNT(*) AS pings \
         FROM notification n WHERE substr(n.dedupe_key, 1, {prefix_len}) = '{LIFECYCLE_KEY_PREFIX}' \
         GROUP BY family HAVING MIN({pmg}) = 1 ORDER BY MIN(n.id) LIMIT :limit"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("families prep: {e}"))?;
    let rows = stmt
        .query_map(
            named_params! {
                ":now": now_iso,
                ":cutoff": cutoff,
                ":limit": limit,
                ":finished": finished,
            },
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?.max(0) as usize)),
        )
        .map_err(|e| format!("families query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("families collect: {e}"))?;
    Ok(rows)
}

pub fn notification_lifecycle_preview(
    conn: &Connection,
    now_ms: i64,
) -> Result<NotificationLifecyclePreview, String> {
    let now_iso = iso_from_ms(now_ms);
    let cutoff = iso_from_ms(now_ms - LIFECYCLE_RETENTION_DAYS * DAY_MS);
    let settle: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM notification_delivery d \
             WHERE d.destination = :legacy AND d.delivered_at IS NULL AND d.receipt IS NULL \
               AND NOT (d.claim_owner IS NOT NULL AND d.claim_expires_at > :now)",
            named_params! { ":legacy": LEGACY_DESTINATION, ":now": now_iso },
            |r| r.get(0),
        )
        .map_err(|e| format!("preview settle: {e}"))?;
    let pings: usize = families_that_may_go(conn, &now_iso, &cutoff, -1)?
        .into_iter()
        .map(|(_, c)| c)
        .sum();
    let legacy: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM notification_delivery d JOIN notification n ON n.id = d.notification \
             WHERE d.destination = :legacy AND (d.receipt = :settled OR (d.delivered_at IS NULL AND d.receipt IS NULL)) \
               AND n.created_at < :cutoff",
            named_params! {
                ":legacy": LEGACY_DESTINATION,
                ":settled": LEGACY_SETTLED_RECEIPT,
                ":cutoff": cutoff,
            },
            |r| r.get(0),
        )
        .map_err(|e| format!("preview legacy: {e}"))?;
    Ok(NotificationLifecyclePreview {
        settle: settle.max(0) as usize,
        pings,
        legacy: legacy.max(0) as usize,
    })
}

fn settle_legacy_in_tx(conn: &Connection, now_iso: &str, batch: usize) -> Result<usize, String> {
    let changed = conn
        .execute(
            "UPDATE notification_delivery SET receipt = :settled WHERE rowid IN (\
                SELECT d.rowid FROM notification_delivery d \
                WHERE d.destination = :legacy AND d.delivered_at IS NULL AND d.receipt IS NULL \
                  AND NOT (d.claim_owner IS NOT NULL AND d.claim_expires_at > :now) LIMIT :batch)",
            named_params! {
                ":settled": LEGACY_SETTLED_RECEIPT,
                ":legacy": LEGACY_DESTINATION,
                ":now": now_iso,
                ":batch": batch as i64,
            },
        )
        .map_err(|e| format!("settle legacy: {e}"))?;
    Ok(changed)
}

fn delete_lifecycle_families_and_legacy_in_tx(
    conn: &Connection,
    families: &[String],
    now_iso: &str,
    cutoff: &str,
    batch: usize,
) -> Result<(usize, u64, usize), String> {
    let mut removed = 0usize;
    let mut bytes = 0u64;
    if !families.is_empty() {
        let fam_json = serde_json::to_string(families).unwrap_or_else(|_| "[]".to_string());
        let fam_expr = family_expr("n");
        let prefix_len = LIFECYCLE_KEY_PREFIX.len();
        let in_families = format!(
            "{fam_expr} IN (SELECT value FROM json_each(:families)) \
             AND substr(n.dedupe_key, 1, {prefix_len}) = '{LIFECYCLE_KEY_PREFIX}'"
        );
        let all_sql = format!(
            "SELECT {fam_expr} AS family, n.id AS id, n.task_ref AS ref FROM notification n WHERE {in_families}"
        );
        let all_rows: Vec<(String, i64, Option<i64>)> = {
            let mut stmt = conn
                .prepare(&all_sql)
                .map_err(|e| format!("recheck all prep: {e}"))?;
            let rows = stmt
                .query_map(named_params! { ":families": fam_json }, |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .map_err(|e| format!("recheck all query: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("recheck all collect: {e}"))?;
            rows
        };
        let mut ref_set = HashSet::new();
        for (_, _, r) in &all_rows {
            if let Some(tr) = r {
                ref_set.insert(*tr);
            }
        }
        let refs: Vec<i64> = ref_set.into_iter().collect();
        let finished = finished_refs_json(conn, cutoff, Some(&refs))?;
        let pmg = ping_may_go_sql("n");
        let free_sql = format!("SELECT n.id FROM notification n WHERE {in_families} AND {pmg}");
        let free: HashSet<i64> = {
            let mut stmt = conn
                .prepare(&free_sql)
                .map_err(|e| format!("recheck free prep: {e}"))?;
            let rows = stmt
                .query_map(
                    named_params! {
                        ":families": fam_json,
                        ":now": now_iso,
                        ":cutoff": cutoff,
                        ":finished": finished,
                    },
                    |r| r.get::<_, i64>(0),
                )
                .map_err(|e| format!("recheck free query: {e}"))?
                .collect::<Result<HashSet<_>, _>>()
                .map_err(|e| format!("recheck free collect: {e}"))?;
            rows
        };
        let mut blocked: HashSet<&str> = HashSet::new();
        for (fam, id, _) in &all_rows {
            if !free.contains(id) {
                blocked.insert(fam.as_str());
            }
        }
        let ids: Vec<i64> = all_rows
            .iter()
            .filter(|(fam, _, _)| !blocked.contains(fam.as_str()))
            .map(|(_, id, _)| *id)
            .collect();
        if !ids.is_empty() {
            let list = serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_string());
            let b: Option<i64> = conn
                .query_row(
                    "SELECT SUM(length(subject) + length(body) + 64) FROM notification WHERE id IN (SELECT value FROM json_each(?1))",
                    [&list],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("sum ping bytes: {e}"))?
                .flatten();
            bytes = b.unwrap_or(0).max(0) as u64;
            for table in [
                "notification_delivery",
                "chat_message_ref",
                "push_delivery",
                "notification_actor",
            ] {
                let del_sql = format!(
                    "DELETE FROM {table} WHERE notification IN (SELECT value FROM json_each(?1))"
                );
                conn.execute(&del_sql, [&list])
                    .map_err(|e| format!("delete {table}: {e}"))?;
            }
            removed = conn
                .execute(
                    "DELETE FROM notification WHERE id IN (SELECT value FROM json_each(?1))",
                    [&list],
                )
                .map_err(|e| format!("delete notification: {e}"))?;
        }
    }
    let legacy_cleared = conn
        .execute(
            "DELETE FROM notification_delivery WHERE rowid IN (\
                SELECT d.rowid FROM notification_delivery d JOIN notification n ON n.id = d.notification \
                WHERE d.destination = :legacy AND d.receipt = :settled AND n.created_at < :cutoff LIMIT :batch)",
            named_params! {
                ":legacy": LEGACY_DESTINATION,
                ":settled": LEGACY_SETTLED_RECEIPT,
                ":cutoff": cutoff,
                ":batch": batch as i64,
            },
        )
        .map_err(|e| format!("delete legacy: {e}"))?;
    Ok((removed, if removed > 0 { bytes } else { 0 }, legacy_cleared))
}

pub fn sweep_notification_lifecycle_conn(
    conn: &mut Connection,
    now_ms: i64,
    batch: usize,
) -> Result<NotificationLifecycleSweep, String> {
    let now_iso = iso_from_ms(now_ms);
    let cutoff = iso_from_ms(now_ms - LIFECYCLE_RETENTION_DAYS * DAY_MS);

    let settled = {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("settle tx: {e}"))?;
        let n = settle_legacy_in_tx(&tx, &now_iso, batch)?;
        tx.commit().map_err(|e| format!("settle commit: {e}"))?;
        n
    };

    let mut families = Vec::new();
    let mut deferred = DeferredFamilies {
        families: 0,
        pings: 0,
    };
    let mut pings = 0usize;
    let mut more = false;
    for (fam, count) in families_that_may_go(conn, &now_iso, &cutoff, -1)? {
        if count > batch {
            deferred.families += 1;
            deferred.pings += count;
            continue;
        }
        if more || pings + count > batch {
            more = true;
            continue;
        }
        families.push(fam);
        pings += count;
    }

    let (removed, bytes, legacy_cleared) = {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("lifecycle del tx: {e}"))?;
        let out =
            delete_lifecycle_families_and_legacy_in_tx(&tx, &families, &now_iso, &cutoff, batch)?;
        tx.commit()
            .map_err(|e| format!("lifecycle del commit: {e}"))?;
        out
    };
    more |= settled == batch || legacy_cleared == batch;
    Ok(NotificationLifecycleSweep {
        settled,
        pings: removed,
        legacy_cleared,
        bytes,
        more,
        deferred,
    })
}

pub async fn sweep_notification_lifecycle_engine(
    db: &EngineDb,
    now_ms: i64,
    batch: usize,
) -> Result<NotificationLifecycleSweep, String> {
    let now_iso = iso_from_ms(now_ms);
    let cutoff = iso_from_ms(now_ms - LIFECYCLE_RETENTION_DAYS * DAY_MS);

    let now_settle = now_iso.clone();
    let settled = db
        .write_immediate(WritePriority::P2, move |tx| {
            settle_legacy_in_tx(tx, &now_settle, batch)
        })
        .await?;

    let now_read = now_iso.clone();
    let cutoff_read = cutoff.clone();
    let candidates = db
        .read(Duration::from_secs(10), true, move |conn| {
            families_that_may_go(conn, &now_read, &cutoff_read, -1)
        })
        .await?;

    let mut families = Vec::new();
    let mut deferred = DeferredFamilies {
        families: 0,
        pings: 0,
    };
    let mut pings = 0usize;
    let mut more = false;
    for (fam, count) in candidates {
        if count > batch {
            deferred.families += 1;
            deferred.pings += count;
            continue;
        }
        if more || pings + count > batch {
            more = true;
            continue;
        }
        families.push(fam);
        pings += count;
    }

    let (removed, bytes, legacy_cleared) = db
        .write_immediate(WritePriority::P2, move |tx| {
            delete_lifecycle_families_and_legacy_in_tx(tx, &families, &now_iso, &cutoff, batch)
        })
        .await?;
    more |= settled == batch || legacy_cleared == batch;
    Ok(NotificationLifecycleSweep {
        settled,
        pings: removed,
        legacy_cleared,
        bytes,
        more,
        deferred,
    })
}

pub fn lifecycle_words(sweep: &NotificationLifecycleSweep) -> String {
    let mut parts = Vec::new();
    if sweep.pings > 0 {
        parts.push(format!(
            "{} progress update{}",
            sweep.pings,
            if sweep.pings == 1 { "" } else { "s" }
        ));
    }
    if sweep.legacy_cleared > 0 {
        parts.push(format!(
            "{} undeliverable delivery record{}",
            sweep.legacy_cleared,
            if sweep.legacy_cleared == 1 { "" } else { "s" }
        ));
    }
    let mut sections = Vec::new();
    if !parts.is_empty() {
        sections.push(parts.join(", "));
    }
    if sweep.settled > 0 {
        sections.push(format!(
            "{} undeliverable delivery record{} settled",
            sweep.settled,
            if sweep.settled == 1 { "" } else { "s" }
        ));
    }
    if sweep.deferred.families > 0 {
        sections.push(format!(
            "{} progress update famil{} ({} updates) held over: each is larger than one sweep's limit of {}",
            sweep.deferred.families,
            if sweep.deferred.families == 1 { "y" } else { "ies" },
            sweep.deferred.pings,
            NOTIFICATION_SWEEP_BATCH
        ));
    }
    sections.join("; ")
}

fn count_words(kind: &str, count: usize) -> String {
    let (singular, plural) = match kind {
        "evidence" => ("run's evidence", "runs' evidence"),
        "checkouts" => ("checkout record", "checkout records"),
        "chat" => ("chat message", "chat messages"),
        "notifications" => ("notification", "notifications"),
        _ => (kind, kind),
    };
    format!("{count} {}", if count == 1 { singular } else { plural })
}

pub fn retention_plan_conn(
    conn: &Connection,
    evidence_root: &Path,
    now_ms: i64,
    periods_override: Option<RetentionPeriods>,
) -> Result<RetentionPlan, String> {
    let periods = match periods_override {
        Some(p) => p,
        None => read_retention_periods(conn)?,
    };
    let now_iso = iso_from_ms(now_ms);
    let finished_r = finished_task_sql("r");
    let mut items = RetentionItems::default();
    let mut more_ev = false;
    let mut more_co = false;
    let mut more_ch = false;
    let mut more_no = false;

    if let Some(days) = periods.evidence {
        let cut = iso_from_ms(now_ms - days * DAY_MS);
        let sql = format!(
            "SELECT run.id FROM run JOIN task_ref r ON r.id = run.task_ref \
             WHERE run.finished_at IS NOT NULL AND run.finished_at < ?1 AND {finished_r} ORDER BY run.id"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("plan evidence prep: {e}"))?;
        let run_ids: Vec<i64> = stmt
            .query_map([cut], |r| r.get::<_, i64>(0))
            .map_err(|e| format!("plan evidence query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("plan evidence collect: {e}"))?;
        for run_id in run_ids {
            let dir = evidence_root.join(run_id.to_string());
            if !holds_evidence_files(&dir) {
                continue;
            }
            if items.evidence.len() >= SWEEP_BATCH {
                more_ev = true;
                break;
            }
            items.evidence.push(EvidenceItem {
                run: run_id,
                bytes: evidence_folder_bytes(&dir),
            });
        }
    }

    if let Some(days) = periods.checkouts {
        let cut = iso_from_ms(now_ms - days * DAY_MS);
        let sql = format!(
            "SELECT w.path, w.released_at, length(w.path) + length(w.repo) + length(w.branch) + 64 AS bytes \
             FROM worktree w \
             WHERE w.runner IS NULL AND w.released_at IS NOT NULL AND w.released_at < ?1 \
               AND (w.task_ref IS NULL OR EXISTS (SELECT 1 FROM task_ref r WHERE r.id = w.task_ref AND {finished_r})) \
             ORDER BY w.released_at"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("plan checkouts prep: {e}"))?;
        let rows: Vec<(String, String, i64)> = stmt
            .query_map([cut], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| format!("plan checkouts query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("plan checkouts collect: {e}"))?;
        for (path, released_at, bytes) in rows {
            if Path::new(&path).exists() {
                continue;
            }
            if items.checkouts.len() >= SWEEP_BATCH {
                more_co = true;
                break;
            }
            items.checkouts.push(CheckoutRecordItem {
                path,
                released_at,
                bytes: bytes.max(0) as u64,
            });
        }
    }

    if let Some(days) = periods.chat {
        let cut = iso_from_ms(now_ms - days * DAY_MS);
        let kept_q = kept_queue_row_sql("m.id");
        let sql = format!(
            "SELECT m.id, length(m.text) + COALESCE(length(m.activity), 0) + 64 AS bytes \
             FROM lead_message m JOIN lead_thread th ON th.id = m.thread \
             WHERE m.created_at < ?1 \
               AND NOT EXISTS (SELECT 1 FROM team_message tm WHERE tm.message = m.id AND tm.status IN ('queued', 'running', 'uncertain')) \
               AND NOT EXISTS (SELECT 1 FROM {kept_q}) \
               AND NOT EXISTS (SELECT 1 FROM mate_turn turn WHERE turn.id = m.turn AND turn.state IN ('queued', 'running')) \
               AND NOT (th.scope_kind = 'task' AND NOT EXISTS (SELECT 1 FROM task_ref r WHERE r.external_id = th.scope_key AND {finished_r})) \
             ORDER BY m.id LIMIT ?2"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("plan chat prep: {e}"))?;
        let rows: Vec<(i64, i64)> = stmt
            .query_map(params![cut, (SWEEP_BATCH + 1) as i64], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .map_err(|e| format!("plan chat query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("plan chat collect: {e}"))?;
        more_ch = rows.len() > SWEEP_BATCH;
        items.chat = rows
            .into_iter()
            .take(SWEEP_BATCH)
            .map(|(id, b)| IdBytesItem {
                id,
                bytes: b.max(0) as u64,
            })
            .collect();
    }

    if let Some(days) = periods.notifications {
        let cut = iso_from_ms(now_ms - days * DAY_MS);
        let under_life = under_lifecycle_key_sql("n");
        let sql = format!(
            "SELECT n.id, length(n.subject) + length(n.body) + 64 AS bytes \
             FROM notification n \
             WHERE n.created_at < ?1 AND n.resolved_at IS NOT NULL AND NOT {under_life} \
               AND NOT EXISTS (SELECT 1 FROM notification_delivery d WHERE d.notification = n.id AND d.claim_owner IS NOT NULL AND d.claim_expires_at > ?2) \
               AND NOT (n.resolved_at IS NULL AND n.task_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM task_ref r WHERE r.id = n.task_ref AND {finished_r})) \
             ORDER BY n.id LIMIT ?3"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("plan notifications prep: {e}"))?;
        let rows: Vec<(i64, i64)> = stmt
            .query_map(params![cut, now_iso, (SWEEP_BATCH + 1) as i64], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .map_err(|e| format!("plan notifications query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("plan notifications collect: {e}"))?;
        more_no = rows.len() > SWEEP_BATCH;
        items.notifications = rows
            .into_iter()
            .take(SWEEP_BATCH)
            .map(|(id, b)| IdBytesItem {
                id,
                bytes: b.max(0) as u64,
            })
            .collect();
    }

    let counts = vec![
        RetentionCount {
            kind: "evidence".to_string(),
            days: periods.evidence,
            count: items.evidence.len(),
            bytes: items.evidence.iter().map(|i| i.bytes).sum(),
            more: more_ev,
        },
        RetentionCount {
            kind: "checkouts".to_string(),
            days: periods.checkouts,
            count: items.checkouts.len(),
            bytes: items.checkouts.iter().map(|i| i.bytes).sum(),
            more: more_co,
        },
        RetentionCount {
            kind: "chat".to_string(),
            days: periods.chat,
            count: items.chat.len(),
            bytes: items.chat.iter().map(|i| i.bytes).sum(),
            more: more_ch,
        },
        RetentionCount {
            kind: "notifications".to_string(),
            days: periods.notifications,
            count: items.notifications.len(),
            bytes: items.notifications.iter().map(|i| i.bytes).sum(),
            more: more_no,
        },
    ];

    Ok(RetentionPlan {
        at: now_iso,
        counts,
        items,
    })
}

fn empty_evidence_dir(dir: &Path, date_ymd: &str) -> Option<u64> {
    let meta = fs::symlink_metadata(dir).ok()?;
    if !meta.is_dir() {
        return None;
    }
    let rd = fs::read_dir(dir).ok()?;
    let mut freed = 0u64;
    for entry in rd.flatten() {
        if entry.file_name() == RETENTION_NOTE {
            continue;
        }
        let p = entry.path();
        let bytes = tree_bytes_nofollow(&p);
        let rm_ok = match fs::symlink_metadata(&p) {
            Ok(m) if m.is_dir() && !m.file_type().is_symlink() => fs::remove_dir_all(&p).is_ok(),
            Ok(_) => fs::remove_file(&p).is_ok(),
            Err(_) => false,
        };
        if rm_ok {
            freed = freed.saturating_add(bytes);
        }
    }
    let note_path = dir.join(RETENTION_NOTE);
    if let Ok(mut f) = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&note_path)
    {
        let _ = writeln!(f, "Removed by the retention setting on {date_ymd}.");
    }
    Some(freed)
}

fn delete_checkouts_batch_in_tx(
    conn: &Connection,
    batch: &[CheckoutRecordItem],
) -> Result<(usize, u64), String> {
    let mut stmt = conn
        .prepare_cached(
            "DELETE FROM worktree WHERE path = ?1 AND runner IS NULL AND released_at = ?2",
        )
        .map_err(|e| format!("del checkouts prep: {e}"))?;
    let mut count = 0usize;
    let mut bytes = 0u64;
    for one in batch {
        if stmt
            .execute(params![one.path, one.released_at])
            .map_err(|e| format!("del checkout: {e}"))?
            == 1
        {
            count += 1;
            bytes = bytes.saturating_add(one.bytes);
        }
    }
    Ok((count, bytes))
}

fn delete_chat_batch_in_tx(
    conn: &Connection,
    batch: &[IdBytesItem],
) -> Result<(usize, u64), String> {
    let kept_q = kept_queue_row_sql("lead_message.id");
    let del_msg_sql = format!(
        "DELETE FROM lead_message WHERE id = ?1 \
         AND NOT EXISTS (SELECT 1 FROM team_message WHERE message = ?1) \
         AND NOT EXISTS (SELECT 1 FROM {kept_q})"
    );
    let mut del_team = conn
        .prepare_cached("DELETE FROM team_message WHERE message = ?1 AND status NOT IN ('queued', 'running', 'uncertain')")
        .map_err(|e| format!("del team prep: {e}"))?;
    let mut del_msg = conn
        .prepare_cached(&del_msg_sql)
        .map_err(|e| format!("del msg prep: {e}"))?;
    let mut sel_turn = conn
        .prepare_cached("SELECT turn FROM lead_message WHERE id = ?1 AND role = 'assistant' AND turn IS NOT NULL")
        .map_err(|e| format!("sel turn prep: {e}"))?;
    let mut del_search = conn
        .prepare_cached("DELETE FROM memory_search WHERE kind = 'conversation' AND ref = ?1")
        .map_err(|e| format!("del search prep: {e}"))?;
    let mut del_ask = conn
        .prepare_cached("DELETE FROM lead_ask WHERE turn = ?1 AND NOT EXISTS (SELECT 1 FROM lead_message WHERE turn = ?1 AND role = 'assistant')")
        .map_err(|e| format!("del ask prep: {e}"))?;

    let mut count = 0usize;
    let mut bytes = 0u64;
    for one in batch {
        del_team
            .execute([one.id])
            .map_err(|e| format!("del team: {e}"))?;
        let turn: Option<i64> = sel_turn
            .query_row([one.id], |r| r.get(0))
            .optional()
            .map_err(|e| format!("sel turn: {e}"))?;
        if del_msg
            .execute([one.id])
            .map_err(|e| format!("del msg: {e}"))?
            == 1
        {
            del_search
                .execute([format!("message:{}", one.id)])
                .map_err(|e| format!("del search: {e}"))?;
            count += 1;
            bytes = bytes.saturating_add(one.bytes);
            if let Some(t) = turn {
                del_ask.execute([t]).map_err(|e| format!("del ask: {e}"))?;
            }
        }
    }
    Ok((count, bytes))
}

fn delete_notifications_batch_in_tx(
    conn: &Connection,
    batch: &[IdBytesItem],
) -> Result<(usize, u64), String> {
    let mut del_deliv = conn
        .prepare_cached("DELETE FROM notification_delivery WHERE notification = ?1")
        .map_err(|e| format!("del deliv prep: {e}"))?;
    let mut del_ref = conn
        .prepare_cached("DELETE FROM chat_message_ref WHERE notification = ?1")
        .map_err(|e| format!("del ref prep: {e}"))?;
    let mut del_push = conn
        .prepare_cached("DELETE FROM push_delivery WHERE notification = ?1")
        .map_err(|e| format!("del push prep: {e}"))?;
    let mut del_notif = conn
        .prepare_cached("DELETE FROM notification WHERE id = ?1")
        .map_err(|e| format!("del notif prep: {e}"))?;

    let mut count = 0usize;
    let mut bytes = 0u64;
    for one in batch {
        del_deliv
            .execute([one.id])
            .map_err(|e| format!("del deliv: {e}"))?;
        del_ref
            .execute([one.id])
            .map_err(|e| format!("del ref: {e}"))?;
        del_push
            .execute([one.id])
            .map_err(|e| format!("del push: {e}"))?;
        if del_notif
            .execute([one.id])
            .map_err(|e| format!("del notif: {e}"))?
            == 1
        {
            count += 1;
            bytes = bytes.saturating_add(one.bytes);
        }
    }
    Ok((count, bytes))
}

fn record_retention_ledger_in_tx(
    conn: &Connection,
    now_iso: &str,
    actor: &str,
    counts: &[RetentionCount],
    lifecycle: &NotificationLifecycleSweep,
) -> Result<(u64, i64), String> {
    let freed: u64 = counts
        .iter()
        .map(|c| c.bytes)
        .sum::<u64>()
        .saturating_add(lifecycle.bytes);
    let removed = freed > 0
        || counts.iter().any(|c| c.count > 0)
        || lifecycle.pings + lifecycle.legacy_cleared > 0;
    let count_part = counts
        .iter()
        .filter(|c| c.count > 0)
        .map(|c| count_words(&c.kind, c.count))
        .collect::<Vec<_>>()
        .join(", ");
    let life_part = lifecycle_words(lifecycle);
    let what = [count_part, life_part]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("; ");
    let detail = if what.is_empty() {
        "nothing was due".to_string()
    } else if freed > 0 {
        format!("{what}; about {} freed", bytes_words(freed))
    } else {
        what
    };
    let outcome = if removed {
        "removed"
    } else if lifecycle.settled > 0 {
        "changed"
    } else {
        "nothing due"
    };
    conn.execute(
        "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) \
         VALUES (?1, ?2, NULL, NULL, NULL, 'retention sweep', ?3, 'policy', ?4)",
        params![now_iso, actor, outcome, detail],
    )
    .map_err(|e| format!("retention ledger: {e}"))?;
    Ok((freed, conn.last_insert_rowid()))
}

pub fn reclaim_database_conn(conn: &Connection) -> Result<bool, String> {
    let free: i64 = conn
        .query_row("PRAGMA freelist_count", [], |r| r.get(0))
        .map_err(|e| format!("freelist_count: {e}"))?;
    let pages: i64 = conn
        .query_row("PRAGMA page_count", [], |r| r.get(0))
        .map_err(|e| format!("page_count: {e}"))?;
    if free * 4 <= pages {
        return Ok(false);
    }
    conn.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);")
        .map_err(|e| format!("reclaim vacuum: {e}"))?;
    Ok(true)
}

pub fn sweep_retention_conn(
    conn: &mut Connection,
    evidence_root: &Path,
    now_ms: i64,
    actor: &str,
    reclaim: bool,
) -> Result<RetentionSweep, String> {
    let now_iso = iso_from_ms(now_ms);
    let periods = read_retention_periods(conn)?;
    {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("cursor tx: {e}"))?;
        set_service_cursor_tx(&tx, SWEEP_CURSOR, now_ms, &now_iso)?;
        tx.commit().map_err(|e| format!("cursor commit: {e}"))?;
    }
    let lifecycle = sweep_notification_lifecycle_conn(conn, now_ms, NOTIFICATION_SWEEP_BATCH)?;
    let lifecycle_did = lifecycle.settled
        + lifecycle.pings
        + lifecycle.legacy_cleared
        + lifecycle.deferred.families
        > 0;
    let all_forever = periods.evidence.is_none()
        && periods.checkouts.is_none()
        && periods.chat.is_none()
        && periods.notifications.is_none();
    if !lifecycle_did && all_forever {
        return Ok(RetentionSweep {
            at: now_iso,
            counts: Vec::new(),
            freed: 0,
            ledger_id: None,
            lifecycle,
        });
    }

    let plan = retention_plan_conn(conn, evidence_root, now_ms, Some(periods.clone()))?;
    let mut done: HashMap<&'static str, (usize, u64)> = HashMap::from([
        ("evidence", (0, 0)),
        ("checkouts", (0, 0)),
        ("chat", (0, 0)),
        ("notifications", (0, 0)),
    ]);

    if let Some(days) = periods.evidence {
        let before = iso_from_ms(now_ms - days * DAY_MS);
        let date_ymd = &now_iso[..10];
        let finished_r = finished_task_sql("r");
        let sql = format!(
            "SELECT 1 FROM run JOIN task_ref r ON r.id = run.task_ref \
             WHERE run.id = ?1 AND run.finished_at IS NOT NULL AND run.finished_at < ?2 AND {finished_r}"
        );
        let mut still = conn
            .prepare(&sql)
            .map_err(|e| format!("still ev prep: {e}"))?;
        for one in &plan.items.evidence {
            let ok: Option<i64> = still
                .query_row(params![one.run, before], |r| r.get(0))
                .optional()
                .map_err(|e| format!("still ev query: {e}"))?;
            if ok.is_none() {
                continue;
            }
            let dir = evidence_root.join(one.run.to_string());
            if let Some(freed) = empty_evidence_dir(&dir, date_ymd) {
                let entry = done.get_mut("evidence").unwrap();
                entry.0 += 1;
                entry.1 = entry.1.saturating_add(freed);
            }
        }
    }

    if periods.checkouts.is_some() {
        let gone: Vec<CheckoutRecordItem> = plan
            .items
            .checkouts
            .iter()
            .filter(|one| !Path::new(&one.path).exists())
            .cloned()
            .collect();
        for chunk in gone.chunks(RETENTION_TX_BATCH) {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("del checkouts tx: {e}"))?;
            let (c, b) = delete_checkouts_batch_in_tx(&tx, chunk)?;
            tx.commit()
                .map_err(|e| format!("del checkouts commit: {e}"))?;
            let entry = done.get_mut("checkouts").unwrap();
            entry.0 += c;
            entry.1 = entry.1.saturating_add(b);
        }
    }

    if periods.chat.is_some() {
        for chunk in plan.items.chat.chunks(RETENTION_TX_BATCH) {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("del chat tx: {e}"))?;
            let (c, b) = delete_chat_batch_in_tx(&tx, chunk)?;
            tx.commit().map_err(|e| format!("del chat commit: {e}"))?;
            let entry = done.get_mut("chat").unwrap();
            entry.0 += c;
            entry.1 = entry.1.saturating_add(b);
        }
    }

    if periods.notifications.is_some() {
        for chunk in plan.items.notifications.chunks(RETENTION_TX_BATCH) {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("del notif tx: {e}"))?;
            let (c, b) = delete_notifications_batch_in_tx(&tx, chunk)?;
            tx.commit().map_err(|e| format!("del notif commit: {e}"))?;
            let entry = done.get_mut("notifications").unwrap();
            entry.0 += c;
            entry.1 = entry.1.saturating_add(b);
        }
    }

    let counts: Vec<RetentionCount> = plan
        .counts
        .into_iter()
        .map(|mut c| {
            if let Some(&(cnt, b)) = done.get(c.kind.as_str()) {
                c.count = cnt;
                c.bytes = b;
            }
            c
        })
        .collect();

    let (freed, ledger_id) = {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("retention ledger tx: {e}"))?;
        let out = record_retention_ledger_in_tx(&tx, &now_iso, actor, &counts, &lifecycle)?;
        tx.commit()
            .map_err(|e| format!("retention ledger commit: {e}"))?;
        out
    };

    if reclaim {
        let _ = reclaim_database_conn(conn);
    }

    Ok(RetentionSweep {
        at: now_iso,
        counts,
        freed,
        ledger_id: Some(ledger_id),
        lifecycle,
    })
}

pub fn daily_retention_conn(
    conn: &mut Connection,
    evidence_root: &Path,
    now_ms: i64,
    reclaim: bool,
) -> Result<Option<RetentionSweep>, String> {
    let now_iso = iso_from_ms(now_ms);
    let mine = {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("daily retention tx: {e}"))?;
        let last = read_service_cursor(&tx, SWEEP_CURSOR)?;
        if now_ms - last < SWEEP_EVERY_MS {
            false
        } else {
            set_service_cursor_tx(&tx, SWEEP_CURSOR, now_ms, &now_iso)?;
            true
        }
    };
    if !mine {
        return Ok(None);
    }
    sweep_retention_conn(conn, evidence_root, now_ms, "worker", reclaim).map(Some)
}

/// Engine-native daily retention sweep: P2 writes in 100-row batches, blocking pool for disk walks, NO `VACUUM`.
pub async fn daily_retention_engine(
    db: &EngineDb,
    evidence_root: &Path,
    now_ms: i64,
) -> Result<Option<RetentionSweep>, String> {
    let last = db
        .read(Duration::from_secs(5), true, |conn| {
            read_service_cursor(conn, SWEEP_CURSOR)
        })
        .await?;
    if now_ms - last < SWEEP_EVERY_MS {
        return Ok(None);
    }
    let now_iso = iso_from_ms(now_ms);
    let claim_iso = now_iso.clone();
    let claimed = db
        .write_immediate(WritePriority::P2, move |tx| {
            let cur = read_service_cursor(tx, SWEEP_CURSOR)?;
            if now_ms - cur < SWEEP_EVERY_MS {
                return Ok(false);
            }
            set_service_cursor_tx(tx, SWEEP_CURSOR, now_ms, &claim_iso)?;
            Ok(true)
        })
        .await?;
    if !claimed {
        return Ok(None);
    }
    sweep_retention_engine(db, evidence_root, now_ms, "worker")
        .await
        .map(Some)
}

pub async fn sweep_retention_engine(
    db: &EngineDb,
    evidence_root: &Path,
    now_ms: i64,
    actor: &str,
) -> Result<RetentionSweep, String> {
    let now_iso = iso_from_ms(now_ms);
    let periods = db
        .read(Duration::from_secs(5), true, read_retention_periods)
        .await?;
    let cur_iso = now_iso.clone();
    db.write_immediate(WritePriority::P2, move |tx| {
        set_service_cursor_tx(tx, SWEEP_CURSOR, now_ms, &cur_iso)
    })
    .await?;

    let lifecycle =
        sweep_notification_lifecycle_engine(db, now_ms, NOTIFICATION_SWEEP_BATCH).await?;
    let lifecycle_did = lifecycle.settled
        + lifecycle.pings
        + lifecycle.legacy_cleared
        + lifecycle.deferred.families
        > 0;
    let all_forever = periods.evidence.is_none()
        && periods.checkouts.is_none()
        && periods.chat.is_none()
        && periods.notifications.is_none();
    if !lifecycle_did && all_forever {
        return Ok(RetentionSweep {
            at: now_iso,
            counts: Vec::new(),
            freed: 0,
            ledger_id: None,
            lifecycle,
        });
    }

    let ev_root = evidence_root.to_path_buf();
    let p_clone = periods.clone();
    let plan = db
        .read(Duration::from_secs(30), true, move |conn| {
            retention_plan_conn(conn, &ev_root, now_ms, Some(p_clone))
        })
        .await?;

    let mut done: HashMap<&'static str, (usize, u64)> = HashMap::from([
        ("evidence", (0, 0)),
        ("checkouts", (0, 0)),
        ("chat", (0, 0)),
        ("notifications", (0, 0)),
    ]);

    if let Some(days) = periods.evidence {
        let before = iso_from_ms(now_ms - days * DAY_MS);
        let date_ymd = now_iso[..10].to_string();
        let finished_r = finished_task_sql("r");
        for one in &plan.items.evidence {
            let run_id = one.run;
            let bef = before.clone();
            let fin = finished_r.clone();
            let still_ok = db
                .read(Duration::from_secs(5), true, move |conn| {
                    let sql = format!(
                        "SELECT 1 FROM run JOIN task_ref r ON r.id = run.task_ref \
                         WHERE run.id = ?1 AND run.finished_at IS NOT NULL AND run.finished_at < ?2 AND {fin}"
                    );
                    let hit: Option<i64> = conn
                        .query_row(&sql, params![run_id, bef], |r| r.get(0))
                        .optional()
                        .map_err(|e| format!("still ev: {e}"))?;
                    Ok(hit.is_some())
                })
                .await?;
            if !still_ok {
                continue;
            }
            let dir = evidence_root.join(run_id.to_string());
            let d_ymd = date_ymd.clone();
            if let Ok(Some(freed)) =
                tokio::task::spawn_blocking(move || empty_evidence_dir(&dir, &d_ymd)).await
            {
                let entry = done.get_mut("evidence").unwrap();
                entry.0 += 1;
                entry.1 = entry.1.saturating_add(freed);
            }
        }
    }

    if periods.checkouts.is_some() {
        let candidates = plan.items.checkouts.clone();
        let gone = tokio::task::spawn_blocking(move || {
            candidates
                .into_iter()
                .filter(|one| !Path::new(&one.path).exists())
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|e| format!("checkouts exists join: {e}"))?;
        for chunk in gone.chunks(RETENTION_TX_BATCH) {
            let batch = chunk.to_vec();
            let (c, b) = db
                .write_immediate(WritePriority::P2, move |tx| {
                    delete_checkouts_batch_in_tx(tx, &batch)
                })
                .await?;
            let entry = done.get_mut("checkouts").unwrap();
            entry.0 += c;
            entry.1 = entry.1.saturating_add(b);
        }
    }

    if periods.chat.is_some() {
        for chunk in plan.items.chat.chunks(RETENTION_TX_BATCH) {
            let batch = chunk.to_vec();
            let (c, b) = db
                .write_immediate(WritePriority::P2, move |tx| {
                    delete_chat_batch_in_tx(tx, &batch)
                })
                .await?;
            let entry = done.get_mut("chat").unwrap();
            entry.0 += c;
            entry.1 = entry.1.saturating_add(b);
        }
    }

    if periods.notifications.is_some() {
        for chunk in plan.items.notifications.chunks(RETENTION_TX_BATCH) {
            let batch = chunk.to_vec();
            let (c, b) = db
                .write_immediate(WritePriority::P2, move |tx| {
                    delete_notifications_batch_in_tx(tx, &batch)
                })
                .await?;
            let entry = done.get_mut("notifications").unwrap();
            entry.0 += c;
            entry.1 = entry.1.saturating_add(b);
        }
    }

    let counts: Vec<RetentionCount> = plan
        .counts
        .into_iter()
        .map(|mut c| {
            if let Some(&(cnt, b)) = done.get(c.kind.as_str()) {
                c.count = cnt;
                c.bytes = b;
            }
            c
        })
        .collect();

    let counts_for_tx = counts.clone();
    let life_for_tx = lifecycle.clone();
    let iso_for_tx = now_iso.clone();
    let actor_owned = actor.to_string();
    let (freed, ledger_id) = db
        .write_immediate(WritePriority::P2, move |tx| {
            record_retention_ledger_in_tx(
                tx,
                &iso_for_tx,
                &actor_owned,
                &counts_for_tx,
                &life_for_tx,
            )
        })
        .await?;

    Ok(RetentionSweep {
        at: now_iso,
        counts,
        freed,
        ledger_id: Some(ledger_id),
        lifecycle,
    })
}

// ---- Check-history 180-day batched pruning ----------------------------------------------------

fn prune_check_results_in_tx(conn: &Connection, cut: &str, limit: usize) -> Result<usize, String> {
    conn.execute(
        "DELETE FROM check_result WHERE rowid IN (SELECT rowid FROM check_result WHERE recorded_at < ?1 LIMIT ?2)",
        params![cut, limit as i64],
    )
    .map_err(|e| format!("prune check_result: {e}"))
}

fn prune_local_observations_in_tx(
    conn: &Connection,
    cut: &str,
    limit: usize,
) -> Result<usize, String> {
    conn.execute(
        "DELETE FROM local_observation WHERE rowid IN (SELECT rowid FROM local_observation WHERE observed_at < ?1 LIMIT ?2)",
        params![cut, limit as i64],
    )
    .map_err(|e| format!("prune local_observation: {e}"))
}

fn prune_ci_observations_in_tx(
    conn: &Connection,
    cut: &str,
    limit: usize,
) -> Result<usize, String> {
    let a = conn
        .execute(
            "DELETE FROM ci_flaky_observation WHERE rowid IN (SELECT rowid FROM ci_flaky_observation WHERE observed_at < ?1 LIMIT ?2)",
            params![cut, limit as i64],
        )
        .map_err(|e| format!("prune ci_flaky_observation: {e}"))?;
    let b = conn
        .execute(
            "DELETE FROM ci_pairing_rejected WHERE rowid IN (SELECT rowid FROM ci_pairing_rejected WHERE at < ?1 LIMIT ?2)",
            params![cut, limit as i64],
        )
        .map_err(|e| format!("prune ci_pairing_rejected: {e}"))?;
    Ok(a + b)
}

pub fn prune_check_history_conn(
    conn: &mut Connection,
    now_ms: i64,
    batch: usize,
) -> Result<usize, String> {
    let cut = iso_from_ms(now_ms - CHECK_HISTORY_RETAIN_MS);
    let mut total = 0usize;
    for kind in 0..3 {
        loop {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("prune check history tx: {e}"))?;
            let n = match kind {
                0 => prune_check_results_in_tx(&tx, &cut, batch)?,
                1 => prune_local_observations_in_tx(&tx, &cut, batch)?,
                _ => prune_ci_observations_in_tx(&tx, &cut, batch)?,
            };
            tx.commit()
                .map_err(|e| format!("prune check history commit: {e}"))?;
            total += n;
            if n == 0 {
                break;
            }
        }
    }
    Ok(total)
}

pub async fn prune_check_history_engine(
    db: &EngineDb,
    now_ms: i64,
    batch: usize,
) -> Result<usize, String> {
    let cut = iso_from_ms(now_ms - CHECK_HISTORY_RETAIN_MS);
    let mut total = 0usize;
    for kind in 0..3 {
        loop {
            let c = cut.clone();
            let n = db
                .write_immediate(WritePriority::P2, move |tx| match kind {
                    0 => prune_check_results_in_tx(tx, &c, batch),
                    1 => prune_local_observations_in_tx(tx, &c, batch),
                    _ => prune_ci_observations_in_tx(tx, &c, batch),
                })
                .await?;
            total += n;
            if n == 0 {
                break;
            }
        }
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::parse_iso_ms;

    #[test]
    fn check_history_prunes_in_batches_and_keeps_recent() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE check_result (id INTEGER PRIMARY KEY, recorded_at TEXT NOT NULL);
             CREATE TABLE local_observation (id INTEGER PRIMARY KEY, observed_at TEXT NOT NULL);
             CREATE TABLE ci_flaky_observation (id INTEGER PRIMARY KEY, observed_at TEXT NOT NULL);
             CREATE TABLE ci_pairing_rejected (id INTEGER PRIMARY KEY, at TEXT NOT NULL);",
        )
        .unwrap();
        let now_ms = parse_iso_ms("2026-12-01T00:00:00.000Z").unwrap();
        let old = iso_from_ms(now_ms - 200 * DAY_MS);
        let recent = iso_from_ms(now_ms - 10 * DAY_MS);
        for _ in 0..5 {
            conn.execute("INSERT INTO check_result (recorded_at) VALUES (?1)", [&old])
                .unwrap();
        }
        conn.execute(
            "INSERT INTO check_result (recorded_at) VALUES (?1)",
            [&recent],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO local_observation (observed_at) VALUES (?1)",
            [&old],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ci_flaky_observation (observed_at) VALUES (?1)",
            [&old],
        )
        .unwrap();
        conn.execute("INSERT INTO ci_pairing_rejected (at) VALUES (?1)", [&old])
            .unwrap();

        let removed = prune_check_history_conn(&mut conn, now_ms, 2).unwrap();
        assert_eq!(removed, 8);
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM check_result", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, 1);
    }

    #[test]
    fn empty_evidence_dir_leaves_retention_note() {
        let dir = std::env::temp_dir().join(format!("so-ret-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("check.log"), b"hello world").unwrap();
        fs::write(dir.join("sub").join("shot.png"), b"1234567890").unwrap();

        let freed = empty_evidence_dir(&dir, "2026-12-01").unwrap();
        assert_eq!(freed, 21);
        assert!(!dir.join("check.log").exists());
        assert!(!dir.join("sub").exists());
        let note = fs::read_to_string(dir.join(RETENTION_NOTE)).unwrap();
        assert_eq!(note, "Removed by the retention setting on 2026-12-01.\n");

        let _ = fs::remove_dir_all(&dir);
    }
}
