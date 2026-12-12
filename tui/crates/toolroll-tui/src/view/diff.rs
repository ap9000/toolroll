use super::*;

/// Under a thread's title on its Diff tab: what the changes are.
pub const THREAD_DIFF_WORDS: &str =
    "Changes since the thread started: its committed work, what Ship sends.";

/// The Diff tab: what accepting means, the files, then the file on screen as rows (unified or side by side), each note
/// under its line, the cursor's row marked, and colours added a few milliseconds a frame.
pub(crate) fn draw_diff(f: &mut Frame, app: &mut App, area: Rect) {
    let Some(diff) = app.diff.clone() else {
        f.render_widget(Paragraph::new("Reading the changes…"), area);
        return;
    };
    if let Some(problem) = &diff.problem {
        f.render_widget(
            Paragraph::new(
                wrap(&clean(problem), area.width as usize)
                    .into_iter()
                    .map(Line::raw)
                    .collect::<Vec<_>>(),
            ),
            area,
        );
        return;
    }
    let fills = crate::theme::fills();
    // Keep a Devin/Cursor-style "Changed files" rail beside the diff on normal desktop terminals (>= 84 cols)
    // unless it would squeeze side-by-side split diff below its minimum width.
    let files_w: u16 = (area.width / 4).clamp(22, 30);
    let column = area.width >= 84
        && !(app.diff_split
            && area.width >= review::SPLIT_MIN_WIDTH
            && area.width.saturating_sub(files_w + 2) < review::SPLIT_MIN_WIDTH);
    // A result waiting for you: the decision row at the foot, outlined in ink, with Accept and Send back. Only the
    // selected task's own steps say so (a thread never shows a task's card, whatever steps were read last).
    let thread_id = app.thread_selected();
    let waits = thread_id.is_none()
        && app.steps_here().is_some_and(|s| s.review.is_some())
        && area.height >= 16;
    // A thread's committed work: its own act at the foot (Save as branch), never a task's.
    let saves = thread_id.as_deref().is_some_and(|id| diff.task == id)
        && !diff.files.is_empty()
        && area.height >= 16;
    let foot_h: u16 = if waits || saves { 4 } else { 0 };
    let main = Rect {
        height: area.height.saturating_sub(foot_h),
        ..area
    };
    let code_area = if column {
        Rect {
            x: main.x + files_w + 2,
            width: main.width.saturating_sub(files_w + 2),
            ..main
        }
    } else {
        main
    };
    let w = code_area.width as usize;
    app.set_diff_width(code_area.width);
    let facts = facts_of(app);
    let thread = app.thread_selected().is_some();
    let mut head: Vec<Line<'static>> = vec![];
    // What accepting means: files and lines, checks, cost, notes kept.
    let mut spans = vec![];
    if app.diff_is_live && !thread {
        spans.push(Span::styled(format!("{} ", marks().running), running()));
        spans.push(Span::styled("Live worktree", dim()));
        if facts.totals.is_some() {
            spans.push(Span::styled(" · ", dim()));
        }
    }
    if let Some((files, add, del)) = facts.totals {
        spans.push(Span::raw(format!("{}  ", files_words(files))));
        spans.push(Span::styled(format!("+{add}"), passed()));
        spans.push(Span::raw(" "));
        spans.push(Span::styled(format!("−{del}"), failed()));
        if !thread {
            spans.push(Span::styled(" · ", dim()));
        }
    } else if app.diff_is_live && !thread {
        spans.push(Span::styled(" · ", dim()));
    }
    // A thread's changes: its totals only (no checks, cost or notes of a result).
    if thread {
        head.push(fit_line(Line::from(spans), w));
    } else {
        spans.push(Span::styled(
            facts.checks.word(),
            checks_style(facts.checks),
        ));
        if let Some(cost) = facts.cost {
            spans.push(Span::styled(format!(" · ${cost:.2}"), dim()));
        }
        let kept = diff
            .run
            .map(|run| app.notes_of(&diff.task, run).len())
            .unwrap_or(0);
        if kept > 0 {
            spans.push(Span::styled(
                format!(
                    " · {kept} {} kept",
                    if kept == 1 { "note" } else { "notes" }
                ),
                ink(),
            ));
        }
        head.push(fit_line(Line::from(spans), w));
        if let Some(needs) = &facts.needs {
            head.push(Line::from(Span::styled(fit(needs, w), ink())));
        } else if let Some(b) = facts.blockers.first() {
            head.push(Line::from(Span::styled(
                fit(&format!("Can't complete yet: {b}"), w),
                failed(),
            )));
        } else if let Some(owed) = &facts.owed {
            head.push(Line::from(Span::styled(fit(owed_words(owed), w), dim())));
        }
    }
    let n = diff.files.len();
    if column {
        draw_files(
            f,
            app,
            &diff,
            Rect {
                width: files_w,
                ..main
            },
        );
    } else {
        // The files: a window of at most five around the one on screen.
        let shown_files = 5.min(n);
        let first = app
            .diff_index
            .saturating_sub(shown_files / 2)
            .min(n.saturating_sub(shown_files));
        for (i, file) in diff.files.iter().enumerate().skip(first).take(shown_files) {
            let row_y = code_area.y + head.len() as u16;
            if row_y < code_area.bottom() {
                app.areas
                    .diff_files
                    .push((Rect::new(code_area.x, row_y, code_area.width, 1), i));
            }
            let here = i == app.diff_index;
            let style = if here {
                selected().add_modifier(Modifier::BOLD)
            } else {
                Style::default()
            };
            let name = fit(&clean(&file.path), w.saturating_sub(16));
            head.push(Line::from(vec![
                Span::styled(format!("{} {name}", if here { "›" } else { " " }), style),
                Span::raw("  "),
                Span::styled(format!("+{}", file.additions), passed()),
                Span::raw(" "),
                Span::styled(format!("−{}", file.deletions), failed()),
                Span::styled(if file.binary { "  binary" } else { "" }, dim()),
            ]));
        }
        if n > shown_files {
            head.push(Line::from(Span::styled(
                format!(
                    "  {} more · {{ }} another file",
                    files_words((n - shown_files) as i64)
                ),
                dim(),
            )));
        }
        if let Some(hidden) = app
            .overview_here()
            .and_then(|o| o.summary.as_ref())
            .map(|s| s.hidden_bloat_count)
            .filter(|&c| c > 0)
        {
            head.push(Line::from(Span::styled(
                fit(
                    &format!(
                        "  +{hidden} temp {} hidden",
                        if hidden == 1 { "file" } else { "files" }
                    ),
                    w,
                ),
                dim(),
            )));
        }
    }
    let foot = Rect {
        y: main.bottom() + 1,
        height: foot_h.saturating_sub(1),
        ..area
    };
    if waits {
        draw_decision(f, app, foot);
    } else if saves {
        draw_thread_acts(f, app, foot);
    }
    let area = code_area;
    let body_h = (area.height as usize).saturating_sub(head.len() + 1);
    let mut lines = head;
    lines.push(Line::raw(""));
    if app.diff_file.is_none() || app.code.is_none() {
        let msg = if diff.files.is_empty() && app.diff_is_live {
            "Live worktree — no edits yet."
        } else if diff.files.is_empty() {
            "No changes yet."
        } else {
            "Reading the file…"
        };
        lines.push(Line::from(Span::styled(msg, dim())));
        f.render_widget(Paragraph::new(lines), area);
        return;
    }
    // Keep the cursor in sight.
    let total = app.rows.len();
    if app.diff_cursor < app.diff_scroll {
        app.diff_scroll = app.diff_cursor;
    }
    if body_h > 0 && app.diff_cursor >= app.diff_scroll + body_h {
        app.diff_scroll = app.diff_cursor + 1 - body_h;
    }
    app.diff_scroll = app.diff_scroll.min(total.saturating_sub(1));
    colour_code(app);
    let file = app.diff_file.as_ref().unwrap();
    let code = app.code.as_ref().unwrap();
    let notes = app.notes_here();
    let split = app.split_on();
    let hl = app.highlights.as_ref();
    let end = (app.diff_scroll + body_h).min(total);
    for r in app.diff_scroll..end {
        let here = r == app.diff_cursor;
        let mark = Span::styled(if here { "›" } else { " " }, ink());
        // A changed line's wash behind its whole row (the cursor's row the selection's); none without fills.
        let mut row_bg = Style::default();
        let line = match &app.rows[r] {
            Row::Hunk(h) => {
                let header = clean(&file.file.hunks[*h].header);
                row_bg = crate::theme::raised();
                Line::from(vec![
                    mark,
                    Span::styled(
                        header,
                        if here && !fills {
                            dim().add_modifier(Modifier::REVERSED)
                        } else {
                            dim()
                        },
                    ),
                ])
            }
            Row::Gap { hidden, .. } => {
                let words = match hidden {
                    Some(1) => "⋯ 1 hidden line · e shows it".to_string(),
                    Some(k) => format!("⋯ {k} hidden lines · e/E show more"),
                    None => "⋯ more lines below · E shows them".to_string(),
                };
                Line::from(vec![mark, Span::styled(words, dim())])
            }
            Row::Code(c) => {
                let mut spans = vec![mark];
                let pieces = hl.and_then(|h| h.line(*c));
                let line = &code.lines[*c];
                row_bg = match line.kind {
                    Kind::Addition => wash(crate::theme::Role::Passed),
                    Kind::Deletion => wash(crate::theme::Role::Failed),
                    _ => Style::default(),
                };
                spans.extend(code_spans(line, pieces.as_ref(), w >= 60));
                Line::from(spans)
            }
            Row::Pair(l, rgt) => {
                let half = (w.saturating_sub(3)) / 2;
                let side = |c: Option<usize>, old: bool| -> Line<'static> {
                    match c {
                        None => Line::raw(""),
                        Some(c) => {
                            let line = &code.lines[c];
                            let pieces = hl.and_then(|h| h.line(c));
                            let bg = match line.kind {
                                Kind::Addition => wash(crate::theme::Role::Passed),
                                Kind::Deletion => wash(crate::theme::Role::Failed),
                                _ => Style::default(),
                            };
                            let l = Line::from(half_spans(line, pieces.as_ref(), old));
                            if bg.bg.is_some() {
                                sheet::band(fit_line(l, half), half, bg)
                            } else {
                                l
                            }
                        }
                    }
                };
                let left = fit_line(side(*l, true), half);
                let right = fit_line(side(*rgt, false), half);
                let pad = half.saturating_sub(left.width());
                let mut spans = vec![mark];
                spans.extend(left.spans);
                spans.push(Span::raw(" ".repeat(pad)));
                spans.push(Span::styled("│", dim()));
                spans.extend(right.spans);
                Line::from(spans)
            }
            Row::Note(k) => {
                let text = notes.get(*k).map(|n| n.text.clone()).unwrap_or_default();
                Line::from(vec![
                    mark,
                    Span::styled(
                        if split {
                            "  Note: "
                        } else {
                            "            Note: "
                        },
                        dim(),
                    ),
                    Span::styled(
                        text,
                        if here {
                            Style::default().add_modifier(Modifier::REVERSED)
                        } else {
                            Style::default().add_modifier(Modifier::ITALIC)
                        },
                    ),
                ])
            }
        };
        let line = fit_line(line, w);
        let line = if here && fills {
            sheet::band(line, w, row_bg.patch(selected()))
        } else if row_bg.bg.is_some() {
            sheet::band(line, w, row_bg)
        } else {
            line
        };
        lines.push(line);
    }
    if end >= total && file.lines_truncated && lines.len() < area.height as usize {
        lines.push(Line::from(Span::styled(
            "The rest of this file is in the browser (w).",
            dim(),
        )));
    }
    f.render_widget(Paragraph::new(lines), area);
}

