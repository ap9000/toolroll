//! Universal Coordinator (Lead provider) switcher: dynamically lists all detected local/API agents
//! from `GET /engine/agents` (Gemini / Neon, Claude, Codex, Grok, Copilot, Kiro, Amp, Droid, OpenRouter, …),
//! showing Ready agents first, and switches the active Coordinator live via `POST /engine/lead/provider`
//! (with graceful fallback to legacy `POST /settings/lead/on`).
use crate::app::{App, Effect, Mode};
use crate::text::{clean, wrap};
use crate::theme::{dim, failed, ink, passed, selected};
use ratatui::{
    layout::Rect,
    style::Modifier,
    text::{Line, Span},
    widgets::Paragraph,
    Frame,
};
use toolroll_api::{coordinator_display_name, LeadChat};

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
        "grok" => 3,
        "copilot" => 4,
        "kiro" => 5,
        "amp" => 6,
        "droid" => 7,
        "openrouter" => 8,
        _ => 9,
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

fn display_name_for_row(id: &str, raw_name: &str) -> String {
    match id.to_ascii_lowercase().as_str() {
        "gemini" | "neon" | "antigravity" => "Gemini / Neon".into(),
        "claude" => "Claude".into(),
        "codex" => "Codex".into(),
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
    let Some(agents) = app
        .chat
        .checked_providers
        .as_ref()
        .or(app.agents.as_ref())
    else {
        return vec![];
    };
    let mut list: Vec<CoordinatorProvider> = agents
        .agents
        .iter()
        .map(|row| {
            let model = if row.id.eq_ignore_ascii_case("gemini") {
                Some("gemini-4-neon".into())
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
            add("No agents detected yet. Press r to check again.".into(), dim(), None);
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
