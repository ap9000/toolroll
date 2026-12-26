use super::*;

/// The help overlay's lines, made from the keymap in use (keys.rs help_rows: every action with a key, tui.toml's own
/// included), two columns when the window is wide enough, then the keys no file changes and how to change the rest.
pub(super) fn help_lines(app: &App, area: Rect) -> Vec<Line<'static>> {
    let map = &app.prefs.settings.keymap;
    let rows = crate::keys::help_rows(map);
    let inner = (area.width as usize).saturating_sub(10).clamp(30, 118);
    let two = inner >= 90;
    let col = if two { (inner - 3) / 2 } else { inner };
    let key_w = 15;
    // One cell: its keys, then its words wrapped under themselves.
    let cell = |keys: &str, words: &str| -> Vec<Line<'static>> {
        let keys = if keys == "Enter" {
            marks().enter.to_string()
        } else {
            keys.to_string()
        };
        wrap(words, col.saturating_sub(key_w).max(8))
            .into_iter()
            .enumerate()
            .map(|(i, piece)| {
                let pad = col.saturating_sub(key_w + width(&piece));
                Line::from(vec![
                    Span::styled(
                        format!(
                            "{:<key_w$}",
                            if i == 0 {
                                fit(&keys, key_w - 1)
                            } else {
                                String::new()
                            }
                        ),
                        ink(),
                    ),
                    Span::raw(piece),
                    Span::raw(" ".repeat(pad)),
                ])
            })
            .collect()
    };
    let columns = |cells: Vec<Vec<Line<'static>>>| -> Vec<Line<'static>> {
        if !two {
            return cells.into_iter().flatten().collect();
        }
        let half = cells.len().div_ceil(2);
        let (left, right) = cells.split_at(half);
        let mut out = vec![];
        for (i, l) in left.iter().enumerate() {
            let r = right.get(i).cloned().unwrap_or_default();
            for j in 0..l.len().max(r.len()) {
                let mut spans = l
                    .get(j)
                    .cloned()
                    .unwrap_or_else(|| Line::raw(" ".repeat(col)))
                    .spans;
                spans.push(Span::raw("   "));
                if let Some(x) = r.get(j) {
                    spans.extend(x.spans.clone());
                }
                out.push(Line::from(spans));
            }
        }
        out
    };
    let mut lines = vec![];
    // Chunk Global bindings by role (Miller's Law / Chunking) while keeping every row visible in a 30-row window.
    let roomy_help = area.height >= 34;
    let nav_layout: Vec<Vec<Line<'static>>> = rows
        .iter()
        .filter(|r| {
            r.scope == crate::keys::Scope::Global
                && matches!(
                    r.group,
                    crate::keys::Group::Move | crate::keys::Group::Layout
                )
        })
        .map(|r| cell(&r.keys, &r.words))
        .collect();
    let work_acts: Vec<Vec<Line<'static>>> = rows
        .iter()
        .filter(|r| {
            r.scope == crate::keys::Scope::Global
                && matches!(
                    r.group,
                    crate::keys::Group::Act
                        | crate::keys::Group::Filter
                        | crate::keys::Group::Setting
                )
        })
        .map(|r| cell(&r.keys, &r.words))
        .collect();
    if roomy_help {
        if !nav_layout.is_empty() {
            lines.push(Line::from(Span::styled("Navigate & layout", ink())));
            lines.extend(columns(nav_layout));
        }
        if !work_acts.is_empty() {
            lines.push(Line::raw(""));
            lines.push(Line::from(Span::styled("Work & decisions", ink())));
            lines.extend(columns(work_acts));
        }
        lines.push(Line::raw(""));
    } else {
        // Compact 30-row window: order Navigate/Layout before Work & decisions in one dense two-column grid so every
        // binding plus the [keys] footer fits without clipping.
        let mut combined = nav_layout;
        combined.extend(work_acts);
        lines.extend(columns(combined));
    }
    lines.push(Line::from(Span::styled("In Diff", ink())));
    let diff: Vec<Vec<Line<'static>>> = rows
        .iter()
        .filter(|r| r.scope == crate::keys::Scope::Diff)
        .map(|r| cell(&r.keys, &r.words))
        .collect();
    lines.extend(columns(diff));
    let fixed: Vec<Vec<Line<'static>>> = crate::keys::FIXED_KEYS
        .iter()
        .map(|(k, w)| cell(k, w))
        .collect();
    lines.extend(columns(fixed));
    for l in wrap(
        &format!(
            "Keys: the {} preset. Change any in tui.toml under [keys], e.g. preset = \"vim\" or {} = \"{}\".",
            map.preset.key(),
            crate::keys::HELP_EXAMPLE.0,
            crate::keys::HELP_EXAMPLE.1
        ),
        inner,
    ) {
        lines.push(Line::from(Span::styled(l, dim())));
    }
    lines.push(Line::from(Span::styled(
        "Press s for settings, any other key to close.",
        dim(),
    )));
    lines
}

/// The palette: what is typed, then the matching lines (kind, words, key), the picked one marked.
pub(super) fn palette_lines(app: &App, area: Rect) -> Vec<Line<'static>> {
    let Mode::Palette(p) = &app.mode else {
        return vec![];
    };
    let w = (area.width as usize).saturating_sub(8).clamp(24, 76);
    let rows = (area.height as usize).saturating_sub(8).clamp(3, 14);
    let found = crate::palette::matches(app, &p.query);
    // The query line is padded to the box's full width: the box keeps one width whatever matches.
    let query = fit(&p.query, w.saturating_sub(4));
    let pad = w.saturating_sub(3 + width(&query));
    let mut lines = vec![Line::from(vec![
        Span::styled(": ", ink()),
        Span::raw(query),
        Span::styled("▏", ink()),
        Span::raw(" ".repeat(pad)),
    ])
    .style(crate::theme::field())];
    lines.push(Line::raw(""));
    if found.is_empty() {
        lines.push(Line::from(Span::styled("Nothing matches.", dim())));
    }
    // A window of the matches that keeps the picked one in it.
    let top = p.selected.saturating_sub(rows.saturating_sub(1));
    for (i, e) in found.iter().enumerate().skip(top).take(rows) {
        let here = i == p.selected;
        let kind = format!("{:<10}", e.kind);
        let key = if e.key.is_empty() {
            String::new()
        } else {
            format!(
                "  {}",
                if e.key == "Enter" {
                    marks().enter.to_string()
                } else {
                    e.key.clone()
                }
            )
        };
        let room = w.saturating_sub(10 + width(&key));
        let label = fit(&e.label, room);
        let gap = room.saturating_sub(width(&label));
        let row = if here { selected() } else { Style::default() };
        lines.push(Line::from(vec![
            Span::styled(kind, if here { row } else { dim() }),
            Span::styled(label, row),
            Span::styled(" ".repeat(gap), row),
            Span::styled(key, if here { row } else { ink() }),
        ]));
    }
    if found.len() > rows {
        lines.push(Line::from(Span::styled(
            format!("{} matches · Up and Down move", found.len()),
            dim(),
        )));
    }
    lines.push(Line::raw(""));
    let mut keys = sheet::act(marks().enter, "runs it, as its key would", true);
    keys.push(Span::raw("   "));
    keys.extend(sheet::act("Esc", "closes", false));
    lines.push(Line::from(keys));
    lines
}

