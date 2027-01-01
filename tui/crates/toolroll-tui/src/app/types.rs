use crate::keys::Action;
use crate::review::NoteAt;
use crate::text::clean;
use crossterm::event::KeyCode;
use ratatui::layout::Rect;
use toolroll_api::{
    ActOutcome, AgentHandoffOutcome, AgentHandoffPreview, AgentsRead, ApiError, ApprovalCard,
    ChatSendOutcome, DirectChatStarted, DirectChatsList, LeadChat, LiveFleetResponse, LiveRecord,
    LiveRunDiff, LiveRunDiffFile, LiveSessionWindow, LiveSignal, LiveThreads, NeedRow,
    ProposalActOutcome, Question, ResultDiff, ResultDiffContext, ResultDiffFile, StepCards,
    TermEvent, TermSend, WorkRow, WorkRows,
};

/// How the screen ended (the launcher reads it: tui-launch.ts TUI_EXIT).
pub const EXIT_LEAVE: i32 = 0;
pub const EXIT_ENDED: i32 = 1;
pub const EXIT_STOP: i32 = 40;
pub const EXIT_KEEP: i32 = 41;
pub const EXIT_CLASSIC: i32 = 42;
/// Crash dumps couldn't be turned off (guard.rs): nothing was read, and the classic screen opens instead.
pub const EXIT_UNPROTECTED: i32 = 43;

/// Said when a question and its answer can't be shown whole here.
pub const ANSWER_TOO_LONG: &str =
    "This question is too long to show here — press w to answer it in the browser.";

/// Records kept per run (the newest); older ones are dropped from memory, never written anywhere.
pub const RECORDS_KEPT: usize = 20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Focus {
    #[default]
    List,
    Detail,
}

pub(super) enum WaitingJump {
    Oldest,
    Next,
    Previous,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    Live,
    Steps,
    Diff,
    Terminal,
}

impl Tab {
    pub const ALL: [Tab; 4] = [Tab::Live, Tab::Steps, Tab::Diff, Tab::Terminal];
    pub fn label(self) -> &'static str {
        match self {
            Tab::Live => "Live",
            Tab::Steps => "Steps",
            Tab::Diff => "Diff",
            Tab::Terminal => "Terminal",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Section {
    NeedsYou,
    Working,
    /// Queued, or waiting to start again (a retry after a temporary problem).
    UpNext,
    /// Everything else Work sends: finished, failed, stopped, put away.
    Recent,
}

impl Section {
    pub const ALL: [Section; 4] = [
        Section::NeedsYou,
        Section::Working,
        Section::UpNext,
        Section::Recent,
    ];
    pub fn label(self) -> &'static str {
        match self {
            Section::NeedsYou => "Needs you",
            Section::Working => "Working",
            Section::UpNext => "Up next",
            Section::Recent => "Recent",
        }
    }
    /// The left column's order.
    pub fn order(self) -> u8 {
        match self {
            Section::NeedsYou => 0,
            Section::Working => 1,
            Section::UpNext => 2,
            Section::Recent => 3,
        }
    }
}

/// Where a Work row is listed. Total over every row Work can send: the group and tone are the contract's closed enums
/// (WORK_ROW_GROUPS, WORK_STATUS_TONES) and the status token is open, so nothing here drops a row; a row nothing else
/// places is Recent.
pub fn section_of(r: &WorkRow) -> Section {
    let waits = r.need.is_some()
        || matches!(r.group.as_str(), "decide" | "review" | "unblock")
        || r.status.tone == "attention";
    if waits {
        Section::NeedsYou
    } else if r.group == "building" || r.status.tone == "live" || r.rank == 1 {
        Section::Working
    } else if r.rank == 2 || r.status.token.contains("queued") {
        Section::UpNext
    } else {
        Section::Recent
    }
}

/// What the list shows (picked in the palette; the saved ones are remembered between runs, state.rs).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Filter {
    All,
    /// The terminal's own project (the launcher's).
    ThisProject,
    /// What waits on you.
    NeedsMe,
    /// What moved today.
    Today,
    /// What agents are working on (and what is up next).
    Working,
    /// What failed.
    Failed,
    /// What finished.
    Done,
    /// Tasks currently owned by / handed to the signed-in person.
    Mine,
    /// Tasks currently owned by / handed to a teammate.
    WaitingOnTeam,
    /// Tasks without a recorded human owner.
    Unassigned,
    /// One project, picked by name in the palette (not remembered).
    Project(String),
}

impl Filter {
    /// Its word in the state file (a picked project is remembered as everything).
    pub fn key(&self) -> &'static str {
        match self {
            Filter::All | Filter::Project(_) => "all",
            Filter::ThisProject => "this-project",
            Filter::NeedsMe => "needs-me",
            Filter::Today => "today",
            Filter::Working => "working",
            Filter::Failed => "failed",
            Filter::Done => "done",
            Filter::Mine => "mine",
            Filter::WaitingOnTeam => "team",
            Filter::Unassigned => "unassigned",
        }
    }
    pub fn from_key(key: &str) -> Option<Filter> {
        Some(match key {
            "all" => Filter::All,
            "this-project" => Filter::ThisProject,
            "needs-me" => Filter::NeedsMe,
            "today" => Filter::Today,
            "working" => Filter::Working,
            "failed" => Filter::Failed,
            "done" => Filter::Done,
            "mine" => Filter::Mine,
            "team" => Filter::WaitingOnTeam,
            "unassigned" => Filter::Unassigned,
            _ => return None,
        })
    }
    /// The palette action that picks it.
    pub fn action(&self) -> Option<Action> {
        match self {
            Filter::All => Some(Action::FilterAll),
            Filter::ThisProject => Some(Action::FilterThisProject),
            Filter::NeedsMe => Some(Action::FilterNeedsMe),
            Filter::Today => Some(Action::FilterToday),
            Filter::Working => Some(Action::FilterWorking),
            Filter::Failed => Some(Action::FilterFailed),
            Filter::Done => Some(Action::FilterDone),
            Filter::Mine => Some(Action::FilterMine),
            Filter::WaitingOnTeam => Some(Action::FilterWaitingOnTeam),
            Filter::Unassigned => Some(Action::FilterUnassigned),
            Filter::Project(_) => None,
        }
    }
    /// How the list's heading names it (None: everything).
    pub fn words(&self) -> Option<String> {
        match self {
            Filter::All => None,
            Filter::ThisProject => Some("This project".into()),
            Filter::NeedsMe => Some("Needs me".into()),
            Filter::Today => Some("Today".into()),
            Filter::Working => Some("Working".into()),
            Filter::Failed => Some("Failed".into()),
            Filter::Done => Some("Done".into()),
            Filter::Mine => Some("Assigned to me".into()),
            Filter::WaitingOnTeam => Some("Waiting on team".into()),
            Filter::Unassigned => Some("Unassigned".into()),
            Filter::Project(p) => Some(p.clone()),
        }
    }
    /// Whether a row is shown (`here`: the terminal's project's name and path).
    pub(super) fn keeps(
        &self,
        item: &Item,
        here: Option<(&str, &str)>,
        presence: &toolroll_api::PresenceSnapshot,
    ) -> bool {
        match self {
            Filter::All => true,
            Filter::ThisProject => here.is_some_and(|(name, path)| {
                item.project
                    .as_deref()
                    .is_some_and(|p| p == name || p == path)
            }),
            Filter::NeedsMe => item.section == Section::NeedsYou,
            Filter::Today => age_secs(&item.age).is_some_and(|s| s < 86_400),
            Filter::Working => matches!(item.section, Section::Working | Section::UpNext),
            Filter::Failed => item.tone == "problem" || item.word == "Failed",
            Filter::Done => item.section == Section::Recent && item.tone == "done",
            Filter::Mine => {
                !presence.me.is_empty()
                    && presence.owners.get(&item.id).and_then(|o| o.as_deref())
                        == Some(presence.me.as_str())
            }
            Filter::WaitingOnTeam => {
                !presence.me.is_empty()
                    && presence
                        .owners
                        .get(&item.id)
                        .and_then(|o| o.as_deref())
                        .is_some_and(|o| o != presence.me.as_str())
            }
            Filter::Unassigned => presence
                .owners
                .get(&item.id)
                .and_then(|o| o.as_deref())
                .is_none(),
            Filter::Project(p) => item.project.as_deref() == Some(p.as_str()),
        }
    }
}

