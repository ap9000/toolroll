use super::*;

pub(crate) fn draw_right(f: &mut Frame, app: &mut App, area: Rect) {
    app.areas.right = area;
    app.areas.tabs.clear();
    let item = app.selected_item().cloned();
    let w = area.width as usize;
    // The bottom: a question waiting (a card), and the composer (steering, a note, a new task or thread).
    let question = item.as_ref().and_then(|i| i.question()).cloned();
    let roomy = area.height >= 22;
    let q_lines = question
        .as_ref()
        .map(|q| q.options.len().min(9) as u16 + if roomy { 5 } else { 2 })
        .unwrap_or(0);
    let input = matches!(
        app.mode,
        Mode::Steer(_) | Mode::Note(..) | Mode::NewTask(..) | Mode::NewThread(_)
    );
    // The composer stays at the foot of a running build's Live and Terminal (live console) tabs, ready to steer.
    let live_build = item.as_ref().is_some_and(|i| i.is_task && !i.thread)
        && (app.tab == Tab::Live || (app.tab == Tab::Terminal && app.pane_here().is_none()))
        && app.steps.as_ref().is_some_and(|s| s.live_run.is_some());
    // (A question waiting takes the foot instead: the composer shows again once it is answered, or while typing.)
    let composer_h = if input || (live_build && area.height >= 12 && question.is_none()) {
        let rows = if matches!(app.mode, Mode::NewTask(..) | Mode::NewThread(_)) {
            2
        } else {
            1
        };
        if roomy {
            // A gutter row, then the box: its outline and its rows.
            rows + 3
        } else {
            rows
        }
    } else {
        0
    };
    let builder_task = app.builder_task();
    // The approval terms describe the saved plan. A build card describes the last run.
    let proposed = app
        .steps_here()
        .filter(|_| builder_task.is_some())
        .and_then(|s| {
            let cards = s.cards.as_ref()?;
            if !cards.iter().any(|c| c.key == "build" && !c.runs.is_empty()) {
                return None;
            }
            let terms = cards.iter().find(|c| c.key == "approve")?.terms.as_ref()?;
            let row = terms
                .rows
                .iter()
                .find(|r| r.label == "Your pick" && r.words.starts_with("builder "))
                .or_else(|| terms.rows.iter().find(|r| r.label == "Agent"))?;
            Some(format!("Awaiting approval · {}", clean(&row.words)))
        });
    // The head: the task with its badge, what runs it, optional proposed-builder note, its step strip, and rule.
    // Reclaim the extra blank row when no proposed-builder note exists so more task content fits above the fold.
    let has_proposed = roomy && proposed.is_some();
    let head_h: u16 =
        if app.steps.is_some() { 3 } else { 2 } + u16::from(roomy) + u16::from(has_proposed);
    let [tabs, _, head, content, qa, input_row] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(u16::from(roomy)),
        Constraint::Length(head_h),
        Constraint::Min(1),
        Constraint::Length(q_lines),
        Constraint::Length(composer_h),
    ])
    .areas(area);
    app.areas.content = content;
    // The tab track: the tab on screen lit, the others on the fill.
    let mut spans = vec![];
    let mut x = tabs.x;
    let fills = crate::theme::fills();
    for (i, tab) in Tab::ALL.iter().enumerate() {
        let label = tab.label();
        let shown = if fills {
            format!("  {label}  ")
        } else {
            label.to_string()
        };
        if i > 0 && !fills {
            spans.push(Span::styled(" · ", dim()));
            x += 3;
        }
        let style = if *tab == app.tab {
            crate::theme::tab_on()
        } else {
            crate::theme::tab_off()
        };
        let lw = width(&shown) as u16;
        app.areas.tabs.push((x, x + lw, *tab));
        x += lw;
        spans.push(Span::styled(shown, style));
    }
    // Narrow (one column): where this task is in the list, and the universal Esc route back to it.
    if app.narrow && !app.items.is_empty() {
        let at = format!("{} of {} · Esc list", app.selected + 1, app.items.len());
        let used = sheet::spans_width(&spans);
        let room = (tabs.width as usize).saturating_sub(used);
        if room > width(&at) + 1 {
            spans.push(Span::raw(" ".repeat(room - width(&at))));
            spans.push(Span::styled(at, dim()));
        } else if room > 6 {
            // No room for the way back: the position alone.
            let short = format!("{}/{}", app.selected + 1, app.items.len());
            if room > width(&short) + 1 {
                spans.push(Span::raw(" ".repeat(room - width(&short))));
                spans.push(Span::styled(short, dim()));
            }
        }
    } else if !app.narrow && item.as_ref().is_some_and(|i| i.is_task && !i.thread) {
        // Use empty right-side tab-bar space for zero-scroll task vitals (Cursor/Devin pattern):
        // on Live/Steps/Terminal show diff totals when loaded; on Diff show current file/line position.
        let mut vitals: Vec<Span<'static>> = vec![];
        if app.tab == Tab::Diff {
            if let Some(d) = &app.diff {
                if !d.files.is_empty() {
                    let pos = if app.rows.is_empty() {
                        format!("file {}/{}", app.diff_index + 1, d.files.len())
                    } else {
                        format!(
                            "file {}/{} · line {}/{}",
                            app.diff_index + 1,
                            d.files.len(),
                            (app.diff_cursor + 1).min(app.rows.len()),
                            app.rows.len()
                        )
                    };
                    vitals.push(Span::styled(pos, dim()));
                }
            }
        } else if let Some((files, add, del)) = facts_of(app).totals {
            vitals.push(Span::styled(format!("{} ", files_words(files)), dim()));
            vitals.push(Span::styled(format!("+{add}"), passed()));
            vitals.push(Span::raw(" "));
            vitals.push(Span::styled(format!("−{del}"), failed()));
            if let Some(kept) = app
                .diff
                .as_ref()
                .and_then(|d| d.run.map(|r| app.notes_of(&d.task, r).len()))
                .filter(|&k| k > 0)
            {
                vitals.push(Span::styled(
                    format!(" · {kept} {}", if kept == 1 { "note" } else { "notes" }),
                    ink(),
                ));
            }
        }
        if !vitals.is_empty() {
            let used = sheet::spans_width(&spans);
            let vw = sheet::spans_width(&vitals);
            let room = (tabs.width as usize).saturating_sub(used);
            if room >= vw + 2 {
                spans.push(Span::raw(" ".repeat(room - vw)));
                spans.extend(vitals);
            }
        }
    }
    f.render_widget(Paragraph::new(Line::from(spans)), tabs);
    // A Flexible thread: its own panel under the tabs (thread.rs).
    if let Some(it) = item.as_ref().filter(|i| i.thread) {
        let rest = Rect {
            y: area.y + 2,
            height: area.height.saturating_sub(2),
            ..area
        };
        // Its Diff tab: what it changed since it started, drawn as a result's changes are (read-only).
        if app.tab == Tab::Diff {
            let tw = rest.width as usize;
            let [head, body] =
                Layout::vertical([Constraint::Length(2), Constraint::Min(1)]).areas(rest);
            f.render_widget(
                Paragraph::new(vec![
                    Line::from(Span::styled(fit(&it.title, tw), ink())),
                    Line::from(Span::styled(fit(THREAD_DIFF_WORDS, tw), dim())),
                ]),
                head,
            );
            app.areas.content = body;
            draw_diff(f, app, body);
            return;
        }
        crate::thread::draw_panel(f, app, it, rest);
        return;
    }
    let Some(item) = item else {
        // No task yet: the welcome, with the composer at its foot while a new task (or thread) is typed.
        let rest = Rect {
            y: area.y + 2,
            height: area.height.saturating_sub(2 + composer_h),
            ..area
        };
        draw_first_run(f, app, rest);
        if composer_h > 0 {
            draw_composer(f, app, input_row, roomy);
        }
        return;
    };
    // Head: the task (a link to its page in the console, ours: link.rs), provenance facts, and the pipeline strip.
    // Give each fact one home (Prägnanz): when the pipeline strip already carries the active stage and there is no
    // mid-build Question chip to surface, omit the duplicate status badge beside the title.
    let show_title_badge =
        item.question().is_some() || !app.steps.as_ref().is_some_and(pipeline_carries_stage);
    let badge = show_title_badge.then(|| match look_of(&item).2 {
        None => sheet::chip(&fit(&item.word, 14)),
        Some(role) => sheet::badge(&fit(&item.word, 14), role),
    });
    let badge_w = badge.as_ref().map(|b| width(&b.content) + 2).unwrap_or(0);
    let title = fit(&item.title, w.saturating_sub(badge_w));
    if item.is_task {
        if let Some(url) = app
            .origin
            .as_deref()
            .and_then(|o| crate::link::task_url(o, &item.id))
        {
            app.areas.links.push(crate::link::LinkArea {
                x: head.x,
                y: head.y,
                width: (width(&title) as u16).min(head.width),
                url,
            });
        }
    }
    let mut title_spans = vec![Span::styled(title, ink())];
    if let Some(badge) = badge {
        title_spans.push(Span::raw("  "));
        title_spans.push(badge);
    }
    if let Some(presence) = app.presence.tasks.get(&item.id).and_then(|p| p.summary()) {
        title_spans.push(Span::raw("  "));
        title_spans.push(sheet::badge(&presence, crate::theme::Role::Running));
    }
    if let Some(chain) = app.relay_chains.get(&item.id).filter(|c| !c.is_empty()) {
        title_spans.push(Span::raw("  "));
        title_spans.push(sheet::badge(
            &toolroll_api::format_relay_chain(chain),
            crate::theme::Role::Fill,
        ));
    }
    if let Some(cands) = app.candidates.get(&item.id) {
        let pending = cands.iter().filter(|c| c.promoted_at.is_none()).count();
        if pending > 0 {
            let s = if pending == 1 { "" } else { "s" };
            title_spans.push(Span::raw("  "));
            title_spans.push(sheet::badge(
                &format!("{pending} candidate{s} · : promote"),
                crate::theme::Role::NeedsYou,
            ));
        } else if let Some(latest) = cands.iter().find(|c| c.promoted_at.is_some()) {
            let (label, role) = if let Some(pub_info) = latest.publication.as_ref() {
                let text = pub_info
                    .pr_number
                    .map(|n| format!("candidate PR #{n}"))
                    .unwrap_or_else(|| "candidate PR queued".to_string());
                (text, crate::theme::Role::Passed)
            } else {
                let (text, r) = match latest.live_check_state.as_deref() {
                    Some("passed") if latest.can_open_pr => (
                        "candidate checks passed · : open PR",
                        crate::theme::Role::Passed,
                    ),
                    Some("passed") => ("candidate checks passed", crate::theme::Role::Passed),
                    Some("failed") => ("candidate checks failed", crate::theme::Role::Failed),
                    Some("running") => ("candidate checks running", crate::theme::Role::Running),
                    Some("waiting") => ("candidate checks queued", crate::theme::Role::Running),
                    _ if latest.can_open_pr => (
                        "candidate promoted · : open PR",
                        crate::theme::Role::Running,
                    ),
                    _ => ("candidate promoted", crate::theme::Role::Running),
                };
                (text.to_string(), r)
            };
            title_spans.push(Span::raw("  "));
            title_spans.push(sheet::badge(&label, role));
        }
    }
    let mut head_lines = vec![Line::from(title_spans)];
    let button = sheet::button("Change builder", &key_name(app, Action::TaskBuilder), false);
    let available = if builder_task.is_some() {
        w.saturating_sub(button.width() + 1)
    } else {
        w
    };
    let mut facts = app
        .steps
        .as_ref()
        .and_then(|s| facts_line(app, s, available))
        .unwrap_or_else(|| {
            if app.approval_waiting() {
                Line::raw("")
            } else {
                Line::from(Span::styled(fit(&item.detail, available), dim()))
            }
        });
    if let Some(words) = proposed.as_ref().filter(|_| !roomy) {
        facts = Line::from(Span::styled(fit(words, available), ink()));
    }
    if let Some(task) = builder_task.filter(|_| head.height >= 2) {
        let mut row = vec![button, Span::raw(" ")];
        row.extend(facts.spans);
        facts = Line::from(row);
        app.areas.builder_button = Some((
            Rect::new(head.x, head.y + 1, facts.width().min(w) as u16, 1),
            task,
        ));
    }
    head_lines.push(fit_line(facts, w));
    if let Some(steps) = &app.steps {
        if has_proposed {
            head_lines.push(Line::from(Span::styled(
                fit(proposed.as_deref().unwrap_or(""), w),
                ink(),
            )));
        }
        app.areas.spinner_visible = matches!(app.mode, Mode::Normal | Mode::Steer(_))
            && !app.prefs.settings.reduced_motion
            && usize::from(head.height) > head_lines.len()
            && steps
                .cards
                .iter()
                .flatten()
                .any(|c| c.in_chain && c.mark == "live");
        let mark = if app.areas.spinner_visible {
            let frames = if app.prefs.settings.glyphs == crate::theme::Glyphs::Ascii {
                [marks().running, "/", "-", "\\"]
            } else {
                [marks().running, "◓", "◑", "◒"]
            };
            frames[app.spinner_frame % frames.len()]
        } else {
            marks().running
        };
        let row = head_lines.len() as u16;
        let rect = Rect::new(
            head.x,
            head.y + row,
            head.width,
            u16::from(row < head.height),
        );
        let (pipeline, targets) = pipeline_at(app, steps, rect, mark);
        app.areas.steps.extend(targets);
        head_lines.push(pipeline);
    }
    if roomy {
        // A rule under the head, across the sheet (joining the sheet's outline when it has one).
        head_lines.push(Line::from(Span::styled(
            if crate::theme::ruled() {
                format!("├{}┤", "─".repeat(w + 2))
            } else {
                "─".repeat(w + 4)
            },
            line(),
        )));
        let wide = Rect {
            x: head.x.saturating_sub(2),
            width: head.width + 4,
            ..head
        };
        let rule = head_lines.pop().unwrap();
        f.render_widget(Paragraph::new(head_lines), head);
        f.render_widget(
            Paragraph::new(rule),
            Rect {
                y: wide.bottom().saturating_sub(1),
                height: 1,
                ..wide
            },
        );
    } else {
        f.render_widget(Paragraph::new(head_lines), head);
    }
    match app.tab {
        Tab::Live => draw_live(f, app, &item, content),
        Tab::Steps => draw_steps(f, app, content),
        Tab::Diff => draw_diff(f, app, content),
        Tab::Terminal => draw_terminal(f, app, &item, content),
    }
    if let Some(q) = question {
        draw_question(f, app, &q, qa, roomy);
    }
    if composer_h > 0 {
        draw_composer(f, app, input_row, roomy);
    }
}

