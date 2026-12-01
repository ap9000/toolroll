//! Compact `L` Live Fleet Overview: lists all active agents (`Role`, `Project`, `Task`, `Now`, `Helpers`, `Files`,
//! `Elapsed`) with `j`/`k` selection, `Enter` to focus, `v`/`h` to pin into split view, and `p`/`s`/`x` for
//! Pause/Steer/Stop (`Esc`/`L` closes).
use crate::app::{App, Effect, Filter, Focus, Mode, Section, Tab, Tone};
use crate::keys::Action;
use crate::panes::Layout;
use crate::sheet;
use crate::text::{clean, fit, width};
use crate::theme::{dim, failed, ink, marks, needs_you, passed, running, selected};
use crossterm::event::{KeyCode, KeyEvent};
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use toolroll_api::{ApiError, LiveFleetResponse, LiveFleetTile};

#[derive(Debug, Clone, Default, PartialEq)]
pub struct FleetState {
    pub tiles: Vec<LiveFleetTile>,
    pub selected: usize,
    pub fetching: bool,
    pub loaded: bool,
}

impl FleetState {
    pub fn clamp(&mut self) {
        if self.tiles.is_empty() {
            self.selected = 0;
        } else {
            self.selected = self.selected.min(self.tiles.len() - 1);
        }
    }

    pub fn current(&self) -> Option<&LiveFleetTile> {
        self.tiles.get(self.selected)
    }
}

/// Open (or toggle closed) the Live Fleet Overview modal.
pub fn open(app: &mut App) -> Vec<Effect> {
    if app.mode == Mode::LiveFleet {
        app.mode = Mode::Normal;
        return vec![];
    }
    if !app.fleet.loaded && app.fleet.tiles.is_empty() {
        app.fleet.tiles = synthesize_tiles(app);
    }
    app.fleet.clamp();
    app.fleet.fetching = true;
    app.mode = Mode::LiveFleet;
    vec![Effect::FetchLiveFleet]
}

/// Apply a `GET /agents/live` response; falls back cleanly to synthesized active rows if unavailable.
pub fn on_fleet(app: &mut App, result: Result<LiveFleetResponse, ApiError>) -> Vec<Effect> {
    app.fleet.fetching = false;
    match result {
        Ok(resp) => {
            let mut tiles = resp.tiles;
            tiles.sort_by_key(|t| state_rank(&t.state));
            app.fleet.tiles = tiles;
            app.fleet.loaded = true;
            app.fleet.clamp();
            vec![]
        }
        Err(ApiError::SessionEnded) => app.failed_pub(ApiError::SessionEnded),
        Err(_) => {
            if app.fleet.tiles.is_empty() {
                app.fleet.tiles = synthesize_tiles(app);
                app.fleet.clamp();
            }
            vec![]
        }
    }
}

fn state_rank(state: &str) -> u8 {
    match state {
        "needs-you" => 0,
        "working" => 1,
        "paused" => 2,
        "failed" => 3,
        "stopped" => 4,
        "done" => 5,
        _ => 6,
    }
}

