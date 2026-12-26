use super::*;

pub(super) fn mark_of(card: &StepCard) -> (&'static str, Style) {
    let m = marks();
    match card.mark.as_str() {
        "done" => (m.passed, passed()),
        "live" => (m.running, running()),
        "needs" => (m.needs, needs_you()),
        "stuck" => (m.failed, failed()),
        "skipped" => (m.skipped, dim()),
        _ => (m.todo, dim()),
    }
}

pub(super) fn chain_cards(steps: &StepCards) -> Vec<&StepCard> {
    steps
        .cards
        .iter()
        .flatten()
        .filter(|c| c.in_chain)
        .collect()
}

pub(super) fn active_stage(steps: &StepCards, card: &StepCard) -> bool {
    matches!(card.mark.as_str(), "live" | "needs" | "stuck") || build_wait(steps, card).is_some()
}

pub(super) fn pipeline_carries_stage(steps: &StepCards) -> bool {
    chain_cards(steps)
        .into_iter()
        .any(|c| active_stage(steps, c))
}

/// The pipeline strip in a panel's header: completed steps quiet (`✓ Plan`), the active stage highlighted as a pill
/// (`◐ Build · 4m 12s`, solid ink `● Ready` when waiting on you, red `✕ Build` on failure), upcoming steps muted.
/// Serves as both the canonical state home (Prägnanz) and proximity to completion (Goal-Gradient).
pub fn strip(app: &App, steps: &StepCards, w: usize) -> Line<'static> {
    strip_with_mark(app, steps, w, marks().running).0
}

/// The cells of each stage are taken from the same compact or full strip that is drawn.
pub(crate) fn pipeline_at(
    app: &App,
    steps: &StepCards,
    rect: Rect,
    mark: &str,
) -> (Line<'static>, Vec<(Rect, Tab, StepLink)>) {
    let (line, ranges) = strip_with_mark(app, steps, usize::from(rect.width), mark);
    let targets = ranges
        .into_iter()
        .filter_map(|(cols, card)| {
            let end = cols.end.min(usize::from(rect.width));
            (cols.start < end && rect.height > 0).then(|| {
                let target = Rect::new(
                    rect.x + cols.start as u16,
                    rect.y,
                    (end - cols.start) as u16,
                    1,
                );
                (target, app.tab, StepLink::new(steps, card))
            })
        })
        .collect();
    (line, targets)
}

type StageRanges<'a> = Vec<(std::ops::Range<usize>, &'a StepCard)>;
/// The Ready card's clickable next steps: the row they sit on, and each one's column span and action.
type ReadyActions = (usize, Vec<(u16, u16, crate::app::NextStepAction)>);

pub(super) fn strip_with_mark<'a>(
    app: &App,
    steps: &'a StepCards,
    w: usize,
    running_mark: &str,
) -> (Line<'static>, StageRanges<'a>) {
    let cards = chain_cards(steps);
    let wide = step_line_with(app, steps, &cards, " ── ", running_mark);
    if wide.0.width() <= w {
        return wide;
    }
    let compact = step_line_with(app, steps, &cards, " › ", running_mark);
    if compact.0.width() <= w {
        return compact;
    }
    let active: Vec<_> = cards
        .into_iter()
        .filter(|c| active_stage(steps, c))
        .collect();
    let (line, ranges) = if active.is_empty() {
        compact
    } else {
        step_line_with(app, steps, &active, " › ", running_mark)
    };
    (fit_line(line, w), ranges)
}

pub(super) fn step_line_with<'a>(
    app: &App,
    steps: &StepCards,
    cards: &[&'a StepCard],
    join: &str,
    running_mark: &str,
) -> (Line<'static>, StageRanges<'a>) {
    let m = marks();
    let mut spans = vec![];
    let mut ranges = Vec::with_capacity(cards.len());
    let mut x = 0;
    for (i, card) in cards.iter().enumerate() {
        if i > 0 {
            let prev_done = cards[i - 1].mark == "done";
            let sep_style = if join == " ── " && prev_done {
                line()
            } else {
                dim()
            };
            spans.push(Span::styled(join.to_string(), sep_style));
            x += width(join);
        }
        let first = spans.len();
        let label = step_label(card);
        let wait = build_wait(steps, card);
        if let Some(wait_words) = wait {
            let mark = if wait_words == "On hold" {
                m.paused
            } else {
                m.running
            };
            let text = format!("{mark} {label} · {wait_words}");
            spans.push(sheet::badge(&text, crate::theme::Role::Fill));
        } else {
            match card.mark.as_str() {
                "done" => {
                    spans.push(Span::styled(format!("{} ", m.passed), passed()));
                    spans.push(Span::styled(label, dim()));
                }
                "live" => {
                    let elapsed = card
                        .latest_started_at
                        .as_deref()
                        .or(card.started_at.as_deref())
                        .and_then(epoch)
                        .map(|start| format!(" · {}", duration(app.now - start)))
                        .unwrap_or_default();
                    let text = format!("{running_mark} {label}{elapsed}");
                    spans.push(sheet::badge(&text, crate::theme::Role::Running));
                }
                "needs" => {
                    spans.push(sheet::chip(&format!("{} {label}", m.needs)));
                }
                "stuck" => {
                    spans.push(sheet::badge(
                        &format!("{} {label}", m.failed),
                        crate::theme::Role::Failed,
                    ));
                }
                "skipped" => {
                    spans.push(Span::styled(format!("{} {label}", m.skipped), dim()));
                }
                _ => {
                    spans.push(Span::styled(label, dim()));
                }
            }
        }
        let end = x + sheet::spans_width(&spans[first..]);
        ranges.push((x..end, *card));
        x = end;
    }
    (Line::from(spans), ranges)
}

