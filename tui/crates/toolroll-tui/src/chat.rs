//! Central Lead chat in the terminal workbench (Slices 2 & 3):
//!
//! Renders the person's central Lead conversation (`GET /engine/chat`, the exact same source of truth as `/chat` in the
//! browser), streams live `event: turn` snapshots from `GET /live?room=chat`, displays structured `ChatCard` blocks
//! (facts, tables, notes, charts) and confirmable `Proposal` cards, and lets task links jump the Peek inspector
//! straight to that task's `Diff` / `Steps` / `Live` panel.
use crate::app::{App, Mode, Section};
use crate::sheet;
use crate::text::{clean, fit, width, wrap};
use crate::theme::{dim, failed, ink, line, marks, needs_you, passed, running, selected, Role};
use ratatui::layout::Rect;
use ratatui::style::Modifier;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;
use std::collections::HashSet;
use toolroll_api::{
    ChatCard, ChatCardBlock, LeadCard, LeadCardPrimary, LeadChat, LeadWorkPart, LiveTurn,
    LiveTurnWork,
};

const STOPPED_ANSWER: &str = "You stopped this answer.";
const OLD_WAITING_WORDS: &str = "Waiting for this answer to finish";

fn joined_message_ids(chat: Option<&LeadChat>, live: Option<&LiveTurn>) -> HashSet<i64> {
    let mut ids = HashSet::new();
    if let Some(work) = live.and_then(|t| t.work.as_ref()) {
        for part in &work.parts {
            if let LeadWorkPart::Message { message, .. } = part {
                ids.insert(*message);
            }
        }
    }
    if let Some(chat) = chat {
        for msg in &chat.messages {
            if let Some(work) = &msg.work {
                for part in &work.parts {
                    if let LeadWorkPart::Message { message, .. } = part {
                        ids.insert(*message);
                    }
                }
            }
        }
    }
    ids
}

fn is_stopped_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed == STOPPED_ANSWER || trimmed == "You stopped this answer"
}

fn split_stopped_notice(text: &str) -> (&str, bool) {
    let trimmed = text.trim_end();
    if is_stopped_line(trimmed) {
        return ("", true);
    }
    if let Some((head, tail)) = trimmed.rsplit_once('\n') {
        if is_stopped_line(tail) {
            return (head.trim_end(), true);
        }
    }
    (text, false)
}

fn live_status_label(raw: &str, fallback: &str) -> String {
    let cleaned = clean(raw);
    let trimmed = cleaned.trim();
    let bare = trimmed.trim_end_matches('…').trim_end_matches('.').trim();
    if bare.is_empty() || bare.eq_ignore_ascii_case("working on it") {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn waiting_delivery_words(detail: Option<&str>, busy: bool) -> Option<String> {
    let cleaned = detail.map(clean);
    let trimmed = cleaned.as_deref().map(str::trim).unwrap_or("");
    if trimmed == "Will be read next"
        || trimmed
            .to_ascii_lowercase()
            .starts_with("the lead is still answering")
    {
        return Some("Will be read next".into());
    }
    if !trimmed.is_empty() && trimmed != OLD_WAITING_WORDS {
        return Some(trimmed.to_string());
    }
    if busy {
        Some("Will be read next".into())
    } else {
        None
    }
}

fn failure_delivery_words(detail: Option<&str>) -> (bool, String) {
    let cleaned = detail.map(clean).unwrap_or_default();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return (true, "Not sent.".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("not sent") {
        let rest = trimmed["not sent".len()..].trim_start_matches([':', '·', '—', '-', ' ']);
        let words = if rest.is_empty() {
            "Not sent.".into()
        } else {
            format!("Not sent: {rest}")
        };
        return (true, words);
    }
    if lower.contains("not sent") {
        return (true, trimmed.to_string());
    }
    (false, trimmed.to_string())
}

/// Which side holds keyboard focus when Lead Chat and a Peeked Task are docked side by side.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ChatFocus {
    #[default]
    Chat,
    Peek,
}

/// An interactive element inside the Lead Chat stream (selected with `[` / `]`, activated with `Enter` or mouse click).
#[derive(Debug, Clone, PartialEq)]
pub enum ChatHit {
    ConfirmProposal(i64),
    DismissProposal(i64),
    PeekTask {
        task: String,
        tab: Option<String>,
        label: String,
    },
    AnswerAsk(String),
    RemoveQueued(i64),
    ManageProjects,
}

fn link_hit(
    label: &str,
    href: &str,
    task: Option<&String>,
    tab: &Option<String>,
) -> Option<ChatHit> {
    match task {
        Some(task) => Some(ChatHit::PeekTask {
            task: task.clone(),
            tab: tab.clone(),
            label: label.to_owned(),
        }),
        None if href == "/projects" => Some(ChatHit::ManageProjects),
        None => None,
    }
}

/// Pinned state for `Mode::ConfirmProposal`: every line shown to the person is frozen at open time, and a live refresh
/// that changes or removes the proposal closes the dialog rather than confirming something unseen.
#[derive(Debug, Clone, PartialEq)]
pub struct ProposalPin {
    pub id: i64,
    pub kind: String,
    pub label: String,
    pub action_label: String,
    pub lines: Vec<String>,
    pub irreversible: bool,
    pub armed: bool,
    pub scroll: usize,
    pub seen_end: bool,
}

/// Duration (in seconds) during which a sent Lead Chat message can be taken back with `Ctrl-Z`.
pub const TAKE_BACK_WINDOW_SECS: i64 = 60;

/// Metadata for a recently sent Lead Chat message eligible for 60s `Ctrl-Z` Take Back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TakeBackWindow {
    pub text: String,
    pub sent_at: i64,
    pub project: Option<String>,
    pub message_id: Option<i64>,
}

/// State of the central Lead chat panel.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LeadChatState {
    pub data: Option<LeadChat>,
    pub loaded: bool,
    pub loading: bool,
    pub error: Option<String>,
    /// Live streaming turn snapshot received on `GET /live?room=chat` (`event: turn`).
    pub live_turn: Option<LiveTurn>,
    /// Scroll offset from top (lines). When `follow` is true, viewport stays pinned to the bottom.
    pub scroll: usize,
    pub follow: bool,
    pub total_lines: usize,
    pub view_height: usize,
    /// Whether tool-step summaries inside assistant messages and live turns are expanded.
    pub tools_expanded: bool,
    /// Index into the current list of selectable `ChatHit` items (defaults to the newest actionable item).
    pub selected_hit: usize,
    /// True while a `POST /chat` request is in flight.
    pub sending: bool,
    /// The conversation's lines as last drawn (search.rs).
    pub text: Vec<String>,
    /// Persistent composer draft (preserved when leaving typing mode to inspect tasks or scroll).
    pub draft: String,
    /// Optimistically displayed operator message immediately after hitting Enter, cleared once synced from server.
    pub optimistic_sent: Option<String>,
    pub last_submission: Option<String>,
    /// Active 60s Take Back window for the most recently sent operator message (`Ctrl-Z`).
    pub take_back: Option<TakeBackWindow>,
    /// True while a `POST /engine/chat/take-back` request is in flight.
    pub taking_back: bool,
    pub seen_provider_issue: Option<(String, Option<i64>, Option<i64>, String)>,
    pub checking_providers: bool,
    pub switching_provider: bool,
    pub checked_providers: Option<toolroll_api::AgentsRead>,
    pub provider_problem: Option<String>,
    /// Selected index in the Switch Coordinator dialog.
    pub provider_selected: usize,
    /// Active Coordinator display label shown in the Lead Chat header (e.g. `"Gemini 4 Neon"`).
    pub active_coordinator: Option<String>,
    /// Clickable hitboxes captured during the last draw.
    pub hits: Vec<(Rect, ChatHit)>,
    pub numbered_choices: Vec<ChatHit>,
    pub reveal_selection: bool,
    /// Ordered selectable items from the latest state (kept in sync with `data`).
    pub items: Vec<ChatHit>,
    /// Clickable composer strip at the bottom of the Lead Chat sheet.
    pub composer_area: Rect,
}

impl LeadChatState {
    pub fn new() -> Self {
        Self {
            follow: true,
            ..Self::default()
        }
    }

    pub fn lead_name(&self) -> String {
        self.data
            .as_ref()
            .map(|d| clean(&d.lead_name))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Lead".into())
    }

