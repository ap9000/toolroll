//! Online SQLite backups & continuous live copies (replacing `src/live-backup-change.ts`,
//! worker threads in `src/live-backup.ts`, and online copy/pass logic in `src/backup.ts`).
//!
//! Uses bundled patched SQLite (>= 3.54.0) with stepped online backup (`Backup::step(250)` +
//! 5 ms pause), 0600 private partial files created before SQLite opens them, atomic rename +
//! fsync, change-marker skip for unchanged DBs, daily full `PRAGMA integrity_check`, and
//! `PRAGMA quick_check` for intermediate copies.

use crate::db::{verify_sqlite_floor, EngineDb, WritePriority};
use crate::ledger::{ledger_checkpoint_conn, CheckpointOutcome};
use rusqlite::backup::Backup;
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;

pub const LIVE_FULL_CHECK_EVERY_MS: i64 = 86_400_000;
pub const LIVE_DAILY_DAYS: i64 = 7;
pub const LIVE_LEASE_MS: i64 = 15 * 60_000;
pub const BACKUP_LEASE_MS: i64 = 3 * 60_000;
pub const QUICK_SUFFIX: &str = ".quick.db";

const LIVE_ONLY_TABLES: &[&str] = &[
    "live_backup",
    "service_lifecycle",
    "latency_timeline",
    "agent_view",
    "run_efficiency",
];

fn liveness_columns(table: &str) -> &'static [&'static str] {
    match table {
        "runner" => &["heartbeat_at"],
        "claim" => &["heartbeat_at", "expires_at"],
        "watch_lease" => &["heartbeat_at", "expires_at"],
        "watch_episode" => &["ticks"],
        "provider_readiness" => &["observed_at"],
        "web_session" => &["last_seen"],
        "backup_lease" => &["holder", "held_until"],
        _ => &[],
    }
}

