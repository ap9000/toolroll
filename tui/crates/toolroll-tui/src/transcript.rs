//! A run's live records as the Live tab's cards: the agent's words, each step with how it ended, and its subagents
//! nested under the step that started them. Display only: the records are the engine's sanitised copy, cleaned again
//! here before they reach the terminal.
use crate::app::Transcript;
use crate::text::{clean, wrap};
use crate::theme::{dim, failed, ink, marks, passed, running};
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use std::collections::HashMap;
use toolroll_api::LiveRecord;

pub fn verb(kind: &str) -> &'static str {
    match kind {
        "edit" => "Edited",
        "command" => "Ran",
        "read" => "Read",
        "search" => "Searched",
        "lookup" => "Looked up",
        "plan" => "Planned",
        "delegate" => "Asked a helper:",
        "tool" => "Used",
        _ => "Did",
    }
}

/// A step's own words: a search of the web says so, whatever kind it came as.
pub fn step_verb(kind: &str, web_search: Option<bool>) -> &'static str {
    if web_search == Some(true) {
        "Searched the web for"
    } else {
        verb(kind)
    }
}

struct Done<'a> {
    ok: Option<bool>,
    out: Option<&'a Vec<String>>,
}

/// Push `text` wrapped to `width`, each line after `prefix` (the first line after `first`).
fn push_wrapped(
    out: &mut Vec<Line<'static>>,
    prefix: &str,
    first: Vec<Span<'static>>,
    text: &str,
    style: Style,
    width: usize,
    tail: Vec<Span<'static>>,
) {
    let lead: usize = first
        .iter()
        .map(|s| crate::text::width(&s.content))
        .sum::<usize>()
        + crate::text::width(prefix);
    let lines = wrap(&clean(text), width.saturating_sub(lead).max(8));
    let n = lines.len();
    for (i, line) in lines.into_iter().enumerate() {
        let mut spans = vec![Span::styled(prefix.to_string(), dim())];
        if i == 0 {
            spans.extend(first.clone());
        } else {
            spans.push(Span::raw(" ".repeat(lead - crate::text::width(prefix))));
        }
        spans.push(Span::styled(line, style));
        if i + 1 == n {
            spans.extend(tail.clone());
        }
        out.push(Line::from(spans));
    }
}

pub(crate) fn author(record: &LiveRecord) -> &'static str {
    match record {
        LiveRecord::Reviewer { .. } => "Reviewer · ",
        LiveRecord::Progress { .. } => "Toolroll · ",
        _ => "",
    }
}

