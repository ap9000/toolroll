use super::*;

impl App {
    pub(super) fn diff_step(&mut self, by: i64) -> Vec<Effect> {
        let Some(diff) = &self.diff else {
            return vec![];
        };
        if diff.files.is_empty() {
            return vec![];
        }
        let next = (self.diff_index as i64 + by).rem_euclid(diff.files.len() as i64) as usize;
        self.select_diff_file(next)
    }

    pub(super) fn select_diff_file(&mut self, next: usize) -> Vec<Effect> {
        let Some(diff) = &self.diff else {
            return vec![];
        };
        if next >= diff.files.len() {
            return vec![];
        }
        let ask = match (self.selected_id(), diff.run) {
            (Some(id), Some(run)) => Some((id, run, diff.files[next].file)),
            _ => None,
        };
        self.diff_index = next;
        self.drop_file();
        self.file_wanted = None;
        // The dialog that pinned another file's view no longer shows what it asks about.
        self.check_pins();
        match ask {
            Some((id, run, file)) => vec![self.ask_file(id, run, file)],
            None => vec![],
        }
    }

    // ---- the changes: asked, matched, and agreed with the result waiting -------------------------------------------

    /// Read the task's changes: the build waiting for review when the steps name one, else the live worktree diff while
    /// building, else the newest sealed result. A thread's are what it changed since it started.
    pub(super) fn ask_diff(&mut self, task: String) -> Effect {
        self.diff_gen += 1;
        if self.thread_selected().as_deref() == Some(task.as_str()) {
            let ask = DiffAsk {
                task,
                run: None,
                gen: self.diff_gen,
            };
            self.diff_wanted = Some(ask.clone());
            return Effect::FetchThreadDiff(ask);
        }
        let matching_steps = self
            .steps
            .as_ref()
            .filter(|s| s.task.id == task || s.task.root == task);
        let review_run = matching_steps
            .and_then(|s| s.review.as_ref())
            .map(|r| r.run);
        if review_run.is_none() {
            if let Some(live_run) = matching_steps.and_then(|s| s.live_run) {
                let ask = DiffAsk {
                    task,
                    run: Some(live_run),
                    gen: self.diff_gen,
                };
                self.diff_wanted = Some(ask.clone());
                return Effect::FetchLiveRunDiff(ask);
            }
        }
        let ask = DiffAsk {
            task,
            run: review_run,
            gen: self.diff_gen,
        };
        self.diff_wanted = Some(ask.clone());
        Effect::FetchDiff(ask)
    }

    pub(super) fn ask_file(&mut self, task: String, run: i64, file: i64) -> Effect {
        self.diff_gen += 1;
        let thread = self.thread_selected().as_deref() == Some(task.as_str());
        let ask = FileAsk {
            task,
            run,
            file,
            gen: self.diff_gen,
        };
        self.file_wanted = Some(ask.clone());
        if thread {
            return Effect::FetchThreadDiffFile(ask);
        }
        if self.diff_is_live {
            return Effect::FetchLiveRunDiffFile(ask);
        }
        Effect::FetchDiffFile(ask)
    }

    /// Live worktree diff index answer from `GET /agents/live/run/<id>/diff`.
    pub(super) fn got_live_diff(
        &mut self,
        ask: DiffAsk,
        live: toolroll_api::LiveRunDiff,
    ) -> Vec<Effect> {
        if self.diff_wanted.as_ref() != Some(&ask)
            || self.selected_id().as_deref() != Some(ask.task.as_str())
        {
            return vec![];
        }
        let fallback_run = ask.run.unwrap_or(0);
        let (diff, is_live) = live.into_result_diff(&ask.task, fallback_run);
        self.diff_is_live = is_live;
        self.got_diff(ask, diff)
    }

    /// Live worktree file hunks answer from `GET /agents/live/run/<id>/diff?file=<n>`.
    pub(super) fn got_live_diff_file(
        &mut self,
        ask: FileAsk,
        live_file: toolroll_api::LiveRunDiffFile,
    ) -> Vec<Effect> {
        let (file, is_live) = live_file.into_result_diff_file(&ask.task, ask.run);
        if !is_live {
            self.diff_is_live = false;
        }
        self.got_diff_file(ask, file)
    }