pub(super) fn centered(area: Rect, w: u16, h: u16) -> Rect {
    let w = w.min(area.width.saturating_sub(4));
    let h = h.min(area.height.saturating_sub(2));
    Rect {
        x: area.x + (area.width - w) / 2,
        y: area.y + (area.height - h) / 2,
        width: w,
        height: h,
    }
}

/// The dialog over the screen, if any; the frame says it drew exactly this one (App::dialog_key), unless it can't be.
pub(crate) fn draw_overlay(f: &mut Frame, app: &mut App, area: Rect) {
    // Named after it is drawn (drawing a card marks how far it was read); draw_dialog clears the mark when it can't
    // draw the dialog open now.
    app.drawn_dialog = Some(String::new());
    draw_dialog(f, app, area);
    if app.drawn_dialog.is_some() {
        app.drawn_dialog = app.dialog_key();
    }
}

pub(super) fn draw_dialog(f: &mut Frame, app: &mut App, area: Rect) {
    let (title, lines): (&str, Vec<Line<'static>>) = match &app.mode {
        Mode::LeadProviders(_) => return crate::chat_providers::draw_providers(f, app, area),
        Mode::ModelSwitcher(_) => return crate::chat_providers::draw_model_switcher(f, app, area),
        Mode::AgentHandoff(_) => return crate::handoff::draw(f, app, area),
        Mode::Goto => return crate::goto::draw(f, app, area),
        Mode::DirectChat => return crate::direct::draw(f, app, area),
        Mode::Directions(ref modal) => return crate::directions::draw(f, app, modal, area),
        Mode::BuilderPassword { task, setup } => {
            let task = clean(task);
            let setup = *setup;
            let w = area.width.saturating_sub(2).min(62);
            let inner_width = usize::from(w.saturating_sub(4)).max(1);
            let words = format!("Open {task} in your browser to choose its builder. Toolroll requires your password to save this change.");
            let mut lines: Vec<Line> = wrap(&words, inner_width)
                .into_iter()
                .map(Line::raw)
                .collect();
            lines.push(Line::raw(""));
            let h = (lines.len() as u16 + 3).min(area.height);
            let rect = Rect::new(
                area.x + (area.width - w) / 2,
                area.y + (area.height - h) / 2,
                w,
                h,
            );
            let block = dialog(f, rect, " Change builder in browser ");
            let inner = block.inner(rect);
            let button = sheet::button(
                if setup { "Set password" } else { "Open task" },
                "Enter",
                true,
            );
            let back = sheet::button("Back", "Esc", false);
            let y = inner.y + lines.len() as u16;
            if inner.width >= button.width() as u16 && y < inner.bottom() {
                app.areas.builder_controls.push((
                    Rect::new(inner.x, y, button.width() as u16, 1),
                    crate::app::BuilderControl::Save,
                ));
                let x = inner.x + button.width() as u16 + 1;
                if x + back.width() as u16 <= inner.right() {
                    app.areas.builder_controls.push((
                        Rect::new(x, y, back.width() as u16, 1),
                        crate::app::BuilderControl::Back,
                    ));
                }
            } else {
                app.drawn_dialog = None;
            }
            lines.push(Line::from(vec![button, Span::raw(" "), back]));
            f.render_widget(Paragraph::new(lines).block(block), rect);
            return;
        }
        Mode::TaskBuilder { .. } => return draw_task_builder(f, app, area),
        Mode::LiveFleet => (" Live fleet ", crate::fleet::lines(app, area)),
        Mode::Help => (" Keys ", help_lines(app, area)),
        Mode::Palette(_) => (" Commands ", palette_lines(app, area)),
        Mode::Settings if app.theme_cursor.is_some() => (
            " Theme ",
            app.prefs
                .theme_choices(app.theme_cursor.unwrap_or(0), area.width),
        ),
        Mode::Settings => (
            " Settings ",
            app.prefs.screen(
                (area.width as usize).saturating_sub(8).min(88),
                app.settings_row,
                app.threads.answered.then_some(!app.threads.off),
            ),
        ),
        Mode::Quit => {
            let working = app
                .all_items
                .iter()
                .filter(|i| i.section == Section::Working && !i.paused)
                .count();
            let mut lines = vec![Line::raw("")];
            if working > 0 {
                lines.push(Line::from(Span::styled(
                    format!("Working now: {working}"),
                    ink(),
                )));
                lines.push(Line::raw(""));
            }
            lines.push(Line::from(sheet::act("s", "Stop agents and quit", false)));
            lines.push(Line::from(sheet::act(
                "b",
                "Keep agents running (reopen with `toolroll`)",
                false,
            )));
            lines.push(Line::from(sheet::act("Esc", "Back", false)));
            (" Quit Toolroll? ", lines)
        }
        Mode::ConfirmTakeOver { run, program, .. } => {
            let w = (area.width as usize).saturating_sub(10).clamp(20, 72);
            let live = app.steps_here().is_some_and(|s| s.live_run == Some(*run));
            let fills = crate::theme::fills();
            let mut picker: Vec<Span<'static>> = vec![];
            for (i, (id, label)) in [
                ("shell", "1 Shell"),
                ("claude", "2 Claude Code"),
                ("codex", "3 Codex"),
                ("antigravity", "4 Gemini"),
            ]
            .into_iter()
            .enumerate()
            {
                if i > 0 {
                    picker.push(Span::raw(" "));
                }
                let active = program == id;
                let text = if fills {
                    format!(" {label} ")
                } else if active {
                    format!("[{label}]")
                } else {
                    label.to_string()
                };
                let style = if active {
                    crate::theme::tab_on()
                } else {
                    crate::theme::tab_off()
                };
                picker.push(Span::styled(text, style));
            }
            let mut lines = vec![
                Line::raw(""),
                fit_line(Line::from(picker), w),
                Line::raw(""),
            ];
            lines.extend(
                wrap(
                    &crate::app::take_over_scope_for(&app.attempt_words(*run), program, live),
                    w,
                )
                .into_iter()
                .map(|l| Line::from(Span::styled(l, ink()))),
            );
            lines.push(Line::raw(""));
            let open_key = if program == "shell" { "t" } else { "i" };
            let mut keys = sheet::act(open_key, "to open,", true);
            keys.push(Span::raw("  "));
            keys.extend(sheet::act("Tab", "switch,", false));
            keys.push(Span::raw("  "));
            keys.extend(sheet::act("Esc", "cancel", false));
            lines.push(fit_line(Line::from(keys), w));
            let title = match program.as_str() {
                "claude" => " Open Claude Code ",
                "codex" => " Open Codex ",
                "antigravity" => " Open Gemini ",
                _ => " Open build shell ",
            };
            (title, lines)
        }
        Mode::ThreadNext(next) => {
            let w = (area.width as usize).saturating_sub(10).clamp(24, 72);
            let mut lines = vec![Line::raw("")];
            let step = crate::thread::next_step(next);
            for l in wrap(step.map_or("A thread can't start yet.", |s| s.words), w) {
                lines.push(Line::from(Span::styled(l, ink())));
            }
            lines.push(Line::raw(""));
            let mut keys = vec![];
            if step.is_some_and(|s| s.page.is_some()) {
                keys.extend(sheet::act("w", "opens it in the browser,", true));
                keys.push(Span::raw("  "));
            }
            if step.is_some_and(|s| s.command.is_some()) {
                keys.extend(sheet::act("c", "copies the command,", false));
                keys.push(Span::raw("  "));
            }
            keys.extend(sheet::act("Esc", "to close", false));
            lines.push(Line::from(keys));
            (" Before a thread can start ", lines)
        }
        Mode::ConfirmHold { retrying, .. } => {
            let w = (area.width as usize).saturating_sub(10).clamp(24, 72);
            // A real retry stops retrying; work that would start for the first time is paused.
            let (ask, act, title) = if *retrying {
                (
                    "Stop retrying this task?",
                    "Stop retrying",
                    " Stop retrying ",
                )
            } else {
                ("Pause this task?", "Pause task", " Pause task ")
            };
            let wait_lines = app
                .steps_here()
                .and_then(|s| s.waiting.as_ref())
                .map(|wait| {
                    wrap(&waiting_words(&wait.facts(), app.now), w)
                        .into_iter()
                        .map(Line::raw)
                        .collect()
                })
                .unwrap_or_default();
            let body = if *retrying {
                "It stays in your list with its branch and workspace; nothing more runs until you resume it."
            } else {
                "It stays in your list; nothing starts until you resume it."
            };
            (
                title,
                confirm_dialog_lines(
                    vec![Line::from(Span::styled(ask, ink()))],
                    vec![wait_lines],
                    wrap(body, w).into_iter().map(Line::raw).collect(),
                    act,
                    "Any other key changes nothing.",
                ),
            )
        }
        Mode::ConfirmLand { lines: said, .. } => {
            // The console's own lines for what lands where (everyday-9 A4), then the one act.
            let w = (area.width as usize).saturating_sub(10).clamp(24, 72);
            let body_lines = said
                .iter()
                .flat_map(|one| wrap(one, w).into_iter().map(Line::raw))
                .collect();
            (
                " Land ",
                confirm_dialog_lines(
                    vec![Line::from(Span::styled("Land this work?", ink()))],
                    vec![],
                    body_lines,
                    "Land it",
                    "Any other key changes nothing.",
                ),
            )
        }
        Mode::ConfirmResume { .. } => {
            let w = (area.width as usize).saturating_sub(10).clamp(24, 72);
            let paused = app.paused_here();
            let why_lines = app
                .held_here()
                .and_then(|h| h.last_failure.as_deref())
                .map(|why| {
                    wrap(&format!("Last build failed · {}", clean(why)), w)
                        .into_iter()
                        .map(Line::raw)
                        .collect()
                })
                .unwrap_or_default();
            (
                " Resume ",
                confirm_dialog_lines(
                    vec![Line::from(Span::styled(
                        if paused {
                            "Resume this task?"
                        } else {
                            "Resume retrying this task?"
                        },
                        ink(),
                    ))],
                    vec![why_lines],
                    wrap(
                        "Your hold is released: it tries again when a builder is free, on the same branch, under your approval. It may cost again.",
                        w,
                    )
                    .into_iter()
                    .map(Line::raw)
                    .collect(),
                    if paused { "Resume task" } else { "Resume retrying" },
                    "Any other key changes nothing.",
                ),
            )
        }
        Mode::ConfirmCancel {
            title, state, run, ..
        } => {
            let w = (area.width as usize).saturating_sub(10).clamp(24, 72);
            let ask_lines = wrap(&format!("Cancel “{}”?", clean(title)), w)
                .into_iter()
                .map(|l| Line::from(Span::styled(l, ink())))
                .collect();
            // Its real state as the screen shows it, and its current build (the one every surface names).
            let steps = app.steps_here();
            let now_state = match state.as_str() {
                "queued" if steps.is_some_and(|s| s.held.is_some()) => "is on hold".to_string(),
                "queued" if steps.is_some_and(|s| s.waiting.is_some()) => {
                    "is waiting to retry".to_string()
                }
                "running" => "is building".to_string(),
                "failed" => "failed".to_string(),
                other => format!("is {}", clean(other)),
            };
            let shown = match app.current_build().or(*run) {
                Some(r) => format!("It {now_state} · its latest is {}.", app.attempt_words(r)),
                None => format!("It {now_state} · nothing has run yet."),
            };
            (
                " Cancel task ",
                confirm_dialog_lines(
                    ask_lines,
                    vec![vec![Line::raw(shown)]],
                    wrap(
                        "Nothing else will run for it, and it can't be resumed. If it changes before Toolroll gets this, nothing is cancelled.",
                        w,
                    )
                    .into_iter()
                    .map(Line::raw)
                    .collect(),
                    "Cancel task",
                    "Any other key changes nothing.",
                ),
            )
        }
        Mode::ConfirmRetry { run, .. } => {
            let w = (area.width as usize).saturating_sub(10).clamp(24, 76);
            // The console's build ids count across every task: what is said is the attempt it follows, on this task.
            let after = app.current_build().unwrap_or(*run);
            let mut failure_group = vec![];
            if let Some(failure) = app.steps_here().and_then(|s| s.failure.as_ref()) {
                for l in wrap(&failure_words(failure), w) {
                    failure_group.push(Line::raw(l));
                }
                if let Some(next) = failure.suggestion.as_deref().and_then(suggestion_words) {
                    for l in wrap(&next, w) {
                        failure_group.push(Line::from(Span::styled(l, dim())));
                    }
                }
            }
            // "Repeated failures" only when there were (2 or more in a row): one failure is just a failure.
            let repeated = app
                .steps_here()
                .and_then(|s| s.failure.as_ref())
                .is_some_and(|f| f.failed_in_a_row >= 2);
            let body = if repeated {
                "It clears the repeated failures and starts again under your approval, keeping the branch and workspace. It may cost again."
            } else {
                "It starts again under your approval, keeping the branch and workspace. It may cost again."
            };
            (
                " Retry ",
                confirm_dialog_lines(
                    vec![Line::from(Span::styled(
                        format!(
                            "Retry: starts a new attempt after {}.",
                            app.attempt_words(after)
                        ),
                        ink(),
                    ))],
                    vec![failure_group],
                    wrap(body, w).into_iter().map(Line::raw).collect(),
                    "Retry it",
                    "Any other key cancels.",
                ),
            )
        }
        Mode::ConfirmThreadAct(_, act) => crate::thread::confirm_act_lines(*act),
        Mode::ConfirmPlanAgain { .. } => {
            let w = (area.width as usize).saturating_sub(10).clamp(24, 72);
            let stopped_group = app
                .steps_here()
                .and_then(|s| s.plan_stopped.as_ref())
                .map(|stopped| {
                    wrap(&clean(&stopped.line), w)
                        .into_iter()
                        .map(Line::raw)
                        .collect()
                })
                .unwrap_or_default();
            (
                " Plan again ",
                confirm_dialog_lines(
                    vec![Line::from(Span::styled("Plan again?", ink()))],
                    vec![stopped_group],
                    wrap(
                        "The planner tries again on the same task. You approve the new plan before anything is built.",
                        w,
                    )
                    .into_iter()
                    .map(Line::raw)
                    .collect(),
                    "Plan again",
                    "Any other key changes nothing.",
                ),
            )
        }
        Mode::ConfirmPlan { .. } => {
            let w = (area.width as usize).saturating_sub(10).clamp(24, 72);
            (
                " Plan ",
                confirm_dialog_lines(
                    vec![Line::from(Span::styled("Ask for a plan?", ink()))],
                    vec![],
                    wrap(
                        "An agent reads the project and proposes a plan. Nothing builds until you approve it.",
                        w,
                    )
                    .into_iter()
                    .map(Line::raw)
                    .collect(),
                    "Ask for a plan",
                    "Any other key changes nothing.",
                ),
            )
        }
        Mode::ConfirmStop(run) => (
            " Stop ",
            vec![
                Line::raw(""),
                Line::from(Span::styled(
                    format!("Stop {}?", app.attempt_words(*run)),
                    ink(),
                )),
                Line::raw(""),
                Line::from(sheet::act("Enter", "Stop it", true)),
                Line::from(Span::styled("Any other key keeps it running.", dim())),
            ],
        ),
        Mode::ConfirmAnswer(pin) => {
            let Some((q, o)) = app
                .selected_item()
                .and_then(|it| it.question())
                .filter(|q| q.id == pin.question)
                .and_then(|q| {
                    q.options
                        .get(pin.index)
                        .filter(|o| o.id == pin.option)
                        .map(|o| (q.clone(), o.clone()))
                })
            else {
                app.drawn_dialog = None;
                return;
            };
            // The question, the answer and what it does, every word (wrapped, never cut): a person's yes to exactly
            // this. When the window can't hold it all, Enter sends nothing and the words say where to answer.
            let w = (area.width as usize).saturating_sub(8).min(72);
            let mut lines = vec![Line::raw("")];
            lines.extend(
                wrap(&clean(&q.text), w)
                    .into_iter()
                    .map(|l| Line::from(Span::styled(l, ink()))),
            );
            lines.push(Line::raw(""));
            lines.extend(
                wrap(&clean(&o.label), w)
                    .into_iter()
                    .map(|l| Line::from(Span::styled(l, ink()))),
            );
            lines.extend(wrap(&clean(&o.consequence), w).into_iter().map(Line::raw));
            lines.push(Line::raw(""));
            lines.push(Line::from(sheet::act("Enter", "Send this answer", true)));
            lines.push(Line::from(Span::styled(
                "Esc cancels · j/k or Space scrolls",
                dim(),
            )));
            (" Answer ", lines)
        }
        Mode::Build { .. } | Mode::Approve { .. } => return draw_build(f, app, area),
        Mode::CommandSheet { .. } => return draw_command_sheet(f, app, area),
        Mode::ConfirmProposal(_) => return draw_proposal_dialog(f, app, area),
        Mode::ConfirmInstall { .. }
        | Mode::PickModel(_)
        | Mode::ConfirmModels(_)
        | Mode::ConfirmSignInAgain { .. } => match crate::agents::dialog_lines(app, area) {
            Some(shown) => shown,
            None => return,
        },
        Mode::StartThread(_) => return crate::thread::draw_start(f, app, area),
        Mode::ConfirmThread(_) => match crate::thread::confirm_lines(app, area) {
            Some(shown) => shown,
            None => return,
        },
        Mode::ConfirmAccept(pin) => {
            // What is shown is the pinned result: the same facts the act posts, and what accepting means.
            let pin = pin.clone();
            let facts = facts_of(app);
            let w = (area.width as usize).saturating_sub(8).min(84);
            let notes = app.notes_of(&pin.task, pin.run);
            let label = |l: &str| Span::styled(format!("{l:<10}"), dim());
            let run = pin.run;
            // (scripts/tui-e2e.mjs waits for exactly this heading; src/tui-e2e-env.test.ts holds the two together.)
            let mut lines = vec![
                Line::raw(""),
                Line::from(Span::styled(
                    format!("Accept the result of {}?", app.attempt_words(run)),
                    ink(),
                )),
                Line::raw(""),
            ];
            if let Some((files, add, del)) = pin.totals.or(facts.totals) {
                lines.push(Line::from(vec![
                    label("Changes"),
                    Span::raw(format!("{}, ", files_words(files))),
                    Span::styled(format!("+{add}"), passed()),
                    Span::raw(" "),
                    Span::styled(format!("−{del}"), failed()),
                ]));
            }
            lines.push(Line::from(vec![
                label("Checks"),
                Span::styled(facts.checks.short(), checks_style(facts.checks)),
            ]));
            lines.push(Line::from(vec![
                label("Cost"),
                Span::raw(
                    facts
                        .cost
                        .map_or("not recorded".to_string(), |c| format!("${c:.2}")),
                ),
            ]));
            let wrapped = |lines: &mut Vec<Line<'static>>, l: &str, words: &str, style: Style| {
                for (i, piece) in wrap(words, w.saturating_sub(10).max(16))
                    .into_iter()
                    .enumerate()
                {
                    lines.push(Line::from(vec![
                        if i == 0 {
                            label(l)
                        } else {
                            Span::raw(" ".repeat(10))
                        },
                        Span::styled(piece, style),
                    ]));
                }
            };
            if let Some(needs) = &facts.needs {
                wrapped(&mut lines, "Who", needs, ink());
            }
            for b in &facts.blockers {
                wrapped(&mut lines, "Blocked", b, failed());
            }
            if let Some(owed) = &facts.owed {
                wrapped(&mut lines, "Means", owed_words(owed), Style::default());
            }
            if !notes.is_empty() {
                if app.accept_attach {
                    lines.push(Line::raw(""));
                    lines.push(Line::from(Span::styled(
                        "These notes go with it (saved on the result):",
                        ink(),
                    )));
                    for part in review::batch_text(&notes, "").split('\n') {
                        lines.extend(wrap(part, w).into_iter().map(Line::raw));
                    }
                } else {
                    wrapped(
                        &mut lines,
                        "Notes",
                        &format!("{} kept · t attaches them", notes.len()),
                        Style::default(),
                    );
                }
            }
            lines.push(Line::raw(""));
            lines.push(Line::raw("It completes the task."));
            lines.push(Line::raw(""));
            lines.push(Line::from(sheet::act(
                "Enter",
                if app.accept_attach {
                    "Accept with the notes"
                } else {
                    "Accept"
                },
                true,
            )));
            if !notes.is_empty() {
                lines.push(Line::from(sheet::act(
                    "t",
                    if app.accept_attach {
                        "Don't attach the notes"
                    } else {
                        "Attach the notes"
                    },
                    false,
                )));
            }
            lines.push(Line::from(Span::styled(
                "Esc cancels · j/k or Space scrolls",
                dim(),
            )));
            if !app.accept_reason.is_empty() {
                wrapped(&mut lines, "Reason", &app.accept_reason, ink());
            }
            (" Accept ", lines)
        }
        Mode::AcceptReason(_, text) => (
            " Exception reason ",
            vec![
                Line::raw("Why accept despite these issues?"),
                Line::raw(clean(text)).style(crate::theme::field()),
                Line::raw("Enter reviews your reason · Esc cancels"),
            ],
        ),
        Mode::SendBack(pin, typed) => {
            // The notes going back, and the words for the whole change being typed. Not yet a send: Enter shows the
            // whole text to read to its end (SendReview), and only that text is posted.
            let pin = pin.clone();
            let typed = typed.clone();
            let w = (area.width as usize).saturating_sub(8).min(84);
            let notes = app.notes_of(&pin.task, pin.run);
            let room_lines = (area.height as usize).saturating_sub(12).max(1);
            let attempt = app.attempt_words(pin.run);
            let head = if notes.is_empty() {
                format!("Send back {attempt}, saying what to change:")
            } else {
                format!("Send back {attempt} with:")
            };
            let mut lines = vec![
                Line::raw(""),
                Line::from(Span::styled(head, ink())),
                Line::raw(""),
            ];
            let mut body: Vec<Line<'static>> = vec![];
            if !notes.is_empty() {
                for part in review::batch_text(&notes, "").split('\n') {
                    body.extend(wrap(part, w).into_iter().map(Line::raw));
                }
                body.push(Line::raw(""));
            }
            if body.len() > room_lines {
                let more = body.len() - room_lines + 1;
                body.truncate(room_lines - 1);
                body.push(Line::from(Span::styled(
                    format!("… {more} more lines: you read them all before it's sent"),
                    dim(),
                )));
            }
            lines.extend(body);
            let label = if notes.is_empty() {
                "What to change: "
            } else {
                "For the whole change: "
            };
            let room = w.saturating_sub(width(label) + 1);
            let shown: String = {
                let chars: Vec<char> = typed.chars().collect();
                let mut used = 0;
                let mut start = chars.len();
                while start > 0 && used + width(&chars[start - 1].to_string()) <= room {
                    start -= 1;
                    used += width(&chars[start].to_string());
                }
                chars[start..].iter().collect()
            };
            lines.push(
                Line::from(vec![
                    Span::styled(label, dim()),
                    Span::raw(shown),
                    Span::styled("▏", ink()),
                ])
                .style(crate::theme::field()),
            );
            lines.push(Line::raw(""));
            let builds = pin.build_now;
            if builds {
                lines.push(Line::raw(
                    "Builds again on the same terms with these notes.",
                ));
            }
            let mut keys = sheet::act("Enter", "Review notes", true);
            keys.push(Span::raw("   "));
            keys.extend(sheet::act("Esc", "Keep the notes", false));
            lines.push(Line::from(keys));
            (" Send back ", lines)
        }
        Mode::SendReview { .. } => return draw_send_review(f, app, area),
        Mode::Sending(words) => (
            " Saving ",
            vec![
                Line::raw(""),
                Line::from(Span::styled(words.clone(), ink())),
                Line::raw(""),
                Line::from(Span::styled("Wait for Toolroll's answer.", dim())),
            ],
        ),
        Mode::Fatal(words, _) => {
            let mut lines = vec![Line::raw("")];
            lines.extend(
                wrap(words, 56)
                    .into_iter()
                    .map(|l| Line::from(Span::styled(l, ink()))),
            );
            lines.push(Line::raw(""));
            lines.push(Line::from(Span::styled("Press any key to close.", dim())));
            (" Toolroll ", lines)
        }
        _ => return,
    };
    let confirmation = matches!(app.mode, Mode::ConfirmAnswer(_) | Mode::ConfirmAccept(_));
    let fits = lines.len() + 2 <= area.height as usize && area.width >= 40;
    if confirmation && fits {
        app.confirm_scroll = 0;
        if matches!(app.mode, Mode::ConfirmAnswer(_)) {
            app.answer_shown = true;
        } else {
            app.batch_shown = true;
        }
    }
    if confirmation && !fits {
        let (r, inner_w) = modal_rect(area, 92);
        let visible = r.height.saturating_sub(9) as usize;
        let body = lines;
        let mut seen = if matches!(app.mode, Mode::ConfirmAnswer(_)) {
            app.answer_shown
        } else {
            app.batch_shown
        };
        render_scroll_modal(
            f,
            r,
            inner_w,
            title,
            visible == 0 || inner_w < 20,
            "Window too small to show here. Press w to review in the browser.",
            &mut app.confirm_scroll,
            visible,
            &mut seen,
            false,
            || (Line::raw(""), body),
            |_, _, _, _, _, _| {},
        );
        if matches!(app.mode, Mode::ConfirmAnswer(_)) {
            app.answer_shown = seen;
        } else {
            app.batch_shown = seen;
        }
        return;
    }
    let w = lines
        .iter()
        .map(|l| l.width())
        .max()
        .unwrap_or(20)
        .max(title.len()) as u16
        + 4;
    let r = centered(area, w + 2, lines.len() as u16 + 2);
    let block = dialog(f, r, title);
    f.render_widget(Paragraph::new(lines).block(block), r);
}

