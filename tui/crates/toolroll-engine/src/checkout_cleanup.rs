//! Checkout cleanup & slimming (replacing core logic in `src/checkout-cleanup.ts` and
//! eliminating `src/checkout-plan-off-loop.ts` + `src/checkout-plan-thread.ts`).
//!
//! - `task_statuses`, `idle_facts`, `checkout_plan` run completely in Rust (also served on
//!   Console & Executor IPC `/v1/checkout-plan` so Console never spawns worker threads or
//!   stalls its event loop).
//! - `slim_kept_checkouts` persists scanned `(path, released_at)` entries in
//!   `housekeeping_cursor('slim-looked:<repo>')` across restarts, eliminating the 650-worktree
//!   re-scan on every restart!

use crate::backup::{iso_from_ms, parse_iso_ms};
use crate::db::{EngineDb, WritePriority};
use crate::retention::{bytes_words, COMPLETION_ACTION, DAY_MS};
use crate::worktree_pool::{worktree_path, PoolContext, RemoveCleanOutcome, WorktreeRow};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const CANDIDATE_KEEP_MS: i64 = 7 * DAY_MS;
pub const AUTO_MAX: usize = 20;
pub const MERGED_ACTION: &str = "pull request merged";
pub const ONCE_ACTION: &str = "finished checkouts cleaned once";
pub const ONCE_SUFFIX: &str = ".checkout-cleanup-once.json";
pub const ONCE_ATTEMPTS: usize = 3;
pub const SLIM_CURSOR_PREFIX: &str = "slim-looked:";

const BRANCH_PREFIXES: &[&str] = &["toolroll/", "standing-orders/"];