    /// Fall back cleanly from a live worktree diff read (e.g. 404 once finished) to sealed `/t/<id>/diff`.
    pub(super) fn fallback_sealed_diff(&mut self, ask: DiffAsk) -> Vec<Effect> {
        if self.diff_wanted.as_ref() != Some(&ask)
            || self.selected_id().as_deref() != Some(ask.task.as_str())
        {
            return vec![];
        }
        self.diff_is_live = false;
        self.diff_gen += 1;
        let sealed = DiffAsk {
            task: ask.task,
            run: None,
            gen: self.diff_gen,
        };
        self.diff_wanted = Some(sealed.clone());
        vec![Effect::FetchDiff(sealed)]
    }

    /// A diff index answer: taken only when it is the read wanted, for the task selected and the build asked. A new
    /// index drops the hunks shown (they were another index's), and the file read is asked again.
    pub(super) fn got_diff(&mut self, ask: DiffAsk, diff: ResultDiff) -> Vec<Effect> {
        if self.diff_wanted.as_ref() != Some(&ask)
            || self.selected_id().as_deref() != Some(ask.task.as_str())
            || diff.task != ask.task
            || ask.run.is_some_and(|run| diff.run != Some(run))
        {
            return vec![];
        }
        self.diff_wanted = None;
        if self.diff.as_ref() != Some(&diff) {
            if self.diff.as_ref().map(|d| d.run) != Some(diff.run) {
                self.diff_index = 0;
            }
            self.drop_file();
            self.file_wanted = None;
        }
        if let Some((task, file, _)) = &self.restore_diff {
            if *task == ask.task {
                self.diff_index = *file;
            }
        }
        self.diff_index = self.diff_index.min(diff.files.len().saturating_sub(1));
        let next = match (diff.run, diff.files.get(self.diff_index)) {
            (Some(run), Some(f)) => Some((run, f.file)),
            _ => None,
        };
        self.diff = Some(diff);
        self.check_pins();
        match next {
            Some((run, file)) => vec![self.ask_file(ask.task, run, file)],
            None => vec![],
        }
    }

    /// A file's hunks: taken only when they are the read wanted and still the file the index on screen points at.
    pub(super) fn got_diff_file(&mut self, ask: FileAsk, file: ResultDiffFile) -> Vec<Effect> {
        let shown = self
            .diff
            .as_ref()
            .filter(|d| d.task == ask.task && d.run == Some(ask.run))
            .and_then(|d| d.files.get(self.diff_index))
            .map(|f| f.file);
        if self.file_wanted.as_ref() != Some(&ask)
            || self.selected_id().as_deref() != Some(ask.task.as_str())
            || file.task != ask.task
            || file.run != ask.run
            || file.file.file != ask.file
            || shown != Some(ask.file)
        {
            return vec![];
        }
        self.file_wanted = None;
        let same = self.diff_file.as_ref() == Some(&file);
        if !same {
            self.drop_file();
            // A length the patch itself says (an added file): no "more lines below" past its end.
            self.line_count = file.file.line_count.map(|n| n.max(0));
            self.diff_file = Some(file);
            self.relayout();
        }
        if let Some((task, _, line)) = self.restore_diff.take() {
            if task == ask.task {
                self.diff_cursor = line.min(self.rows.len().saturating_sub(1));
            }
        }
        if let Some(first) = self.note_jump.take() {
            let notes: Vec<usize> = self.note_rows();
            if let Some(&row) = if first { notes.first() } else { notes.last() } {
                self.diff_cursor = row;
            }
        }
        self.check_pins();
        vec![]
    }

    /// Whether the changes on screen are the pinned result's: the diff index is this task's and this build's, its
    /// totals are the ones the dialog showed, and the hunks drawn (if any) are this build's, for the file the index
    /// points at. Accept is enabled only when this, the pin and the steps' receipt all agree.
    pub(super) fn diff_agrees(&self, pin: &ReviewPin) -> Result<(), &'static str> {
        let diff = self
            .diff
            .as_ref()
            .filter(|d| d.task == pin.task && d.run == Some(pin.run))
            .ok_or(DIFF_DISAGREES)?;
        let totals = diff
            .totals
            .as_ref()
            .map(|t| (t.files, t.additions, t.deletions));
        if totals != pin.totals {
            return Err(DIFF_DISAGREES);
        }
        if let Some(file) = &self.diff_file {
            let pointed = diff.files.get(self.diff_index).map(|f| f.file);
            if file.task != pin.task || file.run != pin.run || Some(file.file.file) != pointed {
                return Err(DIFF_DISAGREES);
            }
        }
        Ok(())
    }

    // ---- acts -----------------------------------------------------------------------------------------------------
}