/// Sorted list of `(table, skipped_columns)` matching `EXACT_TABLES` in `src/live-backup-change.ts`.
const EXACT_TABLES: &[(&str, &[&str])] = &[
    ("chat_message_ref", &[]),
    (
        "chat_runtime",
        &[
            "owner",
            "lease_until",
            "generation",
            "heartbeat",
            "retry_at",
        ],
    ),
    ("notification_delivery", &[]),
    ("push_delivery", &[]),
    ("schema_version", &[]),
    ("service_cursor", &[]),
    ("sqlite_sequence", &[]),
    ("team_read", &[]),
    ("team_request", &[]),
    ("wake", &[]),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LiveCheck {
    Integrity,
    Quick,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveBackupSettings {
    pub enabled: bool,
    pub every_minutes: i64,
    pub keep: i64,
    pub folder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveBackupCopy {
    pub file: String,
    pub sha256: String,
    pub bytes: u64,
    pub schema_version: i64,
    pub made_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveBackupState {
    pub settings: LiveBackupSettings,
    pub latest: Option<LiveBackupCopy>,
    pub tried_at: Option<String>,
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LiveCopyCovered {
    pub file: String,
    pub bytes: u64,
    pub marker: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LiveCopyMemory {
    pub covered: Option<LiveCopyCovered>,
    pub looked_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveCopyEntry {
    pub name: String,
    pub path: String,
    pub day: String,
    pub check: LiveCheck,
    pub made_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineCopyResult {
    pub sha256: String,
    pub bytes: u64,
    pub schema_version: i64,
    pub marker: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSettings {
    pub enabled: bool,
    pub every_hours: i64,
    pub keep: i64,
    pub folder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFileEntry {
    pub name: String,
    pub path: String,
    pub bytes: u64,
}

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn sql_val_to_marker_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => {
            if f.is_finite()
                && f.fract() == 0.0
                && (-9_007_199_254_740_991.0..=9_007_199_254_740_991.0).contains(&f)
            {
                Value::from(f as i64)
            } else {
                serde_json::Number::from_f64(f)
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            }
        }
        ValueRef::Text(b) => Value::String(String::from_utf8_lossy(b).into_owned()),
        ValueRef::Blob(b) => Value::String(base64_encode(b)),
    }
}

/// Compute the deterministic database content change marker in one read transaction.
/// Exact logical parity with `backupMarker` in `src/live-backup-change.ts`.
pub fn backup_marker(conn: &Connection) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut put = |parts: Value| {
        let line = serde_json::to_string(&parts).expect("marker json");
        hash.update(line.as_bytes());
        hash.update(b"\n");
    };

    conn.execute_batch("BEGIN")
        .map_err(|e| format!("marker begin: {e}"))?;
    let res = (|| -> Result<(), String> {
        let user_version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| format!("marker user_version: {e}"))?;
        put(json!(["user_version", user_version]));

        {
            let mut stmt = conn
                .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
                .map_err(|e| format!("marker schema prep: {e}"))?;
            let mut rows = stmt
                .query([])
                .map_err(|e| format!("marker schema query: {e}"))?;
            while let Some(r) = rows.next().map_err(|e| format!("marker schema row: {e}"))? {
                put(Value::Array(vec![
                    Value::String("schema".to_string()),
                    sql_val_to_marker_json(r.get_ref(0).unwrap_or(ValueRef::Null)),
                    sql_val_to_marker_json(r.get_ref(1).unwrap_or(ValueRef::Null)),
                    sql_val_to_marker_json(r.get_ref(2).unwrap_or(ValueRef::Null)),
                    sql_val_to_marker_json(r.get_ref(3).unwrap_or(ValueRef::Null)),
                ]));
            }
        }

        struct ObjRow {
            obj_type: String,
            name: String,
            tbl_name: String,
            sql: Option<String>,
        }
        let objects: Vec<ObjRow> = {
            let mut stmt = conn
                .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name")
                .map_err(|e| format!("marker objects prep: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(ObjRow {
                        obj_type: r.get(0)?,
                        name: r.get(1)?,
                        tbl_name: r.get(2)?,
                        sql: r.get(3)?,
                    })
                })
                .map_err(|e| format!("marker objects query: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("marker objects collect: {e}"))?;
            rows
        };

        let mut owner: HashMap<&str, &str> = HashMap::new();
        let mut tables: HashSet<&str> = HashSet::new();
        for o in &objects {
            owner.insert(o.name.as_str(), o.tbl_name.as_str());
            if o.obj_type == "table" {
                tables.insert(o.name.as_str());
            }
        }
        let exact_set: HashSet<&str> = EXACT_TABLES.iter().map(|(t, _)| *t).collect();

        let table_columns = |table: &str, skip: &[&str]| -> Result<Vec<String>, String> {
            let sql = format!("PRAGMA table_info({})", quote_ident(table));
            let mut stmt = conn
                .prepare(&sql)
                .map_err(|e| format!("marker table_info {table}: {e}"))?;
            let cols = stmt
                .query_map([], |r| r.get::<_, String>(1))
                .map_err(|e| format!("marker table_info query {table}: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("marker table_info collect {table}: {e}"))?;
            Ok(cols
                .into_iter()
                .filter(|c| !skip.contains(&c.as_str()))
                .collect())
        };

        for &(table, skip) in EXACT_TABLES {
            if !tables.contains(table) {
                put(json!(["absent", table]));
                continue;
            }
            let columns = table_columns(table, skip)?;
            put(json!(["rows", table, columns]));
            if columns.is_empty() {
                continue;
            }
            let col_list = columns
                .iter()
                .map(|c| quote_ident(c))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "SELECT {col_list} FROM {} ORDER BY rowid",
                quote_ident(table)
            );
            let mut stmt = conn
                .prepare(&sql)
                .map_err(|e| format!("marker exact prep {table}: {e}"))?;
            let col_count = columns.len();
            let mut rows = stmt
                .query([])
                .map_err(|e| format!("marker exact query {table}: {e}"))?;
            while let Some(r) = rows.next().map_err(|e| format!("marker exact row: {e}"))? {
                let mut arr = Vec::with_capacity(col_count);
                for idx in 0..col_count {
                    arr.push(sql_val_to_marker_json(
                        r.get_ref(idx).unwrap_or(ValueRef::Null),
                    ));
                }
                if table == "sqlite_sequence" {
                    if let Some(seq_name) = arr.first().and_then(|v| v.as_str()) {
                        if LIVE_ONLY_TABLES.contains(&seq_name) {
                            continue;
                        }
                    }
                }
                put(Value::Array(vec![Value::Array(arr)]));
            }
        }

        for one in &objects {
            if one.obj_type != "table"
                || one.name.starts_with("sqlite_")
                || LIVE_ONLY_TABLES.contains(&one.name.as_str())
                || exact_set.contains(one.name.as_str())
            {
                continue;
            }
            let sql_text = one.sql.as_deref().unwrap_or("");
            if is_create_virtual(sql_text) {
                continue;
            }
            let skip = liveness_columns(&one.name);
            let columns = table_columns(&one.name, skip)?;
            let has_rowid = !is_without_rowid(sql_text);
            let mut parts = Vec::with_capacity(2 + columns.len());
            parts.push("count(*)".to_string());
            parts.push(if has_rowid {
                "max(rowid)".to_string()
            } else {
                "NULL".to_string()
            });
            for c in &columns {
                parts.push(format!("total(length({}))", quote_ident(c)));
            }
            let query = format!(
                "SELECT {} FROM {}",
                parts.join(", "),
                quote_ident(&one.name)
            );
            let total_count = parts.len();
            let totals: Vec<Value> = conn
                .query_row(&query, [], |r| {
                    let mut out = Vec::with_capacity(total_count);
                    for idx in 0..total_count {
                        out.push(sql_val_to_marker_json(
                            r.get_ref(idx).unwrap_or(ValueRef::Null),
                        ));
                    }
                    Ok(out)
                })
                .map_err(|e| format!("marker totals {}: {e}", one.name))?;
            put(json!(["table", one.name, columns, totals]));
        }

        // dbstat aggregate if available in bundled SQLite (ignore only if dbstat vtab is absent).
        match conn.prepare(
            "SELECT name, pageno, ncell, payload, unused FROM dbstat WHERE aggregate = TRUE ORDER BY name",
        ) {
            Ok(mut stmt) => {
                let mut rows = stmt
                    .query([])
                    .map_err(|e| format!("marker dbstat query: {e}"))?;
                while let Some(r) = rows.next().map_err(|e| format!("marker dbstat row: {e}"))? {
                    let name: String = r.get(0).map_err(|e| format!("dbstat name: {e}"))?;
                    let table = owner.get(name.as_str()).copied().unwrap_or(name.as_str());
                    if LIVE_ONLY_TABLES.contains(&table) || exact_set.contains(table) {
                        continue;
                    }
                    put(Value::Array(vec![
                        Value::String("tree".to_string()),
                        Value::String(name),
                        sql_val_to_marker_json(r.get_ref(1).unwrap_or(ValueRef::Null)),
                        sql_val_to_marker_json(r.get_ref(2).unwrap_or(ValueRef::Null)),
                        sql_val_to_marker_json(r.get_ref(3).unwrap_or(ValueRef::Null)),
                        sql_val_to_marker_json(r.get_ref(4).unwrap_or(ValueRef::Null)),
                    ]));
                }
            }
            Err(err) => {
                let msg = err.to_string();
                if !msg.contains("no such table: dbstat") {
                    return Err(format!("marker dbstat prep: {msg}"));
                }
            }
        }

        Ok(())
    })();
    let _ = conn.execute_batch("COMMIT");
    res?;
    Ok(hex_lower(&hash.finalize()))
}

fn is_create_virtual(sql: &str) -> bool {
    let trimmed = sql.trim_start();
    let mut parts = trimmed.split_whitespace();
    matches!(
        (parts.next(), parts.next()),
        (Some(a), Some(b)) if a.eq_ignore_ascii_case("CREATE") && b.eq_ignore_ascii_case("VIRTUAL")
    )
}

fn is_without_rowid(sql: &str) -> bool {
    let upper = sql.to_ascii_uppercase();
    if let Some(pos) = upper.find("WITHOUT") {
        let rest = upper[pos + "WITHOUT".len()..].trim_start();
        if rest.starts_with("ROWID") {
            return true;
        }
    }
    false
}

/// Compute change marker on a database file opened read-only with 5 s busy timeout.
pub fn backup_marker_file(source: &Path) -> Result<String, String> {
    let conn = Connection::open_with_flags(
        source,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("open {}: {e}", source.display()))?;
    let _ = conn.busy_timeout(Duration::from_secs(5));
    backup_marker(&conn)
}

/// Normalize a path lexically (matching Node's `path.resolve` without hitting disk).
pub fn resolve_lexical(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(path)
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(s) => out.push(s),
        }
    }
    out
}

/// `sha256(realpath_or_resolve(db_file))[0..8]` matching `databaseTag` in `src/backup.ts`.
pub fn database_tag(database_file: &Path) -> String {
    let resolved = resolve_lexical(database_file);
    let effective = fs::canonicalize(&resolved).unwrap_or(resolved);
    let mut h = Sha256::new();
    h.update(effective.to_string_lossy().as_bytes());
    hex_lower(&h.finalize())[..8].to_string()
}

/// Default `backups/live` folder beside the real database path.
pub fn default_live_folder(database_file: &Path) -> Result<PathBuf, String> {
    let resolved = resolve_lexical(database_file);
    let database = match fs::canonicalize(&resolved) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => resolved,
        Err(e) => return Err(format!("canonicalize {}: {e}", database_file.display())),
    };
    let parent = database
        .parent()
        .ok_or_else(|| "database path has no parent".to_string())?;
    let at = fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
    Ok(at.join("backups").join("live"))
}

pub fn default_backup_folder(database_file: &Path) -> PathBuf {
    database_file
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("backups")
}

/// Validate backup folder is absolute, bounded, and outside every forbidden project/worktree path.
pub fn check_backup_folder(folder: &str, forbidden: &[String]) -> Option<String> {
    let trimmed = folder.trim();
    if !Path::new(trimmed).is_absolute() || trimmed.len() > 500 || trimmed.bytes().any(|b| b < 0x20)
    {
        return Some("The folder is a full path, like /Volumes/Backup/toolroll.".to_string());
    }
    let at = resolve_lexical(Path::new(trimmed));
    let at_str = at.to_string_lossy();
    let inside = |one: &str, parent: &str| {
        one == parent
            || (parent == "/" && one.starts_with('/'))
            || (one.len() > parent.len()
                && one.starts_with(parent)
                && one.as_bytes()[parent.len()] == b'/')
    };
    for one in forbidden {
        let f = resolve_lexical(Path::new(one));
        let f_str = f.to_string_lossy();
        if inside(&at_str, &f_str) || inside(&f_str, &at_str) {
            return Some(
                "Choose a folder outside your projects and build checkouts: agents work there."
                    .to_string(),
            );
        }
    }
    None
}

/// Exact parity with `liveFolderProblem` in `src/live-backup.ts`.
pub fn live_folder_problem(
    folder: &str,
    forbidden: &[String],
    protected_root: Option<&Path>,
) -> Option<String> {
    if let Some(said) = check_backup_folder(folder, forbidden) {
        return Some(said);
    }
    let resolved = resolve_lexical(Path::new(folder));
    if let Some(root) = protected_root {
        let root_res = resolve_lexical(root);
        if !resolved.starts_with(&root_res) {
            return Some(format!(
                "Choose a location inside the protected backup folder {}.",
                root.display()
            ));
        }
    }
    let meta = match fs::symlink_metadata(&resolved) {
        Ok(m) => m,
        Err(_) => return None,
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Some(format!("{folder} isn't a plain folder."));
    }
    let my_uid = unsafe { libc::getuid() };
    if meta.uid() != my_uid {
        return Some(format!("{folder} belongs to another user."));
    }
    if (meta.mode() & 0o022) != 0 {
        return Some(format!("Other users can write to {folder}."));
    }
    let real = match fs::canonicalize(&resolved) {
        Ok(r) => r,
        Err(_) => return Some(format!("{folder} can't be read.")),
    };
    if real != resolved {
        return Some(format!(
            "{folder} goes through a link; choose its real path ({}).",
            real.display()
        ));
    }
    None
}

/// Format UTC timestamp ms as `YYYY-MM-DD-HHMMSS`.
pub fn stamp_of_ms(ms: i64) -> String {
    let iso = iso_from_ms(ms);
    // YYYY-MM-DDTHH:MM:SS.sssZ -> YYYY-MM-DD-HHMMSS
    format!(
        "{}-{}{}{}",
        &iso[0..10],
        &iso[11..13],
        &iso[14..16],
        &iso[17..19]
    )
}

/// Format epoch ms as `YYYY-MM-DDTHH:MM:SS.sssZ`.
pub fn iso_from_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1_000);
    let millis = ms.rem_euclid(1_000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = sod / 3_600;
    let minute = (sod % 3_600) / 60;
    let second = sod % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Parse ISO-8601 UTC string (`YYYY-MM-DDTHH:MM:SS[.sss]Z`) into epoch ms.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let min: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 59 {
        return None;
    }
    let mut millis: i64 = 0;
    let rest = &s[19..];
    if let Some(frac) = rest.strip_prefix('.') {
        let digits: String = frac.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            let mut padded = digits;
            while padded.len() < 3 {
                padded.push('0');
            }
            millis = padded[..3].parse().ok()?;
        }
    }
    let days = days_from_civil(year, month, day);
    Some((days * 86_400 + hour * 3_600 + min * 60 + sec) * 1_000 + millis)
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (y + if m <= 2 { 1 } else { 0 }, m as u32, d as u32)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Parse `live-<tag>-YYYY-MM-DD-HHMMSS[-N][.quick].db` -> `(day, hhmmss, seq, check)`.
fn parse_live_copy_name(name: &str, tag: &str) -> Option<(String, String, u32, LiveCheck)> {
    let prefix = format!("live-{tag}-");
    let rest = name.strip_prefix(&prefix)?;
    let (core, check) = if let Some(c) = rest.strip_suffix(QUICK_SUFFIX) {
        (c, LiveCheck::Quick)
    } else {
        let c = rest.strip_suffix(".db")?;
        (c, LiveCheck::Integrity)
    };
    // core = YYYY-MM-DD-HHMMSS or YYYY-MM-DD-HHMMSS-N
    if core.len() < 17 {
        return None;
    }
    let day = &core[0..10];
    let b = day.as_bytes();
    if b[4] != b'-'
        || b[7] != b'-'
        || !b[0..4].iter().all(u8::is_ascii_digit)
        || !b[5..7].iter().all(u8::is_ascii_digit)
        || !b[8..10].iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    if core.as_bytes()[10] != b'-' {
        return None;
    }
    let hhmmss = &core[11..17];
    if !hhmmss.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let seq = if core.len() == 17 {
        1u32
    } else {
        let suffix = core[17..].strip_prefix('-')?;
        if suffix.is_empty() || !suffix.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        suffix.parse::<u32>().ok()?
    };
    Some((day.to_string(), hhmmss.to_string(), seq, check))
}

fn is_live_partial(name: &str, tag: &str) -> bool {
    let prefix = format!(".live-{tag}-");
    name.starts_with(&prefix) && name.ends_with(".partial")
}

/// List this database's live copies in `folder`, newest first.
pub fn live_copies(folder: &Path, tag: &str) -> Vec<LiveCopyEntry> {
    let Ok(rd) = fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut items: Vec<(String, LiveCopyEntry)> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((day, hhmmss, seq, check)) = parse_live_copy_name(&name, tag) else {
            continue;
        };
        let path = folder.join(&name);
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let made_at = format!(
            "{day}T{}:{}:{}.000Z",
            &hhmmss[0..2],
            &hhmmss[2..4],
            &hhmmss[4..6]
        );
        let order = format!("{day}-{hhmmss}-{seq:06}");
        items.push((
            order,
            LiveCopyEntry {
                name,
                path: path.to_string_lossy().into_owned(),
                day,
                check,
                made_at,
            },
        ));
    }
    items.sort_by(|a, b| b.0.cmp(&a.0));
    items.into_iter().map(|(_, e)| e).collect()
}

pub fn last_full_check_at(folder: &Path, tag: &str) -> Option<String> {
    live_copies(folder, tag)
        .into_iter()
        .find(|one| one.check == LiveCheck::Integrity)
        .map(|one| one.made_at)
}

/// Keep the newest `keep`, the newest of each of the last 7 days, and `protect`; remove the rest + stale partials (> 1 h).
pub fn prune_live_copies(
    folder: &Path,
    tag: &str,
    keep: usize,
    now_ms: i64,
    protect: &[String],
) -> usize {
    let copies = live_copies(folder, tag);
    let mut kept: HashSet<PathBuf> = copies
        .iter()
        .take(keep.max(1))
        .map(|one| PathBuf::from(&one.path))
        .collect();
    let oldest = iso_from_ms(now_ms - (LIVE_DAILY_DAYS - 1) * 86_400_000)[..10].to_string();
    let mut seen_days: HashSet<String> = HashSet::new();
    for one in &copies {
        if one.day >= oldest && seen_days.insert(one.day.clone()) {
            kept.insert(PathBuf::from(&one.path));
        }
    }
    for p in protect {
        kept.insert(resolve_lexical(Path::new(p)));
        kept.insert(PathBuf::from(p));
    }
    let mut removed = 0usize;
    for one in &copies {
        let p = PathBuf::from(&one.path);
        let p_res = resolve_lexical(&p);
        if !kept.contains(&p) && !kept.contains(&p_res) && fs::remove_file(&p).is_ok() {
            removed += 1;
        }
    }
    if let Ok(rd) = fs::read_dir(folder) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !is_live_partial(&name, tag) {
                continue;
            }
            let p = folder.join(&name);
            if let Ok(meta) = fs::symlink_metadata(&p) {
                if meta.is_file() {
                    if let Ok(mtime) = meta.modified() {
                        let mtime_ms = mtime
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_millis() as i64)
                            .unwrap_or(now_ms);
                        if now_ms - mtime_ms > 60 * 60_000 {
                            let _ = fs::remove_file(&p);
                        }
                    }
                }
            }
        }
    }
    removed
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if let Ok(mut f) = File::open("/dev/urandom") {
        let _ = f.read_exact(&mut buf);
    } else {
        let t = now_epoch_ms().to_le_bytes();
        for (i, b) in buf.iter_mut().enumerate() {
            *b = t[i % t.len()] ^ (i as u8).wrapping_mul(31);
        }
    }
    hex_lower(&buf)
}