pub(super) fn draw_task_builder(f: &mut Frame, app: &mut App, area: Rect) {
    use crate::app::BuilderControl;
    let Mode::TaskBuilder { task, form, index } = &app.mode else {
        return;
    };
    let width = area.width.saturating_sub(2).min(82);
    let height = area.height.saturating_sub(2).min(22);
    let rect = Rect::new(
        area.x + (area.width - width) / 2,
        area.y + (area.height - height) / 2,
        width,
        height,
    );
    let block = dialog(f, rect, " Change task builder ");
    let inner = block.inner(rect);
    let w = usize::from(inner.width);
    let mut lines = vec![
        Line::from(Span::styled(fit(&clean(task), w), dim())),
        Line::raw(""),
    ];
    let Some(form) = form else {
        lines.push(Line::raw("Reading this task’s configured builders…"));
        f.render_widget(Paragraph::new(lines).block(block), rect);
        return;
    };
    let name = |value: &str| clean(&value.replace('|', " · "));
    let choice = form.choices.get(*index);
    let changed = choice.is_some() && choice != form.current.as_ref();
    let summary = choice
        .map(|v| format!("Next builder: {}", name(v)))
        .unwrap_or_default();
    let mut foot: Vec<Line> = wrap(&summary, w.max(1))
        .into_iter()
        .map(Line::raw)
        .collect();
    foot.extend(
        wrap("Changing the builder requires a new approval.", w.max(1))
            .into_iter()
            .map(|s| Line::from(Span::styled(s, dim()))),
    );
    let rows = usize::from(inner.height).saturating_sub(lines.len() + foot.len() + 3);
    if rows == 0 || w < 22 {
        app.drawn_dialog = None;
        f.render_widget(
            Paragraph::new("Enlarge the terminal to choose a builder. Esc goes back.").block(block),
            rect,
        );
        return;
    }
    let start = index.saturating_sub(rows - 1);
    for (i, value) in form.choices.iter().enumerate().skip(start).take(rows) {
        let current = if form.current.as_ref() == Some(value) {
            " · current"
        } else {
            ""
        };
        let text = format!(
            "{} {}{}",
            if i == *index { ">" } else { " " },
            name(value),
            current
        );
        let style = if i == *index { selected() } else { ink() };
        let row = Rect::new(inner.x, inner.y + lines.len() as u16, inner.width, 1);
        app.areas
            .builder_controls
            .push((row, BuilderControl::Choose(i)));
        lines.push(sheet::band(
            Line::from(Span::styled(fit(&text, w), style)),
            w,
            style,
        ));
    }
    lines.push(Line::raw(""));
    lines.append(&mut foot);
    lines.push(Line::raw(""));
    let save = sheet::button("Use builder", "Enter", true);
    let back = sheet::button("Back", "Esc", false);
    let y = inner.y + lines.len() as u16;
    let mut buttons = vec![];
    if changed {
        app.areas.builder_controls.push((
            Rect::new(inner.x, y, save.width() as u16, 1),
            BuilderControl::Save,
        ));
        buttons.extend([save, Span::raw(" ")]);
    }
    let x = inner.x + sheet::spans_width(&buttons) as u16;
    if x + back.width() as u16 <= inner.right() {
        app.areas.builder_controls.push((
            Rect::new(x, y, back.width() as u16, 1),
            BuilderControl::Back,
        ));
        buttons.push(back);
    }
    lines.push(Line::from(buttons));
    f.render_widget(Paragraph::new(lines).block(block), rect);
}

