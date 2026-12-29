//! Split layouts: two to four live panels side by side, each pinned to its own task.
//!
//! One panel is focused: it is the workbench's own panel (tabs, acts, the Diff and Terminal tabs) and follows the
//! list's selection. Every other panel is a watch: pinned to the task it showed when focus left it, it reads that
//! task's step cards and the tail of its live output, and takes no keys at all. Moving focus (o / O, or a click) pins
//! the panel left behind and makes the next one the workbench's, so keys only ever reach the focused panel; the
//! Terminal tab's rule from T4 holds as before (only a drawn, focused terminal takes input).
use crate::app::{App, Effect, Section, Transcript, RECORDS_KEPT};
use crate::text::{clean, fit as fit_text};
use crate::theme::{dim, ink, marks, needs_you, running};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;
use std::collections::{HashMap, HashSet};
use toolroll_api::{LiveRecord, LiveSessionWindow, StepCards, Window};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    Focused,
    SideBySide,
    Grid,
}

impl Layout {
    pub const ALL: [Layout; 3] = [Layout::Focused, Layout::SideBySide, Layout::Grid];
    pub fn count(self) -> usize {
        match self {
            Layout::Focused => 1,
            Layout::SideBySide => 2,
            Layout::Grid => 4,
        }
    }
    pub fn key(self) -> &'static str {
        match self {
            Layout::Focused => "focused",
            Layout::SideBySide => "side-by-side",
            Layout::Grid => "grid",
        }
    }
    pub fn from_key(key: &str) -> Option<Layout> {
        Layout::ALL.into_iter().find(|l| l.key() == key)
    }
    pub fn words(self) -> &'static str {
        match self {
            Layout::Focused => "Focused: one panel.",
            Layout::SideBySide => "Side by side: two panels. o moves between them.",
            Layout::Grid => "A grid of four panels. o moves between them.",
        }
    }
    fn next(self) -> Layout {
        match self {
            Layout::Focused => Layout::SideBySide,
            Layout::SideBySide => Layout::Grid,
            Layout::Grid => Layout::Focused,
        }
    }
}

/// A panel that isn't focused: the task it is pinned to, its step cards and its live output's tail.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Watch {
    pub task: String,
    pub steps: Option<StepCards>,
    pub transcript: Transcript,
    pub fetching: bool,
    pub fetching_sub: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Panes {
    pub layout: Layout,
    /// The focused panel's place (its slot holds None: it is the workbench's own).
    pub focus: usize,
    pub slots: Vec<Option<Watch>>,
    /// Where each panel was drawn last frame (for the mouse).
    pub areas: Vec<Rect>,
    /// The first column's share of the width, and the first row's of the height (percent, 20..=80; 50: even).
    pub ratio_x: u16,
    pub ratio_y: u16,
}

impl Default for Panes {
    fn default() -> Panes {
        Panes {
            layout: Layout::Focused,
            focus: 0,
            slots: vec![None],
            areas: vec![],
            ratio_x: 50,
            ratio_y: 50,
        }
    }
}

/// Splits move this much (percent) a key.
pub const RATIO_STEP: u16 = 5;

impl Panes {
    pub fn watches(&self) -> impl Iterator<Item = &Watch> {
        self.slots.iter().flatten()
    }
}

