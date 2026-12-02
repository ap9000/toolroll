//! Multi-agent handoff, coordinator switching, and relay-chain models (`GET /engine/tasks/:id/handoff-preview`,
//! `POST /engine/tasks/:id/handoff`, `POST /engine/direct-chats/:id/handoff`, `POST /engine/lead/provider`).
//! Decoded defensively without `deny_unknown_fields` so server additions never break older clients.
use serde::{Deserialize, Serialize};

/// A ready agent offered as a handoff target in `GET /engine/tasks/:id/handoff-preview`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HandoffReadyAgent {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub model: Option<String>,
}

/// Preview packet returned by `GET /engine/tasks/:id/handoff-preview`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentHandoffPreview {
    #[serde(default)]
    pub task_id: String,
    #[serde(default)]
    pub from_agent: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub changed_files: usize,
    #[serde(default)]
    pub insertions: i64,
    #[serde(default)]
    pub deletions: i64,
    #[serde(default)]
    pub check_status: Option<String>,
    #[serde(default)]
    pub relay_chain: Vec<String>,
    #[serde(default)]
    pub ready_agents: Vec<HandoffReadyAgent>,
}

/// Outcome returned by `POST /engine/tasks/:id/handoff` or `POST /engine/direct-chats/:id/handoff`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentHandoffOutcome {
    #[serde(default)]
    pub ok: bool,
    #[serde(default, alias = "threadId")]
    pub task_id: String,
    #[serde(default)]
    pub from_agent: String,
    #[serde(default)]
    pub to_agent: String,
    #[serde(default)]
    pub relay_chain: Vec<String>,
    #[serde(default)]
    pub message: Option<String>,
}

/// Canonical short display label for an agent id (`"gemini"` -> `"Gemini / Neon"`, `"claude"` -> `"Claude"`, etc.).
pub fn agent_display_name(id: &str) -> String {
    match id.trim().to_ascii_lowercase().as_str() {
        "gemini" | "antigravity" => "Gemini / Neon".into(),
        "neon" => "Neon".into(),
        "claude" | "claude-code" => "Claude".into(),
        "codex" | "openai" => "Codex".into(),
        "pi" | "pi-coding-agent" => "Pi".into(),
        "grok" | "xai" => "Grok".into(),
        "copilot" | "github-copilot" => "Copilot".into(),
        "kiro" => "Kiro".into(),
        "amp" => "Amp".into(),
        "droid" => "Droid".into(),
        "openrouter" => "OpenRouter".into(),
        "opencode" => "OpenCode".into(),
        "cursor" => "Cursor".into(),
        "cline" => "Cline".into(),
        "qwen" => "Qwen".into(),
        "goose" => "Goose".into(),
        "" => "Agent".into(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
                None => "Agent".into(),
            }
        }
    }
}

/// Compact relay-chip label for an agent id (`"gemini"` / `"neon"` -> `"Neon"`, `"claude"` -> `"Claude"`, etc.).
pub fn relay_chip_name(id: &str) -> String {
    let trimmed = id.trim();
    match trimmed.to_ascii_lowercase().as_str() {
        "gemini" | "neon" | "antigravity" | "gemini 4 neon" | "gemini / neon" => "Neon".into(),
        "claude" | "claude code" | "claude-code" => "Claude".into(),
        "codex" => "Codex".into(),
        "pi" | "pi-coding-agent" => "Pi".into(),
        "grok" => "Grok".into(),
        "copilot" => "Copilot".into(),
        "kiro" => "Kiro".into(),
        "amp" => "Amp".into(),
        "droid" => "Droid".into(),
        "openrouter" => "OpenRouter".into(),
        "" => "Agent".into(),
        _ => trimmed.to_string(),
    }
}

/// Coordinator display label for the Lead Chat header (`"gemini"` -> `"Gemini 4 Neon"`, etc.).
pub fn coordinator_display_name(id: &str, name: Option<&str>, model: Option<&str>) -> String {
    match id.trim().to_ascii_lowercase().as_str() {
        "gemini" | "neon" | "antigravity" => {
            if let Some(m) = model.filter(|m| !m.trim().is_empty()) {
                if m.to_ascii_lowercase().contains("neon") {
                    "Gemini 4 Neon".into()
                } else {
                    format!("Gemini ({})", m.trim())
                }
            } else {
                "Gemini 4 Neon".into()
            }
        }
        "claude" => "Claude".into(),
        "codex" => "Codex".into(),
        "pi" | "pi-coding-agent" => "Pi".into(),
        "grok" => "Grok".into(),
        "copilot" => "Copilot".into(),
        "kiro" => "Kiro".into(),
        "amp" => "Amp".into(),
        "droid" => "Droid".into(),
        "openrouter" => "OpenRouter".into(),
        _ => name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| agent_display_name(id)),
    }
}

/// Format an agent relay chain as `"Neon ▸ Claude ▸ Codex"`.
pub fn format_relay_chain(chain: &[String]) -> String {
    chain
        .iter()
        .map(|s| relay_chip_name(s))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ▸ ")
}
