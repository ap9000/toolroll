//! The screen's state and what changes it: one struct, updated by keys, mouse and engine answers, drawn immediate-mode
//! each frame (view). Nothing here talks to the network: an update returns the effects the loop runs (run.rs), so
//! every screen state can be built and snapshotted from fixtures.
mod actions;
mod diff;
mod keys;
mod mouse;
mod term_tab;
mod types;
mod update;

pub use types::*;

use crate::keys::{Action, Scope};
use crate::palette::Pick;
use crate::review::{self, Code, Kind, Note, NoteAt, Row, Side};
use crate::syntax::Highlights;
use crate::term::{Link, Pane};
use crate::text::clean;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::Rect;
use std::collections::{BTreeMap, HashMap, HashSet};
use toolroll_api::{
    ActOutcome, AgentsRead, ApiError, ApprovalCard, ChatSendOutcome, LiveSessionWindow, LiveSignal,
    LiveThreads, NeedRow, ProposalActOutcome, ResultDiff, ResultDiffContext, ResultDiffFile, Spend,
    StepCards, TermEvent, TermSend, Window, WorkRow, WorkRows,
};

pub struct App {
    pub project_name: String,
    pub needs_count: i64,
    /// What Work's rows say waits on you (needs_count adds the threads that do: recount_needs).
    pub work_needs: i64,
    /// The rows the list shows (`all_items` through the filter).
    pub items: Vec<Item>,
    /// Every row Work gave, and the threads.
    pub all_items: Vec<Item>,
    pub filter: Filter,
    /// Today's spend and the plan's use (the header's cost line), when the console gives them.
    pub spend: Option<Spend>,
    /// Provider quota / plan headroom windows from `WorkRows.limits` (bottom chrome headroom pill).
    pub limits: Vec<toolroll_api::ProviderLimit>,
    /// Cached Standing Directions from `GET /engine/directions` (`:directions` modal).
    pub standing_directions: Vec<toolroll_api::StandingDirection>,
    /// The panels on screen: one, two or four (panes.rs).
    pub panes: crate::panes::Panes,
    /// The console's origin, for its own task links (link.rs).
    pub origin: Option<String>,
    /// Remote central workspace indicator shown in the top bar (None in local mode).
    pub remote_badge: Option<String>,
    pub service_update: Option<toolroll_api::client::ServiceUpdate>,
    /// Observational live presence, terminal controller, and human owner map (`GET /api/presence`).
    pub presence: toolroll_api::PresenceSnapshot,
    /// Uploaded Local Checkout Candidates keyed by task id (`GET /api/handoff/task/<task>/candidates`).
    pub candidates: std::collections::HashMap<String, Vec<toolroll_api::HandoffCandidate>>,
    /// Recorded Agent Relay Chains keyed by task or session id (e.g. `["neon", "claude", "codex"]`).
    pub relay_chains: std::collections::HashMap<String, Vec<String>>,
    /// Where the last run left off, until the first work list has been read (state.rs).
    pub restore: Option<crate::state::Resume>,
    restore_scroll: Option<(String, usize)>,
    restore_diff: Option<(String, usize, usize)>,
    pub selected: usize,
    pub loaded: bool,
    pub focus: Focus,
    /// Live text filter on the task list (`/` while List is focused); empty shows every filtered row.
    pub list_query: String,
    /// Central Lead chat state (chat.rs), synced live with `/chat`.
    pub chat: crate::chat::LeadChatState,
    /// Whether the main panel is showing Central Lead chat (normal view) or keeping it open.
    pub chat_open: bool,
    /// Whether Central Lead chat is docked beside the Peeked Task panel on wide viewports (Slice 3).
    pub chat_docked: bool,
    /// Which side holds focus when Lead chat and Peeked Task are docked side by side.
    pub chat_focus: crate::chat::ChatFocus,
    /// Last drawn terminal width (used to decide whether docked Chat + Peek split fits).
    pub last_width: u16,
    pub tab: Tab,
    pub mode: Mode,
    pub steps: Option<StepCards>,
    /// The selected task whose steps this version couldn't read (steps_unreadable): said once, shown on its tabs.
    pub steps_unreadable: Option<String>,
    /// Living Task Overview (`GET /engine/tasks/<id>/overview`), cleared on task switch.
    pub overview: Option<toolroll_api::TaskOverview>,
    /// Expanded `"Worked · N steps"` fold IDs in the Live tab (cleared on task switch).
    pub expanded_folds: HashSet<usize>,
    pub transcript: Transcript,
    /// Follow the newest record (scrolling up stops it; End starts it again).
    pub follow: bool,
    /// Lines up from the bottom while not following.
    pub scroll: usize,
    pub diff: Option<ResultDiff>,
    /// True while `diff` shows live in-progress worktree hunks from `/agents/live/run/<id>/diff`.
    pub diff_is_live: bool,
    pub diff_index: usize,
    pub diff_file: Option<ResultDiffFile>,
    /// The first row of the file view drawn (the view keeps the cursor in sight).
    pub diff_scroll: usize,
    /// The row the person is on (notes, expands and copies act on it).
    pub diff_cursor: usize,
    /// Side by side asked for (v); shown only when the pane is wide enough.
    pub diff_split: bool,
    /// The Diff tab's width last frame (view.rs sets it).
    pub diff_width: u16,
    /// The file on screen laid out (with the context revealed), and its rows.
    pub code: Option<Code>,
    pub rows: Vec<Row>,
    /// Moves whenever `code` is laid out again (the colouring keys off it).
    pub code_version: u64,
    /// Lines revealed around the hunks (new-file number → text, cleaned), and the file's length once known.
    pub revealed: BTreeMap<i64, String>,
    pub line_count: Option<i64>,
    context_wanted: Option<ContextAsk>,
    /// Notes per task and build, in memory only, until sent. They survive switching files, tabs and tasks.
    pub drafts: HashMap<(String, i64), Vec<Note>>,
    /// After `n`/`N` moved to another file: land on its first (true) or last note.
    note_jump: Option<bool>,
    /// The file's code coloured so far, and whether more is left (the loop draws again while it is).
    pub highlights: Option<Highlights>,
    pub highlight_pending: bool,
    /// Syntax colours in Diff (their shades come from the theme, theme.rs `code`).
    pub syntax_on: bool,
    /// The notes in the open dialog were all drawn (view.rs): only then may Enter send them.
    pub batch_shown: bool,
    /// Accept carries the notes shown (t in the Accept dialog).
    pub accept_attach: bool,
    pub accept_reason: String,
    pub confirm_scroll: usize,
    pub result: Option<toolroll_api::TaskResult>,
    pub result_problem: Option<String>,
    /// A plain Accept is on its way: once the console says it's done, the Diff tab gives way (leave_diff).
    pub accept_sent: bool,
    /// Every batch submitted for a draft and not yet done, by (task, build, exact text): its request identity, reused
    /// whenever the same text is submitted again, and whether its notes are saved. Kept for the life of the draft.
    pub pending: HashMap<(String, i64, String), Pending>,
    /// The diff read whose answer is wanted (the newest asked), and the file read's; anything else is stale.
    diff_wanted: Option<DiffAsk>,
    file_wanted: Option<FileAsk>,
    diff_gen: u64,
    pub status: Option<(Tone, String)>,
    /// The left column's width in cells (dragged with the mouse).
    pub split: u16,
    pub dragging: bool,
    /// The list: full, a slim rail, or hidden (viewstate.rs), and which side it is on.
    pub list_state: crate::viewstate::ListState,
    pub side: crate::viewstate::Side,
    /// The focused panel alone, everything else set aside (z again comes back).
    pub zoom: bool,
    /// The last frame was narrow (below view::NARROW_WIDTH: one column), and, then, whether that column is the list
    /// (b, or Esc from a panel) or the selected task's panel (Enter).
    pub narrow: bool,
    pub narrow_list: bool,
    /// How many of Live's searched lines are its head (view::live_head), above the output.
    pub live_head_lines: usize,
    /// When the divider was last pressed (a second press soon after resets the list's width).
    pub divider_down: Option<std::time::Instant>,
    /// Finished, failed or answered tasks not opened since (shown marked, counted in the top bar).
    pub unread: std::collections::BTreeSet<String>,
    /// Where each needs-you jump (! or @) left from, newest last, at most JUMPS_KEPT: jump-back (') returns there.
    pub jumps: Vec<String>,
    /// After a jump back: (where it came from, where it landed). ' pressed again while still there goes forward.
    pub jump_forward: Option<(String, String)>,
    /// The search last made in this pane (its query stays lit after Enter until Esc).
    pub search: Option<crate::search::Search>,
    /// The dialog drawn in the last frame, as `dialog_key` names it (view.rs sets it each frame; None when no dialog
    /// was drawn, the window too small among the reasons). A dialog's keys act only when it is exactly this one.
    pub drawn_dialog: Option<String>,
    /// Quitting stops the agents this terminal started.
    pub owned: bool,
    /// Where a new task goes (the launcher's repository).
    pub project: Option<String>,
    /// Settings, theme and where notifications go (settings.rs); the loop sets them at start.
    pub prefs: crate::settings::Prefs,
    /// What the work list said last, to notify each change once (notify.rs).
    pub notifier: crate::notify::Notifier,
    /// Agents and costs learnt from steps, for the list's columns.
    pub facts: crate::settings::RowFacts,
    /// The question, the chosen answer and its consequence were all drawn whole (view.rs): Enter may send it.
    pub answer_shown: bool,
    /// The person's Flexible threads and the one watched (thread.rs).
    pub threads: crate::thread::Threads,
    /// A thread's question and the answer picked were drawn to their end (thread.rs): Enter may send it.
    pub thread_shown: bool,
    /// How far the thread's answer dialog is read on (j/k).
    pub thread_scroll: usize,
    /// The title of the task New task is filing (kept for Build's "plan it first").
    pub filing: String,
    /// A new thread's first message on its way (its project and words), until the console answers it.
    pub thread_asked: Option<(Option<String>, String)>,
    /// A first message a thread start sent back for a setup step (project and words): T puts it back in the box after
    /// the setup, in the same project. Never sent by itself.
    pub thread_draft: Option<(Option<String>, String)>,
    pub fetching_live: bool,
    /// The live stream (GET /live) said hello or ticked since it last ended: what its rooms push isn't read on a timer.
    pub live_up: bool,
    pub fetching_work: bool,
    /// The task and situation a row that lagged its steps was read again for (once each).
    pub row_refetched: Option<(String, String)>,
    /// The agents on this computer (the first run's lines, shown while there are no tasks); None until read.
    pub agents: Option<AgentsRead>,
    pub fetching_agents: bool,
    /// The Agents screen, while it is open (agents.rs).
    pub agents_screen: Option<crate::agents::Screen>,
    /// Compact Live Fleet Overview modal state (fleet.rs).
    pub fleet: crate::fleet::FleetState,
    /// The Direct Chats screen, while it is open (direct.rs).
    pub direct: crate::direct::Direct,
    /// The number of the last request about a Direct Chat, and the answers still on their way: both outlive the screen.
    pub(crate) direct_gen: u64,
    pub(crate) direct_answers: Vec<ChatAsk>,
    /// This computer's offset from UTC, in seconds (read at start; 0 in tests): times are shown on its clock.
    pub utc_offset_secs: i64,
    /// When the status line was last said, and whether a key came since (status_held).
    pub said_at: Option<std::time::Instant>,
    /// What tui.toml looked like when last read (watch_settings): its size, time and file, None before the first look.
    pub settings_sig: Option<SettingsSig>,
    /// A task just filed here: selected once the work list lists it (its detail shown).
    pub filed: Option<String>,
    /// The task the status line spoke about and its situation then as its steps said it (situation_of; None: not read
    /// yet), for status_follows.
    pub said_for: Option<(String, Option<String>)>,
    /// The same task's situation as its Work row said it then (row_situation; None: not listed since). The Work list is
    /// read on its own clock, its steps only when something signals: either one moving on clears the line.
    pub said_row: Option<String>,
    /// The status line's task moved on while the line was held: it goes the moment the hold ends (tick).
    pub status_stale: bool,
    /// When the status line's task was last read on the fast road (tick: while a line about it shows).
    pub fast_read_at: Option<std::time::Instant>,
    /// The task an act's answer on the status line is about (fast_read follows it; anything said after ends it).
    pub following: Option<String>,
    pub key_since_said: bool,
    /// The Settings screen's chosen row (settings.rs Choice::ALL).
    pub settings_row: usize,
    pub theme_cursor: Option<usize>,
    pub theme_changed: bool,
    /// Build's Usual row shown whole (f), else its summary line only.
    pub build_unfold: bool,
    pub work_again: bool,
    pub areas: Areas,
    pub step_nav: StepNavigation,
    /// The Live tab's lines for (transcript version, width): rebuilt only when either moves.
    pub line_cache: Option<LineCache>,
    /// Seconds since the epoch, for elapsed times (the loop sets it; tests fix it).
    pub now: i64,
    pub spinner_frame: usize,
    /// The Terminal tab's terminal (T4): the selected task's take-over, when one is open.
    pub term: Option<Pane>,
    /// The builds (task, build, program) whose take-over the person said yes to here (ConfirmTakeOver), each asked once.
    pub confirmed: HashSet<(String, i64, String)>,
    /// `t` or `i` was pressed on this task before its steps were read: the take-over goes on (its confirm first, as
    /// ever) once they are, while the person is still on that task's Terminal tab with nothing else open.
    take_over_wanted: Option<(String, bool)>,
    /// Typed while the build shell opened (Mode::ShellOpening): sent once it is live, never anywhere else.
    pub shell_typed: Vec<u8>,
    /// When the build shell started opening (Mode::ShellOpening): it goes back with words after SHELL_OPEN_LIMIT.
    shell_opening_since: Option<std::time::Instant>,
    ticks: u64,
    counter: u64,
}