/// Active subagent count and latest helper step/line for a watched panel header.
pub fn subagent_summary(t: &Transcript) -> Option<(usize, String)> {
    if t.sub.is_empty() {
        return None;
    }
    let mut streams: Vec<i64> = vec![];
    let mut ended: HashSet<i64> = HashSet::new();
    let mut desc_by_stream: HashMap<i64, String> = HashMap::new();
    let mut latest_by_stream: HashMap<i64, String> = HashMap::new();
    let mut latest_active: Option<String> = None;

    for r in &t.sub {
        match r {
            LiveRecord::Child { s, desc, .. } => {
                if !streams.contains(s) {
                    streams.push(*s);
                }
                if let Some(d) = desc.as_deref().map(clean).filter(|s| !s.is_empty()) {
                    desc_by_stream.insert(*s, d);
                }
            }
            LiveRecord::End { s, .. } => {
                ended.insert(*s);
            }
            LiveRecord::Step {
                kind,
                target,
                web_search,
                s: Some(st),
                ..
            } => {
                if !streams.contains(st) {
                    streams.push(*st);
                }
                let line = format!(
                    "{} {}",
                    crate::transcript::step_verb(kind, *web_search),
                    clean(target.as_deref().unwrap_or(""))
                )
                .trim()
                .to_string();
                if !line.is_empty() {
                    latest_by_stream.insert(*st, line);
                }
            }
            LiveRecord::Say {
                t: lines,
                s: Some(st),
                ..
            }
            | LiveRecord::Reviewer {
                t: lines,
                s: Some(st),
                ..
            } => {
                if !streams.contains(st) {
                    streams.push(*st);
                }
                if let Some(line) = lines
                    .iter()
                    .rev()
                    .map(|l| clean(l))
                    .find(|l| !l.trim().is_empty())
                {
                    latest_by_stream.insert(*st, format!("{}{line}", crate::transcript::author(r)));
                }
            }
            _ => {}
        }
    }

    let active: Vec<i64> = streams.into_iter().filter(|s| !ended.contains(s)).collect();
    if active.is_empty() {
        return None;
    }
    for s in active.iter().rev() {
        if let Some(line) = latest_by_stream.get(s).or_else(|| desc_by_stream.get(s)) {
            latest_active = Some(line.clone());
            break;
        }
    }
    Some((active.len(), latest_active.unwrap_or_default()))
}

/// Format a watched panel's helper strip: e.g. `2 helpers · Ran cargo test`.
pub fn subagent_header_text(count: usize, latest: &str) -> String {
    let noun = if count == 1 { "helper" } else { "helpers" };
    if latest.is_empty() {
        format!("{count} {noun}")
    } else {
        format!("{count} {noun} · {latest}")
    }
}

/// The build a task's steps name for its live output: the live build, else the newest build.
pub fn run_of(steps: &StepCards) -> Option<i64> {
    steps.live_run.or_else(|| {
        steps
            .cards
            .as_ref()?
            .iter()
            .filter(|c| c.key == "build")
            .flat_map(|c| c.runs.first().copied())
            .next()
    })
}

/// The panels' places in the area given: one, two side by side, or a grid of four (rows first), with a one-cell rule
/// between them (the ground shows through it, or a rule's outline when there are no fills).
pub fn places(layout: Layout, area: Rect, ratio_x: u16, ratio_y: u16) -> Vec<Rect> {
    let rx = u32::from(ratio_x.clamp(20, 80));
    let ry = u32::from(ratio_y.clamp(20, 80));
    let half_w = (u32::from(area.width.saturating_sub(1)) * rx / 100) as u16;
    let half_h = (u32::from(area.height.saturating_sub(1)) * ry / 100) as u16;
    let left = |y: u16, h: u16| Rect {
        x: area.x,
        y,
        width: half_w,
        height: h,
    };
    let right = |y: u16, h: u16| Rect {
        x: area.x + half_w + 1,
        y,
        width: area.width.saturating_sub(half_w + 1),
        height: h,
    };
    match layout {
        Layout::Focused => vec![area],
        Layout::SideBySide => vec![left(area.y, area.height), right(area.y, area.height)],
        Layout::Grid => {
            let bottom_y = area.y + half_h + 1;
            let bottom_h = area.height.saturating_sub(half_h + 1);
            vec![
                left(area.y, half_h),
                right(area.y, half_h),
                left(bottom_y, bottom_h),
                right(bottom_y, bottom_h),
            ]
        }
    }
}

impl App {
    /// The next layout (focused → side by side → grid of four → focused).
    pub fn next_layout(&mut self) -> Vec<Effect> {
        let next = self.panes.layout.next();
        self.set_layout(next)
    }

