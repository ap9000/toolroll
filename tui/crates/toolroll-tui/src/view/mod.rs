//! Drawing the screen from the App, immediate-mode, every frame (layout from the live size each time).
//!
//! Pair status words and marks with yellow for Needs you, blue for running, green for passed and red for failed.
//! Styles come from theme roles and marks from the selected glyph set.
mod chrome;
mod detail;
mod dialogs;
mod diff;
mod steps;
mod terminal;

pub(in crate::view) use chrome::key_name;
pub use chrome::{
    cost_line, list_width_drawn, list_width_max, look_of, quota_headroom_line, TopItem, LIST_MIN,
    NARROW_WIDTH, RAIL_WIDTH,
};
pub(crate) use chrome::{draw_keys, draw_list, draw_rail, draw_status, draw_top};
pub(in crate::view) use detail::draw_transcript_body;
pub(crate) use detail::{draw_composer, draw_right};
pub use detail::{live_head, situation_lines};
pub(crate) use dialogs::draw_overlay;
pub use dialogs::{dialog, TERMS_TOO_LONG};
pub(crate) use diff::draw_diff;
pub use diff::THREAD_DIFF_WORDS;
pub use steps::{
    build_clock, build_wait, facts_of, failure_words, just_code_words, steps_lines, strip, Facts,
    AGENT_SAID_ROWS, AGENT_SAID_SHOWN,
};
pub(in crate::view) use steps::{
    checks_style, failure_lines, lower_first, owed_words, pipeline_carries_stage,
    plan_stopped_lines, waiting_lines,
};
pub(crate) use steps::{draw_steps, facts_line, pipeline_at};
pub(crate) use terminal::draw_terminal;

use crate::app::{
    App, ComposerClick, Focus, Item, Mode, NoteKind, Section, StepDestination, StepLink, Tab, Tone,
};
use crate::keys::Action;
use crate::review::{self, Checks, Kind, Note, Row};
use crate::settings::{Column, Density};
use crate::sheet;
use crate::syntax::{Highlights, Source, Token};
use crate::text::{clean, fit, width, wrap};
use crate::theme::{
    base, dim, failed, ground, ink, line, marks, needs_you, passed, running, selected, wash,
};
use crate::transcript;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Clear, Padding, Paragraph};
use ratatui::Frame;
use toolroll_api::{StepCard, StepCards};

/// Running spinner glyph respecting `reduced_motion` and the active glyph set.
pub(crate) fn live_mark(app: &App) -> &'static str {
    if app.prefs.settings.reduced_motion {
        return marks().running;
    }
    let frames = if app.prefs.settings.glyphs == crate::theme::Glyphs::Ascii {
        [marks().running, "/", "-", "\\"]
    } else {
        [marks().running, "◓", "◑", "◒"]
    };
    frames[app.spinner_frame % frames.len()]
}

/// "2026-11-14T12:00:00.000Z" → seconds since the epoch (UTC only; anything else is None).
pub fn epoch(iso: &str) -> Option<i64> {
    let b = iso.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || !iso.ends_with('Z') {
        return None;
    }
    let n = |r: std::ops::Range<usize>| iso.get(r).and_then(|s| s.parse::<i64>().ok());
    let (y, m, d, hh, mm, ss) = (
        n(0..4)?,
        n(5..7)?,
        n(8..10)?,
        n(11..13)?,
        n(14..16)?,
        n(17..19)?,
    );
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468) * 86_400 + hh * 3600 + mm * 60 + ss)
}

pub fn duration(secs: i64) -> String {
    let secs = secs.max(0);
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m {:02}s", secs / 60, secs % 60)
    } else {
        format!("{}h {:02}m", secs / 3600, (secs % 3600) / 60)
    }
}

/// A waiting task in one line: "Last build failed · <reason> · next try in 1m 40s", from the engine's own due time.
pub fn waiting_words(w: &toolroll_api::Waiting, now: i64) -> String {
    let next = match w.retry_at.as_deref().and_then(epoch) {
        Some(at) if at > now => format!("next try in {}", duration(at - now)),
        // Due, and not started yet (a builder must take it): never "trying again now".
        Some(_) => "retry due; waiting to start".to_string(),
        None => "next try when a builder is free".to_string(),
    };
    // A planner's own backoff tries the plan again, not a build.
    let attempt = if w.attempt == "plan" {
        "Last plan attempt failed"
    } else {
        "Last build failed"
    };
    match w.last_failure.as_deref().map(clean) {
        Some(why) if !why.is_empty() => format!("{attempt} · {why} · {next}"),
        _ => format!("Waiting · {next}"),
    }
}

