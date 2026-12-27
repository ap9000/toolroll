//! End-to-end and behavioral tests for Central Lead Chat + Peekable Task Inspector (Slices 1, 2 & 3):
//! - Slice 1: `GET /engine/chat`, `POST /chat`, `POST /chat/proposal/<id>/(confirm|dismiss)`, `POST /chat/queued/<id>/remove`, and SSE `event: turn`
//! - Slice 2: Pinned `Lead` rail entry, structured `ChatCard` blocks, collapsible tool steps, live `LiveTurn` streaming, composer, and `seen_end`/irreversible proposal confirmation gate
//! - Slice 3: Docked `Work rail | Central Lead Chat | Peeked Task` layout, task-link peeking into `Diff`, and responsive degradation across wide/normal/narrow viewports
mod common;
use common::{answer, code, key, pairs, parse};
use crossterm::event::{KeyCode, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::backend::TestBackend;
use ratatui::Terminal;
use serde_json::json;
use tokio::sync::mpsc;
use toolroll_api::{
    ChatSendOutcome, LeadCardPrimary, LeadChat, LiveSignal, LiveTurn, LiveTurnStep, LiveTurnTool,
    ProposalActOutcome,
};
use toolroll_fake_engine as fake;
use toolroll_tui::app::{App, Effect, Focus, Mode, Msg, Tab};
use toolroll_tui::chat::{ChatFocus, ChatHit};
use toolroll_tui::theme::{Depth, Glyphs, Theme, ThemeName};

const NOW: i64 = 1_794_657_852;

fn loaded_app() -> App {
    let mut app = App::new(true, Some("/home/me/shop".into()));
    app.now = NOW;
    let fx = app.update(Msg::Work(Ok(parse(fake::scenario_work()))));
    answer(&mut app, fx);
    let fx = app.update(Msg::LeadChat(Ok(parse(fake::scenario_lead_chat()))));
    answer(&mut app, fx);
    app
}

fn render(app: &mut App, w: u16, h: u16) -> String {
    let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
    term.draw(|f| toolroll_tui::view::draw(f, app)).unwrap();
    let buf = term.backend().buffer().clone();
    let mut out = String::new();
    for y in 0..h {
        let mut line = String::new();
        for x in 0..w {
            line.push_str(buf[(x, y)].symbol());
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out
}

#[test]
fn lead_chat_renders_pinned_rail_cards_and_passes_drawn_pairs_contrast() {
    let mut app = loaded_app();
    // Press C to open Central Lead chat
    let fx = app.key(key('C'));
    answer(&mut app, fx);
    assert!(app.chat_open);
    assert!(app.chat_focused());

    // Scroll to top to verify full card blocks, then bottom for proposals + composer
    app.chat.follow = false;
    app.chat.scroll = 0;
    let top_screen = render(&mut app, 120, 42);
    assert!(top_screen.contains("Lead · central chat"), "{top_screen}");
    assert!(top_screen.contains("Fleet status"), "{top_screen}");
    assert!(top_screen.contains("Lead note:"), "{top_screen}");
    assert!(top_screen.contains("Fix checkout total"), "{top_screen}");
    assert!(
        top_screen.contains("All 14 checkout tests passed."),
        "{top_screen}"
    );
    assert!(
        top_screen.contains("Inspect CSV export diff"),
        "{top_screen}"
    );

    app.chat.follow_end();
    let bottom_screen = render(&mut app, 120, 42);
    assert!(bottom_screen.contains("New task"), "{bottom_screen}");
    assert!(
        bottom_screen.contains("Add coupon edge-case tests"),
        "{bottom_screen}"
    );
    assert!(bottom_screen.contains("Queued:"), "{bottom_screen}");
    assert!(bottom_screen.contains("Message Lead"), "{bottom_screen}");
    assert!(
        bottom_screen.contains("Ask Lead anything across all projects"),
        "{bottom_screen}"
    );

    // Receiving `state: "idle"` from `/live?room=chat` must NEVER show "Thinking…" or busy state!
    let fx = app.update(Msg::Signal(LiveSignal::Turn {
        room: "chat".into(),
        turn: LiveTurn {
            state: Some("idle".into()),
            ..LiveTurn::default()
        },
    }));
    assert!(fx.is_empty());
    assert!(!app.chat.is_busy());
    let idle_screen = render(&mut app, 120, 42);
    assert!(
        !idle_screen.contains("Thinking…"),
        "idle turn must not show Thinking:\n{idle_screen}"
    );

    // Every cell drawn across Light, Dark, HighContrast and ASCII fallback obeys theme::DRAWN_PAIRS.
    app.chat_docked = true;
    for theme_name in [ThemeName::Light, ThemeName::Dark, ThemeName::HighContrast] {
        app.prefs.theme = Theme::build(theme_name, Depth::TrueColor, None, &[]).0;
        app.prefs.settings.glyphs = Glyphs::Unicode;
        let _ = pairs::check(&mut app, 160, 40);
    }
    app.prefs.settings.glyphs = Glyphs::Ascii;
    let ascii = render(&mut app, 120, 32);
    assert!(ascii.is_ascii(), "ASCII mode emitted non-ASCII:\n{ascii}");
}

#[test]
fn escape_stops_only_the_identified_turn_and_keeps_the_draft() {
    let mut app = loaded_app();
    app.key(key('C'));
    app.key(key('a'));
    app.chat.live_turn =
        Some(serde_json::from_value(json!({"turn": 72, "phase": "writing"})).unwrap());
    assert!(matches!(
        app.key(code(KeyCode::Esc)).as_slice(),
        [Effect::StopLead(72)]
    ));
    assert!(matches!(app.mode, Mode::ChatCompose(ref draft) if draft == "a"));
}

#[test]
fn live_turn_streams_status_collapsible_tools_and_partial_text() {
    let mut app = loaded_app();
    let fx = app.key(key('C'));
    answer(&mut app, fx);

    let turn = LiveTurn {
        turn: Some(72),
        steps: vec![LiveTurnStep {
            tools: vec!["read tasks".into(), "inspect diff".into()],
            tool_calls: vec![
                LiveTurnTool {
                    id: "t1".into(),
                    label: "read tasks".into(),
                    state: "succeeded".into(),
                    summary: Some("5 tasks".into()),
                },
                LiveTurnTool {
                    id: "t2".into(),
                    label: "inspect diff".into(),
                    state: "running".into(),
                    summary: None,
                },
            ],
        }],
        phase: "writing".into(),
        status: "Writing…".into(),
        text: "Reviewing t-done now before filing a follow-up.".into(),
        ..LiveTurn::default()
    };
    let fx = app.update(Msg::Signal(LiveSignal::Turn {
        room: "chat".into(),
        turn,
    }));
    assert!(
        fx.is_empty(),
        "in-progress turn does not refetch whole chat yet"
    );

    let collapsed = render(&mut app, 120, 36);
    assert!(collapsed.contains("Writing…"), "{collapsed}");
    assert!(collapsed.contains("2 tool steps"), "{collapsed}");
    assert!(collapsed.contains("Reviewing t-done now"), "{collapsed}");
    assert!(
        !collapsed.contains("5 tasks"),
        "tools start collapsed:\n{collapsed}"
    );

    // Tab moves from typing to browsing the conversation (Esc now stops the running turn), then `e` expands tool steps
    app.key(code(KeyCode::Tab));
    app.key(key('e'));
    let expanded = render(&mut app, 120, 36);
    assert!(expanded.contains("read tasks · 5 tasks"), "{expanded}");
    assert!(expanded.contains("inspect diff"), "{expanded}");

    // Final `done: true` frame triggers a fresh GET /engine/chat sync
    let fx = app.update(Msg::Signal(LiveSignal::Turn {
        room: "chat".into(),
        turn: LiveTurn {
            phase: "done".into(),
            done: true,
            ok: true,
            ..LiveTurn::default()
        },
    }));
    assert!(
        fx.iter().any(|e| matches!(e, Effect::FetchLeadChat)),
        "completed turn refetches Lead chat: {fx:?}"
    );
}

#[test]
fn proposal_confirmation_requires_drawn_dialog_seen_end_and_irreversible_arming() {
    let mut app = loaded_app();
    // Mark proposal #102 as irreversible to verify explicit arming safety gate.
    if let Some(chat) = app.chat.data.as_mut() {
        for m in &mut chat.messages {
            for c in &mut m.cards {
                if c.id == 102 {
                    if let Some(LeadCardPrimary::Confirm { irreversible, .. }) = &mut c.primary {
                        *irreversible = true;
                    }
                }
            }
        }
    }
    app.chat.rebuild_items(true);
    let fx = app.key(key('C'));
    answer(&mut app, fx);
    let _ = render(&mut app, 120, 34);

    // Enter in an empty field does nothing. Leave the composer to act on the transcript.
    assert!(app.key(code(KeyCode::Enter)).is_empty());
    assert!(matches!(app.mode, Mode::ChatCompose(_)));
    app.key(code(KeyCode::Esc));
    assert_eq!(app.chat.current_hit(), Some(&ChatHit::ConfirmProposal(102)));
    let fx = app.key(code(KeyCode::Enter));
    assert!(
        fx.is_empty(),
        "Enter opens confirm dialog, never sends directly"
    );
    assert!(matches!(app.mode, Mode::ConfirmProposal(_)));

    // Before drawing the dialog, Enter is refused (UNDRAWN).
    let fx = app.key(code(KeyCode::Enter));
    assert!(fx.is_empty());

    // Draw the dialog: seen_end becomes true, but irreversible is not yet armed.
    let dialog_screen = render(&mut app, 120, 34);
    assert!(
        dialog_screen.contains("Confirm exactly this proposal"),
        "{dialog_screen}"
    );
    assert!(
        dialog_screen.contains("I understand this cannot be undone"),
        "{dialog_screen}"
    );

    // Pressing Enter before arming refuses and emits nothing.
    let fx = app.key(code(KeyCode::Enter));
    assert!(fx.is_empty());
    assert!(matches!(app.mode, Mode::ConfirmProposal(_)));

    // Arm with `a`, redraw so drawn_dialog matches armed state, then Enter emits ProposalAct with confirm_yes = true.
    app.key(key('a'));
    let armed_screen = render(&mut app, 120, 34);
    assert!(
        armed_screen.contains("[x] I understand this cannot be undone"),
        "{armed_screen}"
    );
    let fx = app.key(code(KeyCode::Enter));
    assert_eq!(
        fx,
        vec![Effect::ProposalAct {
            id: 102,
            op: "confirm",
            confirm_yes: true,
        }]
    );
}

#[test]
fn alt_up_moves_the_selected_waiting_message_with_the_order_seen() {
    let mut app = loaded_app();
    app.key(key('C'));
    app.key(code(KeyCode::Esc));
    let data = app.chat.data.as_mut().unwrap();
    data.queued = serde_json::from_value(json!([
        {"id": 8, "text": "First", "status": "queued"},
        {"id": 10, "text": "Next", "status": "queued"}
    ]))
    .unwrap();
    app.chat.items = vec![ChatHit::RemoveQueued(10)];
    app.chat.selected_hit = 0;
    let mut up = code(KeyCode::Up);
    up.modifiers = KeyModifiers::ALT;
    assert!(
        matches!(app.key(up).as_slice(), [Effect::QueueMove {expected, order, ..}]
        if expected == "8,10" && order == "10,8")
    );
}

#[test]
fn composer_sends_and_dismiss_acts_cleanly() {
    let mut app = loaded_app();
    // Opening Lead chat immediately focuses the chatbox so typing works right away!
    let fx = app.key(key('C'));
    answer(&mut app, fx);
    assert!(matches!(app.mode, Mode::ChatCompose(_)));
    let _ = render(&mut app, 120, 34);

    // Typing directly sends on Enter and stays in the chatbox ready for follow-ups.
    for ch in "Check tests".chars() {
        app.key(key(ch));
    }
    let fx = app.key(code(KeyCode::Enter));
    assert!(matches!(app.mode, Mode::ChatCompose(ref s) if s.is_empty()));
    assert_eq!(app.chat.optimistic_sent.as_deref(), Some("Check tests"));
    assert!(
        fx.iter().any(|e| matches!(
            e,
            Effect::ChatSend { message, request, session: Some(7), .. }
            if message == "Check tests" && request.len() == 32
        )),
        "expected ChatSend effect: {fx:?}"
    );

    // Esc leaves typing mode to browse; `x` dismisses the selected pending proposal.
    app.key(code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::Normal);
    let fx = app.key(key('x'));
    assert_eq!(
        fx,
        vec![Effect::ProposalAct {
            id: 102,
            op: "dismiss",
            confirm_yes: false,
        }]
    );
}

#[test]
fn slice_3_docked_chat_and_peek_inspector_with_task_link_jump() {
    let mut app = loaded_app();
    // Draw once at wide 160x40 so last_width is known, then press D to dock Lead chat beside task.
    let _ = render(&mut app, 160, 40);
    let fx = app.key(key('D'));
    answer(&mut app, fx);
    assert!(app.chat_docked);
    assert!(app.chat_split_active());

    let screen = render(&mut app, 160, 40);
    assert!(app.areas.chat_area.width > 40, "chat_area should be wide");
    assert!(app.areas.peek_area.width > 40, "peek_area should be wide");
    assert!(screen.contains("DOCKED"), "{screen}");
    assert!(
        screen.contains("Fix the login redirect"),
        "peek panel shows selected task:\n{screen}"
    );

    // Select the task link to `t-done` (Diff) inside the Lead card and activate it with Enter!
    let link_idx = app
        .chat
        .items
        .iter()
        .position(|h| matches!(h, ChatHit::PeekTask { task, tab: Some(t), .. } if task == "t-done" && t == "diff"))
        .expect("Lead card should expose t-done diff link");
    app.chat.selected_hit = link_idx;
    let fx = app.key(code(KeyCode::Enter));
    answer(&mut app, fx);

    assert_eq!(app.selected_item().map(|i| i.id.as_str()), Some("t-done"));
    assert_eq!(app.tab, Tab::Diff);
    // In docked mode, Lead Chat stays open right beside the Peeked Task and focus moves to Peek!
    assert!(app.chat_split_active());
    assert_eq!(app.chat_focus, ChatFocus::Peek);

    let peeked = render(&mut app, 160, 40);
    assert!(peeked.contains("Add CSV export"), "{peeked}");
    assert!(
        peeked.contains("Chat with Lead") || peeked.contains("Message Lead"),
        "{peeked}"
    );

    // `o` toggles focus smoothly back to Lead Chat!
    app.key(key('o'));
    assert_eq!(app.chat_focus, ChatFocus::Chat);
    assert!(app.chat_focused());

    // Clicking the pinned Lead row focuses Lead Chat even after moving back to the list.
    app.key(code(KeyCode::Esc));
    assert_eq!(app.effective_focus(), Focus::List);
    let _ = render(&mut app, 160, 40);
    let lr = app.areas.lead_row;
    assert!(lr.width > 0);
    app.mouse(MouseEvent {
        kind: MouseEventKind::Down(MouseButton::Left),
        column: lr.x + 1,
        row: lr.y,
        modifiers: KeyModifiers::NONE,
    });
    assert!(app.chat_focused());

    // Narrow viewport degrades cleanly to single-column Lead chat, and Esc exits typing then returns to the task list.
    let narrow_chat = render(&mut app, 58, 26);
    assert!(!app.chat_split_active());
    assert!(narrow_chat.contains("Lead"), "{narrow_chat}");
    app.key(code(KeyCode::Esc));
    app.key(code(KeyCode::Esc));
    assert!(app.narrow_list);
}

#[tokio::test]
async fn end_to_end_fake_engine_chat_send_proposal_and_sse_turn() {
    let engine = fake::FakeEngine::start(fake::scenario(), 0).await;
    let client = toolroll_api::redeem(&engine.link()).await.expect("redeem");

    // 1. Read GET /engine/chat
    let initial: LeadChat = client.chat(None).await.expect("chat read");
    assert_eq!(initial.lead_name, "Lead");
    assert_eq!(initial.pending_proposals, 1);

    // 2. Subscribe to /live?room=chat and receive a live `event: turn` SSE snapshot
    let (tx, mut rx) = mpsc::unbounded_channel();
    let live_client = client.clone();
    let live_task = tokio::spawn(async move {
        let _ = live_client.live(&["chat".into()], tx).await;
    });
    // Wait on the real subscription fact (`/live` handler recorded the request) rather than a fixed sleep.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while engine
        .state
        .lock()
        .unwrap()
        .reads
        .get("/live")
        .copied()
        .unwrap_or(0)
        == 0
    {
        assert!(
            std::time::Instant::now() < deadline,
            "/live did not connect"
        );
        tokio::task::yield_now().await;
    }
    // Keep emitting until the broadcast subscriber has registered and received the turn snapshot.
    let sig = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            engine.emit_turn(
                "chat",
                json!({
                    "phase": "writing",
                    "status": "Writing…",
                    "text": "Live streaming reply",
                    "done": false,
                    "ok": false,
                    "steps": []
                }),
            );
            // The stream's hello (Up) comes first; the turn is what this waits for.
            if let Ok(sig) = rx.try_recv() {
                if sig != LiveSignal::Up {
                    return sig;
                }
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("sse timeout");
    match sig {
        LiveSignal::Turn { room, turn } => {
            assert_eq!(room, "chat");
            assert_eq!(turn.text, "Live streaming reply");
        }
        other => panic!("expected LiveSignal::Turn, got {other:?}"),
    }

    // 3. Send a message via POST /chat
    let sent = client
        .chat_send("Summarize builds", &"a".repeat(32), Some(7), None)
        .await
        .expect("chat_send");
    assert_eq!(
        sent,
        ChatSendOutcome::Accepted {
            session: 7,
            queued: false
        }
    );
    let after_send = client.chat(None).await.expect("chat after send");
    assert!(after_send
        .messages
        .iter()
        .any(|m| m.role == "operator" && m.text == "Summarize builds"));

    // 4. Confirm proposal #102 via POST /chat/proposal/102/confirm
    let acted = client
        .proposal_act(102, "confirm", false)
        .await
        .expect("proposal confirm");
    assert_eq!(
        acted,
        ProposalActOutcome::Done {
            said: "Filed task t-new.".into(),
            task_id: Some("t-new".into()),
        }
    );
    let after_confirm = client.chat(None).await.expect("chat after confirm");
    assert_eq!(after_confirm.pending_proposals, 0);

    // 5. Remove queued message #23 via POST /chat/queued/23/remove
    let _ = client.queued_remove(23).await.expect("queued remove");
    let after_remove = client.chat(None).await.expect("chat after remove");
    assert!(after_remove.queued.is_empty());

    live_task.abort();
}

#[test]
fn provider_failure_offers_checked_memberships_and_keeps_a_retry_explicit() {
    use toolroll_tui::chat_providers::CoordinatorProvider;
    let mut app = loaded_app();
    app.key(key('C'));
    let mut data = app.chat.data.clone().unwrap();
    data.problem = Some("The chat provider couldn't answer; its sign-in may have expired.".into());
    data.busy = false;
    data.messages.clear();
    app.chat.last_submission = Some("What needs me?".into());
    let effects = app.update(Msg::LeadChat(Ok(data.clone())));
    assert!(effects.contains(&Effect::CheckLeadProviders));
    assert_eq!(app.mode, Mode::LeadProviders(None));
    assert_eq!(app.chat.draft, "What needs me?");
    render(&mut app, 48, 24);
    assert!(app.key(key('1')).is_empty());
    assert_eq!(app.mode, Mode::LeadProviders(None));
    let mut agents: toolroll_api::AgentsRead = parse(fake::scenario().agents);
    agents
        .agents
        .iter_mut()
        .find(|row| row.id == "codex")
        .unwrap()
        .state = "signed-in".into();
    agents
        .agents
        .iter_mut()
        .find(|row| row.id == "codex")
        .unwrap()
        .ready = true;
    // Also mark Claude not-ready so Codex sorts first in this test!
    agents
        .agents
        .iter_mut()
        .find(|row| row.id == "claude")
        .unwrap()
        .ready = false;
    app.update(Msg::LeadProvidersChecked(Ok(agents)));
    let click = |app: &mut App, key| {
        let area = app
            .areas
            .lead_provider_controls
            .iter()
            .find(|(_, k)| *k == key)
            .unwrap()
            .0;
        app.mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: area.x,
            row: area.y,
            modifiers: KeyModifiers::NONE,
        })
    };
    for theme in [ThemeName::Light, ThemeName::Dark] {
        app.prefs.theme = Theme::build(theme, Depth::TrueColor, None, &[]).0;
        pairs::check(&mut app, 60, 26);
        assert!(render(&mut app, 60, 26).contains("Codex · Ready"));
    }
    let expected = CoordinatorProvider::new("codex", "Codex", None, "signed-in", true);
    assert!(click(&mut app, KeyCode::Char('1')).is_empty());
    assert_eq!(app.mode, Mode::LeadProviders(Some(expected.clone())));
    let confirmed = render(&mut app, 60, 26);
    assert!(confirmed.contains("50 turns"));
    assert_eq!(
        click(&mut app, KeyCode::Enter),
        [Effect::SwitchLead(expected.clone())]
    );
    assert!(app.key(code(KeyCode::Enter)).is_empty());
    let effects = app.update(Msg::LeadSwitched(
        expected,
        Ok(toolroll_api::ActOutcome::Done("Saved".into())),
    ));
    assert_eq!(effects, [Effect::FetchLeadChat]);
    assert_eq!(app.mode, Mode::ChatCompose("What needs me?".into()));
    assert_eq!(app.chat.active_coordinator.as_deref(), Some("Codex"));
    assert!(!app
        .update(Msg::LeadChat(Ok(data)))
        .contains(&Effect::CheckLeadProviders));
}

#[test]
fn provider_check_is_available_without_an_error_and_never_steals_a_new_draft() {
    let mut app = loaded_app();
    app.key(key('C'));
    app.key(key('H'));
    render(&mut app, 100, 30);
    let area = app.areas.lead_providers_button;
    assert_eq!(
        app.mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: area.x,
            row: area.y,
            modifiers: KeyModifiers::NONE
        }),
        [Effect::CheckLeadProviders]
    );
    let checked = render(&mut app, 100, 30);
    assert!(checked.contains("Checking local agents"));
    app.update(Msg::LeadProvidersChecked(Err(
        toolroll_api::ApiError::Unreachable("Offline".into()),
    )));
    assert!(render(&mut app, 100, 30).contains("Offline"));
    assert_eq!(app.key(key('r')), [Effect::CheckLeadProviders]);
    render(&mut app, 100, 30);
    assert_eq!(app.key(key('w')), [Effect::OpenPage("lead-providers")]);
    app.key(code(KeyCode::Esc));
    assert_eq!(app.mode, Mode::ChatCompose("H".into()));
    let mut data = app.chat.data.clone().unwrap();
    data.busy = false;
    data.problem = Some("The weekly chat limit is reached.".into());
    assert!(!app
        .update(Msg::LeadChat(Ok(data)))
        .contains(&Effect::CheckLeadProviders));
    app.chat.last_submission = Some("Earlier message".into());
    app.update(Msg::ChatSent(Ok(ChatSendOutcome::Refused(
        "Unavailable".into(),
    ))));
    assert_eq!(app.mode, Mode::ChatCompose("H".into()));
}