/// Work's age words as seconds ("just now", "42s ago", "3m ago", "2h ago", "5d ago", "2w ago"); None for anything else.
pub fn age_secs(age: &str) -> Option<i64> {
    let age = age.trim();
    if age == "just now" || age == "now" {
        return Some(0);
    }
    let n = age.strip_suffix(" ago")?;
    let unit = n.chars().last()?;
    let count: i64 = n[..n.len() - unit.len_utf8()].trim().parse().ok()?;
    let secs = match unit {
        's' => 1,
        'm' => 60,
        'h' => 3600,
        'd' => 86_400,
        'w' => 7 * 86_400,
        _ => return None,
    };
    Some(count.saturating_mul(secs))
}

/// One row of the left column.
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub section: Section,
    pub id: String,
    pub title: String,
    /// The short word on the right: what it asks, or what it is doing.
    pub word: String,
    pub detail: String,
    pub tone: String,
    pub paused: bool,
    /// Work's age words ("3m ago") and the project's name, for the list's columns.
    pub age: String,
    pub project: Option<String>,
    pub need: Option<NeedRow>,
    /// A task row (false: an ask that is no task, opened in the browser, or a thread).
    pub is_task: bool,
    /// A Flexible thread (thread.rs): one more live session, its panel the thread's own.
    pub thread: bool,
    /// A queued task waiting to start again (Work's own facts: when, and why the last build stopped).
    pub waiting: Option<toolroll_api::Waiting>,
    /// Complete work whose check since it was accepted failed, is out of date or can't be read (Work's `check`).
    pub check: Option<String>,
    /// Complete work already on its branch: "Landed on main (abc1234)" (Work's `landed`).
    pub landed: Option<String>,
    pub file_overlap: Option<String>,
}

impl Item {
    pub fn question(&self) -> Option<&Question> {
        self.need.as_ref().and_then(|n| n.question.as_ref())
    }
}

/// The result facts a dialog showed, pinned when it opened: what its act posts, exactly, and what a refresh is compared
/// with (a result that changed meanwhile closes the dialog instead of acting on something not shown).
#[derive(Debug, Clone, PartialEq)]
pub struct ReviewPin {
    pub build_now: bool,
    pub task: String,
    /// The task version whose result this is (its steps' own task: a sent-back task's revision), frozen when pinned. A
    /// result of another version (a newer revision filed since) is never taken for it.
    pub version: String,
    pub run: i64,
    pub receipt: String,
    pub source: String,
    /// The changes as shown: files, additions, deletions (when the Diff tab had read them).
    pub totals: Option<(i64, i64, i64)>,
}