/// Fallback fleet rows synthesized from `all_items` when `/agents/live` has not answered yet or is unavailable.
pub fn synthesize_tiles(app: &App) -> Vec<LiveFleetTile> {
    app.all_items
        .iter()
        .filter(|i| i.is_task && !i.thread && i.section == Section::Working)
        .map(|i| {
            let run_id = if app.selected_id().as_deref() == Some(i.id.as_str()) {
                app.steps.as_ref().and_then(|s| s.live_run).unwrap_or(0)
            } else {
                app.panes
                    .watches()
                    .find(|w| w.task == i.id)
                    .and_then(|w| w.transcript.run)
                    .unwrap_or(0)
            };
            let subagent_count = if app.selected_id().as_deref() == Some(i.id.as_str()) {
                crate::panes::subagent_summary(&app.transcript)
                    .map(|(n, _)| n)
                    .unwrap_or(0)
            } else {
                app.panes
                    .watches()
                    .find(|w| w.task == i.id)
                    .and_then(|w| crate::panes::subagent_summary(&w.transcript))
                    .map(|(n, _)| n)
                    .unwrap_or(0)
            };
            LiveFleetTile {
                run_id,
                task_id: i.id.clone(),
                title: i.title.clone(),
                project: i.project.clone(),
                role: "builder".into(),
                provider: app.facts.agent(&i.id).unwrap_or_default().to_string(),
                model: None,
                state: if i.paused {
                    "paused".into()
                } else {
                    "working".into()
                },
                now: if i.detail.is_empty() {
                    Some(i.word.clone())
                } else {
                    Some(i.detail.clone())
                },
                subagent_count,
                changed_files: 0,
                insertions: None,
                deletions: None,
                started_at: None,
                ended_at: None,
                why: None,
                stuck_why: None,
                quiet_since: None,
                local: Some(true),
                parent_run: None,
                task_href: None,
            }
        })
        .collect()
}

/// Handle a key while `Mode::LiveFleet` is open.
pub fn key(app: &mut App, key: KeyEvent) -> Vec<Effect> {
    match key.code {
        KeyCode::Esc | KeyCode::Char('L') => {
            app.mode = Mode::Normal;
            vec![]
        }
        KeyCode::Char('j') | KeyCode::Down => {
            if !app.fleet.tiles.is_empty() {
                app.fleet.selected = (app.fleet.selected + 1).min(app.fleet.tiles.len() - 1);
            }
            vec![]
        }
        KeyCode::Char('k') | KeyCode::Up => {
            app.fleet.selected = app.fleet.selected.saturating_sub(1);
            vec![]
        }
        KeyCode::Enter => {
            let Some(tile) = app.fleet.current().cloned() else {
                app.mode = Mode::Normal;
                return vec![];
            };
            app.mode = Mode::Normal;
            focus_task(app, &tile.task_id)
        }
        KeyCode::Char('v') => {
            let Some(tile) = app.fleet.current().cloned() else {
                app.mode = Mode::Normal;
                return vec![];
            };
            app.mode = Mode::Normal;
            app.pin_in_split(tile.task_id, Layout::SideBySide)
        }
        KeyCode::Char('h') => {
            let Some(tile) = app.fleet.current().cloned() else {
                app.mode = Mode::Normal;
                return vec![];
            };
            app.mode = Mode::Normal;
            app.pin_in_split(tile.task_id, Layout::Grid)
        }
        KeyCode::Char('p') => {
            let Some(tile) = app.fleet.current().cloned() else {
                app.mode = Mode::Normal;
                return vec![];
            };
            app.mode = Mode::Normal;
            if tile.run_id > 0 && !tile.task_id.is_empty() {
                let mut fx = focus_task(app, &tile.task_id);
                let paused = tile.state == "paused"
                    || app
                        .all_items
                        .iter()
                        .find(|i| i.id == tile.task_id)
                        .is_some_and(|i| i.paused);
                fx.extend(app.pause_run(&tile.task_id, tile.run_id, paused));
                fx
            } else {
                let mut fx = focus_task(app, &tile.task_id);
                fx.extend(app.run_action(Action::Pause));
                fx
            }
        }
        KeyCode::Char('s') => {
            let Some(tile) = app.fleet.current().cloned() else {
                app.mode = Mode::Normal;
                return vec![];
            };
            app.mode = Mode::Normal;
            let fx = focus_task(app, &tile.task_id);
            if tile.run_id > 0 || app.live_run().is_some() {
                app.mode = Mode::Steer(String::new());
            } else {
                app.say(
                    Tone::Refused,
                    "Nothing is building on this task, so there's no agent to steer.",
                );
            }
            fx
        }
        KeyCode::Char('x') => {
            let Some(tile) = app.fleet.current().cloned() else {
                app.mode = Mode::Normal;
                return vec![];
            };
            app.mode = Mode::Normal;
            let mut fx = focus_task(app, &tile.task_id);
            if tile.run_id > 0 {
                app.mode = Mode::ConfirmStop(tile.run_id);
            } else {
                fx.extend(app.run_action(Action::Stop));
            }
            fx
        }
        _ => vec![],
    }
}

