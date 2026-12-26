use super::*;

impl App {
    /// ways keep the same pins and confirms.
    pub fn run_action(&mut self, action: Action) -> Vec<Effect> {
        let item = self.selected_item().cloned();
        let focus = self.effective_focus();
        let chat_here = self.chat_focused();
        let diff_here = !chat_here && self.tab == Tab::Diff;
        // (An agent's sign-in pane is never the Terminal tab's, and never copied.)
        let terminal_here = !chat_here
            && self.tab == Tab::Terminal
            && self.term.as_ref().is_some_and(|p| !p.sensitive);
        match action {
            Action::LeadChat => {
                if chat_here && !self.chat_split_active() {
                    // Already focused on Lead chat (not docked): toggle back to the selected task panel.
                    self.chat_open = false;
                    self.focus = Focus::Detail;
                    vec![]
                } else {
                    self.open_lead_chat()
                }
            }
            Action::SwitchLead => crate::chat_providers::open_providers(self),
            Action::DockChat => self.toggle_dock_chat(),
            Action::HandoffAgent => crate::handoff::open(self),
            Action::MoveDown | Action::MoveUp if chat_here => {
                if action == Action::MoveDown {
                    self.chat.scroll_down(1);
                } else {
                    self.chat.scroll_up(1);
                }
                vec![]
            }
            Action::ScrollUp | Action::ScrollDown if chat_here => {
                let page = self.chat.view_height.saturating_sub(2).max(6);
                if action == Action::ScrollUp {
                    self.chat.scroll_up(page);
                } else {
                    self.chat.scroll_down(page);
                }
                vec![]
            }
            Action::Follow if chat_here => {
                self.chat.follow_end();
                vec![]
            }
            Action::Open if chat_here => {
                if let Some(hit) = self.chat.current_hit().cloned() {
                    self.activate_chat_hit(hit)
                } else {
                    self.mode = Mode::ChatCompose(self.chat.draft.clone());
                    vec![]
                }
            }
            Action::Steer if chat_here => {
                self.mode = Mode::ChatCompose(self.chat.draft.clone());
                vec![]
            }
            Action::Stop if chat_here => {
                if let Some(crate::chat::ChatHit::ConfirmProposal(id)) =
                    self.chat.current_hit().cloned()
                {
                    if self.chat.find_proposal(id).is_some_and(|c| c.dismissable) {
                        return self.activate_chat_hit(crate::chat::ChatHit::DismissProposal(id));
                    }
                }
                self.say(
                    Tone::Said,
                    "Select a dismissable proposal card with [ / ] first.",
                );
                vec![]
            }
            Action::NextTab if chat_here => {
                self.chat.select_next_hit();
                vec![]
            }
            Action::PreviousTab if chat_here => {
                self.chat.select_prev_hit();
                vec![]
            }
            Action::MoveDown | Action::MoveUp
                if focus == Focus::Detail
                    && !chat_here
                    && self.tab == Tab::Steps
                    && self.thread_selected().is_none() =>
            {
                self.move_step(action == Action::MoveDown);
                vec![]
            }
            Action::Open
                if focus == Focus::Detail
                    && !chat_here
                    && self.tab == Tab::Steps
                    && self.thread_selected().is_none() =>
            {
                let Some(steps) = self.steps_here() else {
                    return vec![];
                };
                let cards = || steps.cards.iter().flatten().filter(|c| c.in_chain);
                let card = cards()
                    .find(|c| Some(&c.key) == self.step_nav.selected.as_ref())
                    .or_else(|| cards().find(|c| c.state == "current"))
                    .or_else(|| cards().next());
                let link = card.map(|c| StepLink::new(steps, c));
                link.map_or_else(Vec::new, |link| self.open_step(&link))
            }
            Action::MoveDown => {
                if focus == Focus::Detail {
                    if diff_here {
                        self.move_cursor(1);
                    } else if terminal_here {
                        if let Some(pane) = self.term.as_mut() {
                            pane.scroll_by(-1);
                        }
                    } else {
                        self.scroll_by(-1);
                    }
                    vec![]
                } else {
                    if !self.chat_split_active() {
                        self.chat_open = false;
                    }
                    self.select(self.selected + 1)
                }
            }
            Action::MoveUp => {
                if focus == Focus::Detail {
                    if diff_here {
                        self.move_cursor(-1);
                    } else if terminal_here {
                        if let Some(pane) = self.term.as_mut() {
                            pane.scroll_by(1);
                        }
                    } else {
                        self.scroll_by(1);
                    }
                    vec![]
                } else {
                    if !self.chat_split_active() {
                        self.chat_open = false;
                    }
                    self.select(self.selected.saturating_sub(1))
                }
            }
            Action::FocusList => {
                self.zoom = false;
                if self.narrow {
                    self.narrow_list = true;
                } else if self.list_state == crate::viewstate::ListState::Hidden {
                    self.list_state = crate::viewstate::ListState::Full;
                }
                self.focus = Focus::List;
                self.status = None;
                vec![]
            }
            Action::FocusDetail => {
                if self.narrow {
                    self.narrow_list = false;
                }
                self.focus = Focus::Detail;
                self.status = None;
                vec![]
            }
            // A Direct Chat waiting for an answer opens where it is answered.
            Action::Open if crate::direct::chat_of(item.as_ref()).is_some() => {
                let chat = crate::direct::chat_of(item.as_ref()).unwrap_or_default();
                crate::direct::open(self, chat)
            }
            // Narrow, the list showing: Enter opens the selected task's panel and focuses it.
            Action::Open if self.narrow && self.narrow_list => {
                self.narrow_list = false;
                self.focus = Focus::Detail;
                self.status = None;
                vec![]
            }
            Action::Open => {
                // On a hidden-lines marker in Diff (when focused): show them.
                if focus == Focus::Detail
                    && diff_here
                    && matches!(self.rows.get(self.diff_cursor), Some(Row::Gap { .. }))
                {
                    return self.expand(true);
                }
                // Open: the tab that answers what it asks, and move focus into the task panel.
                if !self.chat_split_active() {
                    self.chat_open = false;
                } else {
                    self.chat_focus = crate::chat::ChatFocus::Peek;
                }
                self.focus = Focus::Detail;
                let tab = match item
                    .as_ref()
                    .and_then(|i| i.need.as_ref())
                    .and_then(|n| n.ask.as_deref())
                {
                    Some("review") => Tab::Diff,
                    _ => Tab::Live,
                };
                self.set_tab(tab)
            }
            Action::NextTab => self
                .set_tab(Tab::ALL[(Tab::ALL.iter().position(|t| *t == self.tab).unwrap() + 1) % 4]),
            Action::PreviousTab => self
                .set_tab(Tab::ALL[(Tab::ALL.iter().position(|t| *t == self.tab).unwrap() + 3) % 4]),
            // On a thread, `s` is Reply (its next message); the palette's "Reply to the thread" is the same.
            Action::Steer | Action::ThreadReply if self.thread_selected().is_some() => {
                crate::thread::open_reply(self)
            }
            Action::ThreadReply => {
                self.say(Tone::Refused, crate::thread::NO_THREAD_SELECTED);
                vec![]
            }
            Action::Steer => match self.live_run() {
                Some(_) => {
                    self.mode = Mode::Steer(String::new());
                    vec![]
                }
                None => {
                    self.say(
                        Tone::Refused,
                        "Nothing is building on this task, so there's no agent to steer.",
                    );
                    vec![]
                }
            },
            // p asks for a plan on a task filed without one when nothing builds (the task page's "plan first").
            Action::Pause if self.live_run().is_none() && self.plan_pins().is_some() => {
                let (task, version, source) = self.plan_pins().unwrap();
                self.status = None;
                self.mode = Mode::ConfirmPlan {
                    task,
                    version,
                    source,
                };
                vec![]
            }
            Action::Pause => self.pause(item.as_ref()),
            // On a thread, `a` is Ship (its terms first), and `r` sends an armed Ship back with a note.
            Action::Accept | Action::ThreadShip if self.thread_selected().is_some() => {
                crate::thread::ask_ship(self)
            }
            Action::SendBack if self.thread_selected().is_some() => {
                if crate::thread::shipping(self) {
                    crate::thread::open_send_back(self)
                } else {
                    let ended = self
                        .thread_selected()
                        .is_some_and(|id| self.threads.rows.iter().any(|t| t.id == id && t.ended));
                    self.say(
                        Tone::Refused,
                        if ended {
                            "Nothing of this thread is shipping to send back, and it has ended. T starts a new thread."
                        } else {
                            "Nothing of this thread is shipping to send back. s replies to it."
                        },
                    );
                    vec![]
                }
            }
            // On a thread, `S` saves its committed work as a branch in the project (no pull request, no merge).
            Action::ThreadSave if self.thread_selected().is_some() => {
                crate::thread::save_branch(self)
            }
            Action::ThreadShip | Action::ThreadSave => {
                self.say(Tone::Refused, crate::thread::NO_THREAD_SELECTED);
                vec![]
            }
            // On a thread, `x` stops its agent's turn (the thread stays open) and `X` ends the thread (final).
            Action::Stop | Action::ThreadStop if self.thread_selected().is_some() => {
                crate::thread::ask_act(self, crate::thread::ThreadAct::Stop)
            }
            Action::CancelTask | Action::ThreadEnd if self.thread_selected().is_some() => {
                crate::thread::ask_act(self, crate::thread::ThreadAct::End)
            }
            Action::ThreadStop | Action::ThreadEnd => {
                self.say(Tone::Refused, crate::thread::NO_THREAD_SELECTED);
                vec![]
            }
            Action::Stop => match self.live_run() {
                Some(run) => {
                    self.mode = Mode::ConfirmStop(run);
                    vec![]
                }
                // Stopped retrying already: x resumes it (asked first).
                None if self.held_here().is_some() => self.run_action(Action::Resume),
                // Waiting to try again, or queued: stop retrying (it stays; nothing more runs).
                None if self.queued_here() => {
                    let task = item.as_ref().map(|i| i.id.clone()).unwrap_or_default();
                    let version = self.version_here().unwrap_or_else(|| task.clone());
                    let retrying = self.retrying_here();
                    self.status = None;
                    self.mode = Mode::ConfirmHold {
                        task,
                        version,
                        retrying,
                    };
                    vec![]
                }
                None => {
                    self.say(
                        Tone::Refused,
                        "Nothing is building or waiting on this task to stop.",
                    );
                    vec![]
                }
            },
            Action::Resume => match (item.as_ref(), self.held_here().map(|h| h.id)) {
                (Some(i), Some(held)) => {
                    self.status = None;
                    self.mode = Mode::ConfirmResume {
                        task: i.id.clone(),
                        version: self.version_here().unwrap_or_else(|| i.id.clone()),
                        hold: held,
                    };
                    vec![]
                }
                _ => {
                    self.say(Tone::Refused, "Nothing is on hold here to resume.");
                    vec![]
                }
            },
            Action::CancelTask => match self.cancel_pins() {
                Some((task, version, title, state, run)) => {
                    self.status = None;
                    self.mode = Mode::ConfirmCancel {
                        task,
                        version,
                        title,
                        state,
                        run,
                    };
                    vec![]
                }
                None => {
                    self.say(
                        Tone::Refused,
                        "Only a queued, running or failed task can be cancelled (open its steps first).",
                    );
                    vec![]
                }
            },
            Action::NewThread => {
                // Never a dead key: with threads off (and Direct Chats unavailable), it says so and where to turn them on.
                if self.threads.off && !self.threads.direct_chats_available {
                    self.say(Tone::Refused, crate::thread::THREADS_OFF);
                    return vec![];
                }
                self.threads.refresh_agent_picker(self.agents.as_ref());
                self.threads.agent_picker.explicit = self.threads.direct_chats_available;
                // A first message a setup step sent back, in this same project: back in the box, to send again.
                let draft = match self.thread_draft.take() {
                    Some((project, text)) if project == self.project => text,
                    _ => String::new(),
                };
                self.mode = Mode::NewThread(draft);
                let mut fx = vec![];
                if self.agents.is_none() && !self.fetching_agents {
                    self.fetching_agents = true;
                    fx.push(Effect::FetchAgents);
                }
                fx
            }
            // A plan waiting for this person's yes: `a` reads its terms (the approval card), then asks.
            Action::Accept if self.approval_waiting() => {
                match item.as_ref().filter(|i| i.is_task) {
                    Some(i) if self.remote_badge.is_some() => {
                        self.say(
                            Tone::Said,
                            "Approvals stay in the browser — pinging your phone with the approval link (or press w)…",
                        );
                        vec![Effect::PingApproval(i.id.clone())]
                    }
                    Some(i) => vec![Effect::FetchApproval(i.id.clone())],
                    None => vec![],
                }
            }
            Action::PingApproval => match item.as_ref().filter(|i| i.is_task) {
                Some(i) => {
                    self.say(Tone::Said, "Sending approval ping to your phone…");
                    vec![Effect::PingApproval(i.id.clone())]
                }
                None => vec![],
            },
            Action::HandoffLocal => match item.as_ref().filter(|i| i.is_task) {
                Some(i) => vec![Effect::HandoffLocal(i.id.clone())],
                None => vec![],
            },
            Action::SwitchWorkspace => {
                self.say(
                    Tone::Said,
                    "Switch workspaces with `toolroll connect --list` and `toolroll --remote --profile <name>`.",
                );
                vec![]
            }
            Action::ReleaseTerminal => {
                if let Some(id) = self
                    .pane_here()
                    .filter(|p| p.link == Link::Live && !p.is_observer)
                    .and_then(|p| p.id.clone())
                {
                    if self.mode == Mode::TakeOver {
                        self.mode = Mode::Normal;
                    }
                    self.say(Tone::Said, "Released Live Terminal control.");
                    vec![Effect::TermSend {
                        id,
                        send: TermSend::ReleaseControl,
                    }]
                } else {
                    vec![]
                }
            }
            Action::Accept => {
                let Some(pin) = self.pin_review() else {
                    return vec![];
                };
                // Accept is a yes to the changes on screen: with no diff of this build shown, show it first.
                if self
                    .diff
                    .as_ref()
                    .is_none_or(|d| d.run != Some(pin.run) || d.task != pin.task)
                {
                    self.say(Tone::Said, SHOW_CHANGES_FIRST);
                    self.tab = Tab::Diff;
                    self.focus = Focus::Detail;
                    return vec![self.ask_diff(pin.task)];
                }
                if let Err(why) = self.diff_agrees(&pin) {
                    self.say(Tone::Refused, why);
                    return vec![];
                }
                self.status = None;
                self.accept_attach = false;
                self.accept_reason.clear();
                self.confirm_scroll = 0;
                self.batch_shown = false;
                self.mode = Mode::ConfirmAccept(pin);
                vec![]
            }
            // A plan stopped on its checks: r (and the palette's Retry) is Plan again, the way on.
            Action::SendBack | Action::Retry
                if !self.review_waiting() && self.plan_again_pins().is_some() =>
            {
                let (task, version, incident, source) = self.plan_again_pins().unwrap();
                self.status = None;
                self.mode = Mode::ConfirmPlanAgain {
                    task,
                    version,
                    incident,
                    source,
                };
                vec![]
            }
            Action::SendBack if !self.review_waiting() && self.retry_pins().is_some() => {
                self.run_action(Action::Retry)
            }
            // Accepted work behind main: Send back builds it again with main merged in, the feedback prefilled as the
            // task page prefills it.
            Action::SendBack if !self.review_waiting() && self.behind_main_pin().is_some() => {
                let (pin, note) = self.behind_main_pin().unwrap();
                self.status = None;
                self.mode = Mode::SendBack(pin, note);
                vec![]
            }
            Action::Retry => match self.retry_pins() {
                Some((task, pins)) => {
                    self.status = None;
                    self.mode = Mode::ConfirmRetry {
                        version: self.version_here().unwrap_or_else(|| task.clone()),
                        task,
                        run: pins.run,
                        digest: pins.digest,
                    };
                    vec![]
                }
                None => {
                    self.say(Tone::Refused, "Only a failed task can be retried here.");
                    vec![]
                }
            },
            Action::SendBack => {
                if let Some(pin) = self.pin_review() {
                    // The notes kept for this result (if any) and words for the whole change, then the whole text to
                    // read to its end before anything is sent.
                    self.mode = Mode::SendBack(pin, String::new());
                }
                vec![]
            }
            Action::RunChecks => match self.run_checks_here() {
                // The task page's own Run checks (POST /r/<build>/checks): the console decides who may, exactly as there.
                Some((task, run, level)) => {
                    self.say(Tone::Said, "Asking for checks…");
                    self.act(
                        format!("/r/{run}/checks"),
                        vec![
                            ("level", level),
                            (
                                "return",
                                format!("/t/{}", toolroll_api::client::encode(&task)),
                            ),
                        ],
                        "Checks asked for: they run again on its exact commit.".into(),
                    )
                }
                None => {
                    self.say(
                        Tone::Refused,
                        "Nothing to run: its checks haven't failed, aren't out of date and were read.",
                    );
                    vec![]
                }
            },
            Action::Land => match self.land_here() {
                // Already on its branch: a plain fact, never a refusal (its step cards say where it landed).
                Some(_) if self.landed_here().is_some() => {
                    let words = self.landed_here().unwrap_or_default();
                    self.say(Tone::Said, &words);
                    vec![]
                }
                Some(task) => {
                    self.say(Tone::Said, "Reading what lands…");
                    self.act(
                        format!("/t/{}/land", toolroll_api::client::encode(&task)),
                        vec![],
                        String::new(),
                    )
                }
                None => {
                    self.say(Tone::Refused, "Only finished work can land.");
                    vec![]
                }
            },
            Action::NewTask => self.open_new_task(),
            Action::TakeOver => self.take_over(),
            Action::TakeOverAgent => self.take_over_agent(),
            Action::Browser => {
                self.say(Tone::Said, "Opening Toolroll in your browser…");
                vec![Effect::OpenBrowser]
            }
            Action::Help => {
                self.mode = Mode::Help;
                vec![]
            }
            Action::Quit => self.quit(),
            Action::Palette => {
                self.mode = Mode::Palette(crate::palette::Palette::default());
                vec![]
            }
            Action::NextNeedsYou => self.jump_to_waiting(WaitingJump::Next),
            Action::PreviousNeedsYou => self.jump_to_waiting(WaitingJump::Previous),
            Action::JumpBack => self.jump_back(),
            Action::Goto => crate::goto::open(self),
            Action::Search
                if focus == Focus::List
                    && !self.all_items.is_empty()
                    && !(self.tab == Tab::Terminal
                        && self
                            .term
                            .as_ref()
                            .is_some_and(|p| p.sensitive || p.task.starts_with("agent:"))) =>
            {
                self.mode = Mode::ListFilter(self.list_query.clone());
                vec![]
            }
            Action::Search => match crate::search::pane_text(self) {
                Some(_) => {
                    self.mode = Mode::Search(crate::search::Search {
                        query: String::new(),
                        typing: true,
                        at: 0,
                        count: 0,
                    });
                    vec![]
                }
                None => {
                    self.say(Tone::Said, "Nothing to search here.");
                    vec![]
                }
            },
            // The whole text, not the drawn one: nothing cut to the pane's width, no key hints, no rules.
            Action::OpenInEditor => match crate::search::export_text(self) {
                Some((name, lines)) if !lines.is_empty() => {
                    let mut text = lines.join("\n");
                    text.push('\n');
                    self.say(Tone::Said, "Opening it in your editor…");
                    vec![Effect::OpenInEditor {
                        name: name.to_string(),
                        text,
                    }]
                }
                _ => {
                    self.say(Tone::Said, "Nothing here to open in an editor.");
                    vec![]
                }
            },
            Action::ListNarrower | Action::ListWider => {
                self.resize(if action == Action::ListWider { 1 } else { -1 });
                vec![]
            }
            Action::Equalize => {
                self.panes.ratio_x = 50;
                self.panes.ratio_y = 50;
                self.split = self.prefs.settings.list_width();
                self.say(Tone::Said, "Even splits, and the list at its usual width.");
                vec![]
            }
            // Narrow (one column): b swaps between the list and the selected task's panel, and says which is drawn.
            Action::ListCycle if self.narrow => {
                self.narrow_list = self.effective_focus() == Focus::Detail;
                self.zoom = false;
                self.say(
                    Tone::Said,
                    if self.narrow_list {
                        "The list: ⏎ opens the selected task."
                    } else {
                        "The task: b shows the list."
                    },
                );
                vec![]
            }
            // Zoomed: the list stays set aside until zoom ends, and says so (never "in full" over a panel).
            Action::ListCycle if self.zoom => {
                self.list_state = self.list_state.next();
                let state = match self.list_state {
                    crate::viewstate::ListState::Full => "in full",
                    crate::viewstate::ListState::Rail => "a slim rail",
                    crate::viewstate::ListState::Hidden => "hidden",
                };
                self.say(
                    Tone::Said,
                    format!("Zoomed: the list comes back {state} when you leave zoom (z)."),
                );
                vec![]
            }
            Action::ListCycle => {
                self.list_state = self.list_state.next();
                let words = match self.list_state {
                    crate::viewstate::ListState::Full => "The list, in full.",
                    crate::viewstate::ListState::Rail => {
                        "The list as a slim rail: b again hides it."
                    }
                    crate::viewstate::ListState::Hidden => "The list is hidden: b shows it again.",
                };
                self.say(Tone::Said, words);
                vec![]
            }
            Action::Zoom => {
                self.zoom = !self.zoom;
                self.say(
                    Tone::Said,
                    if self.zoom {
                        "Zoomed: this panel alone. z comes back."
                    } else {
                        "Back from zoom."
                    },
                );
                vec![]
            }
            Action::ListSide => {
                self.side = self.side.other();
                self.say(
                    Tone::Said,
                    format!("The list is on the {} now.", self.side.key()),
                );
                vec![]
            }
            Action::ScrollUp | Action::ScrollDown => {
                let up = action == Action::ScrollUp;
                if diff_here {
                    self.move_cursor(if up { -10 } else { 10 });
                } else if terminal_here {
                    let pane = self.term.as_mut().expect("terminal_here");
                    let page = i64::from(pane.area.height.max(2) - 1);
                    pane.scroll_by(if up { page } else { -page });
                } else {
                    self.scroll_by(if up { 10 } else { -10 });
                }
                vec![]
            }
            Action::Follow => {
                if diff_here {
                    self.diff_cursor = self.rows.len().saturating_sub(1);
                } else if terminal_here {
                    let pane = self.term.as_mut().expect("terminal_here");
                    pane.scroll_by(-(pane.scroll as i64));
                } else {
                    self.follow = true;
                    self.scroll = 0;
                    self.diff_scroll = 0;
                }
                vec![]
            }
            Action::Copy => {
                if diff_here {
                    return self.copy_hunk();
                }
                if terminal_here {
                    // The terminal's scrollback and screen, as text, into the real terminal's own scrollback (no
                    // clipboard escape is ever written).
                    let lines = self
                        .term
                        .as_mut()
                        .map(|p| p.text_lines())
                        .unwrap_or_default();
                    if lines.is_empty() {
                        self.say(Tone::Said, "Nothing in the terminal to copy yet.");
                        return vec![];
                    }
                    self.mode = Mode::Copied;
                    return vec![Effect::Scrollback(lines)];
                }
                self.say(
                    Tone::Said,
                    "Nothing to copy here: copy works on a hunk in Diff, or on the terminal.",
                );
                vec![]
            }
            Action::LiveFleet => crate::fleet::open(self),
            Action::DirectChats => crate::direct::open_list(self),
            Action::Layout => self.next_layout(),
            Action::NextPane | Action::PreviousPane if self.chat_split_active() => {
                self.focus = Focus::Detail;
                self.chat_focus = match self.chat_focus {
                    crate::chat::ChatFocus::Chat => crate::chat::ChatFocus::Peek,
                    crate::chat::ChatFocus::Peek => crate::chat::ChatFocus::Chat,
                };
                vec![]
            }
            Action::NextPane => self.move_focus(1),
            Action::PreviousPane => self.move_focus(-1),
            Action::LayoutFocused => self.set_layout(crate::panes::Layout::Focused),
            Action::LayoutSideBySide => self.set_layout(crate::panes::Layout::SideBySide),
            Action::LayoutGrid => self.set_layout(crate::panes::Layout::Grid),
            Action::WatchRunning => self.watch_running(),
            Action::FilterAll => self.set_filter(Filter::All),
            Action::FilterThisProject => self.set_filter(Filter::ThisProject),
            Action::FilterNeedsMe => self.set_filter(Filter::NeedsMe),
            Action::FilterToday => self.set_filter(Filter::Today),
            Action::FilterWorking => self.set_filter(Filter::Working),
            Action::FilterFailed => self.set_filter(Filter::Failed),
            Action::FilterDone => self.set_filter(Filter::Done),
            Action::FilterMine => self.set_filter(Filter::Mine),
            Action::FilterWaitingOnTeam => self.set_filter(Filter::WaitingOnTeam),
            Action::FilterUnassigned => self.set_filter(Filter::Unassigned),
            Action::NextTheme => {
                self.theme_changed = true;
                self.prefs.cycle_theme();
                self.line_cache = None;
                let name = self.prefs.theme.name.key();
                self.say(Tone::Said, format!("Theme: {name}, for this session."));
                vec![]
            }
            Action::Costs => {
                let s = &mut self.prefs.settings;
                s.show_costs = !s.show_costs;
                let words = if s.show_costs {
                    "Costs shown, for this session."
                } else {
                    "Costs hidden, for this session."
                };
                self.say(Tone::Said, words);
                vec![]
            }
            Action::KeyBar => {
                let s = &mut self.prefs.settings;
                s.key_bar = !s.key_bar;
                vec![]
            }
            Action::Settings => {
                self.mode = Mode::Settings;
                vec![]
            }
            Action::Directions => crate::directions::open(self),
            Action::Agents => crate::agents::open(self),
            Action::TaskBuilder => {
                if let Some(thread_id) = self.thread_selected() {
                    let target = self.direct_session_switcher_target(&thread_id, None);
                    return crate::chat_providers::open_model_switcher(self, target);
                }
                if self.chat_focused() {
                    return crate::chat_providers::open_model_switcher(
                        self,
                        crate::chat_providers::SwitcherTarget::Coordinator,
                    );
                }
                let Some(task) = self.builder_task() else {
                    self.say(
                        Tone::Refused,
                        "Select an idle task with a plan to change its builder.",
                    );
                    return vec![];
                };
                let root = self.steps_here().unwrap().task.root.clone();
                self.mode = Mode::TaskBuilder {
                    task: task.clone(),
                    form: None,
                    index: 0,
                };
                vec![Effect::FetchTaskBuilder { root, task }]
            }
            Action::Models => crate::agents::open_models(self),
            Action::LineDown => {
                self.move_cursor(1);
                vec![]
            }
            Action::LineUp => {
                self.move_cursor(-1);
                vec![]
            }
            Action::Top => {
                self.diff_cursor = 0;
                vec![]
            }
            Action::NextHunk => self.hunk_step(1),
            Action::PreviousHunk => self.hunk_step(-1),
            Action::NextFile => self.diff_step(1),
            Action::PreviousFile => self.diff_step(-1),
            Action::NextNote => self.note_step(true),
            Action::PreviousNote => self.note_step(false),
            // A thread's changes are read-only here: what to change goes to its agent as a reply.
            Action::Note | Action::RemoveNote if self.thread_selected().is_some() => {
                self.say(Tone::Refused, THREAD_DIFF_READ_ONLY);
                vec![]
            }
            Action::Note => self.start_note(),
            Action::RemoveNote => self.remove_note(),
            Action::MoreAbove => self.expand(true),
            Action::MoreBelow => self.expand(false),
            Action::SideBySide => {
                self.diff_split = !self.diff_split;
                if self.diff_split && self.diff_width > 0 && !self.split_on() {
                    self.say(
                        Tone::Said,
                        "Side by side needs a wider window, so the changes stay in one column.",
                    );
                }
                self.rerow();
                vec![]
            }
            Action::RoadmapDown
            | Action::RoadmapUp
            | Action::RoadmapOpen
            | Action::RoadmapSelect
            | Action::RoadmapStatus
            | Action::RoadmapPriority
            | Action::RoadmapLabel
            | Action::RoadmapCreate
            | Action::RoadmapPromote
            | Action::RoadmapFilter => {
                self.say(
                    Tone::Said,
                    "Roadmap in the terminal comes next; press w to open Roadmap in your browser.",
                );
                vec![]
            }
        }
    }