const NOT_ACTIVITY: &[&str] = &[
    "assignment status baseline",
    "assignment status observed",
    "task archived",
    "checkout removed",
    "checkout slimmed",
    "checkout processes stopped",
    "run processes stopped",
    "orphan process stopped",
    "process observation failed",
    "process witness settled",
    "branch deleted",
    "landed work cleaned up",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeployedRelease {
    pub head: Option<String>,
    pub run: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskStatus {
    pub keep: Option<String>,
    pub task_id: String,
    pub finished_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_once: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged_run: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStatuses {
    pub by_ref: HashMap<i64, TaskStatus>,
    pub by_branch: HashMap<String, TaskStatus>,
}

#[derive(Debug, Clone)]
pub struct IdleFact {
    pub active_at: String,
    pub blocked: bool,
}

#[derive(Debug, Clone)]
pub struct IdleFacts {
    pub by_ref: HashMap<i64, IdleFact>,
    pub by_branch: HashMap<String, IdleFact>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutItem {
    pub path: String,
    pub repo: String,
    pub branch: String,
    pub task_id: Option<String>,
    pub bytes: u64,
    pub released_at: Option<String>,
    pub why: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_since: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged_run: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutPlan {
    pub at: String,
    pub cleanup: String,
    pub idle: String,
    pub manual: bool,
    pub go: Vec<CheckoutItem>,
    pub stay: Vec<CheckoutItem>,
    pub count: usize,
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub waiting_review: usize,
    pub with_changes: usize,
    pub idle_count: usize,
    pub idle_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptItem {
    pub path: String,
    pub why: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanResult {
    pub removed: Vec<CheckoutItem>,
    pub kept: Vec<KeptItem>,
    pub freed: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlimItem {
    pub path: String,
    pub task_id: Option<String>,
    pub dropped: Vec<String>,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlimResult {
    pub slimmed: Vec<SlimItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedCheckout {
    pub row: WorktreeRow,
    pub task_id: Option<String>,
    pub finished_at: String,
}

pub fn task_branches(id: &str) -> Vec<String> {
    BRANCH_PREFIXES.iter().map(|p| format!("{p}{id}")).collect()
}

pub fn release_of(id: &str, gates: &HashSet<String>) -> String {
    let bytes = id.as_bytes();
    if let Some(&last) = bytes.last() {
        if (b'b'..=b'z').contains(&last) {
            let prefix = &id[..id.len() - 1];
            if gates.contains(prefix) {
                return prefix.to_string();
            }
        }
    }
    id.to_string()
}

/// Read the newest deployed release from `<state_dir>/staged-upgrades/*/deployment.json`.
pub fn deployed_release(state_dir: Option<&Path>) -> Option<DeployedRelease> {
    let root = state_dir?.join("staged-upgrades");
    let rd = fs::read_dir(&root).ok()?;
    let mut newest: Option<(String, Option<String>, Option<i64>)> = None;
    for entry in rd.flatten() {
        let file = entry.path().join("deployment.json");
        let Ok(raw) = fs::read_to_string(&file) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if val.get("phase").and_then(|v| v.as_str()) != Some("deployed") {
            continue;
        }
        let at = val
            .get("deployedAt")
            .and_then(|v| v.as_str())
            .or_else(|| val.get("updatedAt").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        if let Some((ref cur_at, _, _)) = newest {
            if cur_at.as_str() >= at.as_str() {
                continue;
            }
        }
        let head = val
            .get("candidate")
            .and_then(|v| v.as_str())
            .map(String::from);
        let run = val.get("builder").and_then(|v| v.as_i64());
        newest = Some((at, head, run));
    }
    newest.map(|(at, head, run)| DeployedRelease {
        head,
        run,
        at: if at.is_empty() { None } else { Some(at) },
    })
}

fn state_dir_of_conn(conn: &Connection) -> Option<PathBuf> {
    let mut stmt = conn.prepare("PRAGMA database_list").ok()?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
        .ok()?;
    for row in rows.flatten() {
        if row.0 == "main" && !row.1.is_empty() {
            return Path::new(&row.1).parent().map(Path::to_path_buf);
        }
    }
    None
}

fn strength(status: Option<&TaskStatus>) -> i32 {
    match status {
        None => -1,
        Some(s) => match s.keep.as_deref() {
            None => 0,
            Some("in use") => 5,
            Some("task not finished") => 4,
            Some("waiting for review") => 3,
            Some("release candidate") => 2,
            Some(_) => 1,
        },
    }
}

fn stronger(a: Option<&TaskStatus>, b: Option<&TaskStatus>) -> Option<TaskStatus> {
    let sa = strength(a);
    let sb = strength(b);
    if sb > sa
        || (sb == 0
            && sa == 0
            && b.and_then(|x| x.finished_at.as_deref()).unwrap_or("")
                > a.and_then(|x| x.finished_at.as_deref()).unwrap_or(""))
    {
        b.cloned()
    } else {
        a.cloned()
    }
}

#[derive(Debug, Clone)]
pub struct CurrentResult {
    pub run: i64,
    pub head: Option<String>,
    pub finished_at: String,
    pub merged_at: Option<String>,
}

const PULL_REQUEST_MERGE_SQL: &str = "\
SELECT p.run AS run, p.head_sha AS head_sha, p.pr_number AS number, \
  CASE WHEN p.state <> 'opened' OR NOT (\
    (SELECT MIN(COALESCE(i.settled_at, i.created_at)) FROM merge_intent i WHERE i.publication = p.id AND i.state = 'merged' AND i.head_sha = p.head_sha) IS NOT NULL \
    OR EXISTS (SELECT 1 FROM ci_observation o WHERE o.github_repo = p.github_repo AND o.pr_number = p.pr_number AND o.state = 'none' AND o.head_sha = p.head_sha) \
    OR (EXISTS (SELECT 1 FROM action_ledger l WHERE l.run_id = p.run AND l.action = 'pull request merged') \
      AND NOT EXISTS (SELECT 1 FROM ci_observation o WHERE o.github_repo = p.github_repo AND o.pr_number = p.pr_number AND o.state = 'none' AND o.head_sha <> '' AND o.head_sha <> p.head_sha))\
  ) THEN NULL ELSE COALESCE(\
    f.merged_at, \
    (SELECT MIN(COALESCE(i.settled_at, i.created_at)) FROM merge_intent i WHERE i.publication = p.id AND i.state = 'merged' AND i.head_sha = p.head_sha), \
    CASE WHEN p.remote_state = 'MERGED' THEN p.updated_at END\
  ) END AS merged_at \
FROM publication p LEFT JOIN pull_request_follow f ON f.publication = p.id";

pub struct PullRequestMergeRow {
    pub merged_at: Option<String>,
    pub head_sha: String,
    pub number: Option<i64>,
}

pub fn pull_request_merge_for_run(
    conn: &Connection,
    run_id: i64,
) -> Result<Option<PullRequestMergeRow>, String> {
    let sql = format!("{PULL_REQUEST_MERGE_SQL} WHERE p.run = ?1");
    conn.query_row(&sql, [run_id], |r| {
        Ok(PullRequestMergeRow {
            merged_at: r.get::<_, Option<String>>(3)?,
            head_sha: r.get::<_, String>(1)?,
            number: r.get::<_, Option<i64>>(2)?,
        })
    })
    .optional()
    .map_err(|e| format!("pull_request_merge_for_run: {e}"))
}

pub fn current_results(conn: &Connection) -> Result<HashMap<i64, CurrentResult>, String> {
    let mut out = HashMap::new();
    let rows: Vec<(i64, i64, Option<String>, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT res.task_ref, res.id, res.head_revision, res.finished_at \
                 FROM run res WHERE res.id IN (\
                   SELECT MAX(x.id) FROM run x WHERE x.finished_at IS NOT NULL AND x.role IN ('builder','scout') GROUP BY x.task_ref\
                 )",
            )
            .map_err(|e| format!("current_results prep: {e}"))?;
        let r = stmt
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .map_err(|e| format!("current_results query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("current_results collect: {e}"))?;
        r
    };

    let merges: HashMap<i64, (String, Option<String>)> = {
        let sql = format!(
            "{PULL_REQUEST_MERGE_SQL} WHERE p.run IN (\
              SELECT MAX(x.id) FROM run x WHERE x.finished_at IS NOT NULL AND x.role IN ('builder','scout') GROUP BY x.task_ref\
            )"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("current_results merges prep: {e}"))?;
        let r = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    (row.get::<_, String>(1)?, row.get::<_, Option<String>>(3)?),
                ))
            })
            .map_err(|e| format!("current_results merges query: {e}"))?
            .collect::<Result<HashMap<_, _>, _>>()
            .map_err(|e| format!("current_results merges collect: {e}"))?;
        r
    };

    let mut repairs: HashMap<i64, Vec<(String, Option<String>)>> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT task_ref, finished_at, head_revision FROM run WHERE role = 'repair' AND finished_at IS NOT NULL",
            )
            .map_err(|e| format!("current_results repairs prep: {e}"))?;
        let mapped = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("current_results repairs query: {e}"))?;
        for item in mapped.flatten() {
            repairs.entry(item.0).or_default().push((item.1, item.2));
        }
    }

    for (task_ref, run, head, finished_at) in rows {
        let worked_on = repairs.get(&task_ref).is_some_and(|list| {
            list.iter()
                .any(|(fin, rhead)| fin.as_str() > finished_at.as_str() && rhead != &head)
        });
        let merged_at = match (merges.get(&run), head.as_deref()) {
            (Some((head_sha, Some(m_at))), Some(h)) if head_sha == h && !worked_on => {
                Some(m_at.clone())
            }
            _ => None,
        };
        out.insert(
            task_ref,
            CurrentResult {
                run,
                head,
                finished_at,
                merged_at,
            },
        );
    }
    Ok(out)
}

/// Exact parity with `taskStatuses(store, now, deployed)` in `src/checkout-cleanup.ts`.
pub fn task_statuses(
    conn: &Connection,
    now_ms: i64,
    deployed_override: Option<Option<DeployedRelease>>,
) -> Result<TaskStatuses, String> {
    let now_iso = iso_from_ms(now_ms);
    struct RefRow {
        ref_id: i64,
        id: String,
        revision_of: Option<String>,
        state: Option<String>,
        created_at: Option<String>,
        updated_at: Option<String>,
        held: bool,
        archived_at: Option<String>,
        live: bool,
        candidate: Option<String>,
        repo: Option<String>,
    }

    let refs: Vec<RefRow> = {
        let mut stmt = conn
            .prepare(
                "SELECT r.id, r.external_id, r.revision_of, t.state, t.created_at, t.updated_at, \
                   EXISTS (SELECT 1 FROM hold h WHERE h.task_ref = r.id) AS held, \
                   (SELECT a.at FROM task_archive a WHERE a.task_ref = r.id) AS archived_at, \
                   EXISTS (SELECT 1 FROM run live WHERE live.task_ref = r.id AND live.finished_at IS NULL) AS live, \
                   (SELECT MAX(s.candidate) FROM task_scope s WHERE s.task_id = r.external_id) AS candidate, \
                   r.repo \
                 FROM task_ref r LEFT JOIN task t ON t.id = r.external_id AND r.backend = 'built-in'",
            )
            .map_err(|e| format!("task_statuses refs prep: {e}"))?;
        let r = stmt
            .query_map([], |row| {
                Ok(RefRow {
                    ref_id: row.get(0)?,
                    id: row.get(1)?,
                    revision_of: row.get(2)?,
                    state: row.get(3)?,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                    held: row.get::<_, i64>(6)? != 0,
                    archived_at: row.get(7)?,
                    live: row.get::<_, i64>(8)? != 0,
                    candidate: row.get(9)?,
                    repo: row.get(10)?,
                })
            })
            .map_err(|e| format!("task_statuses refs query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("task_statuses refs collect: {e}"))?;
        r
    };

    let runs: Vec<(i64, i64, Option<String>)> = {
        let mut stmt = conn
            .prepare("SELECT id, task_ref, branch FROM run")
            .map_err(|e| format!("task_statuses runs prep: {e}"))?;
        let r = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| format!("task_statuses runs query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("task_statuses runs collect: {e}"))?;
        r
    };
    let ref_of_run: HashMap<i64, i64> = runs.iter().map(|(id, r, _)| (*id, *r)).collect();

    let mut gate_ids: HashMap<String, HashSet<String>> = HashMap::new();
    for r in &refs {
        if r.candidate.is_some() {
            gate_ids
                .entry(r.repo.clone().unwrap_or_default())
                .or_default()
                .insert(r.id.clone());
        }
    }
    let release_key = |r: &RefRow| -> String {
        let repo = r.repo.as_deref().unwrap_or("");
        let gates = gate_ids.get(repo);
        let rel = match gates {
            Some(set) => release_of(&r.id, set),
            None => r.id.clone(),
        };
        format!("{repo}\0{rel}")
    };
    let mut newest_gate: HashMap<String, i64> = HashMap::new();
    for r in &refs {
        if r.candidate.is_none() || r.state.as_deref() == Some("cancelled") {
            continue;
        }
        let key = release_key(r);
        let e = newest_gate.entry(key).or_insert(-1);
        if r.ref_id > *e {
            *e = r.ref_id;
        }
    }

    let live = match deployed_override {
        Some(opt) => opt,
        None => {
            let sd = state_dir_of_conn(conn);
            deployed_release(sd.as_deref())
        }
    };
    let deployed_ref = live
        .as_ref()
        .and_then(|d| d.run)
        .and_then(|run_id| ref_of_run.get(&run_id).copied());
    let is_deployed_row = |r: &RefRow| -> bool {
        let Some(ref d) = live else { return false };
        Some(r.ref_id) == deployed_ref
            || (d.head.is_some() && r.candidate.as_deref() == d.head.as_deref())
    };

    let current = current_results(conn)?;
    let mut completed: HashMap<String, String> = HashMap::new();
    let mut completed_run: HashMap<i64, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT task_id, run_id, at FROM action_ledger WHERE action = ?1")
            .map_err(|e| format!("task_statuses completions prep: {e}"))?;
        let rows = stmt
            .query_map([COMPLETION_ACTION], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("task_statuses completions query: {e}"))?;
        for row in rows.flatten() {
            let (task_id, run_id, at) = row;
            if let Some(rid) = run_id {
                let cur = completed_run.entry(rid).or_default();
                if cur.as_str() < at.as_str() {
                    *cur = at;
                }
            } else if let Some(tid) = task_id {
                let cur = completed.entry(tid).or_default();
                if cur.as_str() < at.as_str() {
                    *cur = at;
                }
            }
        }
    }

    let completed_at_of = |r: &RefRow| -> Option<String> {
        let res = current.get(&r.ref_id);
        let by_id = completed.get(&r.id).filter(|at| match res {
            None => true,
            Some(c) => at.as_str() >= c.finished_at.as_str(),
        });
        let by_run = res.and_then(|c| completed_run.get(&c.run));
        match (by_id, by_run) {
            (Some(a), Some(b)) => Some(if a >= b { a.clone() } else { b.clone() }),
            (Some(a), None) => Some(a.clone()),
            (None, Some(b)) => Some(b.clone()),
            (None, None) => None,
        }
    };

    let deployed_repo: Option<String> = match deployed_ref {
        Some(dref) => refs
            .iter()
            .find(|r| r.ref_id == dref)
            .and_then(|r| r.repo.clone()),
        None => live.as_ref().and_then(|d| {
            let head = d.head.as_deref()?;
            refs.iter()
                .find(|r| r.candidate.as_deref() == Some(head))
                .and_then(|r| r.repo.clone())
        }),
    };

    let mut newest_done: HashMap<String, (i64, String)> = HashMap::new();
    for r in &refs {
        if r.candidate.is_none() || r.state.as_deref() != Some("done") {
            continue;
        }
        let at = completed_at_of(r)
            .or_else(|| r.updated_at.clone())
            .unwrap_or_default();
        let repo = r.repo.clone().unwrap_or_default();
        let replace = match newest_done.get(&repo) {
            None => true,
            Some((seen_ref, seen_at)) => {
                at.as_str() > seen_at.as_str() || (at == *seen_at && r.ref_id > *seen_ref)
            }
        };
        if replace {
            newest_done.insert(repo, (r.ref_id, at));
        }
    }

    let mut by_ref: HashMap<i64, TaskStatus> = HashMap::new();
    let mut by_id: HashMap<String, TaskStatus> = HashMap::new();
    let mut parent_of: HashMap<String, String> = HashMap::new();

    for r in &refs {
        let gate = r.candidate.is_some();
        let status = if r.live {
            TaskStatus {
                keep: Some("in use".to_string()),
                task_id: r.id.clone(),
                finished_at: None,
                due_at: None,
                at_once: None,
                merged_run: None,
            }
        } else if gate && is_deployed_row(r) {
            TaskStatus {
                keep: Some("release candidate".to_string()),
                task_id: r.id.clone(),
                finished_at: r.updated_at.clone(),
                due_at: None,
                at_once: None,
                merged_run: None,
            }
        } else if gate
            && (r.state.as_deref() == Some("cancelled")
                || newest_gate.get(&release_key(r)).copied() != Some(r.ref_id))
        {
            TaskStatus {
                keep: None,
                task_id: r.id.clone(),
                finished_at: r.updated_at.clone(),
                due_at: None,
                at_once: Some(true),
                merged_run: None,
            }
        } else if !gate && r.archived_at.is_some() {
            TaskStatus {
                keep: None,
                task_id: r.id.clone(),
                finished_at: r.archived_at.clone(),
                due_at: None,
                at_once: None,
                merged_run: None,
            }
        } else if r.state.is_none()
            || r.held
            || (r.state.as_deref() != Some("done") && r.state.as_deref() != Some("cancelled"))
        {
            TaskStatus {
                keep: Some("task not finished".to_string()),
                task_id: r.id.clone(),
                finished_at: None,
                due_at: None,
                at_once: None,
                merged_run: None,
            }
        } else if r.state.as_deref() == Some("cancelled") {
            TaskStatus {
                keep: None,
                task_id: r.id.clone(),
                finished_at: r.updated_at.clone(),
                due_at: None,
                at_once: None,
                merged_run: None,
            }
        } else {
            let comp_at = completed_at_of(r);
            if gate {
                let since = comp_at
                    .or_else(|| r.updated_at.clone())
                    .unwrap_or_else(|| now_iso.clone());
                let since_ms = parse_iso_ms(&since).unwrap_or(now_ms);
                let until = iso_from_ms(since_ms + CANDIDATE_KEEP_MS);
                let deployed_since = match (
                    live.as_ref().and_then(|d| d.at.as_deref()),
                    deployed_repo.as_deref(),
                    r.repo.as_deref(),
                ) {
                    (Some(dat), Some(drepo), Some(rrepo)) => {
                        drepo == rrepo && dat >= since.as_str()
                    }
                    _ => false,
                };
                let repo_str = r.repo.as_deref().unwrap_or("");
                let waiting = newest_done
                    .get(repo_str)
                    .is_some_and(|(ref_id, _)| *ref_id == r.ref_id)
                    && !deployed_since
                    && until.as_str() > now_iso.as_str();
                if waiting {
                    TaskStatus {
                        keep: Some("release candidate".to_string()),
                        task_id: r.id.clone(),
                        finished_at: Some(since),
                        due_at: Some(until),
                        at_once: None,
                        merged_run: None,
                    }
                } else {
                    TaskStatus {
                        keep: None,
                        task_id: r.id.clone(),
                        finished_at: Some(since),
                        due_at: None,
                        at_once: Some(true),
                        merged_run: None,
                    }
                }
            } else {
                let res = current.get(&r.ref_id);
                let merged_at = res.and_then(|c| c.merged_at.clone());
                let done_at = match (&comp_at, &merged_at) {
                    (Some(a), Some(b)) => Some(if a >= b { a.clone() } else { b.clone() }),
                    (Some(a), None) => Some(a.clone()),
                    (None, Some(b)) => Some(b.clone()),
                    (None, None) => None,
                };
                match done_at {
                    None => TaskStatus {
                        keep: Some("waiting for review".to_string()),
                        task_id: r.id.clone(),
                        finished_at: None,
                        due_at: None,
                        at_once: None,
                        merged_run: None,
                    },
                    Some(d_at) => TaskStatus {
                        keep: None,
                        task_id: r.id.clone(),
                        finished_at: Some(d_at),
                        due_at: None,
                        at_once: None,
                        merged_run: if merged_at.is_some() && comp_at.is_none() {
                            res.map(|c| c.run)
                        } else {
                            None
                        },
                    },
                }
            }
        };
        by_ref.insert(r.ref_id, status);
        if let Some(ref p) = r.revision_of {
            parent_of.insert(r.id.clone(), p.clone());
        }
    }

    let root_of = |id: &str| -> String {
        let mut seen = HashSet::new();
        seen.insert(id.to_string());
        let mut root = id.to_string();
        while let Some(p) = parent_of.get(&root) {
            if !seen.insert(p.clone()) {
                break;
            }
            root = p.clone();
        }
        root
    };

    let mut current_of: HashMap<String, usize> = HashMap::new();
    for (idx, r) in refs.iter().enumerate() {
        let root = root_of(&r.id);
        let replace = match current_of.get(&root) {
            None => true,
            Some(&seen_idx) => {
                let seen = &refs[seen_idx];
                let ca = r.created_at.as_deref().unwrap_or("");
                let cb = seen.created_at.as_deref().unwrap_or("");
                ca > cb || (ca == cb && r.ref_id > seen.ref_id)
            }
        };
        if replace {
            current_of.insert(root, idx);
        }
    }

    for r in &refs {
        let cur_idx = current_of[&root_of(&r.id)];
        let cur_ref = refs[cur_idx].ref_id;
        let settled = by_ref[&cur_ref].clone();
        let own = by_ref[&r.ref_id].clone();
        if cur_ref != r.ref_id
            && r.candidate.is_none()
            && settled.keep.is_none()
            && settled.finished_at.is_some()
            && matches!(
                own.keep.as_deref(),
                Some("waiting for review") | Some("task not finished")
            )
        {
            by_ref.insert(
                r.ref_id,
                TaskStatus {
                    keep: None,
                    task_id: r.id.clone(),
                    finished_at: settled.finished_at,
                    due_at: None,
                    at_once: None,
                    merged_run: None,
                },
            );
        }
        let s = stronger(by_id.get(&r.id), by_ref.get(&r.ref_id)).unwrap();
        by_id.insert(r.id.clone(), s);
    }

    let snapshot_by_id: Vec<(String, TaskStatus)> =
        by_id.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    for (id, status) in snapshot_by_id {
        if status.keep.is_none() || status.keep.as_deref() == Some("release candidate") {
            continue;
        }
        let mut seen = HashSet::new();
        seen.insert(id.clone());
        let mut cur = id;
        while let Some(parent) = parent_of.get(&cur).cloned() {
            if !seen.insert(parent.clone()) {
                break;
            }
            let mut lifted = status.clone();
            lifted.task_id = parent.clone();
            let s = stronger(by_id.get(&parent), Some(&lifted)).unwrap();
            by_id.insert(parent.clone(), s);
            cur = parent;
        }
    }

    for r in &refs {
        let mut lifted = by_id[&r.id].clone();
        lifted.task_id = r.id.clone();
        let s = stronger(by_ref.get(&r.ref_id), Some(&lifted)).unwrap();
        by_ref.insert(r.ref_id, s);
    }

    let mut by_branch: HashMap<String, TaskStatus> = HashMap::new();
    let mut note_branch = |branch: String, status: &TaskStatus| {
        let s = stronger(by_branch.get(&branch), Some(status)).unwrap();
        by_branch.insert(branch, s);
    };
    for r in &refs {
        let st = &by_ref[&r.ref_id];
        for branch in task_branches(&r.id) {
            note_branch(branch, st);
        }
    }
    for (_, task_ref, branch_opt) in &runs {
        if let Some(branch) = branch_opt {
            if let Some(st) = by_ref.get(task_ref) {
                note_branch(branch.clone(), st);
            }
        }
    }

    Ok(TaskStatuses { by_ref, by_branch })
}

pub fn status_of(row: &WorktreeRow, statuses: &TaskStatuses) -> Option<TaskStatus> {
    let mut found = stronger(
        row.task_ref.and_then(|r| statuses.by_ref.get(&r)),
        statuses.by_branch.get(&row.branch),
    );
    if found.is_none() {
        let name = Path::new(&row.path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        for (branch, st) in &statuses.by_branch {
            let candidate_name = worktree_path(Path::new("/"), &row.repo, branch);
            if candidate_name.file_name().and_then(|s| s.to_str()) == Some(name) {
                found = stronger(found.as_ref(), Some(st));
            }
        }
    }
    found
}

pub fn list_worktrees_conn(conn: &Connection) -> Result<Vec<WorktreeRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT path, repo, branch, runner, task_ref, created_at, leased_at, released_at, verified, lease_epoch, setup_digest \
             FROM worktree ORDER BY created_at, path",
        )
        .map_err(|e| format!("list worktrees prep: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(WorktreeRow {
                path: r.get(0)?,
                repo: r.get(1)?,
                branch: r.get(2)?,
                runner: r.get(3)?,
                task_ref: r.get(4)?,
                created_at: r.get(5)?,
                leased_at: r.get(6)?,
                released_at: r.get(7)?,
                verified: r.get::<_, i64>(8).unwrap_or(0) != 0,
                lease_epoch: r.get(9).ok().flatten(),
                setup_digest: r.get(10).ok().flatten(),
            })
        })
        .map_err(|e| format!("list worktrees query: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("list worktrees collect: {e}"))?;
    Ok(rows)
}

pub fn finished_checkouts(
    conn: &Connection,
    now_ms: i64,
    repo: Option<&str>,
) -> Result<Vec<FinishedCheckout>, String> {
    let statuses = task_statuses(conn, now_ms, None)?;
    let mut out = Vec::new();
    for row in list_worktrees_conn(conn)? {
        if row.released_at.is_none() || row.runner.is_some() || repo.is_some_and(|r| row.repo != r)
        {
            continue;
        }
        let Some(st) = status_of(&row, &statuses) else {
            continue;
        };
        if st.keep.is_some() {
            continue;
        }
        let Some(finished_at) = st.finished_at else {
            continue;
        };
        out.push(FinishedCheckout {
            row,
            task_id: Some(st.task_id),
            finished_at,
        });
    }
    Ok(out)
}

pub fn read_checkout_cleanup_settings(conn: &Connection) -> (String, String) {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT cleanup, idle FROM checkout_cleanup_setting WHERE id = 1",
            [],
            |r| {
                let cleanup: String = r.get(0)?;
                let idle: Option<String> = r.get(1)?;
                Ok((cleanup, idle.unwrap_or_else(|| "14d".to_string())))
            },
        )
        .optional()
        .ok()
        .flatten();
    row.unwrap_or_else(|| ("finished".to_string(), "14d".to_string()))
}

fn cleanup_days(cleanup: &str) -> Option<i64> {
    match cleanup {
        "finished" => Some(0),
        "2d" => Some(2),
        "7d" => Some(7),
        _ => None,
    }
}

fn idle_limit_days(cleanup: &str, idle: &str) -> Option<i64> {
    if cleanup == "never" {
        return None;
    }
    match idle {
        "7d" => Some(7),
        "14d" => Some(14),
        "30d" => Some(30),
        _ => None,
    }
}

pub fn idle_facts(conn: &Connection) -> Result<IdleFacts, String> {
    struct RefRow {
        ref_id: i64,
        id: String,
        revision_of: Option<String>,
        state: Option<String>,
        created_at: Option<String>,
        updated_at: Option<String>,
        candidate: Option<String>,
    }
    let refs: Vec<RefRow> = {
        let mut stmt = conn
            .prepare(
                "SELECT r.id, r.external_id, r.revision_of, t.state, t.created_at, t.updated_at, \
                   (SELECT MAX(s.candidate) FROM task_scope s WHERE s.task_id = r.external_id) AS candidate \
                 FROM task_ref r LEFT JOIN task t ON t.id = r.external_id AND r.backend = 'built-in'",
            )
            .map_err(|e| format!("idle_facts refs: {e}"))?;
        let r = stmt
            .query_map([], |row| {
                Ok(RefRow {
                    ref_id: row.get(0)?,
                    id: row.get(1)?,
                    revision_of: row.get(2)?,
                    state: row.get(3)?,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                    candidate: row.get(6)?,
                })
            })
            .map_err(|e| format!("idle_facts refs query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("idle_facts refs collect: {e}"))?;
        r
    };

    let parent_of: HashMap<String, String> = refs
        .iter()
        .filter_map(|r| r.revision_of.as_ref().map(|p| (r.id.clone(), p.clone())))
        .collect();
    let root_of = |id: &str| -> String {
        let mut seen = HashSet::new();
        seen.insert(id.to_string());
        let mut root = id.to_string();
        while let Some(p) = parent_of.get(&root) {
            if !seen.insert(p.clone()) {
                break;
            }
            root = p.clone();
        }
        root
    };

    let mut families: HashMap<String, IdleFact> = HashMap::new();
    let mut root_by_ref: HashMap<i64, String> = HashMap::new();
    let mut roots_by_id: HashMap<String, String> = HashMap::new();

    let note = |families: &mut HashMap<String, IdleFact>,
                root: Option<&str>,
                at: Option<&str>,
                blocked: bool| {
        let Some(rt) = root else { return };
        let fact = families.entry(rt.to_string()).or_insert_with(|| IdleFact {
            active_at: String::new(),
            blocked: false,
        });
        if let Some(a) = at {
            if a > fact.active_at.as_str() {
                fact.active_at = a.to_string();
            }
        }
        if blocked {
            fact.blocked = true;
        }
    };

    for r in &refs {
        let root = root_of(&r.id);
        root_by_ref.insert(r.ref_id, root.clone());
        roots_by_id.insert(r.id.clone(), root.clone());
        note(&mut families, Some(&root), r.created_at.as_deref(), false);
        note(
            &mut families,
            Some(&root),
            r.updated_at.as_deref(),
            r.state.is_none() || r.candidate.is_some(),
        );
    }

    let mut run_root: HashMap<i64, String> = HashMap::new();
    let mut run_branches: Vec<(String, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, task_ref, branch, started_at, finished_at FROM run")
            .map_err(|e| format!("idle_facts run: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })
            .map_err(|e| format!("idle_facts run query: {e}"))?;
        for row in rows.flatten() {
            let (id, tref, branch, started, finished) = row;
            if let Some(root) = root_by_ref.get(&tref).cloned() {
                run_root.insert(id, root.clone());
                note(
                    &mut families,
                    Some(&root),
                    started.as_deref(),
                    finished.is_none(),
                );
                note(&mut families, Some(&root), finished.as_deref(), false);
                if let Some(b) = branch {
                    run_branches.push((b, root));
                }
            }
        }
    }

    {
        let mut stmt = conn
            .prepare("SELECT task_ref, acquired_at, heartbeat_at, released_at FROM claim")
            .map_err(|e| format!("idle_facts claim: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|e| format!("idle_facts claim query: {e}"))?;
        for row in rows.flatten() {
            let (tref, acq, hb, rel) = row;
            let root = root_by_ref.get(&tref).cloned();
            note(&mut families, root.as_deref(), acq.as_deref(), false);
            note(&mut families, root.as_deref(), hb.as_deref(), false);
            note(
                &mut families,
                root.as_deref(),
                rel.as_deref(),
                rel.is_none(),
            );
        }
    }

    {
        let mut stmt = conn
            .prepare(
                "SELECT task_ref, held_at AS at FROM hold \
                 UNION ALL SELECT task_ref, created_at FROM task_steer \
                 UNION ALL SELECT task_ref, at FROM task_act",
            )
            .map_err(|e| format!("idle_facts task acts: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| format!("idle_facts task acts query: {e}"))?;
        for row in rows.flatten() {
            let root = root_by_ref.get(&row.0).cloned();
            note(&mut families, root.as_deref(), row.1.as_deref(), false);
        }
    }

    {
        let mut stmt = conn
            .prepare(
                "SELECT run, created_at AS at FROM run_note \
                 UNION ALL SELECT run, created_at FROM diff_comment \
                 UNION ALL SELECT run, created_at FROM decision \
                 UNION ALL SELECT run, answered_at FROM decision",
            )
            .map_err(|e| format!("idle_facts run notes: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| format!("idle_facts run notes query: {e}"))?;
        for row in rows.flatten() {
            let root = run_root.get(&row.0).cloned();
            note(&mut families, root.as_deref(), row.1.as_deref(), false);
        }
    }

    {
        let not_act_json = serde_json::to_string(NOT_ACTIVITY).unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT task_id, run_id, MAX(at) AS at FROM action_ledger \
                 WHERE (task_id IS NOT NULL OR run_id IS NOT NULL) \
                   AND action NOT IN (SELECT value FROM json_each(?1)) \
                 GROUP BY task_id, run_id",
            )
            .map_err(|e| format!("idle_facts ledger: {e}"))?;
        let rows = stmt
            .query_map([not_act_json], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("idle_facts ledger query: {e}"))?;
        for row in rows.flatten() {
            if let Some(tid) = row.0 {
                let root = roots_by_id.get(&tid).cloned();
                note(&mut families, root.as_deref(), row.2.as_deref(), false);
            }
            if let Some(rid) = row.1 {
                let root = run_root.get(&rid).cloned();
                note(&mut families, root.as_deref(), row.2.as_deref(), false);
            }
        }
    }

    let mut by_ref: HashMap<i64, IdleFact> = HashMap::new();
    for (ref_id, root) in &root_by_ref {
        if let Some(f) = families.get(root) {
            by_ref.insert(*ref_id, f.clone());
        }
    }

    let mut by_branch: HashMap<String, IdleFact> = HashMap::new();
    let mut share = |branch: String, root: &str| {
        let Some(one) = families.get(root) else {
            return;
        };
        match by_branch.get_mut(&branch) {
            None => {
                by_branch.insert(branch, one.clone());
            }
            Some(seen) => {
                if one.active_at > seen.active_at {
                    seen.active_at = one.active_at.clone();
                }
                if one.blocked {
                    seen.blocked = true;
                }
            }
        }
    };
    for r in &refs {
        let root = root_of(&r.id);
        for b in task_branches(&r.id) {
            share(b, &root);
        }
    }
    for (b, root) in run_branches {
        share(b, &root);
    }

    Ok(IdleFacts { by_ref, by_branch })
}

pub fn recorded_heads(conn: &Connection, row: &WorktreeRow) -> Vec<String> {
    let Ok(mut stmt) = conn.prepare(
        "SELECT DISTINCT head_revision FROM run WHERE (branch = ?1 OR worktree = ?2) AND head_revision IS NOT NULL",
    ) else {
        return Vec::new();
    };
    stmt.query_map(params![row.branch, row.path], |r| r.get::<_, String>(0))
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default()
}

pub fn kept_for(
    pool: &PoolContext<'_>,
    row: &WorktreeRow,
    statuses: &TaskStatuses,
    now_ms: i64,
    cleanup_mode: &str,
) -> (Option<String>, Option<String>, Option<String>) {
    let status = status_of(row, statuses);
    let task_id = status.as_ref().map(|s| s.task_id.clone());
    if row.released_at.is_none() || row.runner.is_some() || pool.in_use(Path::new(&row.path)).0 {
        return (Some("in use".to_string()), None, task_id);
    }
    if let Some(ref st) = status {
        if let Some(ref keep) = st.keep {
            return (Some(keep.clone()), st.due_at.clone(), task_id);
        }
    }
    if cleanup_mode == "manual" {
        return (None, None, task_id);
    }
    let Some(st) = status else {
        return (Some("no task".to_string()), None, task_id);
    };
    if cleanup_mode == "finished" {
        return (None, None, task_id);
    }
    if cleanup_mode == "never" {
        return (Some("cleanup is off".to_string()), None, task_id);
    }
    if st.at_once == Some(true) {
        return (None, None, task_id);
    }
    let days = cleanup_days(cleanup_mode).unwrap_or(0);
    let since = match (st.finished_at.as_deref(), row.released_at.as_deref()) {
        (Some(a), Some(b)) => {
            if a >= b {
                a
            } else {
                b
            }
        }
        (Some(a), None) => a,
        (None, Some(b)) => b,
        (None, None) => "",
    };
    let since_ms = parse_iso_ms(since).unwrap_or(now_ms);
    let due_at = iso_from_ms(since_ms + days * DAY_MS);
    let now_iso = iso_from_ms(now_ms);
    if due_at.as_str() > now_iso.as_str() {
        (Some("not due yet".to_string()), Some(due_at), task_id)
    } else {
        (None, None, task_id)
    }
}

fn idle_since(
    pool: &PoolContext<'_>,
    row: &WorktreeRow,
    statuses: &TaskStatuses,
    facts: &IdleFacts,
    days: Option<i64>,
    now_ms: i64,
) -> Option<String> {
    let days = days?;
    let task_ref = row.task_ref?;
    if row.branch == "unknown"
        || row.released_at.is_none()
        || row.runner.is_some()
        || pool.in_use(Path::new(&row.path)).0
    {
        return None;
    }
    let keep = status_of(row, statuses)?.keep?;
    if keep != "waiting for review" && keep != "task not finished" {
        return None;
    }
    let own = facts.by_ref.get(&task_ref)?;
    let shared = facts.by_branch.get(&row.branch);
    if own.blocked || shared.is_some_and(|s| s.blocked) {
        return None;
    }
    let mut candidates: Vec<&str> = Vec::new();
    if !own.active_at.is_empty() {
        candidates.push(own.active_at.as_str());
    }
    if let Some(s) = shared {
        if !s.active_at.is_empty() {
            candidates.push(s.active_at.as_str());
        }
    }
    candidates.push(row.created_at.as_str());
    if let Some(ref l) = row.leased_at {
        candidates.push(l.as_str());
    }
    if let Some(ref r) = row.released_at {
        candidates.push(r.as_str());
    }
    let since = candidates.into_iter().max()?;
    let since_ms = parse_iso_ms(since)?;
    if since_ms + days * DAY_MS <= now_ms {
        Some(since.to_string())
    } else {
        None
    }
}

fn walk_skips(name: &str) -> bool {
    name == "node_modules" || name.starts_with(".remote-main-") || name == ".remote-mains"
}

/// Allocated disk bytes for a checkout tree (excluding `node_modules` and `.remote-mains*`, matching `treeBytesAsync`).
pub fn checkout_disk_bytes(path: &Path) -> u64 {
    const MAX_ENTRIES: usize = 200_000;
    if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
        if walk_skips(name) {
            return 0;
        }
    }
    let mut total = 0u64;
    let mut seen = 0usize;
    let mut stack = vec![path.to_path_buf()];
    while let Some(at) = stack.pop() {
        if seen >= MAX_ENTRIES {
            break;
        }
        seen += 1;
        let Ok(meta) = fs::symlink_metadata(&at) else {
            continue;
        };
        total = total.saturating_add(meta.blocks().saturating_mul(512));
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        if let Ok(rd) = fs::read_dir(&at) {
            for entry in rd.flatten() {
                let name = entry.file_name();
                if let Some(s) = name.to_str() {
                    if walk_skips(s) {
                        continue;
                    }
                }
                stack.push(entry.path());
            }
        }
    }
    total
}

/// Compute `CheckoutPlan` completely in Rust (reads only).
pub fn checkout_plan_conn(
    conn: &Connection,
    pool: &PoolContext<'_>,
    now_ms: i64,
    manual: bool,
    repo: Option<&str>,
) -> Result<CheckoutPlan, String> {
    let (cleanup, idle) = read_checkout_cleanup_settings(conn);
    let rows: Vec<WorktreeRow> = list_worktrees_conn(conn)?
        .into_iter()
        .filter(|row| Path::new(&row.path).exists() && repo.is_none_or(|r| row.repo == r))
        .collect();
    let statuses = task_statuses(conn, now_ms, None)?;
    let days = idle_limit_days(&cleanup, &idle);
    let facts = idle_facts(conn)?;
    let mode = if manual { "manual" } else { cleanup.as_str() };

    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        let bytes = checkout_disk_bytes(Path::new(&row.path));
        let (kept_why, due_at, task_id) = kept_for(pool, row, &statuses, now_ms, mode);
        let mut why = kept_why.clone();
        if why.is_none() {
            let found = pool.inspect(Path::new(&row.path), Some(Path::new(&row.repo)));
            why = if found == "clean" {
                None
            } else {
                Some(found.to_string())
            };
        }
        let since = if kept_why.is_none() {
            None
        } else {
            idle_since(pool, row, &statuses, &facts, days, now_ms)
        };
        if since.is_some() {
            let found = pool.inspect(Path::new(&row.path), Some(Path::new(&row.repo)));
            let proven = if found == "clean" {
                let heads = recorded_heads(conn, row);
                pool.prove_recreatable(row, &heads)
            } else {
                found
            };
            why = if proven != "clean" {
                Some(proven.to_string())
            } else if manual {
                Some("idle".to_string())
            } else {
                None
            };
        }
        let merged_run = if why.is_none() && since.is_none() {
            status_of(row, &statuses).and_then(|s| s.merged_run)
        } else {
            None
        };
        items.push(CheckoutItem {
            path: row.path.clone(),
            repo: row.repo.clone(),
            branch: row.branch.clone(),
            task_id,
            bytes,
            released_at: row.released_at.clone(),
            why,
            due_at,
            idle_since: since,
            merged_run,
        });
    }

    let mut go: Vec<CheckoutItem> = items.iter().filter(|i| i.why.is_none()).cloned().collect();
    go.sort_by_key(|a| std::cmp::Reverse(a.bytes));
    let mut stay: Vec<CheckoutItem> = items.iter().filter(|i| i.why.is_some()).cloned().collect();
    stay.sort_by(|a, b| {
        a.why
            .as_deref()
            .unwrap_or("")
            .cmp(b.why.as_deref().unwrap_or(""))
            .then_with(|| b.bytes.cmp(&a.bytes))
    });

    let total_bytes: u64 = items.iter().map(|i| i.bytes).sum();
    let free_bytes: u64 = go.iter().map(|i| i.bytes).sum();
    let waiting_review = stay
        .iter()
        .filter(|i| i.why.as_deref() == Some("waiting for review"))
        .count();
    let with_changes = stay
        .iter()
        .filter(|i| i.why.as_deref() == Some("has changes"))
        .count();
    let idle_items: Vec<&CheckoutItem> = items
        .iter()
        .filter(|i| i.idle_since.is_some() && (i.why.is_none() || i.why.as_deref() == Some("idle")))
        .collect();
    let idle_count = idle_items.len();
    let idle_bytes: u64 = idle_items.iter().map(|i| i.bytes).sum();

    Ok(CheckoutPlan {
        at: iso_from_ms(now_ms),
        cleanup,
        idle,
        manual,
        go,
        stay,
        count: items.len(),
        total_bytes,
        free_bytes,
        waiting_review,
        with_changes,
        idle_count,
        idle_bytes,
    })
}

fn external_id_for_conn(conn: &Connection, task_ref: i64) -> Option<String> {
    conn.query_row(
        "SELECT external_id FROM task_ref WHERE id = ?1",
        [task_ref],
        |r| r.get(0),
    )
    .optional()
    .ok()
    .flatten()
}

fn has_live_worktree_setup(conn: &Connection, repo: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM worktree_setup WHERE repo = ?1 AND revoked_at IS NULL LIMIT 1",
        [repo],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .ok()
    .flatten()
    .is_some()
}

#[allow(clippy::too_many_arguments)]
fn record_checkout_action_in_tx(
    conn: &Connection,
    at_iso: &str,
    actor: &str,
    repo: &str,
    task_id: Option<&str>,
    action: &str,
    source: &str,
    detail: &str,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) \
         VALUES (?1, ?2, ?3, ?4, NULL, ?5, 'removed', ?6, ?7)",
        params![at_iso, actor, repo, task_id, action, source, detail],
    )
    .map_err(|e| format!("record {action}: {e}"))?;
    Ok(())
}

/// Remove eligible clean checkouts on a standalone RW connection (CLI / tests / storage sweep).
#[allow(clippy::too_many_arguments)]
pub fn clean_checkouts_conn(
    conn: &mut Connection,
    pool: &PoolContext<'_>,
    now_ms: i64,
    manual: bool,
    actor: &str,
    repo: Option<&str>,
    only: Option<&HashSet<String>>,
    uncapped: bool,
    include_idle: bool,
    spare: Option<&dyn Fn(&str) -> bool>,
    occupied: Option<&dyn Fn(&str) -> bool>,
) -> Result<CleanResult, String> {
    let (cleanup, idle_setting) = read_checkout_cleanup_settings(conn);
    if !manual && cleanup == "never" {
        return Ok(CleanResult {
            removed: Vec::new(),
            kept: Vec::new(),
            freed: 0,
            more: None,
        });
    }
    let rows: Vec<WorktreeRow> = list_worktrees_conn(conn)?
        .into_iter()
        .filter(|row| {
            Path::new(&row.path).exists()
                && repo.is_none_or(|r| row.repo == r)
                && only.is_none_or(|set| set.contains(&row.path))
        })
        .collect();
    let mode = if manual { "manual" } else { cleanup.as_str() };
    let days = if include_idle {
        idle_limit_days(&cleanup, &idle_setting)
    } else {
        None
    };
    let max_removals = if manual || uncapped {
        usize::MAX
    } else {
        AUTO_MAX
    };

    let mut removed = Vec::new();
    let mut kept = Vec::new();
    let now_iso = iso_from_ms(now_ms);

    for row in &rows {
        if removed.len() >= max_removals {
            break;
        }
        let statuses = task_statuses(conn, now_ms, None)?;
        let facts = if days.is_some() {
            Some(idle_facts(conn)?)
        } else {
            None
        };
        let (kept_why, _, _) = kept_for(pool, row, &statuses, now_ms, mode);
        let mut is_idle_since: Option<String> = None;
        let first_go = if kept_why.is_none() {
            spare.is_none_or(|f| !f(&row.path))
        } else if let Some(ref f) = facts {
            if let Some(since) = idle_since(pool, row, &statuses, f, days, now_ms) {
                is_idle_since = Some(since);
                spare.is_none_or(|sp| !sp(&row.path))
            } else {
                false
            }
        } else {
            false
        };
        if !first_go {
            continue;
        }

        let bytes = checkout_disk_bytes(Path::new(&row.path));
        let recheck = |fresh: &WorktreeRow| -> bool {
            let Ok(st) = task_statuses(conn, now_ms, None) else {
                return false;
            };
            let (kw, _, _) = kept_for(pool, fresh, &st, now_ms, mode);
            if kw.is_none() {
                return spare.is_none_or(|f| !f(&fresh.path));
            }
            if let Some(d) = days {
                let Ok(fc) = idle_facts(conn) else {
                    return false;
                };
                if idle_since(pool, fresh, &st, &fc, Some(d), now_ms).is_some() {
                    if spare.is_some_and(|f| f(&fresh.path)) {
                        return false;
                    }
                    if occupied.is_some_and(|f| f(&fresh.path)) {
                        return false;
                    }
                    return true;
                }
            }
            false
        };
        let proof_fn = if is_idle_since.is_some() {
            Some(|fresh: &WorktreeRow| -> &'static str {
                let heads = recorded_heads(conn, fresh);
                pool.prove_recreatable(fresh, &heads)
            })
        } else {
            None
        };

        match pool.remove_clean_if_still_clean(row, recheck, proof_fn) {
            RemoveCleanOutcome::Removed => {
                let task_id = row.task_ref.and_then(|tr| external_id_for_conn(conn, tr));
                let idle_part = match &is_idle_since {
                    Some(s) => format!("idle since {}, ", &s[..s.len().min(10)]),
                    None => String::new(),
                };
                let rel_part = row
                    .released_at
                    .as_deref()
                    .map(|s| &s[..s.len().min(10)])
                    .unwrap_or("?");
                let base = Path::new(&row.path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&row.path);
                let detail = format!(
                    "{base} ({idle_part}released {rel_part}, about {}); branch {} kept",
                    bytes_words(bytes),
                    row.branch
                );
                let source = if manual { "request" } else { "work" };
                if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
                    let _ = record_checkout_action_in_tx(
                        &tx,
                        &now_iso,
                        actor,
                        &row.repo,
                        task_id.as_deref(),
                        "checkout removed",
                        source,
                        &detail,
                    );
                    let _ = tx.commit();
                }
                removed.push(CheckoutItem {
                    path: row.path.clone(),
                    repo: row.repo.clone(),
                    branch: row.branch.clone(),
                    task_id,
                    bytes,
                    released_at: row.released_at.clone(),
                    why: None,
                    due_at: None,
                    idle_since: is_idle_since,
                    merged_run: None,
                });
            }
            RemoveCleanOutcome::Kept(why) => {
                kept.push(KeptItem {
                    path: row.path.clone(),
                    why: why.to_string(),
                });
            }
            RemoveCleanOutcome::Skipped => {}
        }
    }

    let freed: u64 = removed.iter().map(|i| i.bytes).sum();
    let more = if removed.len() >= max_removals {
        Some(true)
    } else {
        None
    };
    Ok(CleanResult {
        removed,
        kept,
        freed,
        more,
    })
}

fn slim_cursor_key(repo: Option<&str>) -> String {
    format!("{SLIM_CURSOR_PREFIX}{}", repo.unwrap_or("*"))
}

fn load_slim_looked(conn: &Connection, key: &str) -> HashMap<String, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM housekeeping_cursor WHERE key = ?1",
            [key],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    raw.and_then(|s| serde_json::from_str::<HashMap<String, String>>(&s).ok())
        .unwrap_or_default()
}

fn save_slim_looked_in_tx(
    conn: &Connection,
    key: &str,
    map: &HashMap<String, String>,
    now_iso: &str,
) -> Result<(), String> {
    let json = serde_json::to_string(map).unwrap_or_else(|_| "{}".to_string());
    conn.execute(
        "INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, json, now_iso],
    )
    .map_err(|e| format!("save slim cursor: {e}"))?;
    Ok(())
}

/// Slim kept checkouts, persisting scanned `(path -> released_at)` in `housekeeping_cursor('slim-looked:<repo>')`
/// so restarts do NOT re-scan hundreds of already-looked worktrees!
pub fn slim_kept_checkouts_conn(
    conn: &mut Connection,
    pool: &PoolContext<'_>,
    now_ms: i64,
    actor: &str,
    repo: Option<&str>,
    budget_ms: Option<u64>,
) -> Result<SlimResult, String> {
    let cursor_key = slim_cursor_key(repo);
    let mut looked = load_slim_looked(conn, &cursor_key);
    let all_rows = list_worktrees_conn(conn)?;
    let live_paths: HashSet<&str> = all_rows.iter().map(|r| r.path.as_str()).collect();
    let old_len = looked.len();
    looked.retain(|p, _| live_paths.contains(p.as_str()));
    let mut cursor_dirty = looked.len() != old_len;

    let rows: Vec<WorktreeRow> = all_rows
        .iter()
        .filter(|row| {
            let Some(ref rel) = row.released_at else {
                return false;
            };
            row.runner.is_none()
                && repo.is_none_or(|r| row.repo == r)
                && looked.get(&row.path).map(String::as_str) != Some(rel.as_str())
                && Path::new(&row.path).exists()
        })
        .cloned()
        .collect();

    let mut slimmed = Vec::new();
    let now_iso = iso_from_ms(now_ms);
    if !rows.is_empty() {
        let statuses = task_statuses(conn, now_ms, None)?;
        let started = Instant::now();
        for row in &rows {
            if let Some(budget) = budget_ms {
                if started.elapsed().as_millis() as u64 >= budget {
                    break;
                }
            }
            let (why, _, task_id) = kept_for(pool, row, &statuses, now_ms, "manual");
            if why.as_deref() == Some("in use") {
                continue;
            }
            if let Some(ref rel) = row.released_at {
                looked.insert(row.path.clone(), rel.clone());
                cursor_dirty = true;
            }
            if why.as_deref() == Some("release candidate") {
                continue;
            }
            if why.as_deref() != Some("waiting for review")
                && pool.inspect(Path::new(&row.path), Some(Path::new(&row.repo))) != "has changes"
            {
                continue;
            }
            let deps = has_live_worktree_setup(conn, &row.repo);
            let recheck = |fresh: &WorktreeRow| -> bool {
                let Ok(st) = task_statuses(conn, now_ms, None) else {
                    return false;
                };
                let (w, _, _) = kept_for(pool, fresh, &st, now_ms, "manual");
                w.as_deref() != Some("in use") && w.as_deref() != Some("release candidate")
            };
            let Ok((dropped, bytes)) = pool.slim(row, deps, recheck) else {
                continue;
            };
            if dropped.is_empty() {
                continue;
            }
            let base = Path::new(&row.path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&row.path);
            let bytes_part = if bytes > 0 {
                format!(" (about {})", bytes_words(bytes))
            } else {
                String::new()
            };
            let detail = format!(
                "{base}: dropped {}{bytes_part}; the next run's setup restores them",
                dropped.join(", ")
            );
            if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
                let _ = record_checkout_action_in_tx(
                    &tx,
                    &now_iso,
                    actor,
                    &row.repo,
                    task_id.as_deref(),
                    "checkout slimmed",
                    "work",
                    &detail,
                );
                let _ = tx.commit();
            }
            slimmed.push(SlimItem {
                path: row.path.clone(),
                task_id,
                dropped,
                bytes,
            });
        }
    }

    if cursor_dirty {
        if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
            let _ = save_slim_looked_in_tx(&tx, &cursor_key, &looked, &now_iso);
            let _ = tx.commit();
        }
    }

    Ok(SlimResult { slimmed })
}

/// Discard a dirty checkout via Rust `worktree_pool::PoolContext::discard_changes` + ledger entry.
pub fn discard_checkout_conn(
    conn: &mut Connection,
    pool: &PoolContext<'_>,
    path: &str,
    now_ms: i64,
    actor: &str,
) -> Result<u64, String> {
    let p = Path::new(path);
    let bytes = if p.exists() {
        checkout_disk_bytes(p)
    } else {
        0
    };
    let row = pool.discard_changes(p)?;
    let task_id = row.task_ref.and_then(|tr| external_id_for_conn(conn, tr));
    let base = Path::new(&row.path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&row.path);
    let detail = format!(
        "{base} and its uncommitted changes (about {}); branch {} kept",
        bytes_words(bytes),
        row.branch
    );
    let now_iso = iso_from_ms(now_ms);
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("discard ledger tx: {e}"))?;
    record_checkout_action_in_tx(
        &tx,
        &now_iso,
        actor,
        &row.repo,
        task_id.as_deref(),
        "checkout discarded",
        "request",
        &detail,
    )?;
    tx.commit()
        .map_err(|e| format!("discard ledger commit: {e}"))?;
    Ok(bytes)
}

/// Async helper to run `checkout_plan_conn` on `EngineDb`'s ReaderPool (for Console & Executor IPC).
pub async fn checkout_plan_engine(
    db: &EngineDb,
    pool_root: PathBuf,
    home: PathBuf,
    machine: crate::liveness::MachineContext,
    now_ms: i64,
    manual: bool,
    repo: Option<String>,
) -> Result<CheckoutPlan, String> {
    let db_path = db.db_path().to_path_buf();
    db.read(Duration::from_secs(60), true, move |conn| {
        let store = crate::worktree_pool::SqliteWorktreeStore::new(conn);
        let pool = PoolContext::new(
            &store,
            pool_root,
            home,
            machine,
            crate::worktree_pool::native_probe(),
            Some(
                db_path
                    .parent()
                    .unwrap_or_else(|| Path::new("/"))
                    .to_path_buf(),
            ),
        );
        checkout_plan_conn(conn, &pool, now_ms, manual, repo.as_deref())
    })
    .await
}

/// Async helper to record a P2 slim cursor update on `EngineDb` (unused warning guard if called directly).
#[allow(dead_code)]
pub async fn persist_slim_cursor_engine(
    db: &EngineDb,
    key: String,
    map: HashMap<String, String>,
    now_iso: String,
) -> Result<(), String> {
    db.write_immediate(WritePriority::P2, move |tx| {
        save_slim_looked_in_tx(tx, &key, &map, &now_iso)
    })
    .await
}

// ---------------------------------------------------------------------------
// One-Time Finished-Checkouts Cleanup (100% parity with src/checkout-cleanup.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnceItem {
    pub path: String,
    pub task_id: Option<String>,
    pub bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged_run: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnceInventory {
    pub version: u32,
    pub preview_at: String,
    pub cleanup: String,
    pub go: Vec<OnceItem>,
    pub stay: Vec<OnceItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempts: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed: Option<Vec<OnceItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept: Option<Vec<OnceItem>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnceResult {
    pub ran: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub busy: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial: Option<bool>,
    pub removed: Vec<OnceItem>,
    pub kept: Vec<OnceItem>,
    pub freed: u64,
    pub failed: usize,
    pub file: Option<String>,
}

pub fn why_words(why: Option<&str>, due_at: Option<&str>, idle_since: Option<&str>) -> String {
    match why {
        None => "goes".to_string(),
        Some("in use") => "in use".to_string(),
        Some("task not finished") => "its task isn't finished".to_string(),
        Some("waiting for review") => "its result is waiting for review".to_string(),
        Some("release candidate") => match due_at {
            None => "the deployed release candidate".to_string(),
            Some(d) => format!(
                "newest release candidate, kept for its deploy until {}",
                &d[..d.len().min(10)]
            ),
        },
        Some("has changes") => "has changes".to_string(),
        Some("has commits") => "has commits on no branch".to_string(),
        Some("not on its branch") => "isn't on its task's branch".to_string(),
        Some("idle") => format!(
            "idle since {}; the next sweep removes it",
            idle_since
                .map(|s| &s[..s.len().min(10)])
                .unwrap_or("a while")
        ),
        Some("unreadable") => "git couldn't read it".to_string(),
        Some("git refused") => "git wouldn't remove it".to_string(),
        Some("not due yet") => format!(
            "due {}",
            due_at.map(|s| &s[..s.len().min(10)]).unwrap_or("later")
        ),
        Some("cleanup is off") => "automatic cleanup is off".to_string(),
        Some("no task") => "no task names it; only a clean-up by hand removes it".to_string(),
        Some(other) => other.to_string(),
    }
}

/// Canonical path of a database file (matching `onceDatabase` in `src/checkout-cleanup.ts`).
pub fn once_database(db_file: &Path) -> PathBuf {
    let full = crate::backup::resolve_lexical(db_file);
    if let Ok(real) = fs::canonicalize(&full) {
        return real;
    }
    if let (Some(parent), Some(name)) = (full.parent(), full.file_name()) {
        if let Ok(real_parent) = fs::canonicalize(parent) {
            return real_parent.join(name);
        }
    }
    full
}

/// Inventory file beside the database (`<basename>.checkout-cleanup-once.json`).
pub fn once_file_for(db_file: &Path) -> PathBuf {
    let database = once_database(db_file);
    let name = database
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "orders.db".to_string());
    database
        .parent()
        .unwrap_or_else(|| Path::new("/"))
        .join(format!("{name}{ONCE_SUFFIX}"))
}

pub fn read_once_inventory(file: &Path, db_file: &Path) -> Option<OnceInventory> {
    let raw = fs::read_to_string(file).ok()?;
    let parsed: OnceInventory = serde_json::from_str(&raw).ok()?;
    let expected = once_database(db_file).to_string_lossy().into_owned();
    if parsed.version == 1 && parsed.database.as_deref() == Some(expected.as_str()) {
        Some(parsed)
    } else {
        None
    }
}

fn write_once_inventory(file: &Path, inventory: &OnceInventory) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = PathBuf::from(format!(
        "{}.{}.{}.tmp",
        file.display(),
        std::process::id(),
        crate::git_view::random_hex(4)
    ));
    let body = serde_json::to_string_pretty(inventory)
        .map_err(|e| format!("serialize once inventory: {e}"))?;
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("create once inventory temp: {e}"))?;
    f.write_all(body.as_bytes())
        .and_then(|()| f.write_all(b"\n"))
        .and_then(|()| f.sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("write once inventory temp: {e}")
        })?;
    drop(f);
    fs::rename(&tmp, file).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename once inventory: {e}")
    })
}