fn create_private_file_excl(path: &Path) -> Result<(), String> {
    let f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| format!("create private partial {}: {e}", path.display()))?;
    drop(f);
    Ok(())
}

fn fsync_dir(dir: &Path) {
    if let Ok(f) = File::open(dir) {
        let _ = f.sync_all();
    }
}

/// Perform a private, stepped online SQLite backup into `partial`, verify it (`integrity` or `quick`),
/// optionally compute `backup_marker`, hash and fsync it. Does NOT rename `partial`.
pub fn online_copy_checked(
    source: &Path,
    partial: &Path,
    check: LiveCheck,
    compute_marker: bool,
) -> Result<OnlineCopyResult, String> {
    verify_sqlite_floor()?;
    create_private_file_excl(partial)?;
    let cleanup_partial = |p: &Path| {
        let _ = fs::remove_file(p);
    };

    let backup_res = (|| -> Result<OnlineCopyResult, String> {
        {
            let src = Connection::open_with_flags(
                source,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| format!("open source {}: {e}", source.display()))?;
            let _ = src.busy_timeout(Duration::from_secs(5));
            let mut dst = Connection::open_with_flags(
                partial,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| format!("open partial {}: {e}", partial.display()))?;
            let _ = dst.busy_timeout(Duration::from_secs(5));
            let backup = Backup::new(&src, &mut dst).map_err(|e| format!("backup init: {e}"))?;
            backup
                .run_to_completion(250, Duration::from_millis(5), None)
                .map_err(|e| format!("backup step: {e}"))?;
        }
        fs::set_permissions(partial, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod partial: {e}"))?;

        let (schema_version, marker) = {
            let copy = Connection::open_with_flags(
                partial,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| format!("open copy {}: {e}", partial.display()))?;
            let _ = copy.busy_timeout(Duration::from_secs(5));
            copy.execute_batch("PRAGMA journal_mode = DELETE")
                .map_err(|e| format!("journal_mode=DELETE: {e}"))?;
            let pragma = match check {
                LiveCheck::Integrity => "PRAGMA integrity_check",
                LiveCheck::Quick => "PRAGMA quick_check",
            };
            let mut stmt = copy
                .prepare(pragma)
                .map_err(|e| format!("{pragma} prep: {e}"))?;
            let answers: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| format!("{pragma} query: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("{pragma} collect: {e}"))?;
            if answers.len() != 1 || answers[0] != "ok" {
                return Err(match check {
                    LiveCheck::Integrity => "the copy failed SQLite's integrity check".to_string(),
                    LiveCheck::Quick => format!(
                        "the copy failed SQLite's quick check ({})",
                        answers.first().map(|s| s.as_str()).unwrap_or("no answer")
                    ),
                });
            }
            let version: Option<i64> = copy
                .query_row("SELECT version FROM schema_version LIMIT 1", [], |r| {
                    r.get(0)
                })
                .optional()
                .map_err(|e| format!("schema_version read: {e}"))?;
            let Some(sv) = version else {
                return Err("the copy has no settled schema version".to_string());
            };
            if sv < 1 {
                return Err("the copy has no settled schema version".to_string());
            }
            let marker = if compute_marker {
                backup_marker(&copy).ok()
            } else {
                None
            };
            (sv, marker)
        };

        let mut f = File::open(partial).map_err(|e| format!("open partial for hash: {e}"))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = f
                .read(&mut buf)
                .map_err(|e| format!("read partial for hash: {e}"))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        f.sync_all().map_err(|e| format!("fsync partial: {e}"))?;
        let bytes = fs::metadata(partial)
            .map_err(|e| format!("stat partial: {e}"))?
            .len();
        Ok(OnlineCopyResult {
            sha256: hex_lower(&hasher.finalize()),
            bytes,
            schema_version,
            marker,
        })
    })();

    if backup_res.is_err() {
        cleanup_partial(partial);
    }
    backup_res
}

/// Online copy into `target` directly (for `backup.ts onlineCopy` parity).
pub fn online_copy_to(source: &Path, target: &Path) -> Result<(u64, Option<i64>), String> {
    if target.exists() {
        let _ = fs::remove_file(target);
    }
    let res = online_copy_checked(source, target, LiveCheck::Quick, false)?;
    Ok((res.bytes, Some(res.schema_version)))
}

// ---- Live backup SQLite state helpers ---------------------------------------------------------

pub fn read_live_backup_state(conn: &Connection) -> Result<LiveBackupState, String> {
    let row = conn
        .query_row(
            "SELECT enabled, every_minutes, keep, folder, latest_file, latest_sha256, latest_bytes, \
                    latest_schema, latest_at, tried_at, problem \
             FROM live_backup WHERE id = 1",
            [],
            |r| {
                let enabled = r.get::<_, i64>(0)? != 0;
                let every_minutes: i64 = r.get(1)?;
                let keep: i64 = r.get(2)?;
                let folder: Option<String> = r.get(3)?;
                let latest_file: Option<String> = r.get(4)?;
                let latest_sha256: Option<String> = r.get(5)?;
                let latest_bytes: Option<i64> = r.get(6)?;
                let latest_schema: Option<i64> = r.get(7)?;
                let latest_at: Option<String> = r.get(8)?;
                let tried_at: Option<String> = r.get(9)?;
                let problem: Option<String> = r.get(10)?;
                let latest = match (
                    latest_file,
                    latest_sha256,
                    latest_bytes,
                    latest_schema,
                    latest_at,
                ) {
                    (Some(file), Some(sha256), Some(bytes), Some(sv), Some(made_at)) => {
                        Some(LiveBackupCopy {
                            file,
                            sha256,
                            bytes: bytes.max(0) as u64,
                            schema_version: sv,
                            made_at,
                        })
                    }
                    _ => None,
                };
                Ok(LiveBackupState {
                    settings: LiveBackupSettings {
                        enabled,
                        every_minutes,
                        keep,
                        folder,
                    },
                    latest,
                    tried_at,
                    problem,
                })
            },
        )
        .optional()
        .map_err(|e| format!("read live_backup: {e}"))?;
    Ok(row.unwrap_or(LiveBackupState {
        settings: LiveBackupSettings {
            enabled: true,
            every_minutes: 5,
            keep: 24,
            folder: None,
        },
        latest: None,
        tried_at: None,
        problem: None,
    }))
}

fn hold_live_backup_tx(
    conn: &Connection,
    holder: &str,
    now_iso: &str,
    until_iso: &str,
) -> Result<bool, String> {
    conn.execute("INSERT OR IGNORE INTO live_backup (id) VALUES (1)", [])
        .map_err(|e| format!("ensure live_backup row: {e}"))?;
    let changed = conn
        .execute(
            "UPDATE live_backup SET holder = ?1, held_until = ?2 \
             WHERE id = 1 AND (holder IS NULL OR holder = ?1 OR held_until IS NULL OR held_until <= ?3)",
            params![holder, until_iso, now_iso],
        )
        .map_err(|e| format!("hold live_backup: {e}"))?;
    Ok(changed == 1)
}

fn release_live_backup_tx(conn: &Connection, holder: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE live_backup SET holder = NULL, held_until = NULL WHERE id = 1 AND holder = ?1",
        params![holder],
    )
    .map_err(|e| format!("release live_backup: {e}"))?;
    Ok(())
}

fn record_live_backup_ok_tx(
    conn: &Connection,
    copy: &LiveBackupCopy,
    now_iso: &str,
) -> Result<(), String> {
    conn.execute(
        "UPDATE live_backup SET latest_file = ?1, latest_sha256 = ?2, latest_bytes = ?3, \
         latest_schema = ?4, latest_at = ?5, tried_at = ?6, problem = NULL WHERE id = 1",
        params![
            copy.file,
            copy.sha256,
            copy.bytes as i64,
            copy.schema_version,
            copy.made_at,
            now_iso
        ],
    )
    .map_err(|e| format!("record live_backup ok: {e}"))?;
    Ok(())
}

fn note_quick_copy_tx(conn: &Connection, now_iso: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE live_backup SET tried_at = ?1, problem = NULL WHERE id = 1",
        params![now_iso],
    )
    .map_err(|e| format!("note quick copy: {e}"))?;
    Ok(())
}