impl App {
    pub fn new(owned: bool, project: Option<String>) -> App {
        App {
            project_name: String::new(),
            needs_count: 0,
            work_needs: 0,
            items: Vec::new(),
            all_items: Vec::new(),
            filter: Filter::All,
            spend: None,
            limits: Vec::new(),
            standing_directions: Vec::new(),
            panes: crate::panes::Panes::default(),
            origin: None,
            remote_badge: None,
            service_update: None,
            presence: toolroll_api::PresenceSnapshot::default(),
            candidates: std::collections::HashMap::new(),
            relay_chains: std::collections::HashMap::new(),
            restore: None,
            restore_scroll: None,
            restore_diff: None,
            selected: 0,
            loaded: false,
            focus: Focus::List,
            list_query: String::new(),
            chat: crate::chat::LeadChatState::new(),
            chat_open: false,
            chat_docked: false,
            chat_focus: crate::chat::ChatFocus::Chat,
            last_width: 0,
            tab: Tab::Live,
            mode: Mode::Normal,
            steps: None,
            steps_unreadable: None,
            overview: None,
            expanded_folds: HashSet::new(),
            transcript: Transcript::default(),
            follow: true,
            scroll: 0,
            diff: None,
            diff_is_live: false,
            diff_index: 0,
            diff_file: None,
            diff_scroll: 0,
            diff_cursor: 0,
            diff_split: false,
            diff_width: 0,
            code: None,
            rows: Vec::new(),
            code_version: 0,
            revealed: BTreeMap::new(),
            line_count: None,
            context_wanted: None,
            drafts: HashMap::new(),
            note_jump: None,
            highlights: None,
            highlight_pending: false,
            syntax_on: true,
            batch_shown: false,
            accept_attach: false,
            accept_reason: String::new(),
            confirm_scroll: 0,
            result: None,
            result_problem: None,
            accept_sent: false,
            pending: HashMap::new(),
            diff_wanted: None,
            file_wanted: None,
            diff_gen: 0,
            status: None,
            split: 46,
            dragging: false,
            list_state: crate::viewstate::ListState::Full,
            side: crate::viewstate::Side::Left,
            zoom: false,
            narrow: false,
            narrow_list: false,
            live_head_lines: 0,
            divider_down: None,
            unread: std::collections::BTreeSet::new(),
            jumps: vec![],
            jump_forward: None,
            search: None,
            drawn_dialog: None,
            owned,
            project,
            prefs: crate::settings::Prefs::default(),
            notifier: crate::notify::Notifier::default(),
            facts: crate::settings::RowFacts::default(),
            filing: String::new(),
            thread_asked: None,
            thread_draft: None,
            answer_shown: false,
            threads: crate::thread::Threads::default(),
            thread_shown: false,
            thread_scroll: 0,
            fetching_live: false,
            live_up: false,
            fetching_work: false,
            row_refetched: None,
            agents: None,
            fetching_agents: false,
            agents_screen: None,
            fleet: crate::fleet::FleetState::default(),
            direct: crate::direct::Direct::default(),
            direct_gen: 0,
            direct_answers: vec![],
            utc_offset_secs: 0,
            said_at: None,
            settings_sig: None,
            filed: None,
            said_for: None,
            said_row: None,
            status_stale: false,
            fast_read_at: None,
            following: None,
            key_since_said: true,
            settings_row: 0,
            theme_cursor: None,
            theme_changed: false,
            build_unfold: false,
            work_again: false,
            areas: Areas::default(),
            step_nav: StepNavigation::default(),
            line_cache: None,
            now: 0,
            spinner_frame: 0,
            term: None,
            confirmed: HashSet::new(),
            take_over_wanted: None,
            shell_typed: Vec::new(),
            shell_opening_since: None,
            ticks: 0,
            counter: 0,
        }
    }

