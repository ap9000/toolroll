//! Standing Directions quick viewer & adder (`:directions` Command Palette action).
//!
//! Backed by `GET /engine/directions` and `POST /engine/directions` (with `/api/directions` fallback
//! and graceful session-local fallback on older servers returning 404/405).
//! Uses ONLY theme roles from `theme.rs` (zero amber/yellow, full `DRAWN_PAIRS` contrast compliance).
use crate::app::{App, Effect, Mode, Tone};
use crate::sheet;
use crate::text::{clean, fit, width, wrap};
use crate::theme::{dim, failed, ink, line, passed, running, selected, Role};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::style::Modifier;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;
use toolroll_api::{ApiError, DirectionAddOutcome, DirectionsListOutcome, StandingDirection};

pub const MAX_DIRECTION_CHARS: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DirectionsModal {
    pub directions: Vec<StandingDirection>,
    pub loading: bool,
    pub submitting: bool,
    pub unsupported: bool,
    pub selected: usize,
    pub adding: bool,
    pub draft: String,
    pub scopes: Vec<String>,
    pub scope_index: usize,
    pub error: Option<String>,
}

/// Open the Standing Directions modal (`:directions`) and trigger a live read from the engine.
pub fn open(app: &mut App) -> Vec<Effect> {
    app.mode = Mode::Directions(DirectionsModal {
        directions: app.standing_directions.clone(),
        loading: true,
        ..DirectionsModal::default()
    });
    vec![Effect::FetchDirections]
}

/// Apply `GET /engine/directions` response to the modal and cache.
pub fn on_listed(app: &mut App, result: Result<DirectionsListOutcome, ApiError>) -> Vec<Effect> {
    match result {
        Ok(DirectionsListOutcome::Listed {
            directions: list,
            scopes,
        }) => {
            let scopes = scopes.unwrap_or_else(|| legacy_scopes(app));
            app.standing_directions = list.clone();
            if let Mode::Directions(ref mut modal) = app.mode {
                modal.directions = list;
                modal.scopes = scopes;
                modal.scope_index = 0;
                modal.loading = false;
                modal.unsupported = false;
                modal.error = None;
                if !modal.directions.is_empty() {
                    modal.selected = modal.selected.min(modal.directions.len() - 1);
                } else {
                    modal.selected = 0;
                }
            }
            vec![]
        }
        Ok(DirectionsListOutcome::Unsupported) => {
            let scopes = legacy_scopes(app);
            if let Mode::Directions(ref mut modal) = app.mode {
                modal.scopes = scopes;
                modal.scope_index = 0;
                modal.loading = false;
                modal.unsupported = true;
                modal.error = None;
            }
            vec![]
        }
        Err(ApiError::SessionEnded) => app.failed_pub(ApiError::SessionEnded),
        Err(e) => {
            if let Mode::Directions(ref mut modal) = app.mode {
                modal.loading = false;
                modal.error = Some(clean(&e.to_string()));
            }
            vec![]
        }
    }
}