    /// Lead Chat header title including active Coordinator when known (`"Lead · Gemini 4 Neon"`).
    pub fn header_title(&self) -> String {
        let base = self.lead_name();
        match &self.active_coordinator {
            Some(coord)
                if !coord.is_empty()
                    && !base
                        .to_ascii_lowercase()
                        .contains(&coord.to_ascii_lowercase()) =>
            {
                format!("{base} · {coord}")
            }
            _ => base,
        }
    }

    pub fn room(&self) -> String {
        self.data
            .as_ref()
            .map(|d| d.room.clone())
            .unwrap_or_else(|| "chat".into())
    }

    pub fn is_busy(&self) -> bool {
        self.data.as_ref().is_some_and(|d| d.busy)
            || self
                .live_turn
                .as_ref()
                .is_some_and(|t| !t.done && !t.is_idle())
    }

    pub fn pending_proposals(&self) -> i64 {
        self.data.as_ref().map(|d| d.pending_proposals).unwrap_or(0)
    }

    /// Seconds remaining in the 60s Take Back window (`Ctrl-Z`), or `None` if unavailable/expired.
    pub fn take_back_remaining(&self, now: i64) -> Option<i64> {
        let tb = self.take_back.as_ref()?;
        let elapsed = now.saturating_sub(tb.sent_at);
        if elapsed < 0 {
            return Some(TAKE_BACK_WINDOW_SECS);
        }
        let remaining = TAKE_BACK_WINDOW_SECS - elapsed;
        (remaining > 0).then_some(remaining)
    }

    pub fn apply_data(&mut self, chat: LeadChat) {
        let was_empty = self.data.is_none();
        if !chat.busy
            && self
                .live_turn
                .as_ref()
                .is_some_and(|t| t.done || t.is_idle())
        {
            self.live_turn = None;
        }
        if let Some(opt) = &self.optimistic_sent {
            let opt_trimmed = opt.trim();
            if chat
                .messages
                .iter()
                .rev()
                .take(4)
                .any(|m| m.role == "operator" && m.text.trim() == opt_trimmed)
                || chat.queued.iter().any(|q| q.text.trim() == opt_trimmed)
                || chat.messages.iter().rev().take(4).any(|m| {
                    m.work.as_ref().is_some_and(|w| {
                        w.parts.iter().any(|p| {
                            matches!(p, LeadWorkPart::Message { text, .. } if text.trim() == opt_trimmed)
                        })
                    })
                })
            {
                self.optimistic_sent = None;
            }
        }
        self.data = Some(chat);
        self.loaded = true;
        self.loading = false;
        self.error = None;
        self.rebuild_items(was_empty);
    }

    pub fn apply_turn(&mut self, mut turn: LiveTurn) {
        if turn.is_idle() {
            self.live_turn = None;
            return;
        }
        if let Some(prev) = self.live_turn.as_ref() {
            if let (Some(pt), Some(nt)) = (prev.turn, turn.turn) {
                if nt < pt {
                    return;
                }
            }
            let same_turn = prev.turn.is_some() && prev.turn == turn.turn;
            if same_turn && turn.done && (turn.ok || turn.is_stopped()) {
                if turn.text.is_empty() {
                    turn.text = prev.text.clone();
                }
                if turn.work.is_none() {
                    turn.work = prev.work.as_ref().map(|w| LiveTurnWork {
                        v: w.v,
                        parts: w.parts.clone(),
                        now: None,
                    });
                } else if let Some(w) = turn.work.as_mut() {
                    w.now = None;
                }
            }
        }
        if let Some(opt) = &self.optimistic_sent {
            let opt_trimmed = opt.trim();
            if turn.work.as_ref().is_some_and(|w| {
                w.parts.iter().any(|p| {
                    matches!(p, LeadWorkPart::Message { text, .. } if text.trim() == opt_trimmed)
                })
            }) {
                self.optimistic_sent = None;
            }
        }
        self.live_turn = Some(turn);
        self.rebuild_items(false);
        if self.follow {
            self.scroll = usize::MAX;
        }
    }

    pub fn rebuild_items(&mut self, select_latest: bool) {
        let prev = self.items.get(self.selected_hit).cloned();
        let mut items = Vec::new();
        if let Some(chat) = &self.data {
            for msg in &chat.messages {
                for card in &msg.cards {
                    if !card.data && card.state == "pending" {
                        if let Some(LeadCardPrimary::Confirm { .. }) = &card.primary {
                            items.push(ChatHit::ConfirmProposal(card.id));
                        } else if let Some(LeadCardPrimary::Link {
                            label,
                            href,
                            task,
                            tab,
                        }) = &card.primary
                        {
                            if let Some(hit) = link_hit(label, href, task.as_ref(), tab) {
                                items.push(hit);
                            }
                        }
                        if card.dismissable {
                            items.push(ChatHit::DismissProposal(card.id));
                        }
                    }
                    for link in &card.links {
                        if let Some(hit) =
                            link_hit(&link.label, &link.href, link.task.as_ref(), &link.tab)
                        {
                            if !items.contains(&hit) {
                                items.push(hit);
                            }
                        }
                    }
                }
                if let Some(ask) = &msg.ask {
                    if ask.open && !ask.stale {
                        for opt in &ask.options {
                            items.push(ChatHit::AnswerAsk(opt.clone()));
                        }
                    }
                }
            }
            let joined = joined_message_ids(Some(chat), self.live_turn.as_ref());
            for q in &chat.queued {
                if q.status == "queued" && !joined.contains(&q.id) {
                    items.push(ChatHit::RemoveQueued(q.id));
                }
            }
            if chat.messages.is_empty() && chat.can_send {
                for (_, prompt) in STARTER_PROMPTS {
                    items.push(ChatHit::AnswerAsk((*prompt).to_string()));
                }
            }
        }
        self.items = items;
        if self.items.is_empty() {
            self.selected_hit = 0;
        } else if !select_latest {
            if let Some(prev) = prev {
                if let Some(idx) = self.items.iter().position(|x| x == &prev) {
                    self.selected_hit = idx;
                    return;
                }
            }
            self.selected_hit = self.selected_hit.min(self.items.len() - 1);
        } else {
            // Default to the latest pending proposal if any, else the latest interactive item.
            if let Some(idx) = self
                .items
                .iter()
                .rposition(|h| matches!(h, ChatHit::ConfirmProposal(_)))
            {
                self.selected_hit = idx;
            } else {
                self.selected_hit = self.items.len() - 1;
            }
        }
    }

    pub fn current_hit(&self) -> Option<&ChatHit> {
        self.items.get(self.selected_hit)
    }

    pub fn select_next_hit(&mut self) {
        if !self.items.is_empty() {
            self.reveal_selection = true;
            self.selected_hit = (self.selected_hit + 1) % self.items.len();
        }
    }

    pub fn select_prev_hit(&mut self) {
        if !self.items.is_empty() {
            self.reveal_selection = true;
            self.selected_hit = if self.selected_hit == 0 {
                self.items.len() - 1
            } else {
                self.selected_hit - 1
            };
        }
    }

    pub fn scroll_up(&mut self, n: usize) {
        self.follow = false;
        self.scroll = self.scroll.saturating_sub(n);
    }

    pub fn scroll_down(&mut self, n: usize) {
        let max = self.total_lines.saturating_sub(self.view_height);
        self.scroll = self.scroll.saturating_add(n).min(max);
        if self.scroll >= max {
            self.follow = true;
        }
    }

    pub fn follow_end(&mut self) {
        self.follow = true;
        self.scroll = self.total_lines.saturating_sub(self.view_height);
    }

    pub fn find_proposal(&self, id: i64) -> Option<&LeadCard> {
        self.data.as_ref()?.messages.iter().find_map(|m| {
            m.cards
                .iter()
                .find(|c| c.id == id && !c.data && c.state == "pending")
        })
    }

    pub fn pin_proposal(&self, id: i64) -> Option<ProposalPin> {
        let card = self.find_proposal(id)?;
        let LeadCardPrimary::Confirm {
            label,
            irreversible,
            ..
        } = card.primary.as_ref()?
        else {
            return None;
        };
        Some(ProposalPin {
            id: card.id,
            kind: card.kind.clone(),
            label: clean(&card.label),
            action_label: clean(label),
            lines: card.lines.iter().map(|l| clean(l)).collect(),
            irreversible: *irreversible,
            armed: !*irreversible,
            scroll: 0,
            seen_end: false,
        })
    }
}