    /// Change the layout: panels already pinned stay pinned (as many as fit); new ones are pinned to tasks not yet on
    /// screen, the working ones first, then what needs you, then what finished today.
    pub fn set_layout(&mut self, layout: Layout) -> Vec<Effect> {
        let count = layout.count();
        let mut kept: Vec<Watch> = self.panes.slots.drain(..).flatten().collect();
        let focus = self.panes.focus.min(count - 1);
        kept.truncate(count - 1);
        let mut shown: Vec<String> = kept.iter().map(|w| w.task.clone()).collect();
        if let Some(id) = self.selected_item().map(|i| i.id.clone()) {
            shown.push(id);
        }
        let rank = |s: Section| match s {
            Section::Working => 0,
            Section::NeedsYou => 1,
            Section::UpNext => 2,
            Section::Recent => 3,
        };
        let mut candidates: Vec<&crate::app::Item> = self
            .items
            .iter()
            .filter(|i| i.is_task && !i.thread && !shown.contains(&i.id))
            .collect();
        candidates.sort_by_key(|i| rank(i.section));
        let mut fresh: Vec<String> = candidates
            .into_iter()
            .map(|i| i.id.clone())
            .take((count - 1).saturating_sub(kept.len()))
            .collect();
        let mut fx = vec![];
        let mut slots: Vec<Option<Watch>> = vec![];
        for place in 0..count {
            if place == focus {
                slots.push(None);
            } else if !kept.is_empty() {
                slots.push(Some(kept.remove(0)));
            } else if !fresh.is_empty() {
                let task = fresh.remove(0);
                fx.push(Effect::FetchSteps(task.clone()));
                slots.push(Some(Watch {
                    task,
                    ..Watch::default()
                }));
            } else {
                slots.push(None);
            }
        }
        self.panes = Panes {
            layout,
            focus,
            slots,
            areas: vec![],
            ratio_x: self.panes.ratio_x,
            ratio_y: self.panes.ratio_y,
        };
        self.line_cache = None;
        self.say(crate::app::Tone::Said, layout.words());
        fx.push(Effect::Watch(self.rooms()));
        fx
    }

    /// Watch up to four running or retry-waiting tasks, even when a list filter hid them.
    pub fn watch_running(&mut self) -> Vec<Effect> {
        let tasks: Vec<String> = self
            .all_items
            .iter()
            .filter(|i| {
                i.is_task && !i.thread && (i.section == Section::Working || i.waiting.is_some())
            })
            .map(|i| i.id.clone())
            .take(4)
            .collect();
        let Some(first) = tasks.first() else {
            self.say(crate::app::Tone::Said, "No running or waiting tasks.");
            return vec![];
        };
        let mut fx = self.set_filter(crate::app::Filter::All);
        self.selected = self.items.iter().position(|i| &i.id == first).unwrap_or(0);
        fx.extend(self.selection_changed());
        self.zoom = false;
        self.panes.layout = Layout::Grid;
        self.panes.focus = 0;
        self.panes.slots = vec![None];
        self.panes.areas.clear();
        for task in tasks.into_iter().skip(1) {
            fx.push(Effect::FetchSteps(task.clone()));
            self.panes.slots.push(Some(Watch {
                task,
                ..Watch::default()
            }));
        }
        self.panes.slots.resize(4, None);
        self.line_cache = None;
        // Said for what it is (set_filter's "Showing everything." was about the list, not this).
        let n = self.panes.slots.iter().filter(|s| s.is_some()).count() + 1;
        self.say(
            crate::app::Tone::Said,
            if n == 1 {
                "Watching 1 running task.".to_string()
            } else {
                format!("Watching {n} running tasks.")
            },
        );
        fx.push(Effect::Watch(self.rooms()));
        fx
    }

    /// Pin `task` into an unfocused watch slot in `layout` (SideBySide or Grid), opening that split if needed.
    pub fn pin_in_split(&mut self, task: String, layout: Layout) -> Vec<Effect> {
        let target_layout = match (self.panes.layout, layout) {
            (Layout::Grid, Layout::SideBySide) => Layout::SideBySide,
            (Layout::Grid, _) => Layout::Grid,
            (_, Layout::Grid) => Layout::Grid,
            _ => Layout::SideBySide,
        };
        self.zoom = false;
        let mut fx = if self.panes.layout != target_layout {
            self.set_layout(target_layout)
        } else {
            vec![]
        };
        // Already focused or already pinned? Nothing to replace.
        if self.selected_id().as_deref() == Some(task.as_str())
            || self.panes.watches().any(|w| w.task == task)
        {
            self.say(
                crate::app::Tone::Said,
                format!("Pinned {task} in split view."),
            );
            return fx;
        }
        // Pick the first empty non-focused slot, else the first non-focused slot.
        let focus = self.panes.focus;
        let slot = (0..self.panes.slots.len())
            .find(|&i| i != focus && self.panes.slots[i].is_none())
            .or_else(|| (0..self.panes.slots.len()).find(|&i| i != focus));
        if let Some(i) = slot {
            self.panes.slots[i] = Some(Watch {
                task: task.clone(),
                ..Watch::default()
            });
            fx.push(Effect::FetchSteps(task.clone()));
            fx.push(Effect::Watch(self.rooms()));
            self.say(
                crate::app::Tone::Said,
                format!("Pinned {task} in split view."),
            );
        }
        fx
    }

