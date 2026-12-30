use crate::models::{ApprovalCard, LinkRedemption, LiveRecord, StepWaiting, Waiting};
use serde::{Deserialize, Serialize};
use std::fmt;

pub(crate) fn build_attempt() -> String {
    "build".into()
}

/// `true` and nothing else (a discriminant the JSON carries).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "bool", into = "bool")]
pub struct TrueOnly;

impl TryFrom<bool> for TrueOnly {
    type Error = &'static str;
    fn try_from(b: bool) -> Result<Self, Self::Error> {
        b.then_some(TrueOnly).ok_or("expected true")
    }
}

impl From<TrueOnly> for bool {
    fn from(_: TrueOnly) -> bool {
        true
    }
}

/// `false` and nothing else.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "bool", into = "bool")]
pub struct FalseOnly;

impl TryFrom<bool> for FalseOnly {
    type Error = &'static str;
    fn try_from(b: bool) -> Result<Self, Self::Error> {
        (!b).then_some(FalseOnly).ok_or("expected false")
    }
}

impl From<FalseOnly> for bool {
    fn from(_: FalseOnly) -> bool {
        false
    }
}

/// Live work snapshot (`LeadWorkNow`) carried on `event: turn` frames.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTurnWork {
    #[serde(default)]
    pub v: i64,
    #[serde(default)]
    pub parts: Vec<crate::models::LeadWorkPart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now: Option<String>,
}

fn deserialize_live_work<'de, D>(deserializer: D) -> Result<Option<LiveTurnWork>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    let Some(serde_json::Value::Object(map)) = raw else {
        return Ok(None);
    };
    let v = map.get("v").and_then(|x| x.as_i64()).unwrap_or(1);
    let now = map.get("now").and_then(|x| x.as_str()).map(str::to_owned);
    let parts = map
        .get("parts")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|one| {
                    serde_json::from_value::<crate::models::LeadWorkPart>(one.clone()).ok()
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(Some(LiveTurnWork { v, parts, now }))
}

/// A live reply snapshot carried on `GET /live?room=chat` as `event: turn`.
/// When no turn is running, the server sends `{"room":"chat","state":"idle"}`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTurn {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_started_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<i64>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub steps: Vec<LiveTurnStep>,
    #[serde(default)]
    pub phase: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub done: bool,
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub stopped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_live_work"
    )]
    pub work: Option<LiveTurnWork>,
}

impl LiveTurn {
    /// True when the server sent `{"state":"idle"}` (no active turn).
    pub fn is_idle(&self) -> bool {
        self.state.as_deref() == Some("idle")
            || (!self.done
                && self.phase.is_empty()
                && self.status.is_empty()
                && self.text.is_empty()
                && self.steps.is_empty()
                && self.work.is_none())
    }

    /// True when this turn ended because the person stopped it.
    pub fn is_stopped(&self) -> bool {
        self.done && (self.stopped || self.reason.as_deref() == Some("stopped"))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTurnStep {
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub tool_calls: Vec<LiveTurnTool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTurnTool {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub summary: Option<String>,
}

impl LiveRecord {
    /// The subagent stream a record belongs to (None: the run's own).
    pub fn stream(&self) -> Option<i64> {
        match self {
            LiveRecord::Open { s, .. }
            | LiveRecord::Start { s, .. }
            | LiveRecord::Progress { s, .. }
            | LiveRecord::Reviewer { s, .. }
            | LiveRecord::Say { s, .. }
            | LiveRecord::Step { s, .. }
            | LiveRecord::Done { s, .. }
            | LiveRecord::Cut { s, .. }
            | LiveRecord::Cap { s, .. } => *s,
            LiveRecord::Child { s, .. } | LiveRecord::End { s, .. } => Some(*s),
            LiveRecord::Over {} | LiveRecord::You { .. } => None,
        }
    }
}

impl StepWaiting {
    /// As a Work row says it.
    pub fn facts(&self) -> Waiting {
        Waiting {
            retry_at: self.retry_at.clone(),
            last_failure: self.last_failure.clone(),
            attempt: self.attempt.clone(),
        }
    }
}

impl fmt::Debug for ApprovalCard {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // The nonce is a single-use form token: never printed.
        f.debug_struct("ApprovalCard")
            .field("task", &self.task)
            .field("key", &self.key)
            .field("digest", &self.digest)
            .field("nonce", &self.nonce.as_ref().map(|_| "<held>"))
            .field("terms", &self.terms.len())
            .field("problem", &self.problem)
            .finish()
    }
}

impl fmt::Debug for LinkRedemption {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "LinkRedemption {{ version: {}, account: {:?}, cookie: <{} chars>, csrf: <held>, key: <held>, epoch: <{} chars> }}",
            self.version,
            self.account,
            self.cookie.value.len(),
            self.epoch.len()
        )
    }
}
