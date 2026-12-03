//! Integration tests for:
//! 1. Welcome screen agent chips: green `✓ <Agent> ready` for all signed-in agents, hiding legacy `gemini`
//!    when `antigravity` is present, and `· needs a check` strictly for `unknown`.
//! 2. First-class Pi (`pi` / `pi-coding-agent`) harness support across Coordinator Switcher (`Ctrl-M`),
//!    1-Key Handoff (`H`), Multi-Agent Direct Sessions (`T`), and the Agent-Tabs Model Switcher.
//! 3. Orca-style Agent-Tabs-on-Top Model & Harness Switcher (`Ctrl-M` / `m`):
//!    `←`/`→`/`Tab`/`Shift-Tab` across `[Claude] [Codex] [Gemini] [Pi]`, `j`/`k` model picking,
//!    `e` effort cycling (`low / medium / high / xhigh / max`), idle + mid-turn switching with
//!    `Switching to Codex after this turn…` and inline `── Switched from Claude → Codex ──` dividers.
//! 4. 1-key global model setup (`M` from anywhere & inside `A` Agents, plus `:models` in Command Palette).
//!
//! All screens verified with `screen_no_amber` and `pairs::check` across Light/Dark/HighContrast/ASCII.
mod common;
use common::{app_with_prefs, code, key, pairs, parse, screen_no_amber, NOW};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::backend::TestBackend;
use ratatui::Terminal;
use serde_json::json;
use toolroll_api::{
    agent_display_name, coordinator_display_name, relay_chip_name, AgentsRead, DirectChatMutated,
    DirectChatTurn, DirectChatsList, LiveThreads,
};
use toolroll_fake_engine as fake;
use toolroll_tui::agents::Focus as AgentsFocus;
use toolroll_tui::app::{App, Effect, Focus, Mode, Msg, Tab};
use toolroll_tui::chat_providers::{available_providers, SwitcherTarget};
use toolroll_tui::keys::Action;
use toolroll_tui::palette::{self, Pick};
use toolroll_tui::settings::Prefs;
use toolroll_tui::theme::{Depth, Glyphs, Theme, ThemeName};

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
        if glyphs == Glyphs::Ascii {
            assert!(shown.is_ascii(), "ASCII mode emitted non-ASCII:\n{shown}");
        }
        if theme == ThemeName::Light && glyphs == Glyphs::Unicode {
            light_screen = shown;
        }
        pairs::check(app, w, h);
    }
    app.prefs.theme = Theme::build(ThemeName::Light, Depth::TrueColor, None, &[]).0;
    app.prefs.settings.glyphs = Glyphs::Unicode;
    light_screen
}

fn agent_row(id: &str, name: &str, state: &str, ready: bool) -> serde_json::Value {
    json!({
        "id": id,
        "name": name,
        "state": state,
        "how": if state == "signed-in" { json!("Signed in") } else { serde_json::Value::Null },
        "signIn": null,
        "ready": ready,
        "next": null,
        "setup": {
            "install": null,
            "canInstall": false,
            "signIn": null,
            "canSignIn": false,
            "key": null,
            "check": null,
            "note": null,
            "registry": null,
            "registryUnsure": false
        }
    })
}

fn agents_with_antigravity_and_pi() -> AgentsRead {
    parse(json!({
        "version": 1,
        "checkedAt": "2026-12-02T10:00:00.000Z",
        "agents": [
            agent_row("claude", "Claude Code", "signed-in", true),
            agent_row("codex", "Codex", "signed-in", false),
            agent_row("antigravity", "Gemini", "signed-in", false),
            agent_row("gemini", "Gemini CLI", "signed-in", true),
            agent_row("opencode", "OpenCode", "signed-in", false),
            agent_row("pi", "Pi", "signed-in", false),
            agent_row("goose", "Goose", "unknown", false),
            agent_row("droid", "Droid", "not-installed", false)
        ],
        "firstTask": { "id": "claude", "name": "Claude Code" },
        "lines": ["Your first task goes to Claude Code."]
    }))
}