/// A build card's words while its task waits: on a person's hold, or to try again after a failed build (None: neither).
/// The engine's card says "Stopped" or "Waiting to start"; a person reads where it stands and the attempt it follows.
pub fn build_wait(steps: &StepCards, card: &StepCard) -> Option<&'static str> {
    if card.key != "build" || steps.live_run.is_some() || steps.task.state != "queued" {
        return None;
    }
    if steps.held.is_some() {
        Some("On hold")
    } else if steps.waiting.is_some() && !card.runs.is_empty() {
        Some("Waiting to retry")
    } else {
        None
    }
}

/// "Landed on main" → "landed on main": a fact inside a row's quiet second line.
pub(super) fn lower_first(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_lowercase().chain(c).collect(),
        None => String::new(),
    }
}

/// "Fix" → "Fix" ("attempt 2" → "Attempt 2").
pub(super) fn upper_first(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

/// Provenance metadata under the title: while the build is live (the pipeline strip already shows "Build · 4m 12s"),
/// omit the duplicate status and clock so each fact has one home: "claude sonnet · attempt 1 · $0.31".
/// When waiting or finished, include the relevant state/duration. Short of room, cost stays first and model drops first.
pub(crate) fn facts_line(app: &App, steps: &StepCards, w: usize) -> Option<Line<'static>> {
    let card = steps
        .cards
        .iter()
        .flatten()
        .find(|c| c.key == "build" && (c.state == "current" || !c.runs.is_empty()))?;
    let mut parts = vec![];
    // Work already on its branch: where it landed, the first fact under the title (the task page leads with it too).
    let landed = steps
        .landing
        .as_ref()
        .map(|l| clean(&l.words).trim_end_matches('.').to_string())
        .filter(|l| !l.is_empty());
    if let Some(landed) = &landed {
        parts.push(landed.clone());
    }
    let agent = card.agent.as_ref().map(|agent| {
        clean(&format!(
            "{} {}",
            toolroll_api::agent_display_name(&agent.provider),
            agent
                .model_change
                .as_deref()
                .or(agent.model.as_deref())
                .unwrap_or("")
        ))
        .trim()
        .to_string()
    });
    let agent = agent.map(|name| {
        if !card.runs.is_empty()
            && steps.live_run.is_none()
            && steps.review.is_none()
            && !matches!(steps.task.state.as_str(), "done" | "cancelled")
        {
            format!("Last build: {name}")
        } else {
            name
        }
    });
    if let Some(agent) = &agent {
        parts.push(agent.clone());
    }
    let wait = build_wait(steps, card);
    let live_in_strip = card.mark == "live" && card.in_chain && wait.is_none();
    if let Some(words) = wait {
        parts.push(words.to_string());
    } else if !live_in_strip && !card.sentence.is_empty() {
        parts.push(clean(&card.sentence));
    }
    if !live_in_strip {
        if let Some(secs) = build_clock(app, steps, card) {
            parts.push(duration(secs));
        }
    }
    let cost = card
        .cost_usd
        .filter(|_| app.prefs.settings.show_costs)
        .map(|c| format!("${c:.2}"));
    if let Some(cost) = &cost {
        parts.push(cost.clone());
    }
    // The task's own attempt number (the console's build ids count across tasks); waiting, the one it follows.
    if let Some(n) = card
        .runs
        .first()
        .and_then(|r| crate::app::attempt_of(steps, *r))
    {
        parts.push(if wait.is_some() {
            format!("after attempt {n}")
        } else {
            format!("attempt {n}")
        });
    }
    if width(&parts.join(" · ")) > w {
        // Not all of it fits: the model's name goes, and the cost moves to the front.
        parts.retain(|p| Some(p) != agent.as_ref() && Some(p) != cost.as_ref());
        if let Some(cost) = cost {
            parts.insert(0, cost);
        }
    }
    Some(Line::from(Span::styled(parts.join(" · "), dim())))
}

/// The one clock for a step's current build, the same in the header and in Steps: running, since that build started;
/// waiting (queued again, or held), since that build stopped; finished, how long it ran.
pub fn build_clock(app: &App, steps: &StepCards, card: &StepCard) -> Option<i64> {
    let start = card
        .latest_started_at
        .as_deref()
        .or(card.started_at.as_deref())
        .and_then(epoch);
    let end = card.finished_at.as_deref().and_then(epoch);
    let running = card.mark == "live" || (card.key == "build" && steps.live_run.is_some());
    // (Only the build waits to try again; a plan or an approval that finished says how long it took.)
    let waiting = !running && card.key == "build" && steps.task.state == "queued";
    if running {
        return start.map(|s| app.now - s);
    }
    if waiting {
        return end.map(|e| app.now - e);
    }
    match (start, end) {
        (Some(s), Some(e)) => Some(e - s),
        _ => None,
    }
}

/// A step's name as the cards say it: the engine's label, with the reviewing agent when one reviewed ("Review (codex)").
pub(super) fn step_label(card: &StepCard) -> String {
    let label = clean(&card.label);
    match (&card.agent, card.key.as_str()) {
        (Some(agent), "review") => format!("{label} ({})", clean(&agent.provider)),
        _ => label,
    }
}