/// The question waiting, as a card outlined in ink with the needs-you chip: its words, then each answer (the one
/// picked lit). Small windows: the question and the answers only.
pub(super) fn draw_question(
    f: &mut Frame,
    app: &App,
    q: &toolroll_api::Question,
    area: Rect,
    roomy: bool,
) {
    if area.height == 0 {
        return;
    }
    let inner = if roomy {
        sheet::outline(
            f.buffer_mut(),
            Rect {
                height: area.height.saturating_sub(1),
                ..area
            },
            needs_you(),
        );
        Rect {
            x: area.x + 2,
            y: area.y + 1,
            width: area.width.saturating_sub(4),
            height: area.height.saturating_sub(3),
        }
    } else {
        area
    };
    let w = inner.width as usize;
    let mut lines = vec![];
    if roomy {
        lines.push(Line::from(vec![
            sheet::chip("Needs you"),
            Span::styled("  The agent asks", dim()),
        ]));
    }
    lines.push(Line::from(vec![
        Span::styled("Question: ", ink()),
        Span::styled(fit(&clean(&q.text), w.saturating_sub(10)), ink()),
    ]));
    for (i, o) in q.options.iter().take(9).enumerate() {
        let chosen = matches!(&app.mode, Mode::ConfirmAnswer(pin) if pin.index == i);
        let tag = if o.recommended { " (suggested)" } else { "" };
        let text = format!(
            "{} {}{} — {}",
            i + 1,
            clean(&o.label),
            tag,
            clean(&o.consequence)
        );
        let l = Line::from(Span::styled(
            format!("  {}", fit(&text, w.saturating_sub(2))),
            if chosen {
                Style::default().add_modifier(Modifier::BOLD)
            } else {
                Style::default()
            },
        ));
        lines.push(if chosen {
            sheet::band(l, w, selected())
        } else {
            l
        });
    }
    if roomy {
        let mut hint = vec![sheet::keycap("1-9")];
        hint.push(Span::styled(
            " picks an answer; you see it whole before it's sent",
            dim(),
        ));
        lines.push(Line::from(hint));
    }
    f.render_widget(Paragraph::new(lines), inner);
}

