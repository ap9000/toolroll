//! Wave 2 Living Task Overview integration tests:
//! 1. Sticky `Now Doing` bar during `preparing-worktree`, `worktree-blocked` (iCloud snag), and active builds.
//! 2. Live checklist rendering (`Progress 2/4`, `✓ / ◐ / ○`) + `TodoWrite` `LiveRecord::Step` deserialization.
//! 3. 3-part completion overview card ("What landed / Snags hit / Next steps") + clickable `NextStep` pills
//!    (including `send-back` with `prefill`, `diff` with file-rail `+N temp files hidden`, `settings-agents`,
//!    `terminal`, `ask-lead`, `retry`).
//! 4. Expandable `"▸ Worked · N steps"` tool folds in `Live` toggling cleanly on mouse click.
//! 5. Zero-amber & `DRAWN_PAIRS` contrast verification across Light, Dark, HighContrast, and ASCII themes,
//!    plus 404 graceful fallback in `toolroll_api::Client::fetch_task_overview`.
mod common;
use common::{answer, app_with_prefs, draw_no_amber, key, pairs, parse, screen_no_amber};
use crossterm::event::{KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use serde_json::json;
use toolroll_api::{redeem, LiveRecord, TaskOverview};
use toolroll_fake_engine::{self as fake, scenario, FakeEngine};
use toolroll_tui::app::{App, Effect, Mode, Msg, NextStepAction, Tab};
use toolroll_tui::settings::Prefs;
use toolroll_tui::theme::{Depth, Glyphs, Theme, ThemeName};

fn on(select: &str) -> App {
    app_with_prefs(Prefs::default(), None, select)
}

fn click(app: &mut App, x: u16, y: u16) -> Vec<Effect> {
    app.mouse(MouseEvent {
        kind: MouseEventKind::Down(MouseButton::Left),
        column: x,
        row: y,
        modifiers: KeyModifiers::NONE,
    })
}

fn check_all_themes(app: &mut App, w: u16, h: u16) -> String {
    let mut light_screen = String::new();
    for (theme, glyphs) in [
        (ThemeName::Light, Glyphs::Unicode),
        (ThemeName::Dark, Glyphs::Unicode),
        (ThemeName::HighContrast, Glyphs::Unicode),
        (ThemeName::Dark, Glyphs::Ascii),
    ] {
        app.prefs.theme = Theme::build(theme, Depth::TrueColor, None, &[]).0;
        app.prefs.settings.glyphs = glyphs;
        let shown = screen_no_amber(app, w, h);
        if theme == ThemeName::Light && glyphs == Glyphs::Unicode {
            light_screen = shown;
        }
        pairs::check(app, w, h);
    }
    app.prefs.theme = Theme::build(ThemeName::Light, Depth::TrueColor, None, &[]).0;
    app.prefs.settings.glyphs = Glyphs::Unicode;
    // Leave areas populated from the Light Unicode draw for subsequent hitbox assertions.
    draw_no_amber(app, w, h);
    light_screen
}

#[test]
fn sticky_now_doing_bar_during_preparing_worktree_and_worktree_blocked() {
    let mut app = on("t-live");
    assert!(app.overview.is_none());

    // Selecting another task clears any previous overview and emits Effect::FetchOverview for the new task.
    let preparing: TaskOverview = parse(json!({
        "ok": true,
        "version": 1,
        "taskId": "t-live",
        "title": "Polish visuals",
        "project": "mayhem-spire",
        "state": "queued",
        "runId": null,
        "nowDoing": {
            "phase": "preparing-worktree",
            "label": "Preparing git worktree & starting builder…",
            "detail": "Setting up an isolated worktree for mayhem-spire",
            "agent": null,
            "model": null,
            "startedAt": "2026-12-02T11:30:00Z",
            "elapsedSec": 14,
            "filesEdited": 0,
            "activeStep": null
        },
        "checklist": null,
        "summary": null,
        "snags": [],
        "nextSteps": []
    }));
    app.update(Msg::Overview("t-live".into(), Some(preparing)));
    assert!(app.overview_here().is_some());

    let shown = check_all_themes(&mut app, 130, 34);
    assert!(shown.contains("Preparing"), "{shown}");
    assert!(
        shown.contains("Preparing git worktree & starting builder"),
        "{shown}"
    );
    assert!(shown.contains("14s"), "{shown}");
    assert!(
        shown.contains("Setting up an isolated worktree for mayhem-spire"),
        "{shown}"
    );

    // iCloud worktree-blocked snag: red Blocked badge + plain-English Finder recovery detail underneath.
    let blocked: TaskOverview = parse(json!({
        "ok": true,
        "version": 1,
        "taskId": "t-live",
        "title": "Polish visuals",
        "project": "mayhem-spire",
        "state": "queued",
        "runId": null,
        "nowDoing": {
            "phase": "worktree-blocked",
            "label": "Waiting on iCloud Drive (12 evicted .git files)",
            "detail": "Right-click this repo in Finder -> Keep Downloaded, or clone it outside ~/Documents.",
            "agent": null,
            "model": null,
            "startedAt": "2026-12-02T11:30:00Z",
            "elapsedSec": 47,
            "filesEdited": 0,
            "activeStep": null
        },
        "checklist": null,
        "summary": null,
        "snags": [
            {
                "kind": "git",
                "title": "Waiting on iCloud Drive (12 evicted .git files)",
                "detail": "Right-click this repo in Finder -> Keep Downloaded, or clone it outside ~/Documents.",
                "rawRequirement": null
            }
        ],
        "nextSteps": []
    }));
    app.update(Msg::Overview("t-live".into(), Some(blocked)));
    let shown = check_all_themes(&mut app, 130, 34);
    assert!(shown.contains("Blocked"), "{shown}");
    assert!(
        shown.contains("Waiting on iCloud Drive (12 evicted .git files)"),
        "{shown}"
    );
    assert!(
        shown.contains("Right-click this repo in Finder -> Keep Downloaded"),
        "{shown}"
    );

    // Active live run: agent badge + active step + elapsed + files edited.
    let active: TaskOverview = parse(json!({
        "ok": true,
        "version": 1,
        "taskId": "t-live",
        "title": "Polish visuals",
        "project": "mayhem-spire",
        "state": "running",
        "runId": 42,
        "nowDoing": {
            "phase": "building",
            "label": "Running npm test",
            "detail": "Building",
            "agent": "codex",
            "model": "gpt-6-astra",
            "startedAt": "2026-12-02T11:30:00Z",
            "elapsedSec": 124,
            "filesEdited": 8,
            "activeStep": "Running npm test"
        },
        "checklist": null,
        "summary": null,
        "snags": [],
        "nextSteps": []
    }));
    app.update(Msg::Overview("t-live".into(), Some(active)));
    let shown = check_all_themes(&mut app, 130, 34);
    assert!(shown.contains("codex"), "{shown}");
    assert!(shown.contains("Running npm test"), "{shown}");
    assert!(shown.contains("2m 04s"), "{shown}");
    assert!(shown.contains("8 files edited"), "{shown}");

    // Switching to another task clears overview and emits FetchOverview for that task.
    let fx = app.key(key('k'));
    assert!(app.overview.is_none());
    let next_id = app.selected_item().unwrap().id.clone();
    assert!(
        fx.contains(&Effect::FetchOverview(next_id)),
        "expected FetchOverview on task switch: {fx:?}"
    );
}

#[test]
fn live_checklist_rendering_and_todowrite_step_deserialization() {
    // 1. LiveRecord::Step with checklist deserializes cleanly, while legacy Step without checklist round-trips identically.
    let with_checklist_json = json!({
        "k": "step",
        "at": "2026-12-02T11:31:00Z",
        "id": "todo-1",
        "kind": "plan",
        "target": "Update checklist",
        "checklist": [
            { "text": "Audit screens", "status": "done" },
            { "text": "Fix shader bloom", "status": "done" },
            { "text": "Tune camera shake", "status": "active" },
            { "text": "Verify 60fps build", "status": "todo" }
        ]
    });
    let rec: LiveRecord =
        serde_json::from_value(with_checklist_json).expect("parse TodoWrite step");
    match &rec {
        LiveRecord::Step { checklist, .. } => {
            let items = checklist.as_ref().expect("checklist present");
            assert_eq!(items.len(), 4);
            assert_eq!(items[0].status, "done");
            assert_eq!(items[2].status, "active");
            assert_eq!(items[3].status, "todo");
        }
        other => panic!("expected LiveRecord::Step, got {other:?}"),
    }

    let legacy_json = json!({
        "k": "step",
        "at": "2026-12-02T11:31:00Z",
        "id": "s-1",
        "kind": "edit",
        "target": "src/main.rs"
    });
    let legacy: LiveRecord =
        serde_json::from_value(legacy_json.clone()).expect("parse legacy step");
    assert_eq!(serde_json::to_value(&legacy).unwrap(), legacy_json);

    // 2. Checklist extracted straight from LiveRecord::Step renders even before overview arrives.
    let mut app = on("t-live");
    assert!(app.overview.is_none());
    app.transcript.main.push(rec);
    app.transcript.version += 1;
    let shown = check_all_themes(&mut app, 130, 34);
    assert!(shown.contains("Progress 2/4"), "{shown}");
    assert!(shown.contains("✓ Audit screens"), "{shown}");
    assert!(shown.contains("✓ Fix shader bloom"), "{shown}");
    assert!(shown.contains("◐ Tune camera shake"), "{shown}");
    assert!(shown.contains("○ Verify 60fps build"), "{shown}");

    // 3. Checklist from overview.checklist overrides/renders cleanly alongside Now Doing.
    let ov: TaskOverview = parse(json!({
        "ok": true,
        "version": 1,
        "taskId": "t-live",
        "title": "Polish visuals",
        "project": "mayhem-spire",
        "state": "running",
        "runId": 42,
        "nowDoing": {
            "phase": "building",
            "label": "Editing src/fx.ts",
            "detail": "Building",
            "agent": "claude",
            "model": "claude-opus",
            "startedAt": "2026-12-02T11:30:00Z",
            "elapsedSec": 65,
            "filesEdited": 3,
            "activeStep": "Editing src/fx.ts"
        },
        "checklist": {
            "done": 3,
            "total": 4,
            "items": [
                { "text": "Audit screens", "status": "done" },
                { "text": "Fix shader bloom", "status": "done" },
                { "text": "Tune camera shake", "status": "done" },
                { "text": "Verify 60fps build", "status": "active" }
            ]
        },
        "summary": null,
        "snags": [],
        "nextSteps": []
    }));
    app.update(Msg::Overview("t-live".into(), Some(ov)));
    let shown = check_all_themes(&mut app, 130, 34);
    assert!(shown.contains("Progress 3/4"), "{shown}");
    assert!(shown.contains("◐ Verify 60fps build"), "{shown}");
}

#[test]
fn completion_overview_card_snags_clickable_next_steps_and_diff_bloat_hint() {
    let mut app = on("t-done");
    let overview: TaskOverview = parse(json!({
        "ok": true,
        "version": 1,
        "taskId": "t-done",
        "title": "Polish Mayhem Spire visuals and game feel",
        "project": "mayhem-spire",
        "state": "done",
        "runId": 31,
        "nowDoing": null,
        "checklist": null,
        "summary": {
            "headline": "Upgraded hitstop, screen shake, and particle trails across combat arenas.",
            "shippedBullets": [
                "Added directional hitstop and crisp damage flashes",
                "Tuned boss telegraph silhouettes and audio ducking"
            ],
            "verificationLine": "npm run build && npm test passed (42/42)",
            "sourceFilesCount": 11,
            "additions": 339,
            "deletions": 26,
            "hiddenBloatCount": 748
        },
        "snags": [
            {
                "kind": "browser",
                "title": "Browser preview & screenshots blocked in sandbox",
                "detail": "Playwright could not bind localhost inside the sandbox.",
                "rawRequirement": null
            }
        ],
        "nextSteps": [
            {
                "id": "review-diff",
                "label": "Review 11 changed files",
                "description": "+339/−26 across source files",
                "kind": "diff",
                "primary": true,
                "prefill": null
            },
            {
                "id": "send-back-fix",
                "label": "Send back with fix note",
                "description": "Ask builder to finish screenshot pass",
                "kind": "send-back",
                "primary": false,
                "prefill": "Please re-run the visual smoke check with headless screenshots enabled."
            },
            {
                "id": "agents-settings",
                "label": "Check agents",
                "description": "Configure credentials",
                "kind": "settings-agents",
                "primary": false,
                "prefill": null
            },
            {
                "id": "open-terminal",
                "label": "Open terminal",
                "description": "Inspect worktree",
                "kind": "terminal",
                "primary": false,
                "prefill": null
            },
            {
                "id": "ask-lead",
                "label": "Ask Lead",
                "description": "Discuss next steps",
                "kind": "ask-lead",
                "primary": false,
                "prefill": null
            }
        ]
    }));
    app.update(Msg::Overview("t-done".into(), Some(overview)));

    // Render and verify 3-part card + zero amber across all 4 themes.
    let shown = check_all_themes(&mut app, 130, 38);
    assert!(shown.contains("What landed"), "{shown}");
    assert!(shown.contains("11 source files"), "{shown}");
    assert!(shown.contains("+339"), "{shown}");
    assert!(shown.contains("−26"), "{shown}");
    assert!(shown.contains("748 temp/cache files hidden"), "{shown}");
    assert!(shown.contains("Upgraded hitstop"), "{shown}");
    assert!(
        shown.contains("npm run build && npm test passed"),
        "{shown}"
    );
    assert!(shown.contains("Snags hit"), "{shown}");
    assert!(
        shown.contains("Browser preview & screenshots blocked in sandbox"),
        "{shown}"
    );
    assert!(shown.contains("Next steps"), "{shown}");
    assert!(shown.contains("Review 11 changed files"), "{shown}");
    assert!(shown.contains("Send back with fix note"), "{shown}");

    // 1. Clicking the Send Back pill with prefill opens Mode::SendBack pre-populated with that exact text!
    let send_back_rect = app
        .areas
        .next_step_actions
        .iter()
        .find_map(|(r, act)| {
            matches!(act, NextStepAction::SendBackPrefill(s) if s.contains("headless screenshots"))
                .then_some(*r)
        })
        .expect("SendBackPrefill hitbox registered");
    click(&mut app, send_back_rect.x + 1, send_back_rect.y);
    match &app.mode {
        Mode::SendBack(_, text) => {
            assert_eq!(
                text,
                "Please re-run the visual smoke check with headless screenshots enabled."
            );
        }
        other => panic!("expected Mode::SendBack with prefill, got {other:?}"),
    }

    // Close SendBack dialog and click the Diff pill.
    app.mode = Mode::Normal;
    draw_no_amber(&mut app, 130, 38);
    let diff_rect = app
        .areas
        .next_step_actions
        .iter()
        .find_map(|(r, act)| (*act == NextStepAction::ViewDiff).then_some(*r))
        .expect("ViewDiff hitbox registered");
    let fx = click(&mut app, diff_rect.x + 1, diff_rect.y);
    assert_eq!(app.tab, Tab::Diff);
    answer(&mut app, fx);

    // On Diff tab (wide enough for the "Changed files" rail), verify the subtle dim bloat hint appears with zero amber!
    let diff_shown = check_all_themes(&mut app, 160, 38);
    assert!(diff_shown.contains("Changed files"), "{diff_shown}");
    assert!(
        diff_shown.contains("+748 temp files hidden"),
        "{diff_shown}"
    );

    // Switch back to Live and verify clicking `settings-agents` opens the Agents screen.
    app.tab = Tab::Live;
    draw_no_amber(&mut app, 130, 38);
    let agents_rect = app
        .areas
        .next_step_actions
        .iter()
        .find_map(|(r, act)| (*act == NextStepAction::SettingsAgents).then_some(*r))
        .expect("SettingsAgents hitbox registered");
    click(&mut app, agents_rect.x + 1, agents_rect.y);
    assert!(app.agents_screen.is_some());
}

#[test]
fn expandable_worked_steps_folds_toggle_on_click() {
    let mut app = on("t-live");
    // Provide an overview so fold mode is active.
    let ov: TaskOverview = parse(json!({
        "ok": true,
        "version": 1,
        "taskId": "t-live",
        "title": "Build feature",
        "project": "shop",
        "state": "running",
        "runId": 42,
        "nowDoing": {
            "phase": "building",
            "label": "Writing final tests",
            "detail": "Building",
            "agent": "codex",
            "model": null,
            "startedAt": null,
            "elapsedSec": 30,
            "filesEdited": 2,
            "activeStep": "Writing final tests"
        },
        "checklist": null,
        "summary": null,
        "snags": [],
        "nextSteps": []
    }));
    app.update(Msg::Overview("t-live".into(), Some(ov)));

    // Replace transcript with 3 completed steps followed by an agent summary message.
    app.transcript.main = vec![
        parse(
            json!({ "k": "step", "at": "2026-12-02T11:30:01Z", "id": "s1", "kind": "read", "target": "src/alpha.rs" }),
        ),
        parse(json!({ "k": "done", "at": "2026-12-02T11:30:02Z", "id": "s1", "ok": true })),
        parse(
            json!({ "k": "step", "at": "2026-12-02T11:30:03Z", "id": "s2", "kind": "edit", "target": "src/beta.rs" }),
        ),
        parse(json!({ "k": "done", "at": "2026-12-02T11:30:04Z", "id": "s2", "ok": true })),
        parse(
            json!({ "k": "step", "at": "2026-12-02T11:30:05Z", "id": "s3", "kind": "command", "target": "cargo test" }),
        ),
        parse(json!({ "k": "done", "at": "2026-12-02T11:30:06Z", "id": "s3", "ok": true })),
        parse(json!({ "k": "say", "at": "2026-12-02T11:30:07Z", "t": ["All checks look good."] })),
    ];
    app.transcript.live = false;
    app.transcript.version += 1;

    // Collapsed by default: shows "▸ Worked · 3 steps" and hides inner step details.
    let collapsed = check_all_themes(&mut app, 130, 34);
    assert!(collapsed.contains("▸ Worked · 3 steps"), "{collapsed}");
    assert!(!collapsed.contains("Edited src/beta.rs"), "{collapsed}");
    assert!(collapsed.contains("All checks look good."), "{collapsed}");

    let (fold_rect, fold_id) = app
        .areas
        .fold_toggles
        .first()
        .copied()
        .expect("fold toggle hitbox registered");
    assert_eq!(fold_id, 0);

    // Click to expand: shows "▾ Worked · 3 steps" and inner step details.
    click(&mut app, fold_rect.x + 2, fold_rect.y);
    assert!(app.expanded_folds.contains(&0));
    let expanded = check_all_themes(&mut app, 130, 34);
    assert!(expanded.contains("▾ Worked · 3 steps"), "{expanded}");
    assert!(expanded.contains("Edited src/beta.rs"), "{expanded}");

    // Click again to collapse back.
    let (fold_rect2, _) = app
        .areas
        .fold_toggles
        .first()
        .copied()
        .expect("expanded fold toggle hitbox registered");
    click(&mut app, fold_rect2.x + 2, fold_rect2.y);
    assert!(!app.expanded_folds.contains(&0));
    let collapsed_again = check_all_themes(&mut app, 130, 34);
    assert!(
        collapsed_again.contains("▸ Worked · 3 steps"),
        "{collapsed_again}"
    );
    assert!(
        !collapsed_again.contains("Edited src/beta.rs"),
        "{collapsed_again}"
    );
}

#[test]
fn thread_selection_never_emits_fetch_overview() {
    let mut app = App::new(false, Some("/home/me/shop".into()));
    app.update(Msg::Work(Ok(parse(fake::scenario_work()))));
    app.update(Msg::Threads(Ok(parse(json!({
        "version": 1,
        "on": true,
        "threads": [{
            "id": fake::THREAD,
            "title": "Explore shader bloom",
            "project": "shop",
            "level": null,
            "live": true,
            "waiting": 0,
            "costUsd": null,
            "turn": "running",
            "ended": false,
            "stopPending": false,
            "ship": null,
            "turnSeq": 1,
            "shipSeq": null
        }]
    })))));
    let thread_idx = app
        .items
        .iter()
        .position(|i| i.thread)
        .expect("thread row present");
    let mut fx = vec![];
    while app.selected != thread_idx {
        fx = app.key(key('j'));
    }
    assert!(
        !fx.iter().any(|e| matches!(e, Effect::FetchOverview(_))),
        "threads must never emit Effect::FetchOverview: {fx:?}"
    );
}

#[tokio::test]
async fn fetch_task_overview_falls_back_to_none_on_404() {
    let engine = FakeEngine::start(scenario(), 0).await;
    let client = redeem(&engine.link()).await.expect("redeem");
    let res = client
        .fetch_task_overview("t-live")
        .await
        .expect("404 should gracefully return Ok(None)");
    assert_eq!(res, None);
}