/// A step's outcome in a word, in its theme role (DESIGN.md: blue running, green passed, red failed, ink needs you).
pub(super) fn outcome_of(card: &StepCard) -> (&'static str, Style) {
    match card.mark.as_str() {
        "done" => ("done", passed()),
        "live" => ("running", running()),
        "needs" => ("needs you", needs_you()),
        "stuck" => ("stuck", failed()),
        "skipped" => ("skipped", dim()),
        _ => ("waiting", dim()),
    }
}

/// The Steps tab (T4): one card per step of the task's chain, from the engine's step cards: its mark and name, its
/// outcome, how long it has taken (live while it runs), what it cost, then its sentence and who ran it. The Ready card
/// carries what the result waiting asks (the review facts Accept and Send back are pinned to).
pub(crate) fn draw_steps(f: &mut Frame, app: &mut App, area: Rect) {
    let mut cards = Vec::new();
    let mut next_buttons = Vec::new();
    let lines = layout_steps(
        app,
        Room::screen(usize::from(area.width)),
        &mut cards,
        &mut next_buttons,
    );
    let height = usize::from(area.height);
    let last = lines.len().saturating_sub(height);
    let mut offset = app.step_nav.offset.min(last);
    if app.step_nav.reveal {
        if let Some((rows, _)) = cards
            .iter()
            .find(|(_, link)| Some(&link.step) == app.step_nav.selected.as_ref())
        {
            if rows.start < offset || rows.end > offset + height {
                offset = rows.start.min(last);
            }
        }
        app.step_nav.reveal = false;
    }
    let clipped = offset + height < lines.len();
    let visible_h = if clipped && height >= 3 {
        height - 1
    } else {
        height
    };
    app.step_nav.offset = offset;
    for (row_idx, col_x, col_w, act) in next_buttons {
        if row_idx >= offset && row_idx < offset + visible_h {
            let rect = Rect::new(area.x + col_x, area.y + (row_idx - offset) as u16, col_w, 1);
            app.areas.next_step_actions.push((rect, act));
        }
    }
    for (range, link) in cards {
        let start = range.start.max(offset);
        let end = range.end.min(offset + visible_h);
        if start < end {
            let rect = Rect::new(
                area.x,
                area.y + (start - offset) as u16,
                area.width,
                (end - start) as u16,
            );
            app.areas.steps.push((rect, app.tab, link));
        }
    }
    let mut rendered: Vec<Line<'static>> =
        lines.iter().skip(offset).take(visible_h).cloned().collect();
    if clipped && height >= 3 {
        let rem = lines.len().saturating_sub(offset + visible_h);
        rendered.push(Line::from(Span::styled(
            fit(
                &format!("↓ {rem} more lines · j/k scroll"),
                usize::from(area.width),
            ),
            dim(),
        )));
    }
    f.render_widget(Paragraph::new(rendered), area);
}

/// Drawing, search and export use the same step layout.
pub fn steps_lines(app: &App, room: Room) -> Vec<Line<'static>> {
    layout_steps(app, room, &mut Vec::new(), &mut Vec::new())
}