/// One rendered line in the Lead Chat stream, optionally associated with a clickable hit.
struct ChatRow {
    line: Line<'static>,
    hit: Option<ChatHit>,
    choice: bool,
}

impl ChatRow {
    fn plain(line: Line<'static>) -> Self {
        Self {
            line,
            hit: None,
            choice: false,
        }
    }
    fn clickable(line: Line<'static>, hit: ChatHit) -> Self {
        Self {
            line,
            hit: Some(hit),
            choice: false,
        }
    }
}

/// Quick-start prompts offered in an empty Lead conversation (matching `/chat` starters).
const STARTER_PROMPTS: &[(&str, &str)] = &[
    (
        "Brief me on what needs attention",
        "Brief me on what needs my attention, what is building, and the highest-leverage next action across every project.",
    ),
    (
        "Walk me through open decisions",
        "Walk me through the open decisions, their options, and what you recommend I inspect first.",
    ),
    (
        "Help me start a new task",
        "Help me define a new task. Ask only about choices that materially change the result; otherwise use your judgment and sensible reversible defaults.",
    ),
];

/// Render the central Lead chat sheet into `area`.
pub fn draw(f: &mut Frame, app: &mut App, area: Rect, docked: bool) {
    app.chat.hits.clear();
    app.chat.numbered_choices.clear();
    if area.width < 12 || area.height < 8 {
        return;
    }
    let w = usize::from(area.width);
    let m = marks();
    let typing = matches!(app.mode, Mode::ChatCompose(_));
    let active_hit = if typing {
        None
    } else {
        app.chat.current_hit().cloned()
    };

    // ---- Header (2 rows) ----
    let lead_name = app.chat.lead_name();
    let header_title = app.chat.header_title();
    let mut head_spans: Vec<Span<'static>> = vec![Span::styled(
        format!("◆ {header_title}"),
        ink().add_modifier(Modifier::BOLD),
    )];
    if let Some(proj) = app
        .chat
        .data
        .as_ref()
        .and_then(|d| d.project.as_deref())
        .map(clean)
        .filter(|s| !s.is_empty())
    {
        head_spans.push(Span::styled("  ", dim()));
        head_spans.push(sheet::badge(&proj, Role::Fill));
    }
    head_spans.push(Span::styled("  ", dim()));
    if app.chat.is_busy() {
        let status = app
            .chat
            .live_turn
            .as_ref()
            .filter(|t| !t.done && !t.is_idle())
            .map(|t| {
                if let Some(work) = &t.work {
                    match work.now.as_deref() {
                        Some(label) => live_status_label(label, "Thinking"),
                        None => "Writing".into(),
                    }
                } else {
                    live_status_label(&t.status, "Thinking…")
                }
            })
            .unwrap_or_else(|| "Thinking…".into());
        let mark = crate::view::live_mark(app);
        head_spans.push(sheet::badge(&format!("{mark} {status}"), Role::Running));
    } else {
        let pending = app.chat.pending_proposals();
        if pending > 0 {
            head_spans.push(sheet::chip(&format!("{} {pending} waiting", m.needs)));
        } else if app.chat.loaded {
            head_spans.push(Span::styled("Synced · /chat", dim()));
        } else if app.chat.loading {
            head_spans.push(Span::styled("Loading…", dim()));
        }
    }
    let providers = sheet::button("Switch", "Ctrl-M", false);
    let header_w = w.saturating_sub(providers.width() + 1);
    let header = crate::view::fit_line(Line::from(head_spans), header_w);
    let mut head_spans = header.spans;
    let x = area.x + area.width.saturating_sub(providers.width() as u16);
    app.areas.lead_providers_button = Rect::new(
        x,
        area.y,
        (area.right() - x).min(providers.width() as u16),
        1,
    );
    if docked {
        head_spans.push(Span::styled("  ", dim()));
        head_spans.push(sheet::badge("DOCKED", Role::Fill));
    }
    f.render_widget(
        Paragraph::new(Line::from(head_spans)),
        Rect { height: 1, ..area },
    );

    f.render_widget(
        Paragraph::new(Line::from(providers)),
        app.areas.lead_providers_button,
    );

    // Herdr-style Mission Control fleet strip: live task telemetry across the workspace above the fold,
    // so the operator can see what needs attention or is running without leaving Lead Chat.
    let show_fleet = area.width >= 56 && area.height >= 16 && app.loaded;
    let header_rows: u16 = if show_fleet { 3 } else { 2 };
    if show_fleet {
        let needs = app
            .all_items
            .iter()
            .filter(|i| i.section == Section::NeedsYou)
            .count();
        let working = app
            .all_items
            .iter()
            .filter(|i| i.section == Section::Working && !i.paused)
            .count();
        let queued = app
            .all_items
            .iter()
            .filter(|i| i.section == Section::UpNext)
            .count();
        let done = app
            .all_items
            .iter()
            .filter(|i| i.section == Section::Recent && i.tone == "done")
            .count();
        let failed_n = app
            .all_items
            .iter()
            .filter(|i| i.section == Section::Recent && i.tone == "problem")
            .count();
        let mut fleet: Vec<Span<'static>> = vec![];
        let push_sep = |v: &mut Vec<Span<'static>>| {
            if !v.is_empty() {
                v.push(Span::styled(" · ", dim()));
            }
        };
        if needs > 0 {
            push_sep(&mut fleet);
            fleet.push(Span::styled(
                format!(
                    "{} {needs} {}",
                    m.needs,
                    if needs == 1 { "needs you" } else { "need you" }
                ),
                needs_you().add_modifier(Modifier::BOLD),
            ));
        }
        if working > 0 {
            push_sep(&mut fleet);
            fleet.push(Span::styled(
                format!("{} {working} working", crate::view::live_mark(app)),
                running(),
            ));
        }
        if queued > 0 {
            push_sep(&mut fleet);
            fleet.push(Span::styled(format!("{} {queued} queued", m.todo), dim()));
        }
        if done > 0 {
            push_sep(&mut fleet);
            fleet.push(Span::styled(format!("{} {done} done", m.passed), passed()));
        }
        if failed_n > 0 {
            push_sep(&mut fleet);
            fleet.push(Span::styled(
                format!("{} {failed_n} failed", m.failed),
                failed(),
            ));
        }
        if fleet.is_empty() {
            fleet.push(Span::styled(
                "No active tasks · ask Lead to start one",
                dim(),
            ));
        }
        let dock_hint = if docked {
            "D undock · Tab peek"
        } else {
            "D dock task"
        };
        let fleet_w = sheet::spans_width(&fleet);
        let hint_w = width(dock_hint);
        if fleet_w + hint_w + 2 <= w {
            fleet.push(Span::raw(" ".repeat(w - fleet_w - hint_w)));
            fleet.push(Span::styled(dock_hint, dim()));
        }
        f.render_widget(
            Paragraph::new(crate::view::fit_line(Line::from(fleet), w)),
            Rect {
                y: area.y + 1,
                height: 1,
                ..area
            },
        );
    }

    let rule_y = area.y + header_rows - 1;
    f.render_widget(
        Paragraph::new(Line::from(Span::styled("─".repeat(w), line()))),
        Rect {
            y: rule_y,
            height: 1,
            ..area
        },
    );
    let draft_text: &str = match &app.mode {
        Mode::ChatCompose(s) => s.as_str(),
        _ => app.chat.draft.as_str(),
    };
    let box_inner_w = w.saturating_sub(6).max(10);
    let wrapped_draft = wrap_draft_lines(draft_text, box_inner_w);
    let visible_draft_lines = wrapped_draft.len().clamp(1, 4) as u16;
    let composer_h = (visible_draft_lines + 2)
        .min(area.height.saturating_sub(header_rows + 2))
        .max(3);
    let stream_y = rule_y + 1;
    let stream_h = area.height.saturating_sub(header_rows + composer_h);
    let stream_area = Rect {
        x: area.x,
        y: stream_y,
        width: area.width,
        height: stream_h,
    };
    let composer_area = Rect {
        x: area.x,
        y: stream_y + stream_h,
        width: area.width,
        height: composer_h,
    };
    app.chat.composer_area = composer_area;

    // ---- Build stream rows ----
    let mut rows: Vec<ChatRow> = Vec::new();
    let tools_expanded = app.chat.tools_expanded;
    if let Some(err) = &app.chat.error {
        rows.push(ChatRow::plain(Line::from(Span::styled(
            fit(&clean(err), w),
            failed(),
        ))));
    } else if let Some(chat) = app.chat.data.clone() {
        let joined_ids = joined_message_ids(Some(&chat), app.chat.live_turn.as_ref());
        let active_queued: Vec<_> = chat
            .queued
            .iter()
            .filter(|q| !joined_ids.contains(&q.id))
            .collect();
        let queued_ids: HashSet<i64> = active_queued.iter().map(|q| q.id).collect();
        let last_saved_stopped = chat
            .messages
            .iter()
            .rev()
            .find(|m| {
                !(m.role == "operator"
                    && (joined_ids.contains(&m.id) || queued_ids.contains(&m.id)))
            })
            .is_some_and(|m| m.role != "operator" && split_stopped_notice(&m.text).1);
        if let Some(prob) = &chat.problem {
            let suppress_stopped = last_saved_stopped
                && (prob
                    .to_ascii_lowercase()
                    .contains("was stopped before it finished")
                    || is_stopped_line(prob));
            if !suppress_stopped {
                let style = if is_stopped_line(prob) {
                    dim()
                } else {
                    failed()
                };
                for l in wrap(&clean(prob), w.saturating_sub(2).max(10)) {
                    rows.push(ChatRow::plain(Line::from(Span::styled(l, style))));
                }
                rows.push(ChatRow::plain(Line::raw("")));
            }
        }
        if chat.messages.is_empty()
            && app.chat.optimistic_sent.is_none()
            && app
                .chat
                .live_turn
                .as_ref()
                .is_none_or(|t| t.done || t.is_idle())
        {
            rows.push(ChatRow::plain(Line::raw("")));
            rows.push(ChatRow::plain(Line::from(Span::styled(
                format!("◆ {lead_name} — central agent across all projects"),
                ink().add_modifier(Modifier::BOLD),
            ))));
            rows.push(ChatRow::plain(Line::from(Span::styled(
                fit(
                    "Ask about any task, review diffs, file new work, or steer running builds.",
                    w,
                ),
                dim(),
            ))));
            rows.push(ChatRow::plain(Line::raw("")));
            if chat.can_send {
                rows.push(ChatRow::plain(Line::from(Span::styled(
                    "Try asking:",
                    dim(),
                ))));
                for (label, prompt) in STARTER_PROMPTS {
                    let hit = ChatHit::AnswerAsk((*prompt).to_string());
                    let is_sel = active_hit.as_ref() == Some(&hit);
                    rows.push(ChatRow::clickable(
                        Line::from(Span::styled(
                            fit(&format!("  [→ {label}]"), w),
                            if is_sel { selected() } else { running() },
                        )),
                        hit,
                    ));
                }
            }
        }
        for msg in &chat.messages {
            if msg.role == "operator" {
                if joined_ids.contains(&msg.id) || queued_ids.contains(&msg.id) {
                    continue;
                }
                push_operator_text(&mut rows, &msg.text, w, false);
                rows.push(ChatRow::plain(Line::raw("")));
                continue;
            }
            // Assistant reply
            if msg.earlier_update == Some(true) && !tools_expanded {
                rows.push(ChatRow::plain(Line::from(Span::styled(
                    "▸ Earlier updates",
                    dim(),
                ))));
                continue;
            }
            if msg.automatic == Some(true) {
                rows.push(ChatRow::plain(Line::from(Span::styled(
                    fit(msg.update_title.as_deref().unwrap_or("Automatic update"), w),
                    dim(),
                ))));
            }
            if let Some(work) = &msg.work {
                if let Some(fold) = work.fold.as_deref().filter(|s| !s.trim().is_empty()) {
                    let tri = if tools_expanded { "▾" } else { "▸" };
                    rows.push(ChatRow::plain(Line::from(Span::styled(
                        fit(&format!("{tri} {}", clean(fold)), w),
                        dim(),
                    ))));
                    if !tools_expanded {
                        rows.push(ChatRow::plain(Line::raw("")));
                        continue;
                    }
                } else {
                    push_work_parts(&mut rows, &work.parts, w, tools_expanded);
                }
            } else if let Some(activity) = msg.activity.as_deref().filter(|s| !s.is_empty()) {
                let mut lines = activity.lines();
                let act = clean(lines.next().unwrap_or_default());
                let tri = if tools_expanded { "▾" } else { "▸" };
                rows.push(ChatRow::plain(Line::from(Span::styled(
                    fit(&format!("{tri} Worked · {act}"), w),
                    dim(),
                ))));
                if tools_expanded {
                    for line in lines {
                        for part in wrap(&clean(line), w.max(10)) {
                            rows.push(ChatRow::plain(Line::from(Span::styled(part, dim()))));
                        }
                    }
                }
            }
            let (body_text, stopped) = split_stopped_notice(&msg.text);
            for para in body_text.split('\n') {
                let cleaned = clean(para);
                if cleaned.trim().is_empty() {
                    continue;
                }
                for l in wrap(&cleaned, w.max(10)) {
                    rows.push(ChatRow::plain(Line::from(Span::styled(l, ink()))));
                }
            }
            if stopped {
                rows.push(ChatRow::plain(Line::from(Span::styled(
                    STOPPED_ANSWER,
                    dim(),
                ))));
            }
            for card in &msg.cards {
                rows.push(ChatRow::plain(Line::raw("")));
                push_card(&mut rows, card, w, active_hit.as_ref());
            }
            if let Some(ask) = &msg.ask {
                rows.push(ChatRow::plain(Line::from(Span::styled(
                    fit(&clean(&ask.question), w),
                    ink().add_modifier(Modifier::BOLD),
                ))));
                if ask.stale {
                    rows.push(ChatRow::plain(Line::from(Span::styled(
                        "Out of date: the task moved after this was asked.",
                        dim(),
                    ))));
                } else if ask.open {
                    for opt in &ask.options {
                        let hit = ChatHit::AnswerAsk(opt.clone());
                        push_choice(&mut rows, &clean(opt), hit, w, active_hit.as_ref());
                    }
                }
            }
            rows.push(ChatRow::plain(Line::raw("")));
        }
        let busy_now = app.chat.is_busy();
        // When idle, optimistic sent message shows before the upcoming reply.
        if !busy_now {
            if let Some(opt) = app.chat.optimistic_sent.clone() {
                push_operator_text(&mut rows, &opt, w, false);
                rows.push(ChatRow::plain(Line::raw("")));
            }
        }
        // Live streaming turn (kept briefly on done+ok or done+stopped until GET /engine/chat replaces it)
        if let Some(turn) = app
            .chat
            .live_turn
            .clone()
            .filter(|t| !t.is_idle() && (!t.done || t.ok || t.is_stopped()))
        {
            push_live_turn(&mut rows, app, &turn, w);
            rows.push(ChatRow::plain(Line::raw("")));
        } else if chat.busy {
            let mark = crate::view::live_mark(app);
            rows.push(ChatRow::plain(Line::from(vec![
                Span::styled(format!("{mark} "), running()),
                Span::styled("Thinking…", running()),
            ])));
            rows.push(ChatRow::plain(Line::raw("")));
        }
        // Waiting messages sit at the very end, AFTER the live row.
        if busy_now {
            if let Some(opt) = app.chat.optimistic_sent.clone() {
                push_operator_text(&mut rows, &opt, w, true);
                rows.push(ChatRow::plain(Line::from(Span::styled(
                    "  Will be read next",
                    dim(),
                ))));
                rows.push(ChatRow::plain(Line::raw("")));
            }
        }
        let waiting_count = active_queued
            .iter()
            .filter(|q| q.status == "queued")
            .count();
        for q in &active_queued {
            let text = clean(&q.text);
            let hit = (q.status == "queued").then_some(ChatHit::RemoveQueued(q.id));
            let is_sel = hit.is_some() && active_hit.as_ref() == hit.as_ref();
            let style = if is_sel { selected() } else { dim() };
            match q.status.as_str() {
                "queued" => {
                    if let Some(words) = waiting_delivery_words(q.detail.as_deref(), busy_now) {
                        push_operator_text(&mut rows, &q.text, w, true);
                        let line_text = if is_sel && waiting_count > 1 {
                            format!("  Alt+↑/↓ move  {words}  [Remove]")
                        } else {
                            format!("  {words}  [Remove]")
                        };
                        rows.push(ChatRow::clickable(
                            Line::from(Span::styled(fit(&line_text, w), style)),
                            ChatHit::RemoveQueued(q.id),
                        ));
                        rows.push(ChatRow::plain(Line::raw("")));
                    } else {
                        let line_text = if is_sel && waiting_count > 1 {
                            format!("Alt+↑/↓ move  [Remove]  {text}")
                        } else {
                            format!("Queued: {text}  [Remove]")
                        };
                        rows.push(ChatRow::clickable(
                            Line::from(Span::styled(fit(&line_text, w), style)),
                            ChatHit::RemoveQueued(q.id),
                        ));
                    }
                }
                "starting" => {
                    push_operator_text(&mut rows, &q.text, w, true);
                    rows.push(ChatRow::plain(Line::from(Span::styled(
                        "  Starting",
                        dim(),
                    ))));
                    rows.push(ChatRow::plain(Line::raw("")));
                }
                "uncertain" => {
                    let tail = q
                        .detail
                        .as_deref()
                        .map(|d| format!(" · {}", clean(d)))
                        .unwrap_or_default();
                    rows.push(ChatRow::plain(Line::from(Span::styled(
                        fit(&format!("Not confirmed: {text}{tail}"), w),
                        dim(),
                    ))));
                }
                _ => {
                    let (is_not_sent, reason) = failure_delivery_words(q.detail.as_deref());
                    if !text.is_empty() {
                        push_operator_text(&mut rows, &q.text, w, true);
                    }
                    rows.push(ChatRow::plain(Line::from(Span::styled(
                        fit(&format!("  {reason}"), w),
                        if is_not_sent { failed() } else { dim() },
                    ))));
                }
            }
        }
    } else {
        rows.push(ChatRow::plain(Line::from(Span::styled(
            if app.chat.loading {
                "Loading central Lead conversation…"
            } else {
                "Press C to load the central Lead conversation."
            },
            dim(),
        ))));
    }

    // ---- Scroll & render visible stream ----
    if !matches!(app.mode, Mode::ChatCompose(_)) {
        app.chat.text = rows
            .iter()
            .map(|r| crate::search::line_text(&r.line))
            .collect();
    }
    let view_h = usize::from(stream_area.height);
    app.chat.total_lines = rows.len();
    app.chat.view_height = view_h;
    let max_scroll = rows.len().saturating_sub(view_h);
    if app.chat.follow {
        app.chat.scroll = max_scroll;
    } else {
        app.chat.scroll = app.chat.scroll.min(max_scroll);
    }
    if std::mem::take(&mut app.chat.reveal_selection) {
        if let Some(target) = active_hit
            .as_ref()
            .and_then(|hit| rows.iter().position(|r| r.hit.as_ref() == Some(hit)))
        {
            if target < app.chat.scroll {
                app.chat.scroll = target.min(max_scroll);
                app.chat.follow = app.chat.scroll == max_scroll;
            } else if target >= app.chat.scroll + view_h {
                app.chat.scroll = target
                    .saturating_add(1)
                    .saturating_sub(view_h)
                    .min(max_scroll);
                app.chat.follow = app.chat.scroll == max_scroll;
            }
        }
    }
    let start = app.chat.scroll;
    let visible: Vec<Line<'static>> = rows
        .iter()
        .skip(start)
        .take(view_h)
        .enumerate()
        .map(|(i, row)| {
            if let Some(hit) = &row.hit {
                app.chat.hits.push((
                    Rect {
                        x: stream_area.x,
                        y: stream_area.y + i as u16,
                        width: if row.choice {
                            row.line.width().min(w) as u16
                        } else {
                            stream_area.width
                        },
                        height: 1,
                    },
                    hit.clone(),
                ));
            }
            let mut line = row.line.clone();
            if row.choice && !typing && app.chat.numbered_choices.len() < 9 {
                if let Some(hit) = row
                    .hit
                    .as_ref()
                    .filter(|hit| !app.chat.numbered_choices.contains(hit))
                {
                    app.chat.numbered_choices.push(hit.clone());
                    line.spans[1].content = format!(" {} ", app.chat.numbered_choices.len()).into();
                }
            }
            line
        })
        .collect();
    f.render_widget(Paragraph::new(visible), stream_area);
    if let Some(search) = app.search.as_ref().filter(|_| app.chat_focused()) {
        crate::search::highlight(f.buffer_mut(), stream_area, &search.query);
    }

    // ---- Real Rounded Bordered Chatbox ----
    draw_chatbox(f, app, composer_area, &lead_name, typing, &wrapped_draft);
}