/// `ended`: the stream these records are of has ended, so a step with no answer isn't running (it shows no mark).
#[allow(clippy::too_many_arguments)]
fn record_lines(
    out: &mut Vec<Line<'static>>,
    records: &[&LiveRecord],
    done: &HashMap<(Option<i64>, String), Done>,
    prefix: &str,
    width: usize,
    children: &HashMap<String, Vec<i64>>,
    subs: &HashMap<i64, Vec<&LiveRecord>>,
    ended: bool,
) {
    for r in records {
        match r {
            LiveRecord::Say { t, .. }
            | LiveRecord::Reviewer { t, .. }
            | LiveRecord::Progress { t, .. } => {
                for text in t {
                    push_wrapped(
                        out,
                        prefix,
                        vec![Span::raw("  ")],
                        &format!("{}{text}", author(r)),
                        Style::default(),
                        width,
                        vec![],
                    );
                }
            }
            LiveRecord::Step {
                id,
                kind,
                target,
                web_search,
                s,
                ..
            } => {
                // A helper's step with no answer of its own reads as its helpers' end.
                let helpers_ended = children.get(id).map(|streams| {
                    streams
                        .iter()
                        .map(|st| stream_end(subs, *st))
                        .collect::<Vec<_>>()
                });
                let answered = done.get(&(*s, id.clone()));
                let state = answered.map(|d| d.ok).or_else(|| match &helpers_ended {
                    Some(ends) if !ends.is_empty() && ends.iter().all(|e| e.is_some()) => {
                        Some(if ends.contains(&Some(Some(false))) {
                            Some(false)
                        } else {
                            Some(true)
                        })
                    }
                    _ => None,
                });
                let (mark, mark_style) = match state {
                    None if ended => (marks().ended, dim()),
                    None => (marks().running, running()),
                    Some(Some(false)) => (marks().failed, failed()),
                    Some(_) => (marks().passed, passed()),
                };
                let mut tail = vec![];
                if let Some(first) = answered.and_then(|d| d.out).and_then(|o| o.first()) {
                    tail.push(Span::styled(format!("  {}", clean(first)), dim()));
                }
                let what = match target.as_deref() {
                    None if *web_search == Some(true) => "Searched the web".to_string(),
                    said => format!("{} {}", step_verb(kind, *web_search), said.unwrap_or("")),
                };
                push_wrapped(
                    out,
                    prefix,
                    vec![Span::styled(format!("{mark} "), mark_style)],
                    what.trim_end(),
                    Style::default(),
                    width,
                    tail,
                );
                // Its helpers, nested under it.
                for stream in children.get(id).into_iter().flatten() {
                    sub_lines(
                        out,
                        *stream,
                        subs,
                        done,
                        &format!("{prefix}  "),
                        width,
                        ended,
                    );
                }
            }
            LiveRecord::Cut { .. } => out.push(Line::from(Span::styled(
                format!("{prefix}  … earlier output was cut"),
                dim(),
            ))),
            LiveRecord::Cap { .. } => out.push(Line::from(Span::styled(
                format!("{prefix}  Output limit reached. The rest is in the browser (w)."),
                dim(),
            ))),
            LiveRecord::Over {} => out.push(Line::from(Span::styled(
                format!("{prefix}  The output ended."),
                dim(),
            ))),
            LiveRecord::Start { s: None, .. } => out.push(Line::from(Span::styled(
                format!("{prefix}  Started."),
                dim(),
            ))),
            _ => {}
        }
    }
}

/// How a helper's stream ended: None while it runs, Some(ok) once its end record arrived.
fn stream_end(subs: &HashMap<i64, Vec<&LiveRecord>>, stream: i64) -> Option<Option<bool>> {
    subs.get(&stream)?.iter().find_map(|r| match r {
        LiveRecord::End { ok, .. } => Some(*ok),
        _ => None,
    })
}

fn sub_lines(
    out: &mut Vec<Line<'static>>,
    stream: i64,
    subs: &HashMap<i64, Vec<&LiveRecord>>,
    done: &HashMap<(Option<i64>, String), Done>,
    prefix: &str,
    width: usize,
    run_ended: bool,
) {
    let records = subs.get(&stream).cloned().unwrap_or_default();
    let desc = records.iter().find_map(|r| match r {
        LiveRecord::Child { desc, .. } => desc.clone(),
        _ => None,
    });
    out.push(Line::from(vec![
        Span::styled(format!("{prefix}┌ "), dim()),
        Span::styled(
            format!("Helper: {}", clean(desc.as_deref().unwrap_or("working"))),
            ink(),
        ),
    ]));
    let body: Vec<&LiveRecord> = records
        .iter()
        .copied()
        .filter(|r| !matches!(r, LiveRecord::Child { .. } | LiveRecord::End { .. }))
        .collect();
    let end = stream_end(subs, stream);
    record_lines(
        out,
        &body,
        done,
        &format!("{prefix}│"),
        width,
        &HashMap::new(),
        &HashMap::new(),
        run_ended || end.is_some(),
    );
    match end {
        Some(Some(false)) => out.push(Line::from(vec![
            Span::styled(format!("{prefix}└ "), dim()),
            Span::styled(format!("{} Helper failed", marks().failed), failed()),
        ])),
        Some(_) => out.push(Line::from(Span::styled(
            format!("{prefix}└ Helper finished"),
            dim(),
        ))),
        None => out.push(Line::from(vec![
            Span::styled(format!("{prefix}└ "), dim()),
            Span::styled(format!("{} Helper working", marks().running), running()),
        ])),
    }
}

/// The transcript's lines at this width.
/// The transcript's lines at this width, from main record `from` on (the Live tab lays out only the tail it shows
/// while it follows the newest; a step's answer always comes after it, so the tail holds every answer it needs).
pub fn lines(t: &Transcript, width: usize, from: usize) -> Vec<Line<'static>> {
    layout_lines(t, width, from, None).0
}