/// The question and answer a dialog showed, pinned when it opened.
#[derive(Debug, Clone, PartialEq)]
pub struct AnswerPin {
    pub task: String,
    pub index: usize,
    pub question: i64,
    pub option: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum NoteKind {
    /// A note on a line or hunk of the diff on screen: kept in this task's draft, never sent by itself.
    Line(NoteTarget),
}

/// Where a note being typed goes: the task, build and file it was opened on, and the line or hunk.
#[derive(Debug, Clone, PartialEq)]
pub struct NoteTarget {
    pub task: String,
    pub run: i64,
    pub file: i64,
    pub path: String,
    pub at: NoteAt,
    pub order: i64,
}

/// Said when notes don't fit the dialog that would send them (nothing is sent unless every note was shown).
pub const NOTES_TOO_LONG: &str =
    "These notes don't fit on screen. Make the window larger, or send them from the browser (w).";

/// Said when a dialog closes because what it showed changed.
pub const RESULT_CHANGED: &str = "This result changed — look again.";
/// What a dialog says when the task version it opened on is no longer the one shown (a revision filed since): nothing is
/// sent, and it never moves to the newer version on its own.
pub const TASK_CHANGED: &str = "This task changed — look again.";
/// Said, and shown on the task's Live and Steps tabs, when this version can't read one task's steps.
pub const STEPS_UNREADABLE: &str =
    "This version can't show this task's steps. Update Toolroll, or press w to see it in your browser.";
/// Said when Accept would approve something other than the changes on screen (another build, another file, or none).
pub const DIFF_DISAGREES: &str =
    "The changes on screen aren't the result waiting — look at them again, then press a.";
/// Said when `a` opens the changes first: Accept is a yes to the diff on screen, so it is shown before it is asked.
pub const SHOW_CHANGES_FIRST: &str = "Here are its changes — press a again to accept them.";
pub const QUESTION_CHANGED: &str = "This question changed — look again.";
/// Said when a dialog's key comes but the dialog wasn't on screen in the last frame (a window too small to draw it).
pub const UNDRAWN: &str = "Make the window bigger to see this first.";

#[derive(Debug, Clone, PartialEq)]
pub enum Mode {
    BuilderPassword {
        task: String,
        setup: bool,
    },
    TaskBuilder {
        task: String,
        form: Option<toolroll_api::TaskBuilder>,
        index: usize,
    },
    Normal,
    Steer(String),
    Note(NoteKind, String),
    /// New task: the words typed, and whether it is filed to plan first (Tab, or Shift-Enter) instead of Just code.
    NewTask(String, bool),
    /// The command palette: what is typed and the line picked (palette.rs). Enter runs it as its key would.
    Palette(crate::palette::Palette),
    ConfirmStop(i64),
    /// Retry a failed task: the build and approved scope the steps named (pinned when it opened), posted exactly.
    ConfirmRetry {
        task: String,
        /// The task version the steps read (a revision's own id), frozen when the dialog opened: acted on, never a newer one.
        version: String,
        run: i64,
        digest: String,
    },
    /// Plan again after a planning incident (the plan failed its checks): the incident and planning source the steps
    /// named, posted exactly (POST /t/<version>/plan `incident`, `source`), the task page's own Plan again.
    ConfirmPlanAgain {
        task: String,
        version: String,
        incident: i64,
        source: String,
    },
    /// Ask for a plan on a task filed without one (POST /t/<version>/plan `source`), the task page's "plan first".
    ConfirmPlan {
        task: String,
        version: String,
        source: String,
    },
    /// Stop retrying a waiting task (POST /t/<task>/hold, the task page's "Hold the next attempt"): it stays, nothing
    /// more runs until it is resumed.
    ConfirmHold {
        task: String,
        version: String,
        /// A real retry (a try is due after a failed attempt): Stop retrying. Otherwise work that would start on its
        /// own for the first time (approved, or a plan asked for): Pause task.
        retrying: bool,
    },
    /// Resume a task this person stopped retrying: the hold shown (its id), released only while it still stands
    /// (POST /t/<task>/unhold `hold`, proved where it is released).
    ConfirmResume {
        task: String,
        version: String,
        hold: i64,
    },
    /// Land a task's accepted work (everyday-9 A4): the console's own lines for what lands where, and the key its Enter
    /// posts back (POST /t/<task>/land `key`), so what lands is exactly what was read.
    ConfirmLand {
        task: String,
        key: String,
        lines: Vec<String>,
    },
    /// Cancel a task: the state and latest build shown (`run`: None for no build), posted as pins the cancel proves.
    ConfirmCancel {
        task: String,
        version: String,
        title: String,
        state: String,
        run: Option<i64>,
    },
    ConfirmAnswer(AnswerPin),
    /// A thread's question and the answer picked, pinned (thread.rs): Enter posts exactly them.
    ConfirmThread(crate::thread::ThreadPin),
    /// A new thread's first message (refused by the engine while Flexible isn't available).
    NewThread(String),
    /// Reply: the thread's next message (`s` on a thread), for the thread named.
    ThreadReply(String, String),
    /// Send back: a note for the thread whose Ship is armed (`r`), for the thread named.
    ThreadSendBack(String, String),
    /// Stop a thread's agent (`x`) or end the thread (`X`), asked first.
    ConfirmThreadAct(String, crate::thread::ThreadAct),
    /// A new thread's terms card, read whole before Enter starts it (thread.rs StartTerms).
    StartThread(crate::thread::StartTerms),
    /// A new thread was refused with what this person still needs first (thread.rs NextStep): `w` opens its page in the
    /// browser, `c` puts its command in the terminal's scrollback.
    ThreadNext(String),
    /// An act's answer that names a command (Land's handoff, Save as branch, Ship's refusal with its save offer,
    /// everyday-9 C2): the words whole and the command on its own line, scrolled with j/k; `c` puts the command's exact
    /// bytes in the terminal's scrollback to copy, and any other key closes it. It reads only: it acts on nothing. A
    /// refusal too long for the status line comes here too, with no command (nothing to copy).
    CommandSheet {
        words: String,
        command: String,
        refused: bool,
        scroll: usize,
    },
    /// The Agents screen: an agent's install command, shown whole; only Enter here runs exactly it in a pane.
    ConfirmInstall {
        agent: String,
        name: String,
        command: String,
    },
    /// The Agents screen: choosing a role's model, or the default agent.
    PickModel(crate::agents::Pick),
    /// The Agents screen: a models change shown before → after; Enter saves exactly it (Settings → Models' write).
    ConfirmModels(crate::agents::ModelsChange),
    /// The Agents screen: a ready agent's new sign-in, asked first (it replaces the one in use).
    ConfirmSignInAgain {
        agent: String,
        words: String,
    },
    /// A small task's exact terms: Enter builds (POST /tasks/fast), p files it to plan first, Esc files nothing.
    /// Build is a person's yes to exactly these terms, so every term is shown whole (wrapped, scrolled with j/k), and
    /// Enter builds only once the view has drawn the end of them (`seen_end`, set by view.rs, never by a key). The
    /// preview and digest posted are the ones the engine gave with these terms, never read again.
    Build {
        title: String,
        preview: String,
        digest: String,
        terms: Vec<(String, String)>,
        scroll: usize,
        seen_end: bool,
    },
    /// A plan waiting for this person's yes (a sent-back revision's, say): its exact terms, read whole as Build's are,
    /// and Enter or y posts the task page's own approval (POST /t/<task>/approve) with the form's digest and the nonce
    /// the engine minted for them; any other key approves nothing. Enter approves only once the view has drawn the end
    /// of the terms (`seen_end`, set by view.rs).
    Approve {
        task: String,
        /// The terms' key the card showed (its steps' `terms.key`): a refresh that says other terms closes it.
        key: String,
        digest: String,
        nonce: FormNonce,
        terms: Vec<(String, String)>,
        scroll: usize,
        seen_end: bool,
    },
    /// Accept the pinned receipt and record the check or exception reason shown. With `accept_attach`,
    /// the notes shown go with it (saved on the result first).
    ConfirmAccept(ReviewPin),
    AcceptReason(ReviewPin, String),
    /// Send back with the notes in this task's draft, shown whole, and words for the whole change being typed.
    SendBack(ReviewPin, String),
    /// Send back's whole text, frozen when the words were typed, shown wrapped and scrolled (j/k, Space): Enter sends
    /// exactly this text, and only once the view has drawn its end (`seen_end`, set by view.rs, never by a key).
    SendReview {
        pin: ReviewPin,
        typed: String,
        text: String,
        scroll: usize,
        seen_end: bool,
    },
    /// A batch is on its way: no other act starts until its answer comes.
    Sending(String),
    /// The screen was given back to the terminal so a copied hunk can be selected in its scrollback; any key returns.
    Copied,
    /// Searching the focused pane (search.rs): its query and where it is among the matches.
    Search(crate::search::Search),
    /// Filtering the task list live (`/` while the list has focus).
    ListFilter(String),
    /// Typing a message to the central Lead (`s`/`i` while Lead chat is focused).
    ChatCompose(String),
    LeadProviders(Option<crate::chat_providers::CoordinatorProvider>),
    /// Orca-style Agent-Tabs-on-Top Model & Harness Switcher (`Ctrl-M` / `m`).
    ModelSwitcher(crate::chat_providers::ModelSwitcher),
    /// 1-Key Agent Handoff modal (`H`): hand a task or Direct Chat session to another agent.
    AgentHandoff(crate::handoff::HandoffModal),
    /// Confirming a Lead proposal card (pinned lines, `seen_end` gate, and explicit arming if irreversible).
    ConfirmProposal(crate::chat::ProposalPin),
    /// Direct Chats: the list, or one chat with what it waits for (direct.rs; its state, a value being typed included,
    /// is in `App::direct`, never in the mode, which is cloned and printed).
    DirectChat,
    /// Compact Live Fleet Overview modal (`L`): active agents, selection, focus/split/pause/steer/stop.
    LiveFleet,
    /// Fast `g` Goto & State-Filter popup (`goto.rs`).
    Goto,
    /// Standing Directions quick viewer & adder (`:directions`, `directions.rs`).
    Directions(crate::directions::DirectionsModal),
    Help,
    /// The settings in use and their file (settings.rs): read-only, but `t` changes the theme for the session.
    Settings,
    Quit,
    /// Nothing more can happen here: the words, and the exit code a key ends with.
    Fatal(String, i32),
    /// Typing in the Terminal tab's terminal (T4, take over): every key, paste and mouse event in the pane goes to that
    /// one terminal, Ctrl-C included; only Ctrl-] comes back to the workbench.
    TakeOver,
    /// The build shell is opening (its link attaching, the terminal's hello not yet here): typing starts only once it is
    /// live. What is typed meanwhile is kept for it (bounded, as a paste is) and sent on hello, never to the workbench;
    /// Esc or Ctrl-] goes back, and a shell that fails or never answers goes back with words, sending nothing.
    ShellOpening,
    /// What taking over this build opens, said before anything starts: t / i / Enter opens it, 1/2/3/Tab switches program, Esc doesn't.
    ConfirmTakeOver {
        task: String,
        run: i64,
        program: String,
    },
}

/// A form's one-time nonce (an approval form's): posted once, never printed.
#[derive(Clone, PartialEq)]
pub struct FormNonce(pub String);

impl std::fmt::Debug for FormNonce {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "<nonce>")
    }
}