fn wrap_draft_lines(draft: &str, max_w: usize) -> Vec<String> {
    if draft.is_empty() {
        return vec![String::new()];
    }
    let mut out = Vec::new();
    for raw in draft.split('\n') {
        let cleaned = clean(raw);
        if cleaned.is_empty() {
            out.push(String::new());
        } else {
            out.extend(wrap(&cleaned, max_w));
        }
    }
    if out.is_empty() {
        out.push(String::new());
    }
    out
}

fn draw_chatbox(
    f: &mut Frame,
    app: &mut App,
    area: Rect,
    lead_name: &str,
    typing: bool,
    wrapped: &[String],
) {
    if area.width < 10 || area.height < 3 {
        return;
    }
    let w = usize::from(area.width);
    let inner_w = w.saturating_sub(2);
    let border_style = if typing {
        ink().add_modifier(Modifier::BOLD)
    } else {
        line()
    };
    let can_send = app.chat.data.as_ref().is_none_or(|d| d.can_send);
    let busy = app.chat.is_busy();

    // Top border: ╭─ Message Lead ───────────────────────╮ (plus New reply cue when end is off screen)
    let title = if !can_send {
        " Read-only ".to_string()
    } else {
        format!(" Message {lead_name} ")
    };
    let end_off_screen = !app.chat.follow
        && app.chat.total_lines > app.chat.scroll.saturating_add(app.chat.view_height);
    let jump_cue = " New reply (G) ";
    let title_fit = fit(&title, inner_w.saturating_sub(2));
    let top = if end_off_screen && inner_w >= 1 + width(&title_fit) + width(jump_cue) + 2 {
        let mid = inner_w - 1 - width(&title_fit) - width(jump_cue) - 1;
        Line::from(vec![
            Span::styled("╭─", border_style),
            Span::styled(
                title_fit,
                if typing {
                    ink().add_modifier(Modifier::BOLD)
                } else {
                    dim()
                },
            ),
            Span::styled("─".repeat(mid), border_style),
            Span::styled(jump_cue, running()),
            Span::styled("─╮", border_style),
        ])
    } else {
        let top_fill = inner_w.saturating_sub(1 + width(&title_fit));
        Line::from(vec![
            Span::styled("╭─", border_style),
            Span::styled(
                title_fit,
                if typing {
                    ink().add_modifier(Modifier::BOLD)
                } else {
                    dim()
                },
            ),
            Span::styled(format!("{}╮", "─".repeat(top_fill)), border_style),
        ])
    };

    // Body rows (1..=4 lines)
    let body_h = usize::from(area.height.saturating_sub(2)).max(1);
    let skip = wrapped.len().saturating_sub(body_h);
    let shown = &wrapped[skip..];
    let has_text = !(wrapped.len() == 1 && wrapped[0].is_empty());

    let mut box_lines: Vec<Line<'static>> = Vec::with_capacity(usize::from(area.height));
    box_lines.push(top);

    for row in 0..body_h {
        let is_first = row == 0 && skip == 0;
        let is_last = row + 1 == shown.len();
        let prompt = if is_first { " › " } else { "   " };
        let text_w = inner_w.saturating_sub(4);
        if !has_text && row == 0 {
            let placeholder = if app.chat.sending {
                "Sending to Lead…"
            } else if !can_send {
                "Start a Lead session in the browser"
            } else if busy {
                "Lead is working — type a follow-up (Enter sends, Esc stops)…"
            } else {
                "Ask Lead anything across all projects…"
            };
            let shown_p = fit(placeholder, text_w.saturating_sub(usize::from(typing)));
            let cursor_w = usize::from(typing);
            let pad = text_w.saturating_sub(width(&shown_p) + cursor_w);
            let mut spans = vec![
                Span::styled("│", border_style),
                Span::styled(
                    prompt,
                    if typing {
                        ink().add_modifier(Modifier::BOLD)
                    } else {
                        dim()
                    },
                ),
            ];
            if typing {
                spans.push(Span::styled("▏", ink()));
            }
            spans.push(Span::styled(shown_p, dim()));
            spans.push(Span::styled(format!("{} ", " ".repeat(pad)), dim()));
            spans.push(Span::styled("│", border_style));
            box_lines.push(Line::from(spans));
        } else if let Some(line_str) = shown.get(row) {
            let cursor_w = usize::from(typing && is_last);
            let fit_s = fit(line_str, text_w.saturating_sub(cursor_w));
            let pad = text_w.saturating_sub(width(&fit_s) + cursor_w);
            let mut spans = vec![
                Span::styled("│", border_style),
                Span::styled(
                    prompt,
                    if typing {
                        ink().add_modifier(Modifier::BOLD)
                    } else {
                        dim()
                    },
                ),
                Span::styled(fit_s, ink()),
            ];
            if typing && is_last {
                spans.push(Span::styled("▏", ink()));
            }
            spans.push(Span::styled(format!("{} ", " ".repeat(pad)), dim()));
            spans.push(Span::styled("│", border_style));
            box_lines.push(Line::from(spans));
        } else {
            box_lines.push(Line::from(vec![
                Span::styled("│", border_style),
                Span::raw(" ".repeat(inner_w)),
                Span::styled("│", border_style),
            ]));
        }
    }

    let can_submit = can_send && !app.chat.sending && !app.chat.draft.trim().is_empty();
    let take_back_rem = app.chat.take_back_remaining(app.now);
    let bottom = if can_submit {
        let label = if busy { " Queue " } else { " Send " };
        let tb_hint = take_back_rem
            .map(|r| format!(" Ctrl-Z Take back ({r}s) "))
            .filter(|h| inner_w >= width(h) + width(label) + 4);
        let fill = inner_w.saturating_sub(width(label) + 1);
        app.areas.lead_send = Rect::new(
            area.x + 1 + fill as u16,
            area.bottom() - 1,
            width(label) as u16,
            1,
        );
        if let Some(hint) = tb_hint {
            let mid = fill.saturating_sub(width(&hint) + 1);
            Line::from(vec![
                Span::styled("╰─", border_style),
                Span::styled(hint, dim()),
                Span::styled("─".repeat(mid), border_style),
                Span::styled(label, selected()),
                Span::styled("─╯", border_style),
            ])
        } else {
            Line::from(vec![
                Span::styled(format!("╰{}", "─".repeat(fill)), border_style),
                Span::styled(label, selected()),
                Span::styled("─╯", border_style),
            ])
        }
    } else if let Some(rem) = take_back_rem {
        let hint = if app.chat.taking_back {
            " Taking back… ".to_string()
        } else {
            format!(" Ctrl-Z Take back ({rem}s) ")
        };
        let hint_fit = fit(&hint, inner_w.saturating_sub(2));
        let left_fill = inner_w.saturating_sub(width(&hint_fit) + 1);
        Line::from(vec![
            Span::styled(format!("╰{}", "─".repeat(left_fill)), border_style),
            Span::styled(hint_fit, dim()),
            Span::styled("─╯", border_style),
        ])
    } else if typing && !app.chat.hits.is_empty() && inner_w >= 20 {
        let hint = " Tab for choices ";
        Line::from(vec![
            Span::styled(
                format!("╰{}", "─".repeat(inner_w - width(hint) - 1)),
                border_style,
            ),
            Span::styled(hint, dim()),
            Span::styled("─╯", border_style),
        ])
    } else {
        Line::from(Span::styled(
            format!("╰{}╯", "─".repeat(inner_w)),
            border_style,
        ))
    };
    box_lines.push(bottom);

    f.render_widget(Paragraph::new(box_lines).style(crate::theme::field()), area);
}