fn focus_task(app: &mut App, task_id: &str) -> Vec<Effect> {
    let mut fx = vec![];
    if !app.items.iter().any(|i| i.id == task_id) && app.all_items.iter().any(|i| i.id == task_id) {
        fx.extend(app.set_filter(Filter::All));
    }
    if let Some(idx) = app.items.iter().position(|i| i.id == task_id) {
        if app.selected != idx {
            app.selected = idx;
            fx.extend(app.selection_changed());
        }
        app.focus = Focus::Detail;
        app.tab = Tab::Live;
        app.narrow_list = false;
        app.chat_open = false;
    } else if !task_id.is_empty() {
        app.say(Tone::Said, format!("Task {task_id} isn't listed right now."));
    }
    fx
}

fn format_role(role: &str) -> String {
    let r = clean(role);
    if r.is_empty() {
        "builder".into()
    } else {
        r
    }
}

fn format_elapsed(tile: &LiveFleetTile, now: i64) -> String {
    let Some(start) = tile.started_at.as_deref().and_then(crate::view::epoch) else {
        return "—".into();
    };
    let end = tile
        .ended_at
        .as_deref()
        .and_then(crate::view::epoch)
        .unwrap_or(now);
    crate::view::duration((end - start).max(0))
}

fn format_files(tile: &LiveFleetTile) -> String {
    if tile.changed_files == 0 {
        "—".into()
    } else if tile.changed_files == 1 {
        "1 file".into()
    } else {
        format!("{} files", tile.changed_files)
    }
}

fn format_helpers(tile: &LiveFleetTile) -> String {
    if tile.subagent_count == 0 {
        "—".into()
    } else if tile.subagent_count == 1 {
        "1".into()
    } else {
        tile.subagent_count.to_string()
    }
}

fn state_mark(state: &str) -> (&'static str, Style) {
    match state {
        "working" => (marks().running, running()),
        "needs-you" => (marks().needs, needs_you()),
        "done" => (marks().passed, passed()),
        "failed" => (marks().failed, failed()),
        _ => (marks().ended, dim()),
    }
}