    /// `<` / `>`: with one panel, the list narrower or wider (2 columns a key); with panels side by side or in a grid,
    /// the focused panel narrower or wider (the split it shares moves). Kept per project (viewstate.rs).
    pub(super) fn resize(&mut self, by: i64) {
        use crate::panes::{Layout, RATIO_STEP};
        let split = self.panes.layout != Layout::Focused && !self.zoom;
        if split {
            // The focused panel's column: left (0, 2) grows by moving the split right.
            let left = self.panes.focus.is_multiple_of(2);
            let toward = if left == (by > 0) { 1 } else { -1 };
            let next = i64::from(self.panes.ratio_x) + toward * i64::from(RATIO_STEP);
            self.panes.ratio_x = next.clamp(20, 80) as u16;
            self.say(
                Tone::Said,
                format!("Split at {}%: = evens it.", self.panes.ratio_x),
            );
            return;
        }
        if self.narrow {
            self.say(
                Tone::Said,
                "The window is too narrow for the list beside a task: b shows the list.",
            );
            return;
        }
        if self.zoom {
            self.say(Tone::Said, "Zoomed: the list is set aside (z comes back).");
            return;
        }
        if self.list_state != crate::viewstate::ListState::Full {
            self.say(Tone::Said, "The list isn't shown in full: b shows it.");
            return;
        }
        // What the layout can give at this window size (view.rs): the width said is the width drawn.
        let body = self.areas.body.width;
        let (min, max) = if body == 0 {
            (crate::view::LIST_MIN, 120)
        } else {
            (crate::view::LIST_MIN, crate::view::list_width_max(body))
        };
        let now = if body == 0 {
            self.split.clamp(min, max)
        } else {
            crate::view::list_width_drawn(self.split, body)
        };
        if by > 0 && now >= max {
            self.split = now;
            self.say(
                Tone::Said,
                format!("The list can't get wider at this window size ({now} columns)."),
            );
            return;
        }
        if by < 0 && now <= min {
            self.split = now;
            self.say(
                Tone::Said,
                format!("The list can't get narrower ({now} columns)."),
            );
            return;
        }
        let next = (i64::from(now) + by * 2).clamp(i64::from(min), i64::from(max)) as u16;
        self.split = next;
        self.say(
            Tone::Said,
            format!("List {next} columns wide: = sets it back."),
        );
    }