    /// Move focus to another panel (`by` places on, wrapping): the panel left behind is pinned to its task, and the
    /// one moved to becomes the workbench's own, showing its pinned task (an empty one keeps the selection).
    pub fn move_focus(&mut self, by: i64) -> Vec<Effect> {
        let count = self.panes.layout.count();
        if count < 2 {
            self.say(
                crate::app::Tone::Said,
                "One panel only: V (or the palette) splits the screen.",
            );
            return vec![];
        }
        let to = (self.panes.focus as i64 + by).rem_euclid(count as i64) as usize;
        self.focus_pane(to)
    }

    pub fn focus_pane(&mut self, to: usize) -> Vec<Effect> {
        if to == self.panes.focus || to >= self.panes.slots.len() {
            return vec![];
        }
        // Where the panel moved to points, before anything moves: a pinned task that is no longer listed empties it.
        let target = self.panes.slots[to].as_ref().map(|w| w.task.clone());
        let index = target
            .as_ref()
            .and_then(|t| self.items.iter().position(|i| &i.id == t));
        let left = self
            .selected_item()
            .filter(|i| i.is_task && !i.thread)
            .map(|i| Watch {
                task: i.id.clone(),
                steps: self.steps.clone(),
                transcript: self.transcript.clone(),
                fetching: false,
                fetching_sub: false,
            });
        let from = self.panes.focus;
        self.panes.slots[from] = left;
        self.panes.slots[to] = None;
        self.panes.focus = to;
        self.line_cache = None;
        let mut fx = match (target, index) {
            (Some(_), Some(i)) if i != self.selected => {
                self.selected = i;
                self.selection_changed()
            }
            (Some(_), None) => {
                self.say(
                    crate::app::Tone::Said,
                    "That panel's task isn't listed now, so it shows the selected one.",
                );
                vec![]
            }
            _ => vec![],
        };
        fx.push(Effect::Watch(self.rooms()));
        fx
    }

    /// Step cards for a watched panel's task: kept, and its live output (main + sub) read from the start when its build changed.
    pub fn watch_steps(&mut self, task: &str, steps: &StepCards) -> Vec<Effect> {
        let mut fx = vec![];
        for w in self.panes.slots.iter_mut().flatten() {
            if w.task != task {
                continue;
            }
            let run = run_of(steps);
            w.steps = Some(steps.clone());
            if w.transcript.run != run {
                w.transcript = Transcript {
                    run,
                    ..Transcript::default()
                };
                w.fetching = false;
                w.fetching_sub = false;
                if let Some(run) = run {
                    w.fetching = true;
                    w.fetching_sub = true;
                    fx.push(Effect::FetchLive {
                        run,
                        file: "main",
                        cursor: None,
                    });
                    fx.push(Effect::FetchLive {
                        run,
                        file: "sub",
                        cursor: None,
                    });
                }
            }
        }
        fx
    }