/// A dialog's sheet over the screen: what is behind it fades (the scrim), and the dialog is paper with a rounded
/// outline and its title in it.
pub fn dialog(f: &mut Frame, r: Rect, title: &str) -> Block<'static> {
    sheet::scrim(f.buffer_mut());
    f.render_widget(Clear, r);
    Block::bordered()
        .border_type(BorderType::Rounded)
        .style(base().patch(crate::theme::raised()))
        .border_style(dim())
        .padding(Padding::horizontal(1))
        .title(Span::styled(title.to_string(), ink()))
}

/// An act's answer that names a command (app.rs Mode::CommandSheet, everyday-9 C2): its words whole, then the command
/// on lines of its own, cut by cells only so its bytes read in order; scrolled with j/k when the window is short. `c`
/// puts the command's exact bytes in the terminal's scrollback, the one way it is copied.
pub(super) fn draw_command_sheet(f: &mut Frame, app: &mut App, area: Rect) {
    let Mode::CommandSheet {
        words,
        command,
        refused,
        scroll,
    } = &mut app.mode
    else {
        return;
    };
    let w = area.width.saturating_sub(4).min(84);
    let inner_w = usize::from(w.saturating_sub(4)).max(8);
    let mut body: Vec<Line<'static>> = wrap(&clean(words), inner_w)
        .into_iter()
        .map(|l| Line::from(Span::styled(l, ink())))
        .collect();
    // A refusal too long for the status line has no command: its words alone, and nothing to copy.
    if !command.is_empty() {
        body.push(Line::raw(""));
        let bold = ink().add_modifier(Modifier::BOLD);
        for piece in crate::text::chunks(&clean(command), inner_w) {
            body.push(Line::from(Span::styled(piece, bold)));
        }
    }
    // Inside the border: a blank above, then the foot (a blank, where the reading stands, the keys).
    let room = usize::from(area.height.saturating_sub(2)).saturating_sub(4);
    let visible = body.len().min(room.max(1));
    let max_scroll = body.len().saturating_sub(visible);
    if *scroll > max_scroll {
        *scroll = max_scroll;
    }
    let end = (*scroll + visible).min(body.len());
    let mut lines = vec![Line::raw("")];
    lines.extend(body[*scroll..end].iter().cloned());
    lines.push(Line::raw(""));
    if visible < body.len() {
        let first = *scroll + 1;
        let at = format!("Lines {first}–{end} of {} · j/k scroll", body.len());
        lines.push(Line::from(Span::styled(at, dim())));
    }
    let mut keys = Vec::new();
    if !command.is_empty() {
        keys = sheet::act("c", "copies the command,", true);
        keys.push(Span::raw("  "));
    }
    keys.extend(sheet::act("Esc", "closes", false));
    lines.push(Line::from(keys));
    let title = if *refused { " Not done " } else { " Done " };
    let h = (lines.len() as u16 + 2).min(area.height);
    let r = Rect {
        x: area.x + area.width.saturating_sub(w) / 2,
        y: area.y + area.height.saturating_sub(h) / 2,
        width: w,
        height: h,
    };
    let block = dialog(f, r, title);
    f.render_widget(Paragraph::new(lines).block(block), r);
}