fn record_live_backup_fail_tx(
    conn: &Connection,
    problem: &str,
    now_iso: &str,
) -> Result<(), String> {
    let truncated: String = problem.chars().take(500).collect();
    conn.execute(
        "UPDATE live_backup SET tried_at = ?1, problem = ?2 WHERE id = 1",
        params![now_iso, truncated],
    )
    .map_err(|e| format!("record live_backup fail: {e}"))?;
    Ok(())
}

fn live_copy_due(state: &LiveBackupState, now_ms: i64, memory: &LiveCopyMemory) -> bool {
    if !state.settings.enabled {
        return false;
    }
    let every = state.settings.every_minutes * 60_000;
    let latest_ms = state
        .latest
        .as_ref()
        .and_then(|c| parse_iso_ms(&c.made_at))
        .unwrap_or(0);
    let tried_ms = state
        .tried_at
        .as_deref()
        .and_then(parse_iso_ms)
        .unwrap_or(0);
    let looked_ms = memory.looked_at.unwrap_or(0);
    let last = latest_ms.max(tried_ms).max(looked_ms);
    now_ms - last >= every
}

fn still_covers(covered: Option<&LiveCopyCovered>, folder: &Path, tag: &str) -> bool {
    let Some(c) = covered else { return false };
    let copies = live_copies(folder, tag);
    if copies.first().map(|e| e.path.as_str()) != Some(c.file.as_str()) {
        return false;
    }
    match fs::symlink_metadata(&c.file) {
        Ok(m) => m.is_file() && m.len() == c.bytes,
        Err(_) => false,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum LivePassOutcome {
    NotDue,
    Unchanged {
        file: String,
    },
    Copied {
        copy: LiveBackupCopy,
        check: LiveCheck,
    },
    Failed {
        problem: String,
    },
}

fn pick_live_target(folder: &Path, tag: &str, stamp: &str, check: LiveCheck) -> (PathBuf, PathBuf) {
    let end = match check {
        LiveCheck::Quick => QUICK_SUFFIX,
        LiveCheck::Integrity => ".db",
    };
    let mut name = format!("live-{tag}-{stamp}{end}");
    let mut n = 2u32;
    while fs::symlink_metadata(folder.join(&name)).is_ok() {
        name = format!("live-{tag}-{stamp}-{n}{end}");
        n += 1;
    }
    let target = folder.join(name);
    let partial = folder.join(format!(".live-{tag}-{stamp}.{}.partial", random_hex(4)));
    (target, partial)
}

/// Run one continuous live-backup pass synchronously on a standalone RW `Connection` (CLI / tests).
pub fn live_backup_pass_conn(
    conn: &mut Connection,
    database_file: &Path,
    holder: &str,
    forbidden: &[String],
    now_ms: i64,
    memory: &mut LiveCopyMemory,
) -> Result<LivePassOutcome, String> {
    let before = read_live_backup_state(conn)?;
    if !live_copy_due(&before, now_ms, memory) {
        return Ok(LivePassOutcome::NotDue);
    }
    let tag = database_tag(database_file);
    let default_folder = default_live_folder(database_file)?;
    let protected_root = default_folder
        .parent()
        .ok_or_else(|| "default live folder has no parent".to_string())?;
    let folder_str = before
        .settings
        .folder
        .clone()
        .unwrap_or_else(|| default_folder.to_string_lossy().into_owned());
    let folder = PathBuf::from(&folder_str);
    let usable = live_folder_problem(&folder_str, forbidden, Some(protected_root)).is_none();
    let last_full = if usable {
        last_full_check_at(&folder, &tag)
    } else {
        None
    };
    let full_due = match last_full.as_deref().and_then(parse_iso_ms) {
        Some(ts) => {
            let age = now_ms - ts;
            !(0..LIVE_FULL_CHECK_EVERY_MS).contains(&age)
        }
        None => true,
    };

    if usable && !full_due && still_covers(memory.covered.as_ref(), &folder, &tag) {
        let covered = memory.covered.clone().unwrap();
        memory.looked_at = Some(now_ms);
        if let Ok(seen) = backup_marker_file(database_file) {
            if seen == covered.marker {
                return Ok(LivePassOutcome::Unchanged { file: covered.file });
            }
        }
    }

    let now_iso = iso_from_ms(now_ms);
    let until_iso = iso_from_ms(now_ms + LIVE_LEASE_MS);
    let leased = {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("live lease tx: {e}"))?;
        let ok = hold_live_backup_tx(&tx, holder, &now_iso, &until_iso)?;
        tx.commit().map_err(|e| format!("live lease commit: {e}"))?;
        ok
    };
    if !leased {
        return Ok(LivePassOutcome::NotDue);
    }

    let outcome = (|| -> Result<LivePassOutcome, String> {
        let state = read_live_backup_state(conn)?;
        let at_str = state
            .settings
            .folder
            .clone()
            .unwrap_or_else(|| default_folder.to_string_lossy().into_owned());
        let at = PathBuf::from(&at_str);

        let fail = |conn: &mut Connection, problem: String| -> Result<LivePassOutcome, String> {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("live fail tx: {e}"))?;
            record_live_backup_fail_tx(&tx, &problem, &iso_from_ms(now_ms))?;
            tx.commit().map_err(|e| format!("live fail commit: {e}"))?;
            Ok(LivePassOutcome::Failed { problem })
        };

        if let Some(problem) = live_folder_problem(&at_str, forbidden, Some(protected_root)) {
            return fail(conn, problem);
        }
        if let Err(err) = fs::create_dir_all(&at) {
            return fail(conn, format!("{at_str} couldn't be made ({err})"));
        }
        let _ = fs::set_permissions(&at, fs::Permissions::from_mode(0o700));
        if let Some(problem) = live_folder_problem(&at_str, forbidden, Some(protected_root)) {
            return fail(conn, problem);
        }

        let full = at != folder || full_due || last_full_check_at(&at, &tag).is_none();
        let check = if full {
            LiveCheck::Integrity
        } else {
            LiveCheck::Quick
        };
        let stamp = stamp_of_ms(now_ms);
        let (target, partial) = pick_live_target(&at, &tag, &stamp, check);
        let made = match online_copy_checked(database_file, &partial, check, true) {
            Ok(m) => m,
            Err(err) => return fail(conn, err),
        };
        if let Err(err) = fs::rename(&partial, &target) {
            let _ = fs::remove_file(&partial);
            return fail(conn, format!("rename backup: {err}"));
        }
        fsync_dir(&at);

        let copy = LiveBackupCopy {
            file: target.to_string_lossy().into_owned(),
            sha256: made.sha256,
            bytes: made.bytes,
            schema_version: made.schema_version,
            made_at: now_iso.clone(),
        };
        {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("live record tx: {e}"))?;
            if check == LiveCheck::Integrity {
                record_live_backup_ok_tx(&tx, &copy, &now_iso)?;
            } else {
                note_quick_copy_tx(&tx, &now_iso)?;
            }
            tx.commit()
                .map_err(|e| format!("live record commit: {e}"))?;
        }

        memory.covered = made.marker.map(|marker| LiveCopyCovered {
            file: copy.file.clone(),
            bytes: copy.bytes,
            marker,
        });
        memory.looked_at = Some(now_ms);

        let latest_after = read_live_backup_state(conn)?.latest.map(|c| c.file);
        let mut protect = vec![copy.file.clone()];
        if let Some(lf) = latest_after {
            protect.push(lf);
        }
        prune_live_copies(
            &at,
            &tag,
            state.settings.keep.max(1) as usize,
            now_ms,
            &protect,
        );
        Ok(LivePassOutcome::Copied { copy, check })
    })();

    if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
        let _ = release_live_backup_tx(&tx, holder);
        let _ = tx.commit();
    }
    outcome
}