#[test]
fn a_missing_membership_opens_the_correct_agent_setup() {
    let mut app = loaded_app();
    app.key(key('C'));
    app.key(code(KeyCode::F(2)));
    let mut agents: toolroll_api::AgentsRead = parse(fake::scenario().agents);
    for row in &mut agents.agents {
        row.ready = false;
        row.state = "not-installed".into();
    }
    agents.agents.retain(|row| row.id == "codex");
    app.update(Msg::LeadProvidersChecked(Ok(agents)));
    assert!(render(&mut app, 80, 24).contains("Codex · Install"));
    let fx = app.key(key('1'));
    assert!(fx.contains(&Effect::FetchModels));
    assert_eq!(
        app.agents_screen.as_ref().unwrap().agent.as_deref(),
        Some("codex")
    );
}

#[test]
fn click_message_field_type_and_submit_without_a_shortcut() {
    let mut app = loaded_app();
    app.key(key('C'));
    app.key(code(KeyCode::Esc));
    let click = |app: &mut App, area: ratatui::layout::Rect| {
        app.mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: area.x,
            row: area.y,
            modifiers: KeyModifiers::NONE,
        })
    };
    for w in [48, 120] {
        let screen = render(&mut app, w, 28);
        assert!(!screen.contains("i to chat") && !screen.contains("chatbox"));
        assert_eq!(app.areas.lead_send.width, 0);
    }
    let field = app.chat.composer_area;
    click(&mut app, field);
    app.key(key('i'));
    app.paste("nspect");
    app.key(code(KeyCode::Tab));
    assert_eq!(app.mode, Mode::Normal);
    app.key(code(KeyCode::BackTab));
    assert_eq!(app.mode, Mode::ChatCompose("inspect".into()));
    render(&mut app, 48, 28);
    let send = app.areas.lead_send;
    assert!(send.width > 0);
    let fx = click(&mut app, send);
    assert!(matches!(&fx[..], [Effect::ChatSend { message, .. }] if message == "inspect"));
    assert!(click(&mut app, send).is_empty());
}

