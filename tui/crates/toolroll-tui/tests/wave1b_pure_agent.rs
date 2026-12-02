//! Wave 1B pure-agent & multi-agent cockpit tests:
//! 1. Universal Coordinator Switcher (`Ctrl-M` in Lead Chat, `:switch-lead` in Command Palette, Ready-first sorting, `Lead · Gemini 4 Neon` header)
//! 2. 1-Key Agent Handoff modal (`H` on tasks & Direct Chats, Handoff Packet summary, `1`–`8`/`j`/`k` picker, `Tab` steering note, graceful 404 fallback, Relay Chain in detail header)
//! 3. Multi-Agent Direct Sessions (`T` quick-pick `1`–`8` & `Tab` across ready agents without Claude-only `flexible-sign-in`)
//! 4. Live Fleet Coordinator Tree (`L` grouped under Coordinator headers with `├─`/`└─`, relay chain chips, `H` handoff, `i` live agent PTY jump)
//!
//! All views verified with zero amber/yellow (`screen_no_amber`) and `pairs::check` contrast across Light/Dark/HighContrast/ASCII!
mod common;
use common::{app_with_prefs, code, key, pairs, parse, screen_no_amber, NOW};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use serde_json::json;
use toolroll_api::{
    ActOutcome, AgentHandoffOutcome, AgentHandoffPreview, AgentsRead, ApiError, DirectChatStarted,
    DirectChatsList, LiveFleetResponse,
};
use toolroll_fake_engine as fake;
use toolroll_tui::app::{App, Effect, Mode, Msg, Tab};
use toolroll_tui::chat_providers::{available_providers, CoordinatorProvider};
use toolroll_tui::palette::{self, Pick};
use toolroll_tui::settings::Prefs;
use toolroll_tui::theme::{Depth, Glyphs, Theme, ThemeName};

fn on(select: &str) -> App {
    app_with_prefs(Prefs::default(), None, select)
}

fn multi_agent_read() -> AgentsRead {
    parse(json!({
        "version": 1,
        "checkedAt": "2026-12-01T10:00:00.000Z",
        "agents": [
            {
                "id": "droid", "name": "Droid", "state": "not-installed", "how": null,
                "signIn": null, "ready": false, "next": null,
                "setup": { "install": null, "canInstall": false, "signIn": null, "canSignIn": false, "key": null, "check": null, "note": null, "registry": null, "registryUnsure": false }
            },
            {
                "id": "codex", "name": "Codex", "state": "signed-in", "how": "Codex login",
                "signIn": null, "ready": true, "next": null,
                "setup": { "install": null, "canInstall": false, "signIn": null, "canSignIn": false, "key": null, "check": null, "note": null, "registry": null, "registryUnsure": false }
            },
            {
                "id": "grok", "name": "Grok", "state": "signed-in", "how": "xAI key",
                "signIn": null, "ready": true, "next": null,
                "setup": { "install": null, "canInstall": false, "signIn": null, "canSignIn": false, "key": null, "check": null, "note": null, "registry": null, "registryUnsure": false }
            },
            {
                "id": "gemini", "name": "Gemini CLI", "state": "signed-in", "how": "Google login",
                "signIn": null, "ready": true, "next": null,
                "setup": { "install": null, "canInstall": false, "signIn": null, "canSignIn": false, "key": null, "check": null, "note": null, "registry": null, "registryUnsure": false }
            },
            {
                "id": "claude", "name": "Claude Code", "state": "signed-in", "how": "Claude account",
                "signIn": null, "ready": true, "next": null,
                "setup": { "install": null, "canInstall": false, "signIn": null, "canSignIn": false, "key": null, "check": null, "note": null, "registry": null, "registryUnsure": false }
            },
            {
                "id": "copilot", "name": "Copilot", "state": "signed-out", "how": null,
                "signIn": null, "ready": false, "next": null,
                "setup": { "install": null, "canInstall": false, "signIn": null, "canSignIn": false, "key": null, "check": null, "note": null, "registry": null, "registryUnsure": false }
            }
        ],
        "firstTask": { "id": "gemini", "name": "Gemini CLI" },
        "lines": ["Ready across Gemini, Claude, Codex, and Grok."]
    }))
}