fn confirm_dialog_lines(
    ask_lines: Vec<Line<'static>>,
    context_groups: Vec<Vec<Line<'static>>>,
    body_lines: Vec<Line<'static>>,
    enter_label: &str,
    cancel_words: &'static str,
) -> Vec<Line<'static>> {
    let mut lines = vec![Line::raw("")];
    lines.extend(ask_lines);
    lines.push(Line::raw(""));
    for group in context_groups {
        if !group.is_empty() {
            lines.extend(group);
            lines.push(Line::raw(""));
        }
    }
    lines.extend(body_lines);
    lines.push(Line::raw(""));
    lines.push(Line::from(sheet::act("Enter", enter_label, true)));
    lines.push(Line::from(Span::styled(cancel_words, dim())));
    lines
}

fn modal_rect(area: Rect, max_w: u16) -> (Rect, usize) {
    let w = area.width.saturating_sub(4).min(max_w);
    let h = area.height.saturating_sub(2);
    let r = Rect {
        x: area.x + (area.width.saturating_sub(w)) / 2,
        y: area.y + 1,
        width: w,
        height: h,
    };
    (r, w.saturating_sub(4) as usize)
}

#[allow(clippy::too_many_arguments)]
fn render_scroll_modal(
    f: &mut Frame,
    r: Rect,
    inner_w: usize,
    title: &str,
    too_small: bool,
    too_long_msg: &str,
    scroll: &mut usize,
    visible: usize,
    seen_end: &mut bool,
    trailing_blank: bool,
    build_body: impl FnOnce() -> (Line<'static>, Vec<Line<'static>>),
    append_footer: impl FnOnce(usize, usize, bool, &Block<'static>, Rect, &mut Vec<Line<'static>>),
) {
    let block = dialog(f, r, title);
    if too_small {
        *seen_end = false;
        let lines: Vec<Line<'static>> = wrap(too_long_msg, inner_w.max(8))
            .into_iter()
            .map(|l| Line::from(Span::styled(l, ink())))
            .collect();
        f.render_widget(Paragraph::new(lines).block(block), r);
        return;
    }
    let (heading, body) = build_body();
    let total = body.len();
    let max_scroll = total.saturating_sub(visible);
    if *scroll > max_scroll {
        *scroll = max_scroll;
    }
    let end = (*scroll + visible).min(total);
    if end >= total {
        *seen_end = true;
    }
    let mut lines = vec![heading, Line::raw("")];
    lines.extend(body[*scroll..end].iter().cloned());
    lines.push(Line::raw(""));
    if end < total {
        lines.push(Line::from(Span::styled(
            format!(
                "Read {end}/{total} · ↓ {} more lines: j or Space reads on",
                total - end
            ),
            ink(),
        )));
    } else if trailing_blank {
        lines.push(Line::raw(""));
    }
    append_footer(end, total, *seen_end, &block, r, &mut lines);
    f.render_widget(Paragraph::new(lines).block(block), r);
}