    pub fn selected_item(&self) -> Option<&Item> {
        self.items.get(self.selected)
    }

    /// The loaded `TaskOverview` when it matches the currently selected task (never for threads or non-tasks).
    pub fn overview_here(&self) -> Option<&toolroll_api::TaskOverview> {
        let item = self.selected_item().filter(|i| i.is_task && !i.thread)?;
        self.overview.as_ref().filter(|o| o.task_id == item.id)
    }

    /// Open the Send Back note dialog pre-populated with `prefill` (from an Overview `nextSteps` action).
    pub fn open_send_back_prefill(&mut self, prefill: String) -> Vec<Effect> {
        if self.thread_selected().is_some() {
            return self.run_action(Action::SendBack);
        }
        if let Some(pin) = self.pin_review() {
            self.status = None;
            self.mode = Mode::SendBack(pin, prefill);
            return vec![];
        }
        if let Some((pin, _)) = self.behind_main_pin() {
            self.status = None;
            self.mode = Mode::SendBack(pin, prefill);
            return vec![];
        }
        self.run_action(Action::SendBack)
    }

    /// Which sheet owns navigation keys (`j`/`k`, `/`, Diff keys): narrow view binds focus to whichever column is
    /// drawn; wide view uses the explicit List vs. Detail focus (`Enter`/`Right` focuses Detail, `Esc`/`Left` List).
    pub fn effective_focus(&self) -> Focus {
        if self.zoom || (!self.narrow && self.list_state == crate::viewstate::ListState::Hidden) {
            Focus::Detail
        } else if self.narrow {
            if self.narrow_list {
                Focus::List
            } else {
                Focus::Detail
            }
        } else {
            self.focus
        }
    }

