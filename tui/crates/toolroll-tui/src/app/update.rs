use super::*;

impl App {
    pub fn update(&mut self, msg: Msg) -> Vec<Effect> {
        if matches!(
            msg,
            Msg::Signal(LiveSignal::Ended) | Msg::Work(Err(ApiError::Unreachable(_)))
        ) {
            crate::direct::lost(self);
        }
        let fx = self.update_here(msg);
        crate::direct::guard(self);
        fx
    }

    fn update_here(&mut self, msg: Msg) -> Vec<Effect> {
        match msg {
            Msg::AccountTheme(result) => {
                if !self.theme_changed {
                    match result {
                        Ok(Some(id)) => {
                            self.prefs.apply_account_theme(&id);
                            self.line_cache = None;
                        }
                        Ok(None) => {}
                        Err(_) => self.say(Tone::Refused, "Couldn't load your account theme."),
                    }
                }
                vec![]
            }
            Msg::ThemeSaved(id, result) => {
                if self.prefs.settings.theme.palette_id() == id {
                    match result {
                        Ok(()) => self.say(Tone::Said, "Theme saved to your account."),
                        Err(_) => self.say(
                            Tone::Refused,
                            "Theme changed here only. Select it again to retry sync.",
                        ),
                    }
                }
                vec![]
            }
            Msg::Work(Ok(rows)) => self.got_work(rows),
            Msg::ServiceUpdate(read) => {
                match read {
                    Ok(s) => {
                        let page = if s.state == "idle" {
                            ""
                        } else {
                            " Review in Settings → Updates."
                        };
                        self.say(
                            Tone::Said,
                            format!("{}. {}{}", s.primary, s.secondary, page),
                        );
                        self.service_update = Some(s);
                    }
                    Err(ApiError::SessionEnded) => return self.failed(ApiError::SessionEnded),
                    Err(error) => {
                        self.service_update = None;
                        self.say(Tone::Refused, format!("Update status unavailable. {error}"));
                    }
                }
                vec![]
            }
            Msg::Agents(read) => {
                self.fetching_agents = false;
                match read {
                    Ok(read) => {
                        self.agents = Some(read);
                        crate::agents::on_agents(self);
                        crate::handoff::on_agents_loaded(self);
                        crate::chat_providers::on_agents_loaded(self);
                        self.threads.refresh_agent_picker(self.agents.as_ref());
                    }
                    // Only an ended session matters here: the lines are a first-run nicety, never a reason to stop.
                    Err(ApiError::SessionEnded) => return self.failed(ApiError::SessionEnded),
                    Err(e) if self.agents_screen.as_ref().is_some_and(|s| s.checking) => {
                        if let Some(s) = self.agents_screen.as_mut() {
                            s.checking = false;
                        }
                        self.say(Tone::Refused, format!("Agent check failed. {e}"));
                    }
                    Err(_) => {}
                }
                vec![]
            }
            Msg::Work(Err(e)) => {
                self.fetching_work = false;
                self.failed(e)
            }
            Msg::Result(task, read) => {
                if self.selected_id().as_deref() == Some(task.as_str()) {
                    match read {
                        Ok(result) => {
                            self.result = result;
                            self.result_problem = None;
                        }
                        Err(ApiError::SessionEnded) => return self.failed(ApiError::SessionEnded),
                        Err(e) => {
                            self.result = None;
                            self.result_problem = Some(format!(
                                "Report unavailable: {e}. Press w to open the result."
                            ));
                        }
                    }
                }
                vec![]
            }
            Msg::Steps(task, Ok(mut steps)) => {
                // A cancelled or finished task waits on nothing: no hold to resume, no next try (whatever a read says).
                if matches!(steps.task.state.as_str(), "cancelled" | "done") {
                    steps.held = None;
                    steps.waiting = None;
                }
                // A watched panel's task (panes.rs), besides or instead of the selected one.
                let mut watched = self.watch_steps(&task, &steps);
                if !watched.is_empty() || self.panes.watches().any(|w| w.task == task) {
                    self.facts.learn(&steps);
                    watched.push(Effect::Watch(self.rooms()));
                }
                if self.selected_id().as_deref() != Some(task.as_str()) {
                    return watched;
                }
                let before = self.transcript_run();
                self.facts.learn(&steps);
                self.status_follows(&steps);
                // The list says what the newest read says about this task's wait (held: none; due: the new time).
                let wait = steps.waiting.as_ref().map(|w| w.facts());
                for i in self
                    .all_items
                    .iter_mut()
                    .chain(self.items.iter_mut())
                    .filter(|i| i.id == steps.task.id || i.id == steps.task.root)
                {
                    i.waiting = wait.clone();
                }
                // Its row still says it is at work while its steps say the build is over (a result waiting, or nothing
                // running): the work list is read again now, once for this situation, so the row's word follows.
                let row_stale = self
                    .all_items
                    .iter()
                    .find(|i| i.id == steps.task.id)
                    .is_some_and(|i| i.section == Section::Working)
                    && steps.live_run.is_none()
                    && (steps.review.is_some() || steps.failure.is_some());
                let situation = situation_of(&steps);
                let refetch_row = row_stale
                    && !self.fetching_work
                    && self.row_refetched.as_ref()
                        != Some(&(steps.task.id.clone(), situation.clone()));
                if refetch_row {
                    self.row_refetched = Some((steps.task.id.clone(), situation));
                }
                self.steps = Some(steps);
                self.steps_unreadable = None;
                self.check_pins();
                let mut fx = vec![];
                if refetch_row {
                    fx.push(Effect::FetchWork);
                    self.fetching_work = true;
                }
                let run = self.transcript_run();
                if run != before || self.transcript.run != run {
                    self.transcript = Transcript {
                        run,
                        ..Transcript::default()
                    };
                    self.expanded_folds.clear();
                    self.line_cache = None;
                    self.follow = true;
                    self.scroll = 0;
                    self.fetching_live = false;
                    if let Some(run) = run {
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
                        self.fetching_live = true;
                    }
                    if run != before {
                        fx.push(Effect::FetchOverview(task.clone()));
                    }
                }
                // The Diff tab follows the result waiting or the live running build (and falls back cleanly once finished).
                let waiting = self
                    .steps
                    .as_ref()
                    .and_then(|s| s.review.as_ref())
                    .map(|r| r.run);
                let live_run = self.steps.as_ref().and_then(|s| s.live_run);
                if self.tab == Tab::Diff {
                    if waiting.is_some()
                        && self.diff.as_ref().map(|d| d.run) != Some(waiting)
                        && self.diff_wanted.as_ref().map(|a| a.run) != Some(waiting)
                    {
                        self.diff_is_live = false;
                        fx.push(self.ask_diff(task.clone()));
                    } else if waiting.is_none() && live_run.is_some() {
                        if (!self.diff_is_live
                            || self.diff.as_ref().map(|d| d.run) != Some(live_run))
                            && self.diff_wanted.as_ref().map(|a| a.run) != Some(live_run)
                        {
                            fx.push(self.ask_diff(task.clone()));
                        }
                    } else if live_run.is_none() && self.diff_is_live {
                        self.diff_is_live = false;
                        fx.push(self.ask_diff(task.clone()));
                    }
                }
                fx.push(Effect::Watch(self.rooms()));
                fx.extend(
                    watched
                        .into_iter()
                        .filter(|e| !matches!(e, Effect::Watch(_))),
                );
                // A `t` or `i` pressed before these steps were read: the same take-over now (its confirm first), only
                // while the person is still on this task's Terminal tab with no dialog open.
                if let Some((wanted, agent)) = self.take_over_wanted.take() {
                    if wanted == task && self.tab == Tab::Terminal && self.mode == Mode::Normal {
                        fx.extend(if agent {
                            self.take_over_agent()
                        } else {
                            self.take_over()
                        });
                    }
                }
                if let Some(link) = self
                    .step_nav
                    .pending
                    .take()
                    .filter(|_| self.mode == Mode::Normal)
                {
                    fx.extend(self.open_step(&link));
                }
                fx
            }
            Msg::Steps(task, Err(ApiError::Contract(_))) => self.steps_unreadable(task),
            Msg::Steps(_, Err(e)) => self.read_failed(e),
            Msg::Overview(task, overview) => {
                if self.selected_id().as_deref() == Some(task.as_str())
                    && self.selected_item().is_some_and(|i| i.is_task && !i.thread)
                {
                    self.overview = overview;
                    self.line_cache = None;
                }
                vec![]
            }
            Msg::Approval(task, read) => self.approval_read(task, read),
            Msg::Presence(snapshot) => {
                self.presence = snapshot;
                if matches!(
                    self.filter,
                    Filter::Mine | Filter::WaitingOnTeam | Filter::Unassigned
                ) {
                    let keep = self.selected_id();
                    self.items = self.filtered();
                    self.selected = keep
                        .and_then(|id| self.items.iter().position(|i| i.id == id))
                        .unwrap_or(0)
                        .min(self.items.len().saturating_sub(1));
                }
                vec![]
            }
            Msg::ApprovalPinged(Ok(res)) => {
                let target = res.url.as_deref().unwrap_or(&res.path);
                if res.channels.is_empty() {
                    self.say(
                        Tone::Said,
                        format!(
                            "Approval link: {target} (pair Web Push or Telegram in /settings for 1-tap pings)"
                        ),
                    );
                } else {
                    self.say(
                        Tone::Said,
                        format!(
                            "Sent approval ping via {} — open on your phone or browser ({target}).",
                            res.channels.join(", ")
                        ),
                    );
                }
                vec![]
            }
            Msg::ApprovalPinged(Err(e)) => self.read_failed(e),
            Msg::TaskHandedOff(Ok(person)) => {
                self.say(Tone::Said, format!("Handed task off to {person}."));
                vec![Effect::FetchWork]
            }
            Msg::TaskHandedOff(Err(e)) => self.read_failed(e),
            Msg::Candidates(task, list) => {
                if list.is_empty() {
                    self.candidates.remove(&task);
                } else {
                    self.candidates.insert(task, list);
                }
                vec![]
            }
            Msg::CandidatePromoted(Ok(outcome)) => {
                let run_words = outcome
                    .run_id
                    .map(|id| format!(" into central Run #{id}"))
                    .unwrap_or_default();
                self.say(
                    Tone::Said,
                    format!(
                        "Promoted Candidate {}{} — central checks queued.",
                        outcome.candidate_id, run_words
                    ),
                );
                vec![Effect::FetchSteps(outcome.task_id), Effect::FetchWork]
            }
            Msg::CandidatePromoted(Err(e)) => self.read_failed(e),
            Msg::CandidatePrOpened(Ok(outcome)) => {
                let pr_words = outcome
                    .publication
                    .pr_number
                    .map(|n| format!("PR #{n}"))
                    .unwrap_or_else(|| "pull request queued".into());
                self.say(
                    Tone::Said,
                    format!(
                        "Candidate {} (Run #{}) → {pr_words}.",
                        outcome.candidate_id, outcome.run_id
                    ),
                );
                vec![Effect::FetchSteps(outcome.task_id), Effect::FetchWork]
            }
            Msg::CandidatePrOpened(Err(e)) => self.read_failed(e),
            Msg::Live(run, file, result) => {
                let mut fx = match (&result, file) {
                    (Ok(window), "main" | "sub") => self.watch_live(run, file, window),
                    (Err(_), "main" | "sub") => {
                        // A watched panel's read that failed is read again at the next poll.
                        for w in self.panes.slots.iter_mut().flatten() {
                            if w.transcript.run == Some(run) {
                                if file == "sub" {
                                    w.fetching_sub = false;
                                } else {
                                    w.fetching = false;
                                }
                            }
                        }
                        vec![]
                    }
                    _ => vec![],
                };
                fx.extend(self.got_live(run, file, result));
                fx
            }
            Msg::Diff(ask, Ok(diff)) => {
                self.diff_is_live = false;
                self.got_diff(ask, diff)
            }
            Msg::Diff(ask, Err(e)) => {
                if self.diff_wanted.as_ref() != Some(&ask) && !fatal(&e) {
                    return vec![];
                }
                self.diff_wanted = None;
                self.read_failed(e)
            }
            Msg::DiffFile(ask, Err(e)) => {
                if self.file_wanted.as_ref() != Some(&ask) && !fatal(&e) {
                    return vec![];
                }
                self.file_wanted = None;
                self.read_failed(e)
            }
            Msg::DiffFile(ask, Ok(file)) => self.got_diff_file(ask, file),
            Msg::LiveRunDiff(ask, Ok(live)) => self.got_live_diff(ask, live),
            Msg::LiveRunDiff(ask, Err(e)) => {
                if fatal(&e) {
                    self.diff_wanted = None;
                    return self.read_failed(e);
                }
                // Live diff unavailable or run just finished (e.g. 404): fall back cleanly to sealed `/t/<id>/diff`.
                self.fallback_sealed_diff(ask)
            }
            Msg::LiveRunDiffFile(ask, Ok(live_file)) => self.got_live_diff_file(ask, live_file),
            Msg::LiveRunDiffFile(ask, Err(e)) => {
                if self.file_wanted.as_ref() != Some(&ask) && !fatal(&e) {
                    return vec![];
                }
                self.file_wanted = None;
                if fatal(&e) {
                    return self.read_failed(e);
                }
                // Fall back to sealed file read if live worktree file went away as the run completed.
                let fallback = ask.clone();
                self.file_wanted = Some(fallback.clone());
                vec![Effect::FetchDiffFile(fallback)]
            }
            Msg::LiveFleet(result) => crate::fleet::on_fleet(self, result),
            Msg::Threads(read) => self.got_threads(read),
            Msg::Thread(id, read) => self.got_thread(id, read),
            Msg::Context(ask, Ok(ctx)) => self.got_context(ask, ctx),
            Msg::Context(ask, Err(e)) => {
                if self.context_wanted.as_ref() != Some(&ask) && !fatal(&e) {
                    return vec![];
                }
                self.context_wanted = None;
                self.read_failed(e)
            }
            Msg::Sent {
                task,
                run,
                text,
                kept,
                result,
            } => self.sent(task, run, text, kept, result),
            Msg::Acted(Ok(ActOutcome::Done(words))) => {
                if std::mem::take(&mut self.accept_sent) {
                    self.leave_diff();
                }
                self.say(Tone::Said, words);
                // An act's answer about this task: followed closely until it moves on (fast_read).
                self.following = self.said_for.as_ref().map(|(t, _)| t.clone());
                self.sent_thread();
                self.refresh()
            }
            Msg::Acted(Ok(ActOutcome::Filed { words, task })) => {
                // The new task is opened once it is listed, and what was said is about it (status_follows: once it
                // changes state, "Building it." goes).
                self.say(Tone::Said, words);
                self.said_for = Some((task.clone(), None));
                self.said_row = None;
                self.following = Some(task.clone());
                self.filed = Some(task);
                self.sent_thread();
                self.refresh()
            }
            Msg::Acted(Ok(ActOutcome::ThreadStarted { words, thread })) => {
                // The new thread is selected once it is listed (got_threads), like a task just filed.
                self.say(Tone::Said, words);
                self.filed = Some(thread);
                self.sent_thread();
                self.refresh()
            }
            Msg::Acted(Ok(ActOutcome::ShipTerms {
                key,
                digest,
                lines,
                laptop,
                command,
            })) => {
                // A Ship's terms: drawn whole on the same sheet a new thread's are, for the thread still selected.
                let Some(thread) = self.thread_selected() else {
                    return vec![];
                };
                self.status = None;
                let mut terms = crate::thread::StartTerms::new(String::new(), None, key, lines);
                terms.ship = Some(crate::thread::ShipPress {
                    thread,
                    digest,
                    laptop,
                    command,
                });
                self.mode = Mode::StartThread(terms);
                vec![]
            }
            Msg::Acted(Ok(ActOutcome::Refused(words))) => {
                // Too long for the status line (stranger 17): said there, and shown whole on the sheet a command's
                // answer uses, with nothing to copy.
                let cut = self.cut_on_status_line(&words);
                self.say(Tone::Refused, words.clone());
                crate::thread::keep_refused_reply(self);
                self.sent_thread();
                let fx = self.refresh();
                if cut && matches!(self.mode, Mode::Normal | Mode::Sending(_)) {
                    self.mode = Mode::CommandSheet {
                        words,
                        command: String::new(),
                        refused: true,
                        scroll: 0,
                    };
                }
                fx
            }
            Msg::Acted(Ok(ActOutcome::Commanded {
                words,
                command,
                refused,
            })) => {
                // Said as Done or Refused is, and shown whole on a sheet (everyday-9 C2): a long command never ends cut
                // off on the status line, the only place it was shown before.
                let fx = if refused {
                    self.say(Tone::Refused, words.clone());
                    crate::thread::keep_refused_reply(self);
                    self.sent_thread();
                    self.refresh()
                } else {
                    self.say(Tone::Said, words.clone());
                    self.following = self.said_for.as_ref().map(|(t, _)| t.clone());
                    self.sent_thread();
                    self.refresh()
                };
                if matches!(self.mode, Mode::Normal | Mode::Sending(_)) {
                    self.mode = Mode::CommandSheet {
                        words,
                        command,
                        refused,
                        scroll: 0,
                    };
                }
                fx
            }
            Msg::Acted(Ok(ActOutcome::BuilderPassword { task, setup })) => {
                self.say(
                    Tone::Refused,
                    "Builder unchanged. Toolroll requires a password for this change.",
                );
                if self.mode == Mode::Normal && self.builder_task().as_deref() == Some(&task) {
                    self.mode = Mode::BuilderPassword { task, setup };
                }
                vec![]
            }
            Msg::Acted(Ok(ActOutcome::NextStep { words, next })) => {
                // Said in the console's words; the next step's page and command one key away. The first message
                // waits for T after the setup (never sent by itself).
                self.say(Tone::Refused, words);
                self.sent_thread();
                if let Some(asked) = self.thread_asked.take() {
                    self.thread_draft = Some(asked);
                }
                self.mode = Mode::ThreadNext(next);
                vec![]
            }
            Msg::Acted(Ok(ActOutcome::LandTerms { key, lines })) => {
                // What landing does, in the console's words: confirmed on Enter, for the task still selected.
                let Some(task) = self.land_here() else {
                    return vec![];
                };
                self.status = None;
                self.mode = Mode::ConfirmLand {
                    task,
                    key,
                    lines: lines.into_iter().map(|l| clean(&l)).collect(),
                };
                vec![]
            }
            Msg::Acted(Ok(ActOutcome::ThreadTerms { key, lines })) => {
                self.status = None;
                self.mode = Mode::StartThread(crate::thread::StartTerms::new(
                    self.filing.clone(),
                    self.project.clone(),
                    key,
                    lines,
                ));
                vec![]
            }
            Msg::Acted(Ok(ActOutcome::Terms {
                preview,
                digest,
                terms,
            })) => {
                let title = self.filing.clone();
                self.status = None;
                self.build_unfold = false;
                self.mode = Mode::Build {
                    title,
                    preview,
                    digest,
                    terms: terms.into_iter().map(|(l, w)| (clean(&l), w)).collect(),
                    scroll: 0,
                    seen_end: false,
                };
                vec![]
            }
            Msg::Acted(Err(e)) => {
                let fx = self.failed(e);
                crate::thread::keep_refused_reply(self);
                self.sent_thread();
                fx
            }
            Msg::Signal(signal) => self.signal(signal),
            Msg::Said(words) => {
                self.say(Tone::Said, words);
                vec![]
            }
            Msg::Tick => self.tick(),
            Msg::TermOpened { task, run, result } => self.term_opened(task, run, result),
            Msg::Term(id, event) => self.term_event(id, event),
            Msg::TaskBuilder(task, read) => {
                if !matches!(&self.mode, Mode::TaskBuilder { task: asked, form: None, .. } if asked == &task)
                {
                    return vec![];
                }
                match read {
                    Ok(toolroll_api::BuilderPicker::Password { setup })
                        if self.builder_task().as_deref() == Some(&task) =>
                    {
                        self.mode = Mode::BuilderPassword { task, setup };
                    }
                    Ok(toolroll_api::BuilderPicker::Choices(form))
                        if self.builder_task().as_deref() == Some(task.as_str()) =>
                    {
                        let index = form
                            .choices
                            .iter()
                            .position(|v| Some(v) == form.current.as_ref())
                            .unwrap_or(0);
                        self.mode = Mode::TaskBuilder {
                            task,
                            form: Some(form),
                            index,
                        };
                    }
                    Ok(_) => {
                        self.mode = Mode::Normal;
                        self.say(Tone::Refused, TASK_CHANGED);
                    }
                    Err(e) => {
                        self.mode = Mode::Normal;
                        return self.failed(e);
                    }
                }
                vec![]
            }
            Msg::Models(read) => crate::agents::on_models(self, read),
            Msg::LeadChat(read) => match read {
                Ok(chat) => {
                    // If a proposal confirmation dialog is open, verify the pinned proposal still matches.
                    if let Mode::ConfirmProposal(pin) = &self.mode {
                        let still = chat.messages.iter().find_map(|m| {
                            m.cards
                                .iter()
                                .find(|c| c.id == pin.id && !c.data && c.state == "pending")
                        });
                        let same = still.is_some_and(|c| {
                            c.lines.iter().map(|l| clean(l)).collect::<Vec<_>>() == pin.lines
                        });
                        if !same {
                            self.mode = Mode::Normal;
                            self.say(Tone::Refused, "This proposal changed — look again.");
                        }
                    }
                    self.chat.apply_data(chat);
                    let mut fx = vec![Effect::Watch(self.rooms())];
                    fx.extend(crate::chat_providers::offer_recovery(self));
                    fx
                }
                Err(ApiError::SessionEnded) => self.failed(ApiError::SessionEnded),
                Err(e) => {
                    self.chat.loading = false;
                    self.chat.error = Some(e.to_string());
                    vec![]
                }
            },
            Msg::LeadProvidersChecked(result) => {
                self.chat.checking_providers = false;
                match result {
                    Ok(agents) => self.chat.checked_providers = Some(agents),
                    Err(ApiError::SessionEnded) => return self.failed(ApiError::SessionEnded),
                    Err(e) => self.chat.provider_problem = Some(clean(&e.to_string())),
                }
                vec![]
            }
            Msg::LeadSwitched(plan, result) => {
                self.chat.switching_provider = false;
                match result {
                    Ok(toolroll_api::ActOutcome::Done(said)) => {
                        let label = plan.header_label();
                        self.chat.active_coordinator = Some(label.clone());
                        if matches!(self.mode, Mode::LeadProviders(_)) {
                            self.mode = if self.chat_visible() {
                                Mode::ChatCompose(self.chat.draft.clone())
                            } else {
                                Mode::Normal
                            };
                        }
                        // The engine's own words when it says what changed (a paid lead's price and cap).
                        let words = if said.starts_with("The lead now uses") {
                            said
                        } else {
                            format!(
                                "Coordinator switched to {label}. Send your message when ready."
                            )
                        };
                        self.say(Tone::Said, words);
                        vec![Effect::FetchLeadChat]
                    }
                    Err(ApiError::SessionEnded) => self.failed(ApiError::SessionEnded),
                    other => {
                        let words = match other {
                            Ok(toolroll_api::ActOutcome::Refused(s)) => s,
                            Err(e) => e.to_string(),
                            _ => "The console did not confirm the provider change.".into(),
                        };
                        self.chat.provider_problem = Some(clean(&words));
                        self.say(Tone::Refused, clean(&words));
                        vec![]
                    }
                }
            }
            Msg::HandoffPreview(task_id, result) => {
                crate::handoff::on_preview(self, task_id, result)
            }
            Msg::AgentHandedOff(result) => crate::handoff::on_handed_off(self, result),
            Msg::DirectChats(result) => {
                if let Some(id) = self.threads.usage_requested.take() {
                    if self.thread_selected().as_ref() == Some(&id) {
                        let usage = result.as_ref().ok().and_then(|list| {
                            list.threads.iter().find(|row| row.id == id)?.usage.as_ref()
                        });
                        if let Some(u) = usage {
                            let cost = u
                                .cost_usd
                                .map(|n| format!("  ~${n:.4}"))
                                .unwrap_or_default();
                            self.say(
                                Tone::Said,
                                format!(
                                    "Input {}  Cached {}  Output {}{cost}",
                                    u.input_tokens, u.cache_read_tokens, u.output_tokens
                                ),
                            );
                        } else {
                            self.say(Tone::Refused, "No token usage available for this thread.");
                        }
                    }
                }
                match result {
                    Ok(list) => {
                        self.threads.direct_chats_available = list.available;
                        self.threads.direct_chats_asked = list.available;
                        // `T` pressed before this was known: the message being typed goes to a Direct Chat too.
                        if matches!(self.mode, Mode::NewThread(_)) {
                            self.threads.agent_picker.explicit = list.available;
                        }
                        self.threads.direct_models = list.models;
                        self.threads.refresh_agent_picker(self.agents.as_ref());
                    }
                    Err(ApiError::SessionEnded) => return self.failed(ApiError::SessionEnded),
                    Err(_) => self.threads.direct_chats_asked = false,
                }
                vec![]
            }
            Msg::DirectChat(ask, result) => crate::direct::got(self, ask, result),
            Msg::DirectAnswered(ask, result) => crate::direct::answered(self, ask, result),
            Msg::DirectChatList(gen, result) => crate::direct::got_list(self, gen, result),
            Msg::DirectChatStarted { provider, result } => match result {
                Ok(toolroll_api::DirectChatStarted::Started { thread_id, .. }) => {
                    let name = toolroll_api::agent_display_name(&provider);
                    self.say(
                        Tone::Said,
                        format!("Started Direct Chat session with {name}."),
                    );
                    let mut fx = self.refresh();
                    // Opened here: it is where the agent's questions are answered. A box being typed in stays.
                    if self.mode == Mode::Normal && self.remote_badge.is_none() {
                        fx.extend(crate::direct::open(self, thread_id));
                    }
                    fx
                }
                Ok(toolroll_api::DirectChatStarted::Refused { error, .. }) => {
                    self.say(Tone::Refused, clean(&error));
                    vec![]
                }
                Err(e) => self.failed(e),
            },
            Msg::DirectChatModelSwitched {
                thread_id,
                provider,
                model,
                effort,
                result,
            } => match result {
                Ok(toolroll_api::DirectChatMutated::Ok { said, .. }) => {
                    let name = toolroll_api::agent_display_name(&provider);
                    let eff_tag = effort
                        .as_deref()
                        .filter(|e| !e.trim().is_empty())
                        .map(|e| format!(" ({e})"))
                        .unwrap_or_default();
                    let msg = if said.trim().is_empty() {
                        format!("Switched to {name} · {model}{eff_tag}.")
                    } else {
                        clean(&said)
                    };
                    self.say(Tone::Said, msg);
                    if !crate::thread::turn_working(self, &thread_id) {
                        self.threads.settle_pending_switch(&thread_id, false);
                    }
                    vec![Effect::FetchThreads]
                }
                Ok(toolroll_api::DirectChatMutated::Refused { error, .. }) => {
                    self.threads.pending_switches.remove(&thread_id);
                    self.say(Tone::Refused, clean(&error));
                    vec![]
                }
                Err(ApiError::SessionEnded) => self.failed(ApiError::SessionEnded),
                Err(e) => {
                    self.threads.pending_switches.remove(&thread_id);
                    self.say(Tone::Refused, clean(&e.to_string()));
                    vec![]
                }
            },
            Msg::ChatSent(result) => {
                self.chat.sending = false;
                match result {
                    Ok(ChatSendOutcome::Accepted { queued, .. }) => {
                        if let Some(ref mut tb) = self.chat.take_back {
                            tb.sent_at = self.now;
                        } else if let Some(text) = self.chat.last_submission.clone() {
                            let project = self.chat.data.as_ref().and_then(|d| d.project.clone());
                            self.chat.take_back = Some(crate::chat::TakeBackWindow {
                                text,
                                sent_at: self.now,
                                project,
                                message_id: None,
                            });
                        }
                        self.say(
                            Tone::Said,
                            if queued {
                                "Queued for Lead (Ctrl-Z takes back for 60s)."
                            } else {
                                "Submitted to Lead (Ctrl-Z takes back for 60s)."
                            },
                        );
                        self.chat.loading = true;
                        vec![Effect::FetchLeadChat, Effect::Watch(self.rooms())]
                    }
                    Ok(ChatSendOutcome::Refused(words)) => {
                        crate::chat_providers::restore_submission(self);
                        self.chat.optimistic_sent = None;
                        self.chat.take_back = None;
                        self.say(Tone::Refused, words);
                        vec![Effect::FetchLeadChat]
                    }
                    Err(e) => {
                        crate::chat_providers::restore_submission(self);
                        self.chat.optimistic_sent = None;
                        self.chat.take_back = None;
                        self.failed(e)
                    }
                }
            }
            Msg::ChatTakenBack(result) => {
                self.chat.taking_back = false;
                match result {
                    Ok(toolroll_api::ChatTakeBackOutcome::TakenBack { restored_text, .. }) => {
                        let fallback = self
                            .chat
                            .take_back
                            .take()
                            .map(|t| t.text)
                            .unwrap_or_default();
                        let text = if restored_text.trim().is_empty() {
                            fallback
                        } else {
                            restored_text
                        };
                        self.chat.optimistic_sent = None;
                        self.chat.draft = text.clone();
                        if self.chat_focused() {
                            self.mode = Mode::ChatCompose(text);
                        }
                        self.say(Tone::Said, "Message taken back — restored to composer.");
                        vec![Effect::FetchLeadChat]
                    }
                    Ok(toolroll_api::ChatTakeBackOutcome::Unsupported) => {
                        let fallback = self
                            .chat
                            .take_back
                            .take()
                            .map(|t| t.text)
                            .unwrap_or_default();
                        self.chat.optimistic_sent = None;
                        if !fallback.is_empty() && self.chat.draft.trim().is_empty() {
                            self.chat.draft = fallback.clone();
                            if self.chat_focused() {
                                self.mode = Mode::ChatCompose(fallback);
                            }
                        }
                        self.say(
                            Tone::Said,
                            "Server does not support take-back — copied last message back into composer.",
                        );
                        vec![]
                    }
                    Ok(toolroll_api::ChatTakeBackOutcome::Refused(words)) => {
                        self.chat.take_back = None;
                        self.say(Tone::Refused, clean(&words));
                        vec![Effect::FetchLeadChat]
                    }
                    Err(e) => self.failed(e),
                }
            }
            Msg::Directions(result) => crate::directions::on_listed(self, result),
            Msg::DirectionAdded {
                text,
                scope,
                result,
            } => crate::directions::on_added(self, text, scope, result),
            Msg::ProposalActed { result, .. } => match result {
                Ok(ProposalActOutcome::Done { said, task_id }) => {
                    self.say(Tone::Said, said);
                    if let Some(id) = task_id {
                        self.filed = Some(id);
                    }
                    vec![Effect::FetchLeadChat, Effect::FetchWork]
                }
                Ok(ProposalActOutcome::Refused(words)) => {
                    self.say(Tone::Refused, words);
                    vec![Effect::FetchLeadChat]
                }
                Err(e) => self.failed(e),
            },
        }
    }