fn push_operator_text(rows: &mut Vec<ChatRow>, raw: &str, w: usize, quiet: bool) {
    let text = clean(raw);
    let body_style = if quiet {
        dim()
    } else {
        ink().add_modifier(Modifier::BOLD)
    };
    for (i, wrapped) in wrap(&text, w.saturating_sub(2).max(10))
        .into_iter()
        .enumerate()
    {
        let prefix = if i == 0 { "› " } else { "  " };
        rows.push(ChatRow::plain(Line::from(vec![
            Span::styled(prefix, dim()),
            Span::styled(wrapped, body_style),
        ])));
    }
}

fn push_work_parts(
    rows: &mut Vec<ChatRow>,
    parts: &[LeadWorkPart],
    w: usize,
    tools_expanded: bool,
) {
    let m = marks();
    for part in parts {
        match part {
            LeadWorkPart::Say { text, .. } => {
                for para in text.split('\n') {
                    let cleaned = clean(para);
                    if cleaned.trim().is_empty() {
                        continue;
                    }
                    for l in wrap(&cleaned, w.max(10)) {
                        rows.push(ChatRow::plain(Line::from(Span::styled(l, ink()))));
                    }
                }
            }
            LeadWorkPart::Message { text, .. } => {
                if !rows.is_empty() {
                    rows.push(ChatRow::plain(Line::raw("")));
                }
                push_operator_text(rows, text, w, false);
                rows.push(ChatRow::plain(Line::raw("")));
            }
            LeadWorkPart::Work { summary, calls, .. } => {
                let failed_calls: Vec<_> = calls.iter().filter(|c| c.state == "failed").collect();
                let worked: Vec<_> = calls.iter().filter(|c| c.state != "failed").collect();
                let more = worked.len() > 1 || worked.iter().any(|c| c.found.is_some());
                let sum = clean(summary);
                if !sum.trim().is_empty() {
                    let prefix = if more {
                        if tools_expanded {
                            "▾ "
                        } else {
                            "▸ "
                        }
                    } else {
                        "· "
                    };
                    rows.push(ChatRow::plain(Line::from(Span::styled(
                        fit(&format!("{prefix}{sum}"), w),
                        dim(),
                    ))));
                    if more && tools_expanded {
                        for call in &worked {
                            let tail = call
                                .found
                                .as_deref()
                                .map(|f| format!(" · {}", clean(f)))
                                .unwrap_or_default();
                            for l in wrap(&format!("  · {}{tail}", clean(&call.label)), w.max(10))
                            {
                                rows.push(ChatRow::plain(Line::from(Span::styled(l, dim()))));
                            }
                        }
                    }
                }
                for call in failed_calls {
                    let reason = call
                        .reason
                        .as_deref()
                        .map(clean)
                        .filter(|r| !r.trim().is_empty())
                        .unwrap_or_else(|| "Carried on without it.".into());
                    rows.push(ChatRow::plain(Line::from(vec![
                        Span::styled(format!("{} ", m.failed), failed()),
                        Span::styled(
                            fit(
                                &format!("{}. {reason}", clean(&call.label)),
                                w.saturating_sub(2),
                            ),
                            dim(),
                        ),
                    ])));
                }
            }
        }
    }
}