pub(super) fn layout_steps(
    app: &App,
    room: Room,
    ranges: &mut Vec<(std::ops::Range<usize>, StepLink)>,
    next_buttons: &mut Vec<(usize, u16, u16, crate::app::NextStepAction)>,
) -> Vec<Line<'static>> {
    let w = room.w;
    let Some(steps) = &app.steps else {
        if app.steps_unreadable_here() {
            return wrap(crate::app::STEPS_UNREADABLE, w)
                .into_iter()
                .map(Line::raw)
                .collect();
        }
        return vec![Line::raw("Reading…")];
    };
    let mut lines = vec![];
    let waiting_approval = app.approval_waiting();
    if let Some(line) = &steps.file_overlap {
        for piece in wrap(&clean(line), w) {
            lines.push(Line::from(Span::styled(piece, dim())));
        }
    }
    let why = failure_lines(app, room);
    let stopped = plan_stopped_lines(app, room);
    if !why.is_empty() {
        lines.push(Line::from(Span::styled("Failed", crate::theme::failed())));
        lines.extend(why);
        lines.push(Line::raw(""));
    } else if !stopped.is_empty() {
        lines.extend(stopped);
        lines.push(Line::raw(""));
    } else if !waiting_lines(app, room).is_empty() {
        lines.extend(waiting_lines(app, room));
        lines.push(Line::raw(""));
    } else if let Some(headline) = steps.headline.as_ref().filter(|h| {
        !(waiting_approval && h.eq_ignore_ascii_case("Needs you")
            || steps.live_run.is_some() && h.eq_ignore_ascii_case("Building"))
    }) {
        for l in wrap(&clean(headline), w) {
            lines.push(Line::from(Span::styled(l, ink())));
        }
        // "Needs you" on a task with no plan asked for yet: nothing else on the screen says what to do, so say it
        // (every other step that needs you explains itself in its own card).
        if headline.eq_ignore_ascii_case("Needs you")
            && app.live_run().is_none()
            && app.plan_pins().is_some()
        {
            let key = app
                .prefs
                .settings
                .keymap
                .key_words(crate::keys::Action::Pause);
            if !key.is_empty() {
                lines.push(Line::from(Span::styled(
                    format!("No plan yet. Press {key} to ask for one."),
                    dim(),
                )));
            }
        }
        // Work already on its branch says so under its headline, as the task page leads with it.
        if let Some(landing) = &steps.landing {
            for l in wrap(&clean(&landing.words), w) {
                lines.push(Line::from(Span::styled(l, dim())));
            }
        }
        lines.push(Line::raw(""));
    }
    let selected_result = app.result.as_ref().filter(|r| {
        r.task == steps.task.root
            && r.run
                == steps.review.as_ref().map(|r| r.run).or_else(|| {
                    steps
                        .cards
                        .iter()
                        .flatten()
                        .find(|c| c.key == "build")
                        .and_then(|c| c.runs.iter().copied().max())
                })
    });
    let cards = chain_cards(steps);
    if cards.is_empty() {
        lines.push(Line::from(Span::styled(
            "This task has no steps (it was cancelled, or hasn't started).",
            dim(),
        )));
    }
    // Laid out whole (export): no raised blocks, so nothing is padded out to a width.
    let fills = crate::theme::fills() && !room.whole();
    // Only the selected or active step gets a surface. Status words and marks work at every colour depth.
    for (i, card) in cards.iter().enumerate() {
        if i > 0 && !fills {
            lines.push(Line::raw(""));
        }
        let link = StepLink::new(steps, card);
        let selected = Some(&card.key) == app.step_nav.selected.as_ref();
        let expanded = Some(&card.key) == app.step_nav.expanded.as_ref();
        let action = match &link.destination {
            StepDestination::Plan(_) => Some("Review plan"),
            StepDestination::Live(_) => Some("Open live"),
            StepDestination::Changes(_) => Some("View changes"),
            StepDestination::Details => None,
        };
        let raised = fills && (selected || active_stage(steps, card));
        let w = if raised { w.saturating_sub(4) } else { w };
        let start = lines.len();
        let mut c: Vec<Line<'static>> = vec![];
        let (mark, mark_style) = mark_of(card);
        let (outcome, outcome_style) = outcome_of(card);
        // A failed task's stuck build failed (never "stuck").
        let outcome =
            if outcome == "stuck" && matches!(steps.task.state.as_str(), "failed" | "cancelled") {
                "failed"
            } else {
                outcome
            };
        // Waiting on a person's hold, or to retry: said so (never "waiting" over "Stopped").
        let wait = build_wait(steps, card);
        let outcome = match wait {
            Some("On hold") => "on hold",
            Some(_) => "waiting to retry",
            None => outcome,
        };
        let mut timing = String::new();
        if let Some(secs) = build_clock(app, steps, card) {
            timing.push_str(&format!(" · {}", duration(secs)));
        }
        if let Some(cost) = card.cost_usd.filter(|_| app.prefs.settings.show_costs) {
            timing.push_str(&format!(" · ${cost:.2}"));
        }
        let tint = match (card.mark.as_str(), wait, room.hints) {
            ("live", None, true) => Some(crate::theme::Role::Running),
            ("stuck", None, true) => Some(crate::theme::Role::Failed),
            _ => None,
        };
        let mut right = match tint {
            Some(role) => vec![sheet::badge(&format!("{outcome}{timing}"), role)],
            None => vec![
                Span::styled(outcome, outcome_style),
                Span::styled(timing, dim()),
            ],
        };
        let mut second_line = None;
        if let Some(words) = action.filter(|_| room.hints) {
            if matches!(link.destination, StepDestination::Plan(_)) {
                right = vec![sheet::button(words, &key_name(app, Action::Accept), true)];
            } else {
                let button = sheet::button(words, "", false);
                if 5 + width(&step_label(card)) + sheet::spans_width(&right) + button.width() <= w {
                    right.push(Span::raw("  "));
                    right.push(button);
                } else {
                    second_line = Some(Line::from(vec![Span::raw("  "), button]));
                }
            }
        }
        if room.hints && action.is_none() {
            let ascii = app.prefs.settings.glyphs == crate::theme::Glyphs::Ascii;
            let indicator = match (expanded, ascii) {
                (true, false) => "  ▾",
                (false, false) => "  ›",
                (true, true) => "  v",
                (false, true) => "  >",
            };
            right.push(Span::styled(indicator, dim()));
        }
        let right_w: usize = right.iter().map(|s| width(&s.content)).sum();
        let name_style = if card.needs_you {
            ink().add_modifier(Modifier::BOLD)
        } else {
            ink()
        };
        let name = fit(&step_label(card), w.saturating_sub(right_w + 4).max(4));
        let gap = if room.whole() {
            2
        } else {
            w.saturating_sub(2 + width(&name) + right_w).max(1)
        };
        let mut head = vec![
            Span::styled(format!("{mark} "), mark_style),
            Span::styled(
                name,
                if selected {
                    name_style.add_modifier(Modifier::UNDERLINED)
                } else {
                    name_style
                },
            ),
            Span::raw(" ".repeat(gap)),
        ];
        head.extend(right);
        c.push(fit_line(Line::from(head), w));
        if let Some(button) = second_line {
            c.push(button);
        }
        let proof = selected_result.filter(|r| card.key == "checks" && r.proof.is_some());
        let sentence = if proof.is_some() && card.mark == "done" {
            if expanded {
                ""
            } else {
                "Checks and screenshots"
            }
        } else if waiting_approval && card.key == "plan" {
            card.sentence
                .strip_suffix(" · shown below")
                .unwrap_or(&card.sentence)
        } else {
            &card.sentence
        };
        // When a task has 4+ steps, keep finished non-selected steps to 1 scannable row so Checks and Ready fit
        // above the fold without scrolling (Enter expands any step in full).
        let compact_done = cards.len() >= 4
            && card.mark == "done"
            && !selected
            && !expanded
            && !active_stage(steps, card)
            && !room.whole();
        let show_details = !compact_done && (expanded || card.mark != "todo" || room.whole());
        let repeats_status =
            matches!(link.destination, StepDestination::Live(_)) && sentence == "Building now";
        if show_details
            && !repeats_status
            && !sentence.is_empty()
            && wait.is_none()
            && !(waiting_approval && sentence == "Shown below")
        {
            for l in wrap(&clean(sentence), w.saturating_sub(2)) {
                c.push(Line::raw(format!("  {l}")));
            }
        }
        if expanded {
            if let Some(result) = proof {
                let mut detail = |text: String| {
                    for line in wrap(&clean(&text), w.saturating_sub(2)) {
                        c.push(Line::raw(format!("  {line}")));
                    }
                };
                if let Some(head) = &result.revision {
                    detail(format!(
                        "Version {}",
                        head.chars().take(8).collect::<String>()
                    ));
                }
                for row in result.proof.iter().flatten() {
                    detail(format!("{} — {}", row.label, row.result));
                }
                for shot in &result.screenshots {
                    detail(shot.caption.clone());
                }
                if let Some(count) = result.unavailable_screens {
                    detail(format!("Screenshots unavailable ({count})"));
                } else if result.screenshots.is_empty() {
                    detail("No screenshots saved".into());
                }
                detail("Press w to open the task, then Activity for the files.".into());
            }
            if card.key == "plan" && waiting_approval {
                if let Some(terms) = cards
                    .iter()
                    .find(|c| c.key == "approve")
                    .and_then(|c| c.terms.as_ref())
                {
                    for row in &terms.rows {
                        c.push(Line::from(Span::styled(
                            format!("  {}", clean(&row.label)),
                            ink(),
                        )));
                        for text in std::iter::once(&row.words)
                            .chain(&row.lines)
                            .filter(|t| !t.is_empty())
                        {
                            for l in wrap(&clean(text), w.saturating_sub(2)) {
                                c.push(Line::raw(format!("  {l}")));
                            }
                        }
                    }
                }
            }
            if card.key == "approve" {
                if let Some(approval) = &steps.approval {
                    for line in wrap(
                        &format!("Approved by {}", clean(&approval.by)),
                        w.saturating_sub(2),
                    ) {
                        c.push(Line::from(format!("  {line}")));
                    }
                }
            }
            for (label, time) in [
                ("Started", &card.started_at),
                ("Finished", &card.finished_at),
                ("Recorded", &card.at),
            ] {
                if label == "Recorded"
                    && (card.at == card.started_at || card.at == card.finished_at)
                {
                    continue;
                }
                if let Some(time) = time {
                    for line in wrap(&format!("{label} {}", clean(time)), w.saturating_sub(2)) {
                        c.push(Line::from(Span::styled(format!("  {line}"), dim())));
                    }
                }
            }
        }
        let mut facts = vec![];
        if let Some(agent) = &card.agent {
            facts.push(
                clean(&format!(
                    "{} {}",
                    toolroll_api::agent_display_name(&agent.provider),
                    agent
                        .model_change
                        .as_deref()
                        .or(agent.model.as_deref())
                        .unwrap_or("")
                ))
                .trim()
                .to_string(),
            );
        }
        // The task's attempt, and the console's own build id beside it (here only: the details).
        if let Some(newest) = card.runs.first() {
            // A build's attempt counts every build of the task (attempt_of); a plan's, its own planning attempts.
            let n = if card.key == "build" {
                crate::app::attempt_of(steps, *newest).unwrap_or(card.runs.len())
            } else {
                card.runs.len()
            };
            // A planning attempt is never a build: no build number on the Plan card.
            facts.push(if card.key == "plan" {
                format!("plan attempt {n}")
            } else if wait.is_some() {
                format!("after attempt {n} (build #{newest})")
            } else {
                format!("attempt {n} (build #{newest})")
            });
        }
        if !facts.is_empty() && !compact_done {
            let text = facts.join(" · ");
            if card
                .agent
                .as_ref()
                .is_some_and(|a| a.model_change.is_some())
            {
                for line in wrap(&text, w.saturating_sub(2)) {
                    c.push(Line::from(Span::styled(format!("  {line}"), dim())));
                }
            } else {
                c.push(fit_line(
                    Line::from(Span::styled(format!("  {text}"), dim())),
                    w,
                ));
            }
        }
        // The result waiting for you: what Accept and Send back act on, said on the Ready card.
        let mut ready_actions: Option<ReadyActions> = None;
        if card.key == "ready" {
            if let Some(review) = &steps.review {
                let who = upper_first(&app.attempt_words(review.run));
                c.push(fit_line(
                    Line::from(if room.hints {
                        vec![
                            Span::styled(format!("  {who} waits for you: "), ink()),
                            Span::styled("a accepts · r sends back · t takes over", dim()),
                        ]
                    } else {
                        vec![Span::styled(format!("  {who} waits for you."), ink())]
                    }),
                    w,
                ));
                for blocker in &review.accept.blockers {
                    for l in wrap(&clean(blocker), w.saturating_sub(4)) {
                        c.push(Line::from(Span::styled(format!("  {l}"), failed())));
                    }
                }
                if let Some(needs) = &review.accept.needs {
                    for l in wrap(&clean(needs), w.saturating_sub(4)) {
                        c.push(Line::from(Span::styled(format!("  {l}"), dim())));
                    }
                }
                if room.hints && !review.accept.blockers.is_empty() {
                    c.push(Line::raw(""));
                    c.push(Line::from(Span::styled(
                        "  Next steps (click or press key):",
                        ink(),
                    )));
                    let options = [
                        ("View diff", "", false, crate::app::NextStepAction::ViewDiff),
                        (
                            "Terminal",
                            "t",
                            false,
                            crate::app::NextStepAction::OpenTerminal,
                        ),
                        (
                            "Send back",
                            "r",
                            false,
                            crate::app::NextStepAction::SendBack,
                        ),
                        ("Ask Lead", "", true, crate::app::NextStepAction::OpenLead),
                        ("Accept", "a", false, crate::app::NextStepAction::Accept),
                    ];
                    let mut row_spans = vec![Span::raw("  ")];
                    let mut col: usize = 2;
                    let mut hits = vec![];
                    for (idx, (label, key, primary, act)) in options.into_iter().enumerate() {
                        let btn = sheet::button(label, key, primary);
                        let bw = width(&btn.content);
                        let sep_w = if idx > 0 { 1 } else { 0 };
                        if col + sep_w + bw > w {
                            break;
                        }
                        if idx > 0 {
                            row_spans.push(Span::raw(" "));
                            col += 1;
                        }
                        hits.push((col as u16, bw as u16, act));
                        row_spans.push(btn);
                        col += bw;
                    }
                    ready_actions = Some((c.len(), hits));
                    c.push(Line::from(row_spans));
                }
            }
        }
        if raised {
            let full = w + 4;
            let raised = crate::theme::raised();
            lines.push(sheet::band(Line::raw(""), full, raised));
            let base_row = lines.len();
            for l in c {
                let mut spans = vec![Span::raw("  ")];
                spans.extend(l.spans);
                lines.push(sheet::band(Line::from(spans), full, raised));
            }
            if let Some((rel_row, hits)) = ready_actions {
                for (col_x, col_w, act) in hits {
                    next_buttons.push((base_row + rel_row, col_x + 2, col_w, act));
                }
            }
            lines.push(sheet::band(Line::raw(""), full, raised));
            lines.push(Line::raw(""));
        } else {
            let base_row = lines.len();
            lines.extend(c);
            if let Some((rel_row, hits)) = ready_actions {
                for (col_x, col_w, act) in hits {
                    next_buttons.push((base_row + rel_row, col_x, col_w, act));
                }
            }
            if fills {
                lines.push(Line::raw(""));
            }
        }
        ranges.push((start..lines.len() - usize::from(fills), link));
    }
    if let Some(result) = selected_result {
        if let Some(report) = &result.report {
            match report {
                toolroll_api::TaskResultReport::Ok { title, summary, .. } => {
                    lines.push(Line::from(Span::styled(clean(title), ink())));
                    lines.extend(wrap(&clean(summary), w).into_iter().map(Line::raw));
                    if let Some(count) = result.unavailable_screens {
                        lines.push(Line::raw(format!("Screenshots unavailable ({count})")));
                    }
                }
                toolroll_api::TaskResultReport::Problem { problem, .. } => {
                    lines.extend(wrap(&clean(problem), w).into_iter().map(Line::raw))
                }
            }
        }
        if let Some(handoff) = &result.handoff {
            for (label, items) in [
                ("Decisions", &handoff.decisions),
                ("Assumptions", &handoff.assumptions),
                ("Not done", &handoff.not_done),
                ("Risks", &handoff.risks),
            ] {
                if !items.is_empty() {
                    lines.push(Line::raw(""));
                    lines.push(Line::from(Span::styled(label, ink())));
                    for item in items {
                        lines.extend(
                            wrap(&clean(item), w.saturating_sub(2))
                                .into_iter()
                                .map(|l| Line::raw(format!("  {l}"))),
                        );
                    }
                }
            }
        }
        if result.proof.is_none() && !result.screenshots.is_empty() {
            lines.push(Line::raw(
                "Screenshots saved · press w to view in the browser.",
            ));
        }
    } else if let Some(problem) = &app.result_problem {
        lines.extend(wrap(problem, w).into_iter().map(Line::raw));
    }
    if steps.chain == "just-code" {
        lines.push(Line::raw(""));
        lines.push(Line::from(Span::styled(just_code_words(steps), dim())));
    }
    lines
}