fn resume_conversation() -> App {
    let mut app = loaded_app();
    app.key(key('C'));
    let mut data = fake::scenario_lead_chat();
    let reply = &mut data["messages"].as_array_mut().unwrap().last_mut().unwrap();
    reply["text"] = json!("The homepage redesign is paused. I can resume it when you’re ready.");
    reply["activity"] = json!(null);
    reply["ask"] = json!(null);
    reply["cards"] = json!([
        {"id":102,"kind":"unhold","label":"Resume work","state":"pending","data":false,
         "lines":["Release homepage-nameplate from its hold","Project: my-site"],"card":null,
         "said":null,"note":null,"primary":{"kind":"confirm","label":"Release hold","irreversible":false,"native":false},
         "dismissable":true,"links":[{"label":"Peek homepage-nameplate","task":"homepage-nameplate","tab":null,"href":"/t/homepage-nameplate"}]},
        {"id":103,"kind":"control","label":"Manage projects","state":"pending","data":false,"lines":[],"card":null,
         "said":null,"note":null,"primary":{"kind":"link","label":"Manage projects","href":"/projects","task":null,"tab":null},
         "dismissable":false,"links":[{"label":"Manage projects","href":"/projects","task":null,"tab":null}]}
    ]);
    data["queued"] = json!([]);
    data["busy"] = json!(false);
    app.update(Msg::LeadChat(Ok(parse(data))));
    app.chat.follow_end();
    app
}

