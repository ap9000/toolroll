//! HTTP contract tests for Wave 2A ergonomics endpoints:
//! - `POST /engine/chat/take-back` (and graceful 404 fallback)
//! - `GET /engine/directions` & `POST /engine/directions` (and graceful 404 fallback)
use toolroll_api::{
    redeem, ChatTakeBackOutcome, DirectionAddOutcome, DirectionsListOutcome, StandingDirection,
};
use toolroll_fake_engine::{scenario, FakeEngine};

#[tokio::test]
async fn chat_take_back_and_standing_directions_round_trip() {
    let engine = FakeEngine::start(scenario(), 0).await;
    let client = redeem(&engine.link()).await.expect("redeem");

    let tb = client.chat_take_back(Some("shop"), None).await.unwrap();
    assert_eq!(
        tb,
        ChatTakeBackOutcome::TakenBack {
            message_id: Some(77),
            restored_text: "Wait, run clippy first".into(),
        }
    );

    let listed = client.list_directions().await.unwrap();
    assert!(matches!(
        listed,
        DirectionsListOutcome::Listed { directions: ref list, scopes: Some(ref scopes) }
        if scopes == &["/a/shop", "/b/shop"] && list.len() == 1 && list[0].id == "dir_1" && list[0].scope == "global"
    ));

    let added = client
        .add_direction("Write unit tests first.", Some("shop"))
        .await
        .unwrap();
    assert!(matches!(
        added,
        DirectionAddOutcome::Added(StandingDirection { ref id, ref scope, ref text, .. })
        if id == "dir_2" && scope == "shop" && text == "Write unit tests first."
    ));
}

#[tokio::test]
async fn take_back_and_directions_fall_back_gracefully_on_404() {
    let mut state = scenario();
    state.take_back_unsupported = true;
    state.directions_unsupported = true;
    let engine = FakeEngine::start(state, 0).await;
    let client = redeem(&engine.link()).await.expect("redeem");

    assert_eq!(
        client.chat_take_back(None, None).await.unwrap(),
        ChatTakeBackOutcome::Unsupported
    );
    assert_eq!(
        client.list_directions().await.unwrap(),
        DirectionsListOutcome::Unsupported
    );
    assert_eq!(
        client.add_direction("Rule", None).await.unwrap(),
        DirectionAddOutcome::Unsupported
    );
}