/// Said when a task's plan waits for this person's yes: what to press (the Live tab, and the status line).
pub const APPROVAL_WAITS: &str =
    "Waiting for your approval. Press a to read the plan's terms and approve them, or w to open it in your browser.";
/// Said when an approval dialog closes, or its yes isn't sent, because the plan it showed no longer waits as shown.
pub const APPROVAL_CHANGED: &str = "This plan changed — look again before approving.";
/// Said when an approval dialog closes, or its yes isn't sent, because the plan still waits but on other terms.
pub const TERMS_CHANGED: &str = "The terms changed — read them again before approving.";
/// Said when the approval's answer isn't one this version can read: this task's problem, never the session's.
pub const APPROVAL_UNREADABLE: &str =
    "This version can't show this approval. Press w to approve it in your browser.";
/// Said when Approve is pressed before the terms were read to the end.
pub const READ_TERMS_FIRST: &str =
    "Read the terms to the end first (j or Space), or press w to review them in the browser.";

/// What opening a take-over means, said before the first one on a build (`attempt`: "attempt 2", attempt_words).
pub fn take_over_scope(attempt: &str) -> String {
    format!("A shell in a separate copy of this task's latest build. It does not control the running agent. Build: {attempt}. Your shell's startup files and any project hooks they load (e.g. direnv) will run there.")
}

/// Scope explanation for the program selected in `ConfirmTakeOver` ("shell", "claude", or "codex").
pub fn take_over_scope_for(attempt: &str, program: &str, live: bool) -> String {
    if program == "shell" {
        return take_over_scope(attempt);
    }
    let name = crate::term::program_label(program);
    if live {
        format!("An interactive {name} session in a separate copy of this task's build ({attempt}), pre-loaded with the task goal and context. The background worker keeps running independently.")
    } else {
        format!("An interactive {name} session in a separate copy of this task's build ({attempt}), pre-loaded with the task goal and latest build status. Your local agent credentials and project tools run there.")
    }
}

/// Default interactive agent program for a task: matches the task's build agent (Codex, Antigravity/Gemini, else Claude Code).
pub fn default_agent_program(steps: &StepCards) -> &'static str {
    let provider = steps
        .cards
        .as_ref()
        .and_then(|cards| cards.iter().find(|c| c.key == "build"))
        .and_then(|card| card.agent.as_ref())
        .map(|agent| agent.provider.as_str());
    match provider {
        Some("codex") => "codex",
        Some("antigravity") | Some("gemini") => "antigravity",
        _ => "claude",
    }
}

/// Cycle program order in ConfirmTakeOver (`shell` -> `claude` -> `codex` -> `antigravity`).
pub(super) fn cycle_program(program: &str, reverse: bool) -> &'static str {
    match (program, reverse) {
        ("shell", false) | ("codex", true) => "claude",
        ("claude", false) | ("antigravity", true) => "codex",
        ("codex", false) | ("shell", true) => "antigravity",
        _ => "shell",
    }
}

/// Said when a take-over starts typing (the key bar, or the pane's line, says how to come back).
/// Said when typing starts in an agent's own sign-in or install (the Agents screen).
pub const TYPING_AGENT: &str =
    "Typing in the agent's own sign-in. Ctrl-] comes back; Toolroll never reads what it saves.";
/// Said while the build shell opens; typing starts once it is live.
pub const SHELL_OPENING: &str =
    "Opening the build shell… What you type goes to it once it's open. Esc goes back.";
/// Said when the build shell didn't open in time, or closed before it was live: nothing typed was sent.
pub const SHELL_NOT_OPEN: &str =
    "The build shell didn't open. Nothing you typed was sent. Press t to try again.";
/// Said when Esc leaves a build shell that is still opening: nothing typed was sent.
pub const SHELL_LEFT: &str =
    "Back to the workbench. Nothing you typed was sent; press t to type in the build shell.";
/// How long a build shell may take to open before the workbench goes back with words.
pub const SHELL_OPEN_LIMIT: std::time::Duration = std::time::Duration::from_secs(20);
pub const TYPING: &str =
    "Typing in a separate copy of the build. Your shell's own startup files run in it.";
/// Two presses on the divider within this: the list back to its usual width.
pub const DOUBLE_CLICK: std::time::Duration = std::time::Duration::from_millis(400);
/// What Esc on a dialog that changes a task says: nothing was sent.
pub const NOTHING_CHANGED: &str = "Nothing changed.";
/// The reason the workbench's Stop retrying gives its hold (and how it knows a hold is that one).
pub const HOLD_REASON: &str = "stopped retrying from the terminal";
/// The reason the workbench's Pause task gives its hold (work that never had an attempt; Resume task releases it).
pub const PAUSE_REASON: &str = "paused from the terminal";