/// The words that end Build's terms when the window can't show them at all.
pub const TERMS_TOO_LONG: &str =
    "These terms are too long to show here — press w to review them in the browser.";

/// Build's terms, or a waiting plan's (Approve), every term and every line whole (wrapped, never cut), scrolled with
/// j/k. The end having been drawn is what lets Enter build or approve (app.rs Mode::Build and Mode::Approve
/// `seen_end`): a person's yes is to exactly what they were shown.
pub(super) fn draw_build(f: &mut Frame, app: &mut App, area: Rect) {
    let unfold = app.build_unfold;
    let (approving, terms, scroll, seen_end) = match &mut app.mode {
        Mode::Build {
            terms,
            scroll,
            seen_end,
            ..
        } => (false, terms, scroll, seen_end),
        Mode::Approve {
            terms,
            scroll,
            seen_end,
            ..
        } => (true, terms, scroll, seen_end),
        _ => return,
    };
    let (r, inner_w) = modal_rect(area, 98);
    let label_w = terms
        .iter()
        .map(|(l, _)| width(l))
        .max()
        .unwrap_or(0)
        .min(18);
    let text_w = inner_w.saturating_sub(label_w + 2);
    // Head 2 lines, foot 4 lines: what's left shows the terms.
    let visible = (r.height as usize).saturating_sub(if approving { 9 } else { 8 });
    let title = if approving {
        " Review plan "
    } else {
        " New task "
    };
    render_scroll_modal(
        f,
        r,
        inner_w,
        title,
        text_w < 16 || visible < 3,
        TERMS_TOO_LONG,
        scroll,
        visible,
        seen_end,
        true,
        || {
            let mut body: Vec<Line<'static>> = vec![];
            for (label, words) in terms.iter() {
                let mut first = true;
                // The Usual row is its summary line, then each setting on its own line: folded to the summary, with how to
                // see them all (the summary is the engine's own words for them).
                let parts: Vec<&str> = words.split('\n').collect();
                let folded = label == "Usual" && parts.len() > 1 && !unfold;
                let shown: Vec<String> = if folded {
                    vec![
                        parts[0].to_string(),
                        format!("f shows all {} settings", parts.len() - 1),
                    ]
                } else {
                    parts.iter().map(|p| p.to_string()).collect()
                };
                for (pi, part) in shown.iter().enumerate() {
                    let hint = folded && pi == 1;
                    for piece in wrap(&clean(part), text_w) {
                        let lead = if first {
                            format!("{:<width$}  ", label, width = label_w)
                        } else {
                            " ".repeat(label_w + 2)
                        };
                        let lead = if first && width(label) > label_w {
                            format!("{label}  ")
                        } else {
                            lead
                        };
                        first = false;
                        body.push(Line::from(vec![
                            Span::styled(lead, dim()),
                            if hint {
                                Span::styled(piece, dim())
                            } else {
                                Span::raw(piece)
                            },
                        ]));
                    }
                }
            }
            let head = Line::from(Span::styled(
                if approving {
                    "Approve exactly this:"
                } else {
                    "Build approves exactly this:"
                },
                ink(),
            ));
            (head, body)
        },
        |end, total, seen, block, r, lines| {
            if approving {
                use crossterm::event::KeyCode;
                let inner = block.inner(r);
                app.areas.approval_dialog = r;
                let mut add_control = |row: usize, span: Span<'static>, key: KeyCode| {
                    let rect = Rect {
                        x: inner.x,
                        y: inner.y.saturating_add(row as u16),
                        width: (span.width() as u16).min(inner.width),
                        height: 1,
                    };
                    if rect.y < inner.bottom() {
                        app.areas.approval_controls.push((rect, key));
                    }
                    Line::from(span)
                };
                if end < total {
                    let row = lines.len() - 1;
                    let words = format!("Read more · {} lines left", total - end);
                    lines[row] = add_control(
                        row,
                        sheet::button(&words, "Space", false),
                        KeyCode::PageDown,
                    );
                }
                if seen {
                    lines.push(add_control(
                        lines.len(),
                        sheet::button("Approve build", "Enter", true),
                        KeyCode::Enter,
                    ));
                } else {
                    lines.push(Line::from(Span::styled(
                        "Read to the end to approve.",
                        dim(),
                    )));
                }
                lines.push(add_control(
                    lines.len(),
                    sheet::button("Open in browser", "w", false),
                    KeyCode::Char('w'),
                ));
                lines.push(add_control(
                    lines.len(),
                    sheet::button("Back", "Esc", false),
                    KeyCode::Esc,
                ));
                return;
            }
            if seen {
                lines.push(Line::from(sheet::act("Enter", "Build", true)));
            } else {
                lines.push(Line::from(Span::styled(
                    "Enter builds once you've read to the end.",
                    dim(),
                )));
            }
            let mut keys = sheet::act("p", "Plan it first", false);
            keys.push(Span::raw("   "));
            keys.extend(sheet::act("w", "Review in the browser", false));
            lines.push(Line::from(keys));
            lines.push(Line::from(Span::styled("Esc files nothing.", dim())));
        },
    );
}