    /// The rows the filter (and any live `/` list query) keeps.
    pub(super) fn filtered(&self) -> Vec<Item> {
        let name = self.project.as_deref().map(|p| {
            std::path::Path::new(p)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default()
        });
        let here = match (&name, &self.project) {
            (Some(n), Some(p)) => Some((n.as_str(), p.as_str())),
            _ => None,
        };
        let q = self.list_query.trim();
        self.all_items
            .iter()
            .filter(|i| {
                if !self.filter.keeps(i, here, &self.presence) {
                    return false;
                }
                if q.is_empty() {
                    return true;
                }
                let hay = format!(
                    "{} {} {} {}",
                    i.title,
                    i.word,
                    i.project.as_deref().unwrap_or(""),
                    i.detail
                );
                crate::palette::score(q, &hay).is_some()
            })
            .cloned()
            .collect()
    }

    /// Show only what a filter keeps (the selection kept when it still shows).
    pub fn set_filter(&mut self, filter: Filter) -> Vec<Effect> {
        if filter == Filter::ThisProject && self.project.is_none() {
            self.say(
                Tone::Refused,
                "This terminal wasn't started in a project, so there's no project to show.",
            );
            return vec![];
        }
        let before = self.selected_id();
        self.filter = filter;
        self.items = self.filtered();
        self.selected = before
            .as_ref()
            .and_then(|id| self.items.iter().position(|i| &i.id == id))
            .unwrap_or(0)
            .min(self.items.len().saturating_sub(1));
        let words = match self.filter.words() {
            None => "Showing everything.".to_string(),
            Some(w) => format!("Showing: {w}. The palette (:) changes it."),
        };
        self.say(Tone::Said, words);
        if self.selected_id() != before {
            return self.selection_changed();
        }
        vec![]
    }