/// A "Just code" task's chain in words, saying who gave its yes (it came with the task, so there is no Approval card).
pub fn just_code_words(steps: &StepCards) -> String {
    match &steps.approval {
        Some(a) if a.automatic => "Approved automatically: just code (no plan).".into(),
        Some(a) if a.you => "You approved: just code (no plan).".into(),
        Some(a) => format!("{} approved: just code (no plan).", clean(&a.by)),
        None => "Just code: no plan step.".into(),
    }
}

/// Why a failed task stopped, in one line: the engine's reason, and how many attempts in a row failed.
pub fn failure_words(f: &toolroll_api::Failure) -> String {
    let line = clean(&f.line);
    let line = line.trim_end_matches('.');
    if f.failed_in_a_row > 1 {
        format!("{line} · {} consecutive failures", f.failed_in_a_row)
    } else {
        format!("{line}.")
    }
}

/// A failed task's Live and Steps words: why it stopped, what to change, and how to retry (when it can be).
pub(super) fn failure_lines(app: &App, room: Room) -> Vec<Line<'static>> {
    let w = room.w;
    let Some(steps) = app.steps_here() else {
        return vec![];
    };
    let Some(failure) = &steps.failure else {
        return vec![];
    };
    // (The head's badge already says Failed.)
    let mut lines = vec![];
    for l in if room.whole() {
        vec![failure_words(failure)]
    } else {
        message_rows(&failure_words(failure), w, 0)
    } {
        lines.push(Line::from(Span::styled(l, ink())));
    }
    if let Some(next) = failure.suggestion.as_deref().and_then(suggestion_words) {
        for l in wrap(&next, w) {
            lines.push(Line::from(Span::styled(l, dim())));
        }
    }
    lines.extend(agent_said_lines(failure.agent_said.as_ref(), room));
    let retry = key_name(app, Action::SendBack);
    if steps.retry.is_some() && !retry.is_empty() {
        if room.hints {
            lines.push(Line::raw(""));
            lines.push(Line::from(sheet::act(&retry, "Retry", true)));
        }
    } else {
        lines.push(Line::raw(""));
        for l in wrap(
            "It can't be retried here as it stands: press w to review it in the browser.",
            w,
        ) {
            lines.push(Line::from(Span::styled(l, dim())));
        }
    }
    lines
}

