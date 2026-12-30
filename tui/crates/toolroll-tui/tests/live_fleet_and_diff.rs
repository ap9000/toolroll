mod common;

use common::{answer, app_with_prefs, code, key, parse, screen_no_amber, NOW};
use crossterm::event::KeyCode;
use serde_json::json;
use toolroll_api::{ApiError, LiveFleetResponse, LiveRunDiff, LiveRunDiffFile};
use toolroll_fake_engine as fake;
use toolroll_tui::app::{App, Effect, Mode, Msg, Tab};
use toolroll_tui::panes::{subagent_header_text, subagent_summary, Layout};
use toolroll_tui::settings::Prefs;

fn on(select: &str) -> App {
    app_with_prefs(Prefs::default(), None, select)
}

#[test]
fn live_diff_fetches_live_worktree_shows_indicator_and_falls_back_on_error() {
    let mut app = on("t-live");
    // Switch to Diff tab while t-live is running (live_run == Some(LIVE_RUN)).
    let mut fx = vec![];
    while app.tab != Tab::Diff {
        fx = app.key(code(KeyCode::Tab));
    }
    let ask = fx
        .iter()
        .find_map(|e| match e {
            Effect::FetchLiveRunDiff(ask) => Some(ask.clone()),
            _ => None,
        })
        .expect("opening Diff on a running task must emit FetchLiveRunDiff");
    assert_eq!(ask.task, "t-live");
    assert_eq!(ask.run, Some(fake::LIVE_RUN));

    // Deliver a live worktree diff index + file.
    let live_diff: LiveRunDiff = parse(json!({
        "version": 1,
        "task": "t-live",
        "run": fake::LIVE_RUN,
        "live": true,
        "totals": {
            "files": 1,
            "additions": 3,
            "deletions": 1,
            "binary": 0,
            "filesTruncated": false
        },
        "files": [
            {
                "file": 0,
                "path": "src/live.rs",
                "oldPath": null,
                "additions": 3,
                "deletions": 1,
                "binary": false,
                "hunks": 1
            }
        ],
        "patchTruncated": false,
        "problem": null
    }));
    let fx = app.update(Msg::LiveRunDiff(ask.clone(), Ok(live_diff)));
    assert!(app.diff_is_live);
    let file_ask = fx
        .iter()
        .find_map(|e| match e {
            Effect::FetchLiveRunDiffFile(a) => Some(a.clone()),
            _ => None,
        })
        .expect("live diff index should request live diff file");
    let live_file: LiveRunDiffFile = parse(json!({
        "version": 1,
        "task": "t-live",
        "run": fake::LIVE_RUN,
        "live": true,
        "linesTruncated": false,
        "file": {
            "file": 0,
            "path": "src/live.rs",
            "oldPath": null,
            "meta": [],
            "hunks": [
                {
                    "header": "@@ -1,1 +1,3 @@",
                    "lines": [
                        { "kind": "context", "text": "pub fn run() {}", "oldLine": 1, "newLine": 1 },
                        { "kind": "addition", "text": "// streaming worktree edit", "oldLine": null, "newLine": 2 }
                    ]
                }
            ],
            "lineCount": 3
        }
    }));
    app.update(Msg::LiveRunDiffFile(file_ask, Ok(live_file)));

    let shown = screen_no_amber(&mut app, 140, 32);
    assert!(
        shown.contains("Live worktree"),
        "Diff header should show quiet 'Live worktree' indicator:\n{shown}"
    );
    assert!(shown.contains("src/live.rs") || shown.contains("live.rs"));

    // Now simulate a 404/refusal on the next live diff refresh -> falls back cleanly to sealed FetchDiff.
    let mut app2 = on("t-live");
    let mut fx2 = vec![];
    while app2.tab != Tab::Diff {
        fx2 = app2.key(code(KeyCode::Tab));
    }
    let ask2 = fx2
        .iter()
        .find_map(|e| match e {
            Effect::FetchLiveRunDiff(a) => Some(a.clone()),
            _ => None,
        })
        .unwrap();
    let fallback_fx = app2.update(Msg::LiveRunDiff(
        ask2,
        Err(ApiError::Refused(
            "Couldn't read the live worktree changes (status 404).".into(),
        )),
    ));
    assert!(!app2.diff_is_live);
    assert!(
        fallback_fx
            .iter()
            .any(|e| matches!(e, Effect::FetchDiff(_))),
        "404 on live diff should fall back cleanly to sealed FetchDiff: {fallback_fx:?}"
    );
}