/// The build Open build shell would open on: the result waiting, else the newest build attempt.
pub fn shell_run_of(steps: &StepCards) -> Option<i64> {
    let newest_build = steps
        .cards
        .iter()
        .flatten()
        .filter(|c| c.key == "build")
        .flat_map(|c| c.runs.first().copied())
        .next();
    steps.review.as_ref().map(|r| r.run).or(newest_build)
}

/// Why Open build shell can't open on that build, in the console's words (no saved result, no saved commit), or None.
/// Its refusal and the Terminal tab say the same words.
pub fn shell_refusal_of(steps: &StepCards) -> Option<String> {
    let run = shell_run_of(steps);
    steps
        .shell
        .as_ref()
        .filter(|s| Some(s.run) == run && Some(s.run) != steps.live_run)
        .and_then(|s| s.why.as_deref())
        .map(clean)
}

/// A task's current build: its newest build attempt (the build card's newest run), the one every surface names.
pub fn current_build_of(steps: &StepCards) -> Option<i64> {
    steps
        .cards
        .iter()
        .flatten()
        .find(|c| c.key == "build")
        .and_then(|c| c.runs.first().copied())
        .or(steps.live_run)
}

/// A build's attempt number on its task (1: the task's first build), from the build card's builds, newest first. The
/// console's build ids count across every task, so a person reads this one: a task's first build is "attempt 1".
pub fn attempt_of(steps: &StepCards, run: i64) -> Option<usize> {
    // Every build of the task, its revisions' included (the task page numbers its results the same); an older console
    // sends only this version's builds, on its build card.
    let card = &steps
        .cards
        .iter()
        .flatten()
        .find(|c| c.key == "build")?
        .runs;
    let runs = if steps.family_builds.is_empty() {
        card
    } else {
        &steps.family_builds
    };
    match runs.iter().position(|r| *r == run) {
        Some(at) => Some(runs.len() - at),
        // The live build before the card lists it: the next attempt.
        None if steps.live_run == Some(run) => Some(runs.len() + 1),
        None => None,
    }
}

/// tui.toml is looked at every this many ticks (a second).
pub const SETTINGS_EVERY: u64 = 4;
/// While the live stream is up, watched panels are read on this many ticks (4 s): their rooms push changes, this is the
/// safety net for a log that grew between two of them.
pub const LIVE_UP_WATCH_EVERY: u64 = 16;
/// Rooms one live stream may ask for (the server's LIVE_ROOMS_PER_PAGE), and runs among them (AGENT_ROOMS_PER_STREAM).
/// The workspace room is a stream of its own.
pub const LIVE_ROOMS_PER_STREAM: usize = 6;
pub const LIVE_AGENT_ROOMS: usize = 4;

/// What says tui.toml changed: its length, modification time (nanoseconds), device and inode; zeros when it isn't there.
pub type SettingsSig = (u64, i128, u64, u64);

/// tui.toml's signature now (never following a link: a link is read, and refused, by the reader).
pub fn settings_sig(path: &std::path::Path) -> SettingsSig {
    let Ok(m) = std::fs::symlink_metadata(path) else {
        return (0, 0, 0, 0);
    };
    let at = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i128)
        .unwrap_or(0);
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (m.dev(), m.ino())
    };
    #[cfg(not(unix))]
    let (dev, ino) = (0, 0);
    (m.len(), at, dev, ino)
}

/// What a list row says about where its task stands (unread: any change of it you didn't see). Its age and other
/// clocks are left out: time passing is no news.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Seen {
    section: Section,
    word: String,
    asked: bool,
    retry_at: Option<String>,
    last_failure: Option<String>,
}

impl Seen {
    pub(super) fn of(i: &Item) -> Seen {
        Seen {
            section: i.section,
            word: i.word.clone(),
            asked: i.question().is_some(),
            retry_at: i.waiting.as_ref().and_then(|w| w.retry_at.clone()),
            last_failure: i.waiting.as_ref().and_then(|w| w.last_failure.clone()),
        }
    }
}

/// While a status line about a task shows, that task is read this often (fast_read)…
pub const FAST_READ: std::time::Duration = std::time::Duration::from_millis(1500);
/// …for at most this long after the line was said.
pub const FAST_READ_FOR: std::time::Duration = std::time::Duration::from_secs(45);

/// How long a status said in answer to the person is held against background reads (status_held).
pub const STATUS_HOLD: std::time::Duration = std::time::Duration::from_secs(3);
/// Said when Ctrl-] leaves the terminal.
pub const BACK: &str = "Back to the workbench. The terminal keeps running in Toolroll.";
/// Said when typing stops because the terminal isn't on screen (too small a window, another tab, a dialog).
pub const OFF_SCREEN: &str =
    "The terminal isn't on screen, so typing stopped. Press t to type in it again.";
/// Said when there is no saved build to take over yet.
pub const STILL_BUILDING: &str =
    "This build is still running. Stop it (x) or wait for its result, then press t to open the build shell.";

/// A take-over's socket, as the loop holds it: what the screen sends that one terminal. (Effects and messages name the
/// terminal by id; the loop sends only to the one the pane shows.)
#[derive(Clone)]
pub struct TermLink(pub tokio::sync::mpsc::UnboundedSender<TermSend>);
impl std::fmt::Debug for TermLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "TermLink")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Said,
    Refused,
}

/// A run's live records, read window by window.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Transcript {
    pub run: Option<i64>,
    pub main: Vec<LiveRecord>,
    pub sub: Vec<LiveRecord>,
    pub cursor_main: Option<String>,
    pub cursor_sub: Option<String>,
    pub live: bool,
    /// Why there is nothing to read (the run isn't this computer's, or no file yet).
    pub missing: Option<String>,
    /// Moves with every change (the view's line cache keys off it).
    pub version: u64,
}

/// The Live tab's laid-out lines: for which transcript version, width and first record, and when.
pub struct LineCache {
    pub version: u64,
    /// The look the lines were coloured with: a new theme (a reload of tui.toml, `t`) lays them out again.
    pub look: (crate::theme::Theme, crate::theme::Glyphs),
    pub width: usize,
    pub from: usize,
    pub folds_enabled: bool,
    pub expanded_folds: Vec<usize>,
    pub built: std::time::Instant,
    pub lines: Vec<ratatui::text::Line<'static>>,
    /// `(line_index, fold_id)` for expandable `"Worked · N steps"` fold headers in `lines`.
    pub fold_toggles: Vec<(usize, usize)>,
}

/// A task's situation as its steps say it, for following a status line about it: its state, the build running, a wait
/// to retry, a person's hold, a result waiting, a failure. Any change of any of them is the task moving on.
pub fn situation_of(steps: &StepCards) -> String {
    format!(
        "{}|live {:?}|waiting {}|held {}|review {:?}|failed {}",
        steps.task.state,
        steps.live_run,
        steps.waiting.is_some(),
        steps.held.is_some(),
        steps.review.as_ref().map(|r| r.run),
        steps.failure.is_some()
    )
}

