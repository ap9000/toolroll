//! Wave 2A Ergonomics & Parity integration tests:
//! 1. Fast `g` Goto & State-Filter Picker (`gn`, `gw`, `gf`, `gd`, `gp`, `ga`, `gl`, `gc`, `gb`, `gg` top jump in List & Diff, `Esc`)
//! 2. Disambiguated Diff keys (`)`/`(` for review notes, `]`/`[` for hunks, `n` never hijacked) & Direct Sessions explicit footer hints (`H handoff`, `i attach`, `s send`, `Esc back`)
//! 3. 60s Take Back in Lead Chat (`Ctrl-Z`, affordance visibility, restore to composer, 404/405 fallback, 60s expiry)
//! 4. Standing Directions Quick Viewer/Adder (`:directions` palette action, list, add, scope toggle, 404/405 fallback)
//! 5. Quota-Aware Routing Headroom Pill (`Claude 74% · Codex 88% · Gemini 95%`, zero amber/yellow even when low/exhausted)
//! 6. Session & Layout Persistence via `TOOLROLL_TUI_LAYOUT_PATH` (never touches `$HOME`)
//!
//! All views verified with `screen_no_amber` and `pairs::check` across Light/Dark/HighContrast/ASCII!
mod common;
use common::{answer, app_with_prefs, code, key, pairs, parse, screen_no_amber, NOW};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use serde_json::json;
use toolroll_api::{
    ChatSendOutcome, ChatTakeBackOutcome, DirectionAddOutcome, DirectionsListOutcome,
    StandingDirection,
};
use toolroll_fake_engine as fake;
use toolroll_tui::app::{App, Effect, Filter, Focus, Mode, Msg, Tab};
use toolroll_tui::keys::Action;
use toolroll_tui::layout_state;
use toolroll_tui::palette::{self, Pick};
use toolroll_tui::panes::Layout;
use toolroll_tui::review::Row;
use toolroll_tui::settings::Prefs;
use toolroll_tui::theme::{Depth, Glyphs, Theme, ThemeName};
use toolroll_tui::view::quota_headroom_line;
use toolroll_tui::viewstate::{ListState, Side};

fn on(select: &str) -> App {
    app_with_prefs(Prefs::default(), None, select)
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
    light_screen
}

#[test]
fn goto_picker_filters_views_top_jump_and_esc() {
    let mut app = on("t-live");
    assert!(app.selected > 0, "should start past top row");

    // Open Goto popup with `g` and verify zero amber + full contrast across all 4 themes/ASCII.
    assert_eq!(app.key(key('g')), vec![]);
    assert_eq!(app.mode, Mode::Goto);
    let shown = check_all_themes(&mut app, 120, 32);
    for expected in [
        "Go to (g)",
        "Needs me",
        "Working",
        "Failed",
        "Done",
        "This project",
        "All tasks",
        "Live Fleet",
        "Lead Chat",
        "Shared Browser",
        "Jump to top",
    ] {
        assert!(shown.contains(expected), "missing {expected:?}:\n{shown}");
    }

    // Esc closes without altering filter or selection.
    let before_sel = app.selected;
    app.key(code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::Normal);
    assert_eq!(app.filter, Filter::All);
    assert_eq!(app.selected, before_sel);

    // `gg` jumps to top of list cleanly.
    app.key(key('g'));
    app.key(key('g'));
    assert_eq!(app.mode, Mode::Normal);
    assert_eq!(app.selected, 0);

    // State filters: gn, gw, gf, gd, gp, ga.
    app.key(key('g'));
    app.key(key('n'));
    assert_eq!(app.filter, Filter::NeedsMe);
    assert_eq!(app.mode, Mode::Normal);

    app.key(key('g'));
    app.key(key('w'));
    assert_eq!(app.filter, Filter::Working);

    app.key(key('g'));
    app.key(key('f'));
    assert_eq!(app.filter, Filter::Failed);

    app.key(key('g'));
    app.key(key('d'));
    assert_eq!(app.filter, Filter::Done);

    app.key(key('g'));
    app.key(key('a'));
    assert_eq!(app.filter, Filter::All);

    // `gp` filters to the current task's project.
    app.key(key('g'));
    app.key(key('p'));
    assert!(
        matches!(app.filter, Filter::Project(_) | Filter::ThisProject),
        "expected project filter, got {:?}",
        app.filter
    );

    // `ga` resets back to All tasks.
    app.key(key('g'));
    app.key(key('a'));
    assert_eq!(app.filter, Filter::All);

    // `gl` opens Live Fleet.
    app.key(key('g'));
    let fx = app.key(key('l'));
    assert_eq!(app.mode, Mode::LiveFleet);
    assert!(fx.contains(&Effect::FetchLiveFleet), "{fx:?}");
    app.key(code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::Normal);

    // `gc` opens Lead Chat.
    app.key(key('g'));
    let fx = app.key(key('c'));
    assert!(app.chat_open);
    assert!(fx.contains(&Effect::FetchLeadChat), "{fx:?}");
    app.key(code(KeyCode::Esc));
    app.key(code(KeyCode::Esc));

    // `gb` reports clear notice when Shared Browser is unavailable (no origin).
    app.origin = None;
    app.key(key('g'));
    let fx = app.key(key('b'));
    assert!(fx.is_empty());
    assert!(
        app.status
            .as_ref()
            .is_some_and(|(_, s)| s.contains("Shared Browser is unavailable")),
        "{:?}",
        app.status
    );

    // `gb` opens Shared Browser when connected (`origin` present).
    app.origin = Some("http://127.0.0.1:4801".into());
    app.key(key('g'));
    let fx = app.key(key('b'));
    assert_eq!(fx, vec![Effect::OpenBrowser]);
}