/// A plan that stopped on its checks (its planning incident): what stopped it, why the plan was refused (the planner's
/// validator's own problems, cleaned by the engine), what the agent said, and Plan again. Live and Steps both say it.
pub(super) fn plan_stopped_lines(app: &App, room: Room) -> Vec<Line<'static>> {
    let w = room.w;
    let Some(stopped) = app.steps_here().and_then(|s| s.plan_stopped.as_ref()) else {
        return vec![];
    };
    // Two planning-stopped states: the plan failed its checks, or planning failed again and again.
    let head = if stopped.kind == "stalled" {
        "Planning stopped"
    } else {
        "Plan didn't pass"
    };
    let mut lines = vec![Line::from(Span::styled(head, crate::theme::failed()))];
    for l in wrap(&clean(&stopped.line), w) {
        lines.push(Line::from(Span::styled(l, ink())));
    }
    if let Some(problems) = stopped.problems.as_ref().filter(|p| !p.is_empty()) {
        lines.push(Line::raw(""));
        lines.push(Line::from(Span::styled("Why the plan was refused", ink())));
        for problem in problems {
            for (i, l) in wrap(&clean(problem), w.saturating_sub(4))
                .into_iter()
                .enumerate()
            {
                lines.push(Line::from(Span::styled(
                    format!("{}{l}", if i == 0 { "  · " } else { "    " }),
                    dim(),
                )));
            }
        }
    }
    lines.extend(agent_said_lines(stopped.agent_said.as_ref(), room));
    let again = key_name(app, Action::SendBack);
    if stopped.again.is_some() && !again.is_empty() {
        if room.hints {
            lines.push(Line::raw(""));
            lines.push(Line::from(sheet::act(&again, "Plan again", true)));
        }
    } else {
        lines.push(Line::raw(""));
        for l in wrap(
            "It can't be planned again here as it stands: press w to open it in the browser.",
            w,
        ) {
            lines.push(Line::from(Span::styled(l, dim())));
        }
    }
    lines
}