    /// Select a task by id, showing everything first when the filter hides it.
    pub(super) fn show_task(&mut self, id: &str) -> Vec<Effect> {
        let previous = self.selected_id();
        if !self.items.iter().any(|i| i.id == id) && self.all_items.iter().any(|i| i.id == id) {
            self.filter = Filter::All;
            self.list_query.clear();
            self.items = self.filtered();
            self.say(Tone::Said, "Showing everything: the filter hid it.");
        }
        let Some(index) = self.items.iter().position(|i| i.id == id) else {
            self.say(Tone::Refused, "That task isn't listed any more.");
            return vec![];
        };
        self.selected = index;
        if previous.as_deref() == Some(id) {
            return vec![];
        }
        self.selection_changed()
    }

    /// `!`: the next thing waiting on you, oldest first, round and round (the filter set aside when it hides it).
    /// ' : back to where the newest jump left from. Pressed again right after (still on the place it landed), forward
    /// to where it came from: like vim's '', the two places swap. Places no longer listed are skipped.
    pub(super) fn jump_back(&mut self) -> Vec<Effect> {
        let here = self.selected_id();
        if let Some((from, landed)) = self.jump_forward.take() {
            if here.as_deref() == Some(landed.as_str())
                && self.all_items.iter().any(|i| i.id == from)
            {
                self.jumps.push(landed.clone());
                if self.jumps.len() > JUMPS_KEPT {
                    self.jumps.remove(0);
                }
                self.jump_forward = None;
                self.say(Tone::Said, "Forward again.");
                return self.show_task(&from);
            }
        }
        while let Some(id) = self.jumps.pop() {
            if Some(&id) == here.as_ref() || !self.all_items.iter().any(|i| i.id == id) {
                continue;
            }
            if let Some(here) = here {
                self.jump_forward = Some((here, id.clone()));
            }
            self.say(Tone::Said, "Back where you were.");
            return self.show_task(&id);
        }
        self.say(Tone::Said, "Nowhere to go back to: jump with ! first.");
        vec![]
    }

    pub(super) fn jump_to_waiting(&mut self, direction: WaitingJump) -> Vec<Effect> {
        let mut waiting: Vec<(usize, &Item)> = self
            .all_items
            .iter()
            .enumerate()
            .filter(|(_, i)| i.section == Section::NeedsYou)
            .collect();
        if waiting.is_empty() {
            self.say(Tone::Said, "Nothing needs you.");
            return vec![];
        }
        // Oldest first; ages Work doesn't say go last, in the list's order.
        waiting.sort_by_key(|(at, i)| (std::cmp::Reverse(age_secs(&i.age).unwrap_or(-1)), *at));
        let ids: Vec<String> = waiting.iter().map(|(_, i)| i.id.clone()).collect();
        let here = self.selected_id();
        let at = here
            .as_ref()
            .and_then(|id| ids.iter().position(|w| w == id));
        let next = match direction {
            WaitingJump::Oldest => 0,
            WaitingJump::Next => at.map_or(0, |i| (i + 1) % ids.len()),
            WaitingJump::Previous => at.unwrap_or(0).checked_sub(1).unwrap_or(ids.len() - 1),
        };
        // Where this jump left from, whatever it was (a needs-you task too): jump-back returns there. The list's
        // order stays.
        if let Some(here) = here.filter(|id| id != &ids[next]) {
            if self.jumps.last() != Some(&here) {
                self.jumps.push(here);
            }
            if self.jumps.len() > JUMPS_KEPT {
                self.jumps.remove(0);
            }
            self.jump_forward = None;
        }
        let id = ids[next].clone();
        let fx = self.show_task(&id);
        let words = format!("{} of {} waiting on you.", next + 1, ids.len());
        if !matches!(&self.status, Some((_, w)) if w.starts_with("Showing everything")) {
            self.say(Tone::Said, words);
        }
        fx
    }

    /// Where the last run left off, applied once the first work list is in: its layout, its tab, and its scroll
    /// position once that task's output (or changes) are read.
    pub(super) fn resume(&mut self, r: crate::state::Resume) -> Vec<Effect> {
        let mut fx = vec![];
        if r.layout != crate::panes::Layout::Focused {
            fx.extend(self.set_layout(r.layout));
            self.status = None;
        }
        let here = self.selected_id();
        if r.task.is_some() && here == r.task {
            let task = here.unwrap_or_default();
            if r.tab == Tab::Diff {
                self.restore_diff = Some((task, r.diff_file, r.scroll));
            } else if r.tab == Tab::Live && r.scroll > 0 {
                self.restore_scroll = Some((task, r.scroll));
            }
            self.tab = r.tab;
        }
        fx
    }