/// Async engine-native live backup pass using `EngineDb` (P2 writes, blocking pool for disk/SQLite backup).
pub async fn live_backup_pass_engine(
    db: &EngineDb,
    database_file: &Path,
    holder: &str,
    forbidden: Vec<String>,
    now_ms: i64,
    memory: &Arc<Mutex<LiveCopyMemory>>,
) -> Result<LivePassOutcome, String> {
    let before = db
        .read(Duration::from_secs(5), true, read_live_backup_state)
        .await?;
    let mem_snapshot = memory.lock().map_err(|_| "memory poisoned")?.clone();
    if !live_copy_due(&before, now_ms, &mem_snapshot) {
        return Ok(LivePassOutcome::NotDue);
    }

    let db_path = database_file.to_path_buf();
    let tag = database_tag(&db_path);
    let default_folder = default_live_folder(&db_path)?;
    let protected_root = default_folder
        .parent()
        .ok_or_else(|| "default live folder has no parent".to_string())?
        .to_path_buf();
    let folder_str = before
        .settings
        .folder
        .clone()
        .unwrap_or_else(|| default_folder.to_string_lossy().into_owned());
    let folder = PathBuf::from(&folder_str);
    let usable = live_folder_problem(&folder_str, &forbidden, Some(&protected_root)).is_none();
    let last_full = if usable {
        let f_clone = folder.clone();
        let t_clone = tag.clone();
        tokio::task::spawn_blocking(move || last_full_check_at(&f_clone, &t_clone))
            .await
            .unwrap_or(None)
    } else {
        None
    };
    let full_due = match last_full.as_deref().and_then(parse_iso_ms) {
        Some(ts) => {
            let age = now_ms - ts;
            !(0..LIVE_FULL_CHECK_EVERY_MS).contains(&age)
        }
        None => true,
    };

    if usable && !full_due {
        let covered_opt = mem_snapshot.covered.clone();
        let f_clone = folder.clone();
        let t_clone = tag.clone();
        let covers = tokio::task::spawn_blocking(move || {
            still_covers(covered_opt.as_ref(), &f_clone, &t_clone)
        })
        .await
        .unwrap_or(false);
        if covers {
            let covered = mem_snapshot.covered.unwrap();
            if let Ok(mut g) = memory.lock() {
                g.looked_at = Some(now_ms);
            }
            let src = db_path.clone();
            let marker = tokio::task::spawn_blocking(move || backup_marker_file(&src))
                .await
                .unwrap_or_else(|e| Err(e.to_string()));
            if let Ok(seen) = marker {
                if seen == covered.marker {
                    return Ok(LivePassOutcome::Unchanged { file: covered.file });
                }
            }
        }
    }

    let now_iso = iso_from_ms(now_ms);
    let until_iso = iso_from_ms(now_ms + LIVE_LEASE_MS);
    let holder_owned = holder.to_string();
    let leased = {
        let h = holder_owned.clone();
        let n = now_iso.clone();
        let u = until_iso.clone();
        db.write_immediate(WritePriority::P2, move |tx| {
            hold_live_backup_tx(tx, &h, &n, &u)
        })
        .await?
    };
    if !leased {
        return Ok(LivePassOutcome::NotDue);
    }

    let outcome = async {
        let state = db
            .read(Duration::from_secs(5), true, read_live_backup_state)
            .await?;
        let at_str = state
            .settings
            .folder
            .clone()
            .unwrap_or_else(|| default_folder.to_string_lossy().into_owned());
        let at = PathBuf::from(&at_str);

        let record_fail = |problem: String| {
            let p_clone = problem.clone();
            let ts = iso_from_ms(now_epoch_ms());
            async move {
                let _ = db
                    .write_immediate(WritePriority::P2, move |tx| {
                        record_live_backup_fail_tx(tx, &p_clone, &ts)
                    })
                    .await;
                Ok::<LivePassOutcome, String>(LivePassOutcome::Failed { problem })
            }
        };

        if let Some(problem) = live_folder_problem(&at_str, &forbidden, Some(&protected_root)) {
            return record_fail(problem).await;
        }
        let at_mk = at.clone();
        let mk_res = tokio::task::spawn_blocking(move || {
            fs::create_dir_all(&at_mk)?;
            let _ = fs::set_permissions(&at_mk, fs::Permissions::from_mode(0o700));
            Ok::<(), std::io::Error>(())
        })
        .await
        .map_err(|e| e.to_string())?;
        if let Err(err) = mk_res {
            return record_fail(format!("{at_str} couldn't be made ({err})")).await;
        }
        if let Some(problem) = live_folder_problem(&at_str, &forbidden, Some(&protected_root)) {
            return record_fail(problem).await;
        }

        let at_check = at.clone();
        let tag_check = tag.clone();
        let has_full = tokio::task::spawn_blocking(move || {
            last_full_check_at(&at_check, &tag_check).is_some()
        })
        .await
        .unwrap_or(false);
        let full = at != folder || full_due || !has_full;
        let check = if full {
            LiveCheck::Integrity
        } else {
            LiveCheck::Quick
        };
        let stamp = stamp_of_ms(now_ms);
        let src_copy = db_path.clone();
        let at_copy = at.clone();
        let tag_copy = tag.clone();
        let copied =
            tokio::task::spawn_blocking(move || -> Result<(PathBuf, OnlineCopyResult), String> {
                let (target, partial) = pick_live_target(&at_copy, &tag_copy, &stamp, check);
                let made = online_copy_checked(&src_copy, &partial, check, true)?;
                if let Err(err) = fs::rename(&partial, &target) {
                    let _ = fs::remove_file(&partial);
                    return Err(format!("rename backup: {err}"));
                }
                fsync_dir(&at_copy);
                Ok((target, made))
            })
            .await
            .map_err(|e| format!("copy task join: {e}"))?;

        let (target, made) = match copied {
            Ok(v) => v,
            Err(err) => return record_fail(err).await,
        };
        let copy = LiveBackupCopy {
            file: target.to_string_lossy().into_owned(),
            sha256: made.sha256,
            bytes: made.bytes,
            schema_version: made.schema_version,
            made_at: now_iso.clone(),
        };
        let copy_for_db = copy.clone();
        let finished_iso = iso_from_ms(now_epoch_ms());
        db.write_immediate(WritePriority::P2, move |tx| {
            if check == LiveCheck::Integrity {
                record_live_backup_ok_tx(tx, &copy_for_db, &finished_iso)
            } else {
                note_quick_copy_tx(tx, &finished_iso)
            }
        })
        .await?;

        if let Ok(mut g) = memory.lock() {
            g.covered = made.marker.map(|marker| LiveCopyCovered {
                file: copy.file.clone(),
                bytes: copy.bytes,
                marker,
            });
            g.looked_at = Some(now_ms);
        }

        let latest_after = db
            .read(Duration::from_secs(5), true, read_live_backup_state)
            .await
            .ok()
            .and_then(|s| s.latest.map(|c| c.file));
        let mut protect = vec![copy.file.clone()];
        if let Some(lf) = latest_after {
            protect.push(lf);
        }
        let at_prune = at.clone();
        let tag_prune = tag.clone();
        let keep = state.settings.keep.max(1) as usize;
        let _ = tokio::task::spawn_blocking(move || {
            prune_live_copies(&at_prune, &tag_prune, keep, now_epoch_ms(), &protect);
        })
        .await;
        Ok(LivePassOutcome::Copied { copy, check })
    }
    .await;

    let h_rel = holder_owned;
    let _ = db
        .write_immediate(WritePriority::P2, move |tx| {
            release_live_backup_tx(tx, &h_rel)
        })
        .await;
    outcome
}