    /// `failed`, for the Agents screen (agents.rs).
    pub(crate) fn failed_pub(&mut self, e: ApiError) -> Vec<Effect> {
        self.failed(e)
    }

    pub(super) fn failed(&mut self, e: ApiError) -> Vec<Effect> {
        // (A stale read's error is dropped by its caller unless it ends the session: see `fatal`.)
        match e {
            ApiError::SessionEnded => {
                self.mode = Mode::Fatal("Session ended: run toolroll again.".into(), EXIT_ENDED);
                vec![]
            }
            ApiError::Contract(words) => {
                self.mode = Mode::Fatal(
                    format!("{words} Run toolroll again after updating."),
                    EXIT_CLASSIC,
                );
                vec![]
            }
            other => {
                self.say(Tone::Refused, other.to_string());
                vec![]
            }
        }
    }

    /// Re-read what's on screen after an act.
    pub(super) fn refresh(&mut self) -> Vec<Effect> {
        let mut fx = self.fetch_work();
        if self.agents_screen.is_some() {
            fx.push(Effect::FetchModels);
        }
        fx.extend(self.poll_thread());
        if let Some(id) = self
            .selected_item()
            .filter(|i| i.is_task && !i.thread)
            .map(|i| i.id.clone())
        {
            fx.push(Effect::FetchSteps(id.clone()));
            fx.push(Effect::FetchOverview(id.clone()));
            if self.tab == Tab::Diff {
                fx.push(self.ask_diff(id));
            }
        }
        fx
    }

