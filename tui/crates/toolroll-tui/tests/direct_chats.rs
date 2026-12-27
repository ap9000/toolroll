//! Direct Chats in the terminal: a Turbo step and a secret request, shown and answered as the web does. The values here
//! are made up; each must be found nowhere but in the one form it is sent in.
mod common;
use common::{app_on, code, ctrl, draw_term, key, parse, screen, status};
use crossterm::event::KeyCode;
use serde_json::{json, Value};
use toolroll_api::{ActOutcome, ApiError, LiveSignal};
use toolroll_fake_engine as fake;
use toolroll_tui::app::{App, ChatAsk, Effect, Mode, Msg};
use toolroll_tui::direct::{Answer, LOST, VALUE_WORDS};

const CHAT: &str = "0123456789abcdef0123456789abcdef";
const TURN: &str = "abcdef0123456789abcdef0123456789";
const CARD: &str = "cccccccccccccccccccccccccccccccc";
const VALUE: &str = "zq7-Sentinel-é-value";

fn chat() -> Value {
    fake::fixture("direct-chat-detail.json")
}

fn asking(card: Value) -> Value {
    let mut c = json!({
        "id": CARD, "name": "PAYMENTS_KEY", "label": "Payments API key", "chat": "Fix navbar spacing",
        "href": format!("/direct-chats/{CHAT}"), "result": null, "local": "macOS Keychain", "localSaved": false,
        "github": "acme/shop", "replace": false, "reuse": null, "replaceAt": null
    });
    for (k, v) in card.as_object().unwrap() {
        c[k] = v.clone();
    }
    let mut chat = chat();
    chat["turns"][0]["secretCard"] = c;
    chat
}

fn step(id: i64, digest: char, input: Value) -> Value {
    json!({ "id": id, "digest": digest.to_string().repeat(64), "title": "Run a command",
        "reason": "Installing software always asks.", "detail": input.to_string(), "hidden": false,
        "askedAt": "2026-12-26T10:00:00.000Z" })
}

fn stepping(pending: Value) -> Value {
    let mut chat = chat();
    chat["turns"][0]["status"] = json!("running");
    chat["guardrails"] = json!({ "state": "on", "governed": true, "scopes": [], "line": "Turbo mode on",
        "note": null, "canPause": true, "canResume": false, "autoCount": 3, "pending": pending });
    chat
}

/// The chat open and drawn, opened as a person does: Enter on the ask that waits in the list.
fn opened(detail: Value) -> App {
    let mut work = fake::scenario_work();
    work["rows"] = json!([]);
    let row = json!({ "id": "turbo:7", "title": "Allow this step?", "href": format!("/direct-chats/{CHAT}"),
        "project": "shop", "age": "1m ago", "state": "waiting", "ask": "answer", "reason": null,
        "line": "Claude Direct Chat", "action": { "label": "Open chat", "href": format!("/direct-chats/{CHAT}") },
        "question": null });
    work["needs"] = json!([{ "key": "decide", "label": "Decide", "count": 1, "rows": [row] }]);
    let mut app = app_on(work);
    screen(&mut app, 80, 24);
    let fx = app.key(code(KeyCode::Enter));
    let ask = asked(&fx);
    assert!(fx.contains(&Effect::Watch(app.rooms())));
    assert_eq!(app.rooms()[0], format!("direct-chat:{CHAT}"));
    reply(&mut app, ask, detail);
    app
}

/// The one read of a chat among these effects.
fn asked(fx: &[Effect]) -> ChatAsk {
    let mut asks = fx.iter().filter_map(|e| match e {
        Effect::FetchDirectChat(ask) => Some(ask.clone()),
        _ => None,
    });
    let ask = asks.next().unwrap_or_else(|| panic!("no read: {fx:?}"));
    assert!(asks.next().is_none());
    ask
}

fn sent(fx: &[Effect]) -> ChatAsk {
    match fx {
        [Effect::DirectAnswer { ask, .. }] => ask.clone(),
        _ => panic!("one answer: {fx:?}"),
    }
}

