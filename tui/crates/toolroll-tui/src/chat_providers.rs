//! Universal Coordinator (Lead provider) switcher: dynamically lists all detected local/API agents
//! from `GET /engine/agents` (Gemini, Claude, Codex, Grok, Copilot, Kiro, Amp, Droid, OpenRouter, …),
//! showing Ready agents first, and switches the active Coordinator live via `POST /engine/lead/provider`
//! (with graceful fallback to legacy `POST /settings/lead/on`).
use crate::app::{App, Effect, Mode, Tone};
use crate::sheet;
use crate::text::{clean, fit, width, wrap};
use crate::theme::{dim, failed, ink, line, marks, passed, running, selected, tab_off, tab_on};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::{
    layout::Rect,
    style::Modifier,
    text::{Line, Span},
    widgets::Paragraph,
    Frame,
};
use toolroll_api::{agent_display_name, coordinator_display_name, LeadChat};

/// A detected agent/provider that can act as Toolroll's central Coordinator (Lead).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CoordinatorProvider {
    pub id: String,
    pub name: String,
    pub model: Option<String>,
    pub state: String,
    pub ready: bool,
}

impl CoordinatorProvider {
    pub fn new(
        id: impl Into<String>,
        name: impl Into<String>,
        model: Option<String>,
        state: impl Into<String>,
        ready: bool,
    ) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            model,
            state: state.into(),
            ready,
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// Label shown in the Lead Chat header (e.g. `Gemini 4 Neon`, `Claude`, `Codex`, `Grok`).
    pub fn header_label(&self) -> String {
        coordinator_display_name(&self.id, Some(&self.name), self.model.as_deref())
    }

    /// True when this provider can be selected directly without running install/sign-in setup first.
    pub fn is_selectable(&self) -> bool {
        self.ready || matches!(self.state.as_str(), "signed-in" | "unknown")
    }
}

fn canonical_order(id: &str) -> u8 {
    match id.to_ascii_lowercase().as_str() {
        "gemini" | "neon" | "antigravity" => 0,
        "claude" => 1,
        "codex" => 2,
        "pi" | "pi-coding-agent" => 3,
        "grok" => 4,
        "copilot" => 5,
        "kiro" => 6,
        "amp" => 7,
        "droid" => 8,
        "openrouter" => 9,
        _ => 10,
    }
}

fn state_tier(ready: bool, state: &str) -> u8 {
    if ready {
        0
    } else {
        match state {
            "signed-in" => 1,
            "unknown" => 2,
            "signed-out" => 3,
            "not-installed" => 4,
            _ => 5,
        }
    }
}

pub(crate) fn display_name_for_row(id: &str, raw_name: &str) -> String {
    match id.to_ascii_lowercase().as_str() {
        "gemini" | "neon" | "antigravity" => "Gemini".into(),
        "claude" => "Claude".into(),
        "codex" => "Codex".into(),
        "pi" | "pi-coding-agent" => "Pi".into(),
        "grok" => "Grok".into(),
        "copilot" => "Copilot".into(),
        "kiro" => "Kiro".into(),
        "amp" => "Amp".into(),
        "droid" => "Droid".into(),
        "openrouter" => "OpenRouter".into(),
        _ => {
            let c = clean(raw_name);
            if c.is_empty() {
                toolroll_api::agent_display_name(id)
            } else {
                c
            }
        }
    }
}

/// Build the ordered list of Coordinator providers from the latest `GET /engine/agents` check,
/// sorting `Ready` agents first and capping at 9 quick-pick entries.
pub fn available_providers(app: &App) -> Vec<CoordinatorProvider> {
    let Some(agents) = app.chat.checked_providers.as_ref().or(app.agents.as_ref()) else {
        return vec![];
    };
    let hide_legacy_gemini = agents.agents.iter().any(|r| r.id == "antigravity");
    let mut list: Vec<CoordinatorProvider> = agents
        .agents
        .iter()
        .filter(|row| !(hide_legacy_gemini && row.id == "gemini"))
        .map(|row| {
            let model = if row.id.eq_ignore_ascii_case("gemini")
                || row.id.eq_ignore_ascii_case("antigravity")
            {
                Some("gemini-4-neon".into())
            } else if row.id.eq_ignore_ascii_case("pi")
                || row.id.eq_ignore_ascii_case("pi-coding-agent")
            {
                Some("default".into())
            } else {
                None
            };
            CoordinatorProvider {
                id: row.id.clone(),
                name: display_name_for_row(&row.id, &row.name),
                model,
                state: row.state.clone(),
                ready: row.ready,
            }
        })
        .collect();
    list.sort_by(|a, b| {
        state_tier(a.ready, &a.state)
            .cmp(&state_tier(b.ready, &b.state))
            .then_with(|| canonical_order(&a.id).cmp(&canonical_order(&b.id)))
            .then_with(|| a.name.cmp(&b.name))
    });
    list.truncate(9);
    list
}

fn provider_issue(data: &LeadChat) -> Option<&str> {
    // The deployed console exposes its own failure copy in this field. Never route
    // spend reconciliation, expired Toolroll sessions or an agent's reply into this picker.
    let words = data.problem.as_deref()?;
    if data.busy || words.contains("chat is paused") {
        return None;
    }
    [
        "The chat provider couldn't answer",
        "The chat provider turned the request down",
        "The chat app the lead uses isn't installed",
        "the lead is off",
        "no openrouter-api key",
        "no anthropic-api key",
        "no pinned price for ",
    ]
    .iter()
    .any(|prefix| words.starts_with(prefix))
    .then_some(words)
}