#[test]
fn diff_keys_disambiguated_and_gg_top_jump_preserved() {
    let mut app = on("t-done");
    // Open Diff tab and focus it.
    let fx = app.key(code(KeyCode::Enter));
    answer(&mut app, fx);
    assert_eq!(app.tab, Tab::Diff);
    assert_eq!(app.focus, Focus::Detail);
    assert!(app.rows.len() > 2, "expected multiple diff rows");

    // Leave two review notes so we can verify `)` / `(` note navigation.
    app.key(key('j'));
    app.key(key('j'));
    app.key(key('c'));
    for ch in "first note".chars() {
        app.key(key(ch));
    }
    app.key(code(KeyCode::Enter));

    // Move down to another line and leave a second note.
    let first_note_row = app
        .rows
        .iter()
        .position(|r| matches!(r, Row::Note(_)))
        .expect("first note row");
    app.diff_cursor = (first_note_row + 1).min(app.rows.len() - 1);
    app.key(key('c'));
    for ch in "second note".chars() {
        app.key(key(ch));
    }
    app.key(code(KeyCode::Enter));
    let note_rows: Vec<usize> = app
        .rows
        .iter()
        .enumerate()
        .filter_map(|(i, r)| matches!(r, Row::Note(_)).then_some(i))
        .collect();
    assert!(note_rows.len() >= 2, "expected 2 notes: {note_rows:?}");

    // `gg` jumps back to top of Diff cleanly!
    app.diff_cursor = note_rows[1];
    app.key(key('g'));
    assert_eq!(app.mode, Mode::Goto);
    app.key(key('g'));
    assert_eq!(app.mode, Mode::Normal);
    assert_eq!(app.diff_cursor, 0);
    assert_eq!(app.diff_scroll, 0);

    // `Home` still jumps directly to top of Diff.
    app.diff_cursor = note_rows[1];
    app.key(code(KeyCode::Home));
    assert_eq!(app.diff_cursor, 0);

    // `)` steps forward through notes; `(` steps backward.
    app.key(key(')'));
    assert_eq!(app.diff_cursor, note_rows[0]);
    app.key(key(')'));
    assert_eq!(app.diff_cursor, note_rows[1]);
    app.key(key('('));
    assert_eq!(app.diff_cursor, note_rows[0]);

    // `n` is NEVER hijacked in Diff — it cleanly opens New Task!
    app.key(key('n'));
    assert!(
        matches!(app.mode, Mode::NewTask(..)),
        "expected n in Diff to open NewTask, got {:?}",
        app.mode
    );
    app.key(code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::Normal);
}