    pub(super) fn fetch_work(&mut self) -> Vec<Effect> {
        if self.fetching_work {
            self.work_again = true;
            return vec![];
        }
        self.fetching_work = true;
        vec![Effect::FetchWork]
    }

    pub(super) fn got_work(&mut self, rows: WorkRows) -> Vec<Effect> {
        self.fetching_work = false;
        let before = self.selected_id();
        let selected_before = before.clone();
        self.project_name = clean(&rows.project_name);
        // The first-run steps the welcome offers aren't counted as needing you (covered_by_welcome).
        let covered = rows
            .needs
            .iter()
            .flat_map(|g| g.rows.iter())
            .filter(|n| covered_by_welcome(n))
            .count() as i64;
        self.work_needs = (rows.needs_count - covered).max(0);
        self.needs_count = self.work_needs;
        self.spend = rows.spend.clone();
        self.limits = rows.limits.clone().unwrap_or_default();
        let was: std::collections::HashMap<String, Seen> = self
            .all_items
            .iter()
            .map(|i| (i.id.clone(), Seen::of(i)))
            .collect();
        self.all_items = items_of(&rows);
        self.all_items.extend(self.threads.items());
        sort_sections(&mut self.all_items);
        self.recount_needs();
        // Unread: any change of a task's state you didn't see (it isn't the one open now): it finished, failed, an
        // attempt started or ended, a retry in the background failed (its next try moved), a question came or was
        // answered. It stays marked until it is opened (viewstate.rs keeps it).
        if self.loaded {
            for i in self.all_items.iter().filter(|i| i.is_task && !i.thread) {
                let Some(seen) = was.get(&i.id) else {
                    continue;
                };
                if *seen != Seen::of(i) && before.as_deref() != Some(i.id.as_str()) {
                    self.unread.insert(i.id.clone());
                }
            }
        }
        // The status line's task, in its Work row: any change there (Working, Waiting to retry, Ready, a final word)
        // moves it on, as a change in its steps would (row_seen).
        self.row_seen();
        let first = !self.loaded;
        // Where the last run left off: its filter and layout, then its task (state.rs).
        let restore = if first { self.restore.take() } else { None };
        if let Some(r) = &restore {
            self.filter = r.filter.clone();
        }
        self.items = self.filtered();
        self.check_pins();
        let mut fx = vec![];
        // Each change once (a task starts waiting on you, finishes or fails), in our own words (notify.rs).
        let notify = self.prefs.settings.notify;
        fx.extend(
            self.notifier
                .observe(&self.all_items, notify, self.now)
                .map(Effect::Notify),
        );
        self.loaded = true;
        let before = match restore.as_ref().and_then(|r| r.task.clone()) {
            Some(task) if self.items.iter().any(|i| i.id == task) => Some(task),
            _ => before,
        };
        // A task just filed here: selected once listed (a filter that hides it set aside), its detail shown.
        let before = match self.filed.clone() {
            Some(task) if self.all_items.iter().any(|i| i.id == task) => {
                self.filed = None;
                if !self.items.iter().any(|i| i.id == task) {
                    self.filter = Filter::All;
                    self.items = self.filtered();
                }
                Some(task)
            }
            _ => before,
        };
        // Keep the same task selected when it is still listed.
        self.selected = before
            .as_ref()
            .and_then(|id| self.items.iter().position(|i| &i.id == id))
            .unwrap_or(0)
            .min(self.items.len().saturating_sub(1));
        if let Some(r) = restore {
            fx.extend(self.resume(r));
        }
        let after = self.selected_id();
        if after != selected_before || first {
            fx.extend(self.selection_changed());
        } else if let Some(id) = self
            .selected_item()
            .filter(|i| i.is_task && !i.thread)
            .map(|i| i.id.clone())
        {
            fx.push(Effect::FetchSteps(id.clone()));
            fx.push(Effect::FetchOverview(id));
        }
        if std::mem::take(&mut self.work_again) {
            fx.extend(self.fetch_work());
        }
        // No tasks yet: the first run's lines about this computer's agents (who the first task goes to, or how to sign in).
        fx.extend(self.fetch_agents());
        // The person's Flexible threads, read with the work (asked again each time: they can be turned on or off meanwhile).
        if !self.threads.fetching {
            self.threads.fetching = true;
            fx.push(Effect::FetchThreads);
        }
        fx
    }

