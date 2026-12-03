use super::*;

impl App {
    /// The selected task's terminal pane, when the Terminal tab shows one.
    pub fn pane_here(&self) -> Option<&Pane> {
        let id = self.selected_item().filter(|i| i.is_task)?.id.as_str();
        self.term.as_ref().filter(|p| p.task == id)
    }

    /// Let go of the pane and its socket (the program runs on in the console).
    pub(super) fn drop_term(&mut self) -> Vec<Effect> {
        if self.mode == Mode::TakeOver {
            self.mode = Mode::Normal;
        }
        match self.term.take().and_then(|p| p.id) {
            Some(id) => vec![Effect::TermDetach(id)],
            None => vec![],
        }
    }

    /// `t`: type in a terminal on this task's latest saved build. The one already open is typed in again; otherwise the
    /// console's own terminal on that build is found (or started) and attached. The build named is the result waiting
    /// for review, else the newest finished build; a build still running has nothing saved to open on.
    pub(super) fn take_over(&mut self) -> Vec<Effect> {
        let Some(item) = self.selected_item().filter(|i| i.is_task).cloned() else {
            self.say(Tone::Refused, "Choose a task for the build shell.");
            return vec![];
        };
        self.tab = Tab::Terminal;
        self.focus = Focus::Detail;
        if let Some(pane) = self.pane_here() {
            match pane.link {
                Link::Live => {
                    if pane.is_observer {
                        let active_controller = pane.controller.clone();
                        let armed = pane.takeover_armed;
                        let id = pane.id.clone();
                        if let Some(who) = active_controller.filter(|_| !armed) {
                            if let Some(p) = self.term.as_mut() {
                                p.takeover_armed = true;
                            }
                            self.say(
                                Tone::Said,
                                format!(
                                    "Observing · {who} controlling — press t again to confirm takeover."
                                ),
                            );
                            return vec![];
                        }
                        if let Some(p) = self.term.as_mut() {
                            p.takeover_armed = false;
                        }
                        self.mode = Mode::TakeOver;
                        self.say(Tone::Said, TYPING);
                        return id
                            .map(|id| Effect::TermSend {
                                id,
                                send: TermSend::TakeControl,
                            })
                            .into_iter()
                            .collect();
                    }
                    self.mode = Mode::TakeOver;
                    self.say(Tone::Said, TYPING);
                    return vec![];
                }
                Link::Opening | Link::Attaching => {
                    self.shell_opening();
                    return vec![];
                }
                Link::Ended { .. } | Link::Closed(_) => {}
            }
        }
        if self.remote_badge.is_some() {
            let run = self
                .steps
                .as_ref()
                .and_then(|s| shell_run_of(s).or(s.live_run))
                .unwrap_or(0);
            return self.open_take_over(item.id, run, "shell".into());
        }
        let Some(steps) = self.steps.as_ref() else {
            self.take_over_wanted = Some((item.id.clone(), false));
            self.say(Tone::Said, "Reading this task…");
            return vec![];
        };
        self.take_over_wanted = None;
        let run = shell_run_of(steps);
        // Nothing to open on (no saved result, no saved commit), as the console says: refused here, before anything is
        // confirmed, and nothing that looks like a terminal is shown.
        if let Some(why) = shell_refusal_of(steps) {
            self.say(Tone::Refused, why);
            return vec![];
        }
        match run {
            // The first time on a build, what opening it means is said first, and nothing starts until t again.
            Some(run)
                if Some(run) != steps.live_run
                    && !self
                        .confirmed
                        .contains(&(item.id.clone(), run, "shell".into())) =>
            {
                self.status = None;
                self.mode = Mode::ConfirmTakeOver {
                    task: item.id,
                    run,
                    program: "shell".into(),
                };
                vec![]
            }
            Some(run) if Some(run) != steps.live_run => {
                self.open_take_over(item.id, run, "shell".into())
            }
            _ if steps.live_run.is_some() => {
                self.say(Tone::Refused, STILL_BUILDING);
                vec![]
            }
            _ => {
                self.say(
                    Tone::Refused,
                    "This task has no finished build for a shell yet.",
                );
                vec![]
            }
        }
    }