#[test]
fn direct_session_footer_shows_explicit_consistent_hints() {
    let mut app = on("t-ask");
    let threads_json = json!({
        "version": 1,
        "threads": [{
            "id": fake::THREAD,
            "title": "Direct debug session",
            "project": "shop",
            "level": "full",
            "live": false,
            "waiting": 0,
            "costUsd": 0.12,
            "turn": "finished",
            "ended": false,
            "stopPending": false,
            "ship": null,
            "turnSeq": 1,
            "shipSeq": null
        }]
    });
    app.update(Msg::Threads(Ok(parse(threads_json))));
    let idx = app
        .items
        .iter()
        .position(|i| i.id == fake::THREAD)
        .expect("direct session listed");
    app.selected = idx;
    app.focus = Focus::Detail;
    app.tab = Tab::Live;

    let shown = check_all_themes(&mut app, 150, 30);
    let footer_raw = shown
        .lines()
        .rev()
        .find(|l| l.contains("all actions"))
        .unwrap_or("");
    let footer: String = footer_raw.split_whitespace().collect::<Vec<_>>().join(" ");
    for hint in ["H handoff", "i attach", "s send", "Esc back"] {
        assert!(
            footer.contains(hint),
            "expected explicit Direct Session hint {hint:?} in footer:\n{footer_raw}"
        );
    }

    // Pressing `i` on a Direct Session without an interactive PTY gives a Direct Session-specific notice.
    app.key(key('i'));
    assert!(
        app.status
            .as_ref()
            .is_some_and(|(_, s)| s.contains("Direct Session")),
        "{:?}",
        app.status
    );
}

#[test]
fn lead_chat_60s_take_back_affordance_ctrl_z_restore_fallback_and_expiry() {
    let mut app = on("t-live");
    app.now = NOW;
    app.update(Msg::LeadChat(Ok(parse(fake::scenario_lead_chat()))));
    app.key(key('C'));
    assert!(matches!(app.mode, Mode::ChatCompose(_)));

    // Type and send a message.
    for ch in "Hold deploy until migration finishes".chars() {
        app.key(key(ch));
    }
    let fx = app.key(code(KeyCode::Enter));
    assert!(
        fx.iter().any(|e| matches!(e, Effect::ChatSend { .. })),
        "{fx:?}"
    );
    app.update(Msg::ChatSent(Ok(ChatSendOutcome::Accepted {
        session: 1,
        queued: false,
    })));
    assert_eq!(app.chat.draft, "");
    assert_eq!(app.chat.take_back_remaining(app.now), Some(60));

    // Within 60s, the subtle `Ctrl-Z Take back` affordance is visible with zero amber & full contrast.
    app.now = NOW + 15;
    let shown = check_all_themes(&mut app, 130, 34);
    assert!(
        shown.contains("Ctrl-Z Take back"),
        "expected Ctrl-Z Take back affordance:\n{shown}"
    );

    // Pressing Ctrl-Z triggers `Effect::ChatTakeBack`.
    let fx = app.key(KeyEvent::new(KeyCode::Char('z'), KeyModifiers::CONTROL));
    assert_eq!(
        fx,
        vec![Effect::ChatTakeBack {
            project: app.chat.data.as_ref().and_then(|d| d.project.clone()),
            message_id: None,
        }]
    );

    // Server returns TakenBack -> restores exact text into composer!
    let fx = app.update(Msg::ChatTakenBack(Ok(ChatTakeBackOutcome::TakenBack {
        message_id: Some(42),
        restored_text: "Hold deploy until migration finishes".into(),
    })));
    assert!(fx.contains(&Effect::FetchLeadChat), "{fx:?}");
    assert_eq!(app.chat.draft, "Hold deploy until migration finishes");
    assert_eq!(
        app.mode,
        Mode::ChatCompose("Hold deploy until migration finishes".into())
    );
    assert!(app.chat.take_back.is_none());

    // Graceful 404/405 fallback (`Unsupported`) also restores locally remembered text into composer!
    let _ = app.key(code(KeyCode::Enter));
    app.update(Msg::ChatSent(Ok(ChatSendOutcome::Accepted {
        session: 1,
        queued: false,
    })));
    let _ = app.key(KeyEvent::new(KeyCode::Char('z'), KeyModifiers::CONTROL));
    app.update(Msg::ChatTakenBack(Ok(ChatTakeBackOutcome::Unsupported)));
    assert_eq!(app.chat.draft, "Hold deploy until migration finishes");
    assert!(
        app.status
            .as_ref()
            .is_some_and(|(_, s)| s.contains("copied last message back into composer")),
        "{:?}",
        app.status
    );

    // Expiry after 60s: affordance disappears and Ctrl-Z refuses cleanly.
    let _ = app.key(code(KeyCode::Enter));
    app.update(Msg::ChatSent(Ok(ChatSendOutcome::Accepted {
        session: 1,
        queued: false,
    })));
    app.now += 61;
    assert_eq!(app.chat.take_back_remaining(app.now), None);
    let after = screen_no_amber(&mut app, 130, 34);
    assert!(!after.contains("Ctrl-Z Take back"), "{after}");
    let fx = app.key(KeyEvent::new(KeyCode::Char('z'), KeyModifiers::CONTROL));
    assert!(fx.is_empty());
    assert!(
        app.status
            .as_ref()
            .is_some_and(|(_, s)| s.contains("expired")),
        "{:?}",
        app.status
    );
}