/// The composer at the foot of the panel: what is being typed (steering, a note, a new task or thread) with its caret,
/// or, on a running build, a quiet line saying a note can be sent; the keys on the right. Roomy: a filled box.
pub(crate) fn draw_composer(f: &mut Frame, app: &mut App, area: Rect, roomy: bool) {
    let inner = if roomy {
        let r = Rect {
            height: area.height.saturating_sub(1),
            y: area.y + 1,
            ..area
        };
        if crate::theme::fills() {
            sheet::paint(f.buffer_mut(), r, base().patch(crate::theme::raised()));
        }
        sheet::outline(f.buffer_mut(), r, line());
        Rect {
            x: r.x + 2,
            y: r.y + 1,
            width: r.width.saturating_sub(4),
            height: r.height.saturating_sub(2),
        }
    } else {
        area
    };
    let rows = if let Mode::NewTask(_, plan) = &app.mode {
        // New task: where it goes, to whom, and how Enter files it, on the line above what's typed.
        let [hint, typed] =
            Layout::vertical([Constraint::Length(1), Constraint::Length(1)]).areas(inner);
        f.render_widget(
            Paragraph::new(new_task_hint(app, *plan, hint.width as usize)),
            hint,
        );
        typed
    } else if matches!(app.mode, Mode::NewThread(_)) {
        // New thread: the same context line, where it runs and which agent.
        let [hint, typed] =
            Layout::vertical([Constraint::Length(1), Constraint::Length(1)]).areas(inner);
        f.render_widget(
            Paragraph::new(new_thread_hint(app, hint.width as usize)),
            hint,
        );
        typed
    } else {
        Rect {
            height: 1.min(inner.height),
            ..inner
        }
    };
    let note_label: String;
    let typing = match &app.mode {
        Mode::Steer(t) => Some(("Steer: ", t)),
        Mode::Note(NoteKind::Line(target), t) => {
            let place = Note {
                file: target.file,
                path: target.path.clone(),
                at: target.at.clone(),
                order: target.order,
                text: String::new(),
            }
            .place();
            note_label = format!("Note on {}: ", fit(&place, 48));
            Some((note_label.as_str(), t))
        }
        Mode::NewTask(t, _) => Some(("New task: ", t)),
        Mode::NewThread(t) => Some(("New thread: ", t)),
        _ => None,
    };
    // The keys on the right: Enter and Esc while typing; else steer, pause, stop.
    let buttons: Vec<_> = if typing.is_some() {
        vec![
            (
                ComposerClick::Send,
                sheet::button("Send", marks().enter, true),
            ),
            (ComposerClick::Cancel, sheet::button("Cancel", "Esc", false)),
        ]
    } else {
        [
            (Action::Steer, "Steer"),
            (Action::Pause, "Pause"),
            (Action::Stop, "Stop"),
        ]
        .into_iter()
        .filter_map(|(a, label)| {
            let k = key_name(app, a);
            (!k.is_empty()).then(|| (ComposerClick::Action(a), sheet::button(label, &k, false)))
        })
        .collect()
    };
    let keys_w = buttons.iter().map(|(_, span)| span.width()).sum::<usize>()
        + buttons.len().saturating_sub(1);
    let show_keys = rows.width as usize >= keys_w + 24;
    let room_all = (rows.width as usize).saturating_sub(if show_keys { keys_w + 2 } else { 0 });
    let mut spans = vec![];
    match typing {
        Some((label, text)) => {
            // The end of what's typed stays in view.
            let room = room_all.saturating_sub(width(label) + 1);
            let shown: String = {
                let chars: Vec<char> = text.chars().collect();
                let mut used = 0;
                let mut start = chars.len();
                while start > 0 && used + width(&chars[start - 1].to_string()) <= room {
                    start -= 1;
                    used += width(&chars[start].to_string());
                }
                chars[start..].iter().collect()
            };
            spans.push(Span::styled(label.to_string(), ink()));
            spans.push(Span::raw(shown));
            spans.push(Span::styled("▏", ink()));
        }
        None => {
            let run = app
                .steps
                .as_ref()
                .and_then(|s| s.live_run)
                .map(|r| format!(" (it goes to {})", app.attempt_words(r)))
                .unwrap_or_default();
            spans.push(Span::styled(
                fit(&format!("Message the agent{run}"), room_all),
                dim(),
            ));
        }
    }
    let live = app
        .steps_here()
        .and_then(|s| s.live_run)
        .filter(|_| matches!(app.mode, Mode::Normal | Mode::Steer(_)) && app.tab == Tab::Live);
    if let Some(run) = live.filter(|_| app.mode == Mode::Normal) {
        let input_width = rows
            .width
            .saturating_sub(if show_keys { keys_w as u16 } else { 0 });
        app.areas.steer_targets.push((
            Rect {
                width: input_width,
                ..rows
            },
            run,
            ComposerClick::Action(Action::Steer),
        ));
    }
    if show_keys {
        let used = sheet::spans_width(&spans);
        spans.push(Span::raw(
            " ".repeat((rows.width as usize).saturating_sub(used + keys_w)),
        ));
        let mut x = rows.right() - keys_w as u16;
        for (i, (click, span)) in buttons.into_iter().enumerate() {
            if i > 0 {
                spans.push(Span::raw(" "));
                x += 1;
            }
            let width = span.width() as u16;
            if let Some(run) = live {
                app.areas
                    .steer_targets
                    .push((Rect { x, width, ..rows }, run, click));
            }
            spans.push(span);
            x += width;
        }
    }
    f.render_widget(Paragraph::new(Line::from(spans)), rows);
}

