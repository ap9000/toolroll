//! Fast `g` Goto & State-Filter picker:
//!
//! Pressing `g` globally (when not in text input) opens a crisp, single-keystroke popup:
//!   - `n` → Needs me
//!   - `w` → Working
//!   - `f` → Failed
//!   - `d` → Done
//!   - `p` → This project (filter to current task's project / cycle project)
//!   - `a` → All tasks
//!   - `l` → Live Fleet (`L`)
//!   - `c` → Lead Chat (`C`)
//!   - `b` → Shared Browser / open browser view (or clear notice if unavailable)
//!   - `g` → Jump to top (`gg` vim behavior preserved in list, Diff, Steps, Live & Lead Chat)
//!   - `Esc` → Close goto picker
use crate::app::{App, Effect, Filter, Focus, Mode, Tab, Tone};
use crate::keys::Action;
use crate::sheet;
use crate::text::{clean, fit, width};
use crate::theme::{dim, ink, line, running, Role};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::style::Modifier;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

/// Open the `g` Goto & State-Filter popup.
pub fn open(app: &mut App) -> Vec<Effect> {
    app.mode = Mode::Goto;
    vec![]
}

/// Handle a keystroke while the `g` Goto popup is open.
pub fn key(app: &mut App, key: KeyEvent) -> Vec<Effect> {
    if key
        .modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
    {
        if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
            app.mode = Mode::Normal;
            return app.run_action(Action::Quit);
        }
        return vec![];
    }
    match key.code {
        KeyCode::Esc | KeyCode::Char('q') => {
            app.mode = Mode::Normal;
            vec![]
        }
        KeyCode::Char('n') => apply_filter(app, Filter::NeedsMe),
        KeyCode::Char('w') => apply_filter(app, Filter::Working),
        KeyCode::Char('f') => apply_filter(app, Filter::Failed),
        KeyCode::Char('d') => apply_filter(app, Filter::Done),
        KeyCode::Char('p') => filter_this_project(app),
        KeyCode::Char('a') => {
            app.mode = Mode::Normal;
            if !app.chat_split_active() {
                app.chat_open = false;
            }
            app.focus = Focus::List;
            app.narrow_list = true;
            let mut fx = vec![];
            if !app.list_query.is_empty() {
                app.list_query.clear();
            }
            fx.extend(app.run_action(Action::FilterAll));
            fx
        }
        KeyCode::Char('l') => {
            app.mode = Mode::Normal;
            app.run_action(Action::LiveFleet)
        }
        KeyCode::Char('c') => {
            app.mode = Mode::Normal;
            app.run_action(Action::LeadChat)
        }
        KeyCode::Char('b') => {
            app.mode = Mode::Normal;
            if app.origin.is_some() {
                app.say(Tone::Said, "Opening Shared Browser…");
                vec![Effect::OpenBrowser]
            } else {
                app.say(
                    Tone::Said,
                    "Shared Browser is unavailable in this session — press w when connected.",
                );
                vec![]
            }
        }
        KeyCode::Char('g') => {
            app.mode = Mode::Normal;
            jump_to_top(app)
        }
        KeyCode::Char(c) if !c.is_control() => {
            app.mode = Mode::Normal;
            app.say(Tone::Said, format!("g {c} has no goto target."));
            vec![]
        }
        _ => vec![],
    }
}

fn apply_filter(app: &mut App, filter: Filter) -> Vec<Effect> {
    app.mode = Mode::Normal;
    if !app.chat_split_active() {
        app.chat_open = false;
    }
    app.focus = Focus::List;
    app.narrow_list = true;
    app.apply_goto_filter(filter)
}

/// Filter to the selected task's project (or cycle known projects / launcher project when already filtering).
fn filter_this_project(app: &mut App) -> Vec<Effect> {
    let mut projects: Vec<String> = app
        .all_items
        .iter()
        .filter_map(|i| i.project.as_deref())
        .map(clean)
        .filter(|p| !p.is_empty())
        .collect();
    projects.sort();
    projects.dedup();

    let selected_proj = app
        .selected_item()
        .and_then(|i| i.project.as_deref())
        .map(clean)
        .filter(|p| !p.is_empty());

    let next = match (&app.filter, selected_proj) {
        (Filter::Project(current), _) if projects.len() > 1 => {
            let idx = projects
                .iter()
                .position(|p| p == current)
                .map(|i| (i + 1) % projects.len())
                .unwrap_or(0);
            Some(Filter::Project(projects[idx].clone()))
        }
        (_, Some(proj)) => Some(Filter::Project(proj)),
        _ if app.project.is_some() => Some(Filter::ThisProject),
        _ if !projects.is_empty() => Some(Filter::Project(projects[0].clone())),
        _ => None,
    };

    match next {
        Some(filter) => apply_filter(app, filter),
        None => {
            app.mode = Mode::Normal;
            app.say(Tone::Said, "No project to filter by yet.");
            vec![]
        }
    }
}

