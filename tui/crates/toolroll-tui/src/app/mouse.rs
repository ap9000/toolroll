use super::*;

impl App {
    pub fn mouse(&mut self, ev: MouseEvent) -> Vec<Effect> {
        // A click is the person's next act, like a key (a move or the wheel isn't).
        if matches!(ev.kind, MouseEventKind::Down(_)) {
            self.key_since_said = true;
            self.step_nav.pending = None;
        }
        let (x, y) = (ev.column, ev.row);
        let inside = |r: Rect| x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
        if self.agents_screen.is_some()
            && self.mode == Mode::Normal
            && ev.kind == MouseEventKind::Down(MouseButton::Left)
            && inside(self.areas.agents_refresh)
        {
            return crate::agents::check_again(self);
        }
        if self.mode == Mode::DirectChat {
            let code = match ev.kind {
                MouseEventKind::ScrollDown => KeyCode::Down,
                MouseEventKind::ScrollUp => KeyCode::Up,
                _ => return vec![],
            };
            return self.key(KeyEvent::new(code, KeyModifiers::NONE));
        }
        if matches!(self.mode, Mode::LeadProviders(_)) {
            if ev.kind == MouseEventKind::Down(MouseButton::Left) {
                if let Some((_, code)) = self
                    .areas
                    .lead_provider_controls
                    .iter()
                    .find(|(r, _)| inside(*r))
                {
                    return self.key(KeyEvent::new(*code, KeyModifiers::NONE));
                }
            }
            return vec![];
        }
        if matches!(
            self.mode,
            Mode::TaskBuilder { .. } | Mode::BuilderPassword { .. }
        ) {
            let code = match ev.kind {
                MouseEventKind::ScrollDown => Some(KeyCode::Down),
                MouseEventKind::ScrollUp => Some(KeyCode::Up),
                MouseEventKind::Down(MouseButton::Left) => match self
                    .areas
                    .builder_controls
                    .iter()
                    .find(|(r, _)| inside(*r))
                    .map(|(_, c)| *c)
                {
                    Some(BuilderControl::Choose(i)) => {
                        if let Mode::TaskBuilder { index, .. } = &mut self.mode {
                            *index = i;
                        }
                        None
                    }
                    Some(BuilderControl::Save) => Some(KeyCode::Enter),
                    Some(BuilderControl::Back) => Some(KeyCode::Esc),
                    None => None,
                },
                _ => None,
            };
            return code.map_or_else(Vec::new, |code| {
                self.key(KeyEvent::new(code, KeyModifiers::NONE))
            });
        }
        if self.mode == Mode::Normal && ev.kind == MouseEventKind::Down(MouseButton::Left) {
            if let Some((_, task)) = self
                .areas
                .builder_button
                .as_ref()
                .filter(|(r, _)| inside(*r))
            {
                if self.builder_task().as_ref() == Some(task) {
                    return self.run_action(Action::TaskBuilder);
                }
                return vec![];
            }
        }
        if matches!(self.mode, Mode::Approve { .. }) && inside(self.areas.approval_dialog) {
            let key = match ev.kind {
                MouseEventKind::ScrollDown => Some(KeyCode::Down),
                MouseEventKind::ScrollUp => Some(KeyCode::Up),
                MouseEventKind::Down(MouseButton::Left) => self
                    .areas
                    .approval_controls
                    .iter()
                    .find(|(rect, _)| inside(*rect))
                    .map(|(_, key)| *key),
                _ => None,
            };
            return key.map_or_else(Vec::new, |code| {
                self.key(KeyEvent::new(code, KeyModifiers::NONE))
            });
        }
        if self.mode == Mode::Normal && ev.kind == MouseEventKind::Down(MouseButton::Left) {
            if let Some((_, act)) = self
                .areas
                .next_step_actions
                .iter()
                .find(|(r, _)| inside(*r))
                .cloned()
            {
                self.focus = Focus::Detail;
                return match act {
                    NextStepAction::Accept => self.run_action(Action::Accept),
                    NextStepAction::SendBack => self.run_action(Action::SendBack),
                    NextStepAction::SendBackPrefill(prefill) => {
                        self.open_send_back_prefill(prefill)
                    }
                    NextStepAction::ViewDiff => self.set_tab(Tab::Diff),
                    NextStepAction::OpenTerminal => self.set_tab(Tab::Terminal),
                    NextStepAction::OpenLead => self.open_lead_chat(),
                    NextStepAction::SettingsAgents => self.run_action(Action::Agents),
                    NextStepAction::Retry => self.run_action(Action::Retry),
                };
            }
            if self.tab == Tab::Live {
                if let Some((_, fold_id)) = self
                    .areas
                    .fold_toggles
                    .iter()
                    .find(|(r, _)| inside(*r))
                    .copied()
                {
                    self.focus = Focus::Detail;
                    if !self.expanded_folds.remove(&fold_id) {
                        self.expanded_folds.insert(fold_id);
                    }
                    self.line_cache = None;
                    return vec![];
                }
            }
            if self.tab == Tab::Diff {
                if let Some((_, idx)) = self
                    .areas
                    .diff_files
                    .iter()
                    .find(|(r, _)| inside(*r))
                    .copied()
                {
                    self.focus = Focus::Detail;
                    return self.select_diff_file(idx);
                }
            }
            if let Some((_, _, link)) = self
                .areas
                .steps
                .iter()
                .find(|(r, tab, _)| *tab == self.tab && inside(*r))
                .cloned()
            {
                if let Some(slot) = self
                    .panes
                    .areas
                    .iter()
                    .position(|r| inside(*r))
                    .filter(|slot| *slot != self.panes.focus)
                {
                    self.focus = Focus::Detail;
                    let mut fx = self.focus_pane(slot);
                    if fx
                        .iter()
                        .any(|effect| matches!(effect, Effect::FetchSteps(_)))
                    {
                        self.step_nav.pending = Some(link);
                    } else {
                        fx.extend(self.open_step(&link));
                    }
                    return fx;
                }
                return self.open_step(&link);
            }
        }
        if ev.kind == MouseEventKind::Down(MouseButton::Left) && self.tab == Tab::Live {
            if let Some(&(_, run, target)) =
                self.areas.steer_targets.iter().find(|(r, _, _)| inside(*r))
            {
                if self.steps_here().and_then(|s| s.live_run) != Some(run) {
                    return vec![];
                }
                match (target, &self.mode) {
                    (ComposerClick::Action(action), Mode::Normal) => {
                        self.focus = Focus::Detail;
                        return self.run_action(action);
                    }
                    (ComposerClick::Send | ComposerClick::Cancel, Mode::Steer(_)) => {
                        let key = if target == ComposerClick::Send {
                            KeyCode::Enter
                        } else {
                            KeyCode::Esc
                        };
                        return self.key(KeyEvent::new(key, KeyModifiers::NONE));
                    }
                    _ => return vec![],
                }
            }
        }
        if !matches!(
            self.mode,
            Mode::Normal | Mode::TakeOver | Mode::ChatCompose(_)
        ) {
            self.dragging = false;
            return vec![];
        }
        if let Some(fx) = self.terminal_mouse(&ev) {
            return fx;
        }
        match ev.kind {
            MouseEventKind::Down(MouseButton::Left) => {
                // Clicking the top bar's "N need you" chip jumps straight to the oldest waiting item (Fitts's Law).
                if self.areas.needs_chip.width > 0
                    && self.needs_count > 0
                    && inside(self.areas.needs_chip)
                {
                    return self.jump_to_waiting(WaitingJump::Oldest);
                }
                // A click on a watched panel moves focus there.
                if let Some(slot) = self
                    .panes
                    .areas
                    .iter()
                    .position(|r| inside(*r))
                    .filter(|s| *s != self.panes.focus)
                {
                    self.focus = Focus::Detail;
                    return self.focus_pane(slot);
                }
                if x.abs_diff(self.areas.split_x) <= 1
                    && inside(Rect {
                        x: 0,
                        width: u16::MAX,
                        ..self.areas.list
                    })
                {
                    // A second press soon after the first: the list back to its usual width.
                    let now = std::time::Instant::now();
                    if self
                        .divider_down
                        .is_some_and(|t| now.duration_since(t) < DOUBLE_CLICK)
                    {
                        self.divider_down = None;
                        self.dragging = false;
                        self.split = self.prefs.settings.list_width();
                        self.say(Tone::Said, "The list is back to its usual width.");
                        return vec![];
                    }
                    self.divider_down = Some(now);
                    self.dragging = true;
                    return vec![];
                }
                if let Some((_, _, tab)) = self
                    .areas
                    .tabs
                    .iter()
                    .find(|(from, to, _)| y == self.areas.right.y && x >= *from && x < *to)
                    .copied()
                {
                    self.focus = Focus::Detail;
                    return self.set_tab(tab);
                }
                if inside(self.areas.list) {
                    if self.areas.lead_row.width > 0 && inside(self.areas.lead_row) {
                        return self.open_lead_chat();
                    }
                    if let Mode::ChatCompose(draft) =
                        std::mem::replace(&mut self.mode, Mode::Normal)
                    {
                        self.chat.draft = draft;
                    }
                    self.focus = Focus::List;
                    if let Some((_, Some(index))) =
                        self.areas.rows.iter().find(|(row, _)| *row == y).cloned()
                    {
                        if !self.chat_split_active() {
                            self.chat_open = false;
                        }
                        return self.select(index);
                    }
                    return vec![];
                }
                if self.areas.chat_area.width > 0 && inside(self.areas.chat_area) {
                    self.focus = Focus::Detail;
                    self.chat_focus = crate::chat::ChatFocus::Chat;
                    if inside(self.areas.lead_providers_button) {
                        return crate::chat_providers::open_providers(self);
                    }
                    if inside(self.areas.lead_send) {
                        self.mode = Mode::ChatCompose(self.chat.draft.clone());
                        return self.key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));
                    }
                    if self.chat.composer_area.width > 0 && inside(self.chat.composer_area) {
                        if self.chat.data.as_ref().is_some_and(|d| !d.can_send) {
                            return vec![];
                        }
                        if !matches!(self.mode, Mode::ChatCompose(_)) {
                            self.mode = Mode::ChatCompose(self.chat.draft.clone());
                        }
                        return vec![];
                    }
                    if let Some((_, hit)) = self.chat.hits.iter().find(|(r, _)| inside(*r)).cloned()
                    {
                        if let Mode::ChatCompose(draft) =
                            std::mem::replace(&mut self.mode, Mode::Normal)
                        {
                            self.chat.draft = draft;
                        }
                        if let Some(idx) = self.chat.items.iter().position(|x| x == &hit) {
                            self.chat.selected_hit = idx;
                        }
                        return self.activate_chat_hit(hit);
                    }
                    return vec![];
                }
                if self.areas.peek_area.width > 0 && inside(self.areas.peek_area) {
                    if let Mode::ChatCompose(draft) =
                        std::mem::replace(&mut self.mode, Mode::Normal)
                    {
                        self.chat.draft = draft;
                    }
                    self.focus = Focus::Detail;
                    self.chat_focus = crate::chat::ChatFocus::Peek;
                    return vec![];
                }
                if inside(self.areas.right) {
                    self.focus = Focus::Detail;
                }
                vec![]
            }
            MouseEventKind::Drag(MouseButton::Left) if self.dragging => {
                // A drag is not the first half of a double click.
                self.divider_down = None;
                let body = self.areas.body;
                let w = if self.side == crate::viewstate::Side::Right {
                    body.right().saturating_sub(x + 1)
                } else {
                    x.saturating_sub(body.x)
                };
                self.split = w.clamp(24, 120);
                vec![]
            }
            // Focus follows the mouse (tui.toml, off by default): resting over another panel focuses it. Never while
            // typing in a terminal or with a dialog open, so keys can't be redirected under the person's hands.
            MouseEventKind::Moved
                if self.prefs.settings.focus_follows_mouse && self.mode == Mode::Normal =>
            {
                match self
                    .panes
                    .areas
                    .iter()
                    .position(|r| inside(*r))
                    .filter(|s| *s != self.panes.focus)
                {
                    Some(slot) => self.focus_pane(slot),
                    None => vec![],
                }
            }
            MouseEventKind::Up(_) => {
                self.dragging = false;
                vec![]
            }
            MouseEventKind::ScrollUp
                if self.tab == Tab::Diff
                    && self.areas.diff_files_rail.width > 0
                    && inside(self.areas.diff_files_rail) =>
            {
                self.diff_step(-1)
            }
            MouseEventKind::ScrollDown
                if self.tab == Tab::Diff
                    && self.areas.diff_files_rail.width > 0
                    && inside(self.areas.diff_files_rail) =>
            {
                self.diff_step(1)
            }
            MouseEventKind::ScrollUp if inside(self.areas.list) => {
                self.select(self.selected.saturating_sub(1))
            }
            MouseEventKind::ScrollDown if inside(self.areas.list) => self.select(self.selected + 1),
            MouseEventKind::ScrollUp
                if self.areas.chat_area.width > 0 && inside(self.areas.chat_area) =>
            {
                self.chat.scroll_up(3);
                vec![]
            }
            MouseEventKind::ScrollDown
                if self.areas.chat_area.width > 0 && inside(self.areas.chat_area) =>
            {
                self.chat.scroll_down(3);
                vec![]
            }
            MouseEventKind::ScrollUp => {
                self.scroll_by(3);
                vec![]
            }
            MouseEventKind::ScrollDown => {
                self.scroll_by(-3);
                vec![]
            }
            _ => vec![],
        }
    }
}