fn reply(app: &mut App, ask: ChatAsk, detail: Value) {
    app.update(Msg::DirectChat(ask, Ok(parse(detail))));
    screen(app, 80, 24);
}

/// The engine says the chat changed, and it is read again.
fn change(app: &mut App) -> ChatAsk {
    let room = format!("direct-chat:{CHAT}");
    asked(&app.update(Msg::Signal(LiveSignal::Change(room))))
}

fn read(app: &mut App, detail: Value) {
    let ask = change(app);
    reply(app, ask, detail);
}

/// Closed and opened again, as a person does; its new read.
fn reopened(app: &mut App) -> ChatAsk {
    press(app, code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::Normal);
    asked(&press(app, code(KeyCode::Enter)))
}

fn press(app: &mut App, k: crossterm::event::KeyEvent) -> Vec<Effect> {
    let fx = app.key(k);
    screen(app, 80, 24);
    fx
}

fn typed(app: &mut App, text: &str) {
    for c in text.chars() {
        press(app, key(c));
    }
}

/// Everything about the screen that could be printed, saved or drawn.
fn everywhere(app: &mut App) -> String {
    let drawn = draw_term(app, 80, 24).backend().to_string();
    format!(
        "{:?} {:?} {:?} {:?} {:?} {:?} {drawn}",
        app.direct,
        app.mode,
        app.status,
        app.dialog_key(),
        app.drawn_dialog,
        app.search,
    )
}

#[test]
fn a_secret_is_typed_as_dots_sent_once_and_leaves_a_receipt() {
    let mut app = opened(asking(
        json!({ "why": "Verify the new checkout connection." }),
    ));
    insta::assert_snapshot!("secret_card", screen(&mut app, 80, 24));
    // The box isn't open yet: letters aren't taken for a value, and nothing pasted is kept.
    app.paste(VALUE);
    assert!(app.direct.value.is_empty());
    press(&mut app, code(KeyCode::Enter));
    typed(&mut app, VALUE);
    let shown = screen(&mut app, 80, 24);
    assert!(
        shown.contains(&"•".repeat(VALUE.chars().count())),
        "{shown}"
    );
    assert!(!everywhere(&mut app).contains("Sentinel"));
    insta::assert_snapshot!("secret_card_typing", shown);
    // Keys that act elsewhere are characters here.
    let fx = press(&mut app, code(KeyCode::Enter));
    let [Effect::DirectAnswer { ask, answer }] = fx.as_slice() else {
        panic!("one answer")
    };
    let chat = &ask.chat;
    assert_eq!(chat, CHAT);
    assert_eq!(
        answer.path(chat),
        format!("/engine/direct-chats/{CHAT}/messages")
    );
    assert_eq!(
        answer.fields(),
        [
            ("turn", TURN),
            ("secretCard", CARD),
            ("destination", "local"),
            ("secretValue", VALUE)
        ]
    );
    assert!(!format!("{fx:?}").contains("Sentinel"));
    // Gone from the screen's memory the moment it left, and Enter can't send it again.
    assert!(app.direct.value.is_empty() && !app.direct.value.typing);
    assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
    let done = answer.done();
    let fx = app.update(Msg::DirectAnswered(ask.clone(), Ok(ActOutcome::Done(done))));
    let again = asked(&fx);
    assert_eq!(status(&app), "PAYMENTS_KEY · macOS Keychain");
    reply(
        &mut app,
        again,
        asking(json!({ "result": "macOS Keychain" })),
    );
    let shown = screen(&mut app, 80, 24);
    assert!(shown.contains("PAYMENTS_KEY · macOS Keychain") && !shown.contains("Destination"));
}