/// Collect forbidden backup paths (known projects + worktrees folder) from SQLite.
pub fn forbidden_backup_paths(conn: &Connection, state_dir: &Path) -> Vec<String> {
    let mut set = HashSet::new();
    set.insert(state_dir.join("worktrees").to_string_lossy().into_owned());
    for sql in [
        "SELECT DISTINCT path FROM project WHERE path IS NOT NULL AND path <> ''",
        "SELECT DISTINCT repo FROM task_ref WHERE repo IS NOT NULL AND repo <> ''",
        "SELECT DISTINCT repo FROM worktree WHERE repo IS NOT NULL AND repo <> ''",
    ] {
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for p in rows.flatten() {
                    set.insert(p);
                }
            }
        }
    }
    set.into_iter().collect()
}

/// Background periodic live-backup loop inside `toolroll-engine serve` (replaces `startLiveBackups` in worker).
pub fn spawn_live_backup_loop(
    db: Arc<EngineDb>,
    db_path: PathBuf,
    state_dir: PathBuf,
    mut shutdown: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let holder = format!("engine:{}:{}", std::process::id(), random_hex(4));
        let memory = Arc::new(Mutex::new(LiveCopyMemory::default()));
        // First pass after 30 s, then every 60 s (matching `startLiveBackups`).
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() { return; }
            }
            _ = tokio::time::sleep(Duration::from_secs(30)) => {}
        }
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            if *shutdown.borrow() {
                break;
            }
            let sd = state_dir.clone();
            let forbidden = db
                .read(Duration::from_secs(5), true, move |conn| {
                    Ok(forbidden_backup_paths(conn, &sd))
                })
                .await
                .unwrap_or_default();
            let _ =
                live_backup_pass_engine(&db, &db_path, &holder, forbidden, now_epoch_ms(), &memory)
                    .await;
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() { break; }
                }
                _ = interval.tick() => {}
            }
        }
    })
}

// ---- Scheduled / manual backups (`src/backup.ts`) --------------------------------------------

pub fn read_backup_settings(conn: &Connection) -> Result<BackupSettings, String> {
    let row = conn
        .query_row(
            "SELECT enabled, every_hours, keep, folder FROM backup_settings WHERE id = 1",
            [],
            |r| {
                Ok(BackupSettings {
                    enabled: r.get::<_, i64>(0)? != 0,
                    every_hours: r.get(1)?,
                    keep: r.get(2)?,
                    folder: r.get(3)?,
                })
            },
        )
        .optional()
        .map_err(|e| format!("read backup_setting: {e}"))?;
    Ok(row.unwrap_or(BackupSettings {
        enabled: true,
        every_hours: 24,
        keep: 7,
        folder: None,
    }))
}

fn parse_scheduled_backup_name(name: &str) -> Option<(Option<String>, String)> {
    let rest = name
        .strip_prefix("toolroll-")
        .or_else(|| name.strip_prefix("standing-orders-"))?;
    let core = rest.strip_suffix(".db")?;
    // Either <8-hex>-YYYY-MM-DD-HHMMSS[-N] or YYYY-MM-DD-HHMMSS[-N]
    let (tag, date_part) = if core.len() > 9
        && core.as_bytes()[8] == b'-'
        && core[..8]
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        (Some(core[..8].to_string()), &core[9..])
    } else {
        (None, core)
    };
    if date_part.len() < 17 {
        return None;
    }
    let day = &date_part[0..10];
    let b = day.as_bytes();
    if b[4] != b'-'
        || b[7] != b'-'
        || !b[0..4].iter().all(u8::is_ascii_digit)
        || !b[5..7].iter().all(u8::is_ascii_digit)
        || !b[8..10].iter().all(u8::is_ascii_digit)
        || date_part.as_bytes()[10] != b'-'
    {
        return None;
    }
    let hhmmss = &date_part[11..17];
    if !hhmmss.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let seq = if date_part.len() == 17 {
        1u32
    } else {
        let s = date_part[17..].strip_prefix('-')?;
        if s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        s.parse::<u32>().ok()?
    };
    Some((tag, format!("{day}-{hhmmss}-{seq:06}")))
}