#[test]
fn chat_choices_match_their_mouse_targets_and_keep_numbers_in_drafts() {
    for width in [48, 144] {
        let mut app = resume_conversation();
        render(&mut app, width, 34);
        app.key(key('2'));
        assert!(matches!(&app.mode, Mode::ChatCompose(text) if text == "2"));
        app.key(code(KeyCode::Tab));
        let shown = render(&mut app, width, 34);
        assert_eq!(
            shown.matches("Manage projects (browser)").count(),
            1,
            "{shown}"
        );
        let choices = app.chat.numbered_choices.clone();
        let digit = |hit: &ChatHit| {
            char::from_digit(
                1 + choices.iter().position(|h| h == hit).unwrap() as u32,
                10,
            )
            .unwrap()
        };
        app.key(key(digit(&ChatHit::ManageProjects)));
        assert_eq!(
            app.key(code(KeyCode::Enter)),
            vec![Effect::OpenPage("projects")]
        );
        assert_eq!(app.chat.draft, "2");
        app.key(key(digit(&ChatHit::ConfirmProposal(102))));
        app.key(code(KeyCode::Down));
        assert_eq!(app.chat.current_hit(), Some(&ChatHit::DismissProposal(102)));
        app.key(code(KeyCode::Up));
        assert!(app.key(code(KeyCode::Enter)).is_empty());
        assert!(matches!(app.mode, Mode::ConfirmProposal(_)));
        app.key(code(KeyCode::Esc));
        render(&mut app, width, 34);
        let rect = app
            .chat
            .hits
            .iter()
            .find(|(_, hit)| *hit == ChatHit::DismissProposal(102))
            .unwrap()
            .0;
        let fx = app.mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: rect.x + 5,
            row: rect.y,
            modifiers: KeyModifiers::NONE,
        });
        assert_eq!(
            fx,
            vec![Effect::ProposalAct {
                id: 102,
                op: "dismiss",
                confirm_yes: false
            }]
        );
    }
}