    /// Jump directly into a live agent PTY for `(task, run, provider)` from `L` Live Fleet (`i`).
    pub(crate) fn jump_to_live_agent_pty(
        &mut self,
        task: String,
        run: i64,
        provider: &str,
    ) -> Vec<Effect> {
        let program = match provider.trim().to_ascii_lowercase().as_str() {
            "codex" => "codex",
            "gemini" | "neon" | "antigravity" => "antigravity",
            _ => "claude",
        }
        .to_string();
        if run > 0 && !task.is_empty() {
            self.tab = Tab::Terminal;
            self.focus = Focus::Detail;
            self.confirmed.insert((task.clone(), run, program.clone()));
            return self.open_take_over(task, run, program);
        }
        self.take_over_agent()
    }

    /// `i`: open an interactive agent session (`claude` or `codex`, matching the task's builder) on an isolated copy
    /// of this task's build, pre-loaded with the task goal and latest build status. Works on finished, failed, and
    /// running builds alike.
    pub(super) fn take_over_agent(&mut self) -> Vec<Effect> {
        if let Some(thread_id) = self.thread_selected() {
            self.focus = Focus::Detail;
            let has_terminal = self
                .threads
                .view
                .as_ref()
                .filter(|v| v.id == thread_id)
                .and_then(|v| v.facts.as_ref())
                .and_then(|f| f.terminal.as_ref())
                .is_some_and(|t| t.available);
            if has_terminal {
                self.tab = Tab::Terminal;
                self.say(Tone::Said, "Attached to Direct Session terminal.");
            } else {
                self.say(
                    Tone::Said,
                    "No interactive PTY attached to this Direct Session — press s to send a message.",
                );
            }
            return vec![];
        }
        let Some(item) = self.selected_item().filter(|i| i.is_task).cloned() else {
            self.say(Tone::Refused, "Choose a task to open a live agent.");
            return vec![];
        };
        self.tab = Tab::Terminal;
        self.focus = Focus::Detail;
        if let Some(pane) = self.pane_here() {
            if pane.program != "shell" || self.remote_badge.is_some() {
                match pane.link {
                    Link::Live => {
                        if pane.is_observer {
                            let active_controller = pane.controller.clone();
                            let armed = pane.takeover_armed;
                            let id = pane.id.clone();
                            if let Some(who) = active_controller.filter(|_| !armed) {
                                if let Some(p) = self.term.as_mut() {
                                    p.takeover_armed = true;
                                }
                                self.say(
                                    Tone::Said,
                                    format!(
                                        "Observing · {who} controlling — press i again to confirm takeover."
                                    ),
                                );
                                return vec![];
                            }
                            if let Some(p) = self.term.as_mut() {
                                p.takeover_armed = false;
                            }
                            self.mode = Mode::TakeOver;
                            self.say(Tone::Said, TYPING);
                            return id
                                .map(|id| Effect::TermSend {
                                    id,
                                    send: TermSend::TakeControl,
                                })
                                .into_iter()
                                .collect();
                        }
                        self.mode = Mode::TakeOver;
                        self.say(Tone::Said, TYPING);
                        return vec![];
                    }
                    Link::Opening | Link::Attaching => {
                        self.shell_opening();
                        return vec![];
                    }
                    Link::Ended { .. } | Link::Closed(_) => {}
                }
            }
        }
        if self.remote_badge.is_some() {
            let run = self
                .steps
                .as_ref()
                .and_then(|s| shell_run_of(s).or(s.live_run))
                .unwrap_or(0);
            let program = self
                .steps
                .as_ref()
                .map(default_agent_program)
                .unwrap_or("claude")
                .to_string();
            return self.open_take_over(item.id, run, program);
        }
        let Some(steps) = self.steps.as_ref() else {
            self.take_over_wanted = Some((item.id.clone(), true));
            self.say(Tone::Said, "Reading this task…");
            return vec![];
        };
        self.take_over_wanted = None;
        if let Some(why) = shell_refusal_of(steps) {
            self.say(Tone::Refused, why);
            return vec![];
        }
        let Some(run) = shell_run_of(steps).or(steps.live_run) else {
            self.say(
                Tone::Refused,
                "This task has no build to open a live agent on yet.",
            );
            return vec![];
        };
        let program = default_agent_program(steps).to_string();
        if !self
            .confirmed
            .contains(&(item.id.clone(), run, program.clone()))
        {
            self.status = None;
            self.mode = Mode::ConfirmTakeOver {
                task: item.id,
                run,
                program,
            };
            return vec![];
        }
        self.open_take_over(item.id, run, program)
    }