/// The engine's suggestion beside Retry, without its "retry as it is" (Retry is the key right under it).
pub fn suggestion_words(s: &str) -> Option<String> {
    let s = clean(s);
    let rest = s
        .strip_prefix("Retry as it is;")
        .or_else(|| s.strip_prefix("Retry as it is."))
        .map(str::trim)
        .unwrap_or(s.trim());
    let mut chars = rest.chars();
    let first = chars.next()?;
    Some(format!("{}{}", first.to_uppercase(), chars.as_str()))
}

/// A Complete row's check since acceptance (Work's `check`), in a few words for its second line.
pub fn after_check_words(check: &str) -> Option<&'static str> {
    match check {
        "failed" => Some("checks failed after acceptance"),
        "stale" => Some("checks out of date"),
        "unreadable" => Some("checks couldn't be read"),
        _ => None,
    }
}

/// A line cut to `w` cells with an ellipsis (ratatui would cut it silently).
pub(crate) fn fit_line(line: Line<'static>, w: usize) -> Line<'static> {
    if line.width() <= w {
        return line;
    }
    let mut out = vec![];
    let mut used = 0;
    for span in line.spans {
        let sw = width(&span.content);
        if used + sw < w {
            used += sw;
            out.push(span);
        } else {
            out.push(Span::styled(fit(&span.content, w - used), span.style));
            break;
        }
    }
    Line::from(out)
}

pub fn draw(f: &mut Frame, app: &mut App) {
    crate::theme::set_look(app.prefs.theme, app.prefs.settings.glyphs);
    app.areas.links.clear();
    app.areas.steps.clear();
    app.areas.diff_files.clear();
    app.areas.diff_files_rail = Rect::default();
    app.areas.next_step_actions.clear();
    app.areas.fold_toggles.clear();
    app.areas.builder_button = None;
    app.areas.builder_controls.clear();
    app.areas.lead_providers_button = Rect::default();
    app.areas.lead_send = Rect::default();
    app.areas.lead_provider_controls.clear();
    app.areas.approval_dialog = Rect::default();
    app.areas.approval_controls.clear();
    app.areas.steer_targets.clear();
    app.areas.spinner_visible = false;
    // On screen this frame only if draw_terminal draws it, and no dialog is drawn over it.
    if let Some(pane) = app.term.as_mut() {
        pane.drawn = false;
    }
    // No dialog on screen until draw_overlay draws one this frame (a window too small draws none).
    app.drawn_dialog = None;
    draw_frame(f, app);
    let dialog = !matches!(
        app.mode,
        Mode::Normal
            | Mode::TakeOver
            | Mode::ShellOpening
            | Mode::Steer(_)
            | Mode::ChatCompose(_)
            | Mode::NewTask(..)
            | Mode::Note(..)
            | Mode::ListFilter(_)
    );
    if let Some(pane) = app.term.as_mut().filter(|_| dialog) {
        pane.drawn = false;
    }
    // A dialog may be drawn over a link's words: nothing is made clickable under it.
    if dialog {
        app.areas.links.clear();
    }
    // Typing stops when its terminal isn't on screen; t starts it again once it is.
    if app.mode == Mode::TakeOver && !app.term.as_ref().is_some_and(|p| p.drawn) {
        app.mode = Mode::Normal;
        app.status = Some((Tone::Said, crate::app::OFF_SCREEN.into()));
    }
    if app.prefs.settings.glyphs == crate::theme::Glyphs::Ascii {
        // Every symbol drawn, borders included, as its ASCII stand-in.
        for cell in f.buffer_mut().content.iter_mut() {
            let mut chars = cell.symbol().chars();
            if let (Some(c), None) = (chars.next(), chars.next()) {
                if let Some(a) = crate::theme::ascii_of(c) {
                    cell.set_char(a);
                }
            }
        }
    }
}

/// The status line's cells on a window this wide (inside the frame's margin and a cell each side).
pub fn status_width(width: u16) -> u16 {
    let margin = u16::from(width >= 100);
    width.saturating_sub(2 * margin + 2)
}

fn draw_frame(f: &mut Frame, app: &mut App) {
    let area = f.area();
    app.last_width = area.width;
    app.areas.lead_row = Rect::default();
    app.areas.chat_area = Rect::default();
    app.areas.peek_area = Rect::default();
    app.areas.agents_refresh = Rect::default();
    sheet::paint(f.buffer_mut(), area, ground());
    if area.height < 8 || area.width < 34 {
        f.render_widget(Paragraph::new("Make the window larger."), area);
        return;
    }
    draw_top(f, app, Rect { height: 1, ..area });
    // The frame: the top bar, a gutter row on a tall window, the sheets, then what was said and the key bar.
    let gutter = u16::from(area.height >= 30);
    let margin = u16::from(area.width >= 100);
    let keys_h = u16::from(app.prefs.settings.key_bar);
    let body = Rect {
        x: area.x + margin,
        y: area.y + 1 + gutter,
        width: area.width.saturating_sub(2 * margin),
        height: area.height.saturating_sub(1 + gutter + 1 + keys_h),
    };
    let status = Rect {
        x: area.x + margin + 1,
        y: body.bottom(),
        width: status_width(area.width),
        height: 1,
    };
    let keys = Rect {
        y: status.y + 1,
        height: keys_h,
        ..status
    };
    // The list's sheet, a one-cell gutter (the divider a drag moves), and the panels' sheets. The list is full, a slim
    // rail of status marks, or hidden; on either side; set aside while a panel is zoomed or the window is narrow.
    app.areas.body = body;
    let narrow = area.width < NARROW_WIDTH;
    app.narrow = narrow;
    let list_state = if app.zoom || narrow {
        crate::viewstate::ListState::Hidden
    } else {
        app.list_state
    };
    let split = match list_state {
        crate::viewstate::ListState::Full => list_width_drawn(app.split, body.width),
        crate::viewstate::ListState::Rail => RAIL_WIDTH,
        crate::viewstate::ListState::Hidden => 0,
    };
    let gap = u16::from(split > 0);
    let on_right = app.side == crate::viewstate::Side::Right;
    let left = Rect {
        x: if on_right {
            body.right().saturating_sub(split)
        } else {
            body.x
        },
        width: split,
        ..body
    };
    let right = Rect {
        x: if on_right {
            body.x
        } else {
            body.x + split + gap
        },
        width: body.width.saturating_sub(split + gap),
        ..body
    };
    app.areas.split_x = if split == 0 {
        u16::MAX
    } else if on_right {
        left.x.saturating_sub(1)
    } else {
        body.x + split
    };
    // The Agents screen is a screen of its own: one sheet across the body while it is open (agents.rs).
    if app.agents_screen.is_some() {
        app.areas.list = Rect::default();
        app.areas.rows.clear();
        app.areas.tabs.clear();
        app.panes.areas = vec![];
        let inner = sheet::sheet(f.buffer_mut(), body);
        app.areas.right = inner;
        crate::agents::draw(f, app, inner);
        draw_status(f, app, status);
        if app.prefs.settings.key_bar {
            draw_keys(f, app, keys);
        }
        draw_overlay(f, app, area);
        return;
    }
    // Narrow, the list asked for (b, or Esc from a panel): the list across the whole column, no panel under it.
    if narrow && app.narrow_list && !app.zoom {
        app.panes.areas = vec![];
        app.areas.tabs.clear();
        app.areas.split_x = u16::MAX;
        let list = sheet::sheet(f.buffer_mut(), body);
        draw_list(f, app, list);
        draw_status(f, app, status);
        if app.prefs.settings.key_bar {
            draw_keys(f, app, keys);
        }
        draw_overlay(f, app, area);
        return;
    }
    let alone = app.zoom || narrow;
    let focus = app.effective_focus();
    match list_state {
        crate::viewstate::ListState::Full => {
            let list = sheet::sheet(f.buffer_mut(), left);
            if focus == Focus::List && !alone {
                sheet::focus_bar(f.buffer_mut(), left);
            }
            draw_list(f, app, list);
        }
        crate::viewstate::ListState::Rail => {
            let list = sheet::sheet(f.buffer_mut(), left);
            if focus == Focus::List && !alone {
                sheet::focus_bar(f.buffer_mut(), left);
            }
            draw_rail(f, app, list);
        }
        crate::viewstate::ListState::Hidden => {
            app.areas.list = Rect::default();
            app.areas.rows.clear();
        }
    }
    // Central Lead chat + Peeked Task docked split (Slice 3), or single Lead chat (Slice 2), or the task panel(s).
    if app.chat_split_active() {
        app.panes.areas = vec![];
        let chat_w = (u32::from(right.width.saturating_sub(1)) * 48 / 100) as u16;
        let chat_rect = Rect {
            x: right.x,
            y: right.y,
            width: chat_w,
            height: right.height,
        };
        let peek_rect = Rect {
            x: right.x + chat_w + 1,
            y: right.y,
            width: right.width.saturating_sub(chat_w + 1),
            height: right.height,
        };
        app.areas.chat_area = chat_rect;
        app.areas.peek_area = peek_rect;
        let chat_inner = sheet::sheet(f.buffer_mut(), chat_rect);
        crate::chat::draw(f, app, chat_inner, true);
        let peek_inner = sheet::sheet(f.buffer_mut(), peek_rect);
        draw_right(f, app, peek_inner);
        let peeked = app.search.as_ref().filter(|_| !app.chat_focused());
        if let Some(q) = peeked.map(|s| s.query.clone()) {
            crate::search::highlight(f.buffer_mut(), app.areas.content, &q);
        }
        if focus == Focus::Detail {
            let active_rect = match app.chat_focus {
                crate::chat::ChatFocus::Chat => chat_rect,
                crate::chat::ChatFocus::Peek => peek_rect,
            };
            sheet::outline_focus(f.buffer_mut(), active_rect);
        }
    } else if app.chat_open {
        app.panes.areas = vec![];
        app.areas.tabs.clear();
        app.areas.chat_area = right;
        let inner = sheet::sheet(f.buffer_mut(), right);
        app.areas.right = inner;
        crate::chat::draw(f, app, inner, false);
        if focus == Focus::Detail && !alone && list_state != crate::viewstate::ListState::Hidden {
            sheet::focus_bar(f.buffer_mut(), right);
        }
    } else {
        // One panel, or two to four (panes.rs): each its own sheet; the focused one is the workbench's own, the others
        // watch their tasks. Zoomed, or on a narrow window: the focused panel alone.
        let layout = if alone {
            crate::panes::Layout::Focused
        } else {
            app.panes.layout
        };
        let places = crate::panes::places(layout, right, app.panes.ratio_x, app.panes.ratio_y);
        app.panes.areas = if alone { vec![] } else { places.clone() };
        let several = places.len() > 1;
        for (i, place) in places.iter().enumerate() {
            let slot = if alone { app.panes.focus } else { i };
            let inner = sheet::sheet(f.buffer_mut(), *place);
            if slot == app.panes.focus {
                draw_right(f, app, inner);
                // Search: every match in this panel lit.
                if let Some(q) = app.search.as_ref().map(|s| s.query.clone()) {
                    crate::search::highlight(f.buffer_mut(), app.areas.content, &q);
                }
                // With several panels, the focused one is outlined in ink, heavy (reads without colour too);
                // with one panel beside the list, a crisp top accent bar shows when Detail holds keyboard focus.
                if several {
                    sheet::outline_focus(f.buffer_mut(), *place);
                } else if focus == Focus::Detail
                    && !alone
                    && list_state != crate::viewstate::ListState::Hidden
                {
                    sheet::focus_bar(f.buffer_mut(), *place);
                }
            } else {
                crate::panes::draw_watch(f, app, slot, inner);
            }
        }
    }
    draw_status(f, app, status);
    if app.prefs.settings.key_bar {
        draw_keys(f, app, keys);
    }
    draw_overlay(f, app, area);
}

/// How a pane's content is laid out: for the screen (wrapped and cut to its width, with its key hints and rules), or
/// whole for export (no width to cut to, no key hints, no rules). One content, laid out either way: what is drawn,
/// searched and exported can't drift apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Room {
    pub w: usize,
    /// Key hints ("r  Retry") and rules drawn.
    pub hints: bool,
}

/// The width an export is laid out at: wide enough that no line is ever cut.
pub const EXPORT_WIDTH: usize = 10_000;

impl Room {
    /// As drawn, `w` cells wide.
    pub fn screen(w: usize) -> Room {
        Room { w, hints: true }
    }
    /// Whole, for export: no width, no key hints, no rules.
    pub fn export() -> Room {
        Room {
            w: EXPORT_WIDTH,
            hints: false,
        }
    }
    /// Laid out whole (never cut, never padded out to a width).
    pub fn whole(self) -> bool {
        self.w >= EXPORT_WIDTH
    }
}

/// A count of files in words: "1 file", "3 files".
pub fn files_words(n: i64) -> String {
    if n == 1 {
        "1 file".into()
    } else {
        format!("{n} files")
    }
}