/// The changed files as a column: each file's name, then its folder and counts, the one on screen lit (a window of
/// them around it when they don't all fit).
pub(super) fn draw_files(
    f: &mut Frame,
    app: &mut App,
    diff: &toolroll_api::ResultDiff,
    area: Rect,
) {
    app.areas.diff_files_rail = area;
    let fills = crate::theme::fills();
    if fills {
        sheet::paint(f.buffer_mut(), area, base().patch(crate::theme::raised()));
    } else {
        for y in area.y..area.bottom() {
            f.buffer_mut()[(area.right(), y)]
                .set_symbol("│")
                .set_style(line());
        }
    }
    let inner = Rect {
        x: area.x + 1,
        y: area.y + 1,
        width: area.width.saturating_sub(2),
        height: area.height.saturating_sub(1),
    };
    let w = inner.width as usize;
    let mut lines = vec![Line::from(Span::styled(
        "Changed files",
        dim().add_modifier(Modifier::BOLD),
    ))];
    let hidden_bloat = app
        .overview_here()
        .and_then(|o| o.summary.as_ref())
        .map(|s| s.hidden_bloat_count)
        .filter(|&c| c > 0);
    if let Some(hidden) = hidden_bloat {
        let full = format!(
            "+{hidden} temp {} hidden",
            if hidden == 1 { "file" } else { "files" }
        );
        let label = if width(&full) <= w {
            full
        } else {
            fit(&format!("+{hidden} temp hidden"), w)
        };
        lines.push(Line::from(Span::styled(label, dim())));
    }
    lines.push(Line::raw(""));
    let n = diff.files.len();
    let avail_rows = (inner.height as usize).saturating_sub(lines.len() + 1);
    // Use compact 2-row file entries when spacing would push files off-screen, so more changed files stay visible.
    let compact = n * 3 > avail_rows;
    let per_file = if compact { 2 } else { 3 };
    let fit_n = avail_rows / per_file;
    let shown = fit_n.max(1).min(n);
    let first = app
        .diff_index
        .saturating_sub(shown / 2)
        .min(n.saturating_sub(shown));
    for (i, file) in diff.files.iter().enumerate().skip(first).take(shown) {
        let entry_y = inner.y + lines.len() as u16;
        let entry_h = (per_file as u16).min(inner.bottom().saturating_sub(entry_y));
        if entry_h > 0 {
            app.areas
                .diff_files
                .push((Rect::new(area.x, entry_y, area.width, entry_h), i));
        }
        let here = i == app.diff_index;
        let path = clean(&file.path);
        let (dir, name) = match path.rsplit_once('/') {
            Some((d, n)) => (d.to_string(), n.to_string()),
            None => (String::new(), path.clone()),
        };
        let name_style = if here {
            ink().add_modifier(Modifier::BOLD)
        } else {
            Style::default()
        };
        let mut a = Line::from(vec![
            Span::styled(if here { "› " } else { "  " }, ink()),
            Span::styled(fit(&name, w.saturating_sub(2)), name_style),
        ]);
        let mut b = Line::from(vec![
            Span::raw("  "),
            Span::styled(fit(&dir, w.saturating_sub(14)), dim()),
            Span::raw(" "),
            Span::styled(format!("+{}", file.additions), passed()),
            Span::raw(" "),
            Span::styled(format!("−{}", file.deletions), failed()),
            Span::styled(if file.binary { " binary" } else { "" }, dim()),
        ]);
        if here && fills {
            a = sheet::band(a, w, selected());
            b = sheet::band(b, w, selected());
        }
        lines.push(a);
        lines.push(b);
        if !compact {
            lines.push(Line::raw(""));
        }
    }
    if n > shown {
        lines.push(Line::from(Span::styled(
            format!("{} files · {{ }} another", n),
            dim(),
        )));
    }
    f.render_widget(Paragraph::new(lines), inner);
}