/// Fold-aware transcript layout for the Live tab when Living Overview is active: completed `"Worked · N steps"`
/// tool groups start collapsed as clickable `"▸ Worked · N steps"` rows and expand on click (`expanded_folds`).
/// Returns `(lines, fold_toggles)` where each toggle is `(line_index, fold_id)`.
pub fn lines_folded(
    t: &Transcript,
    width: usize,
    from: usize,
    expanded_folds: &std::collections::HashSet<usize>,
) -> (Vec<Line<'static>>, Vec<(usize, usize)>) {
    layout_lines(t, width, from, Some(expanded_folds))
}

fn layout_lines(
    t: &Transcript,
    width: usize,
    from: usize,
    expanded_folds: Option<&std::collections::HashSet<usize>>,
) -> (Vec<Line<'static>>, Vec<(usize, usize)>) {
    let tail = &t.main[from.min(t.main.len())..];
    let mut done: HashMap<(Option<i64>, String), Done> = HashMap::new();
    for r in tail.iter().chain(t.sub.iter()) {
        if let LiveRecord::Done { id, ok, out, s, .. } = r {
            done.insert(
                (*s, id.clone()),
                Done {
                    ok: *ok,
                    out: out.as_ref(),
                },
            );
        }
    }
    let mut subs: HashMap<i64, Vec<&LiveRecord>> = HashMap::new();
    let mut children: HashMap<String, Vec<i64>> = HashMap::new();
    let mut orphans: Vec<i64> = vec![];
    for r in &t.sub {
        if let Some(s) = r.stream() {
            subs.entry(s).or_default().push(r);
        }
        if let LiveRecord::Child { s, parent, .. } = r {
            let step_in = |records: &[LiveRecord]| {
                parent.as_ref().is_some_and(|p| {
                    records
                        .iter()
                        .any(|m| matches!(m, LiveRecord::Step { id, .. } if id == p))
                })
            };
            // Nested under its step when the step is shown; above the tail when its step is; else after the rest.
            if step_in(tail) {
                children
                    .entry(parent.clone().unwrap())
                    .or_default()
                    .push(*s);
            } else if !step_in(&t.main) {
                orphans.push(*s);
            }
        }
    }
    let main: Vec<&LiveRecord> = tail.iter().filter(|r| r.stream().is_none()).collect();
    let mut out = vec![];
    let mut fold_toggles: Vec<(usize, usize)> = vec![];
    let mut fold_id = 0usize;
    // The agent's words as paragraphs; the steps between them grouped into one raised card, "Worked · 3 steps".
    let inner = width.saturating_sub(4).max(8);
    let mut group: Vec<Line<'static>> = vec![];
    let mut steps = 0usize;
    let mut working = false;
    let flush = |out: &mut Vec<Line<'static>>,
                 fold_toggles: &mut Vec<(usize, usize)>,
                 fold_id: &mut usize,
                 group: &mut Vec<Line<'static>>,
                 steps: &mut usize,
                 working: &mut bool| {
        if group.is_empty() {
            return;
        }
        let step_word = if *steps == 1 { "step" } else { "steps" };
        match expanded_folds {
            None => {
                let head = format!(
                    "{} · {} {step_word}",
                    if *working { "Working" } else { "Worked" },
                    steps
                );
                card(out, head, std::mem::take(group), width);
            }
            Some(expanded) if !*working => {
                let id = *fold_id;
                *fold_id += 1;
                if expanded.contains(&id) {
                    let head = format!("▾ Worked · {} {step_word}", steps);
                    let fills = crate::theme::fills() && width < crate::view::EXPORT_WIDTH;
                    let header_row = out.len() + usize::from(fills);
                    fold_toggles.push((header_row, id));
                    card(out, head, std::mem::take(group), width);
                } else {
                    let head = format!("▸ Worked · {} {step_word}", steps);
                    let row = out.len();
                    fold_toggles.push((row, id));
                    collapsed_card(out, head, width);
                    group.clear();
                }
            }
            Some(_) => {
                let head = format!("Working · {} {step_word}", steps);
                card(out, head, std::mem::take(group), width);
            }
        }
        *steps = 0;
        *working = false;
    };
    for r in main {
        match r {
            // What the person said: marked as theirs, never as the agent's words.
            LiveRecord::You { t: said, .. } => {
                flush(
                    &mut out,
                    &mut fold_toggles,
                    &mut fold_id,
                    &mut group,
                    &mut steps,
                    &mut working,
                );
                out.push(Line::from(Span::styled(
                    "You",
                    ink().add_modifier(ratatui::style::Modifier::BOLD),
                )));
                for text in said {
                    for l in wrap(&clean(text), width.saturating_sub(2).max(8)) {
                        out.push(Line::from(Span::styled(format!("  {l}"), ink())));
                    }
                }
                out.push(Line::raw(""));
            }
            LiveRecord::Say { t: said, .. }
            | LiveRecord::Reviewer { t: said, .. }
            | LiveRecord::Progress { t: said, .. } => {
                flush(
                    &mut out,
                    &mut fold_toggles,
                    &mut fold_id,
                    &mut group,
                    &mut steps,
                    &mut working,
                );
                for text in said {
                    for l in wrap(&format!("{}{}", author(r), clean(text)), width.max(8)) {
                        out.push(Line::raw(l));
                    }
                    out.push(Line::raw(""));
                }
            }
            LiveRecord::Step { id, s, .. } => {
                steps += 1;
                // Still going: no answer yet, and (for a helper's step) a helper not yet ended.
                let helpers_running = children.get(id).is_some_and(|streams| {
                    streams.iter().any(|st| stream_end(&subs, *st).is_none())
                });
                let unanswered = !done.contains_key(&(*s, id.clone()))
                    && (!children.contains_key(id) || helpers_running);
                if t.live && unanswered {
                    working = true;
                }
                record_lines(
                    &mut group,
                    &[r],
                    &done,
                    "",
                    inner,
                    &children,
                    &subs,
                    !t.live,
                );
            }
            _ => {
                let mut said = vec![];
                record_lines(&mut said, &[r], &done, "", width, &children, &subs, !t.live);
                if said.is_empty() {
                    continue;
                }
                flush(
                    &mut out,
                    &mut fold_toggles,
                    &mut fold_id,
                    &mut group,
                    &mut steps,
                    &mut working,
                );
                out.extend(said);
            }
        }
    }
    flush(
        &mut out,
        &mut fold_toggles,
        &mut fold_id,
        &mut group,
        &mut steps,
        &mut working,
    );
    for s in orphans {
        sub_lines(&mut out, s, &subs, &done, "", width, !t.live);
    }
    (out, fold_toggles)
}