pub(crate) fn restore_submission(app: &mut App) {
    if app.chat.draft.is_empty() {
        if let Some(text) = &app.chat.last_submission {
            app.chat.draft = text.clone();
            if matches!(app.mode, Mode::ChatCompose(_)) {
                app.mode = Mode::ChatCompose(text.clone());
            }
        }
    }
}

pub(crate) fn offer_recovery(app: &mut App) -> Vec<Effect> {
    let Some(data) = &app.chat.data else {
        return vec![];
    };
    let Some(words) = provider_issue(data) else {
        app.chat.seen_provider_issue = None;
        return vec![];
    };
    if !app.chat_focused()
        || !matches!(app.mode, Mode::ChatCompose(_) | Mode::Normal)
        || app.agents_screen.is_some()
    {
        return vec![];
    }
    let last = data.messages.last();
    let issue = (
        data.room.clone(),
        data.session,
        last.map(|m| m.id),
        words.to_owned(),
    );
    if app.chat.seen_provider_issue.as_ref() == Some(&issue) {
        return vec![];
    }
    app.chat.seen_provider_issue = Some(issue);
    app.status = None;
    if let Some(operator) = last.filter(|m| m.role == "operator") {
        app.chat.last_submission = Some(operator.text.clone());
    }
    restore_submission(app);
    open_providers(app)
}

pub(crate) fn open_providers(app: &mut App) -> Vec<Effect> {
    if let Mode::ChatCompose(text) = &app.mode {
        app.chat.draft = text.clone();
    }
    app.chat.provider_selected = 0;
    app.mode = Mode::LeadProviders(None);
    check_providers(app)
}

fn check_providers(app: &mut App) -> Vec<Effect> {
    if app.chat.checking_providers {
        return vec![];
    }
    app.chat.checking_providers = true;
    app.chat.checked_providers = None;
    app.chat.provider_problem = None;
    vec![Effect::CheckLeadProviders]
}

fn choose_provider(app: &mut App, provider: CoordinatorProvider) -> Vec<Effect> {
    if provider.is_selectable() {
        app.mode = Mode::LeadProviders(Some(provider));
        vec![]
    } else {
        let id = provider.id.clone();
        let fx = crate::agents::open(app);
        if let Some(screen) = &mut app.agents_screen {
            screen.agent = Some(id);
        }
        fx
    }
}

pub(crate) fn provider_key(
    app: &mut App,
    chosen: Option<CoordinatorProvider>,
    key: crossterm::event::KeyCode,
) -> Vec<Effect> {
    use crossterm::event::KeyCode::*;
    if key == Esc {
        app.mode = if chosen.is_some() {
            Mode::LeadProviders(None)
        } else if app.chat_visible() {
            Mode::ChatCompose(app.chat.draft.clone())
        } else {
            Mode::Normal
        };
        return vec![];
    }
    if app.chat.switching_provider {
        return vec![];
    }
    if let Some(plan) = chosen {
        if key == Enter {
            app.chat.switching_provider = true;
            app.mode = Mode::LeadProviders(None);
            return vec![Effect::SwitchLead(plan)];
        }
        return vec![];
    }
    let providers = available_providers(app);
    match key {
        Char('j') | Down => {
            if !providers.is_empty() {
                app.chat.provider_selected =
                    (app.chat.provider_selected + 1).min(providers.len() - 1);
            }
            vec![]
        }
        Char('k') | Up => {
            app.chat.provider_selected = app.chat.provider_selected.saturating_sub(1);
            vec![]
        }
        Enter => {
            if let Some(plan) = providers.get(app.chat.provider_selected).cloned() {
                choose_provider(app, plan)
            } else {
                vec![]
            }
        }
        Char(d @ '1'..='9') => {
            let idx = (d as u8 - b'1') as usize;
            if let Some(plan) = providers.get(idx).cloned() {
                app.chat.provider_selected = idx;
                choose_provider(app, plan)
            } else {
                vec![]
            }
        }
        Char('r') => check_providers(app),
        Char('a') => crate::agents::open(app),
        Char('w') => vec![Effect::OpenPage("lead-providers")],
        _ => vec![],
    }
}

