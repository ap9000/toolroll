use super::*;

impl App {
    pub fn key(&mut self, key: KeyEvent) -> Vec<Effect> {
        let fx = self.key_here(key);
        crate::direct::guard(self);
        fx
    }

    fn key_here(&mut self, key: KeyEvent) -> Vec<Effect> {
        self.step_nav.pending = None;
        // A key: what was said before it may give way now.
        self.key_since_said = true;
        if (self.mode == Mode::TakeOver
            || (self.mode == Mode::Normal
                && self.tab == Tab::Terminal
                && self.effective_focus() == Focus::Detail
                && self.pane_here().is_some()))
            && self.term.as_mut().is_some_and(|pane| pane.find_key(key))
        {
            return vec![];
        }
        // Typing in the terminal: every key is the terminal's (Ctrl-C too), but Ctrl-].
        if self.mode == Mode::TakeOver {
            return self.take_over_key(key);
        }
        if self.mode == Mode::ShellOpening {
            return self.shell_opening_key(key);
        }
        if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
            return self.quit();
        }
        // A dialog acts only once it was on screen, exactly as it is now, in the last frame (a window too small draws
        // none, and two keys in one read meet a dialog never drawn). Esc still closes it.
        if let Some(k) = self.dialog_key() {
            if self.drawn_dialog.as_ref() != Some(&k)
                && key.code != KeyCode::Esc
                && !crate::direct::edits_value(self, &key)
            {
                self.say(Tone::Refused, UNDRAWN);
                return vec![];
            }
        }
        if key.code == KeyCode::Esc
            && key.modifiers.is_empty()
            && self.agents_screen.is_none()
            && matches!(self.mode, Mode::Normal | Mode::ChatCompose(_))
            && self.chat_focused()
        {
            if let Some(id) = self
                .chat
                .live_turn
                .as_ref()
                .filter(|t| !t.done && !t.is_idle())
                .and_then(|t| t.turn)
            {
                return vec![Effect::StopLead(id)];
            }
        }
        let switch_lead_key = key.code == KeyCode::F(2)
            || (key.code == KeyCode::Char('m') && key.modifiers.contains(KeyModifiers::CONTROL));
        if switch_lead_key && self.agents_screen.is_none() {
            if self.chat_focused() && matches!(self.mode, Mode::Normal | Mode::ChatCompose(_)) {
                return crate::chat_providers::open_providers(self);
            }
            match self.mode.clone() {
                Mode::NewThread(draft) => {
                    return crate::chat_providers::open_model_switcher(
                        self,
                        crate::chat_providers::SwitcherTarget::NewDirectSession { draft },
                    );
                }
                Mode::ThreadReply(thread_id, draft) => {
                    let target = self.direct_session_switcher_target(&thread_id, Some(draft));
                    return crate::chat_providers::open_model_switcher(self, target);
                }
                Mode::Normal => {
                    if let Some(thread_id) = self.thread_selected() {
                        let target = self.direct_session_switcher_target(&thread_id, None);
                        return crate::chat_providers::open_model_switcher(self, target);
                    }
                    return crate::chat_providers::open_model_switcher(
                        self,
                        crate::chat_providers::SwitcherTarget::Coordinator,
                    );
                }
                _ => {}
            }
        }
        match self.mode.clone() {
            Mode::LeadProviders(plan) => crate::chat_providers::provider_key(self, plan, key.code),
            Mode::ModelSwitcher(modal) => crate::chat_providers::switcher_key(self, modal, key),
            Mode::AgentHandoff(modal) => crate::handoff::key(self, modal, key),
            Mode::Fatal(_, code) => vec![Effect::Exit(code)],
            Mode::Copied => {
                self.mode = Mode::Normal;
                self.say(
                    Tone::Said,
                    if self.agents_screen.is_some() {
                        "The commands stay in your terminal's scrollback."
                    } else {
                        "What was copied stays in your terminal's scrollback."
                    },
                );
                vec![Effect::ResumeScreen]
            }
            Mode::BuilderPassword { task, setup } => match key.code {
                KeyCode::Enter if self.builder_task().as_deref() == Some(&task) => {
                    self.mode = Mode::Normal;
                    vec![Effect::OpenBuilderPassword { task, setup }]
                }
                KeyCode::Esc => {
                    self.mode = Mode::Normal;
                    vec![]
                }
                _ => vec![],
            },
            Mode::TaskBuilder { task, form, index } => {
                if key.code == KeyCode::Esc {
                    self.mode = Mode::Normal;
                    return vec![];
                }
                let Some(form) = form else { return vec![] };
                if self.builder_task().as_deref() != Some(task.as_str()) {
                    self.mode = Mode::Normal;
                    self.say(Tone::Refused, TASK_CHANGED);
                    return vec![];
                }
                let last = form.choices.len().saturating_sub(1);
                let index = match key.code {
                    KeyCode::Up | KeyCode::Char('k') => index.saturating_sub(1),
                    KeyCode::Down | KeyCode::Char('j') => (index + 1).min(last),
                    KeyCode::Enter => {
                        let Some(value) = form
                            .choices
                            .get(index)
                            .filter(|v| Some(*v) != form.current.as_ref())
                        else {
                            return vec![];
                        };
                        let path = format!("/t/{}/route", toolroll_api::client::encode(&task));
                        self.mode = Mode::Normal;
                        self.say(Tone::Said, "Changing this task’s builder…");
                        return self.act(
                            path,
                            vec![
                                ("sawDigest", form.digest),
                                ("phase", "build".into()),
                                ("agent", value.clone()),
                            ],
                            "Builder changed. Review the updated plan before resuming.".into(),
                        );
                    }
                    _ => return vec![],
                };
                self.mode = Mode::TaskBuilder {
                    task,
                    form: Some(form),
                    index,
                };
                vec![]
            }
            Mode::LiveFleet => crate::fleet::key(self, key),
            Mode::DirectChat => crate::direct::key(self, key),
            Mode::Goto => crate::goto::key(self, key),
            Mode::Directions(modal) => crate::directions::key(self, modal, key),
            Mode::Help => {
                self.mode = if key.code == KeyCode::Char('s') {
                    Mode::Settings
                } else {
                    Mode::Normal
                };
                vec![]
            }
            Mode::Settings => {
                let choices = crate::theme::THEMES;
                if let Some(i) = self.theme_cursor {
                    let n = choices.len();
                    match key.code {
                        KeyCode::Down | KeyCode::Right | KeyCode::Char('j') => {
                            self.theme_cursor = Some((i + 1) % n);
                        }
                        KeyCode::Up | KeyCode::Left | KeyCode::Char('k') => {
                            self.theme_cursor = Some((i + n - 1) % n);
                        }
                        KeyCode::Enter | KeyCode::Char(' ') => {
                            self.theme_cursor = None;
                            match self.prefs.select_theme(&choices[i]) {
                                Ok(words) => self.say(Tone::Said, words),
                                Err(words) => self.say(Tone::Refused, words),
                            }
                            self.line_cache = None;
                            self.theme_changed = true;
                            return vec![Effect::SaveTheme(choices[i].id)];
                        }
                        _ => self.theme_cursor = None,
                    }
                    return vec![];
                }
                let rows = crate::settings::Choice::ALL.len();
                match key.code {
                    KeyCode::Char('t') => {
                        self.theme_changed = true;
                        self.prefs.cycle_theme();
                        self.line_cache = None;
                    }
                    KeyCode::Char('j') | KeyCode::Down => {
                        self.settings_row = (self.settings_row + 1).min(rows - 1);
                    }
                    KeyCode::Char('k') | KeyCode::Up => {
                        self.settings_row = self.settings_row.saturating_sub(1);
                    }
                    KeyCode::Enter | KeyCode::Char(' ') => {
                        let choice = crate::settings::Choice::ALL[self.settings_row.min(rows - 1)];
                        if choice == crate::settings::Choice::Theme {
                            let id = self.prefs.theme.name.palette_id();
                            self.theme_cursor = choices.iter().position(|t| t.id == id);
                            return vec![];
                        }
                        let said = self.prefs.change(choice);
                        if choice == crate::settings::Choice::ListSide {
                            self.side = self.prefs.settings.list_side;
                        }
                        match said {
                            Ok(words) => self.say(Tone::Said, words),
                            Err(words) => self.say(Tone::Refused, words),
                        }
                        self.line_cache = None;
                    }
                    _ => {
                        self.mode = Mode::Normal;
                        self.status = None;
                    }
                }
                vec![]
            }
            Mode::Quit => match key.code {
                KeyCode::Char('s') => vec![Effect::Exit(EXIT_STOP)],
                KeyCode::Char('b') => vec![Effect::Exit(EXIT_KEEP)],
                KeyCode::Esc => {
                    self.mode = Mode::Normal;
                    vec![]
                }
                _ => vec![],
            },
            Mode::ConfirmThreadAct(thread, act) => {
                crate::thread::confirm_act_key(self, thread, act, key)
            }
            Mode::ConfirmStop(run) => {
                self.mode = Mode::Normal;
                match key.code {
                    KeyCode::Enter | KeyCode::Char('y') | KeyCode::Char('Y') => self.stop(run),
                    _ => {
                        self.say(Tone::Said, "Not stopped.");
                        vec![]
                    }
                }
            }
            Mode::ChatCompose(mut text) => match key.code {
                KeyCode::Esc => {
                    self.chat.draft = text;
                    self.mode = Mode::Normal;
                    vec![]
                }
                KeyCode::Enter
                    if key
                        .modifiers
                        .intersects(KeyModifiers::SHIFT | KeyModifiers::ALT) =>
                {
                    if text.chars().count() < 10_000 {
                        text.push('\n');
                    }
                    self.chat.draft = text.clone();
                    self.mode = Mode::ChatCompose(text);
                    vec![]
                }
                KeyCode::Char('j') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                    if text.chars().count() < 10_000 {
                        text.push('\n');
                    }
                    self.chat.draft = text.clone();
                    self.mode = Mode::ChatCompose(text);
                    vec![]
                }
                KeyCode::Char('z') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                    self.chat.draft = text.clone();
                    self.mode = Mode::ChatCompose(text);
                    self.trigger_chat_take_back()
                }
                KeyCode::Enter => {
                    if text.trim().is_empty() {
                        return vec![];
                    }
                    self.chat.draft = text.clone();
                    let fx = self.send_chat_message(text);
                    self.mode = Mode::ChatCompose(self.chat.draft.clone());
                    fx
                }
                KeyCode::PageUp => {
                    let page = self.chat.view_height.saturating_sub(2).max(6);
                    self.chat.scroll_up(page);
                    self.mode = Mode::ChatCompose(text);
                    vec![]
                }
                KeyCode::PageDown => {
                    let page = self.chat.view_height.saturating_sub(2).max(6);
                    self.chat.scroll_down(page);
                    self.mode = Mode::ChatCompose(text);
                    vec![]
                }
                KeyCode::Up if text.is_empty() => {
                    self.chat.scroll_up(1);
                    self.mode = Mode::ChatCompose(text);
                    vec![]
                }
                KeyCode::Down if text.is_empty() => {
                    self.chat.scroll_down(1);
                    self.mode = Mode::ChatCompose(text);
                    vec![]
                }
                KeyCode::Tab if !self.chat.items.is_empty() => {
                    self.chat.selected_hit = self
                        .chat
                        .hits
                        .first()
                        .and_then(|(_, hit)| self.chat.items.iter().position(|item| item == hit))
                        .unwrap_or(0);
                    self.chat.reveal_selection = true;
                    self.chat.draft = text;
                    self.mode = Mode::Normal;
                    vec![]
                }
                KeyCode::BackTab if !self.chat.items.is_empty() => {
                    self.chat.selected_hit = self.chat.items.len() - 1;
                    self.chat.reveal_selection = true;
                    self.chat.draft = text;
                    self.mode = Mode::Normal;
                    vec![]
                }
                KeyCode::Backspace => {
                    text.pop();
                    self.chat.draft = text.clone();
                    self.mode = Mode::ChatCompose(text);
                    vec![]
                }
                KeyCode::Char(c)
                    if !key
                        .modifiers
                        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
                        && !c.is_control() =>
                {
                    if text.chars().count() < 10_000 {
                        text.push(c);
                    }
                    self.chat.draft = text.clone();
                    self.mode = Mode::ChatCompose(text);
                    vec![]
                }
                _ => {
                    self.mode = Mode::ChatCompose(text);
                    vec![]
                }
            },
            Mode::ConfirmProposal(mut pin) => {
                if key.code == KeyCode::Esc {
                    self.mode = Mode::Normal;
                    self.say(Tone::Said, NOTHING_CHANGED);
                    return vec![];
                }
                if pin.irreversible
                    && (matches!(key.code, KeyCode::Char('a') | KeyCode::Char('A'))
                        || (key.code == KeyCode::Char(' ') && pin.seen_end))
                {
                    pin.armed = !pin.armed;
                    self.mode = Mode::ConfirmProposal(pin);
                    return vec![];
                }
                let page = if key.code == KeyCode::Char(' ') {
                    6
                } else {
                    10
                };
                if (!pin.seen_end || key.code != KeyCode::Char(' '))
                    && scroll_modal_key(&mut pin.scroll, key.code, page)
                {
                    self.mode = Mode::ConfirmProposal(pin);
                    return vec![];
                }
                if matches!(
                    key.code,
                    KeyCode::Enter | KeyCode::Char('y') | KeyCode::Char('Y')
                ) {
                    if !pin.seen_end {
                        self.mode = Mode::ConfirmProposal(pin);
                        self.say(
                            Tone::Refused,
                            "Read the proposal to the end first (j or Space).",
                        );
                        return vec![];
                    }
                    if pin.irreversible && !pin.armed {
                        self.mode = Mode::ConfirmProposal(pin);
                        self.say(
                            Tone::Refused,
                            "Press a first to confirm you understand this cannot be undone.",
                        );
                        return vec![];
                    }
                    let id = pin.id;
                    let confirm_yes = pin.irreversible && pin.armed;
                    self.mode = Mode::Normal;
                    self.say(Tone::Said, "Confirming proposal…");
                    return vec![Effect::ProposalAct {
                        id,
                        op: "confirm",
                        confirm_yes,
                    }];
                }
                self.mode = Mode::ConfirmProposal(pin);
                vec![]
            }
            Mode::ThreadNext(next) => {
                self.mode = Mode::Normal;
                let step = crate::thread::next_step(&next);
                match (key.code, step) {
                    (KeyCode::Char('w'), Some(step)) if step.page.is_some() => {
                        self.say(Tone::Said, "Opening Toolroll in your browser…");
                        vec![Effect::OpenPage(step.page.unwrap_or_default())]
                    }
                    (KeyCode::Char('c'), Some(step)) if step.command.is_some() => {
                        let command = step.command(self.project.as_deref());
                        // What was said belonged to the screen left; the copy screen shows only the command.
                        self.status = None;
                        self.mode = Mode::Copied;
                        vec![Effect::Scrollback(vec![command])]
                    }
                    _ => vec![],
                }
            }
            Mode::CommandSheet {
                words,
                command,
                refused,
                mut scroll,
            } => {
                if scroll_modal_key(&mut scroll, key.code, 5) {
                    self.mode = Mode::CommandSheet {
                        words,
                        command,
                        refused,
                        scroll,
                    };
                    return vec![];
                }
                if key.code == KeyCode::Char('c') && !command.is_empty() {
                    self.mode = Mode::Copied;
                    return vec![Effect::Scrollback(vec![command])];
                }
                self.mode = Mode::Normal;
                vec![]
            }
            Mode::ConfirmHold {
                task,
                version,
                retrying,
            } => self.confirm_enter_key(key.code, NOTHING_CHANGED, |app| {
                app.hold(task, version, retrying)
            }),
            Mode::ConfirmLand {
                task, key: landing, ..
            } => self.confirm_enter_key(key.code, "Nothing landed.", |app| {
                app.act(
                    format!("/t/{}/land", toolroll_api::client::encode(&task)),
                    vec![("key", landing)],
                    "Landed.".into(),
                )
            }),
            Mode::ConfirmResume {
                task,
                version,
                hold,
            } => self.confirm_enter_key(key.code, NOTHING_CHANGED, |app| {
                app.resume_hold(task, version, hold)
            }),
            Mode::ConfirmCancel {
                task,
                version,
                state,
                run,
                ..
            } => self.confirm_enter_key(key.code, NOTHING_CHANGED, |app| {
                app.cancel(task, version, state, run)
            }),
            Mode::ConfirmRetry {
                task,
                version,
                run,
                digest,
            } => self.confirm_enter_key(key.code, "Not retried.", |app| {
                app.retry(task, version, run, digest)
            }),
            Mode::ConfirmPlanAgain {
                task,
                version,
                incident,
                source,
            } => self.confirm_enter_key(key.code, NOTHING_CHANGED, |app| {
                app.plan_again(task, version, incident, source)
            }),
            Mode::ConfirmPlan {
                task,
                version,
                source,
            } => self.confirm_enter_key(key.code, NOTHING_CHANGED, |app| {
                app.ask_plan(task, version, source)
            }),
            Mode::Build {
                title,
                preview,
                digest,
                terms,
                mut scroll,
                seen_end,
            } => {
                if scroll_modal_key(&mut scroll, key.code, 10) {
                    self.mode = Mode::Build {
                        title,
                        preview,
                        digest,
                        terms,
                        scroll,
                        seen_end,
                    };
                    return vec![];
                }
                match key.code {
                    KeyCode::Char('f') => {
                        // The Usual row: its summary, or every setting in it.
                        self.build_unfold = !self.build_unfold;
                        self.mode = Mode::Build {
                            title,
                            preview,
                            digest,
                            terms,
                            scroll,
                            seen_end,
                        };
                        vec![]
                    }
                    KeyCode::Enter if !seen_end => {
                        self.mode = Mode::Build {
                            title,
                            preview,
                            digest,
                            terms,
                            scroll,
                            seen_end,
                        };
                        self.say(Tone::Refused, "Read the terms to the end first (j or Space), or press w to review them in the browser.");
                        vec![]
                    }
                    KeyCode::Enter => {
                        self.mode = Mode::Normal;
                        self.act(
                            "/tasks/fast".into(),
                            vec![("preview", preview), ("digest", digest)],
                            "Building it.".into(),
                        )
                    }
                    KeyCode::Char('w') => {
                        self.mode = Mode::Build {
                            title,
                            preview,
                            digest,
                            terms,
                            scroll,
                            seen_end,
                        };
                        self.say(Tone::Said, "Opening Toolroll in your browser…");
                        vec![Effect::OpenBrowser]
                    }
                    KeyCode::Char('p') => {
                        self.mode = Mode::Normal;
                        let mut fields = vec![
                            ("title", title),
                            ("plain", "1".to_string()),
                            ("planning-policy", "choice".to_string()),
                            ("plan-first", "1".to_string()),
                        ];
                        if let Some(project) = &self.project {
                            fields.push(("repo", project.clone()));
                        }
                        self.act(
                            "/tasks/add".into(),
                            fields,
                            "Filed. A plan comes first.".into(),
                        )
                    }
                    KeyCode::Esc => {
                        self.mode = Mode::Normal;
                        self.say(Tone::Said, "Nothing filed.");
                        vec![]
                    }
                    _ => {
                        self.mode = Mode::Build {
                            title,
                            preview,
                            digest,
                            terms,
                            scroll,
                            seen_end,
                        };
                        vec![]
                    }
                }
            }
            Mode::Approve {
                task,
                key: terms_key,
                digest,
                nonce,
                terms,
                mut scroll,
                seen_end,
            } => {
                if scroll_modal_key(&mut scroll, key.code, 10) {
                    self.mode = Mode::Approve {
                        task,
                        key: terms_key,
                        digest,
                        nonce,
                        terms,
                        scroll,
                        seen_end,
                    };
                    return vec![];
                }
                match key.code {
                    KeyCode::Char('f') | KeyCode::Char('w') => {
                        let browser = key.code == KeyCode::Char('w');
                        if !browser {
                            // The Usual row: its summary, or every setting in it.
                            self.build_unfold = !self.build_unfold;
                        }
                        self.mode = Mode::Approve {
                            task,
                            key: terms_key,
                            digest,
                            nonce,
                            terms,
                            scroll,
                            seen_end,
                        };
                        if browser {
                            self.say(Tone::Said, "Opening Toolroll in your browser…");
                            return vec![Effect::OpenBrowser];
                        }
                        vec![]
                    }
                    KeyCode::Enter | KeyCode::Char('y') if !seen_end => {
                        self.mode = Mode::Approve {
                            task,
                            key: terms_key,
                            digest,
                            nonce,
                            terms,
                            scroll,
                            seen_end,
                        };
                        self.say(Tone::Refused, READ_TERMS_FIRST);
                        vec![]
                    }
                    KeyCode::Enter | KeyCode::Char('y') => {
                        self.mode = Mode::Normal;
                        if let Some(words) = self.approval_changed(&task, &terms_key) {
                            self.say(Tone::Refused, words);
                            return vec![];
                        }
                        // The task page's own approval: its digest, the nonce minted for it, and no password (the console
                        // decides whether this person may approve this without one, and proves the rest again).
                        let path = format!("/t/{}/approve", toolroll_api::client::encode(&task));
                        self.act(
                            path,
                            vec![
                                ("digest", digest),
                                ("nonce", nonce.0),
                                ("token", String::new()),
                            ],
                            "Approved. It builds next.".into(),
                        )
                    }
                    KeyCode::Esc => {
                        self.mode = Mode::Normal;
                        self.say(Tone::Said, "Nothing approved.");
                        vec![]
                    }
                    _ => vec![],
                }
            }
            Mode::ConfirmAccept(pin) => {
                if key.code == KeyCode::Char('w') {
                    return vec![Effect::OpenBrowser];
                }
                if scroll_modal_key(&mut self.confirm_scroll, key.code, 10) {
                    return vec![];
                }
                match key.code {
                    KeyCode::Char('t') if !self.notes_of(&pin.task, pin.run).is_empty() => {
                        self.accept_attach = !self.accept_attach;
                        self.batch_shown = false;
                        self.confirm_scroll = 0;
                        vec![]
                    }
                    KeyCode::Enter if !self.batch_shown => {
                        self.say(Tone::Refused, "Read to the end first (j or Space).");
                        vec![]
                    }
                    KeyCode::Enter
                        if self
                            .steps_here()
                            .and_then(|s| s.review.as_ref())
                            .is_some_and(|r| r.accept.owed.as_deref() == Some("exception"))
                            && self.accept_reason.trim().is_empty() =>
                    {
                        self.mode = Mode::AcceptReason(pin, String::new());
                        vec![]
                    }
                    KeyCode::Enter => {
                        self.mode = Mode::Normal;
                        if self.accept_attach {
                            self.accept_with_notes(pin)
                        } else {
                            self.accept(pin)
                        }
                    }
                    KeyCode::Esc => {
                        self.mode = Mode::Normal;
                        self.say(Tone::Said, "Not accepted.");
                        vec![]
                    }
                    _ => vec![],
                }
            }
            Mode::AcceptReason(pin, text) => {
                let p2 = pin.clone();
                self.typing(
                    key,
                    text,
                    move |app, text| app.mode = Mode::AcceptReason(p2.clone(), text),
                    move |app, text| {
                        app.accept_reason = text.trim().to_string();
                        app.confirm_scroll = 0;
                        app.batch_shown = false;
                        app.mode = Mode::ConfirmAccept(pin.clone());
                        vec![]
                    },
                )
            }
            Mode::SendBack(pin, text) => {
                let p2 = pin.clone();
                self.typing(
                    key,
                    text,
                    move |app, text| app.mode = Mode::SendBack(p2.clone(), text),
                    move |app, text| app.review_send_back(pin.clone(), text),
                )
            }
            // Nothing else starts while a batch is on its way (Ctrl-C still quits, above).
            Mode::Sending(_) => vec![],
            Mode::SendReview {
                pin,
                typed,
                text,
                mut scroll,
                seen_end,
            } => {
                let again = |scroll: usize| Mode::SendReview {
                    pin: pin.clone(),
                    typed: typed.clone(),
                    text: text.clone(),
                    scroll,
                    seen_end,
                };
                if scroll_modal_key(&mut scroll, key.code, 10) {
                    self.mode = again(scroll);
                    return vec![];
                }
                match key.code {
                    KeyCode::Enter if !seen_end => {
                        self.mode = again(scroll);
                        self.say(
                            Tone::Refused,
                            "Read it to the end first (j or Space), or send it from the browser (w).",
                        );
                        vec![]
                    }
                    KeyCode::Enter => {
                        self.mode = Mode::Normal;
                        self.send_back_with_notes(pin, typed, text)
                    }
                    // Back to the words, nothing sent.
                    KeyCode::Esc => {
                        self.mode = Mode::SendBack(pin, typed);
                        vec![]
                    }
                    _ => {
                        self.mode = again(scroll);
                        vec![]
                    }
                }
            }
            Mode::ConfirmAnswer(pin) => {
                if key.code == KeyCode::Char('w') {
                    return vec![Effect::OpenBrowser];
                }
                if scroll_modal_key(&mut self.confirm_scroll, key.code, 10) {
                    return vec![];
                }
                match key.code {
                    KeyCode::Enter if !self.answer_shown => {
                        self.say(Tone::Refused, "Read to the end first (j or Space).");
                        vec![]
                    }
                    KeyCode::Enter => {
                        self.mode = Mode::Normal;
                        self.answer(pin)
                    }
                    KeyCode::Esc => {
                        self.mode = Mode::Normal;
                        self.say(Tone::Said, "Not answered.");
                        vec![]
                    }
                    _ => vec![],
                }
            }
            Mode::ConfirmThread(pin) => {
                // Reading on through what would be allowed: the view says when its end has been drawn.
                let by: i64 = match key.code {
                    KeyCode::Char('j') | KeyCode::Down => 1,
                    KeyCode::Char(' ') | KeyCode::PageDown => 10,
                    KeyCode::Char('k') | KeyCode::Up => -1,
                    KeyCode::PageUp => -10,
                    _ => 0,
                };
                if by != 0 {
                    self.thread_scroll = (self.thread_scroll as i64 + by).max(0) as usize;
                    return vec![];
                }
                self.mode = Mode::Normal;
                match key.code {
                    KeyCode::Enter => self.answer_thread(pin),
                    _ => {
                        self.say(Tone::Said, "Not answered.");
                        vec![]
                    }
                }
            }
            Mode::StartThread(terms) => crate::thread::start_key(self, terms, key),
            Mode::NewThread(text) => match key.code {
                KeyCode::Tab | KeyCode::BackTab
                    if !self.threads.agent_picker.options.is_empty() =>
                {
                    if let Some(chosen) = self
                        .threads
                        .agent_picker
                        .cycle(key.code == KeyCode::BackTab)
                        .cloned()
                    {
                        self.say(Tone::Said, format!("Direct Chat agent: {}", chosen.name));
                    }
                    self.mode = Mode::NewThread(text);
                    vec![]
                }
                KeyCode::Char(d @ '1'..='8')
                    if text.is_empty()
                        && !key
                            .modifiers
                            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
                        && ((d as u8 - b'1') as usize)
                            < self.threads.agent_picker.options.len() =>
                {
                    let idx = (d as u8 - b'1') as usize;
                    if let Some(chosen) = self.threads.agent_picker.select_index(idx).cloned() {
                        self.say(
                            Tone::Said,
                            format!(
                                "Direct Chat agent: {} — type prompt, Enter to start.",
                                chosen.name
                            ),
                        );
                    }
                    self.mode = Mode::NewThread(text);
                    vec![]
                }
                _ => self.typing(
                    key,
                    text,
                    |app, text| app.mode = Mode::NewThread(text),
                    |app, text| app.new_thread(text),
                ),
            },
            Mode::ThreadSendBack(thread, text) => {
                let (kept, sent) = (thread.clone(), thread);
                self.typing(
                    key,
                    text,
                    move |app, text| app.mode = Mode::ThreadSendBack(kept.clone(), text),
                    move |app, text| crate::thread::send_back(app, sent.clone(), text),
                )
            }
            Mode::ThreadReply(thread, text) => {
                let (kept, sent) = (thread.clone(), thread);
                self.typing(
                    key,
                    text,
                    move |app, text| app.mode = Mode::ThreadReply(kept.clone(), text),
                    move |app, text| crate::thread::send_reply(app, sent.clone(), text),
                )
            }
            Mode::Steer(text) => self.typing(
                key,
                text,
                |app, text| app.mode = Mode::Steer(text),
                |app, text| app.steer(text),
            ),
            Mode::NewTask(text, plan) => match key.code {
                // Tab: Just code or plan first, said on the line; Shift-Enter files it to plan first at once.
                KeyCode::Tab | KeyCode::BackTab => {
                    self.mode = Mode::NewTask(text, !plan);
                    vec![]
                }
                KeyCode::Enter => {
                    self.mode = Mode::Normal;
                    let plan = plan || key.modifiers.contains(KeyModifiers::SHIFT);
                    self.new_task(text, plan)
                }
                _ => self.typing(
                    key,
                    text,
                    move |app, text| app.mode = Mode::NewTask(text, plan),
                    move |app, text| app.new_task(text, plan),
                ),
            },
            Mode::Palette(palette) => self.palette_key(key, palette),
            Mode::Note(kind, text) => {
                let k2 = kind.clone();
                self.typing(
                    key,
                    text,
                    move |app, text| app.mode = Mode::Note(k2.clone(), text),
                    move |app, text| app.note(kind.clone(), text),
                )
            }
            Mode::Normal if self.agents_screen.is_some() => crate::agents::key(self, key),
            Mode::Normal => self.normal_key(key),
            Mode::Search(s) => self.search_key(key, s),
            Mode::ListFilter(q) => self.list_filter_key(key, q),
            Mode::TakeOver | Mode::ShellOpening => vec![],
            Mode::ConfirmInstall { .. }
            | Mode::PickModel(_)
            | Mode::ConfirmModels(_)
            | Mode::ConfirmSignInAgain { .. } => crate::agents::mode_key(self, key),
            Mode::ConfirmTakeOver { task, run, program } => match key.code {
                KeyCode::Char('1') => {
                    self.mode = Mode::ConfirmTakeOver {
                        task,
                        run,
                        program: "shell".into(),
                    };
                    vec![]
                }
                KeyCode::Char('2') => {
                    self.mode = Mode::ConfirmTakeOver {
                        task,
                        run,
                        program: "claude".into(),
                    };
                    vec![]
                }
                KeyCode::Char('3') => {
                    self.mode = Mode::ConfirmTakeOver {
                        task,
                        run,
                        program: "codex".into(),
                    };
                    vec![]
                }
                KeyCode::Char('4') => {
                    self.mode = Mode::ConfirmTakeOver {
                        task,
                        run,
                        program: "antigravity".into(),
                    };
                    vec![]
                }
                KeyCode::Tab | KeyCode::BackTab => {
                    let next = cycle_program(&program, key.code == KeyCode::BackTab);
                    self.mode = Mode::ConfirmTakeOver {
                        task,
                        run,
                        program: next.into(),
                    };
                    vec![]
                }
                KeyCode::Char('t') | KeyCode::Char('i') | KeyCode::Enter => {
                    self.mode = Mode::Normal;
                    // Still the task on screen, and still its build to take over: else nothing opens.
                    let still = self.selected_item().is_some_and(|i| i.id == task)
                        && self.steps.as_ref().is_some_and(|s| {
                            if program == "shell" {
                                s.live_run != Some(run)
                            } else {
                                shell_run_of(s) == Some(run) || s.live_run == Some(run)
                            }
                        });
                    if !still {
                        self.say(Tone::Refused, RESULT_CHANGED);
                        return vec![];
                    }
                    self.confirmed.insert((task.clone(), run, program.clone()));
                    self.open_take_over(task, run, program)
                }
                KeyCode::Esc => {
                    self.mode = Mode::Normal;
                    self.say(Tone::Said, "Nothing opened.");
                    vec![]
                }
                _ => vec![],
            },
        }
    }

    /// A text box's keys: typing, Backspace, Esc to cancel, Enter to send.
    pub(super) fn typing(
        &mut self,
        key: KeyEvent,
        mut text: String,
        keep: impl Fn(&mut App, String),
        send: impl Fn(&mut App, String) -> Vec<Effect>,
    ) -> Vec<Effect> {
        match key.code {
            KeyCode::Esc => {
                self.mode = Mode::Normal;
                vec![]
            }
            KeyCode::Enter => {
                self.mode = Mode::Normal;
                send(self, text)
            }
            KeyCode::Backspace => {
                text.pop();
                keep(self, text);
                vec![]
            }
            KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                if text.chars().count() < 2000 {
                    text.push(c);
                }
                keep(self, text);
                vec![]
            }
            _ => {
                keep(self, text);
                vec![]
            }
        }
    }

    /// Pasted text goes into the open text box (line breaks as spaces), or, while typing in the terminal, to it.
    pub fn paste(&mut self, pasted: &str) -> Vec<Effect> {
        if self.term.as_ref().is_some_and(|pane| pane.find.is_some())
            && (self.mode == Mode::TakeOver
                || (self.mode == Mode::Normal && self.tab == Tab::Terminal))
        {
            return vec![];
        }
        self.key_since_said = true;
        // Before anything copies it: what is pasted here may be a secret.
        if self.mode == Mode::DirectChat {
            crate::direct::paste(self, pasted);
            return vec![];
        }
        if self.mode == Mode::ShellOpening {
            let bytes = match self.term.as_ref().map(|p| p.paste_bytes(pasted)) {
                Some(Ok(bytes)) => bytes,
                Some(Err(words)) => {
                    self.say(Tone::Refused, words);
                    return vec![];
                }
                None => return vec![],
            };
            self.keep_typed(bytes);
            return vec![];
        }
        if self.mode == Mode::TakeOver {
            let Some(pane) = self.term.as_ref().filter(|p| p.live()) else {
                return vec![];
            };
            return match pane.paste_bytes(pasted) {
                Ok(bytes) => self.term_input(bytes),
                Err(words) => {
                    self.say(Tone::Refused, words);
                    vec![]
                }
            };
        }
        let add = clean(pasted);
        let grow = |t: &mut String| {
            for c in add.chars() {
                if t.chars().count() >= 2000 {
                    break;
                }
                t.push(c);
            }
        };
        match &mut self.mode {
            Mode::Palette(p) => {
                grow(&mut p.query);
                p.selected = 0;
            }
            Mode::PickModel(p) if p.filter.is_some() => {
                grow(p.filter.as_mut().unwrap());
                p.selected = 0;
            }
            Mode::ListFilter(q) => {
                let mut next = q.clone();
                grow(&mut next);
                return self.apply_list_query(next, true);
            }
            Mode::ChatCompose(t) => {
                grow(t);
                self.chat.draft = t.clone();
            }
            Mode::AgentHandoff(m) if m.editing_note => {
                grow(&mut m.note);
            }
            Mode::Directions(m) if m.adding => {
                for c in add.chars() {
                    if m.draft.chars().count() >= crate::directions::MAX_DIRECTION_CHARS {
                        break;
                    }
                    m.draft.push(c);
                }
            }
            Mode::Steer(t)
            | Mode::NewTask(t, _)
            | Mode::NewThread(t)
            | Mode::ThreadReply(_, t)
            | Mode::ThreadSendBack(_, t)
            | Mode::Note(_, t)
            | Mode::SendBack(_, t)
            | Mode::AcceptReason(_, t) => grow(t),
            _ => {}
        }
        vec![]
    }

    /// A key with no dialog open: the keymap's action (the Diff tab's own keys first there), else a number answering
    /// the question on screen, else Esc clearing the last message. Every action runs through `run_action`, which the
    /// command palette runs too.
    pub(super) fn normal_key(&mut self, key: KeyEvent) -> Vec<Effect> {
        // A terminal pane on screen and not being typed in: its keys go to the shell only once t says so, and never
        // fall through to the workbench's acts (w, n, Enter, a, r…) that a person who thinks they are typing would
        // set off. Moving, tabs, scrolling, copy, help, the palette and quit still work; anything else is refused.
        if self.effective_focus() == Focus::Detail
            && self.tab == Tab::Terminal
            && self.pane_here().is_some()
        {
            let action = self.prefs.settings.keymap.lookup(Scope::Global, &key);
            let layout = |a: Action| {
                crate::keys::SPECS
                    .iter()
                    .any(|s| s.action == a && s.group == crate::keys::Group::Layout)
            };
            let take_agent_ok = action == Some(Action::TakeOverAgent)
                && self.pane_here().is_some_and(|p| {
                    p.drawn && (self.remote_badge.is_some() || p.program != "shell")
                });
            if !action.is_some_and(|a| TERMINAL_PANE_KEYS.contains(&a) || layout(a))
                && !take_agent_ok
            {
                if key.code == KeyCode::Esc {
                    return self.run_action(Action::FocusList);
                }
                let t = self.prefs.settings.keymap.key_words(Action::TakeOver);
                self.say(
                    Tone::Refused,
                    format!("The build shell isn't taking keys: press {t} to type in it."),
                );
                return vec![];
            }
        }
        // When Central Lead chat holds Detail focus, handle its stream-specific keys before global task shortcuts.
        if self.chat_focused() {
            if key.modifiers.contains(KeyModifiers::ALT)
                && matches!(key.code, KeyCode::Up | KeyCode::Down)
            {
                if let (Some(crate::chat::ChatHit::RemoveQueued(id)), Some(chat)) =
                    (self.chat.current_hit(), &self.chat.data)
                {
                    let mut ids: Vec<_> = chat
                        .queued
                        .iter()
                        .filter(|row| row.status == "queued")
                        .map(|row| row.id.to_string())
                        .collect();
                    if let Some(i) = ids.iter().position(|s| *s == id.to_string()) {
                        let j = if key.code == KeyCode::Up {
                            i.saturating_sub(1)
                        } else {
                            i + 1
                        };
                        if i != j && j < ids.len() {
                            let expected = ids.join(",");
                            ids.swap(i, j);
                            return vec![Effect::QueueMove {
                                project: chat.project.clone(),
                                expected,
                                order: ids.join(","),
                            }];
                        }
                    }
                    return vec![];
                }
            }
            if key.code == KeyCode::Char('z') && key.modifiers.contains(KeyModifiers::CONTROL) {
                return self.trigger_chat_take_back();
            }
            match key.code {
                KeyCode::Char(digit @ '1'..='9') if key.modifiers.is_empty() => {
                    let index = (digit as u8 - b'1') as usize;
                    if let Some(hit) = self.chat.numbered_choices.get(index) {
                        if let Some(at) = self.chat.items.iter().position(|item| item == hit) {
                            self.chat.selected_hit = at;
                        }
                        return vec![];
                    }
                }
                KeyCode::Down if key.modifiers.is_empty() && !self.chat.items.is_empty() => {
                    self.chat.select_next_hit();
                    return vec![];
                }
                KeyCode::Up if key.modifiers.is_empty() && !self.chat.items.is_empty() => {
                    self.chat.select_prev_hit();
                    return vec![];
                }
                KeyCode::Char('i')
                    if !key
                        .modifiers
                        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
                {
                    self.mode = Mode::ChatCompose(self.chat.draft.clone());
                    return vec![];
                }
                KeyCode::Char('e')
                    if !key
                        .modifiers
                        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
                {
                    self.chat.tools_expanded = !self.chat.tools_expanded;
                    return vec![];
                }
                KeyCode::Tab | KeyCode::BackTab
                    if self.chat.data.as_ref().is_some_and(|d| d.can_send)
                        && (self.chat.items.is_empty()
                            || (key.code == KeyCode::Tab
                                && self.chat.selected_hit + 1 >= self.chat.items.len())
                            || (key.code == KeyCode::BackTab
                                && self.chat.selected_hit
                                    <= self
                                        .chat
                                        .hits
                                        .first()
                                        .and_then(|(_, hit)| {
                                            self.chat.items.iter().position(|item| item == hit)
                                        })
                                        .unwrap_or(0))) =>
                {
                    self.mode = Mode::ChatCompose(self.chat.draft.clone());
                    return vec![];
                }
                KeyCode::Char(']') | KeyCode::Tab => {
                    self.chat.select_next_hit();
                    return vec![];
                }
                KeyCode::Char('[') | KeyCode::BackTab => {
                    self.chat.select_prev_hit();
                    return vec![];
                }
                _ => {}
            }
        }
        if key.code == KeyCode::Esc
            && key.modifiers.is_empty()
            && self.tab != Tab::Diff
            && !self.chat_focused()
            && !crate::thread::shipping(self)
            && self.thread_selected().is_some_and(|id| {
                self.threads.rows.iter().any(|row| {
                    row.id == id && matches!(row.turn.as_deref(), Some("admitted" | "running"))
                })
            })
        {
            return self.run_action(Action::ThreadStop);
        }
        if key.code == KeyCode::Char('U') && !self.chat_focused() {
            if let Some(id) = self.thread_selected() {
                self.threads.usage_requested = Some(id);
                return vec![Effect::FetchDirectChats];
            }
        }
        // The Diff tab's keys apply only when the Detail panel is focused (never stealing j/k or n from the task list).
        if self.effective_focus() == Focus::Detail && !self.chat_focused() && self.tab == Tab::Diff
        {
            if key.code == KeyCode::Char('O') {
                if let Some(id) = self.thread_selected() {
                    let reply = self
                        .threads
                        .view
                        .as_ref()
                        .filter(|v| v.id == id)
                        .and_then(|v| v.facts.as_ref()?.turn.as_ref()?.end_words.as_deref())
                        .or_else(|| {
                            self.threads
                                .direct_turns
                                .get(&id)?
                                .last()
                                .map(|t| t.assistant_text.as_str())
                        });
                    if let (Some(reply), Some(diff)) =
                        (reply, self.diff.as_ref().filter(|d| d.task == id))
                    {
                        let words: Vec<_> = reply
                            .split(|c: char| !(c.is_alphanumeric() || "._@/-".contains(c)))
                            .collect();
                        if let Some(i) = diff
                            .files
                            .iter()
                            .position(|f| words.iter().any(|w| w.trim_end_matches('.') == f.path))
                        {
                            return self.select_diff_file(i);
                        }
                    }
                    self.say(Tone::Said, "No changed file found in the last reply.");
                    return vec![];
                }
            }
            if key.code == KeyCode::Char('Q') {
                return self.quote_line();
            }
            if let Some(action) = self.prefs.settings.keymap.lookup(Scope::Diff, &key) {
                return self.run_action(action);
            }
        }
        // Roadmap scope keys (checked before Scope::Global once the Slice 4 terminal Roadmap screen is active).
        let roadmap_screen_active = false;
        if roadmap_screen_active {
            if let Some(action) = self.prefs.settings.keymap.lookup(Scope::Roadmap, &key) {
                return self.run_action(action);
            }
        }
        if let Some(action) = self.prefs.settings.keymap.lookup(Scope::Global, &key) {
            return self.run_action(action);
        }
        match key.code {
            KeyCode::Char(c @ '1'..='9') => self.answer_key((c as u8 - b'1') as usize),
            // A result's Diff tab: Esc leaves it (stranger test round 11: also returns focus to the list).
            KeyCode::Esc if self.tab == Tab::Diff => {
                self.leave_diff();
                if self.effective_focus() == Focus::Detail {
                    self.focus = Focus::List;
                }
                self.status = None;
                vec![]
            }
            KeyCode::Esc if self.effective_focus() == Focus::Detail => {
                self.run_action(Action::FocusList)
            }
            // Narrow, a task's panel showing: Esc goes back to the list.
            KeyCode::Esc if self.narrow && !self.narrow_list => {
                self.narrow_list = true;
                self.status = None;
                vec![]
            }
            // List focused with an active text filter: Esc clears the list filter.
            KeyCode::Esc if !self.list_query.is_empty() => {
                self.status = None;
                self.apply_list_query(String::new(), false)
            }
            KeyCode::Esc => {
                self.status = None;
                vec![]
            }
            // A key that means nothing here says so, never nothing at all.
            KeyCode::Char(c)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
                    && !c.is_control() =>
            {
                let palette = self.prefs.settings.keymap.key_words(Action::Palette);
                let words = if palette.is_empty() {
                    format!("{c} does nothing here.")
                } else {
                    format!("{c} does nothing here · {palette} shows every action")
                };
                self.say(Tone::Said, words);
                vec![]
            }
            _ => vec![],
        }
    }

    /// What a palette line does: an action as its key does it, an answer as its number does, a task shown, a project's
    /// tasks listed.
    pub fn run_pick(&mut self, pick: Pick) -> Vec<Effect> {
        match pick {
            Pick::Action(action) => self.run_action(action),
            Pick::ServiceUpdate { check } => {
                self.say(Tone::Said, "Checking Toolroll…");
                vec![Effect::ServiceUpdate { check }]
            }
            Pick::Answer(n) => self.answer_key(n),
            Pick::Task(id) => self.show_task(&id),
            Pick::Project(name) => self.set_filter(Filter::Project(name)),
            Pick::HandOff(person) => match self.selected_item().filter(|i| i.is_task) {
                Some(item) => {
                    let task = item.id.clone();
                    self.say(Tone::Said, format!("Handing task off to {person}…"));
                    vec![Effect::AssignTaskPerson { task, person }]
                }
                None => vec![],
            },
            Pick::PromoteCandidate(candidate_id) => {
                let Some(task) = self
                    .selected_item()
                    .filter(|i| i.is_task)
                    .map(|i| i.id.clone())
                else {
                    return vec![];
                };
                if self
                    .candidates
                    .get(&task)
                    .and_then(|list| list.iter().find(|c| c.id == candidate_id))
                    .is_some_and(|c| c.stale)
                {
                    self.say(
                        Tone::Refused,
                        format!(
                            "Candidate {candidate_id} is stale — run `toolroll handoff rebase {task}` before promoting."
                        ),
                    );
                    return vec![];
                }
                self.say(
                    Tone::Said,
                    format!("Promoting Candidate {candidate_id} into central Run…"),
                );
                vec![Effect::PromoteCandidate { task, candidate_id }]
            }
            Pick::OpenCandidatePr(candidate_id) => {
                let Some(task) = self
                    .selected_item()
                    .filter(|i| i.is_task)
                    .map(|i| i.id.clone())
                else {
                    return vec![];
                };
                self.say(
                    Tone::Said,
                    format!("Queuing pull request for promoted Candidate {candidate_id}…"),
                );
                vec![Effect::OpenCandidatePr { task, candidate_id }]
            }
        }
    }

    /// The palette's keys: typing narrows it, Up and Down (or Ctrl-P / Ctrl-N) move, Enter runs, Esc closes.
    pub(super) fn palette_key(
        &mut self,
        key: KeyEvent,
        mut p: crate::palette::Palette,
    ) -> Vec<Effect> {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let count = crate::palette::matches(self, &p.query).len();
        match key.code {
            KeyCode::Esc => {
                self.mode = Mode::Normal;
                return vec![];
            }
            KeyCode::Enter => {
                let picked = crate::palette::matches(self, &p.query)
                    .get(p.selected)
                    .map(|e| e.pick.clone());
                self.mode = Mode::Normal;
                return match picked {
                    Some(pick) => self.run_pick(pick),
                    None => vec![],
                };
            }
            KeyCode::Up | KeyCode::BackTab => p.selected = p.selected.saturating_sub(1),
            KeyCode::Char('p') if ctrl => p.selected = p.selected.saturating_sub(1),
            KeyCode::Down | KeyCode::Tab => {
                p.selected = (p.selected + 1).min(count.saturating_sub(1))
            }
            KeyCode::Char('n') if ctrl => {
                p.selected = (p.selected + 1).min(count.saturating_sub(1))
            }
            KeyCode::PageUp => p.selected = p.selected.saturating_sub(10),
            KeyCode::PageDown => p.selected = (p.selected + 10).min(count.saturating_sub(1)),
            KeyCode::Backspace => {
                p.query.pop();
                p.selected = 0;
            }
            KeyCode::Char(c) if !ctrl => {
                if p.query.chars().count() < 200 {
                    p.query.push(c);
                }
                p.selected = 0;
            }
            _ => {}
        }
        self.mode = Mode::Palette(p);
        vec![]
    }

    /// Live list filter (`/` while List is focused): typing narrows the Work list immediately, Up/Down move through
    /// matches, Enter keeps the filter and focuses the selected task, and Esc clears it.
    pub(super) fn list_filter_key(&mut self, key: KeyEvent, mut q: String) -> Vec<Effect> {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Esc => {
                self.mode = Mode::Normal;
                self.status = None;
                return self.apply_list_query(String::new(), false);
            }
            KeyCode::Enter => {
                self.mode = Mode::Normal;
                if !self.items.is_empty() {
                    return self.run_action(Action::Open);
                }
                return vec![];
            }
            KeyCode::Down => return self.select(self.selected + 1),
            KeyCode::Char('n') if ctrl => return self.select(self.selected + 1),
            KeyCode::Up => return self.select(self.selected.saturating_sub(1)),
            KeyCode::Char('p') if ctrl => return self.select(self.selected.saturating_sub(1)),
            KeyCode::Backspace => {
                q.pop();
            }
            KeyCode::Char('u') if ctrl => {
                q.clear();
            }
            KeyCode::Char(c)
                if !ctrl && !c.is_control() && q.chars().count() < crate::search::MAX_QUERY =>
            {
                q.push(c);
            }
            _ => {}
        }
        self.apply_list_query(q, true)
    }

    pub(super) fn apply_list_query(&mut self, query: String, stay_in_mode: bool) -> Vec<Effect> {
        let before = self.selected_id();
        self.list_query = query.clone();
        if stay_in_mode {
            self.mode = Mode::ListFilter(query);
        }
        self.items = self.filtered();
        self.selected = before
            .as_ref()
            .and_then(|id| self.items.iter().position(|i| &i.id == id))
            .unwrap_or(0)
            .min(self.items.len().saturating_sub(1));
        if self.selected_id() != before {
            return self.selection_changed();
        }
        vec![]
    }

    /// A key while searching (search.rs): typing builds the query; Enter keeps it and n / N step through the matches;
    /// Esc leaves. Only these keys, while it is open.
    pub(super) fn search_key(
        &mut self,
        key: KeyEvent,
        mut s: crate::search::Search,
    ) -> Vec<Effect> {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let mut step: i64 = 0;
        match key.code {
            KeyCode::Esc => {
                self.mode = Mode::Normal;
                self.search = None;
                self.status = None;
                return vec![];
            }
            KeyCode::Enter if s.typing => {
                s.typing = false;
            }
            KeyCode::Enter => {
                // Done: the matches stay lit until Esc or another task.
                self.mode = Mode::Normal;
                self.search = Some(s);
                return vec![];
            }
            KeyCode::Backspace if s.typing => {
                s.query.pop();
                s.at = 0;
            }
            KeyCode::Char('n') if !s.typing && !ctrl => step = 1,
            KeyCode::Char('N') if !s.typing && !ctrl => step = -1,
            KeyCode::Char(c) if s.typing && !ctrl => {
                if s.query.chars().count() < crate::search::MAX_QUERY && !c.is_control() {
                    s.query.push(c);
                }
                s.at = 0;
            }
            _ => {}
        }
        // Find, and move the pane to, the current match.
        let lines = crate::search::pane_text(self)
            .map(|(_, l)| l)
            .unwrap_or_default();
        let found = crate::search::matching(&lines, &s.query);
        s.count = found.len();
        if found.is_empty() {
            s.at = 0;
        } else {
            let n = found.len() as i64;
            s.at = (s.at as i64 + step).rem_euclid(n) as usize;
            self.show_line(found[s.at], lines.len());
        }
        self.search = Some(s.clone());
        self.mode = Mode::Search(s);
        vec![]
    }

    /// Bring line `i` (of `total`) of the focused pane into view.
    pub(super) fn show_line(&mut self, i: usize, total: usize) {
        if self.chat_focused() {
            self.chat.follow = false;
            self.chat.scroll = i.saturating_sub(2);
            return;
        }
        if self.thread_selected().is_some() && self.tab != Tab::Diff {
            self.follow = false;
            self.scroll = total.saturating_sub(i + 3);
            return;
        }
        match self.tab {
            // Live: a line above the output is always on screen; one in the output is scrolled to.
            Tab::Live if i < self.live_head_lines => {}
            Tab::Live => {
                self.follow = false;
                self.scroll = total.saturating_sub(i + 3);
            }
            Tab::Diff => self.diff_cursor = i.min(self.rows.len().saturating_sub(1)),
            Tab::Terminal => {
                if let Some(pane) = self.term.as_mut().filter(|p| !p.sensitive) {
                    let up = total.saturating_sub(i + 3) as i64;
                    pane.scroll_by(up - pane.scroll as i64);
                } else {
                    self.follow = false;
                    self.scroll = total.saturating_sub(i + 3);
                }
            }
            Tab::Steps => {
                self.step_nav.offset = i;
                self.step_nav.reveal = false;
            }
        }
    }

    /// `1`-`9`: an answer to the question on screen (a thread's, or a task's), pinned and shown before it is sent.
    pub(super) fn answer_key(&mut self, n: usize) -> Vec<Effect> {
        let item = self.selected_item().cloned();
        if item.as_ref().is_some_and(|i| i.thread) {
            let picked = match self.threads.view.as_ref() {
                Some(view) => crate::thread::pin(view, n),
                None => Err("Reading this thread…".to_string()),
            };
            match picked {
                Ok(pin) => {
                    self.status = None;
                    self.mode = Mode::ConfirmThread(pin);
                    self.thread_shown = false;
                    self.thread_scroll = 0;
                }
                Err(why) => self.say(Tone::Refused, why),
            }
            return vec![];
        }
        match item.as_ref().and_then(|i| i.question()) {
            Some(q) if n < q.options.len() => {
                let o = &q.options[n];
                self.confirm_scroll = 0;
                self.answer_shown = false;
                self.mode = Mode::ConfirmAnswer(AnswerPin {
                    task: item.as_ref().unwrap().id.clone(),
                    index: n,
                    question: q.id,
                    option: o.id.clone(),
                    label: o.label.clone(),
                });
                self.answer_shown = false;
                vec![]
            }
            Some(_) => {
                self.say(Tone::Refused, format!("There's no answer {}.", n + 1));
                vec![]
            }
            None => {
                self.say(Tone::Refused, "No question is waiting on this task.");
                vec![]
            }
        }
    }

    /// New task: one line, in this terminal's project, to the agent that takes new work.
    pub(super) fn open_new_task(&mut self) -> Vec<Effect> {
        self.mode = Mode::NewTask(String::new(), false);
        // Who it goes to is said on the line: read it when it isn't known yet.
        if self.agents.is_none() && !self.fetching_agents {
            self.fetching_agents = true;
            return vec![Effect::FetchAgents];
        }
        vec![]
    }

    fn confirm_enter_key(
        &mut self,
        code: KeyCode,
        cancel_msg: &'static str,
        on_enter: impl FnOnce(&mut Self) -> Vec<Effect>,
    ) -> Vec<Effect> {
        self.mode = Mode::Normal;
        if code == KeyCode::Enter {
            on_enter(self)
        } else {
            self.say(Tone::Said, cancel_msg);
            vec![]
        }
    }
}

fn scroll_modal_key(scroll: &mut usize, code: KeyCode, page: usize) -> bool {
    match code {
        KeyCode::Char('j') | KeyCode::Down => {
            *scroll = scroll.saturating_add(1);
            true
        }
        KeyCode::Char('k') | KeyCode::Up => {
            *scroll = scroll.saturating_sub(1);
            true
        }
        KeyCode::Char(' ') | KeyCode::PageDown => {
            *scroll = scroll.saturating_add(page);
            true
        }
        KeyCode::PageUp => {
            *scroll = scroll.saturating_sub(page);
            true
        }
        _ => false,
    }
}