    /// The threads list: merged into the left column (the selection kept); a refusal means interactive agent threads are
    /// off here, said by nothing on the list (threads are simply not listed; `T` says it) until a later read lists them.
    pub(super) fn got_threads(&mut self, read: Result<LiveThreads, ApiError>) -> Vec<Effect> {
        let mut fx = self.list_threads(read);
        // Threads off: `T` starts a Direct Chat instead, once the console has said it can.
        if self.threads.off && !std::mem::replace(&mut self.threads.direct_chats_asked, true) {
            fx.push(Effect::FetchDirectChats);
        }
        fx
    }

    fn list_threads(&mut self, read: Result<LiveThreads, ApiError>) -> Vec<Effect> {
        self.threads.fetching = false;
        match read {
            Ok(list) => {
                // The threads already made are listed whatever the switch says; `on: false` says it is off.
                self.threads.off = list.on == Some(false);
                self.threads.answered = true;
                self.threads.listed(list)
            }
            Err(e) if fatal(&e) => return self.failed(e),
            Err(_) => {
                self.threads.off = true;
                self.threads.answered = true;
                self.threads.rows.clear();
            }
        }
        let mut before = self.selected_id();
        // What was selected as this read arrived: a thread just started here is selected below, and that is a change of
        // selection like any other (stranger 17: started from a task, the thread's Diff tab kept showing the task's diff).
        let was = before.clone();
        // The thread being looked at now has its news seen; any other thread with news unseen takes the unread mark.
        if let Some(id) = before.as_deref() {
            self.mark_thread_seen(id);
        }
        for t in &self.threads.rows {
            let news = self
                .threads
                .seen
                .get(&t.id)
                .is_none_or(|k| *k != crate::thread::news_key(t));
            if news
                && before.as_deref() != Some(t.id.as_str())
                && crate::thread::thread_place(t, false).0 == Section::NeedsYou
            {
                self.unread.insert(t.id.clone());
            }
        }
        self.all_items.retain(|i| !i.thread);
        self.all_items.extend(self.threads.items());
        sort_sections(&mut self.all_items);
        self.recount_needs();
        self.items = self.filtered();
        // A thread just started here: selected once listed (a filter that hides it set aside).
        if let Some(thread) = self
            .filed
            .clone()
            .filter(|t| self.all_items.iter().any(|i| i.thread && &i.id == t))
        {
            self.filed = None;
            if !self.items.iter().any(|i| i.id == thread) {
                self.filter = Filter::All;
                self.items = self.filtered();
            }
            before = Some(thread);
        }
        self.selected = before
            .as_ref()
            .and_then(|id| self.items.iter().position(|i| &i.id == id))
            .unwrap_or(self.selected)
            .min(self.items.len().saturating_sub(1));
        if self.selected_id() != was {
            return self.selection_changed();
        }
        self.poll_thread()
    }