#[test]
fn universal_coordinator_switcher_sorts_ready_first_and_updates_lead_header() {
    let mut app = on("t-live");
    app.update(Msg::LeadChat(Ok(parse(fake::scenario_lead_chat()))));

    // Open Lead Chat and trigger Switch Coordinator with Ctrl-M (works directly from ChatCompose too!).
    app.key(key('C'));
    assert!(matches!(app.mode, Mode::ChatCompose(_)));
    let fx = app.key(KeyEvent::new(KeyCode::Char('m'), KeyModifiers::CONTROL));
    assert_eq!(fx, vec![Effect::CheckLeadProviders]);
    assert_eq!(app.mode, Mode::LeadProviders(None));

    // Deliver multi-agent list: Ready agents must appear FIRST (Gemini / Neon, Claude, Codex, Grok before Copilot & Droid).
    app.update(Msg::LeadProvidersChecked(Ok(multi_agent_read())));
    let providers = available_providers(&app);
    let ids: Vec<&str> = providers.iter().map(|p| p.id()).collect();
    assert_eq!(
        ids,
        vec!["gemini", "claude", "codex", "grok", "copilot", "droid"]
    );

    // Draw across Light, Dark, HighContrast — zero amber and full DRAWN_PAIRS contrast compliance!
    for theme in [ThemeName::Light, ThemeName::Dark, ThemeName::HighContrast] {
        app.prefs.theme = Theme::build(theme, Depth::TrueColor, None, &[]).0;
        let shown = screen_no_amber(&mut app, 100, 30);
        assert!(shown.contains("Switch Coordinator"), "{shown}");
        assert!(shown.contains("Gemini / Neon · Ready"), "{shown}");
        assert!(shown.contains("Grok · Ready"), "{shown}");
        pairs::check(&mut app, 100, 30);
    }

    // Quick-pick `1` (Gemini / Neon), confirm with Enter -> emits SwitchLead(gemini).
    app.key(key('1'));
    assert!(
        matches!(&app.mode, Mode::LeadProviders(Some(p)) if p.id == "gemini"),
        "{:?}",
        app.mode
    );
    let confirm_screen = screen_no_amber(&mut app, 100, 30);
    assert!(
        confirm_screen.contains("Switch Coordinator to Gemini 4 Neon?"),
        "{confirm_screen}"
    );
    let fx = app.key(code(KeyCode::Enter));
    let expected = CoordinatorProvider::new(
        "gemini",
        "Gemini / Neon",
        Some("gemini-4-neon".into()),
        "signed-in",
        true,
    );
    assert_eq!(fx, vec![Effect::SwitchLead(expected.clone())]);

    // Apply LeadSwitched -> Lead Chat header now renders `Lead · Gemini 4 Neon`!
    let fx = app.update(Msg::LeadSwitched(
        expected,
        Ok(ActOutcome::Done("Switched".into())),
    ));
    assert_eq!(fx, vec![Effect::FetchLeadChat]);
    let header_screen = screen_no_amber(&mut app, 120, 32);
    assert!(
        header_screen.contains("Lead · Gemini 4 Neon"),
        "expected active Coordinator in Lead header:\n{header_screen}"
    );

    // Also verify `:switch-lead` works in Command Palette!
    app.key(code(KeyCode::Esc));
    app.key(code(KeyCode::Esc));
    let matches = palette::matches(&app, "switch-lead");
    assert_eq!(
        matches.first().map(|e| &e.pick),
        Some(&Pick::Action(toolroll_tui::keys::Action::SwitchLead))
    );
    let fx = app.run_pick(matches[0].pick.clone());
    assert_eq!(fx, vec![Effect::CheckLeadProviders]);
    assert_eq!(app.mode, Mode::LeadProviders(None));
}