#[test]
fn lead_chat_shows_mission_control_fleet_vitals_above_the_fold() {
    let mut app = loaded_app();
    app.key(key('C'));
    let shown = render(&mut app, 120, 28);
    assert!(
        shown.contains("2 need you"),
        "expected needs-you telemetry in Lead header:\n{shown}"
    );
    assert!(
        shown.contains("2 working"),
        "expected working telemetry in Lead header:\n{shown}"
    );
    assert!(
        shown.contains("D dock task"),
        "expected dock hint in Lead header:\n{shown}"
    );
}

#[test]
fn joined_messages_render_in_place_live_and_saved_without_duplication() {
    let mut app = loaded_app();
    app.key(key('C'));

    // Busy conversation with a waiting follow-up (#24) in BOTH messages and queued.
    let mut data = fake::scenario_lead_chat();
    data["busy"] = json!(true);
    data["messages"] = json!([
        {
            "id": 20, "role": "operator", "text": "What are the next improvements?",
            "activity": null, "createdAt": "2026-12-20T05:59:17.000Z", "cards": [], "ask": null
        },
        {
            "id": 24, "role": "operator", "text": "Search recent GitHub commits too.",
            "activity": null, "createdAt": "2026-12-20T06:00:39.000Z", "cards": [], "ask": null
        }
    ]);
    data["queued"] = json!([
        { "id": 24, "text": "Search recent GitHub commits too.", "status": "queued", "detail": "Will be read next" }
    ]);
    app.update(Msg::LeadChat(Ok(parse(data.clone()))));

    // Before joining: live row appears BEFORE the waiting message, which sits at the end with "Will be read next" and [Remove].
    let pre_join: LiveTurn = parse(json!({
        "turn": 90,
        "status": "Working on it",
        "text": "",
        "done": false,
        "ok": false,
        "steps": [],
        "work": {
            "v": 1,
            "now": "Working on it",
            "parts": [
                { "kind": "work", "id": "w1", "summary": "Read 2 tasks", "calls": [{ "id": "c1", "label": "Read tasks", "state": "succeeded" }] }
            ]
        }
    }));
    app.update(Msg::Signal(LiveSignal::Turn {
        room: "chat".into(),
        turn: pre_join,
    }));
    let waiting_screen = render(&mut app, 120, 36);
    assert!(
        !waiting_screen.contains("Working on it"),
        "live row must never say Working on it:\n{waiting_screen}"
    );
    let live_pos = waiting_screen.find("Thinking").expect("live row");
    let wait_pos = waiting_screen
        .find("Search recent GitHub commits too.")
        .expect("waiting message");
    assert!(
        live_pos < wait_pos,
        "waiting message must appear AFTER the live row:\n{waiting_screen}"
    );
    assert!(
        waiting_screen.contains("Will be read next"),
        "waiting delivery words:\n{waiting_screen}"
    );
    assert!(waiting_screen.contains("[Remove]"), "{waiting_screen}");
    assert_eq!(
        waiting_screen
            .matches("Search recent GitHub commits too.")
            .count(),
        1,
        "waiting message must never appear twice:\n{waiting_screen}"
    );

    // Once message #24 joins the running answer, it moves between work before and work after, with no duplicate.
    let joined_live: LiveTurn = parse(json!({
        "turn": 90,
        "status": "Searching GitHub",
        "text": "",
        "done": false,
        "ok": false,
        "steps": [],
        "work": {
            "v": 1,
            "now": "Searching GitHub commits",
            "parts": [
                { "kind": "work", "id": "w1", "summary": "Read 2 tasks", "calls": [{ "id": "c1", "label": "Read tasks", "state": "succeeded" }] },
                { "kind": "message", "id": "m24", "message": 24, "text": "Search recent GitHub commits too." },
                { "kind": "work", "id": "w2", "summary": "Searched the web for GitHub commits", "calls": [{ "id": "c2", "label": "Searched the web for GitHub commits", "state": "succeeded" }] }
            ]
        }
    }));
    app.update(Msg::Signal(LiveSignal::Turn {
        room: "chat".into(),
        turn: joined_live,
    }));
    let live_joined_screen = render(&mut app, 120, 36);
    assert_eq!(
        live_joined_screen
            .matches("Search recent GitHub commits too.")
            .count(),
        1,
        "joined message must appear once during live turn:\n{live_joined_screen}"
    );
    let before_pos = live_joined_screen.find("Read 2 tasks").unwrap();
    let msg_pos = live_joined_screen
        .find("Search recent GitHub commits too.")
        .unwrap();
    let after_pos = live_joined_screen
        .find("Searched the web for GitHub commits")
        .unwrap();
    assert!(
        before_pos < msg_pos && msg_pos < after_pos,
        "joined message out of order while live:\n{live_joined_screen}"
    );
    assert!(
        !live_joined_screen.contains("Will be read next"),
        "waiting copy must disappear once joined:\n{live_joined_screen}"
    );
    assert!(
        !app.chat.items.contains(&ChatHit::RemoveQueued(24)),
        "joined message must not expose RemoveQueued"
    );

    // Saved answer preserves exact same order after reload (live_turn cleared).
    data["busy"] = json!(false);
    data["queued"] = json!([]);
    data["messages"] = json!([
        {
            "id": 20, "role": "operator", "text": "What are the next improvements?",
            "activity": null, "createdAt": "2026-12-20T05:59:17.000Z", "cards": [], "ask": null
        },
        {
            "id": 24, "role": "operator", "text": "Search recent GitHub commits too.",
            "activity": null, "createdAt": "2026-12-20T06:00:39.000Z", "cards": [], "ask": null
        },
        {
            "id": 25, "role": "assistant", "text": "Here are the improvements and latest commits.",
            "activity": null, "createdAt": "2026-12-20T06:01:10.000Z", "cards": [], "ask": null,
            "work": {
                "v": 1, "ms": 34000,
                "parts": [
                    { "kind": "work", "id": "w1", "summary": "Read 2 tasks", "calls": [{ "id": "c1", "label": "Read tasks", "state": "succeeded" }] },
                    { "kind": "message", "id": "m24", "message": 24, "text": "Search recent GitHub commits too." },
                    { "kind": "work", "id": "w2", "summary": "Searched the web for GitHub commits", "calls": [{ "id": "c2", "label": "Searched the web for GitHub commits", "state": "succeeded" }] }
                ]
            }
        }
    ]);
    app.chat.live_turn = None;
    app.update(Msg::LeadChat(Ok(parse(data))));
    let saved_screen = render(&mut app, 120, 36);
    assert_eq!(
        saved_screen
            .matches("Search recent GitHub commits too.")
            .count(),
        1,
        "joined message must appear once when saved:\n{saved_screen}"
    );
    let s_before = saved_screen.find("Read 2 tasks").unwrap();
    let s_msg = saved_screen
        .find("Search recent GitHub commits too.")
        .unwrap();
    let s_after = saved_screen
        .find("Searched the web for GitHub commits")
        .unwrap();
    let s_ans = saved_screen
        .find("Here are the improvements and latest commits.")
        .unwrap();
    assert!(
        s_before < s_msg && s_msg < s_after && s_after < s_ans,
        "saved order wrong:\n{saved_screen}"
    );
}