/// No task chosen: the first run (no tasks yet) asks what to work on, with the agents on this computer and the
/// engine's own lines (who the first task goes to, or how to sign in to one).
pub(super) fn draw_first_run(f: &mut Frame, app: &App, area: Rect) {
    let w = (area.width as usize).min(84);
    let x = area.x + (area.width.saturating_sub(w as u16)) / 2;
    let mut lines: Vec<Line<'static>> = vec![];
    if !app.loaded {
        lines.push(Line::from(Span::styled("Reading your tasks…", dim())));
    } else {
        lines.push(Line::from(Span::styled(
            "What would you like to work on?",
            ink(),
        )));
        lines.push(Line::raw(""));
        lines.extend(
            wrap(
                "No tasks yet. Press n and describe a change you want made.",
                w,
            )
            .into_iter()
            .map(|l| Line::from(Span::styled(l, dim()))),
        );
        lines.push(Line::raw(""));
        let new = key_name(app, Action::NewTask);
        let agents_key = key_name(app, Action::Agents);
        let mut acts = vec![];
        if !new.is_empty() {
            acts.push(sheet::button("New task", &new, true));
        }
        if !agents_key.is_empty() {
            if !acts.is_empty() {
                acts.push(Span::raw("  "));
            }
            // The agents below: add one, sign in, choose who builds (agents.rs).
            acts.push(sheet::button("Agents", &agents_key, false));
        }
        if !acts.is_empty() {
            lines.push(Line::from(acts));
            lines.push(Line::raw(""));
        }
        if let Some(agents) = app.agents.as_ref() {
            // The agents read: each one ready, signed in or out (the ones not installed counted).
            let mut row: Vec<Span<'static>> = vec![];
            let mut missing = 0;
            let hide_legacy_gemini = agents.agents.iter().any(|r| r.id == "antigravity");
            for a in &agents.agents {
                if hide_legacy_gemini && a.id == "gemini" {
                    continue;
                }
                let name = fit(&clean(&a.name), 24);
                let (words, role) = match (a.state.as_str(), a.ready) {
                    (_, true) | ("signed-in", _) => (
                        format!("{} {name} ready", marks().passed),
                        crate::theme::Role::Passed,
                    ),
                    ("unknown", _) => {
                        (format!("{name} · needs a check"), crate::theme::Role::Fill)
                    }
                    ("signed-out", _) => (format!("{name} · signed out"), crate::theme::Role::Fill),
                    _ => {
                        missing += 1;
                        continue;
                    }
                };
                let b = sheet::badge(&words, role);
                if sheet::spans_width(&row) + width(&b.content) + 1 > w && !row.is_empty() {
                    lines.push(Line::from(std::mem::take(&mut row)));
                }
                if !row.is_empty() {
                    row.push(Span::raw(if crate::theme::fills() { " " } else { "  " }));
                }
                row.push(b);
            }
            if missing > 0 {
                let more = Span::styled(format!("  {missing} more not installed"), dim());
                if sheet::spans_width(&row) + width(&more.content) > w {
                    lines.push(Line::from(std::mem::take(&mut row)));
                }
                row.push(more);
            }
            if !row.is_empty() {
                lines.push(Line::from(row));
                lines.push(Line::raw(""));
            }
            for said in &agents.lines {
                lines.extend(
                    wrap(&clean(said), w)
                        .into_iter()
                        .map(|l| Line::from(Span::styled(l, ink()))),
                );
            }
        }
    }
    let h = lines.len() as u16;
    let y = area.y + (area.height.saturating_sub(h) / 3);
    f.render_widget(
        Paragraph::new(lines),
        Rect {
            x,
            y,
            width: w as u16,
            height: area.bottom().saturating_sub(y),
        },
    );
}