/// A task's situation as its Work row says it: its section and its word (Working · Building, Up next · Waiting…).
pub fn row_situation(item: &Item) -> String {
    format!("{:?}|{}|{}", item.section, item.word, item.tone)
}

/// The keys that still work while a terminal pane is on screen and not being typed in (normal_key), besides the
/// layout's: none of them acts on work.
pub const TERMINAL_PANE_KEYS: &[Action] = &[
    Action::TakeOver,
    Action::MoveDown,
    Action::MoveUp,
    Action::FocusList,
    Action::FocusDetail,
    Action::NextTab,
    Action::PreviousTab,
    Action::ScrollUp,
    Action::ScrollDown,
    Action::Follow,
    Action::Copy,
    Action::Help,
    Action::Palette,
    Action::Quit,
    Action::NextNeedsYou,
    Action::PreviousNeedsYou,
    Action::JumpBack,
];

/// Said for a note or more lines on a thread's changes: they are read-only here.
pub const THREAD_DIFF_READ_ONLY: &str =
    "A thread's changes are read-only here. To change something, reply to the thread (s).";

/// How many places jump-back (') remembers.
pub const JUMPS_KEPT: usize = 20;

/// What the loop does for an update.
#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    SaveTheme(&'static str),
    StopLead(i64),
    FetchWork,
    /// The agents on this computer (GET /engine/agents), read while there are no tasks: the first run's lines.
    FetchAgents,
    ServiceUpdate {
        check: bool,
    },
    FetchSteps(String),
    /// Unified Living Task Overview (`GET /engine/tasks/<id>/overview`).
    FetchOverview(String),
    /// The approval waiting on a task (GET /t/<task>/approval), asked when the person presses Approve.
    FetchApproval(String),
    /// Remote TUI out-of-band approval step-up ping (`POST /api/handoff/task/<task>/approval-ping`).
    PingApproval(String),
    /// Hand the selected task off to a teammate (`POST /api/handoff/task/<task>/assign-person`).
    AssignTaskPerson {
        task: String,
        person: String,
    },
    /// Promote an unverified Local Checkout Candidate into a central Run + queued checks.
    PromoteCandidate {
        task: String,
        candidate_id: String,
    },
    /// Queue a Git push & GitHub Pull Request for a promoted Candidate's central Run.
    OpenCandidatePr {
        task: String,
        candidate_id: String,
    },
    /// Suspend the TUI, pull the selected remote task into an isolated local worktree (`toolroll handoff pull`), and resume.
    HandoffLocal(String),
    FetchLive {
        run: i64,
        file: &'static str,
        cursor: Option<String>,
    },
    FetchDiff(DiffAsk),
    FetchDiffFile(FileAsk),
    /// Live worktree diff for an active run (`GET /agents/live/run/<id>/diff[?file=<n>]`).
    FetchLiveRunDiff(DiffAsk),
    FetchLiveRunDiffFile(FileAsk),
    /// Live Fleet overview of active agents (`GET /agents/live`).
    FetchLiveFleet,
    /// A Flexible thread's changes since it started (GET /agents/live/thread/<id>/diff): answered as a task's are.
    FetchThreadDiff(DiffAsk),
    FetchThreadDiffFile(FileAsk),
    /// The person's Flexible threads (GET /agents/live/threads).
    FetchThreads,
    /// One window of a thread's live session from `cursor`, with its facts unless they are still `known`; `wait`: held
    /// by the console until the thread changes (no polling while it waits).
    FetchThread {
        thread: String,
        cursor: Option<String>,
        known: Option<String>,
        wait: bool,
    },
    FetchContext(ContextAsk),
    Act {
        path: String,
        fields: Vec<(String, String)>,
        done: String,
    },
    /// A batch of notes, sent with the person's act: each POST in turn, stopping at the first refusal. The draft
    /// (`task`, `run`) is cleared once the notes are on the engine's side.
    Send {
        acts: Vec<SendAct>,
        task: String,
        run: i64,
        /// The exact text the batch carries (its identity's key).
        text: String,
    },
    /// Leave the alternate screen and write these lines to the terminal's own scrollback (copy without OSC 52).
    Scrollback(Vec<String>),
    /// Back to the alternate screen after Scrollback.
    ResumeScreen,
    /// The live rooms for what's on screen now (besides `workspace`).
    Watch(Vec<String>),
    OpenBrowser,
    /// Open the browser signed in, on one of the console's fixed pages by name (tui-contract.ts TUI_PAGES).
    OpenPage(&'static str),
    OpenBuilderPassword {
        task: String,
        setup: bool,
    },
    /// Open this text (a pane's own, already cleaned) in the person's editor: a private temporary file, the screen
    /// given back to the editor and taken again after (editor.rs, run.rs).
    OpenInEditor {
        name: String,
        text: String,
    },
    Notify(String),
    Exit(i32),
    /// Open build shell or live agent (T4): find this session's terminal on that task's build (GET /term/state), else
    /// start one (POST /term/start), then attach (GET /term/<id>/socket).
    TermOpen {
        task: String,
        run: i64,
        program: String,
    },
    /// Typed input or a new size for terminal `id` (dropped unless it is the terminal the pane shows).
    TermSend {
        id: String,
        send: TermSend,
    },
    /// Let go of terminal `id`'s socket (the program keeps running in the console).
    TermDetach(String),
    /// The installation's models (GET /engine/models), for the Agents screen.
    FetchModels,
    FetchTaskBuilder {
        root: String,
        task: String,
    },
    /// Look for this computer's agents again (POST /engine/agents/check), then the agents read.
    CheckAgents,
    CheckLeadProviders,
    SwitchLead(crate::chat_providers::CoordinatorProvider),
    /// Fetch the agent handoff preview packet (`GET /engine/tasks/:id/handoff-preview`).
    FetchHandoffPreview(String),
    /// Hand a task worktree off to another agent (`POST /engine/tasks/:id/handoff`).
    HandoffTask {
        task_id: String,
        to_agent: String,
        to_model: Option<String>,
        note: Option<String>,
    },
    /// Hand a Direct Chat session off to another agent (`POST /engine/direct-chats/:id/handoff`).
    HandoffDirectChat {
        thread_id: String,
        to_agent: String,
        to_model: Option<String>,
        note: Option<String>,
    },
    /// List multi-agent Direct Chat sessions (`GET /engine/direct-chats`).
    FetchDirectChats,
    /// Read one Direct Chat (`GET /engine/direct-chats/<id>`).
    FetchDirectChat(ChatAsk),
    /// Read every Direct Chat for their screen, by generation (`FetchDirectChats` asks what one project can run).
    ListDirectChats(u64),
    /// Answer a Direct Chat's Turbo step or secret request (direct.rs Answer::path), once.
    DirectAnswer {
        ask: ChatAsk,
        answer: crate::direct::Answer,
    },
    /// Start a new Direct Chat session on any ready agent (`POST /engine/direct-chats`).
    StartDirectChat {
        project: String,
        prompt: String,
        provider: String,
        model: Option<String>,
        effort: Option<String>,
        request: String,
    },
    /// Switch harness, model, and optional reasoning effort on a Direct Chat session
    /// (`POST /engine/direct-chats/<id>/model`), working both idle and mid-turn.
    SwitchDirectChatModel {
        thread_id: String,
        provider: String,
        model: String,
        effort: Option<String>,
    },
    /// An agent's own sign-in, or its confirmed install (`confirm`: the exact command shown), in a pane: started by
    /// the console from its own command for that agent (POST /term/agent/<kind>), then attached.
    AgentTerm {
        kind: String,
        agent: String,
        confirm: Option<String>,
    },
    /// Read the person's central Lead conversation (GET /engine/chat).
    FetchLeadChat,
    /// Send or queue a message to the central Lead (POST /chat).
    ChatSend {
        message: String,
        request: String,
        session: Option<i64>,
        project: Option<String>,
    },
    /// Confirm or dismiss a Lead proposal card (POST /chat/proposal/<id>/(confirm|dismiss)).
    ProposalAct {
        id: i64,
        op: &'static str,
        confirm_yes: bool,
    },
    /// Remove a queued follow-up message (POST /chat/queued/<id>/remove).
    QueueMove {
        project: Option<String>,
        expected: String,
        order: String,
    },
    QueuedRemove(i64),
    /// Take back the most recently sent Lead Chat message within 60s (`POST /engine/chat/take-back`).
    ChatTakeBack {
        project: Option<String>,
        message_id: Option<i64>,
    },
    /// Fetch Standing Directions (`GET /engine/directions`).
    FetchDirections,
    /// Add a Standing Direction (`POST /engine/directions`).
    AddDirection {
        text: String,
        scope: Option<String>,
    },
}