#[test]
fn welcome_chips_show_green_ready_for_signed_in_agents_hide_legacy_gemini_and_keep_unknown_needs_check(
) {
    let mut app = App::new(false, Some("/home/me/shop".into()));
    app.now = NOW;
    app.update(Msg::Work(Ok(parse(fake::empty_work()))));
    app.update(Msg::Agents(Ok(agents_with_antigravity_and_pi())));

    let shown = check_all_themes(&mut app, 130, 32);

    // Every signed-in agent shows green `✓ <Agent> ready` — even when `ready == false`!
    for chip in [
        "✓ Claude Code ready",
        "✓ Codex ready",
        "✓ Gemini ready",
        "✓ OpenCode ready",
        "✓ Pi ready",
    ] {
        assert!(
            shown.contains(chip),
            "expected green welcome chip {chip:?}:\n{shown}"
        );
    }

    // Legacy standalone `gemini` is hidden whenever `antigravity` is present.
    assert!(
        !shown.contains("Gemini CLI"),
        "expected legacy Gemini CLI chip to be hidden when Antigravity is present:\n{shown}"
    );

    // `needs a check` appears ONLY for `unknown` (`Goose`), never for signed-in agents.
    assert!(
        shown.contains("Goose · needs a check"),
        "expected unknown agent chip:\n{shown}"
    );
    assert!(
        !shown.contains("Codex · needs a check")
            && !shown.contains("Gemini · needs a check")
            && !shown.contains("OpenCode · needs a check")
            && !shown.contains("Pi · needs a check"),
        "signed-in agents must not say 'needs a check':\n{shown}"
    );

    // Verify the welcome chips actually use the green `Role::Passed` foreground colour in TrueColor mode.
    let (theme, _) = Theme::build(ThemeName::Light, Depth::TrueColor, None, &[]);
    let passed_fg = theme.passed().fg.expect("passed fg color");
    app.prefs.theme = theme;
    let mut term = Terminal::new(TestBackend::new(130, 32)).unwrap();
    term.draw(|f| toolroll_tui::view::draw(f, &mut app))
        .unwrap();
    let buf = term.backend().buffer();
    let passed_cells = buf
        .content()
        .iter()
        .filter(|c| c.fg == passed_fg && c.symbol() == "✓")
        .count();
    assert!(
        passed_cells >= 5,
        "expected >= 5 green ✓ ready chips (Claude, Codex, Gemini, OpenCode, Pi), found {passed_cells}"
    );
}

#[test]
fn pi_harness_is_first_class_in_coordinator_handoff_direct_sessions_and_switcher() {
    assert_eq!(agent_display_name("pi"), "Pi");
    assert_eq!(agent_display_name("pi-coding-agent"), "Pi");
    assert_eq!(relay_chip_name("pi"), "Pi");
    assert_eq!(relay_chip_name("pi-coding-agent"), "Pi");
    assert_eq!(coordinator_display_name("pi", None, Some("default")), "Pi");

    let mut app = on("t-live");
    app.update(Msg::Agents(Ok(agents_with_antigravity_and_pi())));
    app.update(Msg::LeadChat(Ok(parse(fake::scenario_lead_chat()))));

    // 1. Coordinator Switcher (`available_providers`) includes Pi with default model `"default"` and hides legacy `gemini`.
    let providers = available_providers(&app);
    assert!(
        !providers.iter().any(|p| p.id == "gemini"),
        "legacy gemini should be hidden when antigravity is present: {providers:?}"
    );
    let pi_coord = providers
        .iter()
        .find(|p| p.id == "pi")
        .expect("Pi missing from Coordinator Switcher");
    assert_eq!(pi_coord.name, "Pi");
    assert_eq!(pi_coord.model.as_deref(), Some("default"));
    assert!(pi_coord.is_selectable());

    // 2. 1-Key Agent Handoff (`H`) recognizes Pi and renders cleanly across all themes.
    app.key(key('H'));
    assert!(matches!(app.mode, Mode::AgentHandoff(_)));
    if let Mode::AgentHandoff(ref modal) = app.mode {
        let pi_handoff = modal
            .targets()
            .iter()
            .find(|a| a.id == "pi")
            .expect("Pi missing from Handoff targets");
        assert_eq!(pi_handoff.name, "Pi");
        assert_eq!(pi_handoff.model.as_deref(), Some("default"));
    }
    let handoff_screen = check_all_themes(&mut app, 120, 32);
    assert!(handoff_screen.contains("Pi"), "{handoff_screen}");
    app.key(code(KeyCode::Esc));

    // 3. Multi-Agent Direct Sessions (`T`) includes Pi and launches StartDirectChat on `"pi"` with `"default"`.
    let dc_list: DirectChatsList = parse(fake::fixture("direct-chats-list.json"));
    app.update(Msg::DirectChats(Ok(dc_list)));
    app.key(key('T'));
    assert!(matches!(app.mode, Mode::NewThread(_)));
    let pi_idx = app
        .threads
        .agent_picker
        .options
        .iter()
        .position(|o| o.id == "pi")
        .expect("Pi missing from Direct Sessions picker");
    let digit = char::from_digit((pi_idx + 1) as u32, 10).unwrap();
    app.key(key(digit));
    assert_eq!(
        app.threads.agent_picker.current().map(|a| a.id.as_str()),
        Some("pi")
    );
    for ch in "Refactor parser".chars() {
        app.key(key(ch));
    }
    let fx = app.key(code(KeyCode::Enter));
    assert!(
        matches!(
            fx.as_slice(),
            [Effect::StartDirectChat {
                provider,
                model: Some(m),
                prompt,
                ..
            }] if provider == "pi" && m == "default" && prompt == "Refactor parser"
        ),
        "expected StartDirectChat with Pi default model, got {fx:?}"
    );
}