pub(crate) fn draw_providers(f: &mut Frame, app: &mut App, area: Rect) {
    use crossterm::event::KeyCode::{Char, Enter, Esc};
    let Mode::LeadProviders(chosen) = app.mode.clone() else {
        return;
    };
    let w = area.width.saturating_sub(2).min(78);
    // The shared dialog uses one border cell and one padding cell on each side.
    let width = usize::from(w.saturating_sub(4)).max(1);
    let mut rows = Vec::new();
    let mut actions = Vec::new();
    let mut add = |words: String, style, key| {
        let start = rows.len();
        for s in wrap(&words, width) {
            rows.push(Line::from(Span::styled(s, style)));
        }
        if let Some(code) = key {
            actions.push((start as u16, (rows.len() - start) as u16, code));
        }
    };
    if let Some(plan) = chosen {
        add(
            format!("Switch Coordinator to {}?", plan.header_label()),
            ink().add_modifier(Modifier::BOLD),
            None,
        );
        add(
            "Lead will coordinate across projects using this agent. Older consoles may fall back to the membership switch (50 turns/day)."
                .into(),
            dim(),
            None,
        );
        add(
            "Your message will wait for you to send it.".into(),
            dim(),
            None,
        );
        add(
            format!("Enter   Use {}", plan.header_label()),
            selected(),
            Some(Enter),
        );
    } else if app.chat.switching_provider {
        add("Switching active Coordinator…".into(), ink(), None);
    } else {
        if app.chat.data.as_ref().and_then(provider_issue).is_some() {
            add(
                "Lead needs a working Coordinator.".into(),
                ink().add_modifier(Modifier::BOLD),
                None,
            );
        } else if let Some(active) = &app.chat.active_coordinator {
            add(format!("Active Coordinator: {active}"), dim(), None);
        }
        if let Some(problem) = &app.chat.provider_problem {
            add(crate::text::fit(&clean(problem), width * 2), failed(), None);
        }
        add(
            if app.chat.checking_providers {
                "Checking local agents…"
            } else {
                "Ready agents first · 1-9 or j/k + Enter to switch"
            }
            .into(),
            dim(),
            None,
        );
        let providers = available_providers(app);
        let sel = app
            .chat
            .provider_selected
            .min(providers.len().saturating_sub(1));
        app.chat.provider_selected = sel;
        if providers.is_empty() && !app.chat.checking_providers {
            add(
                "No agents detected yet. Press r to check again.".into(),
                dim(),
                None,
            );
        }
        let max_shown = usize::from(area.height.saturating_sub(11)).clamp(2, 9);
        let top = sel.saturating_sub(max_shown.saturating_sub(1));
        for (i, plan) in providers.iter().enumerate().skip(top).take(max_shown) {
            let key_char = char::from_digit((i + 1) as u32, 10).unwrap_or('9');
            let words = if plan.ready {
                "Ready · select"
            } else {
                match plan.state.as_str() {
                    "signed-in" => "Signed in · select",
                    "unknown" => "Sign-in unverified · check on switch",
                    "signed-out" => "Sign in",
                    "not-installed" => "Install",
                    _ => "Unavailable",
                }
            };
            let style = if i == sel {
                selected()
            } else if plan.ready {
                passed()
            } else if plan.is_selectable() {
                ink()
            } else {
                dim()
            };
            add(
                format!("{key_char}   {} · {words}", plan.name()),
                style,
                Some(Char(key_char)),
            );
        }
        add(" ".into(), dim(), None);
        add("r   Check agents again".into(), ink(), Some(Char('r')));
        add("a   Connect an agent".into(), ink(), Some(Char('a')));
        add(
            "w   API keys and Lead settings ↗".into(),
            ink(),
            Some(Char('w')),
        );
    }
    add("Esc   Back".into(), dim(), Some(Esc));
    let h = area.height.saturating_sub(2).min(rows.len() as u16 + 2);
    let rect = Rect::new(
        area.x + (area.width - w) / 2,
        area.y + (area.height - h) / 2,
        w,
        h,
    );
    let block = crate::view::dialog(f, rect, " Switch Coordinator ");
    let inner = block.inner(rect);
    if rows.len() > usize::from(inner.height) || width < 20 {
        app.drawn_dialog = None;
        f.render_widget(
            Paragraph::new("Enlarge the terminal to see the coordinator choices. Esc goes back.")
                .block(block),
            rect,
        );
        return;
    }
    app.areas.lead_provider_controls = actions
        .into_iter()
        .map(|(offset, height, code)| {
            (
                Rect::new(inner.x, inner.y + offset, inner.width, height),
                code,
            )
        })
        .collect();
    f.render_widget(Paragraph::new(rows).block(block), rect);
}

// ---- Orca-style Agent-Tabs-on-Top Model & Harness Switcher (`Ctrl-M` / `m`) -----------------------------------------

/// Supported reasoning effort levels cycled with `e` in the Model & Harness Switcher.
pub const EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

/// One selectable model inside a harness tab.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessModel {
    pub id: String,
    pub label: String,
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
}

/// One top-level agent/harness tab in the Orca-style Model & Harness Switcher (`[Claude] [Codex] [Gemini] [Pi]`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessTab {
    pub id: String,
    pub name: String,
    pub state: String,
    pub ready: bool,
    pub models: Vec<HarnessModel>,
    /// Why it can't be used yet, from the agent inventory (`GET /engine/agents` `chat`): the short mark shown beside its
    /// name ("not installed", "sign in"), the sentence, and the command that fixes it.
    pub mark: Option<String>,
    pub reason: Option<String>,
    pub fix: Option<String>,
}

/// What the Orca-style Model & Harness Switcher applies its choice to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SwitcherTarget {
    /// Switch harness, model, and effort on an existing Direct Session / Thread (works idle AND mid-turn).
    DirectSession {
        thread_id: String,
        title: String,
        from_provider: String,
        turn_running: bool,
        reply_draft: Option<String>,
    },
    /// Choose harness, model, and effort for a new Direct Session (`T` composer).
    NewDirectSession { draft: String },
    /// Switch the central Lead Coordinator harness/model.
    Coordinator,
}

/// Interactive state for `Mode::ModelSwitcher`: agent tabs across the top, models & effort pills below.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelSwitcher {
    pub target: SwitcherTarget,
    pub tabs: Vec<HarnessTab>,
    pub active_tab: usize,
    pub selected_model: usize,
    pub effort: String,
    pub error: Option<String>,
}

impl ModelSwitcher {
    pub fn current_tab(&self) -> Option<&HarnessTab> {
        self.tabs.get(self.active_tab)
    }

    pub fn current_model(&self) -> Option<&HarnessModel> {
        self.current_tab()?.models.get(self.selected_model)
    }

    pub fn current_efforts(&self) -> Vec<String> {
        match self.current_model() {
            Some(m) if !m.efforts.is_empty() => m.efforts.clone(),
            _ => EFFORT_LEVELS.iter().map(|s| (*s).to_string()).collect(),
        }
    }