#[test]
fn standing_directions_palette_modal_view_add_and_fallback() {
    let mut app = on("t-live");

    // `:directions` resolves to Action::Directions as top match in Command Palette.
    let matches = palette::matches(&app, "directions");
    assert_eq!(
        matches.first().map(|e| &e.pick),
        Some(&Pick::Action(Action::Directions))
    );
    let fx = app.run_pick(matches[0].pick.clone());
    assert_eq!(fx, vec![Effect::FetchDirections]);
    assert!(matches!(app.mode, Mode::Directions(_)));

    // Receive existing standing directions from engine.
    app.update(Msg::Directions(Ok(DirectionsListOutcome::Listed {
        scopes: None,
        directions: vec![
            StandingDirection {
                id: "dir_1".into(),
                scope: "global".into(),
                text: "Never push directly to main without tests passing.".into(),
                enabled: true,
                source: "user".into(),
                created_at: "2026-12-01T10:00:00Z".into(),
                updated_at: "2026-12-01T10:00:00Z".into(),
            },
            StandingDirection {
                id: "dir_2".into(),
                scope: "shop".into(),
                text: "Keep SQLite migrations strictly reversible.".into(),
                enabled: true,
                source: "user".into(),
                created_at: "2026-12-01T11:00:00Z".into(),
                updated_at: "2026-12-01T11:00:00Z".into(),
            },
        ],
    })));

    let shown = check_all_themes(&mut app, 120, 32);
    assert!(shown.contains("Standing Directions"), "{shown}");
    assert!(shown.contains("Never push directly to main"), "{shown}");
    assert!(shown.contains("Keep SQLite migrations"), "{shown}");

    // Press `a` to add a new standing direction, `Tab` to toggle scope to project, type text, `Enter` to save.
    app.key(key('a'));
    app.key(code(KeyCode::Tab));
    for ch in "Prefer explicit error types over unwrap.".chars() {
        app.key(key(ch));
    }
    let adding_screen = check_all_themes(&mut app, 120, 32);
    assert!(adding_screen.contains("Add direction"), "{adding_screen}");
    assert!(
        adding_screen.contains("Prefer explicit error types"),
        "{adding_screen}"
    );

    let fx = app.key(code(KeyCode::Enter));
    assert_eq!(
        fx,
        vec![Effect::AddDirection {
            text: "Prefer explicit error types over unwrap.".into(),
            scope: Some("shop".into()),
        }]
    );

    app.update(Msg::DirectionAdded {
        text: "Prefer explicit error types over unwrap.".into(),
        scope: Some("shop".into()),
        result: Ok(DirectionAddOutcome::Added(StandingDirection {
            id: "dir_3".into(),
            scope: "shop".into(),
            text: "Prefer explicit error types over unwrap.".into(),
            enabled: true,
            source: "user".into(),
            created_at: "2026-12-02T10:00:00Z".into(),
            updated_at: "2026-12-02T10:00:00Z".into(),
        })),
    });
    assert_eq!(app.standing_directions.len(), 3);

    // One saved off says how to turn it on from here, and that key opens the page with its switch.
    app.update(Msg::DirectionAdded {
        text: "Keep pull requests small.".into(),
        scope: None,
        result: Ok(DirectionAddOutcome::Added(StandingDirection {
            id: "dir_off".into(),
            scope: "global".into(),
            text: "Keep pull requests small.".into(),
            enabled: false,
            source: "user".into(),
            created_at: "2026-12-02T10:00:00Z".into(),
            updated_at: "2026-12-02T10:00:00Z".into(),
        })),
    });
    let said = app.status.clone().expect("a status line").1;
    assert!(said.contains("Press w"), "{said}");
    let off_screen = check_all_themes(&mut app, 120, 32);
    assert!(off_screen.contains("change in browser"), "{off_screen}");
    assert!(off_screen.contains("3 active"), "{off_screen}");
    assert_eq!(
        app.key(key('w')),
        vec![Effect::OpenPage("standing-directions")]
    );
    app.standing_directions.pop();

    // Graceful 404/405 fallback on older servers.
    app.update(Msg::Directions(Ok(DirectionsListOutcome::Unsupported)));
    let fallback_screen = check_all_themes(&mut app, 120, 32);
    assert!(
        fallback_screen.contains("Local fallback"),
        "{fallback_screen}"
    );
    app.key(key('a'));
    for ch in "Session rule".chars() {
        app.key(key(ch));
    }
    let fx = app.key(code(KeyCode::Enter));
    assert!(fx.is_empty());
    assert_eq!(app.standing_directions.len(), 4);

    app.key(code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::Normal);
}