#[test]
fn orca_agent_tabs_switcher_navigates_tabs_models_and_efforts_in_new_direct_session() {
    let mut app = on("t-live");
    app.update(Msg::Agents(Ok(agents_with_antigravity_and_pi())));
    let dc_list: DirectChatsList = parse(fake::fixture("direct-chats-list.json"));
    app.update(Msg::DirectChats(Ok(dc_list)));

    // Open New Direct Session (`T`), type a partial draft, then press `Ctrl-M` to open Orca Model & Harness Switcher.
    app.key(key('T'));
    for ch in "Check migrations".chars() {
        app.key(key(ch));
    }
    app.key(KeyEvent::new(KeyCode::Char('m'), KeyModifiers::CONTROL));
    assert!(matches!(
        app.mode,
        Mode::ModelSwitcher(ref m) if matches!(m.target, SwitcherTarget::NewDirectSession { .. })
    ));

    // Verify Agent Tabs across the top: Claude, Codex, Gemini, Pi — zero amber & full contrast!
    let shown = check_all_themes(&mut app, 120, 32);
    for expected in [
        "Model & Harness",
        "Claude",
        "Codex",
        "Gemini",
        "Pi",
        "Effort (e):",
        "low",
        "medium",
        "high",
    ] {
        assert!(shown.contains(expected), "missing {expected:?}:\n{shown}");
    }

    // Tab / Right moves across agent tabs immediately: Claude -> Codex -> Gemini -> Pi!
    let active_id = |app: &App| -> String {
        match &app.mode {
            Mode::ModelSwitcher(m) => m.current_tab().unwrap().id.clone(),
            other => panic!("expected ModelSwitcher, got {other:?}"),
        }
    };
    assert_eq!(active_id(&app), "claude");
    app.key(code(KeyCode::Right));
    assert_eq!(active_id(&app), "codex");
    app.key(code(KeyCode::Tab));
    assert_eq!(active_id(&app), "gemini");
    app.key(code(KeyCode::Tab));
    assert_eq!(active_id(&app), "pi");

    // Pi tab shows "Pi Default" model option.
    let pi_screen = check_all_themes(&mut app, 120, 32);
    assert!(pi_screen.contains("Pi Default"), "{pi_screen}");

    // Shift-Tab / Left navigates backward cleanly: Pi -> Gemini -> Codex.
    app.key(code(KeyCode::BackTab));
    assert_eq!(active_id(&app), "gemini");
    app.key(code(KeyCode::Left));
    assert_eq!(active_id(&app), "codex");

    // `j` / `k` picks model inside Codex tab, `e` cycles reasoning effort (`low / medium / high / xhigh / max`).
    app.key(key('j'));
    let before_effort = match &app.mode {
        Mode::ModelSwitcher(m) => m.effort.clone(),
        _ => unreachable!(),
    };
    let mut seen_efforts = vec![before_effort.clone()];
    for _ in 0..5 {
        app.key(key('e'));
        if let Mode::ModelSwitcher(ref m) = app.mode {
            seen_efforts.push(m.effort.clone());
        }
    }
    for lvl in ["low", "medium", "high", "xhigh"] {
        assert!(
            seen_efforts.iter().any(|e| e == lvl),
            "expected effort {lvl:?} while cycling `e`: {seen_efforts:?}"
        );
    }

    // Pick `xhigh` effort on Codex and press Enter -> returns to NewThread keeping draft intact!
    while !matches!(&app.mode, Mode::ModelSwitcher(m) if m.effort == "xhigh") {
        app.key(key('e'));
    }
    let chosen_model = match &app.mode {
        Mode::ModelSwitcher(m) => m.current_model().unwrap().id.clone(),
        _ => unreachable!(),
    };
    app.key(code(KeyCode::Enter));
    assert_eq!(app.mode, Mode::NewThread("Check migrations".into()));

    // Submitting sends StartDirectChat with chosen provider, model, AND effort!
    let fx = app.key(code(KeyCode::Enter));
    assert!(
        matches!(
            fx.as_slice(),
            [Effect::StartDirectChat {
                provider,
                model: Some(m),
                effort: Some(eff),
                prompt,
                ..
            }] if provider == "codex" && m == &chosen_model && eff == "xhigh" && prompt == "Check migrations"
        ),
        "expected StartDirectChat with Codex + chosen model + xhigh effort, got {fx:?}"
    );
}