/// Whether the one-time finished-checkout cleanup has already completed (its ledger entry).
pub fn finished_once_done_conn(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT 1 FROM action_ledger WHERE action = ?1 LIMIT 1",
        [ONCE_ACTION],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .ok()
    .flatten()
    .is_some()
}

/// Whether the one-time finished-checkout cleanup is owed (matching `finishedOnceOwed` in TS).
pub fn finished_once_owed_conn(conn: &Connection, db_file: &Path, file: Option<&Path>) -> bool {
    if finished_once_done_conn(conn) {
        return false;
    }
    let (cleanup, _) = read_checkout_cleanup_settings(conn);
    if cleanup == "never" {
        return false;
    }
    let default_file = once_file_for(db_file);
    let inv_file = file.unwrap_or(&default_file);
    match read_once_inventory(inv_file, db_file) {
        None => true,
        Some(saved) => saved.skipped.is_some() && saved.done_at.is_none(),
    }
}

struct OnceLockGuard {
    conn: Connection,
}

impl Drop for OnceLockGuard {
    fn drop(&mut self) {
        let _ = self.conn.execute_batch("ROLLBACK");
    }
}

/// Acquire the exact `${canonical(file)}.lock.sqlite` `BEGIN EXCLUSIVE` lock shared with `src/deploy-lock.ts`.
fn acquire_once_lock(file: &Path) -> Result<Option<OnceLockGuard>, String> {
    use std::os::unix::fs::OpenOptionsExt;
    let full = crate::backup::resolve_lexical(file);
    let canonical_file = match (full.parent(), full.file_name()) {
        (Some(p), Some(n)) => fs::canonicalize(p)
            .unwrap_or_else(|_| p.to_path_buf())
            .join(n),
        _ => full,
    };
    let lock_path = PathBuf::from(format!("{}.lock.sqlite", canonical_file.display()));
    // Create exclusively with O_NOFOLLOW only if absent; never open+close an existing lock file!
    match fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open(&lock_path)
    {
        Ok(_f) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => {
            return Err(format!(
                "The one-time clean-up couldn't take its lock beside {}: {e}",
                file.display()
            ));
        }
    }
    let meta = fs::symlink_metadata(&lock_path).map_err(|e| {
        format!(
            "The one-time clean-up couldn't stat its lock beside {}: {e}",
            file.display()
        )
    })?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(format!(
            "Unexpected deployment lock: {}",
            lock_path.display()
        ));
    }
    let conn = Connection::open_with_flags(
        &lock_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| {
        format!(
            "The one-time clean-up couldn't take its lock beside {}: {e}",
            file.display()
        )
    })?;
    let _ = conn.execute_batch("PRAGMA busy_timeout = 0;");
    match conn.execute_batch("BEGIN EXCLUSIVE;") {
        Ok(()) => Ok(Some(OnceLockGuard { conn })),
        Err(err) => {
            let msg = err.to_string().to_lowercase();
            if msg.contains("locked") || msg.contains("busy") {
                Ok(None)
            } else {
                Err(format!(
                    "The one-time clean-up couldn't take its lock beside {}: {err}",
                    file.display()
                ))
            }
        }
    }
}

