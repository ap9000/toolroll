use super::*;

/// The narrowest list drawn beside a panel.
pub const LIST_MIN: u16 = 24;

/// The widest list this body width gives beside a panel: under half of it, and room left for the panel.
pub fn list_width_max(body_width: u16) -> u16 {
    (body_width * 45 / 100)
        .min(body_width.saturating_sub(28))
        .max(LIST_MIN)
}

/// The list's width as drawn for the width asked (`split`) in a body this wide.
pub fn list_width_drawn(split: u16, body_width: u16) -> u16 {
    split
        .min(body_width * 45 / 100)
        .max(LIST_MIN)
        .min(body_width.saturating_sub(28))
}

/// Below this many columns the screen is one column: the focused panel alone (the list hidden, splits set aside).
pub const NARROW_WIDTH: u16 = 64;
/// The list as a slim rail: its status marks and the needs-you count.
pub const RAIL_WIDTH: u16 = 6;

/// The list as a slim rail: the needs-you count on top, then each task's status mark in the list's order (the
/// selected one lit, an unread one marked). Clicking a mark selects its task.
pub(crate) fn draw_rail(f: &mut Frame, app: &mut App, area: Rect) {
    app.areas.list = area;
    app.areas.rows.clear();
    let mut lines: Vec<Line<'static>> = vec![];
    let count = app.needs_count.max(0);
    lines.push(Line::from(if count > 0 {
        sheet::chip(&count.to_string())
    } else {
        Span::styled("0", dim())
    }));
    lines.push(Line::raw(""));
    for (i, item) in app.items.iter().enumerate() {
        if lines.len() >= area.height as usize {
            break;
        }
        let (mark, style, _) = look_of(item);
        let unread = if app.unread.contains(&item.id) {
            "•"
        } else {
            " "
        };
        let l = Line::from(vec![
            Span::styled(mark.to_string(), style),
            Span::styled(unread.to_string(), ink()),
        ]);
        app.areas.rows.push((area.y + lines.len() as u16, Some(i)));
        lines.push(if i == app.selected {
            sheet::band(l, area.width as usize, selected())
        } else {
            l
        });
    }
    f.render_widget(Paragraph::new(lines), area);
}

/// The top bar's items, each with its place in the keep order when the bar is short of room (highest kept first). The
/// same items and the same order on every screen (the list, a task, narrow or wide), so what a screen shows depends
/// only on the room, never on which screen it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum TopItem {
    /// Dropped first.
    Working,
    Unread,
    Cost,
    Project,
    /// What is set aside: ZOOM, NARROW, RAIL, LIST HIDDEN.
    Marks,
    /// Never dropped (with "Toolroll").
    Needs,
}