// ---- the Diff tab: rows, cursor, notes, context, copy -------------------------------------------------------------

impl App {
    /// The file on screen is gone (another file, build or task): its layout, cursor, revealed lines and pending context
    /// read go with it. Notes stay in their draft.
    pub(super) fn drop_file(&mut self) {
        self.diff_file = None;
        self.code = None;
        self.rows.clear();
        self.revealed.clear();
        self.line_count = None;
        self.context_wanted = None;
        self.diff_cursor = 0;
        self.diff_scroll = 0;
        self.highlights = None;
        self.highlight_pending = false;
    }

    /// The task, build and file the hunks on screen are of.
    pub fn file_shown(&self) -> Option<(String, i64, i64, String)> {
        self.diff_file
            .as_ref()
            .map(|f| (f.task.clone(), f.run, f.file.file, clean(&f.file.path)))
    }

    /// The notes kept for a task's build, in order.
    pub fn notes_of(&self, task: &str, run: i64) -> Vec<Note> {
        self.drafts
            .get(&(task.to_string(), run))
            .cloned()
            .unwrap_or_default()
    }

    /// The notes on the file on screen (what `Row::Note` indexes).
    pub fn notes_here(&self) -> Vec<Note> {
        match self.file_shown() {
            Some((task, run, file, _)) => self
                .notes_of(&task, run)
                .into_iter()
                .filter(|n| n.file == file)
                .collect(),
            None => vec![],
        }
    }

    /// Side by side is shown: asked for, and the pane is wide enough.
    pub fn split_on(&self) -> bool {
        self.diff_split && self.diff_width >= review::SPLIT_MIN_WIDTH
    }

    /// The view's width this frame: the rows follow it when side by side starts or stops fitting.
    pub fn set_diff_width(&mut self, width: u16) {
        let before = self.split_on();
        self.diff_width = width;
        if before != self.split_on() {
            self.rerow();
        }
    }

    /// Lay the file out again (revealed lines changed), keeping the cursor on the same line.
    pub(super) fn relayout(&mut self) {
        let keep = self.cursor_identity();
        self.code = self
            .diff_file
            .as_ref()
            .map(|f| review::layout(f, &self.revealed, self.line_count));
        self.code_version += 1;
        self.rerow();
        if let Some(id) = keep {
            if let Some(at) = self.find_identity(&id) {
                self.diff_cursor = at;
            }
        }
    }

    /// The rows again (notes or side by side changed).
    pub(super) fn rerow(&mut self) {
        let notes = self.notes_here();
        self.rows = match &self.code {
            Some(code) => review::rows(code, &notes, self.split_on()),
            None => vec![],
        };
        self.diff_cursor = self.diff_cursor.min(self.rows.len().saturating_sub(1));
    }

    pub(super) fn note_rows(&self) -> Vec<usize> {
        self.rows
            .iter()
            .enumerate()
            .filter(|(_, r)| matches!(r, Row::Note(_)))
            .map(|(i, _)| i)
            .collect()
    }

    /// What the cursor is on, as something that survives a new layout: a hunk, or a line by its numbers.
    pub(super) fn cursor_identity(&self) -> Option<(char, Option<i64>, Option<i64>)> {
        let code = self.code.as_ref()?;
        match self.rows.get(self.diff_cursor)? {
            Row::Hunk(h) => Some(('h', Some(*h as i64), None)),
            Row::Code(c) | Row::Pair(_, Some(c)) | Row::Pair(Some(c), None) => {
                let l = &code.lines[*c];
                Some(('l', l.old, l.new))
            }
            Row::Gap { hunk, .. } => Some(('g', Some(*hunk as i64), None)),
            _ => None,
        }
    }