    /// The selected thread being watched, if it is one.
    pub fn thread_selected(&self) -> Option<String> {
        self.selected_item()
            .filter(|i| i.thread)
            .map(|i| i.id.clone())
    }

    /// Read on in the watched thread (one read at a time), now: a selection, a refresh, an act's answer.
    pub(super) fn poll_thread(&mut self) -> Vec<Effect> {
        let Some(id) = self.thread_selected() else {
            return vec![];
        };
        let view = self
            .threads
            .view
            .get_or_insert_with(|| crate::thread::ThreadView {
                id: id.clone(),
                ..Default::default()
            });
        if view.id != id || view.fetching {
            return vec![];
        }
        view.fetching = true;
        view.due = 0;
        vec![Effect::FetchThread {
            thread: id,
            cursor: view.transcript.cursor_main.clone(),
            known: view.facts.as_ref().map(|f| f.version.clone()),
            wait: view.transcript.cursor_main.is_some() && view.facts.is_some(),
        }]
    }

    /// The tick's read of the watched thread, when none is held: a held read (wait) answers the moment the thread
    /// changes, so nothing polls while it waits; after one that came back unchanged the next waits a tick longer each
    /// time, up to every eighth (2 s).
    pub(super) fn tick_thread(&mut self) -> Vec<Effect> {
        let Some(view) = self.threads.view.as_mut() else {
            return self.poll_thread();
        };
        if view.due > 0 {
            view.due -= 1;
            return vec![];
        }
        self.poll_thread()
    }