/// The top bar, on the ground: Toolroll, the project and the cost line on the left; what's working, what's set aside,
/// unread tasks and what needs you on the right. Short of room, items are kept in TopItem's order, the same everywhere.
pub(crate) fn draw_top(f: &mut Frame, app: &mut App, area: Rect) {
    app.areas.needs_chip = Rect::default();
    let needs = if !app.loaded {
        Span::styled("Reading…", dim())
    } else if app.needs_count == 0 {
        Span::styled("Nothing needs you", dim())
    } else if app.needs_count == 1 {
        sheet::chip("1 needs you")
    } else {
        sheet::chip(&format!("{} need you", app.needs_count))
    };
    let needs_w = width(&needs.content) as u16;
    let working = app
        .all_items
        .iter()
        .filter(|i| i.section == Section::Working && !i.paused)
        .count();
    // (item, spans, on the right)
    let mut items: Vec<(TopItem, Vec<Span<'static>>, bool)> = vec![];
    if let Some(badge) = &app.remote_badge {
        let label = fit(badge, 36);
        items.push((
            TopItem::Marks,
            vec![sheet::badge(&label, crate::theme::Role::Running)],
            false,
        ));
    }
    if !app.project_name.is_empty() {
        let name = fit(&app.project_name, 32);
        items.push((
            TopItem::Project,
            vec![if crate::theme::fills() {
                Span::styled(format!(" {name} "), ink().patch(crate::theme::fill()))
            } else {
                Span::styled(format!("· {name}"), Style::default())
            }],
            false,
        ));
    }
    // The cost line: "$1.84 today · plan 62%" (show-costs = false hides it).
    if let Some(c) = cost_line(app) {
        items.push((TopItem::Cost, vec![Span::styled(c, dim())], false));
    }
    if working > 0 && app.loaded {
        items.push((
            TopItem::Working,
            vec![sheet::badge(
                &format!("{} {working} working", marks().running),
                crate::theme::Role::Running,
            )],
            true,
        ));
    }
    // Keep mode flags neutral so the yellow Needs you count stands out.
    let narrow = f.area().width < NARROW_WIDTH;
    let mut marks_on: Vec<Span<'static>> = vec![];
    let mut mark = |m: &str| {
        if !marks_on.is_empty() {
            marks_on.push(Span::raw("  "));
        }
        marks_on.push(sheet::badge(m, crate::theme::Role::Fill));
    };
    if app.zoom {
        mark("ZOOM");
    }
    if narrow {
        mark("NARROW");
    } else if !app.zoom {
        match app.list_state {
            crate::viewstate::ListState::Rail => mark("RAIL"),
            crate::viewstate::ListState::Hidden => mark("LIST HIDDEN"),
            crate::viewstate::ListState::Full => {}
        }
    }
    if !marks_on.is_empty() {
        items.push((TopItem::Marks, marks_on, true));
    }
    if !app.unread.is_empty() && app.loaded {
        items.push((
            TopItem::Unread,
            vec![Span::styled(format!("{} unread", app.unread.len()), ink())],
            true,
        ));
    }
    items.push((TopItem::Needs, vec![needs], true));
    // Short of room: items are kept highest first (TopItem's order), each only if it still fits, so the lowest go
    // first, and one that fits after a wider one is left out is still shown. " Toolroll", two cells between items.
    let mut room = (area.width as usize).saturating_sub(1 + width("Toolroll") + 1);
    let mut order: Vec<usize> = (0..items.len()).collect();
    order.sort_by_key(|i| std::cmp::Reverse(items[*i].0));
    let mut keep = vec![false; items.len()];
    for i in order {
        let need = sheet::spans_width(&items[i].1) + 2;
        if items[i].0 == TopItem::Needs || need <= room {
            room = room.saturating_sub(need);
            keep[i] = true;
        }
    }
    let items: Vec<_> = items
        .into_iter()
        .zip(keep)
        .filter(|(_, k)| *k)
        .map(|(item, _)| item)
        .collect();
    let mut left = vec![Span::raw(" "), Span::styled("Toolroll", ink())];
    let mut right: Vec<Span<'static>> = vec![];
    for (_, spans, on_right) in items {
        if on_right {
            if !right.is_empty() {
                right.push(Span::raw("  "));
            }
            right.extend(spans);
        } else {
            left.push(Span::raw("  "));
            left.extend(spans);
        }
    }
    let right_w = sheet::spans_width(&right) as u16;
    f.render_widget(Paragraph::new(Line::from(left)), area);
    let r = Rect {
        x: area.right().saturating_sub(right_w + 1),
        width: right_w.min(area.width),
        ..area
    };
    if app.loaded && app.needs_count > 0 && needs_w <= r.width {
        app.areas.needs_chip = Rect {
            x: r.right().saturating_sub(needs_w),
            y: r.y,
            width: needs_w,
            height: 1,
        };
    }
    f.render_widget(Paragraph::new(Line::from(right)), r);
}

/// "$1.84 today · plan 62%": what the console says today's work cost and how full the plan is (None: costs hidden,
/// or the console doesn't say).
pub fn cost_line(app: &App) -> Option<String> {
    if !app.prefs.settings.show_costs {
        return None;
    }
    let spend = app.spend.as_ref()?;
    let label = if spend.estimated == Some(true) {
        "Estimated "
    } else {
        ""
    };
    let amount = if spend.today_usd > 0.0 && spend.today_usd < 0.01 {
        "<$0.01".to_owned()
    } else {
        format!("${:.2}", spend.today_usd.max(0.0))
    };
    let mut out = format!("{label}{amount} today");
    if let Some(p) = spend.plan_percent {
        out.push_str(&format!(" · plan {}%", p.clamp(0, 100)));
    }
    Some(out)
}

pub(crate) fn draw_list(f: &mut Frame, app: &mut App, area: Rect) {
    app.areas.list = area;
    app.areas.rows.clear();
    let w = area.width as usize;
    // Pinned header rows (Work N, Central Lead chat, live filter/showing bar) stay fixed above the scrollable task list
    // so scrolling a long queue never hides Lead Chat or the active filter.
    let mut pinned: Vec<Line<'static>> = vec![];
    // The sheet's head: "Work 5" (bold ink when List holds focus, muted when Detail holds focus).
    let list_focused = app.effective_focus() == Focus::List;
    if area.height >= 6 {
        pinned.push(Line::from(vec![
            Span::styled("Work ", if list_focused { ink() } else { dim() }),
            sheet::count(app.items.len(), false),
        ]));
        pinned.push(Line::raw(""));
    }
    // Pinned Central Lead chat row at the top of the Work rail (once loaded or opened).
    let mut lead_line_index: Option<usize> = None;
    if app.chat.loaded || app.chat_visible() {
        lead_line_index = Some(pinned.len());
        let lead_active = app.chat_focused();
        let name = app.chat.lead_name();
        let pending = app.chat.pending_proposals();
        let busy = app.chat.is_busy();
        let mark_span = if busy {
            Span::styled(format!("{} ", live_mark(app)), running())
        } else {
            Span::styled("◆ ", if lead_active { selected() } else { ink() })
        };
        let label = format!("{name} · central chat");
        let badge = if pending > 0 {
            Some(sheet::chip(&format!("{pending}")))
        } else if busy {
            Some(sheet::badge("Live", crate::theme::Role::Running))
        } else {
            None
        };
        let badge_w = badge.as_ref().map(|b| width(&b.content) + 1).unwrap_or(2);
        let text_w = w.saturating_sub(2 + badge_w);
        let shown = fit(&label, text_w);
        let pad = text_w.saturating_sub(width(&shown));
        let row_style = if lead_active {
            selected()
        } else {
            ink().add_modifier(Modifier::BOLD)
        };
        let mut spans = vec![
            mark_span,
            Span::styled(shown, row_style),
            Span::styled(
                " ".repeat(pad + 1),
                if lead_active { selected() } else { dim() },
            ),
        ];
        if let Some(b) = badge {
            spans.push(b);
        } else {
            spans.push(Span::styled(
                "C",
                if lead_active { selected() } else { dim() },
            ));
        }
        pinned.push(Line::from(spans));
        pinned.push(Line::raw(""));
    }
    // Live `/` list filter, shown inline at the top of the list.
    if let Mode::ListFilter(q) = &app.mode {
        let shown = fit(&clean(q), w.saturating_sub(4));
        pinned.push(
            Line::from(vec![
                Span::styled("/ ", ink()),
                Span::raw(shown),
                Span::styled("▏", ink()),
            ])
            .style(crate::theme::field()),
        );
        pinned.push(Line::raw(""));
    } else if !app.list_query.is_empty() {
        pinned.push(Line::from(vec![
            Span::styled("Filter: ", dim()),
            Span::styled(fit(&clean(&app.list_query), w.saturating_sub(8)), ink()),
        ]));
        pinned.push(Line::raw(""));
    }
    // The filter in use, said once at the top (the palette changes it).
    if let Some(words) = app.filter.words() {
        pinned.push(Line::from(vec![
            Span::styled("Showing: ", dim()),
            Span::styled(fit(&words, w.saturating_sub(9)), ink()),
        ]));
        pinned.push(Line::raw(""));
    }
    let mut lines: Vec<(Line<'static>, Option<usize>)> = vec![];
    if app.loaded && app.items.is_empty() {
        let words = if app.all_items.is_empty() {
            "Nothing yet."
        } else if !app.list_query.is_empty() {
            "No matching tasks. Esc clears filter."
        } else {
            "Nothing here. : changes the filter."
        };
        lines.push((Line::from(Span::styled(words, dim())), None));
    }
    // Hide the repeated project name on rows when every listed task belongs to the top bar's active project.
    let single_project = !app.project_name.is_empty()
        && !app.items.is_empty()
        && app
            .items
            .iter()
            .all(|i| i.project.as_deref().map(clean).as_deref() == Some(app.project_name.as_str()));
    let cols = columns(app);
    let comfortable = app.prefs.settings.density == Density::Comfortable;
    // Each row is a card of two lines (three when comfortable); a blank line between cards when they all fit.
    let per = if comfortable { 3 } else { 2 };
    let sections = {
        let mut v: Vec<Section> = app.items.iter().map(|i| i.section).collect();
        v.dedup();
        v.len()
    };
    let spaced = pinned.len() + lines.len() + sections * 3 + app.items.len() * (per + 1)
        <= area.height as usize;
    let mut last: Option<Section> = None;
    for (index, item) in app.items.iter().enumerate() {
        if last != Some(item.section) {
            if last.is_some() {
                lines.push((Line::raw(""), None));
            }
            let count = app
                .items
                .iter()
                .filter(|i| i.section == item.section)
                .count();
            let needs = item.section == Section::NeedsYou;
            let label_style = if needs { needs_you() } else { ink() };
            lines.push((
                Line::from(vec![
                    Span::styled(item.section.label().to_string(), label_style),
                    sheet::count(count, needs),
                ]),
                None,
            ));
            if spaced {
                lines.push((Line::raw(""), None));
            }
            last = Some(item.section);
        } else if spaced {
            lines.push((Line::raw(""), None));
        }
        let here = index == app.selected;
        for l in card_lines(app, item, here, w, &cols, comfortable, single_project) {
            lines.push((l, Some(index)));
        }
    }
    // Render pinned header first, then keep the selected row in view inside the remaining height.
    let h = area.height as usize;
    let pinned_n = pinned.len().min(h);
    let avail = h.saturating_sub(pinned_n);
    let at = lines
        .iter()
        .rposition(|(_, i)| *i == Some(app.selected))
        .unwrap_or(0);
    let top = (at + 1).saturating_sub(avail);
    let clipped_below = top + avail < lines.len();
    let take_n = if clipped_below && avail >= 2 {
        avail - 1
    } else {
        avail
    };
    let mut shown: Vec<Line<'static>> = Vec::with_capacity(h);
    for (row, line_item) in pinned.into_iter().take(pinned_n).enumerate() {
        app.areas.rows.push((area.y + row as u16, None));
        shown.push(line_item);
    }
    if let Some(li) = lead_line_index {
        if li < pinned_n {
            app.areas.lead_row = Rect {
                x: area.x,
                y: area.y + li as u16,
                width: area.width,
                height: 1,
            };
        }
    }
    for (offset_row, (l, index)) in lines.iter().skip(top).take(take_n).enumerate() {
        let row = pinned_n + offset_row;
        app.areas.rows.push((area.y + row as u16, *index));
        shown.push(l.clone());
    }
    if clipped_below && avail >= 2 {
        // Count how many tasks sit entirely below the visible window so nothing is silently hidden.
        let last_shown = lines
            .iter()
            .skip(top)
            .take(take_n)
            .filter_map(|(_, i)| *i)
            .max();
        let more_tasks = match last_shown {
            Some(idx) => app.items.len().saturating_sub(idx + 1),
            None => app.items.len(),
        };
        let label = if more_tasks > 0 {
            format!("↓ {more_tasks} more · j/k scroll")
        } else {
            "↓ more below · j/k scroll".to_string()
        };
        app.areas
            .rows
            .push((area.y + (pinned_n + take_n) as u16, None));
        shown.push(Line::from(Span::styled(fit(&label, w), dim())));
    }
    f.render_widget(Paragraph::new(shown), area);
}

/// A row's mark, its colour and its badge's role (None: the needs-you chip), by section and, for Recent, by how it
/// ended (failed in red, done in green, anything else quiet).
pub fn look_of(item: &Item) -> (&'static str, Style, Option<crate::theme::Role>) {
    use crate::theme::Role;
    let m = marks();
    match item.section {
        Section::NeedsYou => (m.needs, needs_you(), None),
        Section::Working if item.paused => (m.paused, dim(), Some(Role::Fill)),
        Section::Working => (m.running, running(), Some(Role::Running)),
        Section::UpNext => (m.todo, dim(), Some(Role::Fill)),
        Section::Recent if item.tone == "problem" => (m.failed, failed(), Some(Role::Failed)),
        Section::Recent if item.tone == "done" => (m.passed, passed(), Some(Role::Passed)),
        Section::Recent => (m.skipped, dim(), Some(Role::Fill)),
    }
}

/// A row as a card: its mark and title with any columns and its badge on the right, then the project and age (and,
/// comfortable, what it is doing). The selected card is filled across.
pub(super) fn card_lines(
    app: &App,
    item: &Item,
    here: bool,
    w: usize,
    cols: &[(Column, usize)],
    comfortable: bool,
    single_project: bool,
) -> Vec<Line<'static>> {
    let (mark, mark_style, role) = look_of(item);
    // The step column is the badge; the others sit before it.
    let step = cols.iter().any(|(c, _)| *c == Column::Step);
    let others: Vec<(Column, usize)> = cols
        .iter()
        .copied()
        .filter(|(c, _)| *c != Column::Step)
        .collect();
    let badge = step.then(|| {
        // Room for a word like "Retrying in 2 min" whole.
        let word = fit(&item.word, 18);
        match role {
            None => sheet::chip(&word),
            Some(r) => sheet::badge(&word, r),
        }
    });
    let badge_w = badge.as_ref().map(|b| width(&b.content)).unwrap_or(0);
    // Columns that leave the title too little room are left off, from the right.
    let mut right = cells(app, item, &others).trim_start().to_string();
    while !right.is_empty() && w.saturating_sub(width(&right) + badge_w + 5) < 10 {
        right = match right.rfind("  ") {
            Some(i) => right[..i].trim_end().to_string(),
            None => String::new(),
        };
    }
    // Unread (it changed while you weren't on it): its mark, a space, a dot and a space before the title, in ink.
    let unread = app.unread.contains(&item.id);
    let dot_w = if unread { 2 } else { 0 };
    let right_w = width(&right) + if right.is_empty() { 0 } else { 2 };
    let room = w.saturating_sub(right_w + badge_w + 3 + dot_w);
    let title = fit(&item.title, room);
    let gap = w.saturating_sub(2 + dot_w + width(&title) + right_w + badge_w);
    let title_style = if item.section == Section::NeedsYou || here || unread {
        ink().add_modifier(Modifier::BOLD)
    } else {
        Style::default()
    };
    let mut first = vec![
        Span::styled(mark.to_string(), mark_style),
        Span::styled(if unread { " • " } else { " " }, ink()),
        Span::styled(title, title_style),
        Span::raw(" ".repeat(gap)),
    ];
    if !right.is_empty() {
        first.push(Span::styled(format!("{right}  "), dim()));
    }
    if let Some(b) = badge {
        first.push(b);
    }
    let mut meta: Vec<String> = vec![];
    if !single_project {
        if let Some(p) = item.project.as_deref().filter(|p| !p.is_empty()) {
            meta.push(clean(p));
        }
    }
    if !item.age.is_empty() {
        meta.push(item.age.clone());
    }
    // Complete work whose check since acceptance holds it back says so (only a failure is said as one).
    if let Some(words) = item.check.as_deref().and_then(after_check_words) {
        meta.insert(0, words.to_string());
    }
    // Complete work already on its branch says where it landed, first ("landed on main (abc1234)").
    if let Some(landed) = item.landed.as_deref().filter(|l| !l.is_empty()) {
        meta.insert(0, lower_first(landed));
    }
    if meta.is_empty() {
        meta.push(item.detail.clone());
    }
    let mut out = vec![
        Line::from(first),
        Line::from(Span::styled(
            format!("  {}", fit(&meta.join(" · "), w.saturating_sub(2))),
            dim(),
        )),
    ];
    if let Some(line) = &item.file_overlap {
        for piece in wrap(line, w.saturating_sub(2).max(10)) {
            out.push(Line::from(Span::styled(format!("  {piece}"), dim())));
        }
    }
    // Waiting to try again: why, and when, wrapped whole under the card.
    if let Some(wait) = &item.waiting {
        for piece in wrap(&waiting_words(wait, app.now), w.saturating_sub(2).max(10)) {
            out.push(Line::from(Span::styled(format!("  {piece}"), dim())));
        }
    }
    if comfortable {
        // Comfortable: a third line with what it is doing, quiet.
        out.push(Line::from(Span::styled(
            format!("  {}", fit(&item.detail, w.saturating_sub(2))),
            dim(),
        )));
    }
    if here {
        let row = if crate::theme::fills() {
            selected()
        } else {
            Style::default()
        };
        out = out.into_iter().map(|l| sheet::band(l, w, row)).collect();
        if !crate::theme::fills() {
            // Without fills the selected card's first line is reversed, as the selected row always was.
            let first = out.remove(0);
            out.insert(0, sheet::band(first, w, selected()));
        }
    }
    out
}

/// The list's right-hand columns (tui.toml `columns`), each with its width: the widest value shown, capped.
pub(super) fn columns(app: &App) -> Vec<(Column, usize)> {
    let s = &app.prefs.settings;
    s.columns
        .iter()
        .copied()
        .filter(|c| *c != Column::Cost || s.show_costs)
        .map(|c| {
            let w = app
                .items
                .iter()
                .map(|i| width(&cell(app, i, c)))
                .max()
                .unwrap_or(0);
            (c, w)
        })
        .filter(|(_, w)| *w > 0)
        .collect()
}

pub(super) fn cell(app: &App, item: &Item, column: Column) -> String {
    match column {
        Column::Step => fit(&item.word, 12),
        Column::Age => fit(item.age.trim_end_matches(" ago"), 8),
        Column::Project => fit(item.project.as_deref().unwrap_or(""), 12),
        Column::Agent => fit(app.facts.agent(&item.id).unwrap_or(""), 16),
        Column::Cost => app
            .facts
            .cost(&item.id)
            .map(|c| format!("${c:.2}"))
            .unwrap_or_default(),
    }
}

/// A row's columns, each right-aligned in its width, two spaces apart.
pub(super) fn cells(app: &App, item: &Item, cols: &[(Column, usize)]) -> String {
    cols.iter()
        .map(|(c, w)| {
            let v = cell(app, item, *c);
            format!("{}{v}", " ".repeat(w.saturating_sub(width(&v))))
        })
        .collect::<Vec<_>>()
        .join("  ")
}

pub(crate) fn draw_status(f: &mut Frame, app: &App, area: Rect) {
    // Filtering the task list live (`/` while List is focused).
    if let Mode::ListFilter(q) = &app.mode {
        let count = format!("  {} of {}", app.items.len(), app.all_items.len());
        let keys = "  ⏎ open · Esc clear";
        let line = Line::from(vec![
            Span::styled("Filter: ", ink()),
            Span::raw(fit(&clean(q), 40)),
            Span::styled("▏", ink()),
            Span::styled(count, ink()),
            Span::styled(keys, dim()),
        ]);
        f.render_widget(
            Paragraph::new(fit_line(line, area.width as usize)).style(crate::theme::field()),
            area,
        );
        return;
    }
    // Searching: the query, where it is among the matches, and its keys.
    if let Mode::Search(s) = &app.mode {
        let found = if s.query.is_empty() {
            String::new()
        } else if s.count == 0 {
            "  no match".to_string()
        } else {
            format!("  {} of {}", s.at + 1, s.count)
        };
        let keys = if s.typing {
            "  ⏎ keeps it · Esc leaves"
        } else {
            "  n next · N previous · ⏎ done · Esc leaves"
        };
        let line = Line::from(vec![
            Span::styled("Search: ", ink()),
            Span::raw(fit(&clean(&s.query), 40)),
            Span::styled(if s.typing { "▏" } else { "" }, ink()),
            Span::styled(found, ink()),
            Span::styled(keys, dim()),
        ]);
        f.render_widget(
            Paragraph::new(fit_line(line, area.width as usize)).style(crate::theme::field()),
            area,
        );
        return;
    }
    let line = match &app.status {
        Some((Tone::Refused, words)) => Line::from(vec![
            Span::styled("Refused: ", ink()),
            Span::raw(fit(words, (area.width as usize).saturating_sub(9))),
        ]),
        Some((Tone::Said, words)) => Line::from(Span::raw(fit(words, area.width as usize))),
        None => Line::raw(""),
    };
    f.render_widget(Paragraph::new(line), area);
}

/// While typing in the terminal: one way back (Ctrl-] is never remapped).
pub(super) const TYPING_KEY: (&str, &str) = ("Ctrl-]", "back to the workbench");

/// An action's first key as the key bar and help say it ("⏎" for Enter, with the glyph set's mark).
pub(super) fn key_name(app: &App, action: Action) -> String {
    let words = app.prefs.settings.keymap.key_words(action);
    if words == "Enter" {
        marks().enter.to_string()
    } else {
        words
    }
}

/// One or two actions' keys as one name: "j/k", "PgUp/PgDn", "{/}".
pub(super) fn keys_name(app: &App, actions: &[Action]) -> String {
    actions
        .iter()
        .map(|a| key_name(app, *a))
        .filter(|k| !k.is_empty())
        .collect::<Vec<_>>()
        .join("/")
}

/// The key bar: the high-frequency keys that matter most for the focused sheet (List vs. Detail) and task state,
/// always ending with the palette. Avoids duplicating actions already shown on the live composer directly above.
pub(super) fn bar_keys(app: &App) -> Vec<(String, &'static str)> {
    use Action::*;
    if app.agents_screen.is_some() {
        return crate::agents::bar_keys(app);
    }
    let focus = app.effective_focus();
    // Only the acts this task's state allows: steer while it builds, accept and send back while a result waits,
    // retry once it failed (r, the same key as send back).
    let review = app.review_waiting();
    let approval = app.approval_waiting();
    let plan_again = !review && app.plan_again_pins().is_some();
    let retry = !review && !plan_again && app.retry_pins().is_some();
    let live = app.live_run().is_some();
    let plan = !live && app.plan_pins().is_some();
    let waiting = !live && app.queued_here();
    let held = !live && app.held_here().is_some();
    // A finished task: Land (the console says why not when it can't).
    let land = !live && app.land_here().is_some();
    let composer_visible = app.tab == Tab::Live
        && live
        && app.areas.right.height >= 12
        && app
            .selected_item()
            .is_some_and(|i| i.is_task && !i.thread && i.question().is_none());
    let acts = |v: &mut Vec<(&'static [Action], &'static str)>| {
        if live && !composer_visible {
            v.push((&[Steer], "steer"));
        }
        if review {
            v.push((&[Accept], "accept"));
            v.push((&[SendBack], "send back"));
            v.push((&[RunChecks], "run checks"));
        } else if approval {
            v.push((&[Accept], "review plan"));
            v.push((&[Browser], "browser"));
        } else if plan_again {
            v.push((&[SendBack], "plan again"));
        } else if retry {
            v.push((&[SendBack], "retry"));
        } else if held {
            v.push((&[Stop], "resume"));
        } else if waiting && app.retrying_here() {
            v.push((&[Stop], "stop retrying"));
        } else if waiting {
            // Work that would start for the first time (approved, or a plan asked for): a pause, not a retry.
            v.push((&[Stop], "pause task"));
        } else if land {
            // Accepted but behind main: send back is the way on (its next attempt starts with main merged in).
            if app.behind_main_here() {
                v.push((&[SendBack], "send back"));
                v.push((&[RunChecks], "run checks"));
            }
            v.push((&[Land], "land"));
        }
        if plan {
            v.push((&[Pause], "plan"));
        }
    };
    // A thread's own acts, only the ones its state allows: reply once its turn is done, stop while it works, ship,
    // end; while its Ship is on its way, stop that Ship or send it back.
    let thread_acts = |v: &mut Vec<(&'static [Action], &'static str)>| {
        let Some(id) = app.thread_selected() else {
            return;
        };
        let ended = app.threads.rows.iter().any(|t| t.id == id && t.ended);
        if crate::thread::shipping(app) {
            v.push((&[Stop], "stop ship"));
            v.push((&[SendBack], "send back"));
            v.push((&[RunChecks], "run checks"));
            return;
        }
        if crate::thread::turn_working(app, &id) {
            v.push((&[Stop], "stop"));
        } else {
            if !ended {
                v.push((&[Steer], "reply"));
                // An ended thread's footer offers Save (it works everywhere), never Ship (everyday-9 E5): whether its
                // project can take a Ship is the console's to say, as End's own words do.
                v.push((&[Accept], "ship"));
            }
            v.push((&[ThreadSave], "save"));
        }
        if !ended {
            v.push((&[CancelTask], "end"));
        }
    };
    let mut out: Vec<(String, &'static str)> = vec![];
    if matches!(app.mode, Mode::ChatCompose(_)) {
        out.push(("Enter".into(), "send"));
        out.push(("Shift-Enter".into(), "newline"));
        if app.chat.take_back_remaining(app.now).is_some() {
            out.push(("Ctrl-Z".into(), "take back"));
        }
        out.push(("Tab".into(), "choices"));
        out.push(("PgUp/PgDn".into(), "scroll"));
        out.push(("Esc".into(), "browse"));
    } else if app.chat_focused() {
        if !app.chat.numbered_choices.is_empty() {
            out.push((format!("1–{}", app.chat.numbered_choices.len()), "select"));
        }
        let action = match app.chat.current_hit() {
            Some(crate::chat::ChatHit::ConfirmProposal(_)) => "review",
            Some(crate::chat::ChatHit::DismissProposal(_)) => "dismiss",
            Some(crate::chat::ChatHit::AnswerAsk(_)) => "send",
            Some(crate::chat::ChatHit::RemoveQueued(_)) => "remove",
            _ => "open",
        };
        out.push(("Enter".into(), action));
        if app.chat.take_back_remaining(app.now).is_some() {
            out.push(("Ctrl-Z".into(), "take back"));
        }
        out.push(("↑/↓".into(), "choose"));
        out.push(("e".into(), "tools"));
        if app.chat_split_active() {
            out.push(("o".into(), "peek"));
            out.push(("D".into(), "undock"));
        } else {
            out.push(("D".into(), "dock"));
        }
        out.push(("Esc".into(), "list"));
    } else if app.items.is_empty() && app.list_query.is_empty() {
        for (a, what) in [
            (&[NewTask][..], "new task"),
            (&[Agents][..], "agents"),
            (&[Help][..], "keys"),
        ] {
            let k = keys_name(app, a);
            if !k.is_empty() {
                out.push((k, what));
            }
        }
    } else if focus == Focus::Detail {
        let is_direct_session = app.thread_selected().is_some();
        let mut five: Vec<(&[Action], &'static str)> = match app.tab {
            Tab::Diff if is_direct_session => {
                let mut v: Vec<(&[Action], &str)> = vec![
                    (&[LineDown, LineUp], "line"),
                    (&[PreviousFile, NextFile], "file"),
                    (&[HandoffAgent], "handoff"),
                ];
                thread_acts(&mut v);
                v
            }
            Tab::Diff => {
                let mut v: Vec<(&[Action], &str)> =
                    vec![(&[LineDown, LineUp], "line"), (&[Note], "note")];
                if review {
                    v.push((&[Accept], "accept"));
                    v.push((&[SendBack], "send back"));
                    v.push((&[RunChecks], "run checks"));
                } else if approval {
                    v.push((&[Accept], "review plan"));
                }
                v.push((&[PreviousFile, NextFile], "file"));
                v
            }
            Tab::Terminal
                if app
                    .pane_here()
                    .is_some_and(|p| p.link == crate::term::Link::Live) =>
            {
                vec![
                    (&[TakeOver], "type in it"),
                    (&[ScrollUp, ScrollDown], "scroll"),
                    (&[Copy], "copy"),
                    (&[NextTab], "next tab"),
                ]
            }
            Tab::Steps if !is_direct_session => {
                vec![
                    (&[MoveDown, MoveUp], "step"),
                    (&[Open], "open step"),
                    (&[ScrollUp, ScrollDown], "scroll"),
                    (&[Search], "search"),
                ]
            }
            Tab::Terminal if app.pane_here().is_some() => {
                vec![(&[TakeOver], "Open build shell"), (&[NextTab], "next tab")]
            }
            Tab::Terminal if app.live_run().is_some() => {
                vec![
                    (&[Steer], "steer"),
                    (&[TakeOverAgent], "live agent"),
                    (&[Pause], "pause"),
                    (&[Stop], "stop"),
                    (&[NextTab], "next tab"),
                ]
            }
            Tab::Terminal
                if app.selected_item().is_some_and(|i| i.is_task && !i.thread)
                    && app
                        .steps_here()
                        .and_then(crate::app::shell_refusal_of)
                        .is_none() =>
            {
                vec![
                    (&[TakeOverAgent], "live agent"),
                    (&[TakeOver], "build shell"),
                    (&[NextTab], "next tab"),
                ]
            }
            _ if is_direct_session => {
                let mut v: Vec<(&[Action], &str)> =
                    vec![(&[HandoffAgent], "handoff"), (&[TakeOverAgent], "attach")];
                let id = app.thread_selected().unwrap_or_default();
                let ended = app.threads.rows.iter().any(|t| t.id == id && t.ended);
                if crate::thread::shipping(app) {
                    v.push((&[Stop], "stop ship"));
                    v.push((&[SendBack], "send back"));
                    v.push((&[RunChecks], "run checks"));
                } else if crate::thread::turn_working(app, &id) {
                    v.push((&[Stop], "stop"));
                } else if !ended {
                    v.push((&[Steer], "send"));
                    v.push((&[Accept], "ship"));
                    v.push((&[ThreadSave], "save"));
                } else {
                    v.push((&[ThreadSave], "save"));
                }
                if !ended {
                    v.push((&[CancelTask], "end"));
                }
                if app.panes.layout.count() > 1 {
                    v.push((&[NextPane], "next panel"));
                }
                v
            }
            _ => {
                let mut v: Vec<(&[Action], &str)> =
                    vec![(&[MoveDown, MoveUp], "scroll"), (&[Search], "search")];
                acts(&mut v);
                if app.panes.layout.count() > 1 {
                    v.push((&[NextPane], "next panel"));
                }
                v
            }
        };
        for (a, what) in five.drain(..) {
            let k = keys_name(app, a);
            if !k.is_empty() {
                out.push((k, what));
            }
        }
        out.push((
            "Esc".to_string(),
            if is_direct_session { "back" } else { "list" },
        ));
    } else {
        let mut five: Vec<(&[Action], &'static str)> =
            vec![(&[MoveDown, MoveUp], "move"), (&[Open], "open")];
        if !app.all_items.is_empty() {
            five.push((&[Search], "filter"));
        }
        if app.panes.layout.count() > 1 {
            five.push((&[NextPane], "next panel"));
        }
        acts(&mut five);
        thread_acts(&mut five);
        five.push((&[NewTask], "new"));
        for (a, what) in five {
            let k = keys_name(app, a);
            if !k.is_empty() {
                out.push((k, what));
            }
        }
        // A result's Diff: Esc leaves it back to Live/list.
        if app.tab == Tab::Diff && !app.items.is_empty() {
            out.push(("Esc".into(), "list"));
        }
    }
    let palette = key_name(app, Palette);
    if !palette.is_empty() {
        out.push((palette, "all actions"));
    }
    out
}

fn quota_provider_order(id: &str) -> u8 {
    match id.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" => 0,
        "codex" | "openai" => 1,
        "gemini" | "neon" | "antigravity" => 2,
        "grok" | "xai" => 3,
        "copilot" | "github-copilot" => 4,
        _ => 9,
    }
}

/// Compact quota headroom summary from `WorkRows.limits` (e.g. `"Claude 74% · Codex 88% · Gemini 95%"`).
/// Returns `None` when no provider limits are reported by the engine.
pub fn quota_headroom_line(app: &App) -> Option<String> {
    quota_headroom_pill(app).map(|(text, _)| text)
}

/// Returns `(label, Role)` for the bottom-bar quota headroom pill.
/// Strictly uses `Role::Fill` (healthy) or `Role::Failed` (exhausted / <= 10% headroom) — never amber/yellow.
fn quota_headroom_pill(app: &App) -> Option<(String, crate::theme::Role)> {
    if app.limits.is_empty() {
        return None;
    }
    // Keep the tightest (lowest remaining headroom) window per canonical provider name.
    let mut per_provider: Vec<(u8, String, i64, bool)> = Vec::new();
    for limit in &app.limits {
        // The compact Gemini summary is its own quota; partner models have separate Antigravity windows.
        if limit.provider == "gemini" && limit.window.ends_with("_partner") {
            continue;
        }
        let name = toolroll_api::relay_chip_name(&limit.provider);
        if name.trim().is_empty() {
            continue;
        }
        let used = limit.used_percent.clamp(0.0, 100.0);
        let remaining = if limit.reached {
            0
        } else {
            (100.0 - used).round().clamp(0.0, 100.0) as i64
        };
        if let Some(existing) = per_provider.iter_mut().find(|(_, n, _, _)| *n == name) {
            if remaining < existing.2 || (limit.reached && !existing.3) {
                existing.2 = remaining;
                existing.3 = existing.3 || limit.reached;
            }
        } else {
            per_provider.push((
                quota_provider_order(&limit.provider),
                name,
                remaining,
                limit.reached,
            ));
        }
    }
    if per_provider.is_empty() {
        return None;
    }
    per_provider.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let critical = per_provider
        .iter()
        .any(|(_, _, rem, reached)| *reached || *rem <= 10);
    let text = per_provider
        .into_iter()
        .take(4)
        .map(|(_, name, rem, _)| format!("{name} {rem}%"))
        .collect::<Vec<_>>()
        .join(" · ");
    let role = if critical {
        crate::theme::Role::Failed
    } else {
        crate::theme::Role::Fill
    };
    Some((text, role))
}

pub(crate) fn draw_keys(f: &mut Frame, app: &App, area: Rect) {
    // The build shell is opening: no typing hint until it is live, one way back.
    if app.mode == Mode::ShellOpening {
        let line = Line::from(vec![
            Span::styled("Opening the build shell…  ", dim()),
            sheet::keycap("Esc"),
            Span::styled(" back", dim()),
        ]);
        f.render_widget(Paragraph::new(line), area);
        return;
    }
    if app.mode == Mode::TakeOver {
        let line = Line::from(vec![
            sheet::keycap(TYPING_KEY.0),
            Span::styled(format!(" {}", TYPING_KEY.1), dim()),
        ]);
        f.render_widget(Paragraph::new(line), area);
        return;
    }
    let update = app.service_update.as_ref().and_then(|s| {
        use crate::theme::Role;
        let (word, role) = match s.state.as_str() {
            "available" => ("Update available", Role::NeedsYou),
            "failed" | "rolled-back" | "needs-attention" => ("Review update", Role::Failed),
            "scheduled" | "waiting-for-idle" => ("Update queued", Role::Running),
            "restarting" => ("Restarting", Role::Running),
            "downloading" => ("Updating", Role::Running),
            _ => return None,
        };
        Some((word.to_string(), role))
    });
    let quota_badge = update
        .or_else(|| quota_headroom_pill(app))
        .and_then(|(label, role)| {
            let badge = sheet::badge(&label, role);
            let bw = width(&badge.content) as u16;
            // Only render the quota pill when the footer still has room for the key bar on the left.
            (bw + 16 <= area.width).then_some((badge, bw))
        });
    let left_budget = match &quota_badge {
        Some((_, bw)) => (area.width as usize).saturating_sub(usize::from(*bw) + 2),
        None => area.width as usize,
    };
    let keys = bar_keys(app);
    // Everything that fits, always ending with the palette.
    let render = |set: &[(String, &str)]| -> (Vec<Span<'static>>, usize) {
        let mut spans = vec![];
        let mut w = 0;
        for (i, (k, what)) in set.iter().enumerate() {
            if i > 0 {
                spans.push(Span::raw("  "));
                w += 2;
            }
            let cap = sheet::keycap(k);
            w += width(&cap.content) + 1 + width(what);
            spans.push(cap);
            spans.push(Span::styled(format!(" {what}"), dim()));
        }
        (spans, w)
    };
    let last = keys.len().saturating_sub(1);
    let mut keep = last;
    loop {
        let mut set: Vec<(String, &str)> = keys[..keep.min(last)].to_vec();
        if let Some(l) = keys.get(last) {
            set.push(l.clone());
        }
        let (spans, w) = render(&set);
        if w <= left_budget || keep == 0 {
            let left_area = Rect {
                width: (left_budget as u16).min(area.width),
                ..area
            };
            f.render_widget(Paragraph::new(Line::from(spans)), left_area);
            if let Some((badge, bw)) = quota_badge {
                let right_area = Rect {
                    x: area.right().saturating_sub(bw),
                    width: bw.min(area.width),
                    ..area
                };
                f.render_widget(Paragraph::new(Line::from(badge)), right_area);
            }
            return;
        }
        keep -= 1;
    }
}