    /// Open (or reattach to) the console's terminal on that build: a person's yes to it was given (ConfirmTakeOver).
    pub(super) fn open_take_over(
        &mut self,
        task: String,
        run: i64,
        program: String,
    ) -> Vec<Effect> {
        let mut fx = self.drop_term();
        let label = crate::term::program_label(&program);
        self.term = Some(Pane::opening_program(task.clone(), run, program.clone()));
        self.tab = Tab::Terminal;
        self.focus = Focus::Detail;
        self.narrow_list = false;
        let words = format!("Opening {label} on {}…", self.attempt_words(run));
        self.status = Some((Tone::Said, words));
        fx.push(Effect::TermOpen { task, run, program });
        fx
    }

    pub(super) fn term_opened(
        &mut self,
        task: String,
        run: i64,
        result: Result<(String, String, TermLink), ApiError>,
    ) -> Vec<Effect> {
        let wanted = self
            .term
            .as_ref()
            .is_some_and(|p| p.task == task && p.run == run && p.link == Link::Opening);
        match result {
            Ok((id, branch, _link)) if wanted => {
                if let Some(pane) = self.term.as_mut() {
                    pane.attached(id);
                    pane.branch = clean(&branch);
                }
                // An agent's own sign-in or install, or a build shell the person is still looking at: typing starts once
                // the terminal's hello makes it live (term_event), never while it attaches.
                let agent = task.starts_with("agent:") && self.agents_screen.is_some();
                if matches!(self.mode, Mode::Normal)
                    && (agent
                        || (self.effective_focus() == Focus::Detail
                            && self.tab == Tab::Terminal
                            && self.pane_here().is_some()))
                {
                    self.shell_opening();
                }
                vec![]
            }
            // Opened for a pane no longer wanted (another task, another build): let go of it.
            Ok((id, _, _)) => vec![Effect::TermDetach(id)],
            // Couldn't open: the pane says why and draws no terminal window (view.rs: a window only while a shell is
            // attached), and while it is on screen keys never fall through to the workbench (normal_key's gate).
            Err(e) if wanted => {
                let words = e.to_string();
                if let Some(agent) = task.strip_prefix("agent:") {
                    self.term = None;
                    if let Some(screen) = self.agents_screen.as_mut() {
                        if let Some((_, kind)) = screen.pane.take() {
                            let label = if kind == "install" {
                                "Install"
                            } else {
                                "Sign-in"
                            };
                            screen.outcome = Some((
                                agent.to_string(),
                                format!("{label} terminal could not open. {}", clean(&words)),
                            ));
                        }
                    }
                } else if let Some(pane) = self.term.as_mut() {
                    pane.link = Link::Closed(clean(&words));
                }
                if matches!(self.mode, Mode::TakeOver | Mode::ShellOpening) {
                    self.mode = Mode::Normal;
                }
                self.shell_gone();
                if matches!(e, ApiError::SessionEnded) {
                    return self.failed(e);
                }
                self.say(Tone::Refused, words);
                vec![]
            }
            Err(_) => vec![],
        }
    }