#[test]
fn a_value_is_wiped_on_esc_a_lost_connection_a_changed_card_and_leaving() {
    type Leave = fn(&mut App);
    let ways: [(&str, Leave); 7] = [
        ("Esc", |app| drop(app.key(code(KeyCode::Esc)))),
        ("the stream ended", |app| {
            drop(app.update(Msg::Signal(LiveSignal::Ended)))
        }),
        ("the console can't be reached", |app| {
            drop(app.update(Msg::Work(Err(ApiError::Unreachable("refused".into())))))
        }),
        ("the chat can't be read", |app| {
            let ask = change(app);
            drop(app.update(Msg::DirectChat(
                ask,
                Err(ApiError::Unreachable("refused".into())),
            )))
        }),
        ("another request", |app| {
            read(app, asking(json!({ "id": "d".repeat(32) })))
        }),
        ("the session ended", |app| {
            drop(app.update(Msg::Work(Err(ApiError::SessionEnded))))
        }),
        ("quit", |app| drop(app.key(ctrl('c')))),
    ];
    for (name, leave) in ways {
        let mut app = opened(asking(json!({})));
        press(&mut app, code(KeyCode::Enter));
        app.paste(VALUE);
        assert!(!app.direct.value.is_empty(), "{name}");
        leave(&mut app);
        assert!(
            app.direct.value.is_empty() && !app.direct.value.typing,
            "{name}"
        );
    }
    let mut app = opened(asking(json!({})));
    press(&mut app, code(KeyCode::Enter));
    app.paste(VALUE);
    app.update(Msg::Signal(LiveSignal::Ended));
    assert_eq!(app.direct.problem.as_deref(), Some(LOST));
}

#[test]
fn a_value_is_whole_or_refused() {
    let mut app = opened(asking(json!({})));
    press(&mut app, code(KeyCode::Enter));
    // Nothing typed: nothing sent.
    assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
    // The engine's own limits, before anything leaves: one line, 4,000 bytes. Never cut to fit.
    for bad in ["a\nb".to_string(), "x".repeat(4_001), "a\u{7}b".into()] {
        app.paste(&bad);
        assert!(app.direct.value.is_empty());
        assert_eq!(app.direct.problem.as_deref(), Some(VALUE_WORDS));
    }
    // The line end a copy brings along isn't part of it.
    app.paste(&format!("{}\n", "x".repeat(4_000)));
    let fx = {
        screen(&mut app, 80, 24);
        app.key(code(KeyCode::Enter))
    };
    let [Effect::DirectAnswer { answer, .. }] = fx.as_slice() else {
        panic!("sent")
    };
    assert_eq!(
        answer.fields()[3],
        ("secretValue", "x".repeat(4_000).as_str())
    );
}

#[test]
fn the_destinations_are_the_engines_and_a_saved_value_is_one_key() {
    let sent = |fx: Vec<Effect>| -> Vec<(String, String)> {
        let [Effect::DirectAnswer { answer, .. }] = fx.as_slice() else {
            panic!("{fx:?}")
        };
        let own = |(k, v): &(&str, &str)| (k.to_string(), v.to_string());
        answer.fields().iter().skip(2).map(own).collect()
    };
    let field = |k: &str, v: &str| (k.to_string(), v.to_string());
    // Saved already: Enter uses it, no value asked for.
    let saved = json!({ "reuse": "macOS Keychain", "localSaved": true });
    let mut app = opened(asking(saved.clone()));
    let shown = screen(&mut app, 80, 24);
    assert!(shown.contains("Use saved · macOS Keychain") && !shown.contains("Value"));
    assert_eq!(
        sent(press(&mut app, code(KeyCode::Enter))),
        [field("destination", "reuse-local")]
    );
    // Or replaced, which it says.
    let mut app = opened(asking(saved));
    press(&mut app, code(KeyCode::Tab));
    let shown = screen(&mut app, 80, 24);
    assert!(
        shown.contains("This replaces the saved PAYMENTS_KEY."),
        "{shown}"
    );
    press(&mut app, code(KeyCode::Enter));
    typed(&mut app, "v");
    assert_eq!(
        sent(press(&mut app, code(KeyCode::Enter))),
        [
            field("destination", "local"),
            field("secretValue", "v"),
            field("replace", "yes")
        ]
    );
    // GitHub names the repository it goes to; Not now sends no value.
    let mut app = opened(asking(json!({})));
    press(&mut app, code(KeyCode::Tab));
    assert!(screen(&mut app, 80, 24).contains("Save to acme/shop without sharing"));
    press(&mut app, code(KeyCode::Enter));
    typed(&mut app, "v");
    assert_eq!(
        sent(press(&mut app, code(KeyCode::Enter))),
        [
            field("destination", "github"),
            field("secretValue", "v"),
            field("githubRepo", "acme/shop")
        ]
    );
    let mut app = opened(asking(
        json!({ "github": null, "local": null, "replace": null }),
    ));
    assert!(screen(&mut app, 80, 24).contains("This run only"));
    assert_eq!(
        sent(press(&mut app, key('b'))),
        [field("destination", "decline")]
    );
}