    /// Switch to agent tab `idx`, keeping the effort if supported or falling back to that model's default effort.
    pub fn select_tab(&mut self, idx: usize) {
        if self.tabs.is_empty() {
            return;
        }
        self.active_tab = idx % self.tabs.len();
        self.selected_model = 0;
        self.sync_effort();
    }

    pub fn cycle_tab(&mut self, reverse: bool) {
        if self.tabs.is_empty() {
            return;
        }
        let len = self.tabs.len();
        let next = if reverse {
            (self.active_tab + len - 1) % len
        } else {
            (self.active_tab + 1) % len
        };
        self.select_tab(next);
    }

    pub fn cycle_effort(&mut self) {
        let efforts = self.current_efforts();
        if efforts.is_empty() {
            return;
        }
        let pos = efforts
            .iter()
            .position(|e| e.eq_ignore_ascii_case(&self.effort))
            .map(|i| (i + 1) % efforts.len())
            .unwrap_or(0);
        self.effort = efforts[pos].clone();
    }

    fn sync_effort(&mut self) {
        let efforts = self.current_efforts();
        if efforts.is_empty() {
            self.effort = "high".into();
            return;
        }
        if efforts.iter().any(|e| e.eq_ignore_ascii_case(&self.effort)) {
            return;
        }
        if let Some(def) = self
            .current_model()
            .and_then(|m| m.default_effort.as_deref())
            .filter(|d| efforts.iter().any(|e| e.eq_ignore_ascii_case(d)))
        {
            self.effort = def.to_string();
        } else {
            self.effort = efforts[0].clone();
        }
    }
}

fn canonical_switcher_id(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" => "claude".into(),
        "codex" | "openai" => "codex".into(),
        "gemini" | "antigravity" | "neon" => "gemini".into(),
        "pi" | "pi-coding-agent" => "pi".into(),
        other => other.to_string(),
    }
}

fn switcher_tab_order(id: &str) -> u8 {
    match canonical_switcher_id(id).as_str() {
        "claude" => 0,
        "codex" => 1,
        "gemini" => 2,
        "pi" => 3,
        "grok" => 4,
        "opencode" => 5,
        "copilot" => 6,
        _ => 7,
    }
}

/// Default models offered per harness when the engine catalog hasn't provided overrides yet.
pub fn default_models_for_harness(provider: &str) -> Vec<HarnessModel> {
    let all_five = || {
        EFFORT_LEVELS
            .iter()
            .map(|s| (*s).to_string())
            .collect::<Vec<_>>()
    };
    let four = || {
        ["low", "medium", "high", "xhigh"]
            .iter()
            .map(|s| (*s).to_string())
            .collect::<Vec<_>>()
    };
    let three = || {
        ["low", "medium", "high"]
            .iter()
            .map(|s| (*s).to_string())
            .collect::<Vec<_>>()
    };
    match canonical_switcher_id(provider).as_str() {
        "claude" => vec![
            HarnessModel {
                id: "sonnet".into(),
                label: "Claude Sonnet 4.6".into(),
                efforts: all_five(),
                default_effort: Some("high".into()),
            },
            HarnessModel {
                id: "opus".into(),
                label: "Claude Opus 4.6".into(),
                efforts: all_five(),
                default_effort: Some("high".into()),
            },
            HarnessModel {
                id: "haiku".into(),
                label: "Claude Haiku 4.5".into(),
                efforts: three(),
                default_effort: Some("medium".into()),
            },
        ],
        "codex" => vec![
            HarnessModel {
                id: "gpt-5.4".into(),
                label: "GPT-5.4".into(),
                efforts: all_five(),
                default_effort: Some("high".into()),
            },
            HarnessModel {
                id: "gpt-5.3-codex".into(),
                label: "GPT-5.3 Codex".into(),
                efforts: four(),
                default_effort: Some("high".into()),
            },
            HarnessModel {
                id: "o3".into(),
                label: "o3".into(),
                efforts: four(),
                default_effort: Some("high".into()),
            },
        ],
        "gemini" => vec![
            HarnessModel {
                id: "gemini-4-neon".into(),
                label: "Gemini 4 Neon".into(),
                efforts: four(),
                default_effort: Some("high".into()),
            },
            HarnessModel {
                id: "gemini-3.1-pro".into(),
                label: "Gemini 3.1 Pro".into(),
                efforts: four(),
                default_effort: Some("high".into()),
            },
            HarnessModel {
                id: "gemini-3-flash".into(),
                label: "Gemini 3 Flash".into(),
                efforts: three(),
                default_effort: Some("medium".into()),
            },
        ],
        "pi" => vec![HarnessModel {
            id: "default".into(),
            label: "Pi Default".into(),
            efforts: all_five(),
            default_effort: Some("medium".into()),
        }],
        other => vec![HarnessModel {
            id: "default".into(),
            label: format!("{} Default", agent_display_name(other)),
            efforts: three(),
            default_effort: Some("medium".into()),
        }],
    }
}