    /// Whether the docked Chat + Peek split is active right now (wide enough viewport, not zoomed, not narrow).
    pub fn chat_split_active(&self) -> bool {
        self.chat_docked
            && !self.zoom
            && !self.narrow
            && (self.last_width == 0
                || self.last_width >= 136
                || (self.list_state != crate::viewstate::ListState::Full && self.last_width >= 104))
    }

    /// Whether the central Lead chat panel is currently drawn on screen.
    pub fn chat_visible(&self) -> bool {
        self.chat_open || self.chat_split_active()
    }

    /// Whether keyboard navigation in Detail belongs to the central Lead chat panel.
    pub fn chat_focused(&self) -> bool {
        self.effective_focus() == Focus::Detail
            && ((self.chat_split_active() && self.chat_focus == crate::chat::ChatFocus::Chat)
                || (!self.chat_split_active() && self.chat_open))
    }

    /// Open and focus Central Lead chat (fetching it if not yet loaded) and focus the chatbox for immediate typing.
    pub fn open_lead_chat(&mut self) -> Vec<Effect> {
        self.chat_open = true;
        self.chat_focus = crate::chat::ChatFocus::Chat;
        self.focus = Focus::Detail;
        self.narrow_list = false;
        self.status = None;
        if self.chat.data.as_ref().is_none_or(|d| d.can_send) {
            self.mode = Mode::ChatCompose(self.chat.draft.clone());
        }
        let mut fx = Vec::new();
        if !self.chat.loaded && !self.chat.loading {
            self.chat.loading = true;
            fx.push(Effect::FetchLeadChat);
        }
        fx.push(Effect::Watch(self.rooms()));
        fx.extend(crate::chat_providers::offer_recovery(self));
        fx
    }

    /// Toggle Docked Chat + Peek split layout (Slice 3).
    pub fn toggle_dock_chat(&mut self) -> Vec<Effect> {
        self.chat_docked = !self.chat_docked;
        let mut fx = Vec::new();
        if self.chat_docked {
            self.chat_open = true;
            self.chat_focus = crate::chat::ChatFocus::Chat;
            self.focus = Focus::Detail;
            self.narrow_list = false;
            if !self.chat.loaded && !self.chat.loading {
                self.chat.loading = true;
                fx.push(Effect::FetchLeadChat);
            }
            if self.last_width > 0 && !self.chat_split_active() {
                self.say(
                    Tone::Said,
                    "Docked chat needs a wider window (or press b for a slim rail). Showing Lead chat.",
                );
            } else {
                self.say(
                    Tone::Said,
                    "Docked Lead chat beside task. o moves between Chat and Peek.",
                );
            }
        } else {
            self.say(Tone::Said, "Undocked Lead chat.");
        }
        fx.push(Effect::Watch(self.rooms()));
        fx
    }

    /// Jump the Peek inspector straight to `task` and optional preferred tab (`diff` / `steps` / `live`).
    pub fn peek_task(&mut self, task: &str, tab: Option<&str>) -> Vec<Effect> {
        let mut fx = self.show_task(task);
        let target_tab = match tab {
            Some("diff") => Some(Tab::Diff),
            Some("steps") => Some(Tab::Steps),
            Some("live") => Some(Tab::Live),
            _ => None,
        };
        if let Some(t) = target_tab {
            fx.extend(self.set_tab(t));
        }
        if self.chat_split_active() {
            self.chat_focus = crate::chat::ChatFocus::Peek;
            self.focus = Focus::Detail;
        } else {
            self.chat_open = false;
            self.focus = Focus::Detail;
            self.narrow_list = false;
        }
        fx
    }