/// The context line above a new thread / Direct Chat session's first message:
/// project + multi-agent quick picker (`1` Claude, `2` Codex, `3` Gemini / Neon, `4` Grok, …) + Enter action.
pub(super) fn new_thread_hint(app: &App, w: usize) -> Line<'static> {
    let project = app
        .project
        .as_deref()
        .and_then(|p| std::path::Path::new(p).file_name())
        .map(|n| clean(&n.to_string_lossy()))
        .unwrap_or_else(|| "no project".into());
    let picker = &app.threads.agent_picker;
    let mut spans = vec![
        Span::styled("In ", dim()),
        Span::styled(project, ink()),
    ];
    if picker.options.len() > 1 {
        spans.push(Span::styled(" · ", dim()));
        let fills = crate::theme::fills();
        for (i, opt) in picker.options.iter().enumerate() {
            if i > 0 {
                spans.push(Span::raw(" "));
            }
            let active = i == picker.selected;
            let text = if fills {
                format!(" {} {} ", i + 1, clean(&opt.name))
            } else if active {
                format!("[{} {}]", i + 1, clean(&opt.name))
            } else {
                format!("{} {}", i + 1, clean(&opt.name))
            };
            let style = if active {
                crate::theme::tab_on()
            } else {
                crate::theme::tab_off()
            };
            spans.push(Span::styled(text, style));
        }
        if let Some(cur) = picker.current() {
            if let Some(eff) = cur.effort.as_deref().filter(|e| !e.is_empty()) {
                spans.push(Span::styled(format!(" · {eff}"), dim()));
            }
        }
        let full_suffix = format!(" · Ctrl-M models · Tab switch · {} start", marks().enter);
        let compact_suffix = format!(" · Ctrl-M · Tab · {} start", marks().enter);
        let min_suffix = format!(" · Tab switch · {} start", marks().enter);
        let used = sheet::spans_width(&spans);
        let suffix = if used + width(&full_suffix) <= w {
            full_suffix
        } else if used + width(&compact_suffix) <= w {
            compact_suffix
        } else {
            min_suffix
        };
        spans.push(Span::styled(suffix, dim()));
    } else {
        let agent_name = picker
            .current()
            .map(|a| clean(&a.name))
            .unwrap_or_else(|| "Claude Code".into());
        spans.push(Span::styled(" · with ", dim()));
        spans.push(Span::styled(agent_name, ink()));
        spans.push(Span::styled(
            format!(
                " · {} {}",
                marks().enter,
                if picker.explicit {
                    "starts Direct Chat"
                } else {
                    "shows its terms first"
                }
            ),
            dim(),
        ));
    }
    fit_line(Line::from(spans), w)
}