/// The decision row under a result waiting for you: the needs-you chip, what it is, and its clickable acts (Accept the
/// one ink verb, plus guided next-step buttons when blockers exist), all inside an ink outline.
pub(super) fn draw_decision(f: &mut Frame, app: &mut App, area: Rect) {
    sheet::outline(f.buffer_mut(), area, needs_you());
    let inner = Rect {
        x: area.x + 2,
        y: area.y + 1,
        width: area.width.saturating_sub(4),
        height: 1,
    };
    let has_blockers = app
        .steps_here()
        .and_then(|s| s.review.as_ref())
        .is_some_and(|r| !r.accept.blockers.is_empty());
    let mut acts: Vec<(Span<'static>, Option<crate::app::NextStepAction>)> = vec![];
    let accept = key_name(app, Action::Accept);
    let back = key_name(app, Action::SendBack);
    if has_blockers && inner.width >= 76 {
        acts.push((
            sheet::button("Ask Lead", "", false),
            Some(crate::app::NextStepAction::OpenLead),
        ));
        acts.push((Span::raw(" "), None));
        acts.push((
            sheet::button("Terminal", "t", false),
            Some(crate::app::NextStepAction::OpenTerminal),
        ));
        acts.push((Span::raw(" "), None));
    }
    if !accept.is_empty() {
        acts.push((
            sheet::button("Accept", &accept, true),
            Some(crate::app::NextStepAction::Accept),
        ));
    }
    if !back.is_empty() {
        acts.push((Span::raw(" "), None));
        acts.push((
            sheet::button(crate::theme::verbs::SEND_BACK, &back, false),
            Some(crate::app::NextStepAction::SendBack),
        ));
    }
    let act_spans: Vec<Span<'static>> = acts.iter().map(|(s, _)| s.clone()).collect();
    let acts_w = sheet::spans_width(&act_spans);
    let mut spans = vec![
        sheet::chip(crate::theme::status::NEEDS_YOU.word),
        Span::raw("  "),
    ];
    let room = (inner.width as usize).saturating_sub(acts_w + 14);
    let prompt = if has_blockers {
        "Hit snags · pick next step"
    } else {
        "Check this result"
    };
    spans.push(Span::styled(fit(prompt, room), ink()));
    let used = sheet::spans_width(&spans);
    let pad = (inner.width as usize).saturating_sub(used + acts_w);
    spans.push(Span::raw(" ".repeat(pad)));
    let mut cursor_x = inner.x + (used + pad) as u16;
    for (span, action) in acts {
        let sw = width(&span.content) as u16;
        if let Some(act) = action {
            app.areas
                .next_step_actions
                .push((Rect::new(cursor_x, inner.y, sw, 1), act));
        }
        cursor_x = cursor_x.saturating_add(sw);
        spans.push(span);
    }
    f.render_widget(Paragraph::new(Line::from(spans)), inner);
}

/// The foot of a thread's Diff: its committed work and its own act (Save as branch, the one ink verb), in a plain
/// outline. Ship stays on its key: whether this project can open pull requests is the console's to say.
pub(super) fn draw_thread_acts(f: &mut Frame, app: &App, area: Rect) {
    sheet::outline(f.buffer_mut(), area, line());
    let inner = Rect {
        x: area.x + 2,
        y: area.y + 1,
        width: area.width.saturating_sub(4),
        height: 1,
    };
    let save = key_name(app, Action::ThreadSave);
    let acts = if save.is_empty() {
        vec![]
    } else {
        vec![sheet::button("Save as branch", &save, true)]
    };
    let acts_w = sheet::spans_width(&acts);
    let room = (inner.width as usize).saturating_sub(acts_w + 2);
    let words = fit("The thread's committed work", room);
    let mut spans = vec![Span::styled(words, ink())];
    let used = sheet::spans_width(&spans);
    spans.push(Span::raw(
        " ".repeat((inner.width as usize).saturating_sub(used + acts_w)),
    ));
    spans.extend(acts);
    f.render_widget(Paragraph::new(Line::from(spans)), inner);
}

/// Start colouring the file on screen (keyed to its layout, so a new file or reveal starts over), and say whether more
/// is coming (the loop draws again while it is).
pub(super) fn colour_code(app: &mut App) {
    let (Some((task, run, file, path)), Some(code), true) =
        (app.file_shown(), app.code.as_ref(), app.syntax_on)
    else {
        app.highlight_pending = false;
        app.highlights = None;
        return;
    };
    let key = (task, run, file, app.code_version);
    if app.highlights.as_ref().map(|h| &h.key) != Some(&key) {
        let sources = code
            .lines
            .iter()
            .map(|l| Source {
                text: l.text.clone(),
                fresh: l.fresh,
            })
            .collect();
        app.highlights = Some(Highlights::new(key, &path, sources));
    }
    app.highlight_pending = !app.highlights.as_ref().unwrap().done();
}

/// A code line's text as spans: its colours (when coloured), the words that changed marked, the whole line red when
/// removed (and green when added with no colours to show).
pub(super) fn text_spans(
    line: &review::CodeLine,
    pieces: Option<&Vec<(Token, String)>>,
) -> Vec<Span<'static>> {
    // With fills the row's wash says added or removed, so the words keep their own colours; without, the words carry
    // it (red removed, green added with no colours to show).
    let fills = crate::theme::fills();
    let base = match line.kind {
        Kind::Deletion if !fills => failed(),
        Kind::Addition
            if !fills && pieces.is_none_or(|p| p.iter().all(|(t, _)| *t == Token::Plain)) =>
        {
            passed()
        }
        Kind::Revealed | Kind::Meta => dim(),
        _ => Style::default(),
    };
    let coloured = line.kind != Kind::Deletion && line.kind != Kind::Meta;
    let owned;
    let pieces: &[(Token, String)] = match pieces {
        Some(p) if coloured => p,
        _ => {
            owned = vec![(Token::Plain, line.text.clone())];
            &owned
        }
    };
    let mut out = vec![];
    let mut at = 0usize;
    for (token, text) in pieces {
        let style = if *token == Token::Plain {
            base
        } else {
            base.patch(crate::theme::code(*token))
        };
        // Split this piece where a changed range starts or ends.
        let end = at + text.len();
        let mut cut = vec![at, end];
        for r in &line.changed {
            for p in [r.start, r.end] {
                if p > at && p < end && text.is_char_boundary(p - at) {
                    cut.push(p);
                }
            }
        }
        cut.sort_unstable();
        cut.dedup();
        for pair in cut.windows(2) {
            let (a, b) = (pair[0], pair[1]);
            let changed = line.changed.iter().any(|r| r.start <= a && b <= r.end);
            // A changed word: reversed; with fills (the row's wash already says added or removed), bold and
            // underlined in its own colour.
            let s = match (changed, fills) {
                (false, _) => style,
                (true, true) => style.add_modifier(Modifier::BOLD | Modifier::UNDERLINED),
                (true, false) => style.add_modifier(Modifier::REVERSED),
            };
            out.push(Span::styled(text[a - at..b - at].to_string(), s));
        }
        at = end;
    }
    out
}

