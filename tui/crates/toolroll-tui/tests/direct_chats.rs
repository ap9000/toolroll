//! Direct Chats in the terminal: a Turbo step and a secret request, shown and answered as the web does. The values here
//! are made up; each must be found nowhere but in the one form it is sent in.
mod common;
use common::{app_on, code, ctrl, draw_term, key, parse, screen, status};
use crossterm::event::KeyCode;
use serde_json::{json, Value};
use toolroll_api::{ActOutcome, ApiError, LiveSignal};
use toolroll_fake_engine as fake;
use toolroll_tui::app::{App, Effect, Mode, Msg};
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
    assert!(fx.contains(&Effect::FetchDirectChat(CHAT.into())), "{fx:?}");
    assert!(fx.contains(&Effect::Watch(app.rooms())));
    assert_eq!(app.rooms()[0], format!("direct-chat:{CHAT}"));
    read(&mut app, detail);
    app
}

fn read(app: &mut App, detail: Value) {
    app.update(Msg::DirectChat(CHAT.into(), Ok(parse(detail))));
    screen(app, 80, 24);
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
    let [Effect::DirectAnswer { chat, answer }] = fx.as_slice() else {
        panic!("one answer")
    };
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
    let fx = app.update(Msg::DirectAnswered(CHAT.into(), Ok(ActOutcome::Done(done))));
    assert_eq!(fx, vec![Effect::FetchDirectChat(CHAT.into())]);
    assert_eq!(status(&app), "PAYMENTS_KEY · macOS Keychain");
    read(&mut app, asking(json!({ "result": "macOS Keychain" })));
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
            drop(app.update(Msg::DirectChat(
                CHAT.into(),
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
    assert_eq!(
        fx,
        vec![Effect::DirectAnswer {
            chat: CHAT.into(),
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
        CHAT.into(),
        Ok(ActOutcome::Refused(words.into())),
    ));
    assert_eq!(fx, vec![Effect::FetchDirectChat(CHAT.into())]);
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

#[test]
fn a_chat_is_found_opened_and_searched() {
    let mut app = app_on(fake::scenario_work());
    screen(&mut app, 80, 24);
    app.key(key(':'));
    for c in "direct chats".chars() {
        app.key(key(c));
    }
    let fx = app.key(code(KeyCode::Enter));
    assert_eq!(fx, vec![Effect::FetchDirectChats]);
    let mut list = fake::fixture("direct-chats-list.json");
    let mut other = list["threads"][0].clone();
    other["id"] = json!("f".repeat(32));
    other["title"] = json!("Zebra crossing");
    list["threads"].as_array_mut().unwrap().push(other);
    app.update(Msg::DirectChats(Ok(parse(list))));
    insta::assert_snapshot!("direct_chats", screen(&mut app, 80, 24));
    // `/` narrows the list; Enter keeps it, Enter opens.
    typed(&mut app, "/zeb");
    assert!(!screen(&mut app, 80, 24).contains("navbar"));
    press(&mut app, code(KeyCode::Enter));
    let fx = press(&mut app, code(KeyCode::Enter));
    assert!(fx.contains(&Effect::FetchDirectChat("f".repeat(32))));
    let mut long = chat();
    let lines: Vec<String> = (1..=60).map(|i| format!("row {i}")).collect();
    long["turns"][0]["assistantText"] = json!(lines.join("\n"));
    app.update(Msg::DirectChat("f".repeat(32), Ok(parse(long))));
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