/// What waiting_lines says: its lines, what the agent said, and the two keys it offers.
type WaitingWords<'a> = (
    Vec<String>,
    Option<&'a Vec<String>>,
    [(Action, &'static str); 2],
);

/// A held or waiting task's Live and Steps words. Held (a person stopped it): "On hold · you stopped retrying", its last
/// failure, and Resume; never a next try. Waiting: why the last build stopped, when the next one starts, what the agent
/// said, and the keys that stop it.
pub(super) fn waiting_lines(app: &App, room: Room) -> Vec<Line<'static>> {
    let w = room.w;
    let Some(steps) = app.steps_here() else {
        return vec![];
    };
    let (head, said, acts): WaitingWords =
        if let Some(held) = steps.held.as_ref().filter(|_| steps.live_run.is_none()) {
            let paused = held.reason == crate::app::PAUSE_REASON;
            let who = if held.reason == crate::app::HOLD_REASON {
                "On hold · you stopped retrying".to_string()
            } else if paused {
                "On hold · you paused it".to_string()
            } else {
                format!("On hold · {}", clean(&held.reason))
            };
            let mut head = vec![who];
            if let Some(why) = held.last_failure.as_deref() {
                head.push(format!("Last build failed · {}", clean(why)));
            }
            head.push("Nothing more runs until you resume it.".into());
            (
                head,
                None,
                [
                    (
                        Action::Stop,
                        if paused {
                            "Resume task"
                        } else {
                            "Resume retrying"
                        },
                    ),
                    (Action::CancelTask, "Cancel task"),
                ],
            )
        } else if let Some(wait) = steps.waiting.as_ref() {
            (
                vec![waiting_words(&wait.facts(), app.now)],
                wait.agent_said.as_ref(),
                [
                    (Action::Stop, "Stop retrying"),
                    (Action::CancelTask, "Cancel task"),
                ],
            )
        } else {
            return vec![];
        };
    let mut lines: Vec<Line<'static>> = vec![];
    for (i, h) in head.iter().enumerate() {
        for l in wrap(h, w) {
            lines.push(Line::from(Span::styled(
                l,
                if i == 0 { ink() } else { dim() },
            )));
        }
    }
    lines.extend(agent_said_lines(said, room));
    if !room.hints {
        return lines;
    }
    lines.push(Line::raw(""));
    let mut keys = vec![];
    for (action, words) in acts {
        let k = key_name(app, action);
        if k.is_empty() {
            continue;
        }
        if !keys.is_empty() {
            keys.push(Span::raw("   "));
        }
        keys.extend(sheet::act(&k, words, false));
    }
    if !keys.is_empty() {
        lines.push(Line::from(keys));
    }
    lines
}