pub(super) fn sign_of(kind: Kind) -> (&'static str, Style) {
    match kind {
        Kind::Addition => ("+", passed()),
        Kind::Deletion => ("−", failed()),
        _ => (" ", dim()),
    }
}

pub(super) fn num(n: Option<i64>) -> String {
    n.map(|n| format!("{n:>4}"))
        .unwrap_or_else(|| "    ".into())
}

/// Unified: old and new numbers (one column when narrow), the sign, the code.
pub(super) fn code_spans(
    line: &review::CodeLine,
    pieces: Option<&Vec<(Token, String)>>,
    both: bool,
) -> Vec<Span<'static>> {
    let (sign, sign_style) = sign_of(line.kind);
    let numbers = if both {
        format!("{} {} ", num(line.old), num(line.new))
    } else {
        format!("{} ", num(line.new.or(line.old)))
    };
    let mut spans = vec![
        Span::styled(numbers, dim()),
        Span::styled(format!("{sign} "), sign_style),
    ];
    spans.extend(text_spans(line, pieces));
    spans
}

/// Side by side: one side's number, sign and code (a context line shows on both sides).
pub(super) fn half_spans(
    line: &review::CodeLine,
    pieces: Option<&Vec<(Token, String)>>,
    old: bool,
) -> Vec<Span<'static>> {
    let (sign, sign_style) = sign_of(line.kind);
    let n = if old { line.old } else { line.new };
    let mut spans = vec![
        Span::styled(format!("{} ", num(n)), dim()),
        Span::styled(format!("{sign} "), sign_style),
    ];
    spans.extend(text_spans(line, pieces));
    spans
}