    pub(super) fn send_chat_message(&mut self, text: String) -> Vec<Effect> {
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            return vec![];
        }
        if self.chat.sending {
            self.say(Tone::Said, "Your previous message is still sending.");
            return vec![];
        }
        let Some(data) = &self.chat.data else {
            self.say(Tone::Refused, "Lead chat is still loading.");
            return vec![];
        };
        if !data.can_send {
            self.say(
                Tone::Refused,
                data.problem
                    .clone()
                    .unwrap_or_else(|| "Start a Lead conversation in the browser first.".into()),
            );
            return vec![];
        }
        let session = data.session;
        let project = data.project.clone();
        let request = self.token(32);
        self.chat.sending = true;
        self.chat.draft.clear();
        self.chat.optimistic_sent = Some(trimmed.clone());
        self.chat.last_submission = Some(trimmed.clone());
        self.chat.take_back = Some(crate::chat::TakeBackWindow {
            text: trimmed.clone(),
            sent_at: self.now,
            project: project.clone(),
            message_id: None,
        });
        self.chat.taking_back = false;
        if self.chat.follow {
            self.chat.follow_end();
        }
        self.say(Tone::Said, "Sending to Lead…");
        vec![Effect::ChatSend {
            message: trimmed,
            request,
            session,
            project,
        }]
    }

    /// Trigger 60s Take Back in Lead Chat (`Ctrl-Z`).
    pub(super) fn trigger_chat_take_back(&mut self) -> Vec<Effect> {
        if self.chat.taking_back {
            return vec![];
        }
        let Some(rem) = self.chat.take_back_remaining(self.now) else {
            if self.chat.take_back.take().is_some() {
                self.say(Tone::Refused, "Take-back window (60s) has expired.");
            } else {
                self.say(Tone::Said, "Nothing to take back.");
            }
            return vec![];
        };
        let _ = rem;
        let Some(tb) = self.chat.take_back.clone() else {
            return vec![];
        };
        self.chat.taking_back = true;
        self.say(Tone::Said, "Taking back last message…");
        vec![Effect::ChatTakeBack {
            project: tb.project,
            message_id: tb.message_id,
        }]
    }

    pub(crate) fn apply_goto_filter(&mut self, filter: Filter) -> Vec<Effect> {
        self.set_filter(filter)
    }

    pub(crate) fn jump_list_top(&mut self) -> Vec<Effect> {
        if self.items.is_empty() {
            return vec![];
        }
        self.select(0)
    }

    /// Capture the current TUI workspace layout for persistence (`layout_state.rs`).
    pub fn layout_snapshot(&self) -> crate::layout_state::LayoutSnapshot {
        let (filter, filter_project) =
            crate::layout_state::LayoutSnapshot::filter_parts(&self.filter);
        crate::layout_state::LayoutSnapshot {
            version: 1,
            chat_open: self.chat_open,
            chat_docked: self.chat_docked,
            filter,
            filter_project,
            active_tab: crate::layout_state::LayoutSnapshot::tab_key(self.tab).into(),
            layout: self.panes.layout.key().into(),
            list_side: self.side.key().into(),
            list_state: self.list_state.key().into(),
            list_width: self.split,
            ratio_x: self.panes.ratio_x,
            ratio_y: self.panes.ratio_y,
        }
        .clamped()
    }

    /// Restore a saved workspace layout snapshot into `self`.
    pub fn apply_layout_snapshot(&mut self, snap: crate::layout_state::LayoutSnapshot) {
        let snap = snap.clamped();
        self.chat_open = snap.chat_open;
        self.chat_docked = snap.chat_docked;
        self.filter = snap.parse_filter();
        self.tab = crate::layout_state::LayoutSnapshot::parse_tab(&snap.active_tab);
        self.panes.layout = snap.parse_layout();
        self.side = snap.parse_side();
        self.list_state = snap.parse_list_state();
        self.split = snap.list_width;
        self.panes.ratio_x = snap.ratio_x;
        self.panes.ratio_y = snap.ratio_y;
        // Keep `restore` aligned so the first `got_work` never overwrites the persisted filter.
        if let Some(ref mut r) = self.restore {
            r.filter = self.filter.clone();
            r.layout = self.panes.layout;
            r.tab = self.tab;
        }
        if self.loaded {
            let keep = self.selected_id();
            self.items = self.filtered();
            self.selected = keep
                .and_then(|id| self.items.iter().position(|i| i.id == id))
                .unwrap_or(0)
                .min(self.items.len().saturating_sub(1));
        }
    }

    /// Save the current layout snapshot to the path resolved by `layout_state::resolve_path()`.
    pub fn save_layout_to_env(&self) -> std::io::Result<()> {
        let Some(path) = crate::layout_state::resolve_path() else {
            return Ok(());
        };
        self.save_layout_to(&path)
    }

    /// Save the current layout snapshot to `path`.
    pub fn save_layout_to(&self, path: &std::path::Path) -> std::io::Result<()> {
        crate::layout_state::save(path, &self.layout_snapshot())
    }

    /// Load and apply the layout snapshot from `layout_state::resolve_path()`, returning true if restored.
    pub fn load_layout_from_env(&mut self) -> bool {
        let Some(path) = crate::layout_state::resolve_path() else {
            return false;
        };
        self.load_layout_from(&path)
    }

    /// Load and apply the layout snapshot saved at `path`, returning true if restored.
    pub fn load_layout_from(&mut self, path: &std::path::Path) -> bool {
        let Some(snap) = crate::layout_state::load(path) else {
            return false;
        };
        self.apply_layout_snapshot(snap);
        true
    }

    pub(super) fn activate_chat_hit(&mut self, hit: crate::chat::ChatHit) -> Vec<Effect> {
        match hit {
            crate::chat::ChatHit::ConfirmProposal(id) => {
                if let Some(pin) = self.chat.pin_proposal(id) {
                    self.mode = Mode::ConfirmProposal(pin);
                } else {
                    self.say(Tone::Refused, "That proposal is no longer waiting.");
                }
                vec![]
            }
            crate::chat::ChatHit::DismissProposal(id) => {
                self.say(Tone::Said, "Dismissing proposal…");
                vec![Effect::ProposalAct {
                    id,
                    op: "dismiss",
                    confirm_yes: false,
                }]
            }
            crate::chat::ChatHit::PeekTask { task, tab, .. } => {
                self.peek_task(&task, tab.as_deref())
            }
            crate::chat::ChatHit::ManageProjects => vec![Effect::OpenPage("projects")],
            crate::chat::ChatHit::AnswerAsk(option) => self.send_chat_message(option),
            crate::chat::ChatHit::RemoveQueued(id) => {
                self.say(Tone::Said, "Removing queued message…");
                vec![Effect::QueuedRemove(id)]
            }
        }
    }

    pub fn selected_id(&self) -> Option<String> {
        self.selected_item().map(|i| i.id.clone())
    }

    /// The run being watched: the task's live build.
    pub fn live_run(&self) -> Option<i64> {
        self.steps.as_ref().and_then(|s| s.live_run)
    }

    /// The steps read, when it is the selected task's.
    pub fn steps_here(&self) -> Option<&StepCards> {
        let task = self
            .selected_item()
            .filter(|i| i.is_task)
            .map(|i| i.id.as_str())?;
        self.steps
            .as_ref()
            .filter(|s| s.task.id == task || s.task.root == task)
    }

    /// The selected task is queued with nothing building and no person's hold: waiting for a builder, or to try again.
    pub fn queued_here(&self) -> bool {
        self.steps_here().is_some_and(|s| {
            s.task.state == "queued"
                && s.live_run.is_none()
                && s.held.is_none()
                // A plan stopped on its checks isn't retrying: Plan again is its way on (r), never Stop retrying.
                && s.plan_stopped.is_none()
                // Something would start on its own: a try is due (a backoff), its approved work waits for a builder, or
                // a plan asked for waits for its planner. A task filed with no plan asked for and no approval (from the
                // CLI, say) has nothing to stop.
                && (s.waiting.is_some() || s.approval.is_some() || s.plan_queued)
        }) && !self.approval_waiting()
    }

    /// Whether what x stops on the selected task is a real retry (a try due after a failed attempt), not work that would
    /// start for the first time.
    pub fn retrying_here(&self) -> bool {
        self.steps_here().is_some_and(|s| s.waiting.is_some())
    }

    /// Whether the person's hold on the selected task is a pause (Pause task), not a stopped retry.
    pub fn paused_here(&self) -> bool {
        self.held_here().is_some_and(|h| h.reason == PAUSE_REASON)
    }

    /// The task version the selected row's steps read (a sent-back task's revision has its own id; the row keeps the
    /// root's): what every act on it posts to, and what a dialog freezes when it opens.
    pub fn version_here(&self) -> Option<String> {
        self.steps_here().map(|s| s.task.id.clone())
    }

    /// What Plan again would post for the selected task: its root, the version the steps read, the planning incident and
    /// the planning source (a plan stopped on its checks, and Plan again can be asked as it stands).
    pub fn plan_again_pins(&self) -> Option<(String, String, i64, String)> {
        let task = self.selected_item().filter(|i| i.is_task)?.id.clone();
        let steps = self.steps_here().filter(|s| s.live_run.is_none())?;
        let stopped = steps.plan_stopped.as_ref()?;
        let again = stopped.again.as_ref()?;
        Some((
            task,
            steps.task.id.clone(),
            stopped.incident,
            again.source.clone(),
        ))
    }

    /// What asking for a plan would post for the selected task: its root, its version and the planning source (a task
    /// filed without a plan, nothing building).
    pub fn plan_pins(&self) -> Option<(String, String, String)> {
        let task = self.selected_item().filter(|i| i.is_task)?.id.clone();
        let steps = self.steps_here().filter(|s| s.live_run.is_none())?;
        let plan = steps.plan.as_ref()?;
        Some((task, steps.task.id.clone(), plan.source.clone()))
    }

    /// The selected task's plan waits for this person's yes (a sent-back revision's, say): its Approval step is the
    /// current one, needs them, and carries terms; nothing is building and no result waits.
    pub fn approval_waiting(&self) -> bool {
        self.steps_here().is_some_and(|s| {
            s.live_run.is_none()
                && s.review.is_none()
                && s.cards.iter().flatten().any(|c| {
                    c.key == "approve" && c.state == "current" && c.needs_you && c.terms.is_some()
                })
        })
    }

    /// The person's hold on the selected task (Stop retrying, or the task page's hold), when one stands.
    /// The selected task when Land can be offered (everyday-9 A4): a finished task (Recent), never a thread or an ask.
    /// The console decides the rest (accepted, a project with no pull requests, not landed yet) and says why not.
    pub fn land_here(&self) -> Option<String> {
        self.selected_item()
            .filter(|i| i.is_task && !i.thread && i.section == Section::Recent && i.tone == "done")
            .map(|i| i.id.clone())
    }

    /// The selected task's work already on its branch, said as a fact for Land: "Already landed on main (abc1234)." (a later
    /// commit that reverted it is said as the task page says it). None when its step cards don't say it landed.
    pub fn landed_here(&self) -> Option<String> {
        let landing = self.steps_here()?.landing.as_ref()?;
        let words = clean(&landing.words);
        let words = words.trim_end_matches('.');
        if words.is_empty() {
            return None;
        }
        Some(match words.strip_prefix("Landed ") {
            Some(rest) if !landing.reverted => format!("Already landed {rest}."),
            _ => format!("{words}."),
        })
    }

    /// What Run checks again posts for the selected task: its task, the build and the level its step cards offer (when its
    /// checks failed, are out of date, couldn't be read or didn't run). The console decides who may, at the post.
    pub fn run_checks_here(&self) -> Option<(String, i64, String)> {
        let steps = self.steps_here()?;
        steps
            .run_checks
            .as_ref()
            .map(|r| (steps.task.id.clone(), r.run, r.level.clone()))
    }

    pub fn held_here(&self) -> Option<&toolroll_api::TaskHold> {
        self.steps_here()
            .filter(|s| s.live_run.is_none())
            .and_then(|s| s.held.as_ref())
    }

    /// The selected task's current build: its newest build attempt, the one the header, Steps and list name.
    /// "attempt N" for a build of the selected task (attempt_of); "this attempt" when its steps don't list it.
    pub fn attempt_words(&self, run: i64) -> String {
        match self.steps_here().and_then(|s| attempt_of(s, run)) {
            Some(n) => format!("attempt {n}"),
            None => "this attempt".into(),
        }
    }

    pub fn current_build(&self) -> Option<i64> {
        current_build_of(self.steps_here()?)
    }

    /// What Cancel shows and pins for the selected task: its id, title, state and latest build (any step's newest run).
    pub fn cancel_pins(&self) -> Option<(String, String, String, String, Option<i64>)> {
        let item = self.selected_item().filter(|i| i.is_task && !i.thread)?;
        let steps = self.steps_here()?;
        if !matches!(steps.task.state.as_str(), "queued" | "running" | "failed") {
            return None;
        }
        let run = steps
            .cards
            .iter()
            .flatten()
            .flat_map(|c| c.runs.iter().copied())
            .max()
            .or(steps.live_run);
        Some((
            item.id.clone(),
            steps.task.id.clone(),
            item.title.clone(),
            steps.task.state.clone(),
            run,
        ))
    }

    /// A result waits for this person's Accept or Send back on the selected task.
    pub fn review_waiting(&self) -> bool {
        self.steps_here().is_some_and(|s| s.review.is_some())
    }

    /// Accepted work behind main, which Send back (r) builds again with main merged in.
    pub fn behind_main_here(&self) -> bool {
        self.steps_here()
            .is_some_and(|s| s.review.is_none() && s.behind_main.is_some())
    }

    /// What Retry would post for the selected task (a failed task whose approval stands as it is).
    pub fn retry_pins(&self) -> Option<(String, toolroll_api::RetryPins)> {
        let task = self.selected_item().filter(|i| i.is_task)?.id.clone();
        let pins = self.steps_here()?.retry.clone()?;
        Some((task, pins))
    }

    /// The run whose records the Live tab shows: the live build, else the newest build the steps name.
    pub(super) fn transcript_run(&self) -> Option<i64> {
        let steps = self.steps.as_ref()?;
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

    /// Whether a refusal's words would be cut on the status line as last drawn (unknown before a first frame: no).
    pub(crate) fn cut_on_status_line(&self, words: &str) -> bool {
        self.last_width > 0
            && crate::text::width(&clean(words)) + "Refused: ".len()
                > usize::from(crate::view::status_width(self.last_width))
    }

    pub(crate) fn say(&mut self, tone: Tone, words: impl Into<String>) {
        self.status = Some((tone, clean(&words.into())));
        self.status_stale = false;
        self.following = None;
        self.said_at = Some(std::time::Instant::now());
        self.key_since_said = false;
        // Which task it was said about, in which situation: words about an old one go once it moves on. A thread has no
        // steps to follow (fast_read would ask for a task's steps by its id, and be refused).
        self.said_for = self
            .selected_item()
            .filter(|i| i.is_task)
            .map(|i| i.id.clone())
            .map(|id| {
                let state = self
                    .steps_here()
                    .filter(|s| s.task.id == id)
                    .map(situation_of);
                (id, state)
            });
        // And as its Work row says it at this moment (the baseline a later change is measured from).
        self.said_row = self.selected_item().map(row_situation);
    }

    /// A task's steps arrived: when it is the task the status line spoke about and its state moved on from the one it
    /// spoke in (including a wait to retry), the line goes, unless it is held (said just now, no key since).
    pub(super) fn status_follows(&mut self, steps: &StepCards) {
        self.state_seen(&steps.task.id, &situation_of(steps));
    }

    /// The status line's task as its Work row says it now (the list is read every few seconds, its steps only when a
    /// signal comes): its first sight recorded, any later change (Working, Waiting to retry, Ready, Failed…) moves it on.
    pub(super) fn row_seen(&mut self) {
        let Some((task, _)) = self.said_for.clone() else {
            return;
        };
        if self.status.is_none() {
            return;
        }
        let Some(now) = self
            .all_items
            .iter()
            .find(|i| i.id == task)
            .map(row_situation)
        else {
            return;
        };
        match self.said_row.as_deref() {
            None => self.said_row = Some(now),
            Some(was) if was == now => {}
            Some(_) => self.status_moved_on(),
        }
    }

    /// The task the status line spoke about moved on: the line goes now, or, while it is held (said just now, no key
    /// since), the moment the hold ends (tick).
    pub(super) fn status_moved_on(&mut self) {
        if self.status_held() {
            self.status_stale = true;
        } else {
            self.status = None;
            self.said_for = None;
            self.said_row = None;
            self.status_stale = false;
        }
    }

    /// Any read saw `task` in `state` (its steps, or its Work row's final word): when the status line spoke about that
    /// task in another state (including a wait to retry), the line goes at once, or, while it is held (said just
    /// now, no key since), the moment the hold ends (tick), never at the next poll.
    pub(super) fn state_seen(&mut self, task: &str, state: &str) {
        let Some((id, said_in)) = self.said_for.clone() else {
            return;
        };
        if id != task || self.status.is_none() {
            return;
        }
        let moved = match said_in {
            Some(said) => said != state,
            // The first read establishes the situation an acknowledgement preceded. Every later change matters,
            // including a temporary failure queuing another attempt. A final first read is already stale.
            None => {
                self.said_for = Some((id, Some(state.to_string())));
                matches!(
                    state.split('|').next(),
                    Some("failed" | "done" | "cancelled")
                )
            }
        };
        if moved {
            self.status_moved_on();
        }
    }

    /// What was just said in answer to the person ("Back to the workbench") is held: until their next key, and for at
    /// least STATUS_HOLD, a background read's trouble doesn't replace it.
    pub fn status_held(&self) -> bool {
        self.status.is_some()
            && !self.key_since_said
            && self.said_at.is_some_and(|t| t.elapsed() < STATUS_HOLD)
    }

    /// One task's steps this version can't read (the answer isn't the contract's shape as this build knows it): that task
    /// says so and the rest of the workbench goes on. Fail closed: nothing of its earlier read stays to act on, so its
    /// steps are dropped (no Accept, Send back, Retry or Resume from them) and a dialog bound to them closes. Only the
    /// session's own reads (the handshake, the work list) still end the screen on another contract.
    pub(super) fn steps_unreadable(&mut self, task: String) -> Vec<Effect> {
        for w in self.panes.slots.iter_mut().flatten() {
            if w.task == task {
                w.steps = None;
            }
        }
        if self.selected_id().as_deref() != Some(task.as_str()) {
            return vec![];
        }
        self.steps = None;
        self.check_pins();
        if matches!(&self.mode, Mode::ConfirmRetry { task: t, .. } | Mode::ConfirmResume { task: t, .. } | Mode::ConfirmPlanAgain { task: t, .. } | Mode::ConfirmPlan { task: t, .. } if *t == task)
        {
            self.mode = Mode::Normal;
        }
        if self.steps_unreadable.as_deref() != Some(task.as_str()) {
            self.steps_unreadable = Some(task);
            self.say(Tone::Refused, STEPS_UNREADABLE);
        }
        // (The rooms watched stay as they were: a change there reads these steps again.)
        vec![]
    }

    /// The approval card asked for by `a` (Action::Accept on a plan waiting for this person): its terms open in the
    /// Approve dialog only while that same task still waits, on its current version, and nothing else is open; else
    /// what stands in the way is said and nothing opens.
    pub(super) fn approval_read(
        &mut self,
        task: String,
        read: Result<ApprovalCard, ApiError>,
    ) -> Vec<Effect> {
        let card = match read {
            Ok(card) => card,
            Err(ApiError::SessionEnded) => return self.failed(ApiError::SessionEnded),
            Err(ApiError::Contract(_)) => {
                self.say(Tone::Refused, APPROVAL_UNREADABLE);
                return vec![];
            }
            Err(e) => {
                self.say(Tone::Refused, e.to_string());
                return vec![];
            }
        };
        if self.mode != Mode::Normal || self.selected_id().as_deref() != Some(task.as_str()) {
            return vec![];
        }
        if let Some(problem) = card.problem {
            self.say(Tone::Refused, clean(&problem));
            return vec![];
        }
        let hex = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit());
        let (Some(digest), Some(nonce)) = (card.digest, card.nonce) else {
            self.say(Tone::Refused, APPROVAL_UNREADABLE);
            return vec![];
        };
        let Some(terms_key) = card.key.filter(|k| hex(k, 32)) else {
            self.say(Tone::Refused, APPROVAL_UNREADABLE);
            return vec![];
        };
        if !hex(&digest, 64) || !hex(&nonce, 32) || card.terms.is_empty() {
            self.say(Tone::Refused, APPROVAL_UNREADABLE);
            return vec![];
        }
        // The card's terms are the ones the steps say wait (the same key), on the task's current version.
        if let Some(words) = self.approval_changed(&card.task, &terms_key) {
            self.say(Tone::Refused, words);
            return vec![];
        }
        self.status = None;
        self.build_unfold = false;
        self.mode = Mode::Approve {
            task: card.task,
            key: terms_key,
            digest,
            nonce: FormNonce(nonce),
            terms: card
                .terms
                .into_iter()
                .map(|t| (clean(&t.label), t.words))
                .collect(),
            scroll: 0,
            seen_end: false,
        };
        vec![]
    }

    /// Why an approval of `task` (a task's current version) on terms `key` can't be given as shown, as the selected
    /// task's steps last said: it no longer waits there (APPROVAL_CHANGED), or it waits on other terms (TERMS_CHANGED).
    /// None: it waits, on exactly those terms.
    pub(super) fn approval_changed(&self, task: &str, key: &str) -> Option<&'static str> {
        let Some(steps) = self
            .steps_here()
            .filter(|s| self.approval_waiting() && s.task.id == task)
        else {
            return Some(APPROVAL_CHANGED);
        };
        let waiting = steps
            .cards
            .iter()
            .flatten()
            .find(|c| c.key == "approve")
            .and_then(|c| c.terms.as_ref())
            .map(|t| t.key.as_str());
        (waiting != Some(key)).then_some(TERMS_CHANGED)
    }

    /// The selected task's steps couldn't be read by this version (steps_unreadable).
    pub fn steps_unreadable_here(&self) -> bool {
        self.steps.is_none()
            && self.steps_unreadable.is_some()
            && self.steps_unreadable == self.selected_id()
    }

    /// A background read failed: an ended session or another contract still ends the screen; anything else is said
    /// unless what is on the status line was just said to the person (status_held). The next poll reads again.
    pub(super) fn read_failed(&mut self, e: ApiError) -> Vec<Effect> {
        if fatal(&e) || !self.status_held() {
            return self.failed(e);
        }
        vec![]
    }

    pub(crate) fn token(&mut self, len: usize) -> String {
        use std::hash::{BuildHasher, Hasher};
        let mut out = String::new();
        while out.len() < len {
            self.counter += 1;
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u64(self.counter);
            h.write_u128(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0),
            );
            out.push_str(&format!("{:016x}", h.finish()));
        }
        out.truncate(len);
        out
    }

    // ---- engine answers ----------------------------------------------------------------------------------------
}

