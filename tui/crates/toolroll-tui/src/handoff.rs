//! 1-Key Agent Handoff modal (`H`): hand any task worktree or Direct Chat session from one coding
//! agent to another (e.g. Claude → Codex, Claude → Gemini / Neon) with a compact Handoff Packet
//! summary (`Branch`, `Files`, `Checks`, `Relay chain`), `1`–`8` / `j`/`k` target picker, and
//! optional 1-line steering note (`Tab` to type note, `Enter` to confirm, `Esc` to cancel).
use crate::app::{App, Effect, Mode, Tone};
use crate::sheet;
use crate::text::{clean, fit, width, wrap};
use crate::theme::{dim, failed, ink, marks, passed, running, selected, Role};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::style::Modifier;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;
use toolroll_api::{
    agent_display_name, format_relay_chain, AgentHandoffOutcome, AgentHandoffPreview, ApiError,
    HandoffReadyAgent, LiveFleetTile,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandoffTarget {
    Task { id: String, title: String },
    DirectChat { id: String, title: String },
}

impl HandoffTarget {
    pub fn id(&self) -> &str {
        match self {
            Self::Task { id, .. } | Self::DirectChat { id, .. } => id,
        }
    }

    pub fn title(&self) -> &str {
        match self {
            Self::Task { title, .. } | Self::DirectChat { title, .. } => title,
        }
    }

    pub fn is_direct_chat(&self) -> bool {
        matches!(self, Self::DirectChat { .. })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffModal {
    pub target: HandoffTarget,
    pub preview: AgentHandoffPreview,
    pub loading: bool,
    pub submitting: bool,
    pub selected: usize,
    pub note: String,
    pub editing_note: bool,
    pub error: Option<String>,
}

impl HandoffModal {
    pub fn targets(&self) -> &[HandoffReadyAgent] {
        &self.preview.ready_agents
    }

    pub fn current_agent(&self) -> Option<&HandoffReadyAgent> {
        self.preview.ready_agents.get(self.selected)
    }

    /// Select the first ready agent different from `from_agent` so `H` → `Enter` hands off immediately.
    pub fn pick_default_target(&mut self) {
        let from = self.preview.from_agent.trim().to_ascii_lowercase();
        if let Some(idx) = self
            .preview
            .ready_agents
            .iter()
            .position(|a| !from.is_empty() && a.id.to_ascii_lowercase() != from)
        {
            self.selected = idx;
        } else {
            self.selected = 0;
        }
    }
}

fn canonical_agent_order(id: &str) -> u8 {
    match id.to_ascii_lowercase().as_str() {
        "claude" => 0,
        "codex" => 1,
        "gemini" | "neon" | "antigravity" => 2,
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

/// Build fallback target agents from `app.agents` (ready/signed-in first), or standard multi-agent targets
/// if `/engine/agents` hasn't answered yet.
pub fn fallback_ready_agents(app: &App) -> Vec<HandoffReadyAgent> {
    if let Some(agents) = app
        .agents
        .as_ref()
        .or(app.chat.checked_providers.as_ref())
    {
        let hide_legacy_gemini = agents.agents.iter().any(|a| a.id == "antigravity");
        let mut ready: Vec<HandoffReadyAgent> = agents
            .agents
            .iter()
            .filter(|a| !(hide_legacy_gemini && a.id == "gemini"))
            .filter(|a| a.ready || a.state == "signed-in")
            .map(|a| HandoffReadyAgent {
                id: a.id.clone(),
                name: agent_display_name(&a.id),
                model: if a.id.eq_ignore_ascii_case("gemini")
                    || a.id.eq_ignore_ascii_case("antigravity")
                {
                    Some("gemini-4-neon".into())
                } else if a.id.eq_ignore_ascii_case("pi")
                    || a.id.eq_ignore_ascii_case("pi-coding-agent")
                {
                    Some("default".into())
                } else {
                    None
                },
            })
            .collect();
        if !ready.is_empty() {
            ready.sort_by_key(|a| (canonical_agent_order(&a.id), a.name.clone()));
            ready.truncate(8);
            return ready;
        }
    }
    vec![
        HandoffReadyAgent {
            id: "claude".into(),
            name: "Claude".into(),
            model: None,
        },
        HandoffReadyAgent {
            id: "codex".into(),
            name: "Codex".into(),
            model: None,
        },
        HandoffReadyAgent {
            id: "gemini".into(),
            name: "Gemini / Neon".into(),
            model: Some("gemini-4-neon".into()),
        },
        HandoffReadyAgent {
            id: "pi".into(),
            name: "Pi".into(),
            model: Some("default".into()),
        },
        HandoffReadyAgent {
            id: "grok".into(),
            name: "Grok".into(),
            model: None,
        },
    ]
}

fn local_task_preview(app: &App, task_id: &str) -> AgentHandoffPreview {
    let from_agent = app
        .steps_here()
        .filter(|s| s.task.id == task_id || s.task.root == task_id)
        .and_then(|s| s.cards.as_ref())
        .and_then(|cards| cards.iter().find(|c| c.key == "build"))
        .and_then(|c| c.agent.as_ref())
        .map(|a| a.provider.clone())
        .or_else(|| {
            app.facts
                .agent(task_id)
                .map(|s| s.split_whitespace().next().unwrap_or(s).to_string())
        })
        .unwrap_or_else(|| "claude".into());
    let (changed_files, insertions, deletions) = app
        .diff
        .as_ref()
        .filter(|d| d.task == task_id)
        .and_then(|d| d.totals.as_ref())
        .map(|t| (t.files.max(0) as usize, t.additions, t.deletions))
        .unwrap_or((0, 0, 0));
    let check_status = app
        .steps_here()
        .filter(|s| s.task.id == task_id || s.task.root == task_id)
        .and_then(|s| s.check.clone())
        .or_else(|| {
            app.selected_item()
                .filter(|i| i.id == task_id)
                .and_then(|i| i.check.clone())
        });
    let relay_chain = app
        .relay_chains
        .get(task_id)
        .cloned()
        .unwrap_or_else(|| vec![from_agent.clone()]);
    AgentHandoffPreview {
        task_id: task_id.to_string(),
        from_agent,
        branch: Some(format!("toolroll/{task_id}")),
        changed_files,
        insertions,
        deletions,
        check_status,
        relay_chain,
        ready_agents: fallback_ready_agents(app),
    }
}

fn local_thread_preview(app: &App, thread_id: &str) -> AgentHandoffPreview {
    let from_agent = app
        .threads
        .view
        .as_ref()
        .filter(|v| v.id == thread_id)
        .and_then(|v| v.facts.as_ref())
        .and_then(|f| f.agent.as_ref())
        .map(|a| a.provider.clone())
        .unwrap_or_else(|| "claude".into());
    let (changed_files, insertions, deletions) = app
        .diff
        .as_ref()
        .filter(|d| d.task == thread_id)
        .and_then(|d| d.totals.as_ref())
        .map(|t| (t.files.max(0) as usize, t.additions, t.deletions))
        .unwrap_or((0, 0, 0));
    let relay_chain = app
        .relay_chains
        .get(thread_id)
        .cloned()
        .unwrap_or_else(|| vec![from_agent.clone()]);
    AgentHandoffPreview {
        task_id: thread_id.to_string(),
        from_agent,
        branch: None,
        changed_files,
        insertions,
        deletions,
        check_status: None,
        relay_chain,
        ready_agents: fallback_ready_agents(app),
    }
}

/// Open the Agent Handoff modal (`H`) for the currently selected task or Direct Chat / thread session.
pub fn open(app: &mut App) -> Vec<Effect> {
    let Some(item) = app.selected_item().cloned() else {
        app.say(
            Tone::Refused,
            "Select a task or session first to hand off to another agent.",
        );
        return vec![];
    };
    if item.thread {
        let preview = local_thread_preview(app, &item.id);
        let mut modal = HandoffModal {
            target: HandoffTarget::DirectChat {
                id: item.id,
                title: item.title,
            },
            preview,
            loading: false,
            submitting: false,
            selected: 0,
            note: String::new(),
            editing_note: false,
            error: None,
        };
        modal.pick_default_target();
        app.status = None;
        app.mode = Mode::AgentHandoff(modal);
        let mut fx = vec![];
        if app.agents.is_none() && !app.fetching_agents {
            app.fetching_agents = true;
            fx.push(Effect::FetchAgents);
        }
        return fx;
    }
    if !item.is_task {
        app.say(
            Tone::Refused,
            "Select a task or session first to hand off to another agent.",
        );
        return vec![];
    }
    let preview = local_task_preview(app, &item.id);
    let mut modal = HandoffModal {
        target: HandoffTarget::Task {
            id: item.id.clone(),
            title: item.title,
        },
        preview,
        loading: true,
        submitting: false,
        selected: 0,
        note: String::new(),
        editing_note: false,
        error: None,
    };
    modal.pick_default_target();
    app.status = None;
    app.mode = Mode::AgentHandoff(modal);
    let mut fx = vec![Effect::FetchHandoffPreview(item.id)];
    if app.agents.is_none() && !app.fetching_agents {
        app.fetching_agents = true;
        fx.push(Effect::FetchAgents);
    }
    fx
}

/// Open the Agent Handoff modal directly for a `LiveFleetTile` (when pressing `H` inside `L` Live Fleet).
pub fn open_for_tile(app: &mut App, tile: &LiveFleetTile) -> Vec<Effect> {
    if tile.task_id.is_empty() {
        app.say(Tone::Refused, "This live agent has no task to hand off.");
        return vec![];
    }
    let from_agent = if tile.provider.is_empty() {
        "claude".into()
    } else {
        tile.provider.clone()
    };
    let relay_chain = if !tile.relay_chain.is_empty() {
        tile.relay_chain.clone()
    } else if let Some(existing) = app.relay_chains.get(&tile.task_id) {
        existing.clone()
    } else if let Some(coord) = tile.coordinator.as_deref().filter(|c| !c.is_empty()) {
        vec![coord.to_string(), from_agent.clone()]
    } else {
        vec![from_agent.clone()]
    };
    let preview = AgentHandoffPreview {
        task_id: tile.task_id.clone(),
        from_agent,
        branch: Some(format!("toolroll/{}", tile.task_id)),
        changed_files: tile.changed_files,
        insertions: tile.insertions.unwrap_or(0),
        deletions: tile.deletions.unwrap_or(0),
        check_status: None,
        relay_chain,
        ready_agents: fallback_ready_agents(app),
    };
    let title = if tile.title.is_empty() {
        tile.task_id.clone()
    } else {
        tile.title.clone()
    };
    let mut modal = HandoffModal {
        target: HandoffTarget::Task {
            id: tile.task_id.clone(),
            title,
        },
        preview,
        loading: true,
        submitting: false,
        selected: 0,
        note: String::new(),
        editing_note: false,
        error: None,
    };
    modal.pick_default_target();
    app.status = None;
    app.mode = Mode::AgentHandoff(modal);
    let mut fx = vec![Effect::FetchHandoffPreview(tile.task_id.clone())];
    if app.agents.is_none() && !app.fetching_agents {
        app.fetching_agents = true;
        fx.push(Effect::FetchAgents);
    }
    fx
}

/// Apply `GET /engine/tasks/:id/handoff-preview` response (gracefully keeping local fallback on error).
pub fn on_preview(
    app: &mut App,
    task_id: String,
    result: Result<AgentHandoffPreview, ApiError>,
) -> Vec<Effect> {
    if let Err(ApiError::SessionEnded) = &result {
        return app.failed_pub(ApiError::SessionEnded);
    }
    let Mode::AgentHandoff(mut modal) = app.mode.clone() else {
        return vec![];
    };
    if modal.target.id() != task_id {
        return vec![];
    }
    modal.loading = false;
    if let Ok(mut preview) = result {
        if preview.task_id.is_empty() {
            preview.task_id = task_id.clone();
        }
        let for_task = matches!(modal.target, HandoffTarget::Task { .. });
        if preview.ready_agents.is_empty() && for_task {
            // The engine answered with the project's configured builders, and there are none to pick: say so
            // rather than offering agents a task can't run on.
            modal.error = Some(
                "No other builder is set up for this project. Add one in Settings → Models (w opens it).".into(),
            );
        } else if preview.ready_agents.is_empty() {
            preview.ready_agents = fallback_ready_agents(app);
        } else {
            for a in &mut preview.ready_agents {
                if a.name.trim().is_empty() {
                    a.name = agent_display_name(&a.id);
                }
            }
            preview.ready_agents.truncate(8);
        }
        if !preview.relay_chain.is_empty() {
            app.relay_chains
                .insert(task_id, preview.relay_chain.clone());
        }
        modal.preview = preview;
        modal.pick_default_target();
    }
    // On non-fatal error (e.g. 404 on an older console), keep local fallback silently!
    app.mode = Mode::AgentHandoff(modal);
    vec![]
}

/// Apply `POST /engine/tasks/:id/handoff` or `POST /engine/direct-chats/:id/handoff` outcome.
pub fn on_handed_off(app: &mut App, result: Result<AgentHandoffOutcome, ApiError>) -> Vec<Effect> {
    match result {
        Ok(outcome) => {
            app.mode = Mode::Normal;
            let chain = if outcome.relay_chain.is_empty() {
                let mut v = vec![];
                if !outcome.from_agent.is_empty() {
                    v.push(outcome.from_agent.clone());
                }
                if !outcome.to_agent.is_empty() {
                    v.push(outcome.to_agent.clone());
                }
                v
            } else {
                outcome.relay_chain.clone()
            };
            if !outcome.task_id.is_empty() && !chain.is_empty() {
                app.relay_chains
                    .insert(outcome.task_id.clone(), chain.clone());
            }
            let target_label = agent_display_name(&outcome.to_agent);
            let words = match outcome.message.as_deref().filter(|m| !m.trim().is_empty()) {
                Some(msg) => clean(msg),
                None if !chain.is_empty() => format!(
                    "Handed off to {target_label} ({}).",
                    format_relay_chain(&chain)
                ),
                None => format!("Handed off to {target_label}."),
            };
            app.say(Tone::Said, words);
            let mut fx = vec![Effect::FetchWork];
            if app
                .selected_item()
                .is_some_and(|i| i.is_task && !i.thread && i.id == outcome.task_id)
            {
                fx.push(Effect::FetchSteps(outcome.task_id));
            } else {
                fx.push(Effect::FetchThreads);
            }
            if app.fleet.loaded {
                fx.push(Effect::FetchLiveFleet);
            }
            fx
        }
        Err(ApiError::SessionEnded) => app.failed_pub(ApiError::SessionEnded),
        Err(e) => {
            if let Mode::AgentHandoff(mut modal) = app.mode.clone() {
                modal.submitting = false;
                modal.error = Some(clean(&e.to_string()));
                app.mode = Mode::AgentHandoff(modal);
            }
            app.say(Tone::Refused, clean(&e.to_string()));
            vec![]
        }
    }
}

/// Refresh modal ready agents when `Msg::Agents` finishes while the handoff modal is open.
pub fn on_agents_loaded(app: &mut App) {
    if let Mode::AgentHandoff(mut modal) = app.mode.clone() {
        if modal.loading || modal.preview.ready_agents.is_empty() {
            modal.preview.ready_agents = fallback_ready_agents(app);
            modal.pick_default_target();
            app.mode = Mode::AgentHandoff(modal);
        }
    }
}

/// Handle a key event while `Mode::AgentHandoff` is open.
pub fn key(app: &mut App, mut modal: HandoffModal, key: KeyEvent) -> Vec<Effect> {
    if modal.submitting {
        if key.code == KeyCode::Esc {
            app.mode = Mode::Normal;
            app.say(Tone::Said, "Handoff continues in the background.");
        } else {
            app.mode = Mode::AgentHandoff(modal);
        }
        return vec![];
    }
    match key.code {
        KeyCode::Esc => {
            app.mode = Mode::Normal;
            app.say(Tone::Said, "Handoff cancelled.");
            vec![]
        }
        KeyCode::Tab | KeyCode::BackTab => {
            modal.editing_note = !modal.editing_note;
            app.mode = Mode::AgentHandoff(modal);
            vec![]
        }
        KeyCode::Enter => {
            let Some(chosen) = modal.current_agent().cloned() else {
                modal.error = Some("No agent to hand this to yet. Add one in Settings → Models.".into());
                app.mode = Mode::AgentHandoff(modal);
                return vec![];
            };
            let note = {
                let trimmed = modal.note.trim().to_string();
                (!trimmed.is_empty()).then_some(trimmed)
            };
            let fx = match &modal.target {
                HandoffTarget::Task { id, .. } => Effect::HandoffTask {
                    task_id: id.clone(),
                    to_agent: chosen.id.clone(),
                    to_model: chosen.model.clone(),
                    note,
                },
                HandoffTarget::DirectChat { id, .. } => Effect::HandoffDirectChat {
                    thread_id: id.clone(),
                    to_agent: chosen.id.clone(),
                    to_model: chosen.model.clone(),
                    note,
                },
            };
            modal.submitting = true;
            modal.error = None;
            app.mode = Mode::AgentHandoff(modal);
            app.say(
                Tone::Said,
                format!("Handing off to {}…", agent_display_name(&chosen.id)),
            );
            vec![fx]
        }
        KeyCode::Backspace if modal.editing_note => {
            modal.note.pop();
            app.mode = Mode::AgentHandoff(modal);
            vec![]
        }
        KeyCode::Char(c)
            if modal.editing_note
                && !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
                && !c.is_control() =>
        {
            if modal.note.chars().count() < 400 {
                modal.note.push(c);
            }
            app.mode = Mode::AgentHandoff(modal);
            vec![]
        }
        KeyCode::Char('j') | KeyCode::Down if !modal.editing_note => {
            let len = modal.targets().len();
            if len > 0 {
                modal.selected = (modal.selected + 1).min(len - 1);
            }
            app.mode = Mode::AgentHandoff(modal);
            vec![]
        }
        KeyCode::Char('k') | KeyCode::Up if !modal.editing_note => {
            modal.selected = modal.selected.saturating_sub(1);
            app.mode = Mode::AgentHandoff(modal);
            vec![]
        }
        KeyCode::Char(d @ '1'..='8')
            if !modal.editing_note
                && !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
        {
            let idx = (d as u8 - b'1') as usize;
            if idx < modal.targets().len() {
                modal.selected = idx;
            }
            app.mode = Mode::AgentHandoff(modal);
            vec![]
        }
        _ => {
            app.mode = Mode::AgentHandoff(modal);
            vec![]
        }
    }
}

/// Draw the Agent Handoff modal over `area`. Uses only theme roles (`DRAWN_PAIRS` compliant, zero amber).
pub fn draw(f: &mut Frame, app: &mut App, area: Rect) {
    let Mode::AgentHandoff(modal) = app.mode.clone() else {
        return;
    };
    let w = area.width.saturating_sub(4).clamp(32, 78);
    let inner_w = usize::from(w.saturating_sub(4)).max(16);
    let mut lines: Vec<Line<'static>> = vec![];

    // Title & packet header
    let kind_label = if modal.target.is_direct_chat() {
        "Session"
    } else {
        "Task"
    };
    lines.push(Line::from(vec![
        Span::styled(format!("{kind_label}: "), dim()),
        Span::styled(
            fit(&clean(modal.target.title()), inner_w.saturating_sub(10)),
            ink().add_modifier(Modifier::BOLD),
        ),
    ]));

    // Compact Handoff Packet summary
    let p = &modal.preview;
    let label = |l: &str| Span::styled(format!("{l:<12}"), dim());
    let branch = p.branch.as_deref().map(clean).filter(|s| !s.is_empty());
    lines.push(Line::from(vec![
        label("Branch"),
        Span::styled(
            fit(branch.as_deref().unwrap_or("—"), inner_w.saturating_sub(12)),
            ink(),
        ),
    ]));
    let files_word = if p.changed_files == 1 {
        "1 file".to_string()
    } else {
        format!("{} files", p.changed_files)
    };
    lines.push(Line::from(vec![
        label("Files"),
        Span::raw(format!("{files_word}  ")),
        Span::styled(format!("+{}", p.insertions), passed()),
        Span::raw(" "),
        Span::styled(format!("−{}", p.deletions), failed()),
    ]));
    let checks_raw = p.check_status.as_deref().unwrap_or("—");
    let checks_style = match checks_raw {
        "passed" | "ok" => passed(),
        "failed" | "error" => failed(),
        "running" | "pending" => running(),
        _ => dim(),
    };
    lines.push(Line::from(vec![
        label("Checks"),
        Span::styled(fit(&clean(checks_raw), inner_w.saturating_sub(12)), checks_style),
    ]));
    let chain_text = if p.relay_chain.is_empty() {
        agent_display_name(&p.from_agent)
    } else {
        format_relay_chain(&p.relay_chain)
    };
    lines.push(Line::from(vec![
        label("Relay chain"),
        sheet::badge(&fit(&chain_text, inner_w.saturating_sub(14)), Role::Fill),
    ]));

    if modal.loading {
        lines.push(Line::from(Span::styled("Reading handoff packet…", dim())));
    }
    if let Some(err) = &modal.error {
        for piece in wrap(&clean(err), inner_w) {
            lines.push(Line::from(Span::styled(piece, failed())));
        }
    }

    lines.push(Line::raw(""));
    lines.push(Line::from(Span::styled(
        if modal.submitting {
            "Handing off worktree…"
        } else {
            "Hand off to (j/k or 1–8):"
        },
        ink(),
    )));

    let from_lower = p.from_agent.trim().to_ascii_lowercase();
    let max_agents = usize::from(area.height.saturating_sub(15)).clamp(2, 8);
    let top = modal.selected.saturating_sub(max_agents.saturating_sub(1));
    for (i, agent) in p
        .ready_agents
        .iter()
        .enumerate()
        .skip(top)
        .take(max_agents)
    {
        let here = i == modal.selected;
        let is_current = !from_lower.is_empty() && agent.id.to_ascii_lowercase() == from_lower;
        let display = if agent.name.trim().is_empty() {
            agent_display_name(&agent.id)
        } else {
            clean(&agent.name)
        };
        let model_tag = agent
            .model
            .as_deref()
            .map(clean)
            .filter(|m| !m.is_empty())
            .map(|m| format!(" · {m}"))
            .unwrap_or_default();
        let cur_tag = if is_current { " (current)" } else { "" };
        let text = format!(" {}  {display}{model_tag}{cur_tag}", i + 1);
        let fitted = fit(&text, inner_w);
        if here && !modal.editing_note {
            let pad = inner_w.saturating_sub(width(&fitted));
            lines.push(Line::from(Span::styled(
                format!("{fitted}{}", " ".repeat(pad)),
                selected(),
            )));
        } else if here {
            lines.push(Line::from(Span::styled(
                fitted,
                ink().add_modifier(Modifier::BOLD),
            )));
        } else {
            lines.push(Line::from(Span::styled(
                fitted,
                if is_current { dim() } else { ink() },
            )));
        }
    }

    lines.push(Line::raw(""));
    let note_prefix = if modal.editing_note {
        "Note: "
    } else {
        "Note (Tab): "
    };
    let note_room = inner_w.saturating_sub(width(note_prefix) + 1);
    let note_body = if modal.note.is_empty() && !modal.editing_note {
        Span::styled(fit("optional 1-line steering note", note_room), dim())
    } else {
        Span::raw(fit(&clean(&modal.note), note_room))
    };
    let mut note_spans = vec![
        Span::styled(note_prefix, if modal.editing_note { ink() } else { dim() }),
        note_body,
    ];
    if modal.editing_note {
        note_spans.push(Span::styled("▏", ink()));
    }
    lines.push(Line::from(note_spans));

    lines.push(Line::raw(""));
    let mut footer = sheet::act(marks().enter, "confirm handoff", true);
    footer.push(Span::raw("  "));
    footer.extend(sheet::act("Tab", "note", false));
    footer.push(Span::raw("  "));
    footer.extend(sheet::act("Esc", "cancel", false));
    lines.push(crate::view::fit_line(Line::from(footer), inner_w));

    let h = area.height.saturating_sub(2).min(lines.len() as u16 + 2);
    let rect = Rect::new(
        area.x + (area.width.saturating_sub(w)) / 2,
        area.y + (area.height.saturating_sub(h)) / 2,
        w,
        h,
    );
    let block = crate::view::dialog(f, rect, " Agent Handoff ");
    f.render_widget(Paragraph::new(lines).block(block), rect);
}
