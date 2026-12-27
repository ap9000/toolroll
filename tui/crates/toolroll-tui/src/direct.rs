//! Direct Chats: this person's chats, one of them read as it stands, and the two things a chat may be waiting for them
//! to answer. A Turbo step the engine wouldn't run on its own ("Allow this step?") and a secret an agent asked for by
//! name. Words, destinations and routes are the web's (src/browser/direct-chat/turbo-card.tsx, secret-card.tsx).
//!
//! A step: `1` or `2` picks, Enter sends. The whole input is shown (never cut, and nothing hidden in it), its end must
//! have been drawn before Allow can be picked, and what is posted is the step's id and digest exactly as read. The
//! engine decides; a refusal is said and the chat read again. Nothing is ever sent twice by itself.
//!
//! A secret: the value is typed into memory that never moves and is wiped when it is sent, on Esc, when the connection
//! is lost, when the request changes, and when this screen closes (`guard`, after every event). It is drawn as dots, and
//! prints as `<held>` wherever a state, an effect or an error is printed.
use crate::app::{App, ChatAsk, Effect, Item, Mode, Tone};
use crate::search::{highlight, matching, Search, MAX_QUERY};
use crate::sheet;
use crate::text::{chunks, clean, fit, width, wrap};
use crate::theme::{dim, failed, field, ink, marks, needs_you, running, selected, status};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;
use std::fmt;
use std::sync::Arc;
use toolroll_api::{
    ActOutcome, ApiError, DirectChatDetail, DirectChatSecretCard, DirectChatSummary,
    DirectChatsList, TurboRequest,
};
use zeroize::{Zeroize, Zeroizing};

/// The engine's own limit and words for a value (secret-destinations.ts checkValue).
const MAX_VALUE: usize = 4_000;
pub const VALUE_WORDS: &str = "Enter one line of up to 4,000 bytes without control characters.";
pub const LOST: &str = "Connection lost. Nothing you typed was kept.";
const UNSURE: &str =
    "Couldn't confirm the answer. Check your connection and the latest reply before trying again.";

// ---- a value being typed, and the answer it leaves in --------------------------------------------------------------

/// A value on its way: shared, never copied, and wiped with its last holder. It never prints.
#[derive(Clone)]
pub struct Held(Arc<Zeroizing<String>>);

impl Held {
    pub fn expose(&self) -> &str {
        &self.0
    }
}
impl fmt::Debug for Held {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<held>")
    }
}
impl PartialEq for Held {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

/// The value field. Its buffer is made whole at once, so typing never moves it and leaves no old copy behind.
pub struct Value {
    text: Zeroizing<String>,
    pub typing: bool,
}

impl Default for Value {
    fn default() -> Self {
        Value {
            text: Zeroizing::new(String::with_capacity(MAX_VALUE)),
            typing: false,
        }
    }
}
impl fmt::Debug for Value {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Value(<held>)")
    }
}
impl Value {
    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }
    /// Add a character, or say it doesn't fit (never cut short in silence).
    fn push(&mut self, c: char) -> bool {
        let fits = !c.is_control()
            && !matches!(c, '\u{2028}' | '\u{2029}')
            && self.text.len() + c.len_utf8() <= MAX_VALUE;
        if fits {
            self.text.push(c);
        }
        fits
    }
    fn wipe(&mut self) {
        self.text.zeroize();
        self.typing = false;
    }
    fn take(&mut self) -> Held {
        Held(Arc::new(std::mem::take(self).text))
    }
}

/// One answer to one request, as its route takes it.
#[derive(Debug, Clone, PartialEq)]
pub enum Answer {
    Step {
        id: i64,
        digest: String,
        allow: bool,
    },
    Secret {
        turn: String,
        card: String,
        name: String,
        destination: String,
        value: Option<Held>,
        replace: bool,
        github: Option<String>,
        /// What the receipt says once it is kept.
        kept: String,
    },
}

impl Answer {
    pub fn path(&self, chat: &str) -> String {
        let chat = toolroll_api::client::encode(chat);
        match self {
            Answer::Step { id, .. } => format!("/engine/direct-chats/{chat}/steps/{id}"),
            Answer::Secret { .. } => format!("/engine/direct-chats/{chat}/messages"),
        }
    }
    pub fn fields(&self) -> Vec<(&str, &str)> {
        match self {
            Answer::Step { digest, allow, .. } => vec![
                ("decision", if *allow { "allow" } else { "deny" }),
                ("digest", digest),
            ],
            Answer::Secret {
                turn,
                card,
                destination,
                value,
                replace,
                github,
                ..
            } => {
                let mut fields = vec![
                    ("turn", turn.as_str()),
                    ("secretCard", card),
                    ("destination", destination),
                ];
                if let Some(value) = value {
                    fields.push(("secretValue", value.expose()));
                }
                if *replace {
                    fields.push(("replace", "yes"));
                }
                if let Some(repo) = github {
                    fields.push(("githubRepo", repo));
                }
                fields
            }
        }
    }
    /// The engine's words for a kept answer (turbo.ts decideStep), or the secret's one-line receipt.
    pub fn done(&self) -> String {
        match self {
            Answer::Step { allow: true, .. } => "Allowed once.".into(),
            Answer::Step { .. } => "Denied.".into(),
            Answer::Secret { name, kept, .. } => format!("{name} · {kept}"),
        }
    }
}

// ---- state -----------------------------------------------------------------------------------------------------------

/// The answer picked for a step, pinned to exactly the one drawn.
#[derive(Debug, Clone, PartialEq)]
struct Pick {
    id: i64,
    digest: String,
    allow: bool,
}

/// What a laid-out line is, for its style.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Say {
    Who,
    Text,
    Quiet,
    Failed,
    Running,
}

#[derive(Debug, Default)]
pub struct Direct {
    pub list: Option<Vec<DirectChatSummary>>,
    selected: usize,
    /// The chat open, and it as last read.
    pub id: Option<String>,
    pub chat: Option<DirectChatDetail>,
    /// Opened from the list: Esc goes back to it.
    from_list: bool,
    /// The one read (of the list, or of the chat) whose reply is waited for: any other is late, and dropped. And
    /// whether something changed since it left.
    wanted: Option<u64>,
    again: bool,
    /// Lines back from the newest.
    back: usize,
    lines: Option<(usize, Vec<(String, Say)>)>,
    pub find: Option<Search>,
    pub problem: Option<String>,
    pick: Option<Pick>,
    step_at: usize,
    /// How much of the step's text was drawn, from its top without a gap: (width it was laid out at, lines), and the
    /// lines shown at once.
    step_seen: (usize, usize),
    step_page: usize,
    /// The step whose end was drawn.
    step_read: Option<(i64, String)>,
    pub value: Value,
    /// The card the value is typed for, and the destination picked on it.
    card: String,
    choice: Option<String>,
    pub sending: bool,
}