    /// The dialog open now, named so a frame can say it drew exactly this one: every mode but the few that only type,
    /// move or read (fail-closed: a dialog added later is gated until it is listed here). Its scroll and whether its end
    /// was seen are left out (they change as it is read); Accept's "notes go with it" is part of it.
    pub fn dialog_key(&self) -> Option<String> {
        match &self.mode {
            Mode::BuilderPassword { task, setup } => {
                Some(format!("BuilderPassword {task} {setup}"))
            }
            Mode::TaskBuilder { task, form, index } => {
                Some(format!("TaskBuilder {task} {form:?} {index}"))
            }
            Mode::Normal
            | Mode::Steer(_)
            | Mode::ChatCompose(_)
            | Mode::Note(..)
            | Mode::NewTask(..)
            | Mode::NewThread(_)
            | Mode::ThreadReply(..)
            | Mode::ThreadSendBack(..)
            | Mode::SendBack(..)
            | Mode::AcceptReason(..)
            | Mode::Palette(_)
            | Mode::Goto
            | Mode::Directions(_)
            | Mode::AgentHandoff(_)
            | Mode::ModelSwitcher(_)
            | Mode::PickModel(_)
            | Mode::Search(_)
            | Mode::ListFilter(_)
            | Mode::Help
            | Mode::Copied
            | Mode::ThreadNext(_)
            | Mode::CommandSheet { .. }
            | Mode::Sending(_)
            | Mode::Fatal(..)
            | Mode::TakeOver
            | Mode::ShellOpening => None,
            Mode::DirectChat => Some(crate::direct::drawn_key(&self.direct)),
            Mode::Build {
                title,
                preview,
                digest,
                terms,
                ..
            } => Some(format!("Build {title:?} {preview:?} {digest:?} {terms:?}")),
            Mode::SendReview {
                pin, typed, text, ..
            } => Some(format!("SendReview {pin:?} {typed:?} {text:?}")),
            Mode::ConfirmAccept(pin) => Some(format!(
                "ConfirmAccept {pin:?} {} {:?}",
                self.accept_attach, self.accept_reason
            )),
            Mode::ConfirmProposal(pin) => Some(format!(
                "ConfirmProposal {} {:?} {} {}",
                pin.id, pin.lines, pin.irreversible, pin.armed
            )),
            other => Some(format!("{other:?}")),
        }
    }

    /// This project's view as the view file keeps it (viewstate.rs): ids and our own words only.
    /// Mark `id`'s news seen, if it is a listed thread with news unseen; whether anything changed.
    pub(super) fn mark_thread_seen(&mut self, id: &str) -> bool {
        let Some(key) = self
            .threads
            .rows
            .iter()
            .find(|t| t.id == id)
            .map(crate::thread::news_key)
        else {
            return false;
        };
        if self.threads.seen.get(id) == Some(&key) {
            return false;
        }
        self.threads.seen.insert(id.to_string(), key);
        true
    }

    /// The thread rows placed again (their seen state moved), the selection kept on the same item.
    pub(super) fn rerow_threads(&mut self) {
        let before = self.selected_id();
        self.all_items.retain(|i| !i.thread);
        self.all_items.extend(self.threads.items());
        sort_sections(&mut self.all_items);
        self.recount_needs();
        self.items = self.filtered();
        self.selected = before
            .as_ref()
            .and_then(|id| self.items.iter().position(|i| &i.id == id))
            .unwrap_or(self.selected)
            .min(self.items.len().saturating_sub(1));
    }

    /// What waits on the person: Work's own count and every thread in Needs you, counted and jumped over as one list
    /// (the top bar, `!`, and the terminal's title agree).
    pub(super) fn recount_needs(&mut self) {
        let threads = self
            .all_items
            .iter()
            .filter(|i| i.thread && i.section == Section::NeedsYou)
            .count() as i64;
        self.needs_count = self.work_needs + threads;
    }

    pub fn view_now(&self) -> crate::viewstate::View {
        let default_side = self.prefs.settings.list_side;
        crate::viewstate::View {
            list_width: (self.split != self.prefs.settings.list_width()).then_some(self.split),
            list: self.list_state,
            side: (self.side != default_side).then_some(self.side),
            layout: self.panes.layout,
            ratio_x: self.panes.ratio_x,
            ratio_y: self.panes.ratio_y,
            tab: self.tab,
            task: self
                .selected_item()
                .map(|i| i.id.clone())
                .filter(|id| crate::state::safe_id(id)),
            // Only tasks still listed are kept (the file never grows with tasks gone).
            unread: self
                .unread
                .iter()
                .filter(|id| self.all_items.iter().any(|i| &i.id == *id) || !self.loaded)
                .cloned()
                .collect(),
            thread_seen: self
                .threads
                .seen
                .iter()
                .filter(|(id, _)| self.threads.rows.iter().any(|t| &t.id == *id) || !self.loaded)
                .map(|(id, k)| (id.clone(), k.clone()))
                .collect(),
        }
    }

    /// This project's remembered view, on launch: the list's width, state and side, the splits, and the unread marks
    /// at once; its layout, tab and task through the resume road once the work list is in.
    pub fn apply_view(&mut self, v: crate::viewstate::View) {
        if let Some(w) = v.list_width {
            self.split = w;
        }
        self.list_state = v.list;
        self.side = v.side.unwrap_or(self.prefs.settings.list_side);
        self.panes.ratio_x = v.ratio_x;
        self.panes.ratio_y = v.ratio_y;
        self.unread = v.unread.into_iter().collect();
        self.threads.seen = v.thread_seen.into_iter().collect();
        let mut r = self.restore.take().unwrap_or_default();
        r.layout = v.layout;
        r.tab = v.tab;
        if v.task.is_some() && r.task != v.task {
            r.task = v.task;
            r.scroll = 0;
            r.diff_file = 0;
        }
        self.restore = Some(r);
    }

    /// Where the person is now, as the state file keeps it (state.rs): ids and our own words only.
    pub fn resume_state(&self) -> crate::state::Resume {
        let task = self
            .selected_item()
            .map(|i| i.id.clone())
            .filter(|id| crate::state::safe_id(id));
        let scroll = match self.tab {
            Tab::Live if !self.follow => self.scroll,
            Tab::Diff => self.diff_cursor,
            _ => 0,
        };
        crate::state::Resume {
            task,
            tab: self.tab,
            scroll,
            diff_file: if self.tab == Tab::Diff {
                self.diff_index
            } else {
                0
            },
            filter: match &self.filter {
                Filter::Project(_) => Filter::All,
                f => f.clone(),
            },
            layout: self.panes.layout,
        }
    }

    pub(super) fn quit(&mut self) -> Vec<Effect> {
        if self.mode == Mode::DirectChat {
            crate::direct::close(self);
        }
        if self.owned && !matches!(self.mode, Mode::Fatal(..)) {
            self.mode = Mode::Quit;
            vec![]
        } else {
            vec![Effect::Exit(EXIT_LEAVE)]
        }
    }

    /// Scroll the right pane: positive is up (older). In Diff the cursor moves with the view.
    pub fn scroll_by(&mut self, lines: i64) {
        if self.tab == Tab::Steps && self.thread_selected().is_none() {
            self.step_nav.offset = self.step_nav.offset.saturating_add_signed(-lines as isize);
            self.step_nav.reveal = false;
            return;
        }
        if self.tab == Tab::Diff {
            let last = self.rows.len().saturating_sub(1) as i64;
            self.diff_scroll = (self.diff_scroll as i64 - lines).clamp(0, last.max(0)) as usize;
            self.diff_cursor = (self.diff_cursor as i64 - lines).clamp(0, last.max(0)) as usize;
            return;
        }
        let next = (self.scroll as i64 + lines).max(0) as usize;
        self.scroll = next;
        self.follow = next == 0;
    }

    pub(super) fn act(
        &mut self,
        path: String,
        fields: Vec<(&str, String)>,
        done: String,
    ) -> Vec<Effect> {
        vec![Effect::Act {
            path,
            fields: fields
                .into_iter()
                .map(|(k, v)| (k.to_string(), v))
                .collect(),
            done,
        }]
    }

    /// An act's path on the selected task: the version its steps read (a revision's own id), else the row's.
    pub(super) fn task_path(&self, verb: &str) -> Option<String> {
        self.version_here()
            .or_else(|| self.selected_id())
            .map(|id| format!("/t/{}/{verb}", toolroll_api::client::encode(&id)))
    }

    /// Plan again exactly as the dialog showed it (POST /t/<version>/plan `incident`, `source`, the task page's own Plan
    /// again; the console proves them again). Never the selection's task now: the pinned one.
    pub(super) fn plan_again(
        &mut self,
        task: String,
        version: String,
        incident: i64,
        source: String,
    ) -> Vec<Effect> {
        if self.plan_again_pins() != Some((task, version.clone(), incident, source.clone())) {
            self.say(Tone::Refused, TASK_CHANGED);
            return vec![];
        }
        self.act(
            format!("/t/{}/plan", toolroll_api::client::encode(&version)),
            vec![("incident", incident.to_string()), ("source", source)],
            "Planning again. You approve the plan before anything is built.".into(),
        )
    }