    pub(super) fn find_identity(&self, id: &(char, Option<i64>, Option<i64>)) -> Option<usize> {
        let code = self.code.as_ref()?;
        self.rows.iter().position(|r| match (id.0, r) {
            ('h', Row::Hunk(h)) => Some(*h as i64) == id.1,
            ('g', Row::Gap { hunk, .. }) => Some(*hunk as i64) == id.1,
            ('l', Row::Code(c))
            | ('l', Row::Pair(_, Some(c)))
            | ('l', Row::Pair(Some(c), None)) => {
                let l = &code.lines[*c];
                (l.old, l.new) == (id.1, id.2)
            }
            _ => false,
        })
    }

    /// The hunk a row belongs to (a gap: the hunk below it).
    pub(super) fn hunk_at(&self, row: usize) -> Option<usize> {
        let code = self.code.as_ref()?;
        match self.rows.get(row)? {
            Row::Hunk(h) => Some(*h),
            Row::Gap { hunk, .. } => Some(*hunk),
            Row::Code(c) | Row::Pair(Some(c), _) | Row::Pair(None, Some(c)) => {
                Some(code.lines[*c].hunk)
            }
            Row::Note(_) | Row::Pair(None, None) => {
                (0..row).rev().find_map(|r| match &self.rows[r] {
                    Row::Note(_) => None,
                    _ => self.hunk_at(r),
                })
            }
        }
    }

    pub(super) fn move_cursor(&mut self, by: i64) {
        let last = self.rows.len().saturating_sub(1) as i64;
        self.diff_cursor = (self.diff_cursor as i64 + by).clamp(0, last.max(0)) as usize;
    }

    pub(super) fn hunk_step(&mut self, by: i64) -> Vec<Effect> {
        let heads: Vec<usize> = self
            .rows
            .iter()
            .enumerate()
            .filter(|(_, r)| matches!(r, Row::Hunk(_)))
            .map(|(i, _)| i)
            .collect();
        let next = if by > 0 {
            heads.iter().find(|&&i| i > self.diff_cursor)
        } else {
            heads.iter().rev().find(|&&i| i < self.diff_cursor)
        };
        match next {
            Some(&i) => {
                self.diff_cursor = i;
                self.diff_scroll = i;
            }
            None => self.say(
                Tone::Said,
                if by > 0 {
                    "That's the last hunk in this file. } goes to the next file."
                } else {
                    "That's the first hunk in this file. { goes to the previous file."
                },
            ),
        }
        vec![]
    }

    /// The next (or previous) note: in this file, else the next file with notes (its hunks are read first).
    pub(super) fn note_step(&mut self, forward: bool) -> Vec<Effect> {
        let rows = self.note_rows();
        let here = if forward {
            rows.iter().find(|&&i| i > self.diff_cursor)
        } else {
            rows.iter().rev().find(|&&i| i < self.diff_cursor)
        };
        if let Some(&i) = here {
            self.diff_cursor = i;
            return vec![];
        }
        let (Some((task, run, file, _)), Some(diff)) = (self.file_shown(), self.diff.clone())
        else {
            return vec![];
        };
        let with_notes: HashSet<i64> = self.notes_of(&task, run).iter().map(|n| n.file).collect();
        let order: Vec<usize> = if forward {
            (self.diff_index + 1..diff.files.len()).collect()
        } else {
            (0..self.diff_index).rev().collect()
        };
        match order
            .into_iter()
            .find(|&i| with_notes.contains(&diff.files[i].file) && diff.files[i].file != file)
        {
            Some(i) => {
                self.note_jump = Some(forward);
                self.diff_step(i as i64 - self.diff_index as i64)
            }
            None => {
                let words = if self.drafts.get(&(task, run)).is_none_or(Vec::is_empty) {
                    let note = self.prefs.settings.keymap.key_words(Action::Note);
                    format!("No notes yet: {note} leaves one on a line.")
                } else if forward {
                    "No more notes after this one.".to_string()
                } else {
                    "No notes before this one.".to_string()
                };
                self.say(Tone::Said, words);
                vec![]
            }
        }
    }