    pub(super) fn term_event(&mut self, id: String, event: TermEvent) -> Vec<Effect> {
        let Some(pane) = self
            .term
            .as_mut()
            .filter(|p| p.id.as_deref() == Some(id.as_str()))
        else {
            return vec![];
        };
        let mut back = false;
        let mut said: Option<(Tone, String)> = None;
        let mut detach: Option<String> = None;
        let mut agent_ended: Option<(Option<i64>, Option<i64>)> = None;
        match event {
            TermEvent::Output(chunk) => {
                pane.input_full = false;
                if !pane.take(chunk) {
                    // Never dropped silently: the socket is let go of, and the pane says why.
                    back = true;
                    said = Some((Tone::Refused, crate::term::TOO_MUCH.into()));
                    detach = Some(id.clone());
                }
            }
            TermEvent::Hello { cols, rows, ended } => {
                pane.hello(cols, rows, ended);
                if ended {
                    back = true;
                }
            }
            TermEvent::Control {
                is_controller,
                controller,
                viewers,
                ..
            } => {
                pane.is_observer = !is_controller;
                pane.controller = controller.clone();
                pane.observer_count = viewers.len().saturating_sub(1);
                pane.takeover_armed = false;
                if !is_controller {
                    back = true;
                    let who = controller
                        .as_deref()
                        .map(|name| format!("{name} controlling"))
                        .unwrap_or_else(|| "idle".into());
                    said = Some((
                        Tone::Said,
                        format!("Observing ({who}) · press i to take control."),
                    ));
                } else if pane.observer_count > 0 {
                    said = Some((
                        Tone::Said,
                        format!(
                            "Controlling Live Terminal · {} observing (: release control).",
                            pane.observer_count
                        ),
                    ));
                }
            }
            TermEvent::Exit { code, signal } => {
                pane.link = Link::Ended { code, signal };
                back = true;
                if pane.task.starts_with("agent:") {
                    // An agent's own sign-in or install ended: nothing of it is kept (its pane goes), and this
                    // computer's agents are looked for again. How it ended stays on the screen.
                    agent_ended = Some((code, signal));
                    pane.forget();
                    detach = pane.id.clone();
                } else {
                    said = Some((
                        Tone::Said,
                        "The terminal's program ended. Press t to open a new terminal.".into(),
                    ));
                }
            }
            TermEvent::InputFull => {
                pane.input_full = true;
                said = Some((
                    Tone::Said,
                    "The program isn't reading input right now; what you type waits until it does."
                        .into(),
                ));
            }
            TermEvent::Closed { code } => {
                if !matches!(pane.link, Link::Ended { .. }) {
                    let words = match code {
                        Some(4401) => "This terminal is no longer yours to type in (signed out, or someone else joined this Toolroll).",
                        Some(4008) => crate::term::TOO_MUCH,
                        Some(1008) => "Typing went faster than the terminal reads. Press t to attach again.",
                        Some(4429) => "This terminal is open in too many places. Close one, then press t.",
                        _ => "The terminal's connection closed. It keeps running in Toolroll — press t to attach again.",
                    };
                    pane.link = Link::Closed(words.into());
                    said = Some((Tone::Refused, words.into()));
                }
                back = true;
            }
        }
        if back && self.mode == Mode::TakeOver {
            self.mode = Mode::Normal;
        }
        let live = pane.live();
        let agent = pane.task.starts_with("agent:");
        let mut fx: Vec<Effect> = vec![];
        if self.mode == Mode::ShellOpening {
            if live {
                // Live: typing starts now, and what was typed while it opened goes to it, in order.
                self.mode = Mode::TakeOver;
                self.shell_opening_since = None;
                self.say(Tone::Said, if agent { TYPING_AGENT } else { TYPING });
                let typed = std::mem::take(&mut self.shell_typed);
                if !typed.is_empty() {
                    fx.extend(self.term_input(typed));
                }
            } else if back {
                // Gone before it was live: back, and nothing typed is sent anywhere.
                self.mode = Mode::Normal;
                self.shell_gone();
                if said.is_none() {
                    said = Some((Tone::Refused, SHELL_NOT_OPEN.into()));
                }
            }
        }
        if let Some((tone, words)) = said {
            self.say(tone, words);
        }
        fx.extend(detach.map(Effect::TermDetach));
        if let Some((code, signal)) = agent_ended {
            self.term = None;
            fx.extend(crate::agents::check_again(self));
            crate::agents::ended(self, code, signal);
        }
        fx
    }

    /// Bytes for the terminal the pane shows (only while live).
    pub(super) fn term_input(&mut self, bytes: Vec<u8>) -> Vec<Effect> {
        // Only to a terminal on screen now (the last frame drew it).
        let Some(pane) = self.term.as_mut().filter(|p| p.live() && p.drawn) else {
            return vec![];
        };
        let (Some(id), Ok(text)) = (pane.id.clone(), String::from_utf8(bytes)) else {
            return vec![];
        };
        // Typing shows the live screen again.
        if pane.scroll > 0 {
            pane.scroll_by(-(pane.scroll as i64));
        }
        vec![Effect::TermSend {
            id,
            send: TermSend::Input(text),
        }]
    }