/// What this chat waits on this person for.
#[derive(Debug, Clone, PartialEq)]
pub enum Ask {
    Step(TurboRequest, usize),
    Secret(String, DirectChatSecretCard),
}

pub fn ask(chat: &DirectChatDetail) -> Option<Ask> {
    if let Some(pending) = chat.guardrails.as_ref().map(|g| &g.pending) {
        if let Some(step) = pending.first() {
            return Some(Ask::Step(step.clone(), pending.len()));
        }
    }
    let turn = chat.turns.last()?;
    // A card without a name is named on the web, or by sending `/secret NAME` here.
    let card = turn
        .secret_card
        .as_ref()
        .filter(|c| c.result.is_none() && c.ask_name.is_none())?;
    Some(Ask::Secret(turn.id.clone(), card.clone()))
}

/// Where the value can go, as the web card offers it: (route word, words), the one picked, and whether it replaces a
/// saved value.
pub struct Destinations {
    pub choices: Vec<(&'static str, String)>,
    pub at: usize,
    pub replacing: bool,
    store: &'static str,
}

pub fn destinations(card: &DirectChatSecretCard, picked: Option<&str>) -> Destinations {
    let saved = card.reuse.as_deref().or(card.replace_at.as_deref());
    let store = match saved {
        Some("Project .env") => "env",
        Some(s) if s.starts_with("GitHub") => "github",
        _ => "local",
    };
    let mut choices: Vec<(&'static str, String)> = vec![];
    if let Some(reuse) = &card.reuse {
        choices.push(("reuse", format!("Use saved · {}", clean(reuse))));
        choices.push((store, format!("Replace · {}", clean(reuse))));
    } else {
        choices.push(("run", "This run only".into()));
        if card.replace.is_some() {
            choices.push(("env", "Project .env".into()));
        }
        if let Some(local) = &card.local {
            choices.push(("local", clean(local)));
        }
        if card.github.is_some() {
            choices.push(("github", "GitHub repo secret".into()));
        }
    }
    let of = |key: &str| choices.iter().position(|(k, _)| *k == key);
    let at = picked
        .and_then(of)
        .or_else(|| of("reuse"))
        .or_else(|| saved.and_then(|_| of(store)))
        .or_else(|| of("local"))
        .unwrap_or(0);
    let replacing = match choices[at].0 {
        "env" => card.replace == Some(true),
        "local" => card.local_saved == Some(true),
        "github" => store == "github",
        _ => false,
    };
    Destinations {
        choices,
        at,
        replacing,
        store,
    }
}

/// The chat a listed ask opens (`/direct-chats/<id>`), if it is one.
pub fn chat_of(item: Option<&Item>) -> Option<String> {
    let id = item?.need.as_ref()?.href.strip_prefix("/direct-chats/")?;
    (id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())).then(|| id.to_string())
}

/// The next request's number.
fn next(app: &mut App) -> u64 {
    app.direct_gen += 1;
    app.direct_gen
}

/// The number of a read whose reply is now the only one waited for.
fn want(app: &mut App) -> u64 {
    let gen = next(app);
    app.direct.wanted = Some(gen);
    gen
}

/// Another computer's console: its acts don't go through this terminal, so nor do its chats.
fn elsewhere(app: &mut App) -> bool {
    let remote = app.remote_badge.is_some();
    if remote {
        app.say(Tone::Refused, "Open Direct Chats in the browser there.");
    }
    remote
}

/// The list of chats.
pub fn open_list(app: &mut App) -> Vec<Effect> {
    if elsewhere(app) {
        return vec![];
    }
    app.direct = Direct::default();
    app.status = None;
    app.mode = Mode::DirectChat;
    vec![Effect::ListDirectChats(want(app))]
}

/// One chat, read now and followed while it is open.
pub fn open(app: &mut App, id: String) -> Vec<Effect> {
    if elsewhere(app) {
        return vec![];
    }
    app.direct = Direct {
        from_list: app.mode == Mode::DirectChat && app.direct.list.is_some(),
        list: app.direct.list.take(),
        selected: app.direct.selected,
        // Its last answer is still on its way: nothing more is sent until that one is back.
        sending: app.direct_answers.iter().any(|sent| sent.chat == id),
        id: Some(id),
        ..Direct::default()
    };
    app.mode = Mode::DirectChat;
    let mut fx = read(app);
    fx.push(Effect::Watch(app.rooms()));
    fx
}

/// The room that says this chat changed, while it is open.
pub fn room(app: &App) -> Option<String> {
    let id = app.direct.id.as_ref()?;
    (app.mode == Mode::DirectChat).then(|| format!("direct-chat:{id}"))
}

/// Read the open chat (once at a time: a change that comes meanwhile is read right after).
pub fn read(app: &mut App) -> Vec<Effect> {
    if app.mode != Mode::DirectChat {
        return vec![];
    }
    let Some(chat) = app.direct.id.clone() else {
        return vec![];
    };
    if app.direct.wanted.is_some() {
        app.direct.again = true;
        return vec![];
    }
    let gen = want(app);
    vec![Effect::FetchDirectChat(ChatAsk { chat, gen })]
}

pub fn got(
    app: &mut App,
    asked: ChatAsk,
    result: Result<DirectChatDetail, ApiError>,
) -> Vec<Effect> {
    if app.direct.wanted != Some(asked.gen) {
        return vec![];
    }
    app.direct.wanted = None;
    match result {
        Ok(chat) => {
            app.direct.lines = None;
            if app.direct.chat.replace(chat).is_none() {
                app.direct.problem = None;
            }
            let (step, card) = match app.direct.chat.as_ref().and_then(ask) {
                Some(Ask::Step(s, _)) => (Some((s.id, s.digest)), None),
                Some(Ask::Secret(_, c)) => (None, Some(c.id)),
                None => (None, None),
            };
            let d = &mut app.direct;
            // Another request: neither the value (guard) nor the destination picked was for it.
            if card.is_some_and(|id| id != std::mem::replace(&mut d.card, id.clone())) {
                d.value.wipe();
                d.choice = None;
            }
            if d.pick.as_ref().map(|p| (p.id, p.digest.clone())) != step {
                d.pick = None;
            }
            if step.is_none() || d.step_read != step {
                d.step_read = None;
                d.step_at = 0;
                d.step_seen = (0, 0);
            }
        }
        Err(ApiError::SessionEnded) => return app.failed_pub(ApiError::SessionEnded),
        Err(e) => {
            // What was read may no longer be so: nothing on it can be answered until it is read again.
            app.direct.chat = None;
            app.direct.value.wipe();
            app.direct.problem = Some(clean(&match e {
                ApiError::Refused(words) | ApiError::Contract(words) => words,
                _ => "Couldn't read this chat. Check your connection.".into(),
            }));
        }
    }
    if std::mem::take(&mut app.direct.again) {
        return read(app);
    }
    vec![]
}

pub fn answered(app: &mut App, sent: ChatAsk, result: Result<ActOutcome, ApiError>) -> Vec<Effect> {
    // Each answer comes back once: a reply no answer waits for changes nothing.
    let Some(at) = app.direct_answers.iter().position(|a| *a == sent) else {
        return vec![];
    };
    app.direct_answers.remove(at);
    let here = app.direct.id.as_ref() == Some(&sent.chat);
    let problem = match result {
        Ok(ActOutcome::Done(words)) => {
            app.say(Tone::Said, words);
            None
        }
        Ok(ActOutcome::Refused(words)) => Some(clean(&words)),
        Err(ApiError::SessionEnded) => return app.failed_pub(ApiError::SessionEnded),
        Err(ApiError::Refused(words)) => Some(clean(&words)),
        Ok(_) | Err(_) => Some(UNSURE.into()),
    };
    if !here {
        if let Some(words) = problem {
            app.say(Tone::Refused, words);
        }
        return vec![];
    }
    app.direct.sending = false;
    app.direct.pick = None;
    app.direct.problem = problem;
    // A read that left before the answer was in would show what was just answered: only one that leaves now counts.
    app.direct.wanted = None;
    app.direct.again = false;
    read(app)
}

/// The connection was lost: a value half typed isn't kept for whatever answers next.
pub fn lost(app: &mut App) {
    if app.direct.value.typing {
        app.direct.value.wipe();
        app.direct.problem = Some(LOST.into());
    }
}

/// After every key, click and message: a value is held only while its own card is open on this screen.
pub fn guard(app: &mut App) {
    let here = app.mode == Mode::DirectChat
        && matches!(app.direct.chat.as_ref().and_then(ask), Some(Ask::Secret(_, c)) if c.id == app.direct.card);
    if !here && (app.direct.value.typing || !app.direct.value.is_empty()) {
        app.direct.value.wipe();
    }
}

/// A key that only edits the value being typed. It is never dropped for a frame still to come (a value missing one
/// character is a wrong value); Enter and Tab wait for the card as drawn, like every answer.
pub fn edits_value(app: &App, key: &KeyEvent) -> bool {
    app.mode == Mode::DirectChat
        && app.direct.value.typing
        && matches!(key.code, KeyCode::Char(_) | KeyCode::Backspace)
}

/// A chat with no live stream (or a read that failed) is read on a timer while it is open.
pub fn tick(app: &mut App) -> Vec<Effect> {
    if app.live_up && app.direct.chat.is_some() {
        return vec![];
    }
    read(app)
}

pub fn got_list(app: &mut App, gen: u64, result: Result<DirectChatsList, ApiError>) -> Vec<Effect> {
    if app.direct.wanted != Some(gen) {
        return vec![];
    }
    app.direct.wanted = None;
    match result {
        Ok(list) if list.available || list.problem.is_none() => {
            let last = list.threads.len().saturating_sub(1);
            app.direct.selected = app.direct.selected.min(last);
            app.direct.list = Some(list.threads);
        }
        Ok(list) => app.direct.problem = list.problem.as_deref().map(clean),
        Err(ApiError::SessionEnded) => return app.failed_pub(ApiError::SessionEnded),
        Err(_) => {
            app.direct.problem = Some("Couldn't read your chats. Check your connection.".into())
        }
    }
    vec![]
}

/// What is on screen to act on, for the frame that drew it (App::dialog_key). Never the value.
pub fn drawn_key(d: &Direct) -> String {
    let what = match d.chat.as_ref().and_then(ask) {
        Some(Ask::Step(s, _)) => format!("step {} {} {:?}", s.id, s.digest, d.pick),
        Some(Ask::Secret(_, c)) => {
            let to = destinations(&c, d.choice.as_deref());
            format!(
                "secret {c:?} {} {}",
                to.choices[to.at].0,
                d.value.typing && c.id == d.card
            )
        }
        None => String::new(),
    };
    format!("DirectChat {:?} {} {what}", d.id, d.sending)
}

// ---- keys ------------------------------------------------------------------------------------------------------------

pub fn close(app: &mut App) -> Vec<Effect> {
    app.direct.value.wipe();
    app.mode = Mode::Normal;
    app.direct = Direct::default();
    vec![Effect::Watch(app.rooms())]
}

pub fn key(app: &mut App, key: KeyEvent) -> Vec<Effect> {
    if app.direct.value.typing {
        return value_key(app, key);
    }
    let plain = !key
        .modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
    if app.direct.find.as_ref().is_some_and(|s| s.typing) {
        return find_key(app, key, plain);
    }
    if !plain {
        return vec![];
    }
    let d = &mut app.direct;
    match key.code {
        KeyCode::Esc if d.pick.take().is_some() => return vec![],
        KeyCode::Esc if d.find.take().is_some() => return vec![],
        KeyCode::Esc if d.id.is_some() && d.from_list => {
            let selected = d.selected;
            let mut fx = open_list(app);
            app.direct.selected = selected;
            fx.push(Effect::Watch(app.rooms()));
            return fx;
        }
        KeyCode::Esc => return close(app),
        KeyCode::Char('/') => {
            d.find = Some(Search {
                query: String::new(),
                typing: true,
                at: 0,
                count: 0,
            });
            return vec![];
        }
        KeyCode::Char('n') if d.find.is_some() => {
            step_find(d, 1);
            return vec![];
        }
        KeyCode::Char('N') if d.find.is_some() => {
            step_find(d, -1);
            return vec![];
        }
        _ => {}
    }
    if d.id.is_none() {
        let shown = listed(d).len();
        match key.code {
            KeyCode::Char('j') | KeyCode::Down => {
                d.selected = (d.selected + 1).min(shown.saturating_sub(1))
            }
            KeyCode::Char('k') | KeyCode::Up => d.selected = d.selected.saturating_sub(1),
            KeyCode::Enter => {
                if let Some(id) = listed(d).get(d.selected).map(|c| c.id.clone()) {
                    return open(app, id);
                }
            }
            _ => {}
        }
        return vec![];
    }
    let ask = d.chat.as_ref().and_then(ask);
    match key.code {
        KeyCode::PageUp | KeyCode::Char('u') => d.back = d.back.saturating_add(8),
        KeyCode::PageDown | KeyCode::Char('d') => d.back = d.back.saturating_sub(8),
        KeyCode::End | KeyCode::Char('G') => d.back = 0,
        // A long step is read with the same keys as any other terms; a chat with nothing to read scrolls.
        KeyCode::Char('j') | KeyCode::Down if matches!(ask, Some(Ask::Step(..))) => d.step_at += 1,
        KeyCode::Char('k') | KeyCode::Up if matches!(ask, Some(Ask::Step(..))) => {
            d.step_at = d.step_at.saturating_sub(1)
        }
        KeyCode::Char(' ') if matches!(ask, Some(Ask::Step(..))) => d.step_at += d.step_page.max(1),
        KeyCode::Char('k') | KeyCode::Up => d.back = d.back.saturating_add(1),
        KeyCode::Char('j') | KeyCode::Down => d.back = d.back.saturating_sub(1),
        _ if d.sending => {}
        _ => match ask {
            Some(Ask::Step(step, _)) => return step_key(app, key.code, step),
            Some(Ask::Secret(turn, card)) => return card_key(app, key.code, turn, card),
            None => {}
        },
    }
    vec![]
}

fn send(app: &mut App, answer: Answer) -> Vec<Effect> {
    app.direct.problem = None;
    app.direct.sending = true;
    let chat = app.direct.id.clone().unwrap_or_default();
    let gen = next(app);
    let ask = ChatAsk { chat, gen };
    app.direct_answers.push(ask.clone());
    vec![Effect::DirectAnswer { ask, answer }]
}

fn step_key(app: &mut App, code: KeyCode, step: TurboRequest) -> Vec<Effect> {
    let d = &mut app.direct;
    let allow = match code {
        KeyCode::Char('1') => true,
        KeyCode::Char('2' | 'b') => false,
        KeyCode::Enter => {
            // Only the step picked, as it was drawn; anything else was cleared when the chat was read again.
            let Some(pick) = d
                .pick
                .take()
                .filter(|p| p.id == step.id && p.digest == step.digest)
            else {
                return vec![];
            };
            return send(
                app,
                Answer::Step {
                    id: pick.id,
                    digest: pick.digest,
                    allow: pick.allow,
                },
            );
        }
        _ => return vec![],
    };
    d.problem = None;
    if allow && step_text(&step).hidden {
        d.problem =
            Some("Toolroll can't show the full input. Only Don't allow is available.".into());
    } else if allow && d.step_read.as_ref() != Some(&(step.id, step.digest.clone())) {
        d.problem = Some("Read it to the end first (j or Space).".into());
    } else {
        d.pick = Some(Pick {
            id: step.id,
            digest: step.digest,
            allow,
        });
    }
    vec![]
}

fn card_key(app: &mut App, code: KeyCode, turn: String, card: DirectChatSecretCard) -> Vec<Effect> {
    let d = &mut app.direct;
    match code {
        KeyCode::Tab | KeyCode::BackTab => turn_destination(d, &card, code == KeyCode::BackTab),
        KeyCode::Char('b') => return answer_card(app, turn, card, true),
        KeyCode::Enter => {
            let to = destinations(&card, d.choice.as_deref());
            if to.choices[to.at].0 == "reuse" {
                return answer_card(app, turn, card, false);
            }
            d.value.wipe();
            d.problem = None;
            d.card = card.id;
            d.value.typing = true;
        }
        _ => {}
    }
    vec![]
}

fn turn_destination(d: &mut Direct, card: &DirectChatSecretCard, back: bool) {
    let to = destinations(card, d.choice.as_deref());
    let n = to.choices.len();
    let at = if back { to.at + n - 1 } else { to.at + 1 } % n;
    d.choice = Some(to.choices[at].0.to_string());
    if to.choices[at].0 == "reuse" {
        d.value.wipe();
    }
}

/// Every key while the value is typed: nothing here moves, finds or acts but Tab, Enter and Esc.
fn value_key(app: &mut App, key: KeyEvent) -> Vec<Effect> {
    let Some(Ask::Secret(turn, card)) = app.direct.chat.as_ref().and_then(ask) else {
        app.direct.value.wipe();
        return vec![];
    };
    let d = &mut app.direct;
    let ctrl = key
        .modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
    match key.code {
        KeyCode::Esc => {
            d.value.wipe();
            d.problem = None;
        }
        KeyCode::Tab | KeyCode::BackTab => turn_destination(d, &card, key.code == KeyCode::BackTab),
        KeyCode::Enter if d.value.is_empty() => d.problem = Some("Type the value first.".into()),
        KeyCode::Enter => return answer_card(app, turn, card, false),
        KeyCode::Backspace => {
            d.value.text.pop();
        }
        KeyCode::Char('u') if ctrl => d.value.text.zeroize(),
        KeyCode::Char(c) if !ctrl => {
            d.problem = (!d.value.push(c)).then(|| VALUE_WORDS.into());
        }
        _ => {}
    }
    vec![]
}

/// Pasted text: into the value field only, as one line (a copied value's line end isn't part of it).
pub fn paste(app: &mut App, pasted: &str) {
    if !app.direct.value.typing {
        if let Some(find) = app.direct.find.as_mut().filter(|f| f.typing) {
            let room = MAX_QUERY.saturating_sub(find.query.chars().count());
            find.query.extend(clean(pasted).chars().take(room));
            step_find(&mut app.direct, 0);
        }
        return;
    }
    let fits = pasted
        .trim_end_matches(['\r', '\n'])
        .chars()
        .all(|c| app.direct.value.push(c));
    // Part of a value is no value: all of it, or nothing.
    app.direct.problem = (!fits).then(|| VALUE_WORDS.into());
    if !fits {
        app.direct.value.text.zeroize();
    }
}

fn answer_card(
    app: &mut App,
    turn: String,
    card: DirectChatSecretCard,
    decline: bool,
) -> Vec<Effect> {
    let d = &mut app.direct;
    let to = destinations(&card, d.choice.as_deref());
    let (key, words) = &to.choices[to.at];
    let typed = !decline && *key != "reuse";
    let kept = if decline {
        "Declined".into()
    } else if let Some(reuse) = &card.reuse {
        clean(reuse)
    } else if let ("github", Some(repo)) = (*key, &card.github) {
        format!("GitHub repo secret · {}", clean(repo))
    } else {
        words.clone()
    };
    let value = typed.then(|| d.value.take());
    d.value.wipe();
    send(
        app,
        Answer::Secret {
            turn,
            card: card.id,
            name: clean(&card.name),
            destination: match *key {
                _ if decline => "decline".into(),
                "reuse" if to.store != "github" => format!("reuse-{}", to.store),
                key => key.into(),
            },
            value,
            replace: typed && to.replacing,
            github: card.github.filter(|_| !decline && *key == "github"),
            kept,
        },
    )
}

fn listed(d: &Direct) -> Vec<&DirectChatSummary> {
    let q = d
        .find
        .as_ref()
        .map(|f| f.query.to_lowercase())
        .unwrap_or_default();
    d.list
        .iter()
        .flatten()
        .filter(|c| {
            format!("{} {}", c.title, c.project)
                .to_lowercase()
                .contains(&q)
        })
        .collect()
}

fn find_key(app: &mut App, key: KeyEvent, plain: bool) -> Vec<Effect> {
    let d = &mut app.direct;
    let Some(find) = d.find.as_mut() else {
        return vec![];
    };
    match key.code {
        KeyCode::Esc => {
            d.find = None;
            return vec![];
        }
        KeyCode::Enter => {
            find.typing = false;
            return vec![];
        }
        KeyCode::Backspace => {
            find.query.pop();
        }
        KeyCode::Char(c) if plain && !c.is_control() && find.query.chars().count() < MAX_QUERY => {
            find.query.push(c)
        }
        _ => return vec![],
    }
    find.at = 0;
    step_find(d, 0);
    vec![]
}

/// Move among the matches and bring the current one into view (in the list, typing narrows it instead).
fn step_find(d: &mut Direct, by: i64) {
    if d.id.is_none() {
        d.selected = 0;
        return;
    }
    let (Some(find), Some((_, lines))) = (d.find.as_mut(), &d.lines) else {
        return;
    };
    let text: Vec<String> = lines.iter().map(|(t, _)| t.clone()).collect();
    let found = matching(&text, &find.query);
    find.count = found.len();
    if found.is_empty() {
        find.at = 0;
        return;
    }
    find.at = (find.at as i64 + by).rem_euclid(found.len() as i64) as usize;
    d.back = lines.len().saturating_sub(found[find.at] + 2);
}

// ---- the step's words ------------------------------------------------------------------------------------------------

pub struct StepText {
    pub text: String,
    pub reason: String,
    pub hidden: bool,
}

/// The whole input as inert text (turbo-card.tsx stepText): the command or file first, then every other field.
pub fn step_text(step: &TurboRequest) -> StepText {
    use serde_json::Value as Json;
    fn readable(value: &Json, indent: &str) -> String {
        let row = |label: String, item: &Json| {
            let nested = item.is_object() || item.is_array();
            let deeper = format!("{indent}  ");
            format!(
                "{indent}{label}{}{}",
                if nested { ":\n" } else { ": " },
                readable(item, &deeper)
            )
        };
        let rows: Vec<String> = match value {
            Json::String(s) if s.is_empty() => return "(empty text)".into(),
            Json::String(s) => return s.clone(),
            Json::Array(a) if a.is_empty() => return "(empty list)".into(),
            Json::Object(o) if o.is_empty() => return "(no fields)".into(),
            Json::Array(a) => a
                .iter()
                .enumerate()
                .map(|(i, v)| row((i + 1).to_string(), v))
                .collect(),
            Json::Object(o) => o.iter().map(|(k, v)| row(k.clone(), v)).collect(),
            other => return other.to_string(),
        };
        rows.join("\n")
    }
    let hidden = |reason: &str| StepText {
        text: step.title.clone(),
        reason: reason.into(),
        hidden: true,
    };
    if step.hidden {
        return hidden(if step.reason.is_empty() {
            &step.detail
        } else {
            &step.reason
        });
    }
    let parsed = serde_json::from_str::<Json>(&step.detail).ok();
    let parts = parsed.as_ref().and_then(|p| {
        let tool = p.get("tool")?.as_str().filter(|t| !t.is_empty())?;
        Some((tool, p.get("input")?))
    });
    let Some((tool, input)) = parts else {
        return hidden("Toolroll couldn't show the full input.");
    };
    let split = |name: &str| -> Option<(String, String)> {
        let main = input.get(name)?.as_str()?.to_string();
        let mut rest = input.as_object()?.clone();
        rest.remove(name);
        let more = if rest.is_empty() {
            String::new()
        } else {
            format!("\n{}", readable(&Json::Object(rest), ""))
        };
        Some((main, more))
    };
    let text = match tool {
        "Bash" => split("command")
            .filter(|(main, _)| !main.is_empty())
            .map(|(main, more)| main + &more),
        "Read" | "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => {
            split("file_path").map(|(main, more)| format!("{tool} {main}{more}"))
        }
        _ => None,
    }
    .unwrap_or_else(|| format!("{tool}\n{}", readable(input, "")));
    StepText {
        text,
        reason: step.reason.clone(),
        hidden: false,
    }
}