/// Build the Orca-style agent tabs (`[Claude] [Codex] [Gemini] [Pi]` + any other ready agents),
/// merging live engine `direct_models` with default per-harness catalogs.
pub fn harness_tabs(app: &App) -> Vec<HarnessTab> {
    let agents = app.agents.as_ref().or(app.chat.checked_providers.as_ref());
    let hide_legacy_gemini = agents.is_some_and(|a| a.agents.iter().any(|r| r.id == "antigravity"));
    let mut tabs: Vec<HarnessTab> = vec![];
    let mut upsert = |raw_id: &str, state: &str, ready: bool| {
        let id = canonical_switcher_id(raw_id);
        let name = display_name_for_row(&id, raw_id);
        if let Some(existing) = tabs.iter_mut().find(|t| t.id == id) {
            if ready || state == "signed-in" {
                existing.ready = existing.ready || ready;
                if existing.state != "signed-in" {
                    existing.state = state.to_string();
                }
            }
            return;
        }
        let mut models: Vec<HarnessModel> = app
            .threads
            .direct_models
            .iter()
            .filter(|m| canonical_switcher_id(&m.provider) == id)
            .map(|m| HarnessModel {
                id: m.id.clone(),
                label: if m.label.trim().is_empty() {
                    m.id.clone()
                } else {
                    clean(&m.label)
                },
                efforts: if m.efforts.is_empty() {
                    EFFORT_LEVELS.iter().map(|s| (*s).to_string()).collect()
                } else {
                    m.efforts.clone()
                },
                default_effort: m.default_effort.clone(),
            })
            .collect();
        if models.is_empty() {
            models = default_models_for_harness(&id);
        }
        tabs.push(HarnessTab {
            id,
            name,
            state: state.to_string(),
            ready,
            models,
            mark: None,
            reason: None,
            fix: None,
        });
    };

    // Always seed the 4 first-class Orca tabs so Claude, Codex, Gemini, and Pi are immediately reachable.
    for core in ["claude", "codex", "gemini", "pi"] {
        upsert(core, "unknown", false);
    }
    if let Some(read) = agents {
        for row in &read.agents {
            if hide_legacy_gemini && row.id == "gemini" {
                continue;
            }
            let is_core = matches!(
                canonical_switcher_id(&row.id).as_str(),
                "claude" | "codex" | "gemini" | "pi"
            );
            if is_core || row.ready || row.state == "signed-in" {
                upsert(&row.id, &row.state, row.ready || row.state == "signed-in");
            }
        }
    }
    for m in &app.threads.direct_models {
        upsert(&m.provider, "signed-in", true);
    }
    tabs.sort_by(|a, b| {
        switcher_tab_order(&a.id)
            .cmp(&switcher_tab_order(&b.id))
            .then_with(|| a.name.cmp(&b.name))
    });
    tabs.truncate(9);
    tabs
}

/// The models a Direct Chat tab offers: the engine's catalog for exactly that agent id, else the per-harness defaults.
fn direct_models_for(app: &App, id: &str) -> Vec<HarnessModel> {
    let models: Vec<HarnessModel> = app
        .threads
        .direct_models
        .iter()
        .filter(|m| m.provider == id)
        .map(|m| HarnessModel {
            id: m.id.clone(),
            label: if m.label.trim().is_empty() {
                m.id.clone()
            } else {
                clean(&m.label)
            },
            efforts: if m.efforts.is_empty() {
                EFFORT_LEVELS.iter().map(|s| (*s).to_string()).collect()
            } else {
                m.efforts.clone()
            },
            default_effort: m.default_effort.clone(),
        })
        .collect();
    if models.is_empty() {
        default_models_for_harness(id)
    } else {
        models
    }
}

/// The Direct Chat tabs as the agent inventory says (`GET /engine/agents` `chat`): every agent the console can chat
/// with, under its exact id and in the inventory's order, ready or marked with why not. None when the inventory hasn't
/// answered or comes from a console older than `chat` (the built-in tabs stand in).
pub fn direct_chat_tabs(app: &App) -> Option<Vec<HarnessTab>> {
    let read = app
        .agents
        .as_ref()
        .or(app.chat.checked_providers.as_ref())?;
    if !read.agents.iter().any(|row| row.chat.is_some()) {
        return None;
    }
    let tabs = read
        .agents
        .iter()
        .filter_map(|row| {
            let chat = row.chat.as_ref().filter(|c| c.supported)?;
            let blocked = |words: &Option<String>| words.as_deref().map(clean);
            Some(HarnessTab {
                id: row.id.clone(),
                name: display_name_for_row(&row.id, &row.name),
                state: row.state.clone(),
                ready: chat.ready,
                models: direct_models_for(app, &row.id),
                mark: blocked(&chat.mark),
                reason: blocked(&chat.reason),
                fix: blocked(&chat.fix),
            })
        })
        .collect();
    Some(tabs)
}

/// The tabs a switcher shows for its target: a Direct Session's from the agent inventory when it has answered, the
/// Coordinator's (and an older console's) from the built-in list.
pub fn harness_tabs_for(app: &App, target: &SwitcherTarget) -> Vec<HarnessTab> {
    match target {
        SwitcherTarget::Coordinator => harness_tabs(app),
        _ => direct_chat_tabs(app).unwrap_or_else(|| harness_tabs(app)),
    }
}