/// One read of a task's changes: which task, which build (None: the newest), and the request's generation. Its answer
/// is taken only while it is still the read wanted (same generation, task and build), so a late answer for another
/// build is dropped instead of drawn under this one's facts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffAsk {
    pub task: String,
    pub run: Option<i64>,
    pub gen: u64,
}

/// One request about a Direct Chat, a read or an answer: which chat, and the request's generation (App::direct_gen,
/// which never starts over while the app runs). Its reply is taken only while it is the one waited for, so a late
/// one for a chat closed and opened again changes nothing there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatAsk {
    pub chat: String,
    pub gen: u64,
}

/// One read of a file's hunks: task, build, file and generation, all matched against its answer and the index shown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileAsk {
    pub task: String,
    pub run: i64,
    pub file: i64,
    pub gen: u64,
}

/// A batch submitted and not yet done: its request identity, and whether its notes are known to be saved on the
/// result (then a retry of Accept only completes). Kept per payload (task, build, the exact text posted).
#[derive(Debug, Clone, PartialEq)]
pub struct Pending {
    pub request: String,
    pub saved: bool,
}

/// One POST of a batch: path, form fields, and the words when it is kept.
#[derive(Debug, Clone, PartialEq)]
pub struct SendAct {
    pub path: String,
    pub fields: Vec<(String, String)>,
    pub done: String,
}

/// One read of hidden lines: task, build, file, generation and the lines asked, all matched against the answer and the
/// file on screen (a late answer for another file or an older ask is dropped).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextAsk {
    pub task: String,
    pub run: i64,
    pub file: i64,
    pub gen: u64,
    pub from: i64,
    pub count: i64,
}