fn setup_thread_app(turn_status: &str) -> App {
    let mut app = on("t-ask");
    app.update(Msg::Agents(Ok(agents_with_antigravity_and_pi())));
    let threads_json: LiveThreads = parse(json!({
        "version": 1,
        "threads": [{
            "id": fake::THREAD,
            "title": "Debug checkout latency",
            "project": "shop",
            "level": "full",
            "live": turn_status == "running",
            "waiting": 0,
            "costUsd": 0.14,
            "turn": turn_status,
            "ended": false,
            "stopPending": false,
            "ship": null,
            "turnSeq": 1,
            "shipSeq": null
        }]
    }));
    app.update(Msg::Threads(Ok(threads_json)));
    let idx = app
        .items
        .iter()
        .position(|i| i.id == fake::THREAD)
        .expect("thread listed");
    app.selected = idx;
    app.focus = Focus::Detail;
    app.tab = Tab::Live;
    app.threads.view = Some(toolroll_tui::thread::ThreadView {
        id: fake::THREAD.into(),
        facts: Some(parse(json!({
            "version": "v1",
            "title": "Debug checkout latency",
            "project": "shop",
            "level": "full",
            "agent": { "provider": "claude", "model": "sonnet" },
            "turn": {
                "seq": 1,
                "status": turn_status,
                "costUsd": 0.14,
                "costBasis": "exact"
            },
            "questions": []
        }))),
        ..Default::default()
    });
    app
}