/// At most this many of the agent's own last lines are drawn (the engine keeps at most 8).
pub const AGENT_SAID_SHOWN: usize = 8;

/// Maximum drawn rows for one message; exports retain all of its text.
pub const AGENT_SAID_ROWS: usize = 12;

/// "What the agent said": the same wrapped rows for drawing and search, whole for export.
pub(super) fn agent_said_lines(said: Option<&Vec<String>>, room: Room) -> Vec<Line<'static>> {
    let Some(said) = said.filter(|s| !s.is_empty()) else {
        return vec![];
    };
    let mut lines = vec![
        Line::raw(""),
        Line::from(Span::styled("What the agent said", ink())),
    ];
    let from = if room.whole() {
        0
    } else {
        said.len().saturating_sub(AGENT_SAID_SHOWN)
    };
    let mut rows = vec![];
    for l in &said[from..] {
        let text = clean(l);
        if room.whole() {
            rows.push(format!("  {text}"));
        } else {
            rows.extend(message_rows(&text, room.w, 2));
        }
    }
    if !room.whole() {
        cap_message_rows(&mut rows, room.w);
    }
    lines.extend(rows.into_iter().map(|l| Line::from(Span::styled(l, dim()))));
    lines
}

/// A hanging indent keeps continuations distinct. The ellipsis means the row cap, never the pane edge.
pub(super) fn message_rows(text: &str, w: usize, indent: usize) -> Vec<String> {
    let indent = indent.min(w.saturating_sub(1));
    let continuation = (indent + 2).min(w.saturating_sub(1));
    let mut rows = wrap(text, w.saturating_sub(continuation));
    cap_message_rows(&mut rows, w.saturating_sub(continuation));
    rows.into_iter()
        .enumerate()
        .map(|(i, l)| {
            format!(
                "{}{l}",
                " ".repeat(if i == 0 { indent } else { continuation })
            )
        })
        .collect()
}

pub(super) fn cap_message_rows(rows: &mut Vec<String>, w: usize) {
    if rows.len() <= AGENT_SAID_ROWS {
        return;
    }
    rows.truncate(AGENT_SAID_ROWS);
    if let Some(last) = rows.last_mut() {
        *last = fit(&format!("{last}…"), w);
    }
}

/// What accepting the result on screen means, from the facts the engine already gave (the diff's totals, the step
/// cards' checks and cost) and the review's own accept facts: said before the dialog, and whole in it.
pub struct Facts {
    pub totals: Option<(i64, i64, i64)>,
    pub checks: Checks,
    pub cost: Option<f64>,
    pub owed: Option<String>,
    pub blockers: Vec<String>,
    pub needs: Option<String>,
}

pub fn facts_of(app: &App) -> Facts {
    let steps = app.steps.as_ref();
    let cards: Vec<&StepCard> = steps.map(chain_cards).unwrap_or_default();
    let checks = Checks::of(
        cards
            .iter()
            .find(|c| c.key == "checks")
            .map(|c| c.mark.as_str()),
        steps.and_then(|s| s.check.as_deref()),
    );
    let costs: Vec<f64> = cards.iter().filter_map(|c| c.cost_usd).collect();
    let accept = steps.and_then(|s| s.review.as_ref()).map(|r| &r.accept);
    Facts {
        // The saved stat's totals, else the file list's own counts (the same patch).
        totals: app.diff.as_ref().and_then(|d| {
            d.totals
                .as_ref()
                .map(|t| (t.files, t.additions, t.deletions))
                .or_else(|| {
                    (!d.files.is_empty()).then(|| {
                        (
                            d.files.len() as i64,
                            d.files.iter().map(|f| f.additions).sum(),
                            d.files.iter().map(|f| f.deletions).sum(),
                        )
                    })
                })
        }),
        checks,
        cost: (!costs.is_empty()).then(|| costs.iter().sum()),
        owed: accept.and_then(|a| a.owed.clone()),
        blockers: accept
            .map(|a| a.blockers.iter().map(|b| clean(b)).collect())
            .unwrap_or_default(),
        needs: accept.and_then(|a| a.needs.as_deref().map(clean)),
    }
}

pub(super) fn checks_style(c: Checks) -> Style {
    match c {
        Checks::Passed => passed(),
        Checks::Failed => failed(),
        Checks::Running => running(),
        _ => dim(),
    }
}

/// What an owed acceptance means, in a few words.
pub(super) fn owed_words(owed: &str) -> &'static str {
    match owed {
        "person-check" => "Accepting records that you checked this work yourself.",
        _ => "It needs a reason to be accepted: accept it in the browser (w).",
    }
}