    /// A thread's window: its records appended (a restart clears them first), its facts replaced when they changed (a
    /// window without them says they didn't); a dialog whose question no longer stands closes. After a change the next
    /// read is a held one at once (it answers at the thread's next change); after an unchanged one, a later tick's.
    pub(super) fn got_thread(
        &mut self,
        id: String,
        read: Result<LiveSessionWindow, ApiError>,
    ) -> Vec<Effect> {
        let Some(view) = self.threads.view.as_mut().filter(|v| v.id == id) else {
            return vec![];
        };
        view.fetching = false;
        let window = match read {
            Ok(w) => w,
            Err(e) => return self.read_failed(e),
        };
        let mut changed = view.transcript.live != window.live;
        view.transcript.live = window.live;
        // The list's row for this thread follows what was just read (its turn ended, it was ended, its Ship moved), so
        // a reply right after "turn N done" is judged by the same facts the screen shows, not an older list.
        let mut row_moved = false;
        if let Some(row) = self.threads.rows.iter_mut().find(|t| t.id == id) {
            if row.live != window.live {
                row.live = window.live;
                row_moved = true;
            }
        }
        // New facts (a turn ended, a commit, a Ship moved): a Diff already read for this thread is read again, so it
        // never stays on what it said before the turn (stranger 13: it did until the thread was left and reopened).
        let mut facts_moved = false;
        let mut settled_still_running: Option<bool> = None;
        if let Some(facts) = window.thread {
            if view.facts.as_ref().map(|f| &f.version) != Some(&facts.version) {
                if let Some(row) = self.threads.rows.iter_mut().find(|t| t.id == id) {
                    row_moved |= crate::thread::follow_facts(row, &facts);
                }
                facts_moved = view.facts.is_some();
                settled_still_running = Some(
                    facts
                        .turn
                        .as_ref()
                        .is_some_and(|t| matches!(t.status.as_str(), "admitted" | "running")),
                );
                view.facts = Some(facts);
                changed = true;
            }
        }
        let mut more = None;
        if let Window::Read(read) = window.window {
            if read.restarted {
                view.transcript.main.clear();
            }
            if read.restarted || !read.records.is_empty() {
                view.transcript.main.extend(read.records);
                if view.transcript.main.len() > RECORDS_KEPT {
                    let drop = view.transcript.main.len() - RECORDS_KEPT;
                    view.transcript.main.drain(..drop);
                }
                view.transcript.version += 1;
                changed = true;
            }
            view.transcript.cursor_main = Some(read.cursor.clone());
            if read.more {
                more = Some(read.cursor);
            }
        }
        view.quiet = if changed { 0 } else { (view.quiet + 1).min(3) };
        view.due = (1u32 << view.quiet) - 1;
        if let Some(still_running) = settled_still_running {
            self.threads.settle_pending_switch(&id, still_running);
        }
        crate::thread::check_pin(self);
        if row_moved {
            // Its place and word in the list, from the row as it stands now.
            self.all_items.retain(|i| !i.thread);
            self.all_items.extend(self.threads.items());
            sort_sections(&mut self.all_items);
            self.recount_needs();
            self.items = self.filtered();
            if let Some(at) = self.items.iter().position(|i| i.thread && i.id == id) {
                self.selected = at;
            }
        }
        // A read already on its way for this thread is superseded too (Codex round 1, finding 4): asking again moves the
        // wanted generation on, so the older answer, read before the turn ended, is dropped when it arrives.
        let diff_again = facts_moved
            && (self.diff.as_ref().is_some_and(|d| d.task == id)
                || self.diff_wanted.as_ref().is_some_and(|w| w.task == id));
        let mut effects = match more {
            Some(cursor) => {
                let view = self.threads.view.as_mut().unwrap();
                view.fetching = true;
                vec![Effect::FetchThread {
                    thread: id.clone(),
                    cursor: Some(cursor),
                    known: view.facts.as_ref().map(|f| f.version.clone()),
                    wait: false,
                }]
            }
            // Something changed: wait for the next change at once (a held read), never on the tick.
            None if changed => self.poll_thread(),
            None => vec![],
        };
        if diff_again {
            effects.push(self.ask_diff(id));
        }
        effects
    }

    /// An act came back: the answer it carried (if any) is no longer on its way here; the read says where it stands.
    pub(super) fn sent_thread(&mut self) {
        if let Some(view) = self.threads.view.as_mut() {
            view.sending = None;
        }
        // An act answered: a reply or an Accept on its way is no longer (a refused reply was put back in its box first,
        // its key kept for an unchanged retry; any other answer to a reply ends that reply's key).
        if let Some((thread, text)) = self.threads.reply_sent.take() {
            self.threads
                .reply_keys
                .remove(&(thread, text.trim().to_string()));
        }
        self.accept_sent = false;
    }

    /// Enter on a thread's answer dialog: posted only while the pinned question still stands and was drawn whole.
    pub(super) fn answer_thread(&mut self, pin: crate::thread::ThreadPin) -> Vec<Effect> {
        if !crate::thread::stands(self.threads.view.as_ref(), &pin) {
            self.say(Tone::Refused, crate::thread::THREAD_QUESTION_CHANGED);
            return vec![];
        }
        if !self.thread_shown {
            self.say(Tone::Refused, crate::thread::READ_TO_THE_END);
            return vec![];
        }
        if let Some(view) = self.threads.view.as_mut() {
            view.sending = Some(pin.request.clone());
        }
        let fields = crate::thread::answer_fields(&pin);
        self.act(
            format!(
                "/agents/live/thread/{}/answer",
                toolroll_api::client::encode(&pin.thread)
            ),
            fields,
            format!("Sent: {}.", clean(&pin.label)),
        )
    }

    pub(super) fn got_live(
        &mut self,
        run: i64,
        file: &'static str,
        result: Result<LiveSessionWindow, ApiError>,
    ) -> Vec<Effect> {
        if file == "main" {
            self.fetching_live = false;
        }
        if self.transcript.run != Some(run) {
            return vec![];
        }
        let window = match result {
            Ok(w) => w,
            Err(e) => return self.read_failed(e),
        };
        self.transcript.live = window.live;
        match window.window {
            Window::Missing(m) => {
                if file == "main" {
                    self.transcript.missing = Some(match m.reason.as_str() {
                        "off" => {
                            "This build runs on another computer; its output is there.".to_string()
                        }
                        _ => "No output yet.".to_string(),
                    });
                    self.transcript.version += 1;
                }
                vec![]
            }
            Window::Read(read) => {
                let (records, cursor) = if file == "main" {
                    (&mut self.transcript.main, &mut self.transcript.cursor_main)
                } else {
                    (&mut self.transcript.sub, &mut self.transcript.cursor_sub)
                };
                if read.restarted {
                    records.clear();
                }
                let grew = !read.records.is_empty() || read.restarted;
                records.extend(read.records);
                if records.len() > RECORDS_KEPT {
                    let drop = records.len() - RECORDS_KEPT;
                    records.drain(..drop);
                }
                *cursor = Some(read.cursor.clone());
                if grew {
                    self.transcript.missing = None;
                    self.transcript.version += 1;
                }
                // Where the last run left off in this output (state.rs), once it has been read.
                if file == "main" && !read.more {
                    if let Some((task, lines)) = self.restore_scroll.take() {
                        if self.selected_id().as_deref() == Some(task.as_str()) {
                            self.scroll = lines;
                            self.follow = false;
                        }
                    }
                }
                if read.more {
                    if file == "main" {
                        self.fetching_live = true;
                    }
                    return vec![Effect::FetchLive {
                        run,
                        file,
                        cursor: Some(read.cursor),
                    }];
                }
                vec![]
            }
        }
    }