/// Confirming a Lead proposal card (`Mode::ConfirmProposal`): every plain-text line drawn whole (scrolled with j/k or
/// Space), `seen_end` required before Enter/y confirms, and explicit `a` arming when `irreversible` is true.
pub(super) fn draw_proposal_dialog(f: &mut Frame, app: &mut App, area: Rect) {
    let Mode::ConfirmProposal(pin) = &mut app.mode else {
        return;
    };
    let (r, inner_w) = modal_rect(area, 88);
    let footer_h = if pin.irreversible { 7 } else { 5 };
    let visible = (r.height as usize).saturating_sub(3 + footer_h);
    let title = format!(" {} ", fit(&pin.label, inner_w.saturating_sub(2).max(8)));
    let irreversible = pin.irreversible;
    let armed = pin.armed;
    let action_label = pin.action_label.clone();
    let pin_lines = pin.lines.clone();
    let pin_label = pin.label.clone();
    render_scroll_modal(
        f,
        r,
        inner_w,
        &title,
        inner_w < 16 || visible < 2,
        "Make the window larger to read this proposal whole before confirming.",
        &mut pin.scroll,
        visible,
        &mut pin.seen_end,
        false,
        || {
            let mut body: Vec<Line<'static>> = Vec::new();
            for (i, line_str) in pin_lines.iter().enumerate() {
                let style = if i == 0 {
                    ink().add_modifier(Modifier::BOLD)
                } else {
                    ink()
                };
                for piece in wrap(&clean(line_str), inner_w) {
                    body.push(Line::from(Span::styled(piece, style)));
                }
            }
            if body.is_empty() {
                body.push(Line::from(Span::styled(pin_label, ink())));
            }
            (
                Line::from(Span::styled("Confirm exactly this proposal:", dim())),
                body,
            )
        },
        |_end, _total, seen, _block, _r, lines| {
            if irreversible {
                let check = if armed { "[x]" } else { "[ ]" };
                let style = if armed { failed() } else { ink() };
                lines.push(Line::from(Span::styled(
                    format!("{check} I understand this cannot be undone (press a to toggle)"),
                    style,
                )));
                lines.push(Line::raw(""));
            }
            if seen && (!irreversible || armed) {
                let mut acts = sheet::act("Enter", &action_label, true);
                acts.push(Span::raw("   "));
                acts.extend(sheet::act("Esc", "Cancel", false));
                lines.push(Line::from(acts));
            } else if !seen {
                lines.push(Line::from(Span::styled(
                    "Read to the end first (j or Space), then press Enter.",
                    dim(),
                )));
            } else {
                lines.push(Line::from(Span::styled(
                    "Press a to arm irreversible confirmation, or Esc to cancel.",
                    dim(),
                )));
            }
        },
    );
}