/// Render the Live Fleet Overview modal lines (`Role`, `Project`, `Task`, `Now`, `Helpers`, `Files`, `Elapsed`).
pub fn lines(app: &App, area: Rect) -> Vec<Line<'static>> {
    let w = (area.width as usize).saturating_sub(8).min(120).max(24);
    let max_rows = (area.height as usize).saturating_sub(9).clamp(3, 16);
    let mut out = vec![];

    // Column widths sized proportionally to modal width.
    let role_w: usize = if w >= 72 { 8 } else { 6 };
    let proj_w: usize = if w >= 72 { (w / 7).clamp(8, 14) } else { 6 };
    let helpers_w: usize = if w >= 72 { 7 } else { 3 };
    let files_w: usize = if w >= 72 { 7 } else { 5 };
    let elapsed_w: usize = if w >= 72 { 7 } else { 5 };
    let fixed = 2 + role_w + 1 + proj_w + 1 + helpers_w + 1 + files_w + 1 + elapsed_w + 2;
    let flex = w.saturating_sub(fixed).max(12);
    let task_w = (flex * 45 / 100).max(6);
    let now_w = flex.saturating_sub(task_w + 1).max(6);

    let pad_cell = |text: &str, col_w: usize| -> String {
        let fitted = fit(&clean(text), col_w);
        let used = width(&fitted);
        format!("{fitted}{}", " ".repeat(col_w.saturating_sub(used)))
    };

    let header = format!(
        "  {} {} {} {} {} {} {}",
        pad_cell("Role", role_w),
        pad_cell("Project", proj_w),
        pad_cell("Task", task_w),
        pad_cell("Now", now_w),
        pad_cell("Helpers", helpers_w),
        pad_cell("Files", files_w),
        pad_cell("Elapsed", elapsed_w),
    );
    out.push(Line::from(Span::styled(
        header,
        dim().add_modifier(Modifier::BOLD),
    )));
    out.push(Line::from(Span::styled("─".repeat(w), dim())));

    if app.fleet.tiles.is_empty() {
        let msg = if app.fleet.fetching {
            "Reading live agents…"
        } else {
            "No active agents right now."
        };
        out.push(Line::raw(""));
        out.push(Line::from(Span::styled(msg, dim())));
    } else {
        let top = app.fleet.selected.saturating_sub(max_rows.saturating_sub(1));
        for (i, tile) in app
            .fleet
            .tiles
            .iter()
            .enumerate()
            .skip(top)
            .take(max_rows)
        {
            let here = i == app.fleet.selected;
            let (mark, mark_style) = state_mark(&tile.state);
            let role = pad_cell(&format_role(&tile.role), role_w);
            let proj = pad_cell(tile.project.as_deref().unwrap_or("—"), proj_w);
            let task_text = if tile.title.is_empty() {
                tile.task_id.as_str()
            } else {
                tile.title.as_str()
            };
            let task = pad_cell(task_text, task_w);
            let now_text = tile
                .now
                .as_deref()
                .or(tile.stuck_why.as_deref())
                .or(tile.why.as_deref())
                .unwrap_or(if tile.state.is_empty() {
                    "working"
                } else {
                    tile.state.as_str()
                });
            let now_col = pad_cell(now_text, now_w);
            let helpers = pad_cell(&format_helpers(tile), helpers_w);
            let files = pad_cell(&format_files(tile), files_w);
            let elapsed = pad_cell(&format_elapsed(tile, app.now), elapsed_w);

            if here {
                let row_style = selected();
                let line_str = format!(
                    "{mark} {role} {proj} {task} {now_col} {helpers} {files} {elapsed}"
                );
                let pad = w.saturating_sub(width(&line_str));
                out.push(Line::from(Span::styled(
                    format!("{line_str}{}", " ".repeat(pad)),
                    row_style,
                )));
            } else {
                out.push(Line::from(vec![
                    Span::styled(format!("{mark} "), mark_style),
                    Span::styled(format!("{role} "), dim()),
                    Span::styled(format!("{proj} "), dim()),
                    Span::styled(format!("{task} "), ink()),
                    Span::styled(format!("{now_col} "), Style::default()),
                    Span::styled(
                        format!("{helpers} "),
                        if tile.subagent_count > 0 {
                            running()
                        } else {
                            dim()
                        },
                    ),
                    Span::styled(format!("{files} "), dim()),
                    Span::styled(elapsed, dim()),
                ]));
            }
        }
        if app.fleet.tiles.len() > max_rows {
            out.push(Line::from(Span::styled(
                format!("{} agents · j/k move", app.fleet.tiles.len()),
                dim(),
            )));
        }
    }

    out.push(Line::raw(""));
    let mut keys = sheet::act(marks().enter, "focus", true);
    keys.push(Span::raw("  "));
    keys.extend(sheet::act("v/h", "split", false));
    keys.push(Span::raw("  "));
    keys.extend(sheet::act("p", "pause", false));
    keys.push(Span::raw("  "));
    keys.extend(sheet::act("s", "steer", false));
    keys.push(Span::raw("  "));
    keys.extend(sheet::act("x", "stop", false));
    keys.push(Span::raw("  "));
    keys.extend(sheet::act("Esc/L", "close", false));
    out.push(crate::view::fit_line(Line::from(keys), w));
    out
}