    pub(super) fn signal(&mut self, signal: LiveSignal) -> Vec<Effect> {
        match signal {
            LiveSignal::UpdateChanged(status) if self.remote_badge.is_none() => {
                self.service_update = Some(status);
                vec![]
            }
            LiveSignal::Up => {
                self.live_up = true;
                vec![]
            }
            LiveSignal::Ended => {
                self.live_up = false;
                vec![]
            }
            LiveSignal::Change(room) if room == "agents-live" => self.refresh_fleet(),
            LiveSignal::Change(room) | LiveSignal::Gone(room)
                if room.starts_with("direct-chat:") =>
            {
                crate::direct::read(self)
            }
            LiveSignal::Change(room) if room == "workspace" => {
                let mut fx = self.fetch_work();
                if self.chat.loaded && (self.chat.optimistic_sent.is_some() || self.chat.is_busy())
                {
                    self.chat.loading = true;
                    fx.push(Effect::FetchLeadChat);
                }
                fx
            }
            LiveSignal::Change(room) if room == self.chat.room() || room.starts_with("chat") => {
                self.chat.loading = true;
                vec![Effect::FetchLeadChat]
            }
            LiveSignal::Turn { room, turn }
                if room == self.chat.room() || room.starts_with("chat") =>
            {
                let finished = turn.done;
                let idle = turn.is_idle();
                self.chat.apply_turn(turn);
                if finished || (!idle && self.chat.optimistic_sent.is_some()) {
                    self.chat.loading = true;
                    vec![Effect::FetchLeadChat]
                } else {
                    vec![]
                }
            }
            LiveSignal::Change(room) if room.starts_with("task:") => {
                let mut fx = self.watch_changed(&room);
                let mine = self.steps.as_ref().is_none_or(|s| s.room == room) || fx.is_empty();
                if mine {
                    if let Some(id) = self
                        .selected_item()
                        .filter(|i| i.is_task && !i.thread)
                        .map(|i| i.id.clone())
                    {
                        fx.push(Effect::FetchSteps(id.clone()));
                        fx.push(Effect::FetchOverview(id));
                    } else if let Some(id) = self.selected_id() {
                        fx.push(Effect::FetchSteps(id));
                    }
                }
                fx
            }
            // A run's log grew (or its row moved): read that run's transcript and the panels showing it, nothing else.
            LiveSignal::Change(room) if room.starts_with("agent:") => {
                let Ok(run) = room["agent:".len()..].parse::<i64>() else {
                    return vec![];
                };
                let mut fx = vec![];
                if self.transcript.run == Some(run) {
                    fx = self.poll_live(true);
                    fx.extend(self.live_diff());
                }
                fx.extend(self.poll_watch(run));
                fx
            }
            LiveSignal::Reload => {
                self.live_up = false;
                let mut fx = self.refresh();
                fx.extend(self.poll_live(true));
                fx.extend(self.refresh_fleet());
                fx.extend(crate::direct::read(self));
                if self.chat.loaded && !self.chat.loading {
                    self.chat.loading = true;
                    fx.push(Effect::FetchLeadChat);
                }
                fx
            }
            LiveSignal::Gone(_) => self.refresh(),
            _ => vec![],
        }
    }

    fn refresh_fleet(&mut self) -> Vec<Effect> {
        if self.mode != Mode::LiveFleet || self.fleet.fetching {
            return vec![];
        }
        self.fleet.fetching = true;
        vec![Effect::FetchLiveFleet]
    }

    fn live_diff(&mut self) -> Option<Effect> {
        if self.tab == Tab::Diff
            && self.diff_wanted.is_none()
            && self
                .steps_here()
                .is_some_and(|s| s.live_run.is_some() && s.review.is_none())
        {
            return Some(self.ask_diff(self.selected_id()?));
        }
        None
    }

    pub(super) fn poll_live(&mut self, with_sub: bool) -> Vec<Effect> {
        let Some(run) = self.transcript.run else {
            return vec![];
        };
        if self.fetching_live || (!self.transcript.live && self.transcript.cursor_main.is_some()) {
            return vec![];
        }
        self.fetching_live = true;
        let mut fx = vec![Effect::FetchLive {
            run,
            file: "main",
            cursor: self.transcript.cursor_main.clone(),
        }];
        if with_sub {
            fx.push(Effect::FetchLive {
                run,
                file: "sub",
                cursor: self.transcript.cursor_sub.clone(),
            });
        }
        fx
    }

    /// Every 250 ms: read on in a live build's records (well inside the one-second bar), subagents every 2 s.
    /// Read the agents on this computer while there are no tasks (one read at a time).
    pub(super) fn fetch_agents(&mut self) -> Vec<Effect> {
        if !self.loaded || !self.items.is_empty() || self.fetching_agents {
            return vec![];
        }
        self.fetching_agents = true;
        vec![Effect::FetchAgents]
    }

    pub(super) fn tick(&mut self) -> Vec<Effect> {
        self.ticks += 1;
        // A build shell that never became live: back, with words, nothing typed sent.
        if self.mode == Mode::ShellOpening
            && self
                .shell_opening_since
                .is_some_and(|at| at.elapsed() >= SHELL_OPEN_LIMIT)
        {
            self.mode = Mode::Normal;
            self.shell_gone();
            self.say(Tone::Refused, SHELL_NOT_OPEN);
        }
        // tui.toml looked at once a second: a change (its size, time or file) is read again, strictly, and said.
        if self.ticks.is_multiple_of(SETTINGS_EVERY) {
            self.watch_settings();
        }
        // A status line about a task that has since moved on: gone as soon as it is no longer held.
        if self.status_stale && !self.status_held() {
            self.status = None;
            self.said_for = None;
            self.said_row = None;
            self.status_stale = false;
        }
        let fast = self.fast_read();
        let gathered = self
            .notifier
            .tick(&self.all_items, self.now)
            .map(Effect::Notify);
        if matches!(self.mode, Mode::Fatal(..)) {
            return gathered.into_iter().collect();
        }
        let mut fx = vec![];
        // The console looks for agents in the background: until it has answered (or while nothing is signed in), ask
        // again every few seconds, so a sign-in in another terminal shows up here.
        if self.ticks.is_multiple_of(12)
            && self
                .agents
                .as_ref()
                .is_none_or(|a| a.checked_at.is_none() || a.first_task.is_none())
        {
            let agents = self.fetch_agents();
            if !agents.is_empty() {
                fx = agents;
                fx.extend(gathered);
                return fx;
            }
        }
        // While the live stream is up, a run's room (agent:<run>) says when its log grew (the server looks at the log's
        // size every second while the room is watched): outside the Live tab the transcript is read on that, not every
        // second. The Live tab keeps reading the log as it is written.
        if self.thread_selected().is_some() {
            fx = self.tick_thread();
        } else if self.tab == Tab::Live || (!self.live_up && self.ticks.is_multiple_of(4)) {
            fx = self.poll_live(self.ticks.is_multiple_of(8));
        }
        // The watched panels read on every other tick (half a second: inside the one-second bar); subagents every 2 s.
        // While the stream is up their rooms push changes, and a read every 4 s is only a safety net.
        if self
            .ticks
            .is_multiple_of(if self.live_up { LIVE_UP_WATCH_EVERY } else { 2 })
        {
            fx.extend(self.poll_watches(self.live_up || self.ticks.is_multiple_of(8)));
        }
        // Worktree edits need not grow the log. Keep a timed diff read even while connected.
        if self.ticks.is_multiple_of(16) {
            fx.extend(crate::direct::tick(self));
            fx.extend(self.live_diff());
            // CPU and memory can change without a log or state event.
            if !self.live_up
                || (self.mode == Mode::LiveFleet
                    && self
                        .fleet
                        .tiles
                        .iter()
                        .any(|t| t.local == Some(true) && t.ended_at.is_none()))
            {
                fx.extend(self.refresh_fleet());
            }
        }
        fx.extend(gathered);
        fx.extend(fast);
        fx
    }

    /// tui.toml changed on disk (another editor, or the person's lead through `toolroll-tui view set`): read again with
    /// the same strict reader; a bad file keeps the last good settings and says why.
    pub fn watch_settings(&mut self) {
        let Some(path) = self.prefs.path.clone() else {
            return;
        };
        let now = settings_sig(&path);
        match self.settings_sig {
            None => self.settings_sig = Some(now),
            Some(was) if was == now => {}
            Some(_) => {
                self.settings_sig = Some(now);
                match self.prefs.reload() {
                    Ok(words) => {
                        self.line_cache = None;
                        self.say(Tone::Said, words);
                    }
                    Err(why) => self.say(Tone::Refused, why),
                }
            }
        }
    }

    /// While a status line about the selected task shows ("Building it."), that task is read every FAST_READ, for at
    /// most FAST_READ_FOR after it was said: the line goes within one such read of its state changing, even when no
    /// live signal comes. One steps read a time, the same read the screen makes anyway.
    pub(super) fn fast_read(&mut self) -> Vec<Effect> {
        let Some((task, _)) = self.said_for.clone() else {
            return vec![];
        };
        if self.following.as_deref() != Some(task.as_str()) {
            return vec![];
        }
        let recent = self.said_at.is_some_and(|t| t.elapsed() < FAST_READ_FOR);
        let due = self.fast_read_at.is_none_or(|t| t.elapsed() >= FAST_READ);
        if self.status.is_none()
            || !recent
            || !due
            || self.selected_id().as_deref() != Some(task.as_str())
        {
            return vec![];
        }
        self.fast_read_at = Some(std::time::Instant::now());
        vec![Effect::FetchSteps(task)]
    }