#[test]
fn stopped_answer_keeps_work_and_words_and_sending_while_scrolled_up_stays_put() {
    let mut app = loaded_app();
    app.key(key('C'));

    let mut data = fake::scenario_lead_chat();
    data["busy"] = json!(false);
    data["problem"] = json!(
        "This reply was stopped before it finished, from another window or by a newer message."
    );
    data["queued"] = json!([
        { "id": 31, "text": "Cancelled note", "status": "cancelled", "detail": "Removed before it ran." },
        { "id": 32, "text": "Failed note", "status": "failed", "detail": "Not sent: this conversation ended before it ran." }
    ]);
    let mut msgs = Vec::new();
    for i in 1..=20 {
        msgs.push(json!({
            "id": i, "role": if i % 2 == 1 { "operator" } else { "assistant" },
            "text": format!("History line {i} with enough words to fill the scrollback."),
            "activity": null, "createdAt": "2026-12-20T05:50:00.000Z", "cards": [], "ask": null
        }));
    }
    msgs.push(json!({
        "id": 30, "role": "assistant",
        "text": "I checked 3 files before you stopped.\n\nYou stopped this answer.",
        "activity": null, "createdAt": "2026-12-20T06:00:58.000Z", "cards": [], "ask": null,
        "work": {
            "v": 1, "ms": 18000,
            "parts": [
                { "kind": "say", "id": "s1", "text": "Checking the checkout files first." },
                { "kind": "work", "id": "w1", "summary": "Read 3 files", "calls": [{ "id": "c1", "label": "Read checkout.ts", "state": "succeeded" }] }
            ]
        }
    }));
    data["messages"] = json!(msgs);
    app.update(Msg::LeadChat(Ok(parse(data))));
    app.chat.follow_end();

    let stopped_screen = render(&mut app, 120, 36);
    assert!(
        stopped_screen.contains("Checking the checkout files first."),
        "{stopped_screen}"
    );
    assert!(stopped_screen.contains("Read 3 files"), "{stopped_screen}");
    assert!(
        stopped_screen.contains("I checked 3 files before you stopped."),
        "{stopped_screen}"
    );
    assert!(
        stopped_screen.contains("You stopped this answer."),
        "{stopped_screen}"
    );
    assert!(
        !stopped_screen.contains("from another window or by a newer message"),
        "duplicate old stopped failure banner must be suppressed:\n{stopped_screen}"
    );
    // "Not sent" only when the server says so, and never doubled.
    assert!(
        stopped_screen.contains("Removed before it ran."),
        "{stopped_screen}"
    );
    assert!(
        !stopped_screen.contains("Not sent: Removed before it ran."),
        "must not invent Not sent:\n{stopped_screen}"
    );
    assert!(
        stopped_screen.contains("Not sent: this conversation ended before it ran."),
        "{stopped_screen}"
    );
    assert!(
        !stopped_screen.contains("Not sent: Not sent:"),
        "must not double Not sent:\n{stopped_screen}"
    );

    // Scroll up: composer top border shows "New reply (G)" without covering stream rows; sending does NOT jump scroll.
    app.chat.scroll_up(15);
    let scrolled_pos = app.chat.scroll;
    assert!(!app.chat.follow);
    let scrolled_screen = render(&mut app, 120, 20);
    assert!(
        scrolled_screen.contains("New reply (G)"),
        "{scrolled_screen}"
    );
    for ch in "Follow-up while reading".chars() {
        app.key(key(ch));
    }
    let fx = app.key(code(KeyCode::Enter));
    assert!(fx.iter().any(|e| matches!(e, Effect::ChatSend { .. })));
    assert!(
        !app.chat.follow,
        "sending while scrolled up must not force follow_end"
    );
    assert_eq!(
        app.chat.scroll, scrolled_pos,
        "sending while scrolled up must not move scroll"
    );

    // Passes drawn contrast pairs across themes and ASCII mode.
    for theme_name in [ThemeName::Light, ThemeName::Dark, ThemeName::HighContrast] {
        app.prefs.theme = Theme::build(theme_name, Depth::TrueColor, None, &[]).0;
        app.prefs.settings.glyphs = Glyphs::Unicode;
        let _ = pairs::check(&mut app, 120, 28);
    }
    app.prefs.settings.glyphs = Glyphs::Ascii;
    let ascii = render(&mut app, 120, 28);
    assert!(ascii.is_ascii(), "ASCII mode emitted non-ASCII:\n{ascii}");
}