#[test]
fn one_key_agent_handoff_modal_preview_note_fallback_and_relay_chain_header() {
    let mut app = on("t-live");
    app.update(Msg::Agents(Ok(multi_agent_read())));

    // Press `H` on t-live -> opens Agent Handoff modal & fetches preview.
    let fx = app.key(key('H'));
    assert!(
        fx.contains(&Effect::FetchHandoffPreview("t-live".into())),
        "{fx:?}"
    );
    assert!(matches!(app.mode, Mode::AgentHandoff(_)));

    // Deliver preview packet from server.
    let preview: AgentHandoffPreview = parse(json!({
        "taskId": "t-live",
        "fromAgent": "claude",
        "branch": "toolroll/t-live",
        "changedFiles": 4,
        "insertions": 120,
        "deletions": 18,
        "checkStatus": "passed",
        "relayChain": ["neon", "claude"],
        "readyAgents": [
            { "id": "claude", "name": "Claude", "model": "sonnet" },
            { "id": "codex", "name": "Codex", "model": "o3" },
            { "id": "gemini", "name": "Gemini / Neon", "model": "gemini-4-neon" },
            { "id": "grok", "name": "Grok", "model": null }
        ]
    }));
    app.update(Msg::HandoffPreview("t-live".into(), Ok(preview)));

    // Auto-selects Codex (first ready agent != fromAgent "claude")!
    if let Mode::AgentHandoff(ref m) = app.mode {
        assert_eq!(m.current_agent().map(|a| a.id.as_str()), Some("codex"));
    }

    for theme in [ThemeName::Light, ThemeName::Dark, ThemeName::HighContrast] {
        app.prefs.theme = Theme::build(theme, Depth::TrueColor, None, &[]).0;
        let shown = screen_no_amber(&mut app, 120, 34);
        assert!(shown.contains("Agent Handoff"), "{shown}");
        assert!(shown.contains("toolroll/t-live"), "{shown}");
        assert!(shown.contains("4 files"), "{shown}");
        assert!(shown.contains("+120"), "{shown}");
        assert!(shown.contains("−18"), "{shown}");
        assert!(shown.contains("Neon ▸ Claude"), "{shown}");
        pairs::check(&mut app, 120, 34);
    }

    // Quick-pick `3` (Gemini / Neon), then `2` (Codex), then `Tab` to type a 1-line steering note.
    app.key(key('3'));
    if let Mode::AgentHandoff(ref m) = app.mode {
        assert_eq!(m.current_agent().map(|a| a.id.as_str()), Some("gemini"));
    }
    app.key(key('2'));
    app.key(code(KeyCode::Tab));
    for c in "Finish vitest config".chars() {
        app.key(key(c));
    }
    let fx = app.key(code(KeyCode::Enter));
    assert_eq!(
        fx,
        vec![Effect::HandoffTask {
            task_id: "t-live".into(),
            to_agent: "codex".into(),
            to_model: Some("o3".into()),
            note: Some("Finish vitest config".into()),
        }]
    );

    // Server returns updated relay chain -> modal closes & task detail header renders `Neon ▸ Claude ▸ Codex`!
    let outcome: AgentHandoffOutcome = parse(json!({
        "ok": true,
        "taskId": "t-live",
        "fromAgent": "claude",
        "toAgent": "codex",
        "relayChain": ["neon", "claude", "codex"],
        "message": "Handed off to Codex."
    }));
    let fx = app.update(Msg::AgentHandedOff(Ok(outcome)));
    assert_eq!(app.mode, Mode::Normal);
    assert!(fx.contains(&Effect::FetchSteps("t-live".into())));
    let detail_screen = screen_no_amber(&mut app, 140, 32);
    assert!(
        detail_screen.contains("Neon ▸ Claude ▸ Codex"),
        "expected Agent Relay Chain in task detail header:\n{detail_screen}"
    );

    // Graceful local fallback when talking to an older server (404 on handoff-preview).
    app.key(key('H'));
    app.update(Msg::HandoffPreview(
        "t-live".into(),
        Err(ApiError::Refused("status 404".into())),
    ));
    assert!(matches!(&app.mode, Mode::AgentHandoff(m) if !m.loading && !m.targets().is_empty()));
    app.key(code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::Normal);
}

#[test]
fn multi_agent_direct_session_picker_launches_any_ready_agent_via_direct_chats() {
    let mut app = on("t-live");
    app.update(Msg::Agents(Ok(multi_agent_read())));
    // Even if legacy Flexible threads are off, Direct Chats being available unlocks `T`!
    app.threads.off = true;
    let dc_list: DirectChatsList = parse(fake::fixture("direct-chats-list.json"));
    app.update(Msg::DirectChats(Ok(dc_list)));
    assert!(app.threads.direct_chats_available);

    app.key(key('T'));
    assert!(matches!(app.mode, Mode::NewThread(_)));
    let shown = screen_no_amber(&mut app, 140, 30);
    assert!(shown.contains("1 Claude"), "{shown}");
    assert!(shown.contains("2 Codex"), "{shown}");
    assert!(shown.contains("3 Gemini / Neon"), "{shown}");
    assert!(shown.contains("4 Grok"), "{shown}");
    pairs::check(&mut app, 140, 30);

    // Quick-pick `3` (Gemini / Neon) while input is empty, then type prompt and press Enter.
    app.key(key('3'));
    assert_eq!(
        app.threads.agent_picker.current().map(|a| a.id.as_str()),
        Some("gemini")
    );
    for c in "Inspect flaky tests".chars() {
        app.key(key(c));
    }
    let fx = app.key(code(KeyCode::Enter));
    assert!(
        matches!(
            fx.as_slice(),
            [Effect::StartDirectChat {
                project,
                prompt,
                provider,
                model: Some(m),
                ..
            }] if project == "shop" && prompt == "Inspect flaky tests" && provider == "gemini" && m == "gemini-4-neon"
        ),
        "expected StartDirectChat on gemini without flexible-sign-in: {fx:?}"
    );

    // Confirm DirectChatStarted response sets status cleanly.
    let started: DirectChatStarted = parse(fake::fixture("direct-chat-started.json"));
    let fx = app.update(Msg::DirectChatStarted {
        provider: "gemini".into(),
        result: Ok(started),
    });
    assert!(fx.contains(&Effect::FetchWork));
    assert!(app
        .status
        .as_ref()
        .is_some_and(|(_, s)| s.contains("Gemini / Neon")));
}