/// Apply `POST /engine/directions` response.
pub fn on_added(
    app: &mut App,
    text: String,
    scope: Option<String>,
    result: Result<DirectionAddOutcome, ApiError>,
) -> Vec<Effect> {
    match result {
        Ok(DirectionAddOutcome::Added(dir)) => {
            let on = dir.enabled;
            app.standing_directions.push(dir.clone());
            if let Mode::Directions(ref mut modal) = app.mode {
                modal.submitting = false;
                modal.adding = false;
                modal.draft.clear();
                modal.error = None;
                modal.directions.push(dir);
                modal.selected = modal.directions.len().saturating_sub(1);
            }
            app.say(
                Tone::Said,
                if on {
                    "Standing direction saved."
                } else {
                    "Saved, but off. Press w to turn it on in your browser."
                },
            );
            vec![]
        }
        Ok(DirectionAddOutcome::Unsupported) => {
            let local = StandingDirection {
                id: format!("local-{}", app.standing_directions.len() + 1),
                scope: scope.unwrap_or_else(|| "global".into()),
                text,
                enabled: true,
                source: "user".into(),
                created_at: String::new(),
                updated_at: String::new(),
            };
            app.standing_directions.push(local.clone());
            if let Mode::Directions(ref mut modal) = app.mode {
                modal.submitting = false;
                modal.adding = false;
                modal.draft.clear();
                modal.unsupported = true;
                modal.error = None;
                modal.directions.push(local);
                modal.selected = modal.directions.len().saturating_sub(1);
            }
            app.say(
                Tone::Said,
                "Server does not expose /engine/directions yet — kept for this session only.",
            );
            vec![]
        }
        Ok(DirectionAddOutcome::Refused(words)) => {
            if let Mode::Directions(ref mut modal) = app.mode {
                modal.submitting = false;
                modal.error = Some(clean(&words));
            }
            app.say(Tone::Refused, clean(&words));
            vec![]
        }
        Err(ApiError::SessionEnded) => app.failed_pub(ApiError::SessionEnded),
        Err(e) => {
            if let Mode::Directions(ref mut modal) = app.mode {
                modal.submitting = false;
                modal.error = Some(clean(&e.to_string()));
            }
            app.say(Tone::Refused, clean(&e.to_string()));
            vec![]
        }
    }
}

fn legacy_scopes(app: &App) -> Vec<String> {
    let mut scopes = vec![String::from("global")];
    scopes.extend(active_project_scope(app));
    scopes
}

fn active_project_scope(app: &App) -> Option<String> {
    if !app.project_name.trim().is_empty() {
        return Some(clean(&app.project_name));
    }
    app.selected_item()
        .and_then(|i| i.project.as_deref())
        .map(clean)
        .filter(|p| !p.is_empty())
        .or_else(|| {
            app.project
                .as_deref()
                .and_then(|p| std::path::Path::new(p).file_name())
                .and_then(|n| n.to_str())
                .map(clean)
                .filter(|p| !p.is_empty())
        })
}