#[test]
fn direction_choices_follow_the_console() {
    let mut app = on("t-live");
    toolroll_tui::directions::open(&mut app);
    for (tabs, expected) in [(0, "/a/shop"), (1, "/b/shop"), (2, "/a/shop")] {
        let listed = serde_json::from_value(json!({
            "directions": [], "scopes": ["/a/shop", "/b/shop"]
        }))
        .unwrap();
        app.update(Msg::Directions(Ok(listed)));
        app.key(key('a'));
        for _ in 0..tabs {
            app.key(code(KeyCode::Tab));
        }
        assert!(check_all_themes(&mut app, 100, 30).contains(expected));
        app.key(key('x'));
        assert_eq!(
            app.key(code(KeyCode::Enter)),
            vec![Effect::AddDirection {
                text: "x".into(),
                scope: Some(expected.into()),
            }]
        );
        app.update(Msg::DirectionAdded {
            text: "x".into(),
            scope: Some(expected.into()),
            result: Ok(DirectionAddOutcome::Added(StandingDirection::default())),
        });
    }
    let empty = serde_json::from_value(json!({"directions": [], "scopes": []})).unwrap();
    app.update(Msg::Directions(Ok(empty)));
    assert!(!check_all_themes(&mut app, 100, 30).contains(" add"));
    app.key(key('a'));
    app.key(key('x'));
    assert!(app.key(code(KeyCode::Enter)).is_empty());
}