/// A line as it is, with whatever can't be seen written out: nothing a person allows is hidden from them.
pub fn exact(line: &str) -> String {
    let mut out = String::new();
    for c in line.chars() {
        let unseen = c.is_control()
            || (c != ' ' && c.is_whitespace())
            || clean(c.encode_utf8(&mut [0; 4])).is_empty()
            // The rest of what Unicode draws as nothing (Default_Ignorable_Code_Point).
            || matches!(c, '\u{ad}' | '\u{34f}' | '\u{115f}'..='\u{1160}' | '\u{17b4}'..='\u{17b5}'
                | '\u{180b}'..='\u{180f}' | '\u{2061}'..='\u{206f}' | '\u{3164}' | '\u{fe00}'..='\u{fe0f}'
                | '\u{ffa0}' | '\u{fff0}'..='\u{fff8}' | '\u{e0000}'..='\u{e0fff}');
        match c {
            '\t' => out.push_str("    "),
            c if unseen => out.push_str(&format!("<U+{:04X}>", c as u32)),
            c => out.push(c),
        }
    }
    out
}

// ---- drawing -----------------------------------------------------------------------------------------------------------

fn lay_out(chat: &DirectChatDetail, w: usize) -> Vec<(String, Say)> {
    let mut out: Vec<(String, Say)> = vec![];
    let agent = chat
        .thread
        .provider_label
        .as_deref()
        .map(clean)
        .unwrap_or_else(|| toolroll_api::agent_display_name(&chat.thread.provider));
    let put = |out: &mut Vec<(String, Say)>, text: &str, say: Say| {
        for line in text.trim_end().split('\n') {
            out.extend(wrap(&clean(line), w).into_iter().map(|l| (l, say)));
        }
    };
    for turn in &chat.turns {
        if !out.is_empty() {
            out.push((String::new(), Say::Text));
        }
        if !turn.user_prompt.trim().is_empty() {
            out.push(("You".into(), Say::Who));
            put(&mut out, &turn.user_prompt, Say::Text);
            out.push((String::new(), Say::Text));
        }
        out.push((agent.clone(), Say::Who));
        if !turn.assistant_text.trim().is_empty() {
            put(&mut out, &turn.assistant_text, Say::Text);
        }
        if let Some(words) = turn.error_text.as_deref().filter(|w| !w.trim().is_empty()) {
            put(
                &mut out,
                &format!("{} {words}", marks().failed),
                Say::Failed,
            );
        }
        // The one line an answered (or expired) secret request leaves.
        if let Some(card) = turn.secret_card.as_ref() {
            let name = Some(&card.name)
                .filter(|n| !n.is_empty())
                .unwrap_or(&card.label);
            if let Some(result) = card.result.as_ref() {
                put(&mut out, &format!("{name} · {result}"), Say::Quiet);
            } else if card.ask_name.is_some() {
                let words = "Name the secret, like /secret STRIPE_KEY";
                put(&mut out, words, Say::Quiet);
            }
        }
        if turn.status == "running" {
            let doing = turn.tools.iter().rev().find(|t| t.status == "running");
            let words = doing.map_or("Working…".into(), |t| {
                format!("{} {}", t.name, t.detail.replace('\n', " "))
            });
            out.push((
                fit(&format!("{} {}", marks().running, clean(&words)), w),
                Say::Running,
            ));
        }
    }
    if out.is_empty() {
        out.push(("Nothing here yet.".into(), Say::Quiet));
    }
    out
}