/// Handle a keystroke while `Mode::Directions` is open.
pub fn key(app: &mut App, mut modal: DirectionsModal, key: KeyEvent) -> Vec<Effect> {
    let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
    let alt = key.modifiers.contains(KeyModifiers::ALT);

    if modal.adding {
        match key.code {
            KeyCode::Esc => {
                modal.adding = false;
                modal.draft.clear();
                modal.error = None;
                app.mode = Mode::Directions(modal);
                vec![]
            }
            KeyCode::Tab => {
                if !modal.scopes.is_empty() && !modal.submitting {
                    modal.scope_index = (modal.scope_index + 1) % modal.scopes.len();
                }
                app.mode = Mode::Directions(modal);
                vec![]
            }
            KeyCode::Backspace => {
                modal.draft.pop();
                app.mode = Mode::Directions(modal);
                vec![]
            }
            KeyCode::Enter => {
                let text = modal.draft.trim().to_string();
                if text.is_empty() || modal.submitting {
                    app.mode = Mode::Directions(modal);
                    return vec![];
                }
                let Some(scope) = modal.scopes.get(modal.scope_index).cloned() else {
                    app.mode = Mode::Directions(modal);
                    return vec![];
                };
                if modal.unsupported {
                    let local = StandingDirection {
                        id: format!("local-{}", modal.directions.len() + 1),
                        scope,
                        text,
                        enabled: true,
                        source: "user".into(),
                        created_at: String::new(),
                        updated_at: String::new(),
                    };
                    app.standing_directions.push(local.clone());
                    modal.directions.push(local);
                    modal.selected = modal.directions.len().saturating_sub(1);
                    modal.adding = false;
                    modal.draft.clear();
                    app.mode = Mode::Directions(modal);
                    app.say(
                        Tone::Said,
                        "Added standing direction locally (server endpoint unavailable).",
                    );
                    return vec![];
                }
                modal.submitting = true;
                modal.error = None;
                app.mode = Mode::Directions(modal);
                app.say(Tone::Said, "Saving standing direction…");
                vec![Effect::AddDirection {
                    text,
                    scope: Some(scope),
                }]
            }
            KeyCode::Char(c) if !ctrl && !alt && !c.is_control() => {
                if modal.draft.chars().count() < MAX_DIRECTION_CHARS {
                    modal.draft.push(c);
                }
                app.mode = Mode::Directions(modal);
                vec![]
            }
            _ => {
                app.mode = Mode::Directions(modal);
                vec![]
            }
        }
    } else {
        match key.code {
            KeyCode::Esc | KeyCode::Char('q') => {
                app.mode = Mode::Normal;
                vec![]
            }
            KeyCode::Down | KeyCode::Char('j') => {
                if !modal.directions.is_empty() {
                    modal.selected = (modal.selected + 1).min(modal.directions.len() - 1);
                }
                app.mode = Mode::Directions(modal);
                vec![]
            }
            KeyCode::Up | KeyCode::Char('k') => {
                modal.selected = modal.selected.saturating_sub(1);
                app.mode = Mode::Directions(modal);
                vec![]
            }
            KeyCode::Char('a') | KeyCode::Char('i') | KeyCode::Char('+') => {
                if !modal.loading && !modal.scopes.is_empty() {
                    modal.adding = true;
                    modal.scope_index = 0;
                    modal.error = None;
                }
                app.mode = Mode::Directions(modal);
                vec![]
            }
            KeyCode::Char('w') => {
                app.mode = Mode::Directions(modal);
                app.say(Tone::Said, "Opening Toolroll in your browser…");
                vec![Effect::OpenPage("standing-directions")]
            }
            KeyCode::Char('r') => {
                modal.loading = true;
                modal.error = None;
                app.mode = Mode::Directions(modal);
                vec![Effect::FetchDirections]
            }
            _ => {
                app.mode = Mode::Directions(modal);
                vec![]
            }
        }
    }
}