    /// A live window (main or sub) for a watched panel's build: appended (a restart clears first), read on while there is more.
    pub fn watch_live(
        &mut self,
        run: i64,
        file: &'static str,
        window: &LiveSessionWindow,
    ) -> Vec<Effect> {
        let mut fx = vec![];
        for w in self.panes.slots.iter_mut().flatten() {
            if w.transcript.run != Some(run) {
                continue;
            }
            if file == "sub" {
                w.fetching_sub = false;
            } else {
                w.fetching = false;
            }
            w.transcript.live = window.live;
            match &window.window {
                Window::Missing(m) => {
                    if file == "main" {
                        w.transcript.missing = Some(if m.reason == "off" {
                            "This build runs on another computer; its output is there.".into()
                        } else {
                            "No output yet.".into()
                        });
                        w.transcript.version += 1;
                    }
                }
                Window::Read(read) => {
                    let (records, cursor) = if file == "sub" {
                        (&mut w.transcript.sub, &mut w.transcript.cursor_sub)
                    } else {
                        (&mut w.transcript.main, &mut w.transcript.cursor_main)
                    };
                    if read.restarted {
                        records.clear();
                    }
                    if read.restarted || !read.records.is_empty() {
                        records.extend(read.records.iter().cloned());
                        if records.len() > RECORDS_KEPT {
                            let drop = records.len() - RECORDS_KEPT;
                            records.drain(..drop);
                        }
                        if file == "main" {
                            w.transcript.missing = None;
                        }
                        w.transcript.version += 1;
                    }
                    *cursor = Some(read.cursor.clone());
                    if read.more {
                        if file == "sub" {
                            w.fetching_sub = true;
                        } else {
                            w.fetching = true;
                        }
                        fx.push(Effect::FetchLive {
                            run,
                            file,
                            cursor: Some(read.cursor.clone()),
                        });
                    }
                }
            }
        }
        fx
    }

    /// Read on in every watched panel's live build (one read at a time each); a finished one is read no more.
    /// When `with_sub` is true, also polls `file: "sub"` so unfocused split panes surface subagent activity.
    pub fn poll_watches(&mut self, with_sub: bool) -> Vec<Effect> {
        self.poll_watches_of(None, with_sub)
    }

    /// One run's room changed: the panels showing it read both logs on at once (a run already being read is left be).
    pub fn poll_watch(&mut self, run: i64) -> Vec<Effect> {
        self.poll_watches_of(Some(run), true)
    }

    fn poll_watches_of(&mut self, only: Option<i64>, with_sub: bool) -> Vec<Effect> {
        let mut fx = vec![];
        for w in self.panes.slots.iter_mut().flatten() {
            let Some(run) = w.transcript.run else {
                continue;
            };
            if only.is_some_and(|only| only != run) {
                continue;
            }
            let finished = !w.transcript.live && w.transcript.cursor_main.is_some();
            if finished {
                continue;
            }
            if !w.fetching {
                w.fetching = true;
                fx.push(Effect::FetchLive {
                    run,
                    file: "main",
                    cursor: w.transcript.cursor_main.clone(),
                });
            }
            if with_sub && !w.fetching_sub {
                w.fetching_sub = true;
                fx.push(Effect::FetchLive {
                    run,
                    file: "sub",
                    cursor: w.transcript.cursor_sub.clone(),
                });
            }
        }
        fx
    }

    /// A watched task's room changed: its steps again.
    pub fn watch_changed(&self, room: &str) -> Vec<Effect> {
        self.panes
            .watches()
            .filter(|w| w.steps.as_ref().is_some_and(|s| s.room == room))
            .map(|w| Effect::FetchSteps(w.task.clone()))
            .collect()
    }
}