/// A waiting row's short word for what it asks, when Work gives none.
fn ask_word(ask: Option<&str>) -> Option<&'static str> {
    Some(match ask? {
        "approve" => "Approve",
        "answer" => "Question",
        "review" => "Ready",
        "release" => "Release",
        "wrong" => "Problem",
        "setup" => "Set up",
        "flow" => "Flow",
        "unblock" => "Unblock",
        _ => return None,
    })
}

/// The left column from Work's rows: what waits on you (Work's Decide, Review, Unblock groups, and asks that are no
/// task), what agents are working on, what is up next, and everything else Work sent (section_of: every row listed).
pub fn items_of(rows: &WorkRows) -> Vec<Item> {
    let mut needs = vec![];
    let mut rest = vec![];
    let item = |section: Section, r: &WorkRow, word: String| Item {
        section,
        id: r.id.clone(),
        title: clean(&r.title),
        word: clean(&word),
        detail: clean(r.detail.as_deref().or(r.problem.as_deref()).unwrap_or("")),
        tone: r.status.tone.clone(),
        paused: r.status.label.to_lowercase().contains("paused")
            || r.word.word.to_lowercase().contains("paused"),
        age: clean(&r.age),
        project: r.project.as_deref().map(clean),
        need: r.need.clone(),
        is_task: true,
        thread: false,
        waiting: r.waiting.clone(),
        check: r.check.clone(),
        landed: r.landed.as_deref().map(clean),
        file_overlap: r.file_overlap.as_deref().map(clean),
    };
    for r in &rows.rows {
        let section = section_of(r);
        if section == Section::NeedsYou {
            let asks = r
                .need
                .as_ref()
                .and_then(|n| n.ask.as_deref())
                .or(r.ask.as_deref());
            let word = r
                .chip
                .clone()
                .unwrap_or_else(|| ask_word(asks).unwrap_or(&r.word.word).to_string());
            needs.push(item(Section::NeedsYou, r, word));
        } else if matches!(
            r.status.token.as_str(),
            "cancelled" | "assignment-cancelled"
        ) {
            // Cancelled (or Replaced by …): its own words, never the stage's "Stopped". The server's token is
            // `assignment-cancelled` (work-index.ts `assignment-${state}`); bare `cancelled` is the older spelling.
            rest.push(item(section, r, r.status.label.clone()));
        } else if r.waiting.is_some() {
            // One word while it waits to try again, whatever the status says from moment to moment.
            rest.push(item(section, r, "Waiting".into()));
        } else {
            rest.push(item(section, r, r.word.word.clone()));
        }
    }
    // Asks that are no task row (a held release, a flow card, a setup step): listed, opened in the browser.
    for group in &rows.needs {
        for n in &group.rows {
            if needs.iter().any(|i: &Item| i.id == n.id) || covered_by_welcome(n) {
                continue;
            }
            needs.push(Item {
                section: Section::NeedsYou,
                id: n.id.clone(),
                title: clean(&n.title),
                word: clean(&group.label),
                detail: clean(n.line.as_deref().or(n.reason.as_deref()).unwrap_or("")),
                tone: "attention".into(),
                paused: false,
                age: clean(&n.age),
                project: n.project.as_deref().map(clean),
                need: Some(n.clone()),
                is_task: false,
                thread: false,
                waiting: None,
                check: None,
                landed: None,
                file_overlap: None,
            });
        }
    }
    // Each section in the order Work sent its rows.
    rest.sort_by_key(|i| i.section.order());
    needs.into_iter().chain(rest).collect()
}

/// First-run steps the first-run screen itself offers (New task n, Agents A): not listed, and not counted as needing
/// you, so the screen isn't sent to the browser for them.
pub fn covered_by_welcome(n: &NeedRow) -> bool {
    n.ask.as_deref() == Some("setup") && matches!(n.id.as_str(), "setup:task" | "setup:agent")
}

/// Errors that end the screen whichever read they came from (a stale read's other errors are dropped).
pub(super) fn fatal(e: &ApiError) -> bool {
    matches!(e, ApiError::SessionEnded | ApiError::Contract(_))
}

/// The left column's order by section (Needs you, Working, Up next, Recent), each section's rows in the order given: a
/// thread joins its section after the tasks there.
pub(super) fn sort_sections(items: &mut [Item]) {
    items.sort_by_key(|i| i.section.order());
}

/// Said when a batch is over the engine's note limit.
pub(super) fn too_long(text: &str) -> String {
    format!(
        "These notes are too long to send together ({} of {} characters). Remove some, or send them from the browser (w).",
        text.chars().count(),
        review::BATCH_MAX_CHARS
    )
}