/// `/` finds in the conversation when the message box isn't being typed in; in the box it is a character.
#[test]
fn slash_finds_in_the_conversation_and_stays_a_character_in_the_message_box() {
    let mut app = loaded_app();
    let fx = app.key(key('C'));
    answer(&mut app, fx);
    render(&mut app, 120, 20);
    app.key(key('/'));
    let Mode::ChatCompose(draft) = &app.mode else {
        panic!("{:?}", app.mode)
    };
    assert_eq!(draft, "/");
    app.key(code(KeyCode::Backspace));
    app.key(code(KeyCode::Esc));
    render(&mut app, 120, 20);
    assert!(app.chat_focused() && app.mode == Mode::Normal);
    app.key(key('/'));
    for c in "fleet status".chars() {
        app.key(key(c));
    }
    let Mode::Search(s) = &app.mode else {
        panic!("{:?}", app.mode)
    };
    assert!(s.count >= 1, "{s:?}");
    // The match is brought into view and lit, though the chat was at its end.
    let mut term = Terminal::new(TestBackend::new(120, 20)).unwrap();
    term.draw(|f| toolroll_tui::view::draw(f, &mut app))
        .unwrap();
    let lit: String = term
        .backend()
        .buffer()
        .content()
        .iter()
        .filter(|c| c.modifier.contains(ratatui::style::Modifier::REVERSED))
        .map(|c| c.symbol())
        .collect();
    assert!(lit.contains("Fleet status"), "{lit:?}");
    app.key(code(KeyCode::Enter));
    app.key(key('n'));
    app.key(key('N'));
    app.key(code(KeyCode::Esc));
    assert!(app.search.is_none() && app.mode == Mode::Normal && app.chat_open);
}