/// At most `n` of these lines, the last then saying there was more.
fn cut(mut lines: Vec<Line<'static>>, n: usize) -> Vec<Line<'static>> {
    if lines.len() > n {
        lines.truncate(n.saturating_sub(1));
        if n > 0 {
            lines.push(Line::from(Span::styled("  …", dim())));
        }
    }
    lines
}

/// What the open request takes at the foot of the chat: its lines, and (for a step) which of its text's lines they
/// show, of how many. In `room` rows (6 or more) what explains is cut first, never what is answered or what a value
/// replaces; a step always fits.
fn card_lines(
    d: &Direct,
    ask: &Ask,
    w: usize,
    room: usize,
) -> (Vec<Line<'static>>, std::ops::Range<usize>, usize) {
    let head = |title: &str, right: String| {
        let title = fit(&clean(title), w.saturating_sub(4 + width(&right)));
        let pad = w.saturating_sub(2 + width(&title) + width(&right));
        Line::from(vec![
            Span::styled(format!("{} ", marks().needs), needs_you()),
            Span::styled(title, ink()),
            Span::raw(" ".repeat(pad)),
            Span::styled(right, dim()),
        ])
    };
    let quiet = |text: &str| -> Vec<Line<'static>> {
        wrap(&clean(text), w.saturating_sub(2))
            .into_iter()
            .map(|l| Line::from(Span::styled(format!("  {l}"), dim())))
            .collect()
    };
    match ask {
        Ask::Step(step, count) => {
            let shown = step_text(step);
            let body: Vec<String> = shown
                .text
                .split('\n')
                .flat_map(|l| chunks(&exact(l), w.saturating_sub(2)))
                .collect();
            // The conversation keeps four rows where there are that many. The step's own text is what must be whole.
            let room = room.saturating_sub(4).max(6);
            let reason = cut(quiet(&shown.reason), room.saturating_sub(4).min(4));
            let visible = room.saturating_sub(reason.len() + 3).max(1);
            // Never past what was drawn: a page skipped isn't a page read.
            let seen = if d.step_seen.0 == w { d.step_seen.1 } else { 0 };
            let at = d.step_at.min(seen).min(body.len().saturating_sub(visible));
            let end = (at + visible).min(body.len());
            let mut lines = vec![head(
                "Allow this step?",
                if *count > 1 {
                    format!("1 of {count}")
                } else {
                    String::new()
                },
            )];
            lines.extend(body[at..end].iter().map(|l| Line::raw(format!("  {l}"))));
            if end < body.len() {
                lines.push(Line::from(Span::styled(
                    format!("  ↓ {} more lines: j or Space reads on", body.len() - end),
                    ink(),
                )));
            }
            lines.extend(reason);
            let option = |n: &str, words: &str, allow: bool| {
                let on = d.pick.as_ref().is_some_and(|p| p.allow == allow);
                Span::styled(
                    format!(" {}{n} {words} ", if on { "› " } else { "" }),
                    if on { selected() } else { ink() },
                )
            };
            let mut options = vec![Span::raw(" ")];
            if !shown.hidden {
                options.extend([option("1", "Allow once", true), Span::raw("  ")]);
            }
            options.push(option("2", "Don't allow", false));
            lines.push(Line::from(options));
            (lines, at..end, body.len())
        }
        Ask::Secret(_, card) => {
            let to = destinations(card, d.choice.as_deref());
            let (key, words) = &to.choices[to.at];
            let mut lines = vec![];
            if to.replacing {
                lines.extend(quiet(&format!("This replaces the saved {}.", card.name)));
            }
            if let ("github", Some(repo)) = (*key, &card.github) {
                lines.extend(quiet(&format!(
                    "Save to {repo} without sharing the value with the agent."
                )));
            }
            if *key != "reuse" {
                let cells = w.saturating_sub(16);
                let typing = d.value.typing && d.card == card.id;
                let dots = if typing {
                    d.value.text.chars().count().min(cells)
                } else {
                    0
                };
                // A field is its fill, or its underline where a theme has none.
                let field = field().add_modifier(Modifier::UNDERLINED);
                let mut row = vec![
                    Span::styled("  Value        ", dim()),
                    Span::styled("•".repeat(dots), field),
                ];
                if typing {
                    row.push(Span::styled("▏", ink().patch(field)));
                }
                row.push(Span::styled(" ".repeat(cells.saturating_sub(dots)), field));
                lines.push(Line::from(row));
            }
            lines.push(Line::from(vec![
                Span::styled("  Destination  ", dim()),
                Span::raw(fit(words, w.saturating_sub(16))),
            ]));
            let why = quiet(card.why.as_deref().unwrap_or_default());
            let why = cut(why, room.saturating_sub(lines.len() + 1));
            lines.splice(0..0, why);
            lines.insert(0, head(&card.label, clean(&card.name)));
            (lines, 0..0, 0)
        }
    }
}