    /// The rooms that say when what's on screen changed (the watched panels' too), as one stream may ask for them:
    /// each once (a selected task that is also pinned shares its room), at most LIVE_ROOMS_PER_STREAM, and at most
    /// LIVE_AGENT_ROOMS runs. Ranked by what is on screen: the Live Fleet overview while it is open, the selected run,
    /// the pinned panels' runs (a run's room hears its log grow), the conversation, then the steps. What doesn't fit
    /// keeps its timed read.
    pub fn rooms(&self) -> Vec<String> {
        let mut ranked: Vec<String> = vec![];
        if self.mode == Mode::LiveFleet {
            ranked.push("agents-live".into());
        }
        ranked.extend(crate::direct::room(self));
        let runs = self
            .transcript
            .run
            .into_iter()
            .chain(self.panes.watches().filter_map(|w| w.transcript.run));
        ranked.extend(runs.map(|run| format!("agent:{run}")));
        if self.chat.loaded || self.chat_visible() {
            ranked.push(self.chat.room());
        }
        ranked.extend(self.steps.iter().map(|s| s.room.clone()));
        ranked.extend(
            self.panes
                .watches()
                .filter_map(|w| w.steps.as_ref().map(|s| s.room.clone())),
        );
        let mut rooms: Vec<String> = vec![];
        let mut agents = 0;
        for room in ranked {
            if rooms.len() == LIVE_ROOMS_PER_STREAM {
                break;
            }
            if rooms.contains(&room) {
                continue;
            }
            if room.starts_with("agent:") {
                if agents == LIVE_AGENT_ROOMS {
                    continue;
                }
                agents += 1;
            }
            rooms.push(room);
        }
        rooms
    }

    pub(crate) fn selection_changed(&mut self) -> Vec<Effect> {
        self.step_nav = StepNavigation::default();
        if matches!(
            self.mode,
            Mode::TaskBuilder { .. } | Mode::BuilderPassword { .. }
        ) {
            self.mode = Mode::Normal;
        }
        // Opened: no longer unread (a thread: its news seen, so it moves on to Recent once nothing else waits).
        if let Some(id) = self.selected_id() {
            self.unread.remove(&id);
            if self.mark_thread_seen(&id) {
                self.rerow_threads();
            }
        }
        self.search = None;
        // Another task: let go of this one's terminal (it keeps running in the console; t on it again reattaches).
        let detached = self.drop_term();
        self.take_over_wanted = None;
        self.steps = None;
        self.result = None;
        self.result_problem = None;
        self.steps_unreadable = None;
        self.overview = None;
        self.expanded_folds.clear();
        self.line_cache = None;
        self.transcript = Transcript::default();
        self.diff = None;
        self.diff_is_live = false;
        self.diff_index = 0;
        self.diff_wanted = None;
        self.file_wanted = None;
        self.drop_file();
        self.follow = true;
        self.scroll = 0;
        self.fetching_live = false;
        if matches!(
            self.mode,
            Mode::ConfirmAccept(_)
                | Mode::AcceptReason(..)
                | Mode::ConfirmAnswer(_)
                | Mode::Note(..)
                | Mode::SendBack(..)
                | Mode::SendReview { .. }
        ) {
            self.say(Tone::Refused, RESULT_CHANGED);
        }
        if matches!(self.mode, Mode::ConfirmThread(_)) {
            self.say(Tone::Refused, crate::thread::THREAD_QUESTION_CHANGED);
        }
        if matches!(self.mode, Mode::Approve { .. }) {
            self.say(Tone::Refused, APPROVAL_CHANGED);
        }
        if matches!(
            self.mode,
            Mode::ConfirmAnswer(_)
                | Mode::ConfirmThread(_)
                | Mode::Approve { .. }
                | Mode::ConfirmAccept(_)
                | Mode::AcceptReason(..)
                | Mode::ConfirmTakeOver { .. }
                | Mode::ConfirmStop(_)
                | Mode::Note(..)
                | Mode::SendBack(..)
                | Mode::SendReview { .. }
                | Mode::Steer(_)
                | Mode::ThreadReply(..)
                | Mode::ThreadSendBack(..)
                | Mode::ConfirmThreadAct(..)
        ) {
            self.mode = Mode::Normal;
        }
        self.threads.view = None;
        if let Some(id) = self.thread_selected() {
            let mut fx = self.poll_thread();
            fx.push(Effect::Watch(vec![]));
            if self.tab == Tab::Diff {
                fx.push(self.ask_diff(id));
            }
            return fx;
        }
        let Some(id) = self
            .selected_item()
            .filter(|i| i.is_task)
            .map(|i| i.id.clone())
        else {
            let mut fx = detached;
            fx.push(Effect::Watch(vec![]));
            return fx;
        };
        let mut fx = detached;
        fx.extend([
            Effect::FetchSteps(id.clone()),
            Effect::FetchOverview(id.clone()),
            Effect::Watch(vec![]),
        ]);
        if self.tab == Tab::Diff {
            fx.push(self.ask_diff(id));
        }
        fx
    }

    pub(super) fn select(&mut self, index: usize) -> Vec<Effect> {
        if self.items.is_empty() {
            return vec![];
        }
        let index = index.min(self.items.len() - 1);
        if index == self.selected {
            return vec![];
        }
        self.selected = index;
        self.selection_changed()
    }

    pub fn builder_task(&self) -> Option<String> {
        self.steps_here()
            .filter(|s| {
                s.live_run.is_none()
                    && s.review.is_none()
                    && !matches!(s.task.state.as_str(), "cancelled" | "done")
            })
            .map(|s| s.task.id.clone())
    }

    pub(super) fn open_step(&mut self, link: &StepLink) -> Vec<Effect> {
        let Some(steps) = self.steps_here() else {
            return vec![];
        };
        let Some(card) = steps
            .cards
            .iter()
            .flatten()
            .find(|c| c.in_chain && c.key == link.step)
        else {
            return vec![];
        };
        if StepLink::new(steps, card) != *link {
            return vec![];
        }
        self.focus = Focus::Detail;
        self.step_nav.expanded =
            if self.tab == Tab::Steps && self.step_nav.expanded.as_ref() == Some(&link.step) {
                None
            } else {
                Some(link.step.clone())
            };
        self.step_nav.selected = Some(link.step.clone());
        self.step_nav.reveal = true;
        match &link.destination {
            StepDestination::Plan(key) if self.approval_changed(&link.task, key).is_none() => {
                self.run_action(Action::Accept)
            }
            StepDestination::Plan(_) => vec![],
            StepDestination::Live(_) => self.set_tab(Tab::Live),
            StepDestination::Changes(_) => self.set_tab(Tab::Diff),
            StepDestination::Details => self.set_tab(Tab::Steps),
        }
    }

    pub(super) fn move_step(&mut self, down: bool) {
        let Some(steps) = self.steps_here() else {
            return;
        };
        let cards: Vec<_> = steps
            .cards
            .iter()
            .flatten()
            .filter(|c| c.in_chain)
            .collect();
        let Some(last) = cards.len().checked_sub(1) else {
            return;
        };
        let next = match cards
            .iter()
            .position(|c| Some(&c.key) == self.step_nav.selected.as_ref())
        {
            Some(i) if down => (i + 1).min(last),
            Some(i) => i.saturating_sub(1),
            None if down => 0,
            None => last,
        };
        self.step_nav.selected = Some(cards[next].key.clone());
        self.step_nav.reveal = true;
    }

    pub(super) fn set_tab(&mut self, tab: Tab) -> Vec<Effect> {
        if self.tab != tab {
            // What was said belonged to the tab left.
            self.status = None;
        }
        self.tab = tab;
        match (tab, self.selected_id()) {
            (Tab::Diff, Some(id)) if self.diff.is_none() || !self.diff_is_waiting_result() => {
                vec![self.ask_diff(id)]
            }
            _ => vec![],
        }
    }

    /// Whether the kept diff is the selected task's result waiting now (everyday-9 E4): a revision that reached Ready
    /// while another tab was open is a new result, and its own changes are read again, never the previous attempt's.
    /// With no result waiting (a finished or running task), the kept diff stands.
    pub(super) fn diff_is_waiting_result(&self) -> bool {
        let waiting = self
            .steps_here()
            .and_then(|s| s.review.as_ref())
            .map(|r| r.run);
        waiting.is_none() || self.diff.as_ref().map(|d| d.run) == Some(waiting)
    }

    // ---- keys ---------------------------------------------------------------------------------------------------
}