fn push_live_turn(rows: &mut Vec<ChatRow>, app: &App, turn: &LiveTurn, w: usize) {
    let mark = crate::view::live_mark(app);
    let clock = turn
        .started_at
        .or(turn.step_started_at)
        .and_then(|start| {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?;
            let secs = now.as_millis().saturating_sub(start.into()) / 1000;
            Some(if secs < 60 {
                format!(" · {secs}s")
            } else {
                format!(" · {}m {}s", secs / 60, secs % 60)
            })
        })
        .unwrap_or_default();

    if let Some(work) = &turn.work {
        let writing_part = match work.parts.last() {
            Some(LeadWorkPart::Say { text, .. }) if work.now.is_none() => Some(text.as_str()),
            _ => None,
        };
        let prior = if writing_part.is_some() {
            &work.parts[..work.parts.len().saturating_sub(1)]
        } else {
            work.parts.as_slice()
        };
        push_work_parts(rows, prior, w, app.chat.tools_expanded);

        let failed = turn.done && !turn.ok && !turn.is_stopped();
        let words = if failed {
            ""
        } else if let Some(w_text) = writing_part {
            if w_text.is_empty() {
                turn.text.as_str()
            } else {
                w_text
            }
        } else if !turn.text.is_empty() {
            turn.text.as_str()
        } else {
            ""
        };
        if !words.trim().is_empty() {
            for para in words.split('\n') {
                let cleaned = clean(para);
                if cleaned.trim().is_empty() {
                    continue;
                }
                for l in wrap(&cleaned, w.max(10)) {
                    rows.push(ChatRow::plain(Line::from(Span::styled(l, ink()))));
                }
            }
        }
        if turn.is_stopped() {
            rows.push(ChatRow::plain(Line::from(Span::styled(
                STOPPED_ANSWER,
                dim(),
            ))));
        } else if !turn.done {
            let status = match work.now.as_deref() {
                Some(label) => live_status_label(label, "Thinking"),
                None => "Writing".into(),
            };
            rows.push(ChatRow::plain(Line::from(vec![
                Span::styled(format!("{mark} "), running()),
                Span::styled(fit(&status, w.saturating_sub(2 + width(&clock))), running()),
                Span::styled(clock, dim()),
            ])));
        }
        return;
    }

    let status = live_status_label(&turn.status, "Thinking…");
    if !turn.done {
        rows.push(ChatRow::plain(Line::from(vec![
            Span::styled(format!("{mark} "), running()),
            Span::styled(fit(&status, w.saturating_sub(2 + width(&clock))), running()),
            Span::styled(clock, dim()),
        ])));
    }
    let tool_count: usize = turn
        .steps
        .iter()
        .map(|s| s.tool_calls.len().max(s.tools.len()))
        .sum();
    if tool_count > 0 {
        let tri = if app.chat.tools_expanded {
            "▾"
        } else {
            "▸"
        };
        let noun = if tool_count == 1 {
            "tool step"
        } else {
            "tool steps"
        };
        rows.push(ChatRow::plain(Line::from(Span::styled(
            format!("  {tri} {tool_count} {noun} (e to toggle)"),
            dim(),
        ))));
        if app.chat.tools_expanded {
            let m = marks();
            for step in &turn.steps {
                if !step.tool_calls.is_empty() {
                    for tc in &step.tool_calls {
                        let (sym, st) = match tc.state.as_str() {
                            "succeeded" | "ok" | "done" => (m.passed, passed()),
                            "error" | "failed" => (m.failed, failed()),
                            _ => (mark, running()),
                        };
                        let sum = tc
                            .summary
                            .as_deref()
                            .map(|s| format!(" · {}", clean(s)))
                            .unwrap_or_default();
                        rows.push(ChatRow::plain(Line::from(vec![
                            Span::styled(format!("    {sym} "), st),
                            Span::styled(
                                fit(&format!("{}{sum}", clean(&tc.label)), w.saturating_sub(6)),
                                dim(),
                            ),
                        ])));
                    }
                } else {
                    for label in &step.tools {
                        rows.push(ChatRow::plain(Line::from(Span::styled(
                            fit(&format!("    · {}", clean(label)), w),
                            dim(),
                        ))));
                    }
                }
            }
        }
    }
    if !(turn.done && !turn.ok && !turn.is_stopped()) && !turn.text.trim().is_empty() {
        for para in turn.text.split('\n') {
            let cleaned = clean(para);
            if cleaned.trim().is_empty() {
                continue;
            }
            for l in wrap(&cleaned, w.max(10)) {
                rows.push(ChatRow::plain(Line::from(Span::styled(l, ink()))));
            }
        }
    }
    if turn.is_stopped() {
        rows.push(ChatRow::plain(Line::from(Span::styled(
            STOPPED_ANSWER,
            dim(),
        ))));
    }
}