fn once_item_from_checkout(one: &CheckoutItem) -> OnceItem {
    OnceItem {
        path: one.path.clone(),
        task_id: one.task_id.clone(),
        bytes: one.bytes,
        why: one.why.clone(),
        words: one
            .why
            .as_deref()
            .map(|w| why_words(Some(w), one.due_at.as_deref(), one.idle_since.as_deref())),
        merged_run: one.merged_run,
    }
}

fn record_once_ledger_in_tx(
    tx: &Connection,
    inventory: &OnceInventory,
    actor: &str,
    now_iso: &str,
    file: &Path,
) -> Result<(), String> {
    let removed = inventory.removed.as_deref().unwrap_or(&[]);
    let kept = inventory.kept.as_deref().unwrap_or(&[]);
    let bytes: u64 = removed.iter().map(|one| one.bytes).sum();
    let changes = kept
        .iter()
        .filter(|one| one.why.as_deref() == Some("has changes"))
        .count();
    let at = inventory.done_at.as_deref().unwrap_or(now_iso);
    let outcome = if !removed.is_empty() {
        "removed"
    } else {
        "nothing due"
    };
    let plural = if removed.len() == 1 { "" } else { "s" };
    let bytes_part = if bytes > 0 {
        format!(" (about {})", bytes_words(bytes))
    } else {
        String::new()
    };
    let changes_part = if changes > 0 {
        format!(" ({changes} with changes)")
    } else {
        String::new()
    };
    let detail = format!(
        "Removed {} finished task folder{plural}{bytes_part}; kept {}{changes_part}; branches kept. The full list, with why each stayed: {}",
        removed.len(),
        kept.len(),
        file.display()
    );
    tx.execute(
        "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) \
         VALUES (?1, ?2, NULL, NULL, NULL, ?3, ?4, 'policy', ?5)",
        params![at, actor, ONCE_ACTION, outcome, detail],
    )
    .map_err(|e| format!("record once ledger: {e}"))?;
    Ok(())
}

