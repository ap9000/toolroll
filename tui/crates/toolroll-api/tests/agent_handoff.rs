//! HTTP integration tests for Wave 1B engine contracts:
//! - `POST /engine/lead/provider` (with graceful fallback to `POST /settings/lead/on` on 404)
//! - `GET /engine/tasks/:id/handoff-preview` & `POST /engine/tasks/:id/handoff`
//! - `GET /engine/direct-chats`, `POST /engine/direct-chats`, `POST /engine/direct-chats/:id/handoff`
//! - `GET /agents/live` decoding optional `coordinator` and `relayChain`
use serde_json::json;
use toolroll_api::{redeem, ActOutcome, DirectChatStarted, LiveFleetTile};
use toolroll_fake_engine::{scenario, FakeEngine};

#[tokio::test]
async fn switch_lead_provider_posts_json_and_falls_back_to_legacy_form_on_404() {
    let engine = FakeEngine::start(scenario(), 0).await;
    let client = redeem(&engine.link()).await.expect("redeem");

    // Modern Track 1A JSON route: POST /engine/lead/provider
    let res = client
        .switch_lead_provider("gemini", Some("gemini-4-neon"))
        .await
        .expect("switch_lead_provider");
    assert!(
        matches!(res, ActOutcome::Done(ref w) if w.contains("Gemini 4 Neon")),
        "{res:?}"
    );
    {
        let st = engine.state.lock().unwrap();
        assert_eq!(
            st.lead_provider,
            Some(("gemini".into(), Some("gemini-4-neon".into())))
        );
        let (path, body) = st.json_posts.last().expect("recorded JSON POST");
        assert_eq!(path, "/engine/lead/provider");
        assert_eq!(body["provider"], json!("gemini"));
        assert_eq!(body["model"], json!("gemini-4-neon"));
    }

    // Legacy console returning 404 on /engine/lead/provider -> falls back to POST /settings/lead/on form!
    engine.state.lock().unwrap().legacy_lead_provider_only = true;
    let fallback = client
        .switch_lead_provider("codex", None)
        .await
        .expect("fallback switch");
    assert!(matches!(fallback, ActOutcome::Done(_)), "{fallback:?}");
    let acts = engine.acts();
    let legacy = acts
        .iter()
        .find(|a| a.path == "/settings/lead/on")
        .expect("legacy form fallback POST");
    assert_eq!(legacy.field("agent"), Some("codex"));
    assert!(legacy.keyed && legacy.csrf_ok && legacy.cookie_ok);
}

#[tokio::test]
async fn handoff_preview_and_task_handoff_round_trip_with_relay_chain() {
    let engine = FakeEngine::start(scenario(), 0).await;
    let client = redeem(&engine.link()).await.expect("redeem");

    let preview = client
        .handoff_preview("t-live")
        .await
        .expect("handoff_preview");
    assert_eq!(preview.task_id, "t-live");
    assert_eq!(preview.from_agent, "claude");
    assert_eq!(preview.branch.as_deref(), Some("toolroll/t-live"));
    assert_eq!(preview.changed_files, 3);
    assert_eq!(preview.insertions, 42);
    assert_eq!(preview.deletions, 8);
    assert_eq!(preview.check_status.as_deref(), Some("passed"));
    assert_eq!(preview.relay_chain, vec!["neon", "claude"]);

    let outcome = client
        .handoff_task(
            "t-live",
            "codex",
            Some("o3"),
            Some("Finish the vitest migration"),
        )
        .await
        .expect("handoff_task");
    assert!(outcome.ok);
    assert_eq!(outcome.task_id, "t-live");
    assert_eq!(outcome.from_agent, "claude");
    assert_eq!(outcome.to_agent, "codex");
    assert_eq!(outcome.relay_chain, vec!["neon", "claude", "codex"]);

    let st = engine.state.lock().unwrap();
    let (path, body) = st.json_posts.last().expect("recorded handoff POST");
    assert_eq!(path, "/engine/tasks/t-live/handoff");
    assert_eq!(body["toAgent"], json!("codex"));
    assert_eq!(body["toModel"], json!("o3"));
    assert_eq!(body["note"], json!("Finish the vitest migration"));
}

#[tokio::test]
async fn direct_chat_start_and_handoff_work_for_any_ready_agent() {
    let engine = FakeEngine::start(scenario(), 0).await;
    let client = redeem(&engine.link()).await.expect("redeem");

    let list = client
        .direct_chats(Some("shop"))
        .await
        .expect("direct_chats");
    assert!(list.available);

    let started = client
        .start_direct_chat(
            "shop",
            "Audit checkout edge cases",
            "gemini",
            Some("gemini-4-neon"),
            &"b".repeat(32),
        )
        .await
        .expect("start_direct_chat");
    let thread_id = match started {
        DirectChatStarted::Started { thread_id, .. } => thread_id,
        other => panic!("expected DirectChatStarted::Started, got {other:?}"),
    };
    let acts = engine.acts();
    let post = acts
        .iter()
        .find(|a| a.path == "/engine/direct-chats")
        .expect("POST /engine/direct-chats");
    assert_eq!(post.field("provider"), Some("gemini"));
    assert_eq!(post.field("model"), Some("gemini-4-neon"));
    assert_eq!(post.field("prompt"), Some("Audit checkout edge cases"));

    let handed = client
        .handoff_direct_chat(&thread_id, "grok", None, Some("Double-check SQL queries"))
        .await
        .expect("handoff_direct_chat");
    assert!(handed.ok);
    assert_eq!(handed.task_id, thread_id);
    assert_eq!(handed.to_agent, "grok");
    assert_eq!(handed.relay_chain, vec!["claude", "grok"]);
}

#[tokio::test]
async fn live_fleet_decodes_coordinator_and_relay_chain_with_backwards_compat() {
    let engine = FakeEngine::start(scenario(), 0).await;
    let client = redeem(&engine.link()).await.expect("redeem");

    let fleet = client.agents_live().await.expect("agents_live");
    assert_eq!(fleet.tiles.len(), 1);
    assert_eq!(fleet.tiles[0].coordinator.as_deref(), Some("gemini"));
    assert_eq!(fleet.tiles[0].relay_chain, vec!["neon", "claude"]);

    // Older servers omitting `coordinator` and `relayChain` still decode cleanly.
    let legacy: LiveFleetTile = serde_json::from_value(json!({
        "runId": 5,
        "taskId": "t-legacy",
        "title": "Legacy run",
        "state": "working"
    }))
    .expect("legacy tile decode");
    assert_eq!(legacy.coordinator, None);
    assert!(legacy.relay_chain.is_empty());
}