pub(super) fn new_task_hint(app: &App, plan: bool, w: usize) -> Line<'static> {
    let project = app
        .project
        .as_deref()
        .and_then(|p| std::path::Path::new(p).file_name())
        .map(|n| clean(&n.to_string_lossy()))
        .unwrap_or_else(|| "no project".into());
    let agent = app
        .agents
        .as_ref()
        .and_then(|a| a.first_task.as_ref())
        .map(|t| clean(&t.name));
    let enter = marks().enter;
    let mut spans = vec![Span::styled("In ", dim()), Span::styled(project, ink())];
    if let Some(agent) = agent {
        spans.push(Span::styled(" · to ", dim()));
        spans.push(Span::styled(agent, ink()));
    }
    spans.push(Span::styled(" · ", dim()));
    // The long form when it fits, else a shorter one: never cut.
    let long = {
        let mut v = spans.clone();
        if plan {
            v.push(Span::styled(format!("{enter} Plan first"), ink()));
            v.push(Span::styled(" · Tab: Just code", dim()));
        } else {
            v.push(Span::styled(format!("{enter} Just code"), ink()));
            v.push(Span::styled(" · Tab or Shift-", dim()));
            v.push(Span::styled(format!("{enter} Plan first"), dim()));
        }
        v
    };
    if sheet::spans_width(&long) <= w {
        return Line::from(long);
    }
    if plan {
        spans.push(Span::styled(format!("{enter} plan first"), ink()));
        spans.push(Span::styled(" · Tab: just code", dim()));
    } else {
        spans.push(Span::styled(format!("{enter} just code"), ink()));
        spans.push(Span::styled(" · Tab: plan first", dim()));
    }
    fit_line(Line::from(spans), w)
}