    /// `c`: a note on the line or hunk under the cursor (or edit the note under it).
    pub(super) fn quote_line(&mut self) -> Vec<Effect> {
        let index = match self.rows.get(self.diff_cursor) {
            Some(Row::Code(i) | Row::Pair(_, Some(i)) | Row::Pair(Some(i), None)) => *i,
            _ => {
                self.say(Tone::Refused, "Select a line to quote.");
                return vec![];
            }
        };
        let (Some((_, _, _, path)), Some(code)) = (self.file_shown(), self.code.as_ref()) else {
            return vec![];
        };
        let line = &code.lines[index];
        let Some(number) = line.new.or(line.old) else {
            return vec![];
        };
        let side = if line.new.is_none() { " (old)" } else { "" };
        let mut fence = "```".to_string();
        while line.text.contains(fence.as_str()) {
            fence.push('`');
        }
        let quote = format!("{path}:{number}{side}\n{fence}\n{}\n{fence}\n", line.text);
        if self.thread_selected().is_some() {
            let effects = crate::thread::open_reply(self);
            if let Mode::ThreadReply(_, draft) = &mut self.mode {
                draft.push_str(&quote);
            }
            effects
        } else {
            if !self.chat.draft.is_empty() {
                self.chat.draft.push_str("\n\n");
            }
            self.chat.draft.push_str(&quote);
            self.open_lead_chat()
        }
    }

    pub(super) fn start_note(&mut self) -> Vec<Effect> {
        let (Some((task, run, file, path)), Some(code)) = (self.file_shown(), self.code.as_ref())
        else {
            self.say(Tone::Refused, "Open a file's changes first.");
            return vec![];
        };
        let notes = self.notes_here();
        let line_target = |c: usize| {
            let l = &code.lines[c];
            match (l.kind, l.old, l.new) {
                (Kind::Meta, ..) => None,
                (Kind::Deletion, Some(o), _) => Some((NoteAt::Line(Side::Old, o), o)),
                (_, _, Some(n)) => Some((NoteAt::Line(Side::New, n), n)),
                _ => None,
            }
        };
        let (at, order, text) = match self.rows.get(self.diff_cursor) {
            Some(Row::Hunk(h)) => (
                NoteAt::Hunk(code.headers[*h].clone()),
                code.spans[*h].map(|s| s.first_new).unwrap_or(0),
                String::new(),
            ),
            Some(Row::Code(c)) | Some(Row::Pair(_, Some(c))) | Some(Row::Pair(Some(c), None)) => {
                match line_target(*c) {
                    Some((at, order)) => (at, order, String::new()),
                    None => {
                        self.say(
                            Tone::Refused,
                            "Move to a line or a hunk heading to leave a note.",
                        );
                        return vec![];
                    }
                }
            }
            Some(Row::Note(k)) => match notes.get(*k) {
                Some(n) => (n.at.clone(), n.order, n.text.clone()),
                None => return vec![],
            },
            _ => {
                self.say(
                    Tone::Refused,
                    "Move to a line or a hunk heading to leave a note.",
                );
                return vec![];
            }
        };
        // Editing the note already on this spot.
        let text = if text.is_empty() {
            notes
                .iter()
                .find(|n| n.at == at)
                .map(|n| n.text.clone())
                .unwrap_or_default()
        } else {
            text
        };
        self.mode = Mode::Note(
            NoteKind::Line(NoteTarget {
                task,
                run,
                file,
                path,
                at,
                order,
            }),
            text,
        );
        vec![]
    }

    pub(super) fn remove_note(&mut self) -> Vec<Effect> {
        let Some(Row::Note(k)) = self.rows.get(self.diff_cursor).cloned() else {
            return vec![];
        };
        let (Some((task, run, _, _)), Some(note)) =
            (self.file_shown(), self.notes_here().get(k).cloned())
        else {
            return vec![];
        };
        if let Some(notes) = self.drafts.get_mut(&(task, run)) {
            notes.retain(|n| *n != note);
        }
        self.rerow();
        self.say(Tone::Said, "Note removed.");
        vec![]
    }