/// Open the Orca-style Agent-Tabs-on-Top Model & Harness Switcher pre-focused on the active harness/model/effort.
pub fn open_model_switcher(app: &mut App, target: SwitcherTarget) -> Vec<Effect> {
    let tabs = harness_tabs_for(app, &target);
    let (want_provider, want_model, want_effort): (Option<String>, Option<String>, Option<String>) =
        match &target {
            SwitcherTarget::DirectSession {
                thread_id,
                from_provider,
                ..
            } => {
                if let Some(pending) = app.threads.pending_switches.get(thread_id) {
                    (
                        Some(pending.to_provider.clone()),
                        Some(pending.to_model.clone()),
                        pending.to_effort.clone(),
                    )
                } else {
                    let model = app
                        .threads
                        .view
                        .as_ref()
                        .filter(|v| v.id == *thread_id)
                        .and_then(|v| v.facts.as_ref())
                        .and_then(|f| f.agent.as_ref())
                        .map(|a| a.model.clone());
                    (Some(from_provider.clone()), model, None)
                }
            }
            SwitcherTarget::NewDirectSession { .. } => {
                let cur = app.threads.agent_picker.current();
                (
                    cur.map(|a| a.id.clone()),
                    cur.and_then(|a| a.model.clone()),
                    cur.and_then(|a| a.effort.clone()),
                )
            }
            SwitcherTarget::Coordinator => (app.chat.active_coordinator.clone(), None, None),
        };

    let active_tab = want_provider
        .as_deref()
        .and_then(|want| {
            tabs.iter().position(|t| t.id == want).or_else(|| {
                tabs.iter()
                    .position(|t| t.id == canonical_switcher_id(want))
            })
        })
        .unwrap_or(0);
    let selected_model = want_model
        .as_deref()
        .and_then(|wm| {
            tabs.get(active_tab)
                .and_then(|t| t.models.iter().position(|m| m.id.eq_ignore_ascii_case(wm)))
        })
        .unwrap_or(0);
    let mut modal = ModelSwitcher {
        target,
        tabs,
        active_tab,
        selected_model,
        effort: want_effort.unwrap_or_else(|| "high".into()),
        error: None,
    };
    modal.sync_effort();
    app.status = None;
    app.mode = Mode::ModelSwitcher(modal);
    let mut fx = vec![];
    if app.agents.is_none() && !app.fetching_agents {
        app.fetching_agents = true;
        fx.push(Effect::FetchAgents);
    }
    fx
}

fn restore_switcher_exit(app: &mut App, target: &SwitcherTarget) {
    app.mode = match target {
        SwitcherTarget::NewDirectSession { draft } => Mode::NewThread(draft.clone()),
        SwitcherTarget::DirectSession {
            thread_id,
            reply_draft: Some(draft),
            ..
        } => Mode::ThreadReply(thread_id.clone(), draft.clone()),
        SwitcherTarget::Coordinator if app.chat_visible() => {
            Mode::ChatCompose(app.chat.draft.clone())
        }
        _ => Mode::Normal,
    };
}

/// Refresh tab readiness inside an open `Mode::ModelSwitcher` when `Msg::Agents` finishes.
pub fn on_agents_loaded(app: &mut App) {
    if let Mode::ModelSwitcher(mut modal) = app.mode.clone() {
        let active_id = modal.current_tab().map(|t| t.id.clone());
        let active_model_id = modal.current_model().map(|m| m.id.clone());
        modal.tabs = harness_tabs_for(app, &modal.target);
        if let Some(id) = active_id {
            if let Some(idx) = modal.tabs.iter().position(|t| t.id == id) {
                modal.active_tab = idx;
                if let Some(mid) = active_model_id {
                    if let Some(mi) = modal.tabs[idx]
                        .models
                        .iter()
                        .position(|m| m.id.eq_ignore_ascii_case(&mid))
                    {
                        modal.selected_model = mi;
                    }
                }
            }
        }
        modal.sync_effort();
        app.mode = Mode::ModelSwitcher(modal);
    }
}