pub fn backup_owner_made(conn: &Connection) -> HashSet<PathBuf> {
    let mut out = HashSet::new();
    if let Ok(mut stmt) =
        conn.prepare("SELECT file FROM backup_run WHERE ok = 1 AND file IS NOT NULL")
    {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
            for f in rows.flatten() {
                out.insert(resolve_lexical(Path::new(&f)));
            }
        }
    }
    out
}

pub fn backup_files(folder: &Path, tag: &str, made: &HashSet<PathBuf>) -> Vec<BackupFileEntry> {
    let Ok(rd) = fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut named: Vec<(String, String)> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((file_tag, order)) = parse_scheduled_backup_name(&name) else {
            continue;
        };
        let owned = match file_tag.as_deref() {
            Some(t) => t == tag,
            None => made.contains(&resolve_lexical(&folder.join(&name))),
        };
        if owned {
            named.push((order, name));
        }
    }
    named.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    let mut out = Vec::new();
    for (_, name) in named {
        let p = folder.join(&name);
        if let Ok(meta) = fs::symlink_metadata(&p) {
            if meta.is_file() {
                out.push(BackupFileEntry {
                    name,
                    path: p.to_string_lossy().into_owned(),
                    bytes: meta.len(),
                });
            }
        }
    }
    out
}

pub fn prune_backups(folder: &Path, keep: usize, tag: &str, made: &HashSet<PathBuf>) -> usize {
    let mut removed = 0usize;
    for one in backup_files(folder, tag, made)
        .into_iter()
        .skip(keep.max(1))
    {
        if fs::remove_file(&one.path).is_ok() {
            removed += 1;
        }
    }
    removed
}

pub fn backup_due_conn(conn: &Connection, now_ms: i64) -> Result<bool, String> {
    let settings = read_backup_settings(conn)?;
    if !settings.enabled {
        return Ok(false);
    }
    let mut stmt = conn
        .prepare("SELECT started_at, finished_at, ok FROM backup_run ORDER BY id DESC LIMIT 50")
        .map_err(|e| format!("backup_due query: {e}"))?;
    let runs: Vec<(String, Option<String>, Option<i64>)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| format!("backup_due map: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("backup_due collect: {e}"))?;
    if let Some((started_at, finished_at, _)) = runs.first() {
        if finished_at.is_none() {
            if let Some(ts) = parse_iso_ms(started_at) {
                if now_ms - ts < 60 * 60_000 {
                    return Ok(false);
                }
            }
        }
    }
    let every = settings.every_hours * 60 * 60_000;
    if let Some((started_at, _, _)) = runs.iter().find(|(_, _, ok)| *ok == Some(1)) {
        if let Some(ts) = parse_iso_ms(started_at) {
            if now_ms - ts < every {
                return Ok(false);
            }
        }
    }
    match runs.first() {
        None => Ok(true),
        Some((started_at, _, _)) => {
            let ts = parse_iso_ms(started_at).unwrap_or(0);
            Ok(now_ms - ts >= every.min(60 * 60_000))
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BackupNowOutcome {
    Ok {
        ok: bool,
        id: i64,
        file: String,
        bytes: u64,
        removed: usize,
        checkpoint: Option<CheckpointOutcome>,
    },
    Err {
        ok: bool,
        id: i64,
        error: String,
    },
}

fn failure_words(err: &str, folder: &Path) -> String {
    let lower = err.to_ascii_lowercase();
    if lower.contains("permission denied") || lower.contains("read-only file system") {
        return format!("Toolroll isn't allowed to write to {}.", folder.display());
    }
    if lower.contains("no space left") || lower.contains("quota") {
        return format!("The disk holding {} is full.", folder.display());
    }
    if lower.contains("not a directory") || lower.contains("file exists") {
        return format!("{} isn't a folder.", folder.display());
    }
    err.to_string()
}

pub fn backup_now_conn(
    conn: &mut Connection,
    database_file: &Path,
    trigger: &str,
    now_ms: i64,
) -> Result<BackupNowOutcome, String> {
    let settings = read_backup_settings(conn)?;
    let folder = settings
        .folder
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| default_backup_folder(database_file));
    let started_iso = iso_from_ms(now_ms);
    let id: i64 = {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("start backup_run tx: {e}"))?;
        tx.execute(
            "INSERT INTO backup_run (started_at, trigger) VALUES (?1, ?2)",
            params![started_iso, trigger],
        )
        .map_err(|e| format!("insert backup_run: {e}"))?;
        let id = tx.last_insert_rowid();
        tx.commit().map_err(|e| format!("commit backup_run: {e}"))?;
        id
    };

    struct BackupAttemptOk {
        file: String,
        bytes: u64,
        schema_version: Option<i64>,
        removed: usize,
        checkpoint: Option<CheckpointOutcome>,
    }
    let attempt = (|| -> Result<BackupAttemptOk, String> {
        fs::create_dir_all(&folder).map_err(|e| format!("{e}"))?;
        let _ = fs::set_permissions(&folder, fs::Permissions::from_mode(0o700));
        let tag = database_tag(database_file);
        let stamp = format!("{tag}-{}", stamp_of_ms(now_ms));
        let mut name = format!("toolroll-{stamp}.db");
        let mut n = 2u32;
        while folder.join(&name).exists() {
            name = format!("toolroll-{stamp}-{n}.db");
            n += 1;
        }
        let checkpoint = match ledger_checkpoint_conn(conn, "system", &started_iso, true, None) {
            Ok(cp) => cp,
            Err(err) => Some(CheckpointOutcome::Problem { problem: err }),
        };
        let partial = folder.join(format!(".{name}.{}.partial", random_hex(4)));
        let made = online_copy_checked(database_file, &partial, LiveCheck::Quick, false)?;
        let file = folder.join(&name);
        if let Err(err) = fs::rename(&partial, &file) {
            let _ = fs::remove_file(&partial);
            return Err(format!("{err}"));
        }
        fsync_dir(&folder);
        let made_set = backup_owner_made(conn);
        let removed = prune_backups(&folder, settings.keep.max(1) as usize, &tag, &made_set);
        Ok(BackupAttemptOk {
            file: file.to_string_lossy().into_owned(),
            bytes: made.bytes,
            schema_version: Some(made.schema_version),
            removed,
            checkpoint,
        })
    })();

    let finished_iso = iso_from_ms(now_ms);
    match attempt {
        Ok(BackupAttemptOk {
            file,
            bytes,
            schema_version,
            removed,
            checkpoint,
        }) => {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("finish backup ok tx: {e}"))?;
            tx.execute(
                "UPDATE backup_run SET finished_at = ?1, ok = 1, file = ?2, bytes = ?3, schema_version = ?4, removed = ?5 WHERE id = ?6",
                params![finished_iso, file, bytes as i64, schema_version, removed as i64, id],
            )
            .map_err(|e| format!("finish backup ok: {e}"))?;
            tx.commit().map_err(|e| format!("commit backup ok: {e}"))?;
            Ok(BackupNowOutcome::Ok {
                ok: true,
                id,
                file,
                bytes,
                removed,
                checkpoint,
            })
        }
        Err(err) => {
            let words = failure_words(&err, &folder);
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("finish backup fail tx: {e}"))?;
            tx.execute(
                "UPDATE backup_run SET finished_at = ?1, ok = 0, error = ?2 WHERE id = ?3",
                params![finished_iso, words, id],
            )
            .map_err(|e| format!("finish backup fail: {e}"))?;
            if trigger == "scheduled" {
                let day = &finished_iso[..10];
                let dedupe_key = format!("backup-failed:{day}");
                let body = format!(
                    "The scheduled backup didn't finish: {}",
                    words.chars().take(200).collect::<String>()
                );
                let _ = tx.execute(
                    "INSERT OR IGNORE INTO notification (dedupe_key, kind, push_class, subject, body, link, created_at, provenance_scope) \
                     VALUES (?1, 'backup-failed', 'attention', 'A backup failed', ?2, '/settings/backups', ?3, 'installation')",
                    params![dedupe_key, body, finished_iso],
                );
            }
            tx.commit()
                .map_err(|e| format!("commit backup fail: {e}"))?;
            Ok(BackupNowOutcome::Err {
                ok: false,
                id,
                error: words,
            })
        }
    }
}