#[test]
fn a_step_is_allowed_only_as_it_was_read() {
    let input =
        json!({ "tool": "Bash", "input": { "command": "npm install left-pad", "timeout": 60000 } });
    let mut app = opened(stepping(json!([
        step(7, 'a', input),
        step(
            8,
            'b',
            json!({ "tool": "Bash", "input": { "command": "ls" } })
        )
    ])));
    let shown = screen(&mut app, 80, 24);
    insta::assert_snapshot!("turbo_step", shown);
    // Enter alone, however often, allows nothing.
    assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
    press(&mut app, key('1'));
    insta::assert_snapshot!("turbo_step_picked", screen(&mut app, 80, 24));
    // Another request came meanwhile: the pick was for the one that went.
    read(
        &mut app,
        stepping(json!([step(
            7,
            'c',
            json!({ "tool": "Bash", "input": { "command": "rm -r x" } })
        )])),
    );
    assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
    press(&mut app, key('1'));
    let fx = press(&mut app, code(KeyCode::Enter));
    let digest = "c".repeat(64);
    let posted = sent(&fx);
    assert_eq!(
        fx,
        vec![Effect::DirectAnswer {
            ask: posted.clone(),
            answer: Answer::Step {
                id: 7,
                digest: digest.clone(),
                allow: true
            }
        }]
    );
    let [Effect::DirectAnswer { answer, .. }] = fx.as_slice() else {
        unreachable!()
    };
    assert_eq!(
        answer.path(CHAT),
        format!("/engine/direct-chats/{CHAT}/steps/7")
    );
    assert_eq!(
        answer.fields(),
        [("decision", "allow"), ("digest", digest.as_str())]
    );
    // While it is on its way, and after a refusal, nothing goes again by itself: the words, and the chat read again.
    assert_eq!(press(&mut app, key('1')), vec![]);
    assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
    let words = "This step changed. Open the latest request.";
    let fx = app.update(Msg::DirectAnswered(
        posted,
        Ok(ActOutcome::Refused(words.into())),
    ));
    asked(&fx);
    assert!(screen(&mut app, 80, 24).contains(words));
    assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
}

#[test]
fn a_long_or_hidden_step_cant_be_waved_through() {
    // Long: Allow waits until its end was drawn; Don't allow doesn't.
    let long: Vec<String> = (1..=30).map(|i| format!("echo line {i}")).collect();
    let input = json!({ "tool": "Bash", "input": { "command": long.join("\n") } });
    let mut app = opened(stepping(json!([step(7, 'a', input)])));
    press(&mut app, key('1'));
    assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
    let shown = screen(&mut app, 80, 24);
    assert!(shown.contains("Read it to the end first"), "{shown}");
    // Keys pressed faster than the screen draws skip nothing: only what was drawn is read.
    for _ in 0..30 {
        app.key(key(' '));
    }
    assert!(!screen(&mut app, 80, 24).contains("echo line 30"));
    for _ in 0..8 {
        press(&mut app, key(' '));
    }
    assert!(screen(&mut app, 80, 24).contains("echo line 30"));
    press(&mut app, key('1'));
    assert_eq!(press(&mut app, code(KeyCode::Enter)).len(), 1);
    // Hidden by the engine, or unreadable here: only Don't allow, as the engine would hold it to.
    let mut hidden = step(7, 'a', json!({}));
    hidden["hidden"] = json!(true);
    for one in [hidden, step(7, 'a', json!({ "tool": "Bash" }))] {
        let mut app = opened(stepping(json!([one])));
        let shown = screen(&mut app, 80, 24);
        assert!(!shown.contains("Allow once"), "{shown}");
        press(&mut app, key('1'));
        assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
        press(&mut app, key('2'));
        let fx = press(&mut app, code(KeyCode::Enter));
        assert!(
            matches!(
                fx.as_slice(),
                [Effect::DirectAnswer {
                    answer: Answer::Step { allow: false, .. },
                    ..
                }]
            ),
            "{fx:?}"
        );
    }
    // What can't be seen is written out.
    let input = json!({ "tool": "Bash", "input": { "command": "ls\u{202e}txt\u{200b} \u{1b}[2J a\u{a0}b" } });
    let mut app = opened(stepping(json!([step(7, 'a', input)])));
    let shown = screen(&mut app, 80, 24);
    assert!(
        shown.contains("ls<U+202E>txt<U+200B> <U+001B>[2J a<U+00A0>b"),
        "{shown}"
    );
}