    /// Ask for a plan exactly as the dialog showed it (POST /t/<version>/plan `source`, the task page's "plan first").
    pub(super) fn ask_plan(
        &mut self,
        task: String,
        version: String,
        source: String,
    ) -> Vec<Effect> {
        if self.plan_pins() != Some((task, version.clone(), source.clone())) {
            self.say(Tone::Refused, TASK_CHANGED);
            return vec![];
        }
        self.act(
            format!("/t/{}/plan", toolroll_api::client::encode(&version)),
            vec![("source", source)],
            "Asked for a plan. You approve the plan before anything is built.".into(),
        )
    }

    pub(super) fn steer(&mut self, text: String) -> Vec<Effect> {
        let note = text.trim().to_string();
        let (Some(run), Some(path)) = (self.live_run(), self.task_path("steer")) else {
            self.say(Tone::Refused, "Nothing is building on this task any more.");
            return vec![];
        };
        if note.is_empty() {
            return vec![];
        }
        let key = self.token(24);
        self.act(
            path,
            vec![
                ("note", note),
                ("return", "task".into()),
                ("run", run.to_string()),
                ("key", key),
            ],
            format!("Note sent to {}.", self.attempt_words(run)),
        )
    }

    /// Pause or resume a specific run from the Fleet overview modal.
    pub(crate) fn pause_run(&mut self, task: &str, run: i64, resume: bool) -> Vec<Effect> {
        let request = self.token(24);
        let path = format!("/t/{}/pause", toolroll_api::client::encode(task));
        let mut fields = vec![
            ("run", run.to_string()),
            ("request", request),
            ("return", "task".to_string()),
        ];
        if resume {
            fields.push(("mode", "resume".into()));
        }
        self.act(
            path,
            fields,
            if resume {
                format!("Resuming run #{run}.")
            } else {
                format!("Pausing run #{run}.")
            },
        )
    }

    pub(super) fn pause(&mut self, item: Option<&Item>) -> Vec<Effect> {
        let (Some(run), Some(path)) = (self.live_run(), self.task_path("pause")) else {
            self.say(Tone::Refused, "Nothing is building on this task to pause.");
            return vec![];
        };
        let request = self.token(24);
        let resume = item.is_some_and(|i| i.paused);
        let mut fields = vec![
            ("run", run.to_string()),
            ("request", request),
            ("return", "task".to_string()),
        ];
        if resume {
            fields.push(("mode", "resume".into()));
        }
        self.act(
            path,
            fields,
            if resume {
                format!("Resuming {}.", self.attempt_words(run))
            } else {
                format!("Pausing {}.", self.attempt_words(run))
            },
        )
    }

    /// Retry exactly the build and approved scope the dialog showed (POST /t/<task>/requeue, the task page's Retry; the
    /// console proves them again). Never the selection's task now: the pinned one.
    pub(super) fn retry(
        &mut self,
        task: String,
        version: String,
        run: i64,
        digest: String,
    ) -> Vec<Effect> {
        if self.retry_pins().map(|(t, p)| (t, p.run, p.digest))
            != Some((task.clone(), run, digest.clone()))
            || self.version_here().as_deref() != Some(version.as_str())
        {
            self.say(
                Tone::Refused,
                "This task changed — look again before retrying.",
            );
            return vec![];
        }
        let path = format!("/t/{}/requeue", toolroll_api::client::encode(&version));
        self.act(
            path,
            vec![
                ("run", run.to_string()),
                ("digest", digest),
                ("return", "task".into()),
            ],
            match self.current_build() {
                Some(n) => format!(
                    "Retrying: a new attempt starts after {}.",
                    self.attempt_words(n)
                ),
                None => "Retrying: a new attempt starts.".to_string(),
            },
        )
    }

    /// Stop retrying (POST /t/<task>/hold): an operator's hold, as the task page's "Hold the next attempt".
    pub(super) fn hold(&mut self, task: String, version: String, retrying: bool) -> Vec<Effect> {
        if self.selected_id().as_deref() != Some(task.as_str()) {
            self.say(
                Tone::Refused,
                "This task isn't selected any more — look again.",
            );
            return vec![];
        }
        if self.version_here().as_deref() != Some(version.as_str()) {
            self.say(Tone::Refused, TASK_CHANGED);
            return vec![];
        }
        let path = format!("/t/{}/hold", toolroll_api::client::encode(&version));
        // The countdown stops now (no try is coming), not at the next read; the act's answer reads the task again.
        if let Some(steps) = self.steps.as_mut().filter(|s| s.task.id == version) {
            steps.waiting = None;
        }
        if let Some(i) = self.all_items.iter_mut().find(|i| i.id == task) {
            i.waiting = None;
        }
        if let Some(i) = self.items.iter_mut().find(|i| i.id == task) {
            i.waiting = None;
        }
        self.act(
            path,
            vec![(
                "reason",
                if retrying { HOLD_REASON } else { PAUSE_REASON }.into(),
            )],
            if retrying {
                "Stopped retrying: it stays, and nothing more runs until you resume it."
            } else {
                "Paused: it stays, and nothing starts until you resume it."
            }
            .into(),
        )
    }

    /// Resume exactly the hold the dialog showed (POST /t/<task>/unhold `hold`: released only while it still stands).
    pub(super) fn resume_hold(&mut self, task: String, version: String, hold: i64) -> Vec<Effect> {
        if self.selected_id().as_deref() != Some(task.as_str())
            || self.version_here().as_deref() != Some(version.as_str())
            || self.held_here().map(|h| h.id) != Some(hold)
        {
            self.say(
                Tone::Refused,
                "This task changed — look again before resuming.",
            );
            return vec![];
        }
        let path = format!("/t/{}/unhold", toolroll_api::client::encode(&version));
        self.act(
            path,
            vec![("hold", hold.to_string())],
            "Resumed: it tries again when a builder is free.".into(),
        )
    }

    /// Cancel exactly the task, state and build the dialog showed (POST /t/<task>/cancel with them as pins, which the
    /// cancel proves in its own transaction).
    pub(super) fn cancel(
        &mut self,
        task: String,
        version: String,
        state: String,
        run: Option<i64>,
    ) -> Vec<Effect> {
        if self.cancel_pins().map(|(t, v, _, s, r)| (t, v, s, r))
            != Some((task.clone(), version.clone(), state.clone(), run))
        {
            self.say(
                Tone::Refused,
                "This task changed — look again before cancelling.",
            );
            return vec![];
        }
        let path = format!("/t/{}/cancel", toolroll_api::client::encode(&version));
        self.act(
            path,
            vec![
                ("state", state),
                ("run", run.map_or("none".into(), |r| r.to_string())),
            ],
            "Cancelled: nothing else will run for this task.".into(),
        )
    }

    pub(super) fn stop(&mut self, run: i64) -> Vec<Effect> {
        let Some(path) = self.task_path("stop") else {
            return vec![];
        };
        self.act(
            path,
            vec![("run", run.to_string()), ("return", "task".into())],
            format!("Stopping {}.", self.attempt_words(run)),
        )
    }

    /// The answer pinned when the dialog opened, sent only while the same question still waits with the same option.
    pub(super) fn answer(&mut self, pin: AnswerPin) -> Vec<Effect> {
        if self.answer_pin_stands(&pin).is_none() {
            self.say(Tone::Refused, QUESTION_CHANGED);
            return vec![];
        }
        // The person read the question, the choice and its consequence and pressed Enter on it: that is the
        // confirmation the form's box stands for.
        self.act(
            format!("/d/{}/answer", pin.question),
            vec![
                ("choice", pin.option),
                ("confirm", "yes".into()),
                ("return", "next".into()),
            ],
            format!("Answered: {}.", clean(&pin.label)),
        )
    }

    /// Whether the pinned answer is still the one on screen (Some), or the question changed (None).
    pub(super) fn answer_pin_stands(&self, pin: &AnswerPin) -> Option<()> {
        let item = self.selected_item().filter(|i| i.id == pin.task)?;
        let q = item.question().filter(|q| q.id == pin.question)?;
        q.options
            .get(pin.index)
            .filter(|o| o.id == pin.option && o.label == pin.label)
            .map(|_| ())
    }

    /// The result waiting on this task as it is shown now, pinned (or why there's none, said).
    pub(super) fn pin_review(&mut self) -> Option<ReviewPin> {
        let task = self
            .selected_item()
            .filter(|i| i.is_task)
            .map(|i| i.id.clone());
        let read = self
            .steps
            .as_ref()
            .filter(|s| Some(&s.task.id) == task.as_ref() || Some(&s.task.root) == task.as_ref());
        let version = read.map(|s| s.task.id.clone());
        let review = read.and_then(|s| s.review.clone());
        match (task, review) {
            (Some(task), Some(r)) => {
                let totals = self
                    .diff
                    .as_ref()
                    .filter(|d| d.run == Some(r.run))
                    .and_then(|d| d.totals.as_ref())
                    .map(|t| (t.files, t.additions, t.deletions));
                Some(ReviewPin {
                    build_now: r.build_now == Some(true),
                    version: version.unwrap_or_else(|| task.clone()),
                    task,
                    run: r.run,
                    receipt: r.receipt,
                    source: r.source,
                    totals,
                })
            }
            _ => {
                let why = match self.selected_item().and_then(|i| i.need.as_ref()).and_then(|n| n.ask.as_deref()) {
                    Some("review") => "This result isn't ready to accept here yet. Press w to open it in the browser.",
                    _ => "No result is waiting for you on this task.",
                };
                self.say(Tone::Refused, why);
                None
            }
        }
    }