    /// Typing waits for the build shell: what is typed meanwhile is kept for it.
    pub(super) fn shell_opening(&mut self) {
        if self.mode != Mode::ShellOpening {
            self.shell_typed.clear();
            self.shell_opening_since = Some(std::time::Instant::now());
        }
        self.mode = Mode::ShellOpening;
        self.say(Tone::Said, SHELL_OPENING);
    }

    /// The build shell opening was left or lost: what was typed for it goes, sent nowhere.
    pub(super) fn shell_gone(&mut self) {
        self.shell_typed.clear();
        self.shell_opening_since = None;
    }

    /// Keep what was typed for the opening shell, bounded as a paste is; past the bound, nothing more is kept, said.
    pub(super) fn keep_typed(&mut self, bytes: Vec<u8>) {
        if self.shell_typed.len() + bytes.len() > crate::term::PASTE_MAX_BYTES {
            self.say(
                Tone::Refused,
                "That's more than the build shell takes while it opens; the rest wasn't kept.",
            );
            return;
        }
        self.shell_typed.extend(bytes);
    }

    /// A key while the build shell opens: Esc or Ctrl-] goes back (nothing sent); every other key is kept for the shell,
    /// never a workbench key.
    pub(super) fn shell_opening_key(&mut self, key: KeyEvent) -> Vec<Effect> {
        if key.code == KeyCode::Esc || crate::term::is_back_key(&key) {
            self.mode = Mode::Normal;
            self.shell_gone();
            self.say(Tone::Said, SHELL_LEFT);
            return vec![];
        }
        if let Some(bytes) = self.term.as_ref().and_then(|p| p.key_bytes(key)) {
            self.keep_typed(bytes);
        }
        vec![]
    }

    /// A key while typing in the terminal: Ctrl-] goes back; every other key is the terminal's.
    pub(super) fn take_over_key(&mut self, key: KeyEvent) -> Vec<Effect> {
        if crate::term::is_back_key(&key) {
            self.mode = Mode::Normal;
            self.say(Tone::Said, BACK);
            return vec![];
        }
        let Some(pane) = self.term.as_ref().filter(|p| p.live()) else {
            self.mode = Mode::Normal;
            return vec![];
        };
        if !pane.drawn {
            self.mode = Mode::Normal;
            self.say(Tone::Said, OFF_SCREEN);
            return vec![];
        }
        match pane.key_bytes(key) {
            Some(bytes) => self.term_input(bytes),
            None => vec![],
        }
    }

    /// The mouse over the terminal: to the program when it asked for the mouse (while typing), else the wheel scrolls
    /// the scrollback here; a click in the pane starts typing; a click outside it while typing goes back first.
    pub(super) fn terminal_mouse(&mut self, ev: &MouseEvent) -> Option<Vec<Effect>> {
        if self.tab != Tab::Terminal {
            return None;
        }
        let pane = self.term.as_mut()?;
        let a = pane.area;
        let inside = pane.drawn
            && ev.column >= a.x
            && ev.row >= a.y
            && ev.column < a.x + a.width
            && ev.row < a.y + a.height;
        if !inside {
            if self.mode == Mode::TakeOver && matches!(ev.kind, MouseEventKind::Down(_)) {
                self.mode = Mode::Normal;
                self.say(Tone::Said, BACK);
            }
            return None;
        }
        if self.mode == Mode::TakeOver {
            if let Some(bytes) = pane.mouse_bytes(ev) {
                return Some(self.term_input(bytes));
            }
        }
        match ev.kind {
            MouseEventKind::ScrollUp => pane.scroll_by(3),
            MouseEventKind::ScrollDown => pane.scroll_by(-3),
            MouseEventKind::Down(MouseButton::Left) if self.mode == Mode::Normal && pane.live() => {
                self.focus = Focus::Detail;
                self.mode = Mode::TakeOver;
                self.say(Tone::Said, TYPING);
            }
            _ => {}
        }
        Some(vec![])
    }

    /// After a frame: the pane's new size for its terminal, when it changed (resizing follows the pane).
    pub fn term_resize(&mut self) -> Option<Effect> {
        let pane = self.term.as_mut()?;
        let id = pane.id.clone()?;
        let (cols, rows) = pane.wanted_size()?;
        Some(Effect::TermSend {
            id,
            send: TermSend::Resize { cols, rows },
        })
    }
}