/// Choosing in 1Password isn't here yet. Its card still takes a typed value, and a saved reference is still one key.
#[test]
fn a_card_that_can_use_1password_works_without_the_picker() {
    let waits = "Approve in 1Password on this computer";
    let mut app = opened(asking(json!({ "onePassword": waits })));
    assert!(screen(&mut app, 80, 24).contains("PAYMENTS_KEY"));
    press(&mut app, code(KeyCode::Enter));
    typed(&mut app, VALUE);
    let fx = press(&mut app, code(KeyCode::Enter));
    let [Effect::DirectAnswer { answer, .. }] = fx.as_slice() else {
        panic!("{fx:?}")
    };
    assert!(answer.fields().contains(&("destination", "local")));
    let mut app = opened(asking(
        json!({ "onePassword": waits, "reuse": "1Password" }),
    ));
    assert!(screen(&mut app, 80, 24).contains("Use saved · 1Password"));
    let fx = press(&mut app, code(KeyCode::Enter));
    let [Effect::DirectAnswer { answer, .. }] = fx.as_slice() else {
        panic!("{fx:?}")
    };
    assert!(answer.fields().contains(&("destination", "reuse-local")));
}

/// A card opened by `/secret` alone has no name yet. Enter must not take a value for nothing.
#[test]
fn a_card_without_a_name_asks_for_one() {
    let mut app = opened(asking(
        json!({ "name": "", "label": "Secret", "askName": true, "local": null, "github": null }),
    ));
    assert!(screen(&mut app, 80, 24).contains("Name the secret, like /secret STRIPE_KEY"));
    press(&mut app, code(KeyCode::Enter));
    typed(&mut app, VALUE);
    let fx = press(&mut app, code(KeyCode::Enter));
    assert!(!fx.iter().any(|f| matches!(f, Effect::DirectAnswer { .. })));
}

/// With interactive agent threads off (as they start), `T` still starts a Direct Chat: whether it can is asked for.
#[test]
fn a_chat_starts_with_interactive_threads_off() {
    let off = json!({ "version": 1, "threads": [], "on": false });
    let mut app = app_on(fake::scenario_work());
    let fx = app.update(Msg::Threads(Ok(parse(off.clone()))));
    assert!(fx.contains(&Effect::FetchDirectChats), "{fx:?}");
    // Asked once: the next reads of the work don't repeat it, unless it failed.
    let again = app.update(Msg::Threads(Ok(parse(off.clone()))));
    assert!(!again.contains(&Effect::FetchDirectChats));
    app.update(Msg::DirectChats(Err(ApiError::Unreachable("no".into()))));
    let fx = app.update(Msg::Threads(Ok(parse(off))));
    assert!(fx.contains(&Effect::FetchDirectChats));
    let list = fake::fixture("direct-chats-list.json");
    app.update(Msg::DirectChats(Ok(parse(list))));
    app.key(key('T'));
    assert!(matches!(app.mode, Mode::NewThread(_)), "{}", status(&app));
    // Pressed before any of that was known, the message typed meanwhile goes the same way.
    let mut app = app_on(fake::scenario_work());
    app.key(key('T'));
    typed(&mut app, "Fix it");
    app.update(Msg::Agents(Ok(parse(fake::fixture("agents.json")))));
    let list = fake::fixture("direct-chats-list.json");
    app.update(Msg::DirectChats(Ok(parse(list))));
    let fx = app.key(code(KeyCode::Enter));
    assert!(
        matches!(fx.as_slice(), [Effect::StartDirectChat { prompt, .. }] if prompt == "Fix it"),
        "{fx:?}"
    );
}