/// The task's situation now, when it has one: why it failed and how to retry, or that it is on hold, or waiting to try
/// again (why the last build stopped, when the next starts, what the agent said, and its keys). Live puts it above
/// the output, Steps above the steps.
pub fn situation_lines(app: &App, room: Room) -> Vec<Line<'static>> {
    let failed = failure_lines(app, room);
    if !failed.is_empty() {
        return failed;
    }
    let stopped = plan_stopped_lines(app, room);
    if !stopped.is_empty() {
        return stopped;
    }
    // A plan waiting for this person's yes (a sent-back revision's): what to press, above any earlier output.
    if app.approval_waiting() {
        return wrap(crate::app::APPROVAL_WAITS, room.w)
            .into_iter()
            .map(Line::raw)
            .collect();
    }
    waiting_lines(app, room)
}

/// Live's head: the task's situation (situation_lines) when it has one, above its output; else, with no output, what
/// the pane says instead. The bool: the output follows.
pub fn live_head(app: &App, item: &Item, room: Room) -> (Vec<Line<'static>>, bool) {
    let w = room.w;
    let t = &app.transcript;
    let has_output = t.run.is_some() && !(t.main.is_empty() && t.sub.is_empty());
    let situation = situation_lines(app, room);
    if has_output {
        if situation.is_empty() {
            return (vec![], true);
        }
        let mut top = situation;
        if room.hints {
            top.push(Line::from(Span::styled("─".repeat(w), line())));
        }
        return (top, true);
    }
    // Failed, on hold or waiting to try again: never a blank pane.
    if !situation.is_empty() {
        return (situation, false);
    }
    let review = item.need.as_ref().and_then(|n| n.ask.as_deref()) == Some("review");
    let words = if app.steps_unreadable_here() && item.is_task {
        crate::app::STEPS_UNREADABLE.to_string()
    } else if review && app.steps.as_ref().is_some_and(|s| s.review.is_some()) {
        "Ready for you to check. Press Enter for the changes, a to accept, or r to send it back."
            .to_string()
    } else if review && app.steps.is_some() {
        format!(
            "{} Press Enter for the changes, or w to open it in the browser.",
            item.detail
        )
    } else if let Some(missing) = &t.missing {
        missing.clone()
    } else if t.run.is_some() {
        "No output yet.".to_string()
    } else if app.steps.is_none() && item.is_task {
        "Reading…".to_string()
    } else if !item.is_task {
        format!("{} Press w to open it in the browser.", item.detail)
    } else if app.steps.as_ref().is_some_and(|s| {
        s.cards
            .iter()
            .flatten()
            .any(|c| c.key == "build" && c.mark == "live")
    }) {
        "Preparing git worktree and starting the builder… Live output will stream here once the agent starts. If this stays stuck, check the repo's git state (for iCloud-synced folders, make sure .git/objects are downloaded locally).".to_string()
    } else {
        "Nothing is building on this task.".to_string()
    };
    (wrap(&words, w).into_iter().map(Line::raw).collect(), false)
}