#[test]
fn live_fleet_coordinator_tree_renders_hierarchy_relay_chips_and_supports_h_and_i() {
    let mut app = on("t-done");
    app.now = NOW;
    app.update(Msg::Agents(Ok(multi_agent_read())));
    app.key(key('L'));
    assert_eq!(app.mode, Mode::LiveFleet);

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
                "subagentCount": 1,
                "changedFiles": 4,
                "insertions": 95,
                "deletions": 12,
                "startedAt": "2026-11-14T12:00:00.000Z",
                "coordinator": "neon",
                "relayChain": ["neon", "claude"]
            },
            {
                "runId": 88,
                "taskId": "t-ask",
                "title": "Fix the login redirect",
                "project": "shop",
                "role": "builder",
                "provider": "codex",
                "model": "o3",
                "state": "needs-you",
                "now": "Waiting on answer",
                "subagentCount": 0,
                "changedFiles": 2,
                "insertions": 31,
                "deletions": 4,
                "startedAt": "2026-11-14T11:55:00.000Z",
                "coordinator": "neon",
                "relayChain": ["claude", "codex"]
            }
        ]
    }));
    app.update(Msg::LiveFleet(Ok(fleet)));

    // Renders Coordinator Tree header (`Neon (Lead)`), tree branches (`├─`, `└─`), file counts, states, and relay chain chips!
    for theme in [ThemeName::Light, ThemeName::Dark, ThemeName::HighContrast] {
        app.prefs.theme = Theme::build(theme, Depth::TrueColor, None, &[]).0;
        let shown = screen_no_amber(&mut app, 140, 32);
        assert!(shown.contains("Neon (Lead)"), "{shown}");
        assert!(shown.contains("├─"), "{shown}");
        assert!(shown.contains("└─"), "{shown}");
        assert!(shown.contains("Codex"), "{shown}");
        assert!(shown.contains("Claude"), "{shown}");
        assert!(shown.contains("+2 files"), "{shown}");
        assert!(shown.contains("+4 files"), "{shown}");
        assert!(shown.contains("Claude ▸ Codex"), "{shown}");
        assert!(shown.contains("Neon ▸ Claude"), "{shown}");
        assert!(shown.contains("hand off"), "{shown}");
        assert!(shown.contains("agent PTY"), "{shown}");
        pairs::check(&mut app, 140, 32);
    }

    // ASCII glyph mode emits strictly ASCII.
    app.prefs.settings.glyphs = Glyphs::Ascii;
    let ascii = screen_no_amber(&mut app, 140, 32);
    assert!(ascii.is_ascii(), "ASCII mode emitted non-ASCII:\n{ascii}");
    app.prefs.settings.glyphs = Glyphs::Unicode;

    // `H` inside Live Fleet opens the Agent Handoff modal directly for the selected tile!
    app.fleet.selected = 1; // t-live (Claude)
    let fx = app.key(key('H'));
    assert!(matches!(app.mode, Mode::AgentHandoff(_)));
    assert!(fx.contains(&Effect::FetchHandoffPreview("t-live".into())));
    if let Mode::AgentHandoff(ref m) = app.mode {
        assert_eq!(m.target.id(), "t-live");
        assert_eq!(m.preview.changed_files, 4);
        assert_eq!(m.preview.relay_chain, vec!["neon", "claude"]);
    }
    app.key(code(KeyCode::Esc));

    // `i` inside Live Fleet jumps straight into the live agent PTY!
    app.key(key('L'));
    app.fleet.selected = 0; // t-ask (Codex, run 88)
    let fx = app.key(key('i'));
    assert_eq!(app.tab, Tab::Terminal);
    assert!(
        fx.iter().any(|e| matches!(
            e,
            Effect::TermOpen { task, run: 88, program }
            if task == "t-ask" && program == "codex"
        )),
        "expected TermOpen on codex for t-ask run 88: {fx:?}"
    );
}
