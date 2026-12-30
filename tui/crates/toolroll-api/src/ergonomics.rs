//! Wave 2A ergonomics & parity models:
//! - 60s Lead Chat Take Back (`POST /engine/chat/take-back` / `POST /chat/take-back`)
//! - Standing Directions (`GET /engine/directions`, `POST /engine/directions`)
//!
//! Decoded defensively without `deny_unknown_fields` so server additions never break older clients.
use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

/// One durable Standing Direction returned by `GET /engine/directions` or `POST /engine/directions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StandingDirection {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub text: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

/// Outcome of `GET /engine/directions` (with graceful `Unsupported` fallback on 404/405).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
pub enum DirectionsListOutcome {
    Listed {
        #[serde(default)]
        directions: Vec<StandingDirection>,
        scopes: Option<Vec<String>>,
    },
    #[serde(skip)]
    Unsupported,
}

/// Outcome of `POST /engine/directions` (with graceful `Unsupported` fallback on 404/405).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DirectionAddOutcome {
    Added(StandingDirection),
    Unsupported,
    Refused(String),
}

/// Outcome of `POST /engine/chat/take-back` (or `POST /chat/take-back`), with graceful 404/405 fallback.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatTakeBackOutcome {
    TakenBack {
        message_id: Option<i64>,
        restored_text: String,
    },
    Unsupported,
    Refused(String),
}