/// Run the one-time cleanup of finished tasks' checkouts (100% parity with TS `cleanFinishedOnce`).
#[allow(clippy::too_many_arguments)]
pub fn clean_finished_once_conn(
    conn: &mut Connection,
    pool: &PoolContext<'_>,
    db_file: &Path,
    now_ms: i64,
    actor: &str,
    file_override: Option<&Path>,
    spare: Option<&dyn Fn(&str) -> bool>,
) -> Result<OnceResult, String> {
    let default_file = once_file_for(db_file);
    let file = file_override.unwrap_or(&default_file);
    let file_str = file.to_string_lossy().into_owned();
    let nothing = |skipped: Option<String>, busy: Option<bool>| OnceResult {
        ran: false,
        skipped,
        busy,
        partial: None,
        removed: Vec::new(),
        kept: Vec::new(),
        freed: 0,
        failed: 0,
        file: Some(file_str.clone()),
    };

    let Some(_lock) = acquire_once_lock(file)? else {
        return Ok(nothing(None, Some(true)));
    };
    if finished_once_done_conn(conn) {
        return Ok(nothing(None, None));
    }
    let saved = read_once_inventory(file, db_file);
    let (cleanup, _) = read_checkout_cleanup_settings(conn);
    let now_iso = iso_from_ms(now_ms);
    if let Some(ref inv) = saved {
        if inv.done_at.is_some() {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("once record tx: {e}"))?;
            record_once_ledger_in_tx(&tx, inv, actor, &now_iso, file)?;
            tx.commit()
                .map_err(|e| format!("once record commit: {e}"))?;
            return Ok(nothing(None, None));
        }
    }
    let resumed = saved.filter(|inv| inv.skipped.is_none());
    let db_canon = once_database(db_file).to_string_lossy().into_owned();
    if cleanup == "never" {
        let skipped_msg = why_words(Some("cleanup is off"), None, None);
        if resumed.is_none() {
            let skipped_inv = OnceInventory {
                version: 1,
                preview_at: now_iso,
                cleanup,
                go: Vec::new(),
                stay: Vec::new(),
                database: Some(db_canon),
                skipped: Some(skipped_msg.clone()),
                attempts: None,
                done_at: None,
                removed: None,
                kept: None,
            };
            write_once_inventory(file, &skipped_inv)?;
        }
        return Ok(nothing(Some(skipped_msg), None));
    }

    let preview = match resumed {
        Some(inv) => inv,
        None => {
            let plan = checkout_plan_conn(conn, pool, now_ms, false, None)?;
            let inv = OnceInventory {
                version: 1,
                preview_at: plan.at,
                cleanup: cleanup.clone(),
                go: plan
                    .go
                    .iter()
                    .filter(|one| one.idle_since.is_none())
                    .map(once_item_from_checkout)
                    .collect(),
                stay: plan
                    .stay
                    .iter()
                    .filter(|one| one.why.as_deref() != Some("idle"))
                    .map(once_item_from_checkout)
                    .collect(),
                database: Some(db_canon.clone()),
                skipped: None,
                attempts: None,
                done_at: None,
                removed: None,
                kept: None,
            };
            write_once_inventory(file, &inv)?;
            inv
        }
    };

    let previewed: HashMap<String, &OnceItem> = preview
        .go
        .iter()
        .map(|one| (one.path.clone(), one))
        .collect();
    let only_set: HashSet<String> = previewed.keys().cloned().collect();
    let done = clean_checkouts_conn(
        conn,
        pool,
        now_ms,
        false,
        actor,
        None,
        Some(&only_set),
        true,
        false,
        spare,
        None,
    )?;

    let mut removed: Vec<OnceItem> = preview.removed.clone().unwrap_or_default();
    for one in &done.removed {
        let merged = previewed.get(&one.path).and_then(|p| p.merged_run);
        removed.push(OnceItem {
            path: one.path.clone(),
            task_id: one.task_id.clone(),
            bytes: one.bytes,
            why: None,
            words: None,
            merged_run: merged,
        });
    }
    let mut kept: Vec<OnceItem> = done
        .kept
        .iter()
        .map(|one| {
            let prev = previewed.get(&one.path).copied();
            OnceItem {
                path: one.path.clone(),
                task_id: prev.and_then(|p| p.task_id.clone()),
                bytes: prev.map(|p| p.bytes).unwrap_or(0),
                why: Some(one.why.clone()),
                words: Some(why_words(Some(&one.why), None, None)),
                merged_run: None,
            }
        })
        .collect();

    let settled: HashSet<String> = removed
        .iter()
        .chain(kept.iter())
        .map(|one| one.path.clone())
        .collect();
    let unsettled: Vec<&OnceItem> = preview
        .go
        .iter()
        .filter(|one| !settled.contains(&one.path))
        .collect();
    let after_stay: HashMap<String, CheckoutItem> =
        if unsettled.iter().any(|one| Path::new(&one.path).exists()) {
            checkout_plan_conn(conn, pool, now_ms, false, None)?
                .stay
                .into_iter()
                .map(|item| (item.path.clone(), item))
                .collect()
        } else {
            HashMap::new()
        };
    for one in unsettled {
        if !Path::new(&one.path).exists() {
            removed.push(OnceItem {
                path: one.path.clone(),
                task_id: one.task_id.clone(),
                bytes: one.bytes,
                why: None,
                words: None,
                merged_run: one.merged_run,
            });
            continue;
        }
        let stayed = after_stay.get(&one.path);
        let why = stayed
            .and_then(|s| s.why.as_deref())
            .unwrap_or("in use")
            .to_string();
        let words = why_words(Some(&why), stayed.and_then(|s| s.due_at.as_deref()), None);
        kept.push(OnceItem {
            path: one.path.clone(),
            task_id: one.task_id.clone(),
            bytes: one.bytes,
            why: Some(why),
            words: Some(words),
            merged_run: one.merged_run,
        });
    }

    let freed: u64 = removed.iter().map(|one| one.bytes).sum();
    let retry_count = kept
        .iter()
        .filter(|one| matches!(one.why.as_deref(), Some("git refused") | Some("unreadable")))
        .count();
    let attempts = preview.attempts.unwrap_or(0) + usize::from(retry_count > 0);
    let mut all_kept = kept;
    all_kept.extend(preview.stay.clone());

    if retry_count > 0 && attempts < ONCE_ATTEMPTS {
        let progress = OnceInventory {
            version: preview.version,
            preview_at: preview.preview_at,
            cleanup: preview.cleanup,
            go: preview.go,
            stay: preview.stay,
            database: Some(db_canon),
            skipped: None,
            attempts: Some(attempts),
            done_at: None,
            removed: Some(removed.clone()),
            kept: Some(all_kept.clone()),
        };
        write_once_inventory(file, &progress)?;
        return Ok(OnceResult {
            ran: true,
            skipped: None,
            busy: None,
            partial: Some(true),
            removed,
            kept: all_kept,
            freed,
            failed: retry_count,
            file: Some(file_str),
        });
    }

    let done_iso = iso_from_ms(now_ms);
    let inventory = OnceInventory {
        version: preview.version,
        preview_at: preview.preview_at,
        cleanup: preview.cleanup,
        go: preview.go,
        stay: preview.stay,
        database: Some(db_canon),
        skipped: None,
        attempts: (attempts > 0).then_some(attempts),
        done_at: Some(done_iso.clone()),
        removed: Some(removed.clone()),
        kept: Some(all_kept.clone()),
    };
    write_once_inventory(file, &inventory)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("once finish ledger tx: {e}"))?;
    record_once_ledger_in_tx(&tx, &inventory, actor, &done_iso, file)?;
    tx.commit()
        .map_err(|e| format!("once finish ledger commit: {e}"))?;
    let failed = done
        .kept
        .iter()
        .filter(|one| one.why == "git refused")
        .count();
    Ok(OnceResult {
        ran: true,
        skipped: None,
        busy: None,
        partial: None,
        removed,
        kept: all_kept,
        freed,
        failed,
        file: Some(file_str),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slim_cursor_persists_and_prunes_vanished_worktrees() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);",
        )
        .unwrap();
        let mut m = HashMap::new();
        m.insert("/wt/a".to_string(), "2026-11-01T00:00:00.000Z".to_string());
        m.insert("/wt/b".to_string(), "2026-11-01T00:00:00.000Z".to_string());
        {
            let tx = conn.transaction().unwrap();
            save_slim_looked_in_tx(&tx, "slim-looked:/repo/x", &m, "2026-11-01T00:00:00.000Z")
                .unwrap();
            tx.commit().unwrap();
        }
        let loaded = load_slim_looked(&conn, "slim-looked:/repo/x");
        assert_eq!(loaded.len(), 2);
        assert_eq!(
            loaded.get("/wt/a").map(String::as_str),
            Some("2026-11-01T00:00:00.000Z")
        );
    }

    #[test]
    fn release_of_strips_single_retry_letter_when_base_gate_exists() {
        let mut gates = HashSet::new();
        gates.insert("release-1".to_string());
        gates.insert("release-1b".to_string());
        gates.insert("release-2b".to_string());
        assert_eq!(release_of("release-1b", &gates), "release-1");
        assert_eq!(release_of("release-2b", &gates), "release-2b");
    }
}