/// The keys that work now, the primary one first.
fn foot(d: &Direct, ask: Option<&Ask>, w: usize) -> Line<'static> {
    if let Some(find) = &d.find {
        let found = match (find.query.is_empty() || d.id.is_none(), find.count) {
            (true, _) => String::new(),
            (_, 0) => "  no match".into(),
            (_, n) => format!("  {} of {n}", find.at + 1),
        };
        let keys = if find.typing {
            "  ⏎ keeps it · Esc leaves"
        } else if d.id.is_none() {
            "  ⏎ opens · Esc clears"
        } else {
            "  n next · N previous · Esc leaves"
        };
        return Line::from(vec![
            Span::styled("Find: ", ink()),
            Span::raw(fit(&clean(&find.query), 30)),
            Span::styled(if find.typing { "▏" } else { "" }, ink()),
            Span::styled(format!("{found}{keys}"), dim()),
        ]);
    }
    let esc = if d.from_list && d.id.is_some() {
        "Back"
    } else {
        "Close"
    };
    let keys: Vec<(&str, &str)> = match ask {
        _ if d.sending => vec![("Esc", esc)],
        Some(Ask::Step(..)) => match &d.pick {
            Some(p) if p.allow => vec![("Enter", "Allow once"), ("Esc", "Back")],
            Some(_) => vec![("Enter", "Don't allow"), ("Esc", "Back")],
            None => vec![("1-2", "Pick an answer"), ("PgUp", "Scroll"), ("Esc", esc)],
        },
        Some(Ask::Secret(_, card)) => {
            let to = destinations(card, d.choice.as_deref());
            // One place it can go: nothing to change.
            let tab = if to.choices.len() > 1 {
                ("Tab", "Destination")
            } else {
                ("", "")
            };
            if d.value.typing {
                vec![("Enter", "Save securely"), tab, ("Esc", "Clear")]
            } else {
                let act = if to.choices[to.at].0 == "reuse" {
                    "Continue"
                } else {
                    "Type the value"
                };
                vec![("Enter", act), tab, ("b", "Not now"), ("Esc", esc)]
            }
        }
        None if d.id.is_none() => vec![("Enter", "Open"), ("/", "Find"), ("Esc", esc)],
        None => vec![("j/k", "Scroll"), ("/", "Find"), ("Esc", esc)],
    };
    let mut spans = vec![];
    for (k, words) in keys.into_iter().filter(|(k, _)| !k.is_empty()) {
        if !spans.is_empty() {
            spans.push(Span::raw("  "));
        }
        spans.extend(sheet::act(k, words, k == "Enter"));
    }
    crate::view::fit_line(Line::from(spans), w)
}