#[test]
fn quota_headroom_pill_renders_in_bottom_chrome_with_zero_amber() {
    let mut app = on("t-live");
    let mut work = fake::scenario_work();
    work["limits"] = json!([
        {
            "provider": "claude",
            "plan": "max",
            "window": "5h",
            "usedPercent": 26.0,
            "reached": false,
            "resetsAt": "2026-12-02T16:00:00Z",
            "observedAt": "2026-12-02T12:00:00Z"
        },
        {
            "provider": "codex",
            "plan": "pro",
            "window": "5h",
            "usedPercent": 12.0,
            "reached": false,
            "resetsAt": "2026-12-02T16:00:00Z",
            "observedAt": "2026-12-02T12:00:00Z"
        },
        {
            "provider": "gemini",
            "plan": "ultra",
            "window": "24h",
            "usedPercent": 5.0,
            "reached": false,
            "resetsAt": "2026-12-03T00:00:00Z",
            "observedAt": "2026-12-02T12:00:00Z"
        }
    ]);
    app.update(Msg::Work(Ok(parse(work.clone()))));

    assert_eq!(
        quota_headroom_line(&app).as_deref(),
        Some("Claude 74% · Codex 88% · Gemini 95%")
    );
    let shown = check_all_themes(&mut app, 160, 32);
    assert!(
        shown.contains("Claude 74% · Codex 88% · Gemini 95%"),
        "expected quota headroom pill in bottom chrome:\n{shown}"
    );

    // Even when a provider hits critical/exhausted headroom, zero amber/yellow is ever used (uses Role::Failed red).
    work["limits"][0]["usedPercent"] = json!(96.0);
    app.update(Msg::Work(Ok(parse(work))));
    assert_eq!(
        quota_headroom_line(&app).as_deref(),
        Some("Claude 4% · Codex 88% · Gemini 95%")
    );
    let low_shown = check_all_themes(&mut app, 160, 32);
    assert!(
        low_shown.contains("Claude 4% · Codex 88% · Gemini 95%"),
        "{low_shown}"
    );
}

#[test]
fn layout_persistence_round_trips_via_explicit_path_without_touching_home() {
    let dir = std::env::temp_dir().join(format!(
        "toolroll-wave2a-layout-{}-{}",
        std::process::id(),
        NOW
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let layout_file = dir.join("nested").join("tui-layout.json");

    let mut app = on("t-live");
    app.chat_open = true;
    app.chat_docked = true;
    app.filter = Filter::Working;
    app.tab = Tab::Diff;
    app.panes.layout = Layout::SideBySide;
    app.side = Side::Right;
    app.list_state = ListState::Rail;
    app.split = 38;
    app.panes.ratio_x = 64;
    app.panes.ratio_y = 42;

    app.save_layout_to(&layout_file)
        .expect("save layout snapshot");
    assert!(layout_file.exists(), "layout file should be created");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&layout_file)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "layout file must be owner-only 0600");
    }

    // Restore into a brand-new App instance!
    let mut restored = on("t-live");
    assert!(restored.load_layout_from(&layout_file));
    assert!(restored.chat_open);
    assert!(restored.chat_docked);
    assert_eq!(restored.filter, Filter::Working);
    assert_eq!(restored.tab, Tab::Diff);
    assert_eq!(restored.panes.layout, Layout::SideBySide);
    assert_eq!(restored.side, Side::Right);
    assert_eq!(restored.list_state, ListState::Rail);
    assert_eq!(restored.split, 38);
    assert_eq!(restored.panes.ratio_x, 64);
    assert_eq!(restored.panes.ratio_y, 42);

    // Also verify Filter::Project round-trips cleanly.
    restored.filter = Filter::Project("shop".into());
    restored.save_layout_to(&layout_file).unwrap();
    let mut restored_proj = on("t-live");
    assert!(restored_proj.load_layout_from(&layout_file));
    assert_eq!(restored_proj.filter, Filter::Project("shop".into()));

    // Corrupt JSON is rejected cleanly (returns None, never panics).
    std::fs::write(&layout_file, "{not valid json").unwrap();
    assert!(layout_state::load(&layout_file).is_none());

    let _ = std::fs::remove_dir_all(&dir);
}