pub(super) fn draw_live(f: &mut Frame, app: &mut App, item: &Item, area: Rect) {
    let w = area.width as usize;
    // Why it stopped and what the agent said first (live_head), the output under it.
    let (head, output) = live_head(app, item, Room::screen(w));
    if !output {
        f.render_widget(Paragraph::new(head), area);
        return;
    }
    let area = if head.is_empty() {
        area
    } else {
        // At most two thirds of the pane (its rule included), so some of the output always shows under it.
        let h = (head.len() as u16)
            .min(area.height * 2 / 3)
            .min(area.height);
        f.render_widget(Paragraph::new(head), Rect { height: h, ..area });
        Rect {
            y: area.y + h,
            height: area.height - h,
            ..area
        }
    };
    draw_transcript_body(f, app, area);
}

/// Shared scrollable transcript body used by both the Live tab and the Terminal tab's live worker console.
pub(super) fn draw_transcript_body(f: &mut Frame, app: &mut App, area: Rect) {
    let w = area.width as usize;
    let t = &app.transcript;
    // Following the newest: only the tail that fills the pane is laid out (cheap at any length). Scrolled back: the
    // whole transcript, laid out again at most twice a second while records keep arriving.
    let h = area.height as usize;
    if w == 0 || h == 0 {
        return;
    }
    let from = if app.follow {
        t.main.len().saturating_sub((h * 3).max(300))
    } else {
        0
    };
    let look = (app.prefs.theme, app.prefs.settings.glyphs);
    let stale = match &app.line_cache {
        Some(c) => {
            c.look != look
                || c.width != w
                || c.from != from
                || (c.version != t.version
                    && (app.follow || c.built.elapsed() > std::time::Duration::from_millis(500)))
        }
        None => true,
    };
    if stale {
        app.line_cache = Some(crate::app::LineCache {
            version: t.version,
            look,
            width: w,
            from,
            built: std::time::Instant::now(),
            lines: transcript::lines(t, w, from),
        });
    }
    let lines = &app.line_cache.as_ref().unwrap().lines;
    let max_scroll = lines.len().saturating_sub(h);
    if app.scroll > max_scroll {
        app.scroll = max_scroll;
    }
    let end = lines.len() - if app.follow { 0 } else { app.scroll };
    let start = end.saturating_sub(h);
    let mut shown: Vec<Line<'static>> = lines[start..end].to_vec();
    if !app.follow && app.scroll > 0 && h > 1 {
        shown.pop();
        shown.push(Line::from(Span::styled(
            format!("↓ {} newer lines · End follows", app.scroll),
            dim(),
        )));
    }
    f.render_widget(Paragraph::new(shown), area);
}