fn push_card(rows: &mut Vec<ChatRow>, card: &LeadCard, w: usize, active_hit: Option<&ChatHit>) {
    let m = marks();
    let inner_w = w.saturating_sub(3).max(12);
    // Data card (Toolroll ChatCard)
    if card.data {
        // The server supplies the same answer-first lines as the CLI and Telegram.
        let (title, lines, structured) = match (&card.card, card.lines.split_first()) {
            (Some(c), Some((title, lines))) if c.activity.is_some() => (title, lines, None),
            _ => (&card.label, card.lines.as_slice(), card.card.as_ref()),
        };
        rows.push(ChatRow::plain(Line::from(vec![
            Span::styled("│ ", line()),
            Span::styled(
                fit(&clean(title), inner_w),
                ink().add_modifier(Modifier::BOLD),
            ),
        ])));
        if let Some(structured) = structured {
            push_chat_card_blocks(rows, structured, inner_w);
        } else {
            for l in lines {
                for wl in wrap(&clean(l), inner_w) {
                    rows.push(ChatRow::plain(Line::from(vec![
                        Span::styled("│ ", line()),
                        Span::styled(wl, ink()),
                    ])));
                }
            }
        }
        push_links(rows, &card.links, w, active_hit, None);
        return;
    }

    // Completed / dismissed / refused proposal collapses to a quiet slim status line + links
    if card.state != "pending" {
        let (sym, st, tail) = match card.state.as_str() {
            "confirmed" => (
                m.passed,
                passed(),
                card.said.as_deref().unwrap_or("Confirmed."),
            ),
            "refused" => (
                m.failed,
                failed(),
                card.said.as_deref().unwrap_or("Refused."),
            ),
            _ => (
                m.skipped,
                dim(),
                card.note.as_deref().unwrap_or(card.state.as_str()),
            ),
        };
        rows.push(ChatRow::plain(Line::from(vec![
            Span::styled(format!("{sym} "), st),
            Span::styled(
                fit(
                    &format!("{} · {}", clean(&card.label), clean(tail)),
                    w.saturating_sub(2),
                ),
                dim(),
            ),
        ])));
        push_links(rows, &card.links, w, active_hit, None);
        return;
    }

    // A control with a matching title and destination needs only one row.
    let link_only = matches!(&card.primary, Some(LeadCardPrimary::Link { label, .. }) if label == &card.label && card.lines.is_empty() && card.note.is_none());
    if !link_only {
        rows.push(ChatRow::plain(Line::from(vec![
            Span::styled("│ ", line()),
            Span::styled(
                fit(&clean(&card.label), inner_w),
                ink().add_modifier(Modifier::BOLD),
            ),
        ])));
    }
    for (idx, l) in card.lines.iter().enumerate() {
        let style = if idx == 0 {
            ink().add_modifier(Modifier::BOLD)
        } else if l.contains(": ") {
            dim()
        } else {
            ink()
        };
        for wl in wrap(&clean(l), inner_w) {
            rows.push(ChatRow::plain(Line::from(vec![
                Span::styled("│ ", line()),
                Span::styled(wl, style),
            ])));
        }
    }
    if let Some(note) = &card.note {
        for wl in wrap(&clean(note), inner_w) {
            rows.push(ChatRow::plain(Line::from(vec![
                Span::styled("│ ", line()),
                Span::styled(wl, dim()),
            ])));
        }
    }
    if !link_only {
        rows.push(ChatRow::plain(Line::from(Span::styled("│", line()))));
    }
    let mut primary_href = None;
    match &card.primary {
        Some(LeadCardPrimary::Confirm {
            label,
            irreversible,
            ..
        }) => {
            if *irreversible {
                rows.push(ChatRow::plain(Line::from(sheet::badge(
                    "Irreversible",
                    Role::Failed,
                ))));
            }
            let review = if card.kind == "unhold" {
                "Review and resume".into()
            } else {
                format!("Review · {}", clean(label))
            };
            push_choice(
                rows,
                &review,
                ChatHit::ConfirmProposal(card.id),
                w,
                active_hit,
            );
        }
        Some(LeadCardPrimary::Link {
            label,
            task,
            tab,
            href,
        }) => {
            if let Some(hit) = link_hit(label, href, task.as_ref(), tab) {
                let words = if hit == ChatHit::ManageProjects {
                    "Manage projects (browser)".into()
                } else {
                    clean(label)
                };
                push_choice(rows, &words, hit, w, active_hit);
                primary_href = Some(href.as_str());
            } else {
                rows.push(ChatRow::plain(Line::from(Span::styled(
                    fit(&format!("{} (web chat)", clean(label)), w),
                    dim(),
                ))));
            }
        }
        None => {}
    }
    if card.dismissable {
        push_choice(
            rows,
            "Dismiss proposal",
            ChatHit::DismissProposal(card.id),
            w,
            active_hit,
        );
    }
    push_links(rows, &card.links, w, active_hit, primary_href);
}