#[test]
fn live_text_keeps_its_author_in_the_transcript_and_helper_strip() {
    let mut t = toolroll_tui::app::Transcript::default();
    let mut records: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../../test/fixtures/live-words.json")).unwrap();
    t.main = records.iter().cloned().map(parse).collect();
    let shown = toolroll_tui::transcript::lines(&t, 80, 0)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    for line in [
        "Reading the tests",
        "Toolroll · Part 4 of 14",
        "Reviewer · Part 4 of 14",
        "Reviewer · Checking totals",
    ] {
        assert!(shown.iter().any(|s| s.contains(line)));
    }
    let mut reviewer = records.pop().unwrap();
    reviewer["s"] = json!(1);
    t.sub.push(parse(reviewer));
    assert_eq!(
        subagent_summary(&t),
        Some((1, "Reviewer · Checking totals".to_string()))
    );
}

#[test]
fn unfocused_split_pane_tracks_and_renders_subagent_activity() {
    let mut app = on("t-done");
    // Open side-by-side split view; t-live becomes the unfocused watched pane in slot 1.
    let fx = app.key(key('V'));
    assert_eq!(app.panes.layout, Layout::SideBySide);
    // Answering FetchSteps for watched t-live must also fetch `file: "sub"`.
    answer(&mut app, fx);
    let watch = app.panes.slots[1].as_ref().expect("watched slot 1");
    assert_eq!(watch.task, "t-live");
    assert_eq!(watch.transcript.run, Some(fake::LIVE_RUN));

    // Deliver two active subagent streams on `file: "sub"` for the watched run.
    let sub_window = json!({
        "version": 1,
        "session": { "kind": "run", "id": fake::LIVE_RUN, "task": null },
        "room": format!("agent:{}", fake::LIVE_RUN),
        "live": true,
        "file": "sub",
        "window": {
            "ok": true,
            "records": [
                { "k": "child", "s": 1, "at": "2026-11-14T12:00:01.000Z", "parent": "s1", "desc": "Inspect diff parser" },
                { "k": "step", "s": 1, "at": "2026-11-14T12:00:02.000Z", "id": "sub1", "kind": "read", "target": "src/diff.rs" },
                { "k": "child", "s": 2, "at": "2026-11-14T12:00:03.000Z", "parent": "s1", "desc": "Run test suite" },
                { "k": "step", "s": 2, "at": "2026-11-14T12:00:04.000Z", "id": "sub2", "kind": "command", "target": "cargo test" }
            ],
            "cursor": "sub-c2",
            "restarted": true,
            "earlier": false,
            "quarantined": 0,
            "skipped": 0,
            "more": false
        }
    });
    app.update(Msg::Live(fake::LIVE_RUN, "sub", Ok(parse(sub_window))));

    let watch = app.panes.slots[1].as_ref().unwrap();
    let (count, latest) = subagent_summary(&watch.transcript).expect("two active helpers");
    assert_eq!(count, 2);
    assert_eq!(latest, "Ran cargo test");
    assert_eq!(
        subagent_header_text(count, &latest),
        "2 helpers · Ran cargo test"
    );

    let shown = screen_no_amber(&mut app, 160, 34);
    assert!(
        shown.contains("2 helpers · Ran cargo test"),
        "Unfocused split pane header must show active helpers + latest step:\n{shown}"
    );
}