#[test]
fn mid_turn_switch_shows_inline_pending_note_and_renders_timeline_divider_after_turn_finishes() {
    let mut app = setup_thread_app("running");

    // Pressing `m` on a running Direct Session opens the Orca Model & Harness Switcher with mid-turn notice!
    app.key(key('m'));
    assert!(matches!(app.mode, Mode::ModelSwitcher(_)));
    let modal_screen = check_all_themes(&mut app, 120, 32);
    assert!(
        modal_screen.contains("Turn running — switch applies after this turn."),
        "expected mid-turn notice inside switcher:\n{modal_screen}"
    );

    // Switch tab from Claude -> Codex, cycle effort with `e`, and press Enter!
    app.key(code(KeyCode::Right));
    app.key(key('e'));
    let fx = app.key(code(KeyCode::Enter));
    assert!(
        matches!(
            fx.as_slice(),
            [Effect::SwitchDirectChatModel {
                thread_id,
                provider,
                ..
            }] if thread_id == fake::THREAD && provider == "codex"
        ),
        "expected SwitchDirectChatModel to codex, got {fx:?}"
    );
    assert_eq!(app.mode, Mode::Normal);

    // While turn is still running, thread panel shows crisp inline status note (`Switching to Codex after this turn…`).
    let running_screen = check_all_themes(&mut app, 130, 32);
    assert!(
        running_screen.contains("Switching to Codex after this turn…"),
        "expected inline mid-turn status note:\n{running_screen}"
    );

    // Acknowledge server mutation while turn is still running.
    app.update(Msg::DirectChatModelSwitched {
        thread_id: fake::THREAD.into(),
        provider: "codex".into(),
        model: "gpt-5.4".into(),
        effort: Some("xhigh".into()),
        result: Ok(DirectChatMutated::Ok {
            ok: toolroll_api::TrueOnly,
            said: "Switching to Codex after this turn.".into(),
        }),
    });

    // When the turn finishes, pending switch settles and inline timeline divider renders `── Switched from Claude → Codex ──`!
    let finished_threads: LiveThreads = parse(json!({
        "version": 1,
        "threads": [{
            "id": fake::THREAD,
            "title": "Debug checkout latency",
            "project": "shop",
            "level": "full",
            "live": false,
            "waiting": 0,
            "costUsd": 0.14,
            "turn": "finished",
            "ended": false,
            "stopPending": false,
            "ship": null,
            "turnSeq": 1,
            "shipSeq": null
        }]
    }));
    app.update(Msg::Threads(Ok(finished_threads)));
    assert!(!app.threads.pending_switches.contains_key(fake::THREAD));

    let after_screen = check_all_themes(&mut app, 130, 32);
    assert!(
        !after_screen.contains("Switching to Codex after this turn…"),
        "pending switch note should clear once turn finishes:\n{after_screen}"
    );
    assert!(
        after_screen.contains("── Switched from Claude → Codex ──"),
        "expected inline switch divider in thread timeline:\n{after_screen}"
    );
}

#[test]
fn idle_switch_and_direct_chat_turn_switched_from_provider_render_inline_divider() {
    let mut app = setup_thread_app("finished");

    // Idle Direct Session switch via `Ctrl-M` from Claude -> Pi applies immediately and shows inline divider!
    app.key(KeyEvent::new(KeyCode::Char('m'), KeyModifiers::CONTROL));
    assert!(matches!(app.mode, Mode::ModelSwitcher(_)));
    app.key(key('4')); // Direct tab jump to Pi!
    let fx = app.key(code(KeyCode::Enter));
    assert!(
        matches!(
            fx.as_slice(),
            [Effect::SwitchDirectChatModel {
                thread_id,
                provider,
                model,
                ..
            }] if thread_id == fake::THREAD && provider == "pi" && model == "default"
        ),
        "expected immediate switch to Pi default, got {fx:?}"
    );
    let shown = check_all_themes(&mut app, 130, 32);
    assert!(
        shown.contains("── Switched from Claude → Pi ──"),
        "expected inline divider after idle switch to Pi:\n{shown}"
    );

    // Also verify `DirectChatTurn.switched_from_provider` directly drives the inline divider!
    app.threads.switch_events.clear();
    let turn: DirectChatTurn = parse(json!({
        "id": "turn-2",
        "seq": 2,
        "userPrompt": "Continue in Pi",
        "switchedFromProvider": "codex",
        "status": "finished",
        "assistantText": "Done.",
        "errorText": null,
        "createdAt": "2026-12-02T10:01:00.000Z",
        "finishedAt": "2026-12-02T10:02:00.000Z",
        "usage": null,
        "tools": [],
        "artifacts": []
    }));
    app.threads
        .direct_turns
        .insert(fake::THREAD.into(), vec![turn]);
    let turn_screen = check_all_themes(&mut app, 130, 32);
    assert!(
        turn_screen.contains("── Switched from Codex → Pi ──"),
        "expected inline divider from DirectChatTurn.switched_from_provider:\n{turn_screen}"
    );
}