/// Render the Standing Directions quick viewer & adder modal.
pub fn draw(f: &mut Frame, _app: &App, modal: &DirectionsModal, area: Rect) {
    let w = area.width.saturating_sub(4).clamp(40, 86);
    let inner_w = usize::from(w.saturating_sub(4)).max(20);
    let max_h = area.height.saturating_sub(2).max(10);

    let mut lines: Vec<Line<'static>> = Vec::new();
    let count = modal.directions.iter().filter(|dir| dir.enabled).count();
    let mut header_spans = vec![Span::styled(
        "Standing Directions",
        ink().add_modifier(Modifier::BOLD),
    )];
    header_spans.push(Span::raw("  "));
    if modal.loading {
        header_spans.push(sheet::badge("Loading…", Role::Running));
    } else if modal.unsupported {
        header_spans.push(sheet::badge("Local fallback", Role::Fill));
    } else {
        header_spans.push(sheet::badge(&format!("{count} active"), Role::Passed));
    }
    lines.push(Line::from(header_spans));
    lines.push(Line::from(Span::styled(
        fit(
            "Durable plain-English rules always applied to Lead and worker prompts.",
            inner_w,
        ),
        dim(),
    )));

    if modal.unsupported {
        lines.push(Line::from(Span::styled(
            fit(
                "Note: this server build does not expose /engine/directions — new rules stay in this session.",
                inner_w,
            ),
            dim(),
        )));
    }
    if let Some(err) = &modal.error {
        lines.push(Line::from(Span::styled(fit(err, inner_w), failed())));
    }
    lines.push(Line::from(Span::styled("─".repeat(inner_w), line())));

    let list_budget = usize::from(max_h).saturating_sub(if modal.adding { 12 } else { 8 });
    if modal.directions.is_empty() && !modal.loading {
        lines.push(Line::from(Span::styled(
            if modal.scopes.is_empty() {
                "No projects available."
            } else {
                "No standing directions yet. Press a to add one."
            },
            dim(),
        )));
    } else {
        for (idx, dir) in modal.directions.iter().enumerate() {
            if idx >= list_budget.max(2) {
                let more = modal.directions.len().saturating_sub(idx);
                lines.push(Line::from(Span::styled(
                    format!("↓ {more} more · j/k scroll"),
                    dim(),
                )));
                break;
            }
            let scope_label = if dir.scope.trim().is_empty() {
                "global".to_string()
            } else {
                clean(&dir.scope)
            };
            let scope_role = if scope_label == "global" {
                Role::Fill
            } else {
                Role::Running
            };
            let badge = sheet::badge(&scope_label, scope_role);
            let badge_w = width(&badge.content);
            let status_mark = if dir.enabled { "On " } else { "Off " };
            let status_style = if dir.enabled { passed() } else { dim() };
            let text_w = inner_w.saturating_sub(badge_w + 5).max(8);
            let text = clean(&dir.text);
            let wrapped = wrap(&text, text_w);
            let first = wrapped.first().cloned().unwrap_or_default();
            let mut row = Line::from(vec![
                Span::styled(status_mark, status_style),
                badge,
                Span::raw(" "),
                Span::styled(fit(&first, text_w), ink()),
            ]);
            if idx == modal.selected && !modal.adding {
                row = sheet::band(row, inner_w, selected());
            }
            lines.push(row);
        }
    }

    if modal.adding {
        lines.push(Line::raw(""));
        let scope = modal
            .scopes
            .get(modal.scope_index)
            .map(|s| clean(s))
            .unwrap_or_default();
        lines.push(Line::from(Span::styled(
            "Add direction",
            ink().add_modifier(Modifier::BOLD),
        )));
        for part in wrap(&scope, inner_w) {
            lines.push(Line::from(Span::styled(part, running())));
        }
        let draft_shown = fit(&clean(&modal.draft), inner_w.saturating_sub(4));
        lines.push(Line::from(vec![
            Span::styled("› ", running()),
            Span::styled(draft_shown, ink().patch(crate::theme::field())),
            Span::styled("▏", ink().patch(crate::theme::field())),
        ]));
        lines.push(Line::raw(""));
        lines.push(Line::from(vec![
            sheet::keycap("Enter"),
            Span::styled(" save", dim()),
            Span::raw("   "),
            sheet::keycap("Tab"),
            Span::styled(" scope", dim()),
            Span::raw("   "),
            sheet::keycap("Esc"),
            Span::styled(" cancel", dim()),
        ]));
    } else {
        lines.push(Line::raw(""));
        let mut keys = Vec::new();
        if !modal.loading && !modal.scopes.is_empty() {
            keys.extend([
                sheet::keycap("a"),
                Span::styled(" add", dim()),
                Span::raw("   "),
            ]);
        }
        keys.extend([
            sheet::keycap("j/k"),
            Span::styled(" move", dim()),
            Span::raw("   "),
            sheet::keycap("w"),
            Span::styled(" change in browser", dim()),
            Span::raw("   "),
            sheet::keycap("r"),
            Span::styled(" refresh", dim()),
            Span::raw("   "),
            sheet::keycap("Esc"),
            Span::styled(" close", dim()),
        ]);
        lines.push(Line::from(keys));
    }

    let h = ((lines.len() as u16) + 2).min(max_h);
    let r = Rect {
        x: area.x + area.width.saturating_sub(w) / 2,
        y: area.y + area.height.saturating_sub(h) / 2,
        width: w,
        height: h,
    };
    let max_lines = usize::from(h.saturating_sub(2));
    lines.truncate(max_lines);
    let block = crate::view::dialog(f, r, " Standing Directions ");
    f.render_widget(Paragraph::new(lines).block(block), r);
}