pub fn hold_backup_lease_conn(
    conn: &mut Connection,
    holder: &str,
    now_ms: i64,
    until_ms: i64,
) -> Result<bool, String> {
    let now_iso = iso_from_ms(now_ms);
    let until_iso = iso_from_ms(until_ms);
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("backup lease tx: {e}"))?;
    let changed = tx
        .execute(
            "INSERT INTO backup_lease (id, holder, held_until) VALUES (1, ?1, ?2) \
             ON CONFLICT(id) DO UPDATE SET holder = excluded.holder, held_until = excluded.held_until \
             WHERE backup_lease.holder = excluded.holder OR backup_lease.held_until <= ?3",
            params![holder, until_iso, now_iso],
        )
        .map_err(|e| format!("hold backup_lease: {e}"))?;
    tx.commit()
        .map_err(|e| format!("backup lease commit: {e}"))?;
    Ok(changed == 1)
}

pub fn backup_pass_conn(
    conn: &mut Connection,
    database_file: &Path,
    holder: &str,
    now_ms: i64,
) -> Result<Option<BackupNowOutcome>, String> {
    if !hold_backup_lease_conn(conn, holder, now_ms, now_ms + BACKUP_LEASE_MS)? {
        return Ok(None);
    }
    if !backup_due_conn(conn, now_ms)? {
        return Ok(None);
    }
    backup_now_conn(conn, database_file, "scheduled", now_ms).map(Some)
}

/// Helper for tests / CLI: format map of table sizes etc. (suppresses dead_code warnings on BTreeMap).
pub fn live_check_of(file: &str) -> LiveCheck {
    if file.ends_with(QUICK_SUFFIX) {
        LiveCheck::Quick
    } else {
        LiveCheck::Integrity
    }
}

#[allow(dead_code)]
fn _keep_btreemap(_: BTreeMap<String, String>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "so-rust-backup-{label}-{}-{}",
            std::process::id(),
            random_hex(4)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_db(path: &Path) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
            CREATE TABLE schema_version (version INTEGER NOT NULL);
            INSERT INTO schema_version VALUES (207);
            CREATE TABLE action_ledger (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                at TEXT NOT NULL, actor TEXT NOT NULL, repo TEXT, task_id TEXT,
                run_id INTEGER, action TEXT NOT NULL, outcome TEXT NOT NULL, source TEXT NOT NULL, detail TEXT
            );
            CREATE TABLE ledger_seal (id INTEGER PRIMARY KEY, prev TEXT NOT NULL, hash TEXT NOT NULL);
            CREATE TABLE ledger_checkpoint (id INTEGER PRIMARY KEY AUTOINCREMENT, through INTEGER NOT NULL, hash TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL);
            CREATE TABLE live_backup (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER NOT NULL DEFAULT 1,
                every_minutes INTEGER NOT NULL DEFAULT 5,
                keep INTEGER NOT NULL DEFAULT 24,
                folder TEXT,
                latest_file TEXT, latest_sha256 TEXT, latest_bytes INTEGER, latest_schema INTEGER, latest_at TEXT,
                tried_at TEXT, problem TEXT, holder TEXT, held_until TEXT
            );
            INSERT INTO live_backup (id) VALUES (1);
            CREATE TABLE backup_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER NOT NULL DEFAULT 1,
                every_hours INTEGER NOT NULL DEFAULT 24,
                keep INTEGER NOT NULL DEFAULT 7,
                folder TEXT
            );
            INSERT INTO backup_settings (id) VALUES (1);
            CREATE TABLE backup_run (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                started_at TEXT NOT NULL, finished_at TEXT, trigger TEXT NOT NULL,
                ok INTEGER, file TEXT, bytes INTEGER, schema_version INTEGER, removed INTEGER, error TEXT
            );
            CREATE TABLE backup_lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, held_until TEXT NOT NULL);
            CREATE TABLE notification (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dedupe_key TEXT UNIQUE, kind TEXT NOT NULL, push_class TEXT,
                subject TEXT NOT NULL, body TEXT NOT NULL, link TEXT, created_at TEXT NOT NULL
            );
            CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL);",
        )
        .unwrap();
        conn
    }

    #[test]
    fn live_backup_copies_skips_unchanged_and_recopies_on_change() {
        let dir = temp_dir("live");
        let db_file = dir.join("orders.db");
        let mut conn = make_db(&db_file);
        conn.execute("INSERT INTO task (id, title) VALUES ('t-1', 'hello')", [])
            .unwrap();

        let mut mem = LiveCopyMemory::default();
        let t0 = parse_iso_ms("2026-11-01T10:00:00.000Z").unwrap();

        // First due pass: full integrity check copy.
        let r1 = live_backup_pass_conn(&mut conn, &db_file, "h1", &[], t0, &mut mem).unwrap();
        let LivePassOutcome::Copied {
            copy: c1,
            check: ck1,
        } = r1
        else {
            panic!("expected Copied, got {r1:?}");
        };
        assert_eq!(ck1, LiveCheck::Integrity);
        assert!(Path::new(&c1.file).exists());
        assert!(!c1.file.ends_with(QUICK_SUFFIX));
        assert!(mem.covered.is_some());

        // 6 minutes later, unchanged: skipped!
        let t1 = t0 + 6 * 60_000;
        let r2 = live_backup_pass_conn(&mut conn, &db_file, "h1", &[], t1, &mut mem).unwrap();
        assert!(
            matches!(r2, LivePassOutcome::Unchanged { .. }),
            "got {r2:?}"
        );

        // Modify task table, 6 minutes later: quick copy!
        conn.execute("INSERT INTO task (id, title) VALUES ('t-2', 'world!')", [])
            .unwrap();
        let t2 = t1 + 6 * 60_000;
        let r3 = live_backup_pass_conn(&mut conn, &db_file, "h1", &[], t2, &mut mem).unwrap();
        let LivePassOutcome::Copied {
            copy: c3,
            check: ck3,
        } = r3
        else {
            panic!("expected quick Copied, got {r3:?}");
        };
        assert_eq!(ck3, LiveCheck::Quick);
        assert!(c3.file.ends_with(QUICK_SUFFIX));

        // 25 hours later, unchanged: daily full integrity copy forced!
        let t3 = t0 + 25 * 3_600_000;
        let r4 = live_backup_pass_conn(&mut conn, &db_file, "h1", &[], t3, &mut mem).unwrap();
        let LivePassOutcome::Copied { check: ck4, .. } = r4 else {
            panic!("expected daily full Copied, got {r4:?}");
        };
        assert_eq!(ck4, LiveCheck::Integrity);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scheduled_backup_creates_verifies_and_prunes() {
        let dir = temp_dir("sched");
        let db_file = dir.join("orders.db");
        let mut conn = make_db(&db_file);
        conn.execute("UPDATE backup_settings SET keep = 2 WHERE id = 1", [])
            .unwrap();
        let t0 = parse_iso_ms("2026-11-01T10:00:00.000Z").unwrap();

        let b1 = backup_now_conn(&mut conn, &db_file, "manual", t0).unwrap();
        assert!(matches!(
            b1,
            BackupNowOutcome::Ok {
                ok: true,
                removed: 0,
                ..
            }
        ));
        let b2 = backup_now_conn(&mut conn, &db_file, "manual", t0 + 60_000).unwrap();
        assert!(matches!(
            b2,
            BackupNowOutcome::Ok {
                ok: true,
                removed: 0,
                ..
            }
        ));
        let b3 = backup_now_conn(&mut conn, &db_file, "manual", t0 + 120_000).unwrap();
        assert!(matches!(
            b3,
            BackupNowOutcome::Ok {
                ok: true,
                removed: 1,
                ..
            }
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