fn state_words(chat: &DirectChatSummary) -> &'static str {
    match chat.last_status.as_deref() {
        _ if chat.running => "Working",
        Some("failed") => status::FAILED.word,
        Some("stopped" | "interrupted") => status::STOPPED.word,
        Some("completed") => "Done",
        _ => "",
    }
}

/// Nothing here can be acted on at this size, and it says so.
fn too_small(f: &mut Frame, app: &mut App, inner: Rect) {
    app.drawn_dialog = None;
    let words = "Make the window bigger to answer here.";
    f.render_widget(Paragraph::new(words), inner);
}

pub fn draw(f: &mut Frame, app: &mut App, area: Rect) {
    let r = Rect {
        width: area.width.saturating_sub(4).min(98),
        height: match app.direct.id {
            Some(_) => area.height.saturating_sub(2),
            // The list takes its own height: its chats, a blank row and the keys.
            None => (listed(&app.direct).len().max(3) as u16)
                .saturating_add(4)
                .min(area.height.saturating_sub(2)),
        },
        ..area
    };
    let r = Rect {
        x: area.x + (area.width - r.width) / 2,
        y: area.y + 1,
        ..r
    };
    let block = crate::view::dialog(
        f,
        r,
        if app.direct.id.is_some() {
            " Direct Chat "
        } else {
            " Direct Chats "
        },
    );
    let inner = block.inner(r);
    f.render_widget(block, r);
    let w = usize::from(inner.width);
    let least = if app.direct.id.is_some() { 14 } else { 4 };
    if inner.height < least || w < 40 {
        return too_small(f, app, inner);
    }
    let row = |y: u16, height: u16| Rect {
        y: inner.y + y,
        height,
        ..inner
    };
    let ask = app.direct.chat.as_ref().and_then(ask);
    // Foot, up from the keys: a problem's words, the request, and the conversation in what's left.
    let said = match (&app.direct.problem, app.direct.sending) {
        (_, true) => vec![Line::from(Span::styled("Sending…", dim()))],
        (Some(words), _) => wrap(words, w)
            .into_iter()
            .map(|l| Line::from(Span::styled(l, failed())))
            .collect(),
        _ => vec![],
    };
    let said = cut(said, 2);
    let mut bottom = inner.height - 2;
    if !said.is_empty() {
        bottom -= said.len() as u16 + 1;
    }
    let card = ask.as_ref().map(|ask| {
        let room = usize::from(bottom - 3);
        (ask, card_lines(&app.direct, ask, w, room), room)
    });
    if card
        .as_ref()
        .is_some_and(|(_, (lines, ..), room)| lines.len() > *room)
    {
        return too_small(f, app, inner);
    }
    f.render_widget(
        Paragraph::new(foot(&app.direct, ask.as_ref(), w)),
        row(inner.height - 1, 1),
    );
    if app.direct.id.is_none() {
        return draw_list(f, app, row(0, inner.height - 2));
    }
    let d = &mut app.direct;
    let Some(chat) = &d.chat else {
        let words = d.problem.clone().unwrap_or_else(|| "Reading…".into());
        f.render_widget(Paragraph::new(wrap(&words, w).join("\n")), row(0, 3));
        return;
    };
    // Head: the chat, then its agent, project and what runs without asking.
    let mut facts = vec![
        chat.thread
            .provider_label
            .as_deref()
            .map(clean)
            .unwrap_or_else(|| toolroll_api::agent_display_name(&chat.thread.provider)),
        clean(&chat.thread.project),
    ];
    if let Some(rails) = chat.guardrails.as_ref().filter(|g| g.state != "off") {
        facts.push(clean(&rails.line));
    }
    f.render_widget(
        Paragraph::new(vec![
            sheet::words(&clean(&chat.thread.title), w, ink()),
            sheet::words(&facts.join(" · "), w, dim()),
        ]),
        row(0, 2),
    );
    if !said.is_empty() {
        f.render_widget(Paragraph::new(said), row(bottom + 1, 2));
    }
    if let Some((ask, (lines, shown, total), _)) = card {
        let h = lines.len() as u16;
        bottom -= h;
        f.render_widget(Paragraph::new(lines), row(bottom, h));
        bottom -= 1;
        if let Ask::Step(step, _) = ask {
            d.step_at = shown.start;
            d.step_page = shown.len();
            let before = if d.step_seen.0 == w { d.step_seen.1 } else { 0 };
            d.step_seen = (w, before.max(shown.end));
            if d.step_seen.1 >= total {
                d.step_read = Some((step.id, step.digest.clone()));
            }
        }
    }
    let content = row(3, bottom.saturating_sub(3));
    if !d.lines.as_ref().is_some_and(|(at, _)| *at == w) {
        d.lines = d.chat.as_ref().map(|c| (w, lay_out(c, w)));
    }
    let Some((_, lines)) = &d.lines else { return };
    let h = usize::from(content.height);
    d.back = d.back.min(lines.len().saturating_sub(h));
    let end = lines.len() - d.back;
    let shown: Vec<Line> = lines[end.saturating_sub(h)..end]
        .iter()
        .map(|(text, say)| {
            Line::from(Span::styled(
                text.clone(),
                match say {
                    Say::Who => ink(),
                    Say::Text => Style::default(),
                    Say::Quiet => dim(),
                    Say::Failed => failed(),
                    Say::Running => running(),
                },
            ))
        })
        .collect();
    f.render_widget(Paragraph::new(shown), content);
    if let Some(find) = &d.find {
        highlight(f.buffer_mut(), content, &find.query);
    }
}