/// Handle a key event inside the Orca-style Agent-Tabs-on-Top Model & Harness Switcher (`Mode::ModelSwitcher`).
pub fn switcher_key(app: &mut App, mut modal: ModelSwitcher, key: KeyEvent) -> Vec<Effect> {
    let ctrl_or_alt = key
        .modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
    match key.code {
        KeyCode::Esc => {
            let target = modal.target.clone();
            restore_switcher_exit(app, &target);
            vec![]
        }
        KeyCode::Right | KeyCode::Tab | KeyCode::Char('l') if !ctrl_or_alt => {
            modal.cycle_tab(false);
            app.mode = Mode::ModelSwitcher(modal);
            vec![]
        }
        KeyCode::Left | KeyCode::BackTab | KeyCode::Char('h') if !ctrl_or_alt => {
            modal.cycle_tab(true);
            app.mode = Mode::ModelSwitcher(modal);
            vec![]
        }
        KeyCode::Char(d @ '1'..='9') if !ctrl_or_alt => {
            let idx = (d as u8 - b'1') as usize;
            if idx < modal.tabs.len() {
                modal.select_tab(idx);
            }
            app.mode = Mode::ModelSwitcher(modal);
            vec![]
        }
        KeyCode::Char('j') | KeyCode::Down if !ctrl_or_alt => {
            let len = modal.current_tab().map_or(0, |t| t.models.len());
            if len > 0 {
                modal.selected_model = (modal.selected_model + 1).min(len - 1);
                modal.sync_effort();
            }
            app.mode = Mode::ModelSwitcher(modal);
            vec![]
        }
        KeyCode::Char('k') | KeyCode::Up if !ctrl_or_alt => {
            modal.selected_model = modal.selected_model.saturating_sub(1);
            modal.sync_effort();
            app.mode = Mode::ModelSwitcher(modal);
            vec![]
        }
        KeyCode::Char('e') | KeyCode::Char('E') if !ctrl_or_alt => {
            modal.cycle_effort();
            app.mode = Mode::ModelSwitcher(modal);
            vec![]
        }
        KeyCode::Char(c @ ('a' | 'M')) if !ctrl_or_alt => {
            let effects = if c == 'a' {
                crate::agents::open(app)
            } else {
                crate::agents::open_models(app)
            };
            if let Some(screen) = app.agents_screen.as_mut() {
                screen.return_to_picker = Some(modal.target);
            }
            effects
        }
        KeyCode::Enter => {
            let Some(tab) = modal.current_tab().cloned() else {
                restore_switcher_exit(app, &modal.target);
                return vec![];
            };
            let Some(model) = modal.current_model().cloned() else {
                restore_switcher_exit(app, &modal.target);
                return vec![];
            };
            let effort = modal.effort.clone();
            match modal.target.clone() {
                SwitcherTarget::NewDirectSession { draft } => {
                    app.threads.agent_picker.select_provider_model_effort(
                        &tab.id,
                        &tab.name,
                        Some(model.id.clone()),
                        Some(effort.clone()),
                    );
                    app.mode = Mode::NewThread(draft);
                    app.say(
                        Tone::Said,
                        format!(
                            "Direct Session: {} · {} ({effort}) — Enter to start.",
                            tab.name, model.label
                        ),
                    );
                    vec![]
                }
                SwitcherTarget::DirectSession {
                    thread_id,
                    from_provider,
                    turn_running,
                    reply_draft,
                    ..
                } => {
                    let from_canon = canonical_switcher_id(&from_provider);
                    let switched_harness = !from_canon.is_empty() && from_canon != tab.id;
                    if turn_running {
                        let pending = crate::thread::PendingSwitch {
                            from_provider: from_provider.clone(),
                            to_provider: tab.id.clone(),
                            to_model: model.id.clone(),
                            to_effort: Some(effort.clone()),
                        };
                        let note = crate::thread::pending_switch_note(&pending);
                        app.threads
                            .pending_switches
                            .insert(thread_id.clone(), pending);
                        app.say(Tone::Said, note);
                    } else {
                        app.threads.pending_switches.remove(&thread_id);
                        if switched_harness {
                            app.threads
                                .switch_events
                                .insert(thread_id.clone(), (from_provider.clone(), tab.id.clone()));
                            let entry = app
                                .relay_chains
                                .entry(thread_id.clone())
                                .or_insert_with(|| vec![from_provider.clone()]);
                            if !entry
                                .last()
                                .is_some_and(|p| p.eq_ignore_ascii_case(&tab.id))
                            {
                                entry.push(tab.id.clone());
                            }
                        }
                        if let Some(view) = app.threads.view.as_mut().filter(|v| v.id == thread_id)
                        {
                            if let Some(facts) = view.facts.as_mut() {
                                facts.agent = Some(toolroll_api::ThreadAgent {
                                    provider: tab.id.clone(),
                                    model: model.id.clone(),
                                });
                            }
                        }
                        app.say(
                            Tone::Said,
                            format!("Switched to {} · {} ({effort}).", tab.name, model.label),
                        );
                    }
                    app.mode = match reply_draft {
                        Some(draft) => Mode::ThreadReply(thread_id.clone(), draft),
                        None => Mode::Normal,
                    };
                    vec![Effect::SwitchDirectChatModel {
                        thread_id,
                        provider: tab.id,
                        model: model.id,
                        effort: Some(effort),
                    }]
                }
                SwitcherTarget::Coordinator => {
                    let plan = CoordinatorProvider::new(
                        tab.id,
                        tab.name,
                        Some(model.id),
                        tab.state,
                        tab.ready,
                    );
                    app.chat.switching_provider = true;
                    app.mode = if app.chat_visible() {
                        Mode::ChatCompose(app.chat.draft.clone())
                    } else {
                        Mode::Normal
                    };
                    vec![Effect::SwitchLead(plan)]
                }
            }
        }
        _ => {
            app.mode = Mode::ModelSwitcher(modal);
            vec![]
        }
    }
}

