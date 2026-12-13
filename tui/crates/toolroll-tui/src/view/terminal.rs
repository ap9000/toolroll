use super::*;

/// The Terminal tab (T4, take over): the task's terminal drawn from its emulator's cells (term.rs), under one line that
/// says which build it is on and what the keys do; or, before one is open, how to open it.
pub(crate) fn draw_terminal(f: &mut Frame, app: &mut App, item: &Item, area: Rect) {
    let w = area.width as usize;
    let typing = app.mode == Mode::TakeOver;
    // Its attempt on this task, named before the pane is borrowed.
    let attempt = app
        .term
        .as_ref()
        .map(|p| app.attempt_words(p.run))
        .unwrap_or_default();
    // Nothing to open on (no saved result, no saved commit): the refusal's own words, never "Press t to open it".
    let unavailable = app
        .steps_here()
        .and_then(crate::app::shell_refusal_of)
        .filter(|_| item.is_task);
    let live_run = app
        .steps_here()
        .and_then(|s| s.live_run)
        .filter(|_| item.is_task);
    let default_agent = app
        .steps_here()
        .map(crate::app::default_agent_program)
        .unwrap_or("claude");
    let target_attempt = app
        .steps_here()
        .and_then(|s| crate::app::shell_run_of(s).or(s.live_run))
        .map(|run| app.attempt_words(run));
    let worker_agent = app
        .steps_here()
        .and_then(|s| s.cards.as_ref())
        .and_then(|cards| cards.iter().find(|c| c.key == "build"))
        .and_then(|card| card.agent.as_ref())
        .map(|a| clean(&a.provider));
    if app.term.as_ref().is_none_or(|p| p.task != item.id) {
        let build_starting = live_run.is_none()
            && item.is_task
            && app.steps_here().is_some_and(|s| {
                s.cards
                    .iter()
                    .flatten()
                    .any(|c| c.key == "build" && c.mark == "live")
            });
        if build_starting {
            let [head, _, frame] = Layout::vertical([
                Constraint::Length(1),
                Constraint::Length(u16::from(area.height >= 12)),
                Constraint::Min(1),
            ])
            .areas(area);
            let mut hspans = vec![sheet::badge("Live worker", crate::theme::Role::Running)];
            if let Some(agent) = worker_agent.filter(|a| !a.is_empty()) {
                hspans.push(Span::styled(format!(" · {agent}"), ink()));
            }
            hspans.push(Span::styled(" · starting…", dim()));
            f.render_widget(Paragraph::new(fit_line(Line::from(hspans), w)), head);
            let msg = "Preparing git worktree and starting the builder… Live worker output will stream here once the agent starts. If this stays stuck, check the repo's git state (for iCloud-synced folders, ensure .git/objects are downloaded locally).";
            if frame.height >= 3 && frame.width >= 6 {
                sheet::outline(f.buffer_mut(), frame, line());
                let body = Rect {
                    x: frame.x + 2,
                    y: frame.y + 1,
                    width: frame.width.saturating_sub(4),
                    height: frame.height.saturating_sub(2),
                };
                let lines: Vec<Line> = wrap(msg, body.width as usize)
                    .into_iter()
                    .map(|l| Line::from(Span::styled(l, dim())))
                    .collect();
                f.render_widget(Paragraph::new(lines), body);
            } else {
                let lines: Vec<Line> = wrap(msg, w)
                    .into_iter()
                    .map(|l| Line::from(Span::styled(l, dim())))
                    .collect();
                f.render_widget(Paragraph::new(lines), frame);
            }
            return;
        }
        if let Some(run) = live_run {
            // Layer 1: Live Worker Console — framed live transcript with direct steering & jump-in controls.
            let [head, _, frame] = Layout::vertical([
                Constraint::Length(1),
                Constraint::Length(u16::from(area.height >= 12)),
                Constraint::Min(1),
            ])
            .areas(area);
            let mut hspans = vec![sheet::badge("Live worker", crate::theme::Role::Running)];
            if let Some(agent) = worker_agent.filter(|a| !a.is_empty()) {
                hspans.push(Span::styled(format!(" · {agent}"), ink()));
            }
            hspans.push(Span::styled(
                format!(" · {}", app.attempt_words(run)),
                dim(),
            ));
            let full_hint = "i live agent · s steer · p pause · x stop";
            let short_hint = "i live agent";
            let used = sheet::spans_width(&hspans);
            let hint = if w >= used + width(full_hint) + 2 {
                Some(full_hint)
            } else if w >= used + width(short_hint) + 2 {
                Some(short_hint)
            } else {
                None
            };
            if let Some(hint) = hint {
                hspans.push(Span::raw(" ".repeat(w - used - width(hint))));
                hspans.push(Span::styled(hint, dim()));
            }
            f.render_widget(Paragraph::new(fit_line(Line::from(hspans), w)), head);
            if frame.height >= 3 && frame.width >= 6 {
                sheet::outline(f.buffer_mut(), frame, line());
                let body = Rect {
                    x: frame.x + 2,
                    y: frame.y + 1,
                    width: frame.width.saturating_sub(4),
                    height: frame.height.saturating_sub(2),
                };
                if app.transcript.main.is_empty() {
                    f.render_widget(
                        Paragraph::new(Line::from(Span::styled(
                            "Waiting for worker output…",
                            dim(),
                        ))),
                        body,
                    );
                } else {
                    draw_transcript_body(f, app, body);
                }
            } else {
                draw_transcript_body(f, app, frame);
            }
            return;
        }
        if let Some(why) = &unavailable {
            let lines: Vec<Line> = wrap(why, w)
                .into_iter()
                .map(|l| Line::from(Span::styled(l, dim())))
                .collect();
            f.render_widget(Paragraph::new(lines), area);
            return;
        }
        if !item.is_task {
            let lines: Vec<Line> = wrap("This isn't a task. Press w to open it in the browser.", w)
                .into_iter()
                .map(|l| Line::from(Span::styled(l, dim())))
                .collect();
            f.render_widget(Paragraph::new(lines), area);
            return;
        }
        if app.remote_badge.is_some() {
            let mut lines: Vec<Line<'static>> = vec![
                fit_line(
                    Line::from(vec![Span::styled("Central Live Terminal", ink())]),
                    w,
                ),
                Line::raw(""),
                fit_line(
                    Line::from(sheet::act(
                        "i",
                        "Attach or start central Live Terminal",
                        true,
                    )),
                    w,
                ),
                Line::raw(""),
            ];
            for l in wrap(
                "Press i to attach over WebSocket to a running central Live Terminal on this task — or start a new one directly from here (Observing / Controlling handoff).",
                w,
            ) {
                lines.push(Line::from(Span::styled(l, dim())));
            }
            f.render_widget(Paragraph::new(lines), area);
            return;
        }
        // Layers 2 & 3: Interactive Terminal Launcher for finished or failed builds.
        let agent_name = crate::term::program_label(default_agent);
        let mut lines: Vec<Line<'static>> = vec![];
        let mut title = vec![Span::styled("Terminal", ink())];
        if let Some(att) = target_attempt {
            title.push(Span::styled(format!(" · separate copy at {att}"), dim()));
        }
        lines.push(fit_line(Line::from(title), w));
        lines.push(Line::raw(""));
        lines.push(fit_line(
            Line::from(sheet::act(
                "i",
                &format!("Live {agent_name} (interactive, with task context)"),
                true,
            )),
            w,
        ));
        lines.push(fit_line(
            Line::from(sheet::act(
                "t",
                "Build shell (isolated copy of this build)",
                false,
            )),
            w,
        ));
        lines.push(Line::raw(""));
        for l in wrap(
            "Press i to jump into a live agent or t for a shell. Ctrl-] comes back here, and the terminal keeps running in Toolroll.",
            w,
        ) {
            lines.push(Line::from(Span::styled(l, dim())));
        }
        f.render_widget(Paragraph::new(lines), area);
        return;
    }
    let Some(pane) = app.term.as_mut().filter(|p| p.task == item.id) else {
        return;
    };
    let [head, _, frame] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(u16::from(area.height >= 12)),
        Constraint::Min(1),
    ])
    .areas(area);
    let fills = crate::theme::fills();
    // Said plainly: a separate copy at that build, on its own branch.
    let place = if pane.branch.is_empty() {
        format!("separate copy at {attempt}")
    } else {
        format!("separate copy at {attempt} on {}", pane.branch)
    };
    let fits_back = w >= width(" Typing · Ctrl-] back ") + width(&place) + 3;
    let (state, style) = match &pane.link {
        crate::term::Link::Opening => ("Opening…".to_string(), dim()),
        crate::term::Link::Attaching => ("Attaching…".to_string(), dim()),
        crate::term::Link::Live if pane.is_observer && pane.takeover_armed => (
            "Confirm takeover · press i again".to_string(),
            crate::theme::badge(crate::theme::Role::NeedsYou),
        ),
        crate::term::Link::Live if pane.is_observer => (
            pane.controller
                .as_deref()
                .map(|who| format!("Observing · {who} controlling · i take control"))
                .unwrap_or_else(|| "Observing · Idle · i take control".to_string()),
            crate::theme::badge(crate::theme::Role::Running),
        ),
        crate::term::Link::Live if typing && pane.observer_count > 0 => (
            format!(
                "Controlling · {} observing · Ctrl-] back",
                pane.observer_count
            ),
            ink().patch(crate::theme::fill()),
        ),
        // Keep the Ctrl-] escape hint visible on the terminal header whenever the key bar is off or room allows
        // without clipping the branch name (when key_bar is on, the bottom bar already shows Ctrl-] exclusively).
        crate::term::Link::Live if typing && !app.prefs.settings.key_bar => (
            "Typing · Ctrl-] goes back".to_string(),
            ink().patch(crate::theme::fill()),
        ),
        crate::term::Link::Live if typing && fits_back => (
            "Typing · Ctrl-] back".to_string(),
            ink().patch(crate::theme::fill()),
        ),
        crate::term::Link::Live if typing => {
            ("Typing".to_string(), ink().patch(crate::theme::fill()))
        }
        crate::term::Link::Live if app.prefs.settings.key_bar => (
            "Running".to_string(),
            crate::theme::badge(crate::theme::Role::Running),
        ),
        crate::term::Link::Live => (
            "Running · t to type".to_string(),
            crate::theme::badge(crate::theme::Role::Running),
        ),
        crate::term::Link::Ended { code, signal } => (
            match (code, signal) {
                (Some(c), _) => format!("Ended (exit {c}) · t opens a new one"),
                (None, Some(s)) => format!("Ended (signal {s}) · t opens a new one"),
                _ => "Ended · t opens a new one".to_string(),
            },
            dim(),
        ),
        crate::term::Link::Closed(words) => (clean(words), dim()),
    };
    // What it's doing first (and how far back it's scrolled); where it is after, cut first when the pane is narrow.
    let state = if let Some((query, index, count)) = &pane.find {
        format!(
            "Find {}/{}  {}  Enter next  Shift+Enter previous  Esc done",
            if *count == 0 { 0 } else { *index + 1 },
            count,
            query
        )
    } else if fills && style.bg.is_some() {
        format!(" {state} ")
    } else {
        state
    };
    let mut spans = vec![Span::styled(state, style)];
    if pane.scroll > 0 {
        spans.push(Span::styled(
            format!(" · {} lines back, End returns", pane.scroll),
            dim(),
        ));
    }
    if !matches!(
        pane.link,
        crate::term::Link::Closed(_) | crate::term::Link::Opening
    ) {
        if pane.program != "shell" {
            spans.push(Span::styled(format!(" · {}", pane.program_label()), ink()));
        }
        spans.push(Span::styled(format!(" · {place}"), dim()));
    }
    f.render_widget(Paragraph::new(fit_line(Line::from(spans), w)), head);
    // A terminal's window only while a shell is there (live, or its socket attaching to it): opening, ended or closed,
    // the state above says so and nothing drawn looks like somewhere to type.
    if !matches!(
        pane.link,
        crate::term::Link::Live | crate::term::Link::Attaching
    ) {
        pane.area = Rect::default();
        pane.drawn = false;
        return;
    }
    // The terminal sits in its own window: a rounded outline, the ground behind its cells.
    let inset = if fills { ground() } else { base() };
    sheet::paint(f.buffer_mut(), frame, inset);
    sheet::outline(f.buffer_mut(), frame, line().patch(inset));
    let body = Rect {
        x: frame.x + 1,
        y: frame.y + 1,
        width: frame.width.saturating_sub(2),
        height: frame.height.saturating_sub(2),
    };
    pane.area = body;
    crate::term::draw(f.buffer_mut(), body, pane.parser.screen(), inset);
    pane.drawn = body.width > 0 && body.height > 0;
    if typing {
        if let Some((x, y)) = pane.cursor() {
            f.set_cursor_position((x, y));
        }
    }
}