fn draw_list(f: &mut Frame, app: &App, area: Rect) {
    let d = &app.direct;
    let w = usize::from(area.width);
    let shown = listed(d);
    if shown.is_empty() {
        let words = match (&d.problem, &d.list) {
            (Some(words), _) => words.as_str(),
            (_, None) => "Reading…",
            (_, Some(all)) if all.is_empty() => "No Direct Chats yet. Press T to start one.",
            _ => "Nothing matches.",
        };
        f.render_widget(Paragraph::new(Span::styled(fit(words, w), dim())), area);
        return;
    }
    let h = usize::from(area.height);
    let top = d.selected.saturating_sub(h.saturating_sub(1));
    let side = if w >= 70 { 30 } else { 18 };
    let rows: Vec<Line> = shown
        .iter()
        .enumerate()
        .skip(top)
        .take(h)
        .map(|(i, chat)| {
            let title = fit(&clean(&chat.title), w - side - 2);
            let facts = fit(
                &format!("{}  {}", clean(&chat.project), state_words(chat)),
                side,
            );
            let pad = w - width(&title) - width(&facts);
            let on = i == d.selected;
            Line::from(vec![
                Span::styled(title, if on { selected() } else { ink() }),
                Span::styled(
                    " ".repeat(pad),
                    if on { selected() } else { Style::default() },
                ),
                Span::styled(facts, if on { selected() } else { dim() }),
            ])
        })
        .collect();
    f.render_widget(Paragraph::new(rows), area);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The value's whole buffer, what was backspaced included, as it lies in memory after a wipe.
    fn buffer(value: &mut Value) -> Vec<u8> {
        // SAFETY: only read, and only after the test filled and `zeroize` wrote every byte of it.
        let vec = unsafe { value.text.as_mut_vec() };
        assert!(vec.is_empty());
        let spare = vec.spare_capacity_mut();
        spare
            .iter()
            .map(|b| unsafe { b.assume_init_read() })
            .collect()
    }

    #[test]
    fn a_value_never_moves_and_a_wipe_clears_what_was_backspaced_too() {
        let mut value = Value::default();
        let (at, room) = (value.text.as_ptr(), value.text.capacity());
        for round in 0..3 {
            while value.push(if round == 1 { 'é' } else { 'x' }) {}
            assert_eq!(value.text.len(), MAX_VALUE);
            // Taken back a character at a time: the bytes are past the end now, where only a whole wipe reaches them.
            while value.text.len() > 10 {
                value.text.pop();
            }
            value.wipe();
            assert!(buffer(&mut value).iter().all(|b| *b == 0));
            assert_eq!((value.text.as_ptr(), value.text.capacity()), (at, room));
        }
        // Sent: the same memory leaves, not a copy of it.
        value.push('x');
        assert_eq!(value.take().expose().as_ptr(), at);
        assert!(value.is_empty());
    }
}