/// Draw the Orca-style Agent-Tabs-on-Top Model & Harness Switcher (`Mode::ModelSwitcher`).
/// Uses only theme roles (`DRAWN_PAIRS` compliant, zero amber, ASCII-safe).
pub fn draw_model_switcher(f: &mut Frame, app: &mut App, area: Rect) {
    let Mode::ModelSwitcher(modal) = app.mode.clone() else {
        return;
    };
    let w = area.width.saturating_sub(4).clamp(36, 78);
    let inner_w = usize::from(w.saturating_sub(4)).max(20);
    let fills = crate::theme::fills();
    let m = marks();
    let mut rows: Vec<Line<'static>> = vec![];

    // Top row: Agent tabs across the top (`[Claude] [Codex] [Gemini] [Pi]`)
    let labels: Vec<String> = modal
        .tabs
        .iter()
        .enumerate()
        .map(|(i, tab)| {
            let ready = if tab.ready {
                format!("{} ", m.passed)
            } else {
                String::new()
            };
            let name = tab
                .mark
                .as_ref()
                .map(|mark| format!("{} ({mark})", tab.name))
                .unwrap_or_else(|| tab.name.clone());
            if fills {
                format!(" {ready}{name} ")
            } else if i == modal.active_tab {
                format!("[{ready}{name}]")
            } else {
                format!("{ready}{name}")
            }
        })
        .collect();
    let mut first = modal.active_tab.min(labels.len().saturating_sub(1));
    let mut last = (first + 1).min(labels.len());
    let budget = inner_w.saturating_sub(4);
    let mut used = labels.get(first).map(|label| width(label)).unwrap_or(0);
    while first > 0 && used + width(&labels[first - 1]) < budget {
        first -= 1;
        used += width(&labels[first]) + 1;
    }
    while last < labels.len() && used + width(&labels[last]) < budget {
        used += width(&labels[last]) + 1;
        last += 1;
    }
    let mut tab_spans = vec![];
    if first > 0 {
        tab_spans.push(Span::styled("< ", dim()));
    }
    for (i, label) in labels.iter().enumerate().take(last).skip(first) {
        if i > first {
            tab_spans.push(Span::raw(" "));
        }
        tab_spans.push(Span::styled(
            fit(label, budget),
            if i == modal.active_tab {
                tab_on()
            } else {
                tab_off()
            },
        ));
    }
    if last < labels.len() {
        tab_spans.push(Span::styled(" >", dim()));
    }
    rows.push(crate::view::fit_line(Line::from(tab_spans), inner_w));
    rows.push(Line::from(Span::styled("─".repeat(inner_w), line())));

    // Context subtitle
    let subtitle = match &modal.target {
        SwitcherTarget::DirectSession { title, .. } => {
            format!("Session: {}", fit(&clean(title), inner_w.saturating_sub(9)))
        }
        SwitcherTarget::NewDirectSession { .. } => {
            "New Direct Session · pick harness, model & effort".into()
        }
        SwitcherTarget::Coordinator => "Lead Coordinator · pick harness & model".into(),
    };
    rows.push(Line::from(Span::styled(fit(&subtitle, inner_w), dim())));

    if let SwitcherTarget::DirectSession {
        turn_running: true, ..
    } = &modal.target
    {
        rows.push(Line::from(vec![
            Span::styled(format!("{} ", m.running), running()),
            Span::styled(
                fit(
                    "Turn running — switch applies after this turn.",
                    inner_w.saturating_sub(2),
                ),
                running(),
            ),
        ]));
    }
    if let Some(tab) = modal.current_tab() {
        let words = match (&tab.reason, &tab.fix) {
            (Some(reason), Some(fix)) => Some(format!("{reason} Run: {fix}")),
            (Some(reason), None) => Some(reason.clone()),
            (None, Some(fix)) => Some(format!("Run: {fix}")),
            (None, None) => None,
        };
        for piece in words.iter().flat_map(|w| wrap(w, inner_w)) {
            rows.push(Line::from(Span::styled(piece, dim())));
        }
    }
    if let Some(err) = &modal.error {
        for piece in wrap(&clean(err), inner_w) {
            rows.push(Line::from(Span::styled(piece, failed())));
        }
    }

    rows.push(Line::raw(""));

    // Models list for active agent tab
    if let Some(tab) = modal.current_tab() {
        let max_models = usize::from(area.height.saturating_sub(14)).clamp(2, 8);
        let top = modal
            .selected_model
            .saturating_sub(max_models.saturating_sub(1));
        for (i, model) in tab.models.iter().enumerate().skip(top).take(max_models) {
            let here = i == modal.selected_model;
            let mark = if here { "›" } else { " " };
            let id_hint = if model.label.eq_ignore_ascii_case(&model.id) {
                String::new()
            } else {
                format!("  ({})", model.id)
            };
            let text = fit(&format!("{mark} {}{id_hint}", model.label), inner_w);
            let row = Line::from(Span::styled(
                text,
                if here {
                    ink().add_modifier(Modifier::BOLD)
                } else {
                    ink()
                },
            ));
            rows.push(if here {
                sheet::band(row, inner_w, selected())
            } else {
                row
            });
        }
    }

    rows.push(Line::raw(""));

    // Reasoning Effort pills row (`e` cycles low / medium / high / xhigh / max)
    let mut effort_spans: Vec<Span<'static>> = vec![Span::styled("Effort (e): ", dim())];
    for (i, eff) in modal.current_efforts().iter().enumerate() {
        if i > 0 {
            effort_spans.push(Span::raw(" "));
        }
        let active = eff.eq_ignore_ascii_case(&modal.effort);
        let text = if fills {
            format!(" {eff} ")
        } else if active {
            format!("[{eff}]")
        } else {
            eff.clone()
        };
        effort_spans.push(Span::styled(
            text,
            if active { tab_on() } else { tab_off() },
        ));
    }
    rows.push(crate::view::fit_line(Line::from(effort_spans), inner_w));

    rows.push(Line::raw(""));
    rows.push(Line::from(sheet::act("a", "Add a provider…", false)));
    let mut footer = sheet::act(m.enter, "Apply", true);
    footer.push(Span::raw("  "));
    footer.extend(sheet::act("←/→", "Agent", false));
    footer.push(Span::raw("  "));
    footer.extend(sheet::act("e", "Effort", false));
    footer.push(Span::raw("  "));
    footer.extend(sheet::act("M", "Models", false));
    footer.push(Span::raw("  "));
    footer.extend(sheet::act("Esc", "Back", false));
    rows.push(crate::view::fit_line(Line::from(footer), inner_w));

    let h = area.height.saturating_sub(2).min(rows.len() as u16 + 2);
    let rect = Rect::new(
        area.x + (area.width.saturating_sub(w)) / 2,
        area.y + (area.height.saturating_sub(h)) / 2,
        w,
        h,
    );
    let block = crate::view::dialog(f, rect, " Model & Harness ");
    let inner = block.inner(rect);
    if rows.len() > usize::from(inner.height) || inner_w < 20 {
        app.drawn_dialog = None;
        f.render_widget(
            Paragraph::new("Enlarge the terminal to switch models. Esc goes back.").block(block),
            rect,
        );
        return;
    }
    f.render_widget(Paragraph::new(rows).block(block), rect);
}

#[test]
fn provider_setup_keeps_the_new_chat_draft() {
    let mut app = App::new(true, None);
    let target = SwitcherTarget::NewDirectSession {
        draft: "Show the changes".into(),
    };
    open_model_switcher(&mut app, target.clone());
    let Mode::ModelSwitcher(modal) = app.mode.clone() else {
        panic!()
    };
    switcher_key(
        &mut app,
        modal,
        KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE),
    );
    assert!(app.agents_screen.is_some());
    crate::agents::close(&mut app);
    assert!(matches!(app.mode, Mode::ModelSwitcher(m) if m.target == target));
}
