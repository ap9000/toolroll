#![allow(dead_code)]

pub mod pairs;

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::backend::TestBackend;
use ratatui::style::Color;
use ratatui::Terminal;
use serde_json::{json, Value};
use toolroll_fake_engine as fake;
use toolroll_tui::app::{App, Effect, Msg, HOLD_REASON};
use toolroll_tui::settings::Prefs;

pub const NOW: i64 = 1_794_657_852;

pub fn parse<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).expect("fixture shape")
}

pub fn key(c: char) -> KeyEvent {
    KeyEvent::new(KeyCode::Char(c), KeyModifiers::NONE)
}

pub fn code(c: KeyCode) -> KeyEvent {
    KeyEvent::new(c, KeyModifiers::NONE)
}

pub fn ctrl(c: char) -> KeyEvent {
    KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL)
}

pub fn draw_term(app: &mut App, w: u16, h: u16) -> Terminal<TestBackend> {
    let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
    term.draw(|f| toolroll_tui::view::draw(f, app)).unwrap();
    term
}

pub fn draw_checked(app: &mut App, w: u16, h: u16) -> Terminal<TestBackend> {
    let term = draw_term(app, w, h);
    pairs::check(app, w, h);
    term
}

pub fn draw_no_amber(app: &mut App, w: u16, h: u16) -> Terminal<TestBackend> {
    let term = draw_checked(app, w, h);
    for cell in term.backend().buffer().content() {
        assert!(
            !matches!(
                cell.fg,
                Color::Yellow | Color::LightYellow | Color::Rgb(245, 165, 36)
            ),
            "amber at {:?}",
            cell.symbol()
        );
    }
    term
}

pub fn screen_raw(app: &mut App, w: u16, h: u16) -> String {
    draw_term(app, w, h).backend().to_string()
}

pub fn screen(app: &mut App, w: u16, h: u16) -> String {
    draw_checked(app, w, h).backend().to_string()
}

pub fn screen_no_amber(app: &mut App, w: u16, h: u16) -> String {
    draw_no_amber(app, w, h).backend().to_string()
}

pub fn status(app: &App) -> String {
    app.status
        .as_ref()
        .map(|(_, w)| w.clone())
        .unwrap_or_default()
}

pub fn app_on(work: Value) -> App {
    let mut app = App::new(false, Some("/work/proj".into()));
    app.now = NOW;
    app.update(Msg::Work(Ok(parse(work))));
    app
}

pub fn answer(app: &mut App, fx: Vec<Effect>) {
    let state = fake::scenario();
    let mut todo = fx;
    for _ in 0..8 {
        let mut next = vec![];
        for e in todo.drain(..) {
            match e {
                Effect::FetchLeadChat => {
                    next.extend(app.update(Msg::LeadChat(Ok(parse(state.lead_chat.clone())))));
                }
                Effect::FetchSteps(task) => {
                    if let Some(steps) = state.steps.get(&task) {
                        next.extend(app.update(Msg::Steps(task, Ok(parse(steps.clone())))));
                    }
                }
                Effect::FetchLive {
                    run,
                    file,
                    cursor: None,
                } => {
                    let records = if file == "main" {
                        state.live.get(&run).map(|(r, _)| r.clone())
                    } else {
                        state.sub.get(&run).cloned()
                    };
                    if let Some(records) = records {
                        let window = json!({
                            "version": 1,
                            "session": { "kind": "run", "id": run, "task": null },
                            "room": format!("agent:{run}"),
                            "live": true,
                            "file": file,
                            "window": {
                                "ok": true, "records": records, "cursor": "c1",
                                "restarted": false, "earlier": false,
                                "quarantined": 0, "skipped": 0, "more": false
                            }
                        });
                        next.extend(app.update(Msg::Live(run, file, Ok(parse(window)))));
                    }
                }
                Effect::FetchDiff(ask) => {
                    if let Some(diff) = state.diffs.get(&ask.task) {
                        next.extend(app.update(Msg::Diff(ask, Ok(parse(diff.clone())))));
                    }
                }
                Effect::FetchDiffFile(ask) => {
                    if let Some(file) = state.diff_files.get(&format!("{}:{}", ask.task, ask.file))
                    {
                        let mut file = file.clone();
                        file["run"] = ask.run.into();
                        next.extend(app.update(Msg::DiffFile(ask, Ok(parse(file)))));
                    }
                }
                _ => {}
            }
        }
        if next.is_empty() {
            return;
        }
        todo = next;
    }
}

pub fn app_with_prefs(prefs: Prefs, origin: Option<&str>, select_id: &str) -> App {
    let mut app = App::new(false, Some("/home/me/shop".into()));
    app.prefs = prefs;
    app.now = NOW;
    app.origin = origin.map(str::to_string);
    let fx = app.update(Msg::Work(Ok(parse(fake::scenario_work()))));
    answer(&mut app, fx);
    if let Some(i) = app.items.iter().position(|i| i.id == select_id) {
        for _ in 0..i {
            let fx = app.key(key('j'));
            answer(&mut app, fx);
        }
    }
    app
}

pub fn select(app: &mut App, id: &str) -> Vec<Effect> {
    let at = app.items.iter().position(|i| i.id == id).expect("listed");
    let mut fx = vec![];
    while app.selected < at {
        fx = app.key(key('j'));
    }
    while app.selected > at {
        fx = app.key(key('k'));
    }
    fx
}

pub fn retry_steps(state: &str, sentence: &str, stuck: bool) -> Value {
    let mut s = fake::steps_for("t-retry", "Rename the config loader", None, None);
    s["task"]["state"] = json!(state);
    for card in s["cards"].as_array_mut().unwrap() {
        if card["key"] == "build" {
            card["state"] = json!(if stuck { "stuck" } else { "todo" });
            card["mark"] = json!(if stuck { "stuck" } else { "todo" });
            card["sentence"] = json!(sentence);
            card["startedAt"] = json!("2026-11-14T11:30:00.000Z");
            card["latestStartedAt"] = json!("2026-11-14T12:02:32.000Z");
            card["finishedAt"] = json!("2026-11-14T12:03:32.000Z");
            card["runs"] = json!([9, 5, 3]);
        }
    }
    s
}

pub fn held_retry_steps(mut s: Value, hold: i64) -> Value {
    s["held"] = json!({ "id": hold, "reason": HOLD_REASON, "lastFailure": "The agent stopped with an error" });
    s
}