/// A watched panel: its task's title, its step strip, and the tail of its live output. It takes no keys.
pub fn draw_watch(f: &mut Frame, app: &mut App, slot: usize, area: Rect) {
    if area.height == 0 || area.width == 0 {
        return;
    }
    let w = area.width as usize;
    let Some(watch) = app.panes.slots.get(slot).and_then(|s| s.as_ref()) else {
        let words = if w >= 24 {
            "Empty panel. Press o to move here, then pick a task."
        } else {
            "Empty panel."
        };
        let lines: Vec<Line> = crate::text::wrap(words, w)
            .into_iter()
            .map(|l| Line::from(Span::styled(l, dim())))
            .collect();
        f.render_widget(Paragraph::new(lines), area);
        return;
    };
    let item = app.all_items.iter().find(|i| i.id == watch.task);
    let title = item
        .map(|i| i.title.clone())
        .or_else(|| watch.steps.as_ref().map(|s| clean(&s.task.title)))
        .unwrap_or_else(|| watch.task.clone());
    let waits = item.is_some_and(|i| i.section == Section::NeedsYou);
    // The title first and whole when it can be (two lines at most, then cut), never given up for the model's name.
    let mut wrapped = crate::text::wrap(&title, w);
    if wrapped.len() > 2 {
        let rest = wrapped[1..].join(" ");
        wrapped.truncate(1);
        wrapped.push(fit_text(&rest, w));
    }
    let mut lines: Vec<Line> = wrapped
        .into_iter()
        .map(|l| Line::from(Span::styled(l, ink())))
        .collect();
    let needs = crate::theme::status::NEEDS_YOU.word;
    let state = if waits {
        needs.to_string()
    } else if let Some(wait) = item.and_then(|i| i.waiting.as_ref()) {
        match wait.retry_at.as_deref().and_then(crate::view::epoch) {
            Some(at) if at > app.now => format!(
                "Waiting to retry · next try in {}",
                crate::view::duration(at - app.now)
            ),
            Some(_) => "Retry due; waiting to start".to_string(),
            None => "Waiting · for a builder".to_string(),
        }
    } else {
        let mut state = item
            .map(|i| i.word.clone())
            .unwrap_or_else(|| "Reading…".into());
        if let Some(steps) = &watch.steps {
            if let Some(card) = steps.cards.iter().flatten().find(|c| c.key == "build") {
                if let Some(secs) = crate::view::build_clock(app, steps, card) {
                    state.push_str(&format!(" · {}", crate::view::duration(secs)));
                }
            }
        }
        state
    };
    // The facts line: its cost first when known (the console's figure, else its build's own), then its state, then
    // the model's name only when the line still fits.
    let mut facts = vec![];
    if app.prefs.settings.show_costs {
        let cost = app.facts.cost(&watch.task).or_else(|| {
            watch.steps.as_ref().and_then(|s| {
                s.cards
                    .iter()
                    .flatten()
                    .find(|c| c.key == "build")
                    .and_then(|c| c.cost_usd)
            })
        });
        if let Some(cost) = cost {
            facts.push(format!("${cost:.2}"));
        }
    }
    facts.push(state);
    if let Some(agent) = app.facts.agent(&watch.task) {
        let with = format!("{} · {agent}", facts.join(" · "));
        if crate::text::width(&with) <= w {
            facts.push(agent.to_string());
        }
    }
    for line in crate::text::wrap(&facts.join(" · "), w) {
        if waits {
            if let Some((before, after)) = line.split_once(needs) {
                lines.push(Line::from(vec![
                    Span::styled(before.to_owned(), dim()),
                    Span::styled(needs, needs_you()),
                    Span::styled(after.to_owned(), dim()),
                ]));
                continue;
            }
        }
        lines.push(Line::from(Span::styled(line, dim())));
    }
    if let Some(steps) = &watch.steps {
        let row = lines.len() as u16;
        let rect = Rect::new(
            area.x,
            area.y + row,
            area.width,
            u16::from(row < area.height),
        );
        let (line, targets) =
            crate::view::pipeline_at(app, steps, rect, crate::theme::marks().running);
        app.areas.steps.extend(targets);
        lines.push(line);
    }
    if let Some((count, latest)) = subagent_summary(&watch.transcript) {
        let summary = subagent_header_text(count, &latest);
        let fitted = fit_text(&summary, w.saturating_sub(2));
        lines.push(Line::from(vec![
            Span::styled(format!("{} ", marks().running), running()),
            Span::styled(fitted, dim()),
        ]));
    }
    let h = (area.height as usize).saturating_sub(lines.len());
    let t = &watch.transcript;
    if t.main.is_empty() {
        let words = match (&t.missing, t.run, item.map(|i| i.detail.as_str())) {
            (Some(m), _, _) => m.clone(),
            (None, Some(_), _) => "No output yet.".into(),
            (None, None, Some(d)) if !d.is_empty() => d.to_string(),
            _ => "Nothing is building on this task.".into(),
        };
        lines.extend(
            crate::text::wrap(&words, w)
                .into_iter()
                .map(|l| Line::from(Span::styled(l, dim()))),
        );
    } else if h > 0 {
        let from = t.main.len().saturating_sub((h * 3).max(60));
        let body = crate::transcript::lines(t, w, from);
        let start = body.len().saturating_sub(h);
        lines.extend(body[start..].iter().cloned());
    }
    f.render_widget(Paragraph::new(lines), area);
}