fn push_choice(
    rows: &mut Vec<ChatRow>,
    label: &str,
    hit: ChatHit,
    w: usize,
    active: Option<&ChatHit>,
) {
    let focused = active == Some(&hit);
    let fill = if focused {
        selected()
    } else {
        crate::theme::raised()
    };
    let label_style = if matches!(hit, ChatHit::ConfirmProposal(_)) {
        fill.add_modifier(Modifier::BOLD)
    } else {
        fill
    };
    for (index, text) in wrap(label, w.saturating_sub(7).max(1))
        .into_iter()
        .enumerate()
    {
        let pad = w.min(34).saturating_sub(6 + width(&text)).max(1);
        let row = Line::from(vec![
            Span::styled(
                if focused { "› " } else { "│ " },
                if focused { ink() } else { line() },
            ),
            Span::styled(
                if index == 0 { " · " } else { "   " },
                fill.add_modifier(Modifier::BOLD),
            ),
            Span::styled(format!(" {text}{}", " ".repeat(pad)), label_style),
        ]);
        rows.push(ChatRow {
            line: row,
            hit: Some(hit.clone()),
            choice: true,
        });
    }
}

fn push_links(
    rows: &mut Vec<ChatRow>,
    links: &[toolroll_api::LeadLink],
    w: usize,
    active: Option<&ChatHit>,
    skip_href: Option<&str>,
) {
    for link in links {
        if Some(link.href.as_str()) == skip_href {
            continue;
        }
        if let Some(hit) = link_hit(&link.label, &link.href, link.task.as_ref(), &link.tab) {
            let suffix = match link.tab.as_deref() {
                Some("diff") => " (Diff)",
                Some("steps") => " (Steps)",
                Some("live") => " (Live)",
                _ if hit == ChatHit::ManageProjects => " (browser)",
                _ => "",
            };
            push_choice(
                rows,
                &format!("{}{suffix}", clean(&link.label)),
                hit,
                w,
                active,
            );
        }
    }
}

fn push_chat_card_blocks(rows: &mut Vec<ChatRow>, card: &ChatCard, w: usize) {
    for block in &card.blocks {
        match block {
            ChatCardBlock::Text { text } => {
                for (i, wl) in wrap(&clean(text), w.saturating_sub(11).max(10))
                    .into_iter()
                    .enumerate()
                {
                    let pref = if i == 0 { "Lead note: " } else { "           " };
                    rows.push(ChatRow::plain(Line::from(vec![
                        Span::styled("│ ", line()),
                        Span::styled(format!("{pref}{wl}"), dim()),
                    ])));
                }
            }
            ChatCardBlock::Divider {} => {
                rows.push(ChatRow::plain(Line::from(vec![
                    Span::styled("│ ", line()),
                    Span::styled("─".repeat(w.min(36)), line()),
                ])));
            }
            ChatCardBlock::Facts { heading, items } => {
                rows.push(ChatRow::plain(Line::from(vec![
                    Span::styled("│ ", line()),
                    Span::styled(fit(&clean(heading), w), dim()),
                ])));
                let label_w = items
                    .iter()
                    .map(|i| width(&clean(&i.label)))
                    .max()
                    .unwrap_or(8)
                    .min(18);
                for item in items {
                    let lbl = fit(&clean(&item.label), label_w);
                    let pad = label_w.saturating_sub(width(&lbl)) + 2;
                    let val = fit(&clean(&item.value), w.saturating_sub(label_w + 2).max(6));
                    rows.push(ChatRow::plain(Line::from(vec![
                        Span::styled("│ ", line()),
                        Span::styled(format!("{lbl}{}", " ".repeat(pad)), dim()),
                        Span::styled(val, ink()),
                    ])));
                }
            }
            ChatCardBlock::Table {
                heading,
                columns,
                rows: table_rows,
                more,
                ..
            } => {
                rows.push(ChatRow::plain(Line::from(vec![
                    Span::styled("│ ", line()),
                    Span::styled(fit(&clean(heading), w), dim()),
                ])));
                let col_count = columns.len().max(1);
                let col_w = (w.saturating_sub(col_count.saturating_sub(1) * 2) / col_count).max(6);
                let header: String = columns
                    .iter()
                    .map(|c| {
                        let s = fit(&clean(&c.label), col_w);
                        let p = col_w.saturating_sub(width(&s));
                        if c.numeric {
                            format!("{}{s}", " ".repeat(p))
                        } else {
                            format!("{s}{}", " ".repeat(p))
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("  ");
                rows.push(ChatRow::plain(Line::from(vec![
                    Span::styled("│ ", line()),
                    Span::styled(fit(&header, w), dim()),
                ])));
                for tr in table_rows {
                    let line_s: String = columns
                        .iter()
                        .enumerate()
                        .map(|(idx, c)| {
                            let raw = tr.get(idx).map(String::as_str).unwrap_or("");
                            let s = fit(&clean(raw), col_w);
                            let p = col_w.saturating_sub(width(&s));
                            if c.numeric {
                                format!("{}{s}", " ".repeat(p))
                            } else {
                                format!("{s}{}", " ".repeat(p))
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("  ");
                    rows.push(ChatRow::plain(Line::from(vec![
                        Span::styled("│ ", line()),
                        Span::styled(fit(&line_s, w), ink()),
                    ])));
                }
                if *more > 0 {
                    rows.push(ChatRow::plain(Line::from(vec![
                        Span::styled("│ ", line()),
                        Span::styled(format!("+{more} more"), dim()),
                    ])));
                }
            }
            ChatCardBlock::Notes {
                heading,
                items,
                more,
                ..
            } => {
                rows.push(ChatRow::plain(Line::from(vec![
                    Span::styled("│ ", line()),
                    Span::styled(fit(&clean(heading), w), dim()),
                ])));
                for item in items {
                    for (i, wl) in wrap(&clean(item), w.saturating_sub(2).max(10))
                        .into_iter()
                        .enumerate()
                    {
                        let bullet = if i == 0 { "• " } else { "  " };
                        rows.push(ChatRow::plain(Line::from(vec![
                            Span::styled("│ ", line()),
                            Span::styled(format!("{bullet}{wl}"), ink()),
                        ])));
                    }
                }
                if *more > 0 {
                    rows.push(ChatRow::plain(Line::from(vec![
                        Span::styled("│ ", line()),
                        Span::styled(format!("+{more} more"), dim()),
                    ])));
                }
            }
            ChatCardBlock::Chart {
                heading, points, ..
            } => {
                rows.push(ChatRow::plain(Line::from(vec![
                    Span::styled("│ ", line()),
                    Span::styled(fit(&clean(heading), w), dim()),
                ])));
                let max_val = points
                    .iter()
                    .filter_map(|p| p.value.as_f64())
                    .fold(0.0_f64, f64::max)
                    .max(1.0);
                let label_w = points
                    .iter()
                    .map(|p| width(&clean(&p.label)))
                    .max()
                    .unwrap_or(8)
                    .min(14);
                let bar_max = w.saturating_sub(label_w + 10).clamp(4, 20);
                for pt in points {
                    let lbl = fit(&clean(&pt.label), label_w);
                    let pad = label_w.saturating_sub(width(&lbl)) + 1;
                    let v = pt.value.as_f64().unwrap_or(0.0).max(0.0);
                    let filled = ((v / max_val) * bar_max as f64).round() as usize;
                    let bar = "█".repeat(filled.max(usize::from(v > 0.0)));
                    rows.push(ChatRow::plain(Line::from(vec![
                        Span::styled("│ ", line()),
                        Span::styled(format!("{lbl}{}", " ".repeat(pad)), dim()),
                        Span::styled(bar, running()),
                        Span::styled(format!(" {}", clean(&pt.shown)), ink()),
                    ])));
                }
            }
        }
    }
}