#[test]
fn a_chat_is_found_opened_and_searched() {
    let mut app = app_on(fake::scenario_work());
    screen(&mut app, 80, 24);
    app.key(key(':'));
    for c in "direct chats".chars() {
        app.key(key(c));
    }
    let fx = app.key(code(KeyCode::Enter));
    let [Effect::ListDirectChats(first)] = fx.as_slice() else {
        panic!("{fx:?}")
    };
    let mut list = fake::fixture("direct-chats-list.json");
    let mut other = list["threads"][0].clone();
    other["id"] = json!("f".repeat(32));
    other["title"] = json!("Zebra crossing");
    list["threads"].as_array_mut().unwrap().push(other);
    app.update(Msg::DirectChatList(*first, Ok(parse(list))));
    insta::assert_snapshot!("direct_chats", screen(&mut app, 80, 24));
    // `/` narrows the list; Enter keeps it, Enter opens.
    typed(&mut app, "/zeb");
    assert!(!screen(&mut app, 80, 24).contains("navbar"));
    press(&mut app, code(KeyCode::Enter));
    let fx = press(&mut app, code(KeyCode::Enter));
    let ask = asked(&fx);
    assert_eq!(ask.chat, "f".repeat(32));
    let mut long = chat();
    let lines: Vec<String> = (1..=60).map(|i| format!("row {i}")).collect();
    long["turns"][0]["assistantText"] = json!(lines.join("\n"));
    app.update(Msg::DirectChat(ask, Ok(parse(long))));
    screen(&mut app, 80, 24);
    // In the conversation it finds: the first match, the next, the one before, and Esc leaves.
    typed(&mut app, "/row 1");
    press(&mut app, code(KeyCode::Enter));
    let shown = screen(&mut app, 80, 24);
    assert!(
        shown.contains("1 of 11") && shown.contains("row 1 "),
        "{shown}"
    );
    press(&mut app, key('N'));
    assert!(screen(&mut app, 80, 24).contains("11 of 11"));
    press(&mut app, key('n'));
    assert!(screen(&mut app, 80, 24).contains("1 of 11"));
    press(&mut app, code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::DirectChat);
    // Back to the list, then out.
    press(&mut app, code(KeyCode::Esc));
    assert!(app.direct.id.is_none());
    press(&mut app, code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::Normal);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_is_posted_with_the_session_and_no_error_repeats_it() {
    let engine = fake::FakeEngine::start(fake::scenario(), 0).await;
    let client = toolroll_api::redeem(&engine.link()).await.unwrap();
    let mut app = opened(asking(json!({})));
    press(&mut app, code(KeyCode::Enter));
    app.paste(VALUE);
    let fx = press(&mut app, code(KeyCode::Enter));
    let [Effect::DirectAnswer { answer, .. }] = fx.as_slice() else {
        panic!("sent")
    };
    let path = answer.path(CHAT);
    let said = client.act(&path, &answer.fields(), &answer.done()).await;
    let acts = engine.acts();
    let act = acts.last().unwrap();
    assert_eq!(act.path, path);
    assert!(act.csrf_ok && act.cookie_ok && act.keyed);
    assert_eq!(act.field("secretValue"), Some(VALUE));
    assert!(!format!("{said:?}").contains("Sentinel"));
    // The console gone: said in words that hold nothing of what was sent.
    drop(engine);
    let lost = client.act(&path, &answer.fields(), &answer.done()).await;
    if let Err(e) = &lost {
        assert!(!format!("{e} {e:?}").contains("Sentinel"));
    }
}

fn ls(id: i64, digest: char) -> Value {
    step(
        id,
        digest,
        json!({ "tool": "Bash", "input": { "command": "ls" } }),
    )
}

#[test]
fn a_late_read_changes_nothing_in_a_chat_opened_again() {
    // Left before its read came back, opened again, and the newer read is in: a value is being typed.
    let mut app = opened(asking(json!({})));
    let late = change(&mut app);
    let ask = reopened(&mut app);
    assert_ne!(late, ask);
    // Early, it isn't taken for the read still on its way.
    reply(&mut app, late.clone(), stepping(json!([ls(7, 'a')])));
    assert!(app.direct.chat.is_none());
    reply(&mut app, ask, asking(json!({})));
    press(&mut app, code(KeyCode::Enter));
    typed(&mut app, "half");
    // Late, neither its older card nor its failure touches the one on screen.
    reply(&mut app, late.clone(), stepping(json!([ls(7, 'a')])));
    app.update(Msg::DirectChat(
        late,
        Err(ApiError::Unreachable("refused".into())),
    ));
    assert!(app.direct.value.typing && !app.direct.value.is_empty());
    assert!(screen(&mut app, 80, 24).contains("••••▏"));
    assert_eq!(app.direct.problem, None);
}

#[test]
fn an_answer_on_its_way_holds_its_chat_until_it_is_back() {
    let mut app = opened(stepping(json!([ls(7, 'a')])));
    press(&mut app, key('1'));
    let first = sent(&press(&mut app, code(KeyCode::Enter)));
    // Closed and opened again meanwhile: nothing more can be sent there, whatever it shows.
    let ask = reopened(&mut app);
    reply(&mut app, ask, stepping(json!([ls(8, 'b')])));
    assert!(screen(&mut app, 80, 24).contains("Sending"));
    for k in [key('1'), code(KeyCode::Enter)] {
        assert_eq!(press(&mut app, k), vec![]);
    }
    // A read that left before the answer was in is superseded by one that left after.
    let before = change(&mut app);
    let refused = Ok(ActOutcome::Refused("This step changed.".into()));
    let after = asked(&app.update(Msg::DirectAnswered(first.clone(), refused)));
    reply(&mut app, before, stepping(json!([ls(7, 'a')])));
    reply(&mut app, after, stepping(json!([ls(8, 'b')])));
    // Its reply again (or any other late one) unlocks nothing and clears no pick.
    press(&mut app, key('1'));
    let late = |app: &mut App| {
        app.update(Msg::DirectAnswered(
            first.clone(),
            Err(ApiError::Unreachable("refused".into())),
        ))
    };
    assert_eq!(late(&mut app), vec![]);
    assert!(screen(&mut app, 80, 24).contains("› 1 Allow once"));
    let fx = press(&mut app, code(KeyCode::Enter));
    assert!(
        matches!(
            fx.as_slice(),
            [Effect::DirectAnswer {
                answer: Answer::Step { id: 8, .. },
                ..
            }]
        ),
        "{fx:?}"
    );
    late(&mut app);
    assert!(app.direct.sending);
    assert_eq!(app.direct.problem, None);
}

#[test]
fn a_pick_is_never_spent_on_another_step() {
    // A: picked. B comes in its place, by id or by digest alone: Enter answers neither, drawn or not.
    for other in [ls(8, 'a'), ls(7, 'b')] {
        let mut app = opened(stepping(json!([ls(7, 'a')])));
        press(&mut app, key('1'));
        let ask = change(&mut app);
        app.update(Msg::DirectChat(ask, Ok(parse(stepping(json!([other]))))));
        assert_eq!(app.key(code(KeyCode::Enter)), vec![]);
        assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
        assert_eq!(press(&mut app, code(KeyCode::Enter)), vec![]);
    }
}

#[test]
fn a_destination_picked_for_one_request_isnt_the_next_ones() {
    let mut app = opened(asking(json!({})));
    press(&mut app, code(KeyCode::Tab));
    assert!(screen(&mut app, 80, 24).contains("GitHub repo secret"));
    read(&mut app, asking(json!({ "id": "d".repeat(32) })));
    let shown = screen(&mut app, 80, 24);
    assert!(shown.contains("Destination  macOS Keychain"), "{shown}");
}

#[test]
fn a_late_list_changes_neither_an_open_chat_nor_the_list_asked_for_since() {
    let list = |title: &str| {
        let mut list = fake::fixture("direct-chats-list.json");
        list["threads"][0]["title"] = json!(title);
        list["threads"][0]["id"] = json!(CHAT);
        list
    };
    let lost = || Err(ApiError::Unreachable("refused".into()));
    let mut app = app_on(fake::scenario_work());
    let number = |fx: Vec<Effect>| match fx.as_slice() {
        [Effect::ListDirectChats(n), ..] => *n,
        _ => panic!("{fx:?}"),
    };
    let old = number(toolroll_tui::direct::open_list(&mut app));
    screen(&mut app, 80, 24);
    press(&mut app, code(KeyCode::Esc));
    let new = number(toolroll_tui::direct::open_list(&mut app));
    app.update(Msg::DirectChatList(old, Ok(parse(list("Old")))));
    assert!(app.direct.list.is_none());
    app.update(Msg::DirectChatList(new, Ok(parse(list("New")))));
    app.update(Msg::DirectChatList(old, lost()));
    // What New thread asks for one project isn't this screen's list.
    app.update(Msg::DirectChats(Ok(parse(list("Of one project")))));
    let shown = screen(&mut app, 80, 24);
    assert!(
        shown.contains("New") && !shown.contains("Of one"),
        "{shown}"
    );
    assert_eq!(app.direct.problem, None);
    let ask = asked(&press(&mut app, code(KeyCode::Enter)));
    reply(&mut app, ask, chat());
    app.update(Msg::DirectChatList(new, lost()));
    app.update(Msg::DirectChats(lost()));
    assert_eq!(app.direct.problem, None);
}

/// At every size, whatever the card holds: what the keys do is on screen, or the window is asked to be bigger.
#[test]
fn no_size_locks_a_card_without_saying_so() {
    let words = "Installing software always asks, whatever else is allowed here. ".repeat(6);
    let mut hidden = ls(7, 'a');
    hidden["hidden"] = json!(true);
    hidden["reason"] = json!(words);
    let mut long = step(
        7,
        'a',
        json!({ "tool": "Bash", "input": { "command": "echo one\necho two\necho three" } }),
    );
    long["reason"] = json!(words);
    let secret =
        json!({ "why": words, "replace": true, "replaceAt": "GitHub repo secret · acme/shop" });
    let bigger = "Make the window bigger";
    for h in 10..=24 {
        for w in [46, 48, 60, 80] {
            for (detail, no) in [
                (stepping(json!([hidden.clone()])), '2'),
                (stepping(json!([long.clone()])), '2'),
                (asking(secret.clone()), 'b'),
            ] {
                let mut app = opened(detail);
                screen(&mut app, w, h);
                app.key(key('1'));
                app.direct.problem = Some(words.clone());
                let shown = screen(&mut app, w, h);
                if shown.contains(bigger) {
                    assert!(app.drawn_dialog.is_none());
                    assert!(h < 18 || w < 48, "{w}x{h}\n{shown}");
                    continue;
                }
                assert!(
                    shown.contains("Don't allow") || shown.contains("Destination"),
                    "{w}x{h}\n{shown}"
                );
                let mut fx = app.key(key(no));
                screen(&mut app, w, h);
                fx.extend(app.key(code(KeyCode::Enter)));
                assert_eq!(fx.len(), 1, "{w}x{h}\n{shown}");
            }
        }
    }
    // The smallest that holds a step always can: its long text is read on there, and refused.
    let mut app = opened(stepping(json!([long])));
    app.direct.problem = Some(words);
    let mut read = String::new();
    for _ in 0..6 {
        read.push_str(&screen(&mut app, 48, 18));
        app.key(key('j'));
    }
    for line in ["echo one", "echo two", "echo three"] {
        assert!(read.contains(line), "{read}");
    }
}