    /// Whether a pinned result is still the one waiting (same task, run, receipt and revision source).
    pub(super) fn review_pin_stands(&self, pin: &ReviewPin) -> bool {
        self.selected_item().is_some_and(|i| i.id == pin.task)
            // The same version (a revision filed since has a result of its own, never taken for this one).
            && self.version_here().as_deref() == Some(pin.version.as_str())
            && self
                .steps
                .as_ref()
                .and_then(|s| s.review.as_ref())
                .is_some_and(|r| {
                    r.run == pin.run && r.receipt == pin.receipt && r.source == pin.source && (r.build_now == Some(true)) == pin.build_now
                })
    }

    /// Accepted work behind main (StepCards.behind_main) pinned for Send back, with the feedback to prefill.
    pub(super) fn behind_main_pin(&self) -> Option<(ReviewPin, String)> {
        let task = self.selected_item().filter(|i| i.is_task)?.id.clone();
        let steps = self.steps_here()?;
        let behind = steps.behind_main.as_ref()?;
        Some((
            ReviewPin {
                build_now: false,
                version: self.version_here().unwrap_or_else(|| task.clone()),
                task,
                run: behind.run,
                receipt: behind.receipt.clone(),
                source: behind.source.clone(),
                totals: None,
            },
            behind.note.clone(),
        ))
    }

    /// Whether a pinned Send back still stands: the result waiting (review_pin_stands), or the same accepted result still
    /// behind main.
    pub(super) fn send_back_pin_stands(&self, pin: &ReviewPin) -> bool {
        self.review_pin_stands(pin)
            || (self.selected_item().is_some_and(|i| i.id == pin.task)
                && self.version_here().as_deref() == Some(pin.version.as_str())
                && self
                    .steps
                    .as_ref()
                    .filter(|s| s.review.is_none())
                    .and_then(|s| s.behind_main.as_ref())
                    .is_some_and(|b| {
                        b.run == pin.run && b.receipt == pin.receipt && b.source == pin.source
                    }))
    }

    /// After a refresh: a dialog whose pinned facts no longer stand closes, saying so (nothing is sent).
    pub(super) fn check_pins(&mut self) {
        let changed = match &self.mode {
            // Accepted work behind main: nothing on screen to agree with but the same result, still behind.
            Mode::SendBack(pin, _) | Mode::SendReview { pin, .. }
                if !self.review_pin_stands(pin) && self.send_back_pin_stands(pin) =>
            {
                None
            }
            Mode::ConfirmAccept(pin)
            | Mode::AcceptReason(pin, _)
            | Mode::SendBack(pin, _)
            | Mode::SendReview { pin, .. }
                if self.review_pin_stands(pin) =>
            {
                self.diff_agrees(pin).err()
            }
            Mode::ConfirmAccept(pin)
            | Mode::AcceptReason(pin, _)
            | Mode::SendBack(pin, _)
            | Mode::SendReview { pin, .. } => {
                (!self.review_pin_stands(pin)).then_some(RESULT_CHANGED)
            }
            Mode::ConfirmAnswer(pin) => self
                .answer_pin_stands(pin)
                .is_none()
                .then_some(QUESTION_CHANGED),
            Mode::Approve { task, key, .. } => self.approval_changed(task, key),
            Mode::ConfirmLand { task, .. } if self.selected_id().as_ref() != Some(task) => {
                Some(TASK_CHANGED)
            }
            // Every other dialog froze the version it opened on: a newer one (a revision filed since) closes it.
            Mode::ConfirmHold { task, version, .. }
            | Mode::ConfirmResume { task, version, .. }
            | Mode::ConfirmCancel { task, version, .. }
            | Mode::ConfirmRetry { task, version, .. }
            | Mode::ConfirmPlanAgain { task, version, .. }
            | Mode::ConfirmPlan { task, version, .. } => (self.steps_here().is_some()
                && (self.selected_id().as_deref() != Some(task.as_str())
                    || self.version_here().as_deref() != Some(version.as_str())))
            .then_some(TASK_CHANGED),
            _ => None,
        };
        if let Some(words) = changed {
            self.mode = Mode::Normal;
            self.say(Tone::Refused, words);
        }
        crate::thread::check_pin(self);
    }

    pub(super) fn note(&mut self, kind: NoteKind, text: String) -> Vec<Effect> {
        let note = text.trim().to_string();
        match kind {
            NoteKind::Line(target) => {
                let notes = self
                    .drafts
                    .entry((target.task.clone(), target.run))
                    .or_default();
                if note.is_empty() {
                    let before = notes.len();
                    notes.retain(|n| !(n.file == target.file && n.at == target.at));
                    if notes.len() < before {
                        self.say(Tone::Said, "Note removed.");
                    }
                } else {
                    review::put(
                        notes,
                        Note {
                            file: target.file,
                            path: target.path,
                            at: target.at,
                            order: target.order,
                            text: clean(&note),
                        },
                    );
                    self.say(
                        Tone::Said,
                        "Note kept. Nothing is sent until you send back (r) or accept with notes (a).",
                    );
                }
                self.rerow();
                vec![]
            }
        }
    }

    /// Accept the pinned result and record the person's check or exception reason in the same request.
    pub(super) fn accept(&mut self, pin: ReviewPin) -> Vec<Effect> {
        if !self.review_pin_stands(&pin) {
            self.say(Tone::Refused, RESULT_CHANGED);
            return vec![];
        }
        if let Err(why) = self.diff_agrees(&pin) {
            self.say(Tone::Refused, why);
            return vec![];
        }
        self.accept_sent = true;
        self.act(
            self.complete_path(&pin),
            vec![
                ("receipt", pin.receipt),
                ("run", pin.run.to_string()),
                ("accept", "1".into()),
                ("note", self.accept_reason.clone()),
            ],
            "Accepted. The task is complete.".into(),
        )
    }

    /// Leave a result's Diff tab for Live (narrow: back to the list): Esc there, and once an Accept or a Send back is
    /// done, so what the person types next is never taken as the Diff's own keys (`n` next note, `c` a note…). A
    /// refused one stays on the Diff, its notes there to change. Tab shows the Diff again.
    pub(super) fn leave_diff(&mut self) {
        if self.tab == Tab::Diff {
            self.tab = Tab::Live;
        }
        if self.narrow {
            self.narrow_list = true;
        }
    }

    /// The request identity for a batch of exactly `text` on this result: the one already used for it (a retry, after
    /// an answer that was lost or refused), else a new one. The console dedupes on it (an unchanged retry lands on the
    /// note or revision the first one made), so the same notes are never saved twice.
    pub(super) fn pending_for(&mut self, task: &str, run: i64, text: &str) -> Pending {
        let key = (task.to_string(), run, text.to_string());
        if let Some(p) = self.pending.get(&key) {
            return p.clone();
        }
        let p = Pending {
            request: self.token(32),
            saved: false,
        };
        self.pending.insert(key, p.clone());
        p
    }

    /// Where a completion of the pinned result posts: the task version whose receipt it is (its steps' own task, a
    /// sent-back task's revision; the console completes only the version that holds the receipt), read from the same
    /// steps the pin was just proved against (review_pin_stands); the selected task when they don't say.
    pub(super) fn complete_path(&self, pin: &ReviewPin) -> String {
        format!("/t/{}/complete", toolroll_api::client::encode(&pin.version))
    }

    /// Accept with the notes shown: saved on the result as one note (POST /r/<run>/comment, the result page's own Save
    /// note), then the same plain completion as Accept. Pinned exactly as Accept is; the notes posted are the ones the
    /// dialog drew, under one request identity kept until both are done; notes already saved are not posted again.
    pub(super) fn accept_with_notes(&mut self, pin: ReviewPin) -> Vec<Effect> {
        if !self.review_pin_stands(&pin) {
            self.say(Tone::Refused, RESULT_CHANGED);
            return vec![];
        }
        if let Err(why) = self.diff_agrees(&pin) {
            self.say(Tone::Refused, why);
            return vec![];
        }
        let text = review::batch_text(&self.notes_of(&pin.task, pin.run), "");
        if text.is_empty() {
            return self.accept(pin);
        }
        if text.chars().count() > review::BATCH_MAX_CHARS {
            self.say(Tone::Refused, too_long(&text));
            return vec![];
        }
        let pending = self.pending_for(&pin.task, pin.run, &text);
        let payload = text.clone();
        let mut acts = vec![];
        if !pending.saved {
            acts.push(SendAct {
                path: format!("/r/{}/comment", pin.run),
                fields: vec![
                    ("note".into(), text),
                    ("request".into(), pending.request),
                    ("path".into(), String::new()),
                    ("line".into(), String::new()),
                ],
                done: "Notes saved on the result.".into(),
            });
        }
        acts.push(SendAct {
            path: self.complete_path(&pin),
            fields: vec![
                ("receipt".into(), pin.receipt),
                ("run".into(), pin.run.to_string()),
                ("accept".into(), "1".into()),
                ("note".into(), self.accept_reason.clone()),
            ],
            done: "Accepted with your notes. The task is complete.".into(),
        });
        self.mode = Mode::Sending("Saving your notes, then accepting…".into());
        vec![Effect::Send {
            acts,
            task: pin.task,
            run: pin.run,
            text: payload,
        }]
    }