/// An engine answer or signal, as the loop hands it over.
// A read's answer is moved once, from the loop to `update`: boxing each would only add an allocation per read.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone)]
pub enum Msg {
    AccountTheme(Result<Option<String>, ApiError>),
    ThemeSaved(&'static str, Result<(), ApiError>),
    TaskBuilder(String, Result<toolroll_api::BuilderPicker, ApiError>),
    Work(Result<WorkRows, ApiError>),
    Agents(Result<AgentsRead, ApiError>),
    ServiceUpdate(Result<toolroll_api::client::ServiceUpdate, ApiError>),
    Steps(String, Result<StepCards, ApiError>),
    Result(String, Result<Option<toolroll_api::TaskResult>, ApiError>),
    /// Unified Living Task Overview (`GET /engine/tasks/<id>/overview`), `None` when unavailable / 404.
    Overview(String, Option<toolroll_api::TaskOverview>),
    Approval(String, Result<ApprovalCard, ApiError>),
    /// Observational workspace presence & task ownership snapshot (`GET /api/presence`).
    Presence(toolroll_api::PresenceSnapshot),
    /// Out-of-band remote approval ping response.
    ApprovalPinged(Result<toolroll_api::ApprovalPingResult, ApiError>),
    /// Human task handoff response.
    TaskHandedOff(Result<String, ApiError>),
    /// Local Checkout Candidates for a task (`GET /api/handoff/task/<task>/candidates`).
    Candidates(String, Vec<toolroll_api::HandoffCandidate>),
    /// Candidate promotion response (`POST /api/handoff/task/<task>/candidate/<id>/promote`).
    CandidatePromoted(Result<toolroll_api::PromoteCandidateOutcome, ApiError>),
    /// Promoted Candidate PR creation response (`POST /api/handoff/task/<task>/candidate/<id>/open-pr`).
    CandidatePrOpened(Result<toolroll_api::OpenCandidatePrOutcome, ApiError>),
    Live(i64, &'static str, Result<LiveSessionWindow, ApiError>),
    Diff(DiffAsk, Result<ResultDiff, ApiError>),
    DiffFile(FileAsk, Result<ResultDiffFile, ApiError>),
    LiveRunDiff(DiffAsk, Result<LiveRunDiff, ApiError>),
    LiveRunDiffFile(FileAsk, Result<LiveRunDiffFile, ApiError>),
    LiveFleet(Result<LiveFleetResponse, ApiError>),
    Threads(Result<LiveThreads, ApiError>),
    Thread(String, Result<LiveSessionWindow, ApiError>),
    Context(ContextAsk, Result<ResultDiffContext, ApiError>),
    /// A batch's outcome: the last act's answer (or the first refusal), and how many acts were kept before it.
    Sent {
        task: String,
        run: i64,
        text: String,
        kept: usize,
        result: Result<ActOutcome, ApiError>,
    },
    Acted(Result<ActOutcome, ApiError>),
    Signal(LiveSignal),
    /// The launcher's answer to an ask (descriptor 4): words to say.
    Said(String),
    Tick,
    /// A take-over's terminal: attached (its id, its branch, its socket) or why not.
    TermOpened {
        task: String,
        run: i64,
        result: Result<(String, String, TermLink), ApiError>,
    },
    /// What terminal `id` said.
    Term(String, TermEvent),
    /// The installation's models (the Agents screen).
    Models(Result<toolroll_api::ModelsRead, ApiError>),
    /// Central Lead conversation read (GET /engine/chat).
    LeadChat(Result<LeadChat, ApiError>),
    /// Central Lead message send outcome (POST /chat).
    LeadProvidersChecked(Result<toolroll_api::AgentsRead, ApiError>),
    LeadSwitched(
        crate::chat_providers::CoordinatorProvider,
        Result<toolroll_api::ActOutcome, ApiError>,
    ),
    /// Handoff preview packet (`GET /engine/tasks/:id/handoff-preview`).
    HandoffPreview(String, Result<AgentHandoffPreview, ApiError>),
    /// Result of handing a task or Direct Chat off to another agent.
    AgentHandedOff(Result<AgentHandoffOutcome, ApiError>),
    /// Direct chats list (`GET /engine/direct-chats`).
    DirectChats(Result<DirectChatsList, ApiError>),
    DirectChat(ChatAsk, Result<toolroll_api::DirectChatDetail, ApiError>),
    DirectAnswered(ChatAsk, Result<ActOutcome, ApiError>),
    DirectChatList(u64, Result<DirectChatsList, ApiError>),
    /// Outcome of starting a multi-agent Direct Chat session (`POST /engine/direct-chats`).
    DirectChatStarted {
        provider: String,
        result: Result<DirectChatStarted, ApiError>,
    },
    /// Outcome of switching a Direct Chat session's provider/model/effort (`POST /engine/direct-chats/<id>/model`).
    DirectChatModelSwitched {
        thread_id: String,
        provider: String,
        model: String,
        effort: Option<String>,
        result: Result<toolroll_api::DirectChatMutated, ApiError>,
    },
    ChatSent(Result<ChatSendOutcome, ApiError>),
    /// Central Lead proposal confirm/dismiss outcome.
    ProposalActed {
        id: i64,
        op: &'static str,
        result: Result<ProposalActOutcome, ApiError>,
    },
    /// 60s Lead Chat Take Back outcome (`POST /engine/chat/take-back`).
    ChatTakenBack(Result<toolroll_api::ChatTakeBackOutcome, ApiError>),
    /// Standing Directions list read (`GET /engine/directions`).
    Directions(Result<toolroll_api::DirectionsListOutcome, ApiError>),
    /// Standing Direction add outcome (`POST /engine/directions`).
    DirectionAdded {
        text: String,
        scope: Option<String>,
        result: Result<toolroll_api::DirectionAddOutcome, ApiError>,
    },
}

/// Where things were drawn last frame (for the mouse).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComposerClick {
    Action(Action),
    Send,
    Cancel,
}

#[derive(Clone, Copy, Debug)]
pub enum BuilderControl {
    Choose(usize),
    Save,
    Back,
}

/// A click follows the destination that was drawn, even if a refresh races the mouse event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepDestination {
    Details,
    Plan(String),
    Live(i64),
    Changes(i64),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepLink {
    pub task: String,
    pub step: String,
    pub destination: StepDestination,
}

impl StepLink {
    pub fn new(steps: &StepCards, card: &toolroll_api::StepCard) -> Self {
        let destination = match card.key.as_str() {
            "approve"
                if card.state == "current"
                    && card.needs_you
                    && steps.live_run.is_none()
                    && steps.review.is_none() =>
            {
                card.terms
                    .as_ref()
                    .map(|terms| StepDestination::Plan(terms.key.clone()))
            }
            "build" if card.mark == "live" => {
                Some(StepDestination::Live(steps.live_run.unwrap_or(0)))
            }
            "ready" => steps
                .review
                .as_ref()
                .map(|review| StepDestination::Changes(review.run)),
            _ => None,
        };
        Self {
            task: steps.task.id.clone(),
            step: card.key.clone(),
            destination: destination.unwrap_or(StepDestination::Details),
        }
    }
}

#[derive(Debug, Default)]
pub struct StepNavigation {
    pub expanded: Option<String>,
    pub(super) pending: Option<StepLink>,
    pub selected: Option<String>,
    pub offset: usize,
    pub reveal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NextStepAction {
    Accept,
    SendBack,
    SendBackPrefill(String),
    ViewDiff,
    OpenTerminal,
    OpenLead,
    SettingsAgents,
    Retry,
}

pub type OverviewAction = NextStepAction;

impl NextStepAction {
    pub fn from_overview_step(step: &toolroll_api::OverviewNextStep) -> Option<Self> {
        match step.kind.as_str() {
            "diff" => Some(Self::ViewDiff),
            "terminal" => Some(Self::OpenTerminal),
            "send-back" => match step
                .prefill
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(text) => Some(Self::SendBackPrefill(text.to_string())),
                None => Some(Self::SendBack),
            },
            "ask-lead" => Some(Self::OpenLead),
            "accept" => Some(Self::Accept),
            "settings-agents" => Some(Self::SettingsAgents),
            "retry" => Some(Self::Retry),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Areas {
    pub builder_button: Option<(Rect, String)>,
    pub lead_providers_button: Rect,
    pub lead_send: Rect,
    pub lead_provider_controls: Vec<(Rect, KeyCode)>,
    pub builder_controls: Vec<(Rect, BuilderControl)>,
    pub list: Rect,
    pub steps: Vec<(Rect, Tab, StepLink)>,
    pub diff_files: Vec<(Rect, usize)>,
    pub diff_files_rail: Rect,
    pub next_step_actions: Vec<(Rect, NextStepAction)>,
    pub fold_toggles: Vec<(Rect, usize)>,
    pub approval_dialog: Rect,
    pub approval_controls: Vec<(Rect, KeyCode)>,
    pub steer_targets: Vec<(Rect, i64, ComposerClick)>,
    pub spinner_visible: bool,
    /// The list's screen rows and the item each shows (None: a heading).
    pub rows: Vec<(u16, Option<usize>)>,
    pub tabs: Vec<(u16, u16, Tab)>,
    pub right: Rect,
    /// The focused panel's content (under its head): where a search's matches are lit.
    pub content: Rect,
    /// The list and panels together (for the divider's drag, whichever side the list is on).
    pub body: Rect,
    pub split_x: u16,
    /// The top bar's "N need you" chip: clicking it jumps to the oldest item waiting on you.
    pub needs_chip: Rect,
    pub agents_refresh: Rect,
    /// The pinned `Lead` row at the top of the Work rail (clickable to open/focus Lead chat).
    pub lead_row: Rect,
    /// Where the Lead chat sheet was drawn last frame.
    pub chat_area: Rect,
    /// Where the docked Peeked Task sheet was drawn last frame (when `chat_split_active()`).
    pub peek_area: Rect,
    /// The links drawn this frame (only ours: link.rs), written clickable after it.
    pub links: Vec<crate::link::LinkArea>,
}