#[test]
fn global_m_and_models_palette_jump_directly_to_models_setup_from_anywhere() {
    let mut app = on("t-live");
    app.update(Msg::Agents(Ok(agents_with_antigravity_and_pi())));

    // 1. Pressing `M` from main workbench jumps straight into Models focus (row 1 = Planner).
    let fx = app.key(key('M'));
    assert!(fx.contains(&Effect::FetchModels), "{fx:?}");
    let screen = app.agents_screen.as_ref().expect("agents screen open");
    assert_eq!(screen.focus, AgentsFocus::Models);
    assert_eq!(screen.row, 1);
    app.update(Msg::Models(Ok(parse(fake::fixture("models.json")))));
    let shown = check_all_themes(&mut app, 120, 32);
    assert!(shown.contains("Planner"), "{shown}");
    app.key(code(KeyCode::Esc));

    // 2. Pressing `M` INSIDE `A` Agents jumps straight from Focus::Agents to Focus::Models!
    app.key(key('A'));
    assert_eq!(
        app.agents_screen.as_ref().unwrap().focus,
        AgentsFocus::Agents
    );
    app.key(key('M'));
    assert_eq!(
        app.agents_screen.as_ref().unwrap().focus,
        AgentsFocus::Models
    );
    assert_eq!(app.agents_screen.as_ref().unwrap().row, 1);
    app.key(code(KeyCode::Esc));

    // 3. `:models` in Command Palette resolves to `Action::Models` as top match and jumps into Models focus.
    let matches = palette::matches(&app, "models");
    assert_eq!(
        matches.first().map(|e| &e.pick),
        Some(&Pick::Action(Action::Models))
    );
    let fx = app.run_pick(matches[0].pick.clone());
    assert!(fx.contains(&Effect::FetchModels), "{fx:?}");
    assert_eq!(
        app.agents_screen.as_ref().unwrap().focus,
        AgentsFocus::Models
    );
    app.key(code(KeyCode::Esc));

    // 4. Pressing `M` from inside the `Ctrl-M` Model & Harness Switcher also jumps straight to global Models setup!
    app.key(KeyEvent::new(KeyCode::Char('m'), KeyModifiers::CONTROL));
    assert!(matches!(app.mode, Mode::ModelSwitcher(_)));
    let fx = app.key(key('M'));
    assert!(fx.contains(&Effect::FetchModels), "{fx:?}");
    assert_eq!(
        app.agents_screen.as_ref().unwrap().focus,
        AgentsFocus::Models
    );
}

/// One agent row as a console with the inventory's `chat` field answers it.
fn agent_row_with_chat(
    id: &str,
    name: &str,
    state: &str,
    chat: serde_json::Value,
) -> serde_json::Value {
    let mut row = agent_row(id, name, state, false);
    row["chat"] = chat;
    row
}

fn chat_use(
    supported: bool,
    ready: bool,
    mark: Option<&str>,
    reason: Option<&str>,
    fix: Option<&str>,
) -> serde_json::Value {
    json!({ "supported": supported, "ready": ready, "mark": mark, "reason": reason, "fix": fix })
}