#[test]
fn live_fleet_overview_navigation_rendering_and_actions() {
    let mut app = on("t-done");
    let fx = app.key(key('L'));
    assert_eq!(app.mode, Mode::LiveFleet);
    assert!(fx.contains(&Effect::Watch(app.rooms())));
    assert!(app.rooms().contains(&"agents-live".to_string()));
    assert!(
        fx.contains(&Effect::FetchLiveFleet),
        "L should fetch /agents/live: {fx:?}"
    );

    let fleet: LiveFleetResponse = parse(json!({
        "version": 1,
        "tiles": [
            {
                "runId": fake::LIVE_RUN,
                "taskId": "t-live",
                "title": "Upgrade the test runner",
                "project": "shop",
                "role": "builder",
                "provider": "claude",
                "model": "sonnet",
                "state": "working",
                "now": "Running vitest",
                "subagentCount": 2,
                "changedFiles": 3,
                "startedAt": "2026-11-14T12:00:00.000Z"
            },
            {
                "runId": 88,
                "taskId": "t-ask",
                "title": "Choose session timeout",
                "project": "shop",
                "role": "planner",
                "provider": "codex",
                "model": "o3",
                "state": "needs-you",
                "now": "Waiting on answer",
                "subagentCount": 0,
                "changedFiles": 1,
                "startedAt": "2026-11-14T11:55:00.000Z"
            }
        ]
    }));
    app.now = NOW;
    app.update(Msg::LiveFleet(Ok(fleet)));
    // Sorted with needs-you first, then working.
    assert_eq!(app.fleet.tiles.len(), 2);
    assert_eq!(app.fleet.tiles[0].task_id, "t-ask");
    assert_eq!(app.fleet.tiles[1].task_id, "t-live");

    let shown = screen_no_amber(&mut app, 140, 32);
    assert!(shown.contains("Live fleet"), "{shown}");
    assert!(
        shown.contains("Role") && shown.contains("Project") && shown.contains("Elapsed"),
        "{shown}"
    );
    assert!(
        shown.contains("Upgrade the test runner") || shown.contains("Upgrade"),
        "{shown}"
    );

    // j selects t-live, k goes back, j selects t-live again.
    app.key(key('j'));
    assert_eq!(app.fleet.selected, 1);
    app.key(key('k'));
    assert_eq!(app.fleet.selected, 0);
    app.key(key('j'));
    assert_eq!(app.fleet.selected, 1);

    // Enter focuses t-live and closes modal.
    let fx = app.key(code(KeyCode::Enter));
    assert_eq!(app.mode, Mode::Normal);
    assert_eq!(app.selected_id().as_deref(), Some("t-live"));
    answer(&mut app, fx);

    // Reopen L and pin t-ask into side-by-side split with 'v'.
    app.key(key('L'));
    assert_eq!(app.mode, Mode::LiveFleet);
    app.fleet.selected = 0; // t-ask
    let fx = app.key(key('v'));
    assert_eq!(app.mode, Mode::Normal);
    assert_eq!(app.panes.layout, Layout::SideBySide);
    assert!(app.panes.watches().any(|w| w.task == "t-ask"));
    answer(&mut app, fx);

    // Reopen L and pin into grid split with 'h'.
    app.key(key('L'));
    app.fleet.selected = 0;
    app.key(key('h'));
    assert_eq!(app.mode, Mode::Normal);
    assert_eq!(app.panes.layout, Layout::Grid);

    // Reopen L and test p (Pause), s (Steer), x (Stop), and L/Esc close.
    app.key(key('L'));
    app.fleet.selected = 1; // t-live (run_id = LIVE_RUN)
    let fx = app.key(key('p'));
    assert_eq!(app.mode, Mode::Normal);
    assert!(
        fx.iter()
            .any(|e| matches!(e, Effect::Act { path, .. } if path == "/t/t-live/pause")),
        "p in Fleet should post pause: {fx:?}"
    );

    app.key(key('L'));
    app.fleet.selected = 1;
    app.key(key('s'));
    assert_eq!(app.mode, Mode::Steer(String::new()));
    app.key(code(KeyCode::Esc));

    app.key(key('L'));
    app.fleet.selected = 1;
    app.key(key('x'));
    assert_eq!(app.mode, Mode::ConfirmStop(fake::LIVE_RUN));
    app.key(code(KeyCode::Esc));

    app.key(key('L'));
    assert_eq!(app.mode, Mode::LiveFleet);
    app.key(key('L'));
    assert_eq!(app.mode, Mode::Normal);

    app.key(key('L'));
    assert_eq!(app.mode, Mode::LiveFleet);
    let closed = app.key(code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::Normal);
    assert!(closed.contains(&Effect::Watch(app.rooms())));
    assert!(!app.rooms().contains(&"agents-live".to_string()));
}

/// CPU and memory as the engine measured them, on every tile that has them and no other.
#[test]
fn the_fleet_shows_cpu_and_memory() {
    let mut app = on("t-done");
    app.key(key('L'));
    let tile = |id: &str, run: i64| {
        json!({ "runId": run, "taskId": id, "title": id, "project": "shop", "role": "builder",
            "provider": "claude", "model": "sonnet", "state": "working", "now": "Running vitest",
            "subagentCount": 0, "changedFiles": 0, "startedAt": "2026-11-14T12:00:00.000Z" })
    };
    let mut measured = tile("t-live", fake::LIVE_RUN);
    measured["cpuPercent"] = json!(12.5);
    measured["rssBytes"] = json!(734_003_200);
    let tiles = json!([measured, tile("t-rate", 88)]);
    app.now = NOW;
    app.update(Msg::LiveFleet(Ok(parse(
        json!({ "version": 1, "tiles": tiles }),
    ))));
    for (w, h) in [(140, 32), (80, 24)] {
        let shown = screen_no_amber(&mut app, w, h);
        assert_eq!(shown.matches("12.5% CPU  734 MB").count(), 1, "{shown}");
        assert_eq!(shown.matches("% CPU").count(), 1, "{shown}");
    }
}