    /// `e` / `E`: reveal up to EXPAND_STEP hidden lines next to the hunk under the cursor (above it with `e`, below it
    /// with `E`); on a hidden-lines marker, its lines nearest the hunk below (`e`) or above (`E`).
    pub(super) fn expand(&mut self, above: bool) -> Vec<Effect> {
        if self.thread_selected().is_some() {
            self.say(Tone::Refused, THREAD_DIFF_READ_ONLY);
            return vec![];
        }
        let (Some((task, run, file, _)), Some(code)) = (self.file_shown(), self.code.as_ref())
        else {
            return vec![];
        };
        let hunks = code.spans.len();
        if hunks == 0 {
            return vec![];
        }
        let on_gap = matches!(self.rows.get(self.diff_cursor), Some(Row::Gap { .. }));
        let Some(h) = self.hunk_at(self.diff_cursor) else {
            return vec![];
        };
        // The gap to open and which end of it: `true` = its bottom (just above hunk `gap`).
        let (gap, bottom) = match (on_gap, above) {
            (true, true) if h < hunks => (h, true),
            (true, _) => (h, false),
            (false, true) => (h, true),
            (false, false) => (h + 1, false),
        };
        let Some((below, top)) = review::gap_of(&code.spans, gap, self.line_count) else {
            self.say(
                Tone::Refused,
                "The hidden lines here can't be worked out. Press w to see the whole file.",
            );
            return vec![];
        };
        let (from, to) = if bottom {
            let Some(mut end) = top else { return vec![] };
            while end >= below && self.revealed.contains_key(&end) {
                end -= 1;
            }
            (below.max(end - review::EXPAND_STEP + 1), end)
        } else {
            let mut start = below;
            while self.revealed.contains_key(&start) {
                start += 1;
            }
            let end = start + review::EXPAND_STEP - 1;
            (start, top.map_or(end, |t| end.min(t)))
        };
        if to < from {
            self.say(
                Tone::Said,
                if bottom {
                    "Nothing more is hidden above this hunk."
                } else {
                    "Nothing more is hidden below this hunk."
                },
            );
            return vec![];
        }
        self.diff_gen += 1;
        let ask = ContextAsk {
            task,
            run,
            file,
            gen: self.diff_gen,
            from,
            count: to - from + 1,
        };
        self.context_wanted = Some(ask.clone());
        vec![Effect::FetchContext(ask)]
    }

    /// Hidden lines: taken only when they answer the read wanted, for the file still on screen (same task, build and
    /// file), and only the lines asked for that fall between hunks. Anything else is a stale answer, dropped.
    pub(super) fn got_context(&mut self, ask: ContextAsk, ctx: ResultDiffContext) -> Vec<Effect> {
        let shown = self.file_shown().map(|(t, r, f, _)| (t, r, f));
        if self.context_wanted.as_ref() != Some(&ask)
            || self.selected_id().as_deref() != Some(ask.task.as_str())
            || shown != Some((ask.task.clone(), ask.run, ask.file))
            || ctx.task != ask.task
            || ctx.run != ask.run
            || ctx.file != ask.file
            || ctx.from != ask.from
        {
            return vec![];
        }
        self.context_wanted = None;
        if let Some(problem) = &ctx.problem {
            self.say(Tone::Refused, problem.clone());
            return vec![];
        }
        if let Some(count) = ctx.line_count {
            self.line_count = Some(count.max(0));
        }
        let spans = self
            .code
            .as_ref()
            .map(|c| c.spans.clone())
            .unwrap_or_default();
        let inside_hunk = |n: i64| {
            spans
                .iter()
                .flatten()
                .any(|s| n >= s.first_new && n <= s.last_new)
        };
        for line in ctx.lines {
            let n = line.new_line;
            if n >= ask.from && n < ask.from + ask.count && !inside_hunk(n) {
                self.revealed.insert(n, clean(&line.text));
            }
        }
        self.relayout();
        vec![]
    }

    /// `y`: the hunk under the cursor, written to the terminal's own scrollback (the screen steps aside until a key),
    /// never to the clipboard by escape sequence. Every line is cleaned text.
    pub(super) fn copy_hunk(&mut self) -> Vec<Effect> {
        let (Some(file), Some(h)) = (self.diff_file.as_ref(), self.hunk_at(self.diff_cursor))
        else {
            return vec![];
        };
        let Some(hunk) = file.file.hunks.get(h) else {
            self.say(Tone::Said, "Move to a hunk to copy it.");
            return vec![];
        };
        let mut lines = vec![format!(
            "{} {}",
            clean(&file.file.path),
            clean(&hunk.header)
        )];
        for l in &hunk.lines {
            let sign = match l.kind.as_str() {
                "addition" => '+',
                "deletion" => '-',
                _ => ' ',
            };
            lines.push(format!("{sign}{}", clean(&l.text)));
        }
        self.mode = Mode::Copied;
        vec![Effect::Scrollback(lines)]
    }
}