/// `gg` vim jump-to-top across List, Diff, Steps, Live, Terminal, and Lead Chat.
fn jump_to_top(app: &mut App) -> Vec<Effect> {
    if app.chat_focused() {
        app.chat.follow = false;
        app.chat.scroll = 0;
        return vec![];
    }
    if app.effective_focus() == Focus::Detail {
        match app.tab {
            Tab::Diff => {
                app.diff_cursor = 0;
                app.diff_scroll = 0;
                return vec![];
            }
            Tab::Steps => {
                app.step_nav.offset = 0;
                app.step_nav.reveal = false;
                if let Some(first) = app
                    .steps_here()
                    .and_then(|s| s.cards.as_ref())
                    .and_then(|cards| cards.iter().find(|c| c.in_chain))
                    .map(|c| c.key.clone())
                {
                    app.step_nav.selected = Some(first);
                }
                return vec![];
            }
            Tab::Live => {
                app.follow = false;
                app.scroll = usize::MAX / 2;
                return vec![];
            }
            Tab::Terminal => {
                if let Some(pane) = app.term.as_mut().filter(|p| !p.sensitive) {
                    pane.scroll_by((pane.scroll as i64).saturating_add(10_000));
                } else {
                    app.follow = false;
                    app.scroll = usize::MAX / 2;
                }
                return vec![];
            }
        }
    }
    app.jump_list_top()
}

/// Draw the crisp single-keystroke `g` Goto & State-Filter popup.
pub fn draw(f: &mut Frame, app: &App, area: Rect) {
    let w = area.width.saturating_sub(6).clamp(34, 62);
    let inner_w = usize::from(w.saturating_sub(4)).max(16);

    let project_hint = app
        .selected_item()
        .and_then(|i| i.project.as_deref())
        .map(clean)
        .filter(|p| !p.is_empty())
        .or_else(|| (!app.project_name.is_empty()).then(|| app.project_name.clone()));

    let project_label = match project_hint {
        Some(ref p) => format!("This project ({})", fit(p, 16)),
        None => "This project".to_string(),
    };

    let browser_label = if app.origin.is_some() {
        "Shared Browser"
    } else {
        "Shared Browser (unavailable)"
    };

    let top_label =
        if app.effective_focus() == Focus::Detail && !app.chat_focused() && app.tab == Tab::Diff {
            "Jump to top of diff (gg)"
        } else if app.chat_focused() {
            "Jump to top of chat (gg)"
        } else {
            "Jump to top (gg)"
        };

    let make_row = |k: &str, label: &str, active: bool| -> Line<'static> {
        let cap = sheet::keycap(k);
        let cap_w = width(&cap.content);
        let tag = if active { "  active" } else { "" };
        let avail = inner_w.saturating_sub(cap_w + 2 + width(tag));
        let text = fit(label, avail);
        let mut spans = vec![
            cap,
            Span::raw("  "),
            Span::styled(
                text,
                if active {
                    ink().add_modifier(Modifier::BOLD)
                } else {
                    ink()
                },
            ),
        ];
        if active {
            spans.push(Span::raw("  "));
            spans.push(sheet::badge("active", Role::Running));
        }
        Line::from(spans)
    };

    let mut lines: Vec<Line<'static>> = vec![
        Line::from(Span::styled("Filter tasks", dim())),
        make_row("n", "Needs me", app.filter == Filter::NeedsMe),
        make_row("w", "Working", app.filter == Filter::Working),
        make_row("f", "Failed", app.filter == Filter::Failed),
        make_row("d", "Done", app.filter == Filter::Done),
        make_row(
            "p",
            &project_label,
            matches!(app.filter, Filter::ThisProject | Filter::Project(_)),
        ),
        make_row(
            "a",
            "All tasks",
            app.filter == Filter::All && app.list_query.is_empty(),
        ),
        Line::from(Span::styled("─".repeat(inner_w), line())),
        Line::from(Span::styled("Jump to view", dim())),
        make_row("l", "Live Fleet", false),
        make_row("c", "Lead Chat", app.chat_open || app.chat_docked),
        make_row("b", browser_label, false),
        make_row("g", top_label, false),
        Line::raw(""),
        Line::from(vec![
            sheet::keycap("Esc"),
            Span::styled(" close", dim()),
            Span::raw("   "),
            Span::styled("single-keystroke jump", running()),
        ]),
    ];

    let max_h = area.height.saturating_sub(2).max(6);
    let h = ((lines.len() as u16) + 2).min(max_h);
    let r = Rect {
        x: area.x + area.width.saturating_sub(w) / 2,
        y: area.y + area.height.saturating_sub(h) / 2,
        width: w,
        height: h,
    };
    let max_lines = usize::from(h.saturating_sub(2));
    lines.truncate(max_lines);
    let block = crate::view::dialog(f, r, " Go to (g) ");
    f.render_widget(Paragraph::new(lines).block(block), r);
}