#[test]
fn direct_session_tabs_come_from_the_inventory_with_exact_ids_and_marks_for_unready_agents() {
    let mut app = on("t-live");
    let read: AgentsRead = parse(json!({
        "version": 1,
        "checkedAt": "2026-12-02T10:00:00.000Z",
        "agents": [
            agent_row_with_chat("claude", "Claude Code", "signed-in", chat_use(true, true, None, None, None)),
            agent_row_with_chat("codex", "Codex", "signed-out", chat_use(true, false, Some("sign in"), Some("Sign in to Codex first."), Some("codex login"))),
            agent_row_with_chat("gemini", "Gemini CLI", "not-installed", chat_use(true, true, None, None, None)),
            agent_row_with_chat("antigravity", "Gemini", "signed-in", chat_use(false, false, Some("not yet"), Some("Gemini can't chat in Toolroll yet."), None)),
            agent_row_with_chat("opencode", "OpenCode", "signed-in", chat_use(false, false, Some("not yet"), Some("OpenCode can't chat in Toolroll yet."), None)),
            agent_row_with_chat("pi", "Pi", "signed-in", chat_use(true, true, None, None, None)),
            agent_row_with_chat("futura", "Futura Agent", "signed-in", chat_use(true, true, None, None, None))
        ],
        "firstTask": null,
        "lines": []
    }));
    app.update(Msg::Agents(Ok(read)));
    // The `T` picker offers the same agents: ready ones first, the unready one marked.
    let picker: Vec<(&str, bool, Option<&str>)> = app
        .threads
        .agent_picker
        .options
        .iter()
        .map(|o| (o.id.as_str(), o.ready, o.mark.as_deref()))
        .collect();
    assert_eq!(
        picker,
        [
            ("claude", true, None),
            ("gemini", true, None),
            ("pi", true, None),
            ("futura", true, None),
            ("codex", false, Some("sign in"))
        ]
    );
    app.key(key('T'));
    app.key(KeyEvent::new(KeyCode::Char('m'), KeyModifiers::CONTROL));
    let Mode::ModelSwitcher(modal) = app.mode.clone() else {
        panic!("expected the switcher, got {:?}", app.mode)
    };
    // Every agent the inventory can chat with, in its order, under its exact id: antigravity (no chat of its own yet)
    // and OpenCode are left out; an agent this client has never heard of still gets a tab with the server's name.
    let ids: Vec<&str> = modal.tabs.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(ids, ["claude", "codex", "gemini", "pi", "futura"]);
    assert_eq!(modal.tabs[4].name, "Futura Agent");
    let codex = &modal.tabs[1];
    assert!(!codex.ready);
    assert_eq!(codex.mark.as_deref(), Some("sign in"));
    assert_eq!(codex.fix.as_deref(), Some("codex login"));
    assert!(modal
        .tabs
        .iter()
        .filter(|t| t.id != "codex")
        .all(|t| t.ready && t.mark.is_none()));

    // The unready tab shows its mark, and choosing it says why and how to fix it.
    app.key(code(KeyCode::Right));
    let shown = check_all_themes(&mut app, 120, 32);
    assert!(shown.contains("Codex (sign in)"), "{shown}");
    assert!(
        shown.contains("Sign in to Codex first. Run: codex login"),
        "{shown}"
    );
}

#[test]
fn every_chat_agent_remains_reachable_and_the_active_tab_stays_visible() {
    let ids = [
        "claude",
        "codex",
        "gemini",
        "pi",
        "openrouter",
        "opencode",
        "cursor",
        "grok",
        "cline",
        "qwen",
        "goose",
        "copilot",
        "kiro",
        "amp",
        "droid",
    ];
    let rows: Vec<_> = ids
        .iter()
        .map(|id| {
            agent_row_with_chat(
                id,
                id,
                "signed-in",
                chat_use(
                    true,
                    true,
                    Some("check it first"),
                    Some("Project tools need a check."),
                    Some("toolroll agents check"),
                ),
            )
        })
        .collect();
    let read: AgentsRead = parse(
        json!({ "version": 1, "checkedAt": "2026-12-02T10:00:00.000Z", "agents": rows, "firstTask": null, "lines": [] }),
    );
    let mut app = on("t-live");
    app.update(Msg::Agents(Ok(read)));
    assert_eq!(app.threads.agent_picker.options.len(), ids.len());
    let mut reached = std::collections::BTreeSet::new();
    for _ in 0..ids.len() {
        let current = app.threads.agent_picker.current().unwrap();
        reached.insert(current.id.clone());
        assert_eq!(current.mark.as_deref(), Some("check it first"));
        app.threads.agent_picker.cycle(false);
    }
    assert_eq!(reached.len(), ids.len());
    app.key(key('T'));
    app.key(KeyEvent::new(KeyCode::Char('m'), KeyModifiers::CONTROL));
    for _ in 1..ids.len() {
        app.key(code(KeyCode::Right));
    }
    let Mode::ModelSwitcher(modal) = &app.mode else {
        panic!("expected switcher")
    };
    let tab = modal.current_tab().unwrap();
    assert_eq!(tab.id, "droid");
    assert_eq!(tab.reason.as_deref(), Some("Project tools need a check."));
    let shown = check_all_themes(&mut app, 50, 36);
    assert!(shown.contains("Droid"), "{shown}");
    assert!(shown.contains("Project tools need a check."), "{shown}");
}