    /// Send back's words are typed: freeze the whole text it would post, and show it to be read to the end.
    pub(super) fn review_send_back(&mut self, pin: ReviewPin, general: String) -> Vec<Effect> {
        if !self.send_back_pin_stands(&pin) {
            self.say(Tone::Refused, RESULT_CHANGED);
            return vec![];
        }
        let text = review::batch_text(&self.notes_of(&pin.task, pin.run), &general);
        if text.is_empty() {
            self.say(Tone::Refused, "Say what to change, then press Enter.");
            self.mode = Mode::SendBack(pin, general);
            return vec![];
        }
        if text.chars().count() > review::BATCH_MAX_CHARS {
            self.say(Tone::Refused, too_long(&text));
            self.mode = Mode::SendBack(pin, general);
            return vec![];
        }
        self.status = None;
        self.mode = Mode::SendReview {
            pin,
            typed: general,
            text,
            scroll: 0,
            seen_end: false,
        };
        vec![]
    }

    /// Send back with exactly the text the review showed to its end, as one revise act (POST /r/<run>/comment
    /// intent=revise, the result page's own Send back): pinned exactly as Accept is, under one request identity per text.
    pub(super) fn send_back_with_notes(
        &mut self,
        pin: ReviewPin,
        typed: String,
        text: String,
    ) -> Vec<Effect> {
        if !self.send_back_pin_stands(&pin) {
            self.say(Tone::Refused, RESULT_CHANGED);
            return vec![];
        }
        // Notes are about lines of the diff: with any, the diff on screen must be the result's (as for Accept). Words
        // alone for the whole change go back as Send back always has, diff shown or not.
        if !self.notes_of(&pin.task, pin.run).is_empty() {
            if let Err(why) = self.diff_agrees(&pin) {
                self.say(Tone::Refused, why);
                return vec![];
            }
        }
        // Bound to the preview: the notes it was made from must still make exactly that text.
        if review::batch_text(&self.notes_of(&pin.task, pin.run), &typed) != text {
            self.say(
                Tone::Refused,
                "Your notes changed. Look at them again, then send.",
            );
            return vec![];
        }
        let pending = self.pending_for(&pin.task, pin.run, &text);
        let payload = text.clone();
        self.mode = Mode::Sending("Sending it back…".into());
        vec![Effect::Send {
            text: payload,
            acts: vec![SendAct {
                path: format!("/r/{}/comment", pin.run),
                fields: vec![
                    (
                        "approve".into(),
                        if pin.build_now { "1" } else { "0" }.into(),
                    ),
                    ("intent".into(), "revise".into()),
                    ("note".into(), text),
                    ("request".into(), pending.request),
                    ("batch".into(), String::new()),
                    ("source".into(), pin.source),
                ],
                done: "Sent back. The revision is filed.".into(),
            }],
            task: pin.task,
            run: pin.run,
        }]
    }

    /// A batch's outcome. Done: the draft and its identity are cleared. Refused or unanswered: the notes and the
    /// identity stay for a retry (which the console dedupes), and notes known to be saved are marked so a retry only
    /// completes.
    pub(super) fn sent(
        &mut self,
        task: String,
        run: i64,
        text: String,
        kept: usize,
        result: Result<ActOutcome, ApiError>,
    ) -> Vec<Effect> {
        if matches!(self.mode, Mode::Sending(_)) {
            self.mode = Mode::Normal;
        }
        let key = (task.clone(), run, text);
        if kept > 0 {
            if let Some(p) = self.pending.get_mut(&key) {
                p.saved = true;
            }
        }
        let saved = self.pending.get(&key).is_some_and(|p| p.saved);
        match result {
            Ok(ActOutcome::Done(words) | ActOutcome::Filed { words, .. }) => {
                // The draft is done with: its notes and every identity kept for it.
                self.drafts.remove(&(task.clone(), run));
                self.pending
                    .retain(|(t, r, _), _| !(*t == task && *r == run));
                self.leave_diff();
                self.rerow();
                self.say(Tone::Said, words);
                self.refresh()
            }
            Ok(
                ActOutcome::Terms { .. }
                | ActOutcome::ThreadTerms { .. }
                | ActOutcome::ThreadStarted { .. }
                | ActOutcome::ShipTerms { .. }
                | ActOutcome::LandTerms { .. }
                | ActOutcome::BuilderPassword { .. }
                | ActOutcome::NextStep { .. }
                | ActOutcome::Commanded { .. },
            ) => {
                self.say(
                    Tone::Refused,
                    "Toolroll answered something unexpected. Your notes are kept.",
                );
                vec![]
            }
            Ok(ActOutcome::Refused(words)) => {
                if saved {
                    self.say(
                        Tone::Refused,
                        format!(
                            "Your notes are saved on the result, but it wasn't accepted: {words}"
                        ),
                    );
                } else {
                    self.say(Tone::Refused, format!("{words} Your notes are kept."));
                }
                self.refresh()
            }
            Err(e) => self.failed(e),
        }
    }

    /// File a new task, as the web's New task does: "Just code" (a small one comes back as its exact terms to Build,
    /// shown before anything starts; anything else is filed straight for a build), or "Plan first" (filed for a plan).
    pub(super) fn new_task(&mut self, text: String, plan_first: bool) -> Vec<Effect> {
        let title = text.trim().to_string();
        if title.is_empty() {
            return vec![];
        }
        self.filing = title.clone();
        let mut fields = vec![("title", title)];
        let done = if plan_first {
            fields.push(("plain", "1".to_string()));
            fields.push(("planning-policy", "choice".to_string()));
            fields.push(("plan-first", "1".to_string()));
            "Filed. A plan comes first."
        } else {
            fields.push(("planning-policy", "choice".to_string()));
            "Filed. Just code: no plan step."
        };
        if let Some(project) = &self.project {
            fields.push(("repo", project.clone()));
        }
        self.act("/tasks/add".into(), fields, done.into())
    }

    /// A new thread or multi-agent Direct Chat session with its first message, in this terminal's project.
    /// When the operator explicitly picks an agent in the multi-agent picker (or Direct Chats are active),
    /// launches via `POST /engine/direct-chats` on ANY ready agent without being blocked by Claude-only `flexible-sign-in`.
    pub(super) fn new_thread(&mut self, text: String) -> Vec<Effect> {
        let message = text.trim().to_string();
        if message.is_empty() {
            return vec![];
        }
        if self.threads.agent_picker.explicit {
            if let Some(chosen) = self.threads.agent_picker.current().cloned() {
                let project = self
                    .project
                    .as_deref()
                    .and_then(|p| {
                        std::path::Path::new(p)
                            .file_name()
                            .map(|n| n.to_string_lossy().to_string())
                    })
                    .filter(|s| !s.is_empty())
                    .or_else(|| (!self.project_name.is_empty()).then(|| self.project_name.clone()))
                    .unwrap_or_else(|| "default".into());
                let request = self.token(32);
                self.say(
                    Tone::Said,
                    format!("Starting Direct Chat with {}…", chosen.name),
                );
                return vec![Effect::StartDirectChat {
                    project,
                    prompt: message,
                    provider: chosen.id,
                    model: chosen.model,
                    effort: chosen.effort,
                    request,
                }];
            }
        }
        // Kept for the terms card the engine answers with (the start posts this message under its key), and for T
        // after a setup step the start names.
        self.filing = message.clone();
        self.thread_asked = Some((self.project.clone(), message.clone()));
        let mut fields = vec![("message", message)];
        if let Some(project) = &self.project {
            fields.push(("repo", project.clone()));
        }
        self.act(
            "/agents/live/thread".into(),
            fields,
            "The thread started.".into(),
        )
    }

    /// Build a `SwitcherTarget::DirectSession` from the currently viewed/listed thread state.
    pub(crate) fn direct_session_switcher_target(
        &self,
        thread_id: &str,
        reply_draft: Option<String>,
    ) -> crate::chat_providers::SwitcherTarget {
        let title = self
            .threads
            .view
            .as_ref()
            .filter(|v| v.id == thread_id)
            .and_then(|v| v.facts.as_ref())
            .map(|f| f.title.clone())
            .or_else(|| {
                self.threads
                    .rows
                    .iter()
                    .find(|r| r.id == thread_id)
                    .map(|r| r.title.clone())
            })
            .unwrap_or_else(|| thread_id.to_string());
        let from_provider = self
            .threads
            .view
            .as_ref()
            .filter(|v| v.id == thread_id)
            .and_then(|v| v.facts.as_ref())
            .and_then(|f| f.agent.as_ref())
            .map(|a| a.provider.clone())
            .unwrap_or_else(|| "claude".into());
        let turn_running = crate::thread::turn_working(self, thread_id);
        crate::chat_providers::SwitcherTarget::DirectSession {
            thread_id: thread_id.to_string(),
            title,
            from_provider,
            turn_running,
            reply_draft,
        }
    }

    // ---- mouse -----------------------------------------------------------------------------------------------------
}