/// Send back's whole text, exactly as it will be posted: every line wrapped (never cut), scrolled with j/k or Space.
/// Drawing its end is what lets Enter send (app.rs Mode::SendReview `seen_end`), as with Build's terms.
pub(super) fn draw_send_review(f: &mut Frame, app: &mut App, area: Rect) {
    let Mode::SendReview {
        pin,
        text,
        scroll,
        seen_end,
        ..
    } = &mut app.mode
    else {
        return;
    };
    let (r, inner_w) = modal_rect(area, 98);
    let visible = (r.height as usize).saturating_sub(2 + 6);
    render_scroll_modal(
        f,
        r,
        inner_w,
        " Send back ",
        inner_w < 16 || visible < 3,
        crate::app::NOTES_TOO_LONG,
        scroll,
        visible,
        seen_end,
        true,
        || {
            let mut body: Vec<Line<'static>> = vec![];
            if pin.build_now {
                body.extend(
                    wrap("Builds again on the same terms with these notes.", inner_w)
                        .into_iter()
                        .map(Line::raw),
                );
                body.push(Line::raw(""));
            }
            for part in text.split('\n') {
                body.extend(wrap(part, inner_w).into_iter().map(Line::raw));
            }
            (
                Line::from(Span::styled(
                    format!("Build #{} goes back with exactly this:", pin.run),
                    ink(),
                )),
                body,
            )
        },
        |_end, _total, seen, _block, _r, lines| {
            if seen {
                lines.push(Line::from(sheet::act(
                    "Enter",
                    if pin.build_now {
                        "Send back and build"
                    } else {
                        "Send back"
                    },
                    true,
                )));
            } else {
                lines.push(Line::from(Span::styled(
                    "Enter sends once you've read to the end.",
                    dim(),
                )));
            }
            lines.push(Line::from(sheet::act(
                "Esc",
                "Back to your words (nothing is sent)",
                false,
            )));
        },
    );
}
