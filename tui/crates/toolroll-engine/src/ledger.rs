//! Action ledger hash chain (v103): sealing, full/incremental verification,
//! external checkpoint matching, and automatic/manual checkpoint recording.
//!
//! Byte-for-byte parity with `src/ledger-chain.ts`:
//!   hash = sha256(prev + "\n" + JSON.stringify([id, at, actor, repo, task_id, run_id, action, outcome, source, detail]))

use crate::db::{EngineDb, WritePriority};
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// Largest integer JavaScript can represent safely (`Number.MAX_SAFE_INTEGER`).
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
pub const SEAL_PAGE_SIZE: usize = 1_000;

const LEDGER_GENESIS_SEED: &str = "standing-orders/action-ledger/v103";

/// Genesis fingerprint: `sha256("standing-orders/action-ledger/v103")` (lowercase hex).
pub fn ledger_genesis() -> String {
    let mut h = Sha256::new();
    h.update(LEDGER_GENESIS_SEED.as_bytes());
    hex_lower(&h.finalize())
}

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

const SEALED_SELECT_COLS: &str = "\
CASE WHEN typeof(id) = 'integer' AND id NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(id AS TEXT) ELSE id END AS id, \
at, actor, repo, task_id, \
CASE WHEN typeof(run_id) = 'integer' AND run_id NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(run_id AS TEXT) ELSE run_id END AS run_id, \
action, outcome, source, detail";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LedgerProblem {
    pub id: Option<i64>,
    pub what: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LedgerChainReport {
    pub ok: bool,
    pub entries: i64,
    pub through: Option<i64>,
    pub head: String,
    pub unsealed: i64,
    pub checkpoints: i64,
    pub problem: Option<LedgerProblem>,
    pub checked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedHead {
    pub through: i64,
    pub head: String,
    pub entries: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CheckpointHead {
    pub through: i64,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum CheckpointOutcome {
    Head(CheckpointHead),
    Problem { problem: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OutsideCheckpointMatch {
    pub ok: bool,
    pub what: String,
}

fn value_ref_to_json(v: ValueRef<'_>) -> Result<Value, String> {
    Ok(match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(Value::Number)
            // Non-finite floats (Infinity/-Infinity/NaN) are never written by Toolroll; represent as
            // non-null sentinel so `row_problem` rejects them instead of treating them as SQL NULL.
            .unwrap_or_else(|| Value::Array(vec![Value::String("__nonfinite__".to_string())])),
        ValueRef::Text(bytes) => {
            let s = std::str::from_utf8(bytes).map_err(|e| format!("non-utf8 ledger text: {e}"))?;
            Value::String(s.to_string())
        }
        // Blobs are never written by Toolroll; represent as non-null sentinel so `row_problem` rejects them.
        ValueRef::Blob(_) => Value::Array(vec![Value::String("__blob__".to_string())]),
    })
}

fn read_sealed_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Vec<Value>> {
    let mut vals = Vec::with_capacity(10);
    for idx in 0..10 {
        let v = value_ref_to_json(row.get_ref(idx)?).unwrap_or(Value::Null);
        vals.push(v);
    }
    Ok(vals)
}

/// Compute `sha256(prev + "\n" + JSON.stringify(fields))` matching `entryHash` in `src/ledger-chain.ts`.
pub fn entry_hash_fields(prev: &str, fields: &[Value]) -> String {
    let json = serde_json::to_string(fields).expect("serialize ledger fields");
    let mut h = Sha256::new();
    h.update(prev.as_bytes());
    h.update(b"\n");
    h.update(json.as_bytes());
    hex_lower(&h.finalize())
}

/// Validate a 10-element sealed row matches exact ledger column types.
fn row_problem(fields: &[Value]) -> Option<String> {
    let is_safe_int = |v: &Value| -> bool {
        v.as_i64()
            .is_some_and(|n| (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&n))
    };
    if !is_safe_int(&fields[0]) {
        return Some("a number the ledger never writes".to_string());
    }
    if !fields[5].is_null() && !is_safe_int(&fields[5]) {
        return Some("a run number the ledger never writes".to_string());
    }
    const REQUIRED_TEXT: &[(usize, &str)] = &[
        (1, "at"),
        (2, "actor"),
        (6, "action"),
        (7, "outcome"),
        (8, "source"),
    ];
    for &(idx, name) in REQUIRED_TEXT {
        if !fields[idx].is_string() {
            return Some(format!("a {name} the ledger never writes"));
        }
    }
    const OPTIONAL_TEXT: &[(usize, &str)] = &[(3, "repo"), (4, "task_id"), (9, "detail")];
    for &(idx, name) in OPTIONAL_TEXT {
        if !fields[idx].is_null() && !fields[idx].is_string() {
            return Some(format!("a {name} the ledger never writes"));
        }
    }
    None
}

/// Check if every in-range ledger entry is already sealed (read-only, zero write lock).
pub fn ledger_is_sealed(conn: &Connection) -> Result<bool, String> {
    let (entry_max, seal_max): (Option<i64>, Option<i64>) = conn
        .query_row(
            "SELECT \
               (SELECT MAX(id) FROM action_ledger WHERE id BETWEEN 1 AND 9007199254740991), \
               (SELECT MAX(id) FROM ledger_seal WHERE id BETWEEN 1 AND 9007199254740991)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| format!("ledger_is_sealed: {e}"))?;
    Ok(entry_max.is_none() || (seal_max.is_some() && seal_max.unwrap() >= entry_max.unwrap()))
}

/// Seal up to `max_rows` (or all if `None`) unsealed entries inside the caller's open transaction.
pub fn seal_ledger_in_tx(conn: &Connection, max_rows: Option<usize>) -> Result<usize, String> {
    let last: Option<(i64, String)> = conn
        .query_row(
            "SELECT id, hash FROM ledger_seal WHERE id BETWEEN 1 AND 9007199254740991 ORDER BY id DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("seal last: {e}"))?;
    let mut prev_id = last.as_ref().map(|(id, _)| *id).unwrap_or(0);
    let mut prev = last.map(|(_, h)| h).unwrap_or_else(ledger_genesis);
    let mut sealed = 0usize;

    let mut insert = conn
        .prepare_cached("INSERT INTO ledger_seal (id, prev, hash) VALUES (?1, ?2, ?3)")
        .map_err(|e| format!("seal insert prep: {e}"))?;
    let select_sql = format!(
        "SELECT {SEALED_SELECT_COLS} FROM action_ledger WHERE id > ?1 AND id <= {MAX_SAFE_INTEGER} ORDER BY id LIMIT ?2"
    );
    let mut next = conn
        .prepare_cached(&select_sql)
        .map_err(|e| format!("seal select prep: {e}"))?;

    loop {
        let batch_limit = match max_rows {
            Some(cap) if sealed >= cap => return Ok(sealed),
            Some(cap) => (cap - sealed).min(SEAL_PAGE_SIZE),
            None => SEAL_PAGE_SIZE,
        };
        let rows: Vec<Vec<Value>> = next
            .query_map(params![prev_id, batch_limit as i64], read_sealed_row)
            .map_err(|e| format!("seal query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("seal row: {e}"))?;
        if rows.is_empty() {
            return Ok(sealed);
        }
        for fields in rows {
            let id = fields[0]
                .as_i64()
                .ok_or_else(|| "ledger entry id is not a safe integer".to_string())?;
            let hash = entry_hash_fields(&prev, &fields);
            insert
                .execute(params![id, prev, hash])
                .map_err(|e| format!("seal insert #{id}: {e}"))?;
            prev = hash;
            prev_id = id;
            sealed += 1;
        }
    }
}

/// Seal all unsealed entries on a standalone `Connection` using `BEGIN IMMEDIATE`.
/// Checks read-only first so no write lock is acquired when already sealed.
pub fn seal_ledger_conn(conn: &mut Connection) -> Result<usize, rusqlite::Error> {
    if ledger_is_sealed(conn).unwrap_or(false) {
        return Ok(0);
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let count = seal_ledger_in_tx(&tx, None).map_err(|msg| {
        rusqlite::Error::FromSqlConversionFailure(
            0,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::other(msg)),
        )
    })?;
    tx.commit()?;
    Ok(count)
}

/// Seal all unsealed entries on `EngineDb` in bounded P2 batches (1000 rows per transaction).
pub async fn seal_ledger_engine(db: &EngineDb) -> Result<usize, String> {
    let sealed = db
        .read(Duration::from_secs(5), true, ledger_is_sealed)
        .await?;
    if sealed {
        return Ok(0);
    }
    let mut total = 0usize;
    loop {
        let batch = db
            .write_immediate(WritePriority::P2, |tx| {
                seal_ledger_in_tx(tx, Some(SEAL_PAGE_SIZE))
            })
            .await?;
        total += batch;
        if batch < SEAL_PAGE_SIZE {
            return Ok(total);
        }
    }
}

fn fetch_row_page(conn: &Connection, after: i64) -> Result<Vec<(i64, Vec<Value>)>, String> {
    let sql = format!(
        "SELECT {SEALED_SELECT_COLS} FROM action_ledger WHERE id > ?1 AND id <= {MAX_SAFE_INTEGER} ORDER BY id LIMIT {SEAL_PAGE_SIZE}"
    );
    let mut stmt = conn
        .prepare_cached(&sql)
        .map_err(|e| format!("verify rows prep: {e}"))?;
    let rows = stmt
        .query_map([after], |r| {
            let fields = read_sealed_row(r)?;
            let id = fields[0].as_i64().unwrap_or(0);
            Ok((id, fields))
        })
        .map_err(|e| format!("verify rows query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("verify rows collect: {e}"))?;
    Ok(rows)
}

fn fetch_seal_page(conn: &Connection, after: i64) -> Result<Vec<(i64, String, String)>, String> {
    let sql = format!(
        "SELECT id, prev, hash FROM ledger_seal WHERE id > ?1 AND id <= {MAX_SAFE_INTEGER} ORDER BY id LIMIT {SEAL_PAGE_SIZE}"
    );
    let mut stmt = conn
        .prepare_cached(&sql)
        .map_err(|e| format!("verify seals prep: {e}"))?;
    let rows = stmt
        .query_map([after], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| format!("verify seals query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("verify seals collect: {e}"))?;
    Ok(rows)
}

/// Walk and verify the ledger chain on `conn` (caller should run inside a read transaction for snapshot consistency).
pub fn verify_ledger_chain_conn(
    conn: &Connection,
    from: Option<&VerifiedHead>,
    checked_at: Option<String>,
) -> Result<LedgerChainReport, String> {
    let mut prev = from.map(|h| h.head.clone()).unwrap_or_else(ledger_genesis);
    let mut entries = from.map(|h| h.entries).unwrap_or(0);
    let mut through = from.map(|h| h.through);
    let mut kept: i64 = 0;

    let make_report = |entries: i64,
                       through: Option<i64>,
                       head: String,
                       kept: i64,
                       checked_at: Option<String>,
                       problem: Option<LedgerProblem>,
                       unsealed: i64|
     -> LedgerChainReport {
        LedgerChainReport {
            ok: problem.is_none(),
            entries,
            through,
            head,
            unsealed,
            checkpoints: kept,
            problem,
            checked_at,
        }
    };

    if let Some(outside_id) = conn
        .query_row(
            "SELECT CAST(id AS TEXT) FROM action_ledger WHERE id < 1 OR id > 9007199254740991 LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("outside action_ledger: {e}"))?
    {
        return Ok(make_report(
            entries,
            through,
            prev,
            kept,
            checked_at,
            Some(LedgerProblem {
                id: None,
                what: format!("entry #{outside_id} was added outside the sealed history"),
            }),
            0,
        ));
    }

    if let Some(strayed_id) = conn
        .query_row(
            "SELECT CAST(id AS TEXT) FROM ledger_seal WHERE id < 1 OR id > 9007199254740991 LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("outside ledger_seal: {e}"))?
    {
        return Ok(make_report(
            entries,
            through,
            prev,
            kept,
            checked_at,
            Some(LedgerProblem {
                id: None,
                what: format!("a seal for entry #{strayed_id} was added outside the chain"),
            }),
            0,
        ));
    }

    if let Some(astray) = conn
        .query_row(
            "SELECT CAST(through AS TEXT) FROM ledger_checkpoint WHERE typeof(through) <> 'integer' OR through < 1 OR through > 9007199254740991 LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("outside ledger_checkpoint: {e}"))?
    {
        return Ok(make_report(
            entries,
            through,
            prev,
            kept,
            checked_at,
            Some(LedgerProblem {
                id: None,
                what: format!("a checkpoint names entry #{astray}, outside the chain"),
            }),
            0,
        ));
    }

    let checkpoints: Vec<(i64, String)> = {
        let mut stmt = conn
            .prepare("SELECT through, hash FROM ledger_checkpoint ORDER BY id")
            .map_err(|e| format!("load checkpoints: {e}"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| format!("query checkpoints: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("collect checkpoints: {e}"))?;
        rows
    };
    kept = checkpoints.len() as i64;

    if let Some(f) = from {
        let still: Option<String> = conn
            .query_row(
                "SELECT hash FROM ledger_seal WHERE id = ?1",
                [f.through],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("verify from head: {e}"))?;
        if still.as_deref() != Some(f.head.as_str()) {
            return Ok(make_report(
                entries,
                through,
                prev,
                kept,
                checked_at,
                Some(LedgerProblem {
                    id: Some(f.through),
                    what: format!(
                        "the chain was rewritten since it was last checked (entry #{} changed)",
                        f.through
                    ),
                }),
                0,
            ));
        }
    }

    let wanted: HashSet<i64> = checkpoints.iter().map(|(t, _)| *t).collect();
    let mut reached: HashMap<i64, String> = HashMap::new();

    let start_after = from.map(|h| h.through).unwrap_or(0);
    let mut row_after = start_after;
    let mut row_page = fetch_row_page(conn, row_after)?;
    let mut row_idx = 0usize;
    let mut row_done = row_page.is_empty();

    let mut seal_after = start_after;
    loop {
        let seals = fetch_seal_page(conn, seal_after)?;
        if seals.is_empty() {
            break;
        }
        let seal_len = seals.len();
        for (id, seal_prev, seal_hash) in seals {
            seal_after = id;
            if row_idx >= row_page.len() && !row_done {
                if row_page.len() < SEAL_PAGE_SIZE {
                    row_done = true;
                } else {
                    row_page = fetch_row_page(conn, row_after)?;
                    row_idx = 0;
                    if row_page.is_empty() {
                        row_done = true;
                    }
                }
            }
            if row_done || row_idx >= row_page.len() || row_page[row_idx].0 > id {
                return Ok(make_report(
                    entries,
                    through,
                    prev,
                    kept,
                    checked_at,
                    Some(LedgerProblem {
                        id: Some(id),
                        what: format!("entry #{id} was removed after it was sealed"),
                    }),
                    0,
                ));
            }
            let (entry_id, ref entry_fields) = row_page[row_idx];
            if entry_id < id {
                return Ok(make_report(
                    entries,
                    through,
                    prev,
                    kept,
                    checked_at,
                    Some(LedgerProblem {
                        id: Some(entry_id),
                        what: format!("entry #{entry_id} was added inside the sealed history"),
                    }),
                    0,
                ));
            }
            if let Some(odd) = row_problem(entry_fields) {
                return Ok(make_report(
                    entries,
                    through,
                    prev,
                    kept,
                    checked_at,
                    Some(LedgerProblem {
                        id: Some(id),
                        what: format!("entry #{id} holds {odd}"),
                    }),
                    0,
                ));
            }
            if seal_prev != prev {
                return Ok(make_report(
                    entries,
                    through,
                    prev,
                    kept,
                    checked_at,
                    Some(LedgerProblem {
                        id: Some(id),
                        what: format!("entry #{id} doesn't follow the entry before it"),
                    }),
                    0,
                ));
            }
            let hash = entry_hash_fields(&prev, entry_fields);
            if hash != seal_hash {
                return Ok(make_report(
                    entries,
                    through,
                    prev,
                    kept,
                    checked_at,
                    Some(LedgerProblem {
                        id: Some(id),
                        what: format!("entry #{id} was changed after it was sealed"),
                    }),
                    0,
                ));
            }
            prev = hash.clone();
            through = Some(id);
            if wanted.contains(&id) {
                reached.insert(id, hash);
            }
            entries += 1;
            row_after = entry_id;
            row_idx += 1;
        }
        if seal_len < SEAL_PAGE_SIZE {
            break;
        }
    }

    for (cp_through, cp_hash) in &checkpoints {
        let walked = if let Some(h) = reached.get(cp_through) {
            Some(h.clone())
        } else if from.is_some_and(|f| *cp_through <= f.through) {
            conn.query_row(
                "SELECT hash FROM ledger_seal WHERE id = ?1",
                [*cp_through],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| format!("checkpoint lookup #{cp_through}: {e}"))?
        } else {
            None
        };
        if walked.as_deref() != Some(cp_hash.as_str()) {
            return Ok(make_report(
                entries,
                through,
                prev,
                kept,
                checked_at,
                Some(LedgerProblem {
                    id: Some(*cp_through),
                    what: format!(
                        "the chain no longer matches the checkpoint at entry #{cp_through}"
                    ),
                }),
                0,
            ));
        }
    }

    // Count remaining unsealed rows past the last walked seal.
    let mut unsealed: i64 = 0;
    if !row_done {
        if row_idx < row_page.len() {
            unsealed += (row_page.len() - row_idx) as i64;
            row_after = row_page.last().map(|(id, _)| *id).unwrap_or(row_after);
        }
        if row_page.len() == SEAL_PAGE_SIZE {
            let extra: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM action_ledger WHERE id > ?1 AND id <= 9007199254740991",
                    [row_after],
                    |r| r.get(0),
                )
                .map_err(|e| format!("count unsealed: {e}"))?;
            unsealed += extra;
        }
    }

    Ok(make_report(
        entries, through, prev, kept, checked_at, None, unsealed,
    ))
}

/// Check whether a `<through>:<64-hex>` checkpoint copied off the machine matches `ledger_seal`.
pub fn matches_outside_checkpoint_conn(
    conn: &Connection,
    checkpoint: &str,
) -> Result<OutsideCheckpointMatch, String> {
    let trimmed = checkpoint.trim();
    let bad = OutsideCheckpointMatch {
        ok: false,
        what: "A checkpoint looks like 1234:<64 hex characters>.".to_string(),
    };
    let Some((num_str, hash)) = trimmed.split_once(':') else {
        return Ok(bad);
    };
    if num_str.is_empty()
        || !num_str.bytes().all(|b| b.is_ascii_digit())
        || hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Ok(bad);
    }
    let Ok(through) = num_str.parse::<i64>() else {
        return Ok(bad);
    };
    if !(0..=MAX_SAFE_INTEGER).contains(&through) {
        return Ok(bad);
    }
    let seal: Option<String> = conn
        .query_row(
            "SELECT hash FROM ledger_seal WHERE id = ?1",
            [through],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("matches_outside_checkpoint query: {e}"))?;
    match seal {
        None => Ok(OutsideCheckpointMatch {
            ok: false,
            what: format!("The chain has no sealed entry #{num_str}."),
        }),
        Some(h) if h == hash => Ok(OutsideCheckpointMatch {
            ok: true,
            what: format!("The chain still matches the checkpoint at entry #{num_str}."),
        }),
        Some(_) => Ok(OutsideCheckpointMatch {
            ok: false,
            what: format!(
                "The chain does NOT match the checkpoint at entry #{num_str}: history up to it was rewritten."
            ),
        }),
    }
}

/// Record a ledger checkpoint (automatic or manual), matching `Store.ledgerCheckpoint`.
pub fn ledger_checkpoint_conn(
    conn: &mut Connection,
    by: &str,
    at_iso: &str,
    automatic: bool,
    automatic_head: Option<&CheckpointHead>,
) -> Result<Option<CheckpointOutcome>, String> {
    let _ = seal_ledger_conn(conn);
    let report = {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(|e| format!("checkpoint read tx: {e}"))?;
        let r = verify_ledger_chain_conn(&tx, None, Some(at_iso.to_string()))?;
        let _ = tx.commit();
        r
    };
    if !report.ok {
        return Ok(Some(CheckpointOutcome::Problem {
            problem: report
                .problem
                .map(|p| p.what)
                .unwrap_or_else(|| "the chain doesn't verify".to_string()),
        }));
    }
    if automatic {
        let head = match automatic_head {
            Some(h) => h.clone(),
            None => match report.through {
                Some(t) => CheckpointHead {
                    through: t,
                    hash: report.head.clone(),
                },
                None => return Ok(None),
            },
        };
        if report.through.is_none_or(|t| head.through > t) {
            return Ok(None);
        }
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("checkpoint write tx: {e}"))?;
        let sealed_hash: Option<String> = tx
            .query_row(
                "SELECT hash FROM ledger_seal WHERE id = ?1",
                [head.through],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("checkpoint seal check: {e}"))?;
        if sealed_hash.as_deref() != Some(head.hash.as_str()) {
            return Ok(Some(CheckpointOutcome::Problem {
                problem: format!(
                    "entry #{} isn't sealed as {}",
                    head.through,
                    &head.hash[..head.hash.len().min(12)]
                ),
            }));
        }
        let newest: Option<i64> = tx
            .query_row(
                "SELECT MAX(through) FROM ledger_checkpoint WHERE typeof(through) = 'integer' AND through BETWEEN 1 AND 9007199254740991",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("checkpoint max: {e}"))?
            .flatten();
        if newest.is_some_and(|n| n >= head.through) {
            return Ok(None);
        }
        tx.execute(
            "INSERT INTO ledger_checkpoint (through, hash, at, by) VALUES (?1, ?2, ?3, ?4)",
            params![head.through, head.hash, at_iso, by],
        )
        .map_err(|e| format!("insert checkpoint: {e}"))?;
        tx.commit().map_err(|e| format!("commit checkpoint: {e}"))?;
        return Ok(Some(CheckpointOutcome::Head(head)));
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("manual checkpoint tx: {e}"))?;
    seal_ledger_in_tx(&tx, None)?;
    let last: Option<(i64, String)> = tx
        .query_row(
            "SELECT id, hash FROM ledger_seal WHERE id BETWEEN 1 AND 9007199254740991 ORDER BY id DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("manual checkpoint last: {e}"))?;
    let Some((through, hash)) = last else {
        return Ok(None);
    };
    tx.execute(
        "INSERT INTO ledger_checkpoint (through, hash, at, by) VALUES (?1, ?2, ?3, ?4)",
        params![through, hash, at_iso, by],
    )
    .map_err(|e| format!("manual checkpoint insert: {e}"))?;
    let detail = format!("{through}:{hash}");
    tx.execute(
        "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) \
         VALUES (?1, ?2, NULL, NULL, NULL, 'ledger checkpoint', 'recorded', 'policy', ?3)",
        params![at_iso, by, detail],
    )
    .map_err(|e| format!("manual checkpoint ledger: {e}"))?;
    seal_ledger_in_tx(&tx, None)?;
    tx.commit()
        .map_err(|e| format!("manual checkpoint commit: {e}"))?;
    Ok(Some(CheckpointOutcome::Head(CheckpointHead {
        through,
        hash,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_ledger_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE action_ledger (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                at TEXT NOT NULL,
                actor TEXT NOT NULL,
                repo TEXT,
                task_id TEXT,
                run_id INTEGER,
                action TEXT NOT NULL,
                outcome TEXT NOT NULL,
                source TEXT NOT NULL,
                detail TEXT
            );
            CREATE TABLE ledger_seal (
                id INTEGER PRIMARY KEY,
                prev TEXT NOT NULL,
                hash TEXT NOT NULL
            );
            CREATE TABLE ledger_checkpoint (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                through INTEGER NOT NULL,
                hash TEXT NOT NULL,
                at TEXT NOT NULL,
                by TEXT NOT NULL
            );",
        )
        .unwrap();
        conn
    }

    #[test]
    fn seal_verify_tamper_and_checkpoint_parity() {
        let mut conn = make_ledger_db();
        conn.execute(
            "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail)
             VALUES ('2026-09-20T10:00:00.000Z', 'alex', '/repo/a', NULL, NULL, 'one', 'done', 'policy', NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail)
             VALUES ('2026-09-20T10:00:01.000Z', 'alex', '/repo/a', 't-1', 42, 'two', 'done', 'work', 'hi')",
            [],
        )
        .unwrap();

        // Exact JS entryHash parity for row 1:
        let expected_h1 = entry_hash_fields(
            &ledger_genesis(),
            &[
                json!(1),
                json!("2026-09-20T10:00:00.000Z"),
                json!("alex"),
                json!("/repo/a"),
                json!(null),
                json!(null),
                json!("one"),
                json!("done"),
                json!("policy"),
                json!(null),
            ],
        );

        assert_eq!(seal_ledger_conn(&mut conn).unwrap(), 2);
        assert_eq!(seal_ledger_conn(&mut conn).unwrap(), 0);
        let stored_h1: String = conn
            .query_row("SELECT hash FROM ledger_seal WHERE id = 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(stored_h1, expected_h1);

        let report = verify_ledger_chain_conn(&conn, None, None).unwrap();
        assert!(report.ok);
        assert_eq!(report.entries, 2);
        assert_eq!(report.through, Some(2));
        assert_eq!(report.unsealed, 0);

        let cp =
            ledger_checkpoint_conn(&mut conn, "system", "2026-09-20T10:01:00.000Z", true, None)
                .unwrap()
                .unwrap();
        let CheckpointOutcome::Head(head) = cp else {
            panic!("expected head");
        };
        assert_eq!(head.through, 2);
        assert_eq!(head.hash, report.head);
        assert!(
            matches_outside_checkpoint_conn(&conn, &format!("{}:{}", head.through, head.hash))
                .unwrap()
                .ok
        );

        // Tamper with entry #2
        conn.execute(
            "UPDATE action_ledger SET actor = 'mallory' WHERE id = 2",
            [],
        )
        .unwrap();
        let bad = verify_ledger_chain_conn(&conn, None, None).unwrap();
        assert!(!bad.ok);
        assert_eq!(
            bad.problem,
            Some(LedgerProblem {
                id: Some(2),
                what: "entry #2 was changed after it was sealed".to_string()
            })
        );
    }
}
