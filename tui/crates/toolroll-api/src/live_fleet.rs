//! Live worktree diffs and Live Fleet overview models (`GET /agents/live`, `GET /agents/live/run/<id>/diff`).
//! Decoded defensively without `deny_unknown_fields` so newer backend fields (like optional `live: bool` or
//! PeekSummary additions) never break older or mismatched clients.
use crate::models::{DiffFile, DiffTotals, FileHunks, ResultDiff, ResultDiffFile, API_VERSION};
use serde::{Deserialize, Serialize};

/// Live worktree diff index returned by `GET /agents/live/run/<id>/diff`.
/// Matches `ResultDiff` plus optional `live: bool` (defaults to `true` when returned from the live endpoint).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRunDiff {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub task: String,
    #[serde(default)]
    pub run: Option<i64>,
    #[serde(default)]
    pub totals: Option<DiffTotals>,
    #[serde(default)]
    pub files: Vec<DiffFile>,
    #[serde(default)]
    pub patch_truncated: bool,
    #[serde(default)]
    pub problem: Option<String>,
    #[serde(default)]
    pub live: Option<bool>,
}

impl LiveRunDiff {
    /// Convert into the standard `ResultDiff` used by the Diff tab, plus whether this diff is live worktree state.
    pub fn into_result_diff(self, fallback_task: &str, fallback_run: i64) -> (ResultDiff, bool) {
        let is_live = self.live.unwrap_or(true);
        let task = if self.task.is_empty() {
            fallback_task.to_string()
        } else {
            self.task
        };
        let run = self.run.or(Some(fallback_run));
        (
            ResultDiff {
                version: self.version,
                task,
                run,
                totals: self.totals,
                files: self.files,
                evidence: None,
                patch_truncated: self.patch_truncated,
                problem: self.problem,
            },
            is_live,
        )
    }
}

/// Live worktree file hunks returned by `GET /agents/live/run/<id>/diff?file=<n>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRunDiffFile {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub task: String,
    #[serde(default)]
    pub run: Option<i64>,
    pub file: FileHunks,
    #[serde(default)]
    pub lines_truncated: bool,
    #[serde(default)]
    pub live: Option<bool>,
}

impl LiveRunDiffFile {
    pub fn into_result_diff_file(
        self,
        fallback_task: &str,
        fallback_run: i64,
    ) -> (ResultDiffFile, bool) {
        let is_live = self.live.unwrap_or(true);
        let task = if self.task.is_empty() {
            fallback_task.to_string()
        } else {
            self.task
        };
        let run = self.run.unwrap_or(fallback_run);
        (
            ResultDiffFile {
                version: self.version,
                task,
                run,
                file: self.file,
                lines_truncated: self.lines_truncated,
            },
            is_live,
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FleetActivity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_overlap: Option<String>,
}

/// A single agent entry from `GET /agents/live`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LiveFleetTile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen: Option<bool>,
    #[serde(default, alias = "id")]
    pub run_id: i64,
    #[serde(default)]
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub role: String,
    #[serde(default, alias = "agent")]
    pub provider: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub now: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<FleetActivity>,
    #[serde(default)]
    pub subagent_count: usize,
    #[serde(default)]
    pub changed_files: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rss_bytes: Option<u64>,
    #[serde(default)]
    pub insertions: Option<i64>,
    #[serde(default)]
    pub deletions: Option<i64>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub ended_at: Option<String>,
    #[serde(default)]
    pub why: Option<String>,
    #[serde(default)]
    pub stuck_why: Option<String>,
    #[serde(default)]
    pub quiet_since: Option<String>,
    #[serde(default)]
    pub local: Option<bool>,
    #[serde(default)]
    pub parent_run: Option<i64>,
    #[serde(default)]
    pub task_href: Option<String>,
    #[serde(default)]
    pub coordinator: Option<String>,
    #[serde(default)]
    pub relay_chain: Vec<String>,
}

/// Fleet snapshot returned by `GET /agents/live`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LiveFleetResponse {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub tiles: Vec<LiveFleetTile>,
}

fn default_version() -> u32 {
    API_VERSION
}