/// A collapsed `"▸ Worked · N steps"` fold row on a raised band (clickable to expand).
fn collapsed_card(out: &mut Vec<Line<'static>>, head: String, width: usize) {
    let fills = crate::theme::fills() && width < crate::view::EXPORT_WIDTH;
    let l = Line::from(vec![
        Span::raw("  "),
        Span::styled(head, dim().add_modifier(ratatui::style::Modifier::BOLD)),
    ]);
    if fills {
        out.push(crate::sheet::band(l, width, crate::theme::raised()));
    } else {
        out.push(l);
    }
    out.push(Line::raw(""));
}

/// A card of steps: its head, then its lines two columns in, on a raised block a row taller than its words (without
/// fills: the head, the lines indented, and a blank line after).
fn card(out: &mut Vec<Line<'static>>, head: String, lines: Vec<Line<'static>>, width: usize) {
    // Laid out whole (an export): no raised block, so nothing is padded out to the width.
    let fills = crate::theme::fills() && width < crate::view::EXPORT_WIDTH;
    let raised = crate::theme::raised();
    let pad = |l: Line<'static>| -> Line<'static> {
        let mut spans = vec![Span::raw("  ")];
        spans.extend(l.spans);
        let l = Line::from(spans);
        if fills {
            crate::sheet::band(l, width, raised)
        } else {
            l
        }
    };
    if fills {
        out.push(pad(Line::raw("")));
    }
    out.push(pad(Line::from(Span::styled(
        head,
        dim().add_modifier(ratatui::style::Modifier::BOLD),
    ))));
    for l in lines {
        out.push(pad(l));
    }
    if fills {
        out.push(pad(Line::raw("")));
    }
    out.push(Line::raw(""));
}
