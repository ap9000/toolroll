//! Every fixture in test/fixtures/engine-api/ (the ones the TypeScript contract test parses too) parses as its model
//! here and serialises back to exactly the same JSON: the two sides hold the same shapes, keys and all.
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use toolroll_api::*;

const DIR: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../test/fixtures/engine-api/"
);

fn read(name: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(format!("{DIR}{name}")).unwrap()).unwrap()
}

fn round_trip<T: DeserializeOwned + Serialize>(name: &str) -> T {
    let raw = read(name);
    let parsed: T = serde_json::from_value(raw.clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert_eq!(
        serde_json::to_value(&parsed).unwrap(),
        raw,
        "{name} changed on a round trip"
    );
    parsed
}

/// Each fixture file and the response it is (src/contracts/engine-api.test.ts FIXTURES).
const FIXTURES: &[(&str, &str)] = &[
    ("session-info.json", "sessionInfo"),
    ("live-session-window.json", "liveSessionWindow"),
    ("live-session-window-sub-missing.json", "liveSessionWindow"),
    ("live-session-window-thread.json", "liveSessionWindow"),
    ("live-threads.json", "liveThreads"),
    ("work-rows.json", "workRows"),
    ("work-rows-every-kind.json", "workRows"),
    ("work-rows-for-you.json", "workRows"),
    ("step-cards-just-code.json", "stepCards"),
    ("step-cards-plan-first.json", "stepCards"),
    ("step-cards-sent-back.json", "stepCards"),
    ("step-cards-plan-stopped.json", "stepCards"),
    ("task-conversation.json", "taskConversation"),
    ("approval-card.json", "approvalCard"),
    ("approval-card-problem.json", "approvalCard"),
    ("result-diff.json", "resultDiff"),
    ("result-diff-no-result.json", "resultDiff"),
    ("result-diff-file.json", "resultDiffFile"),
    ("result-diff-context.json", "resultDiffContext"),
    ("task-result.json", "taskResult"),
    ("link-redemption.json", "linkRedemption"),
    ("refusal.json", "refusal"),
    ("hello.json", "hello"),
    ("whats-new.json", "whatsNew"),
    ("agents.json", "agents"),
    ("agents-none-signed-in.json", "agents"),
    ("models.json", "models"),
    ("lead-chat.json", "leadChat"),
    ("term-state.json", "termState"),
    ("term-started.json", "termStarted"),
    ("term-start-refused.json", "termStarted"),
    ("automations.json", "automations"),
    ("automations-every-kind.json", "automations"),
    ("projects.json", "projects"),
    ("direct-chats-list.json", "directChatsList"),
    ("direct-chat-steps.json", "directChatSteps"),
    ("direct-chat-detail.json", "directChatDetail"),
    ("direct-chat-started.json", "directChatStarted"),
    ("direct-chat-start-refused.json", "directChatStarted"),
    ("direct-chat-pasted-secret.json", "directChatStarted"),
    ("direct-chat-secret-choices.json", "directChatSecretChoices"),
    ("direct-chat-queue.json", "directChatQueueChanged"),
    ("direct-chat-queue-refused.json", "directChatQueueChanged"),
    ("direct-chat-mutated.json", "directChatMutated"),
    ("direct-chat-mutate-refused.json", "directChatMutated"),
    ("direct-chat-ship-preview.json", "directChatShipPreview"),
    ("direct-chat-shipped.json", "directChatShipped"),
    ("direct-chat-ship-refused.json", "directChatShipped"),
    ("direct-chat-attached.json", "directChatAttached"),
    ("direct-chat-attach-refused.json", "directChatAttached"),
    ("roadmap-board.json", "roadmapBoard"),
    ("roadmap-ranked.json", "roadmapRanked"),
    ("roadmap-reorder-proposal.json", "roadmapReorderProposal"),
    ("roadmap-batch.json", "roadmapBatch"),
    ("roadmap-column-page.json", "roadmapColumnPage"),
    ("roadmap-item-detail.json", "roadmapItemDetail"),
    ("roadmap-events.json", "roadmapEvents"),
    ("roadmap-schema.json", "roadmapSchema"),
    ("roadmap-mutated.json", "roadmapMutated"),
    ("roadmap-mutated-refused.json", "roadmapMutated"),
    ("roadmap-promote-preview.json", "roadmapPromotePreview"),
    ("roadmap-promoted.json", "roadmapPromoted"),
    ("roadmap-promoted-refused.json", "roadmapPromoted"),
    ("roadmap-views.json", "roadmapViews"),
    ("roadmap-filter-preview.json", "roadmapFilterPreview"),
    ("roadmap-import.json", "roadmapImport"),
    ("roadmap-split.json", "roadmapSplit"),
    ("roadmap-split-refused.json", "roadmapSplit"),
    ("decide-deck.json", "decideDeck"),
    ("decide-deck-empty.json", "decideDeck"),
    ("chat-thread.json", "chatThread"),
    ("chat-tray.json", "chatTray"),
];

#[test]
fn every_fixture_is_named_and_every_response_has_a_model() {
    let mut files: Vec<String> = std::fs::read_dir(DIR)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n.ends_with(".json") && !n.starts_with("schemas."))
        .collect();
    files.sort();
    let mut named: Vec<String> = FIXTURES.iter().map(|(f, _)| f.to_string()).collect();
    named.sort();
    assert_eq!(
        files, named,
        "a fixture without a model test (or the reverse)"
    );
    let mut responses: Vec<String> = CONTRACT_RESPONSES
        .iter()
        .map(|r| (*r).to_string())
        .collect();
    responses.sort();
    responses.dedup();
    assert_eq!(responses.len(), 49);
    let mut modelled: Vec<String> = FIXTURES.iter().map(|(_, r)| r.to_string()).collect();
    modelled.sort();
    modelled.dedup();
    assert_eq!(
        responses, modelled,
        "a response in the contract this client has no model for"
    );
}

#[test]
fn every_fixture_round_trips_exactly() {
    for (name, response) in FIXTURES {
        match *response {
            "sessionInfo" => drop(round_trip::<SessionInfo>(name)),
            "liveSessionWindow" => drop(round_trip::<LiveSessionWindow>(name)),
            "liveThreads" => drop(round_trip::<LiveThreads>(name)),
            "workRows" => drop(round_trip::<WorkRows>(name)),
            "stepCards" => drop(round_trip::<StepCards>(name)),
            "taskConversation" => drop(round_trip::<TaskConversation>(name)),
            "approvalCard" => drop(round_trip::<ApprovalCard>(name)),
            "resultDiff" => drop(round_trip::<ResultDiff>(name)),
            "resultDiffContext" => drop(round_trip::<ResultDiffContext>(name)),
            "resultDiffFile" => drop(round_trip::<ResultDiffFile>(name)),
            "taskResult" => drop(round_trip::<TaskResult>(name)),
            "linkRedemption" => drop(round_trip::<LinkRedemption>(name)),
            "refusal" => drop(round_trip::<Refusal>(name)),
            "hello" => drop(round_trip::<Hello>(name)),
            "whatsNew" => drop(round_trip::<WhatsNew>(name)),
            "agents" => drop(round_trip::<AgentsRead>(name)),
            "models" => drop(round_trip::<ModelsRead>(name)),
            "leadChat" => drop(round_trip::<LeadChat>(name)),
            "termState" => drop(round_trip::<TermState>(name)),
            "termStarted" => drop(round_trip::<TermStarted>(name)),
            "automations" => drop(round_trip::<AutomationsRead>(name)),
            "projects" => drop(round_trip::<ProjectsRead>(name)),
            "directChatsList" => drop(round_trip::<DirectChatsList>(name)),
            "directChatSteps" => drop(round_trip::<DirectChatSteps>(name)),
            "directChatDetail" => drop(round_trip::<DirectChatDetail>(name)),
            "directChatStarted" => drop(round_trip::<DirectChatStarted>(name)),
            "directChatSecretChoices" => drop(round_trip::<DirectChatSecretChoices>(name)),
            "directChatQueueChanged" => drop(round_trip::<DirectChatQueueChanged>(name)),
            "directChatMutated" => drop(round_trip::<DirectChatMutated>(name)),
            "directChatShipPreview" => drop(round_trip::<DirectChatShipPreview>(name)),
            "directChatShipped" => drop(round_trip::<DirectChatShipped>(name)),
            "directChatAttached" => drop(round_trip::<DirectChatAttached>(name)),
            "roadmapBoard" => drop(round_trip::<RoadmapBoard>(name)),
            "roadmapRanked" => drop(round_trip::<RoadmapRanked>(name)),
            "roadmapReorderProposal" => drop(round_trip::<RoadmapReorderProposal>(name)),
            "roadmapBatch" => drop(round_trip::<RoadmapBatch>(name)),
            "roadmapColumnPage" => drop(round_trip::<RoadmapColumnPage>(name)),
            "roadmapItemDetail" => drop(round_trip::<RoadmapItemDetail>(name)),
            "roadmapEvents" => drop(round_trip::<RoadmapEvents>(name)),
            "roadmapSchema" => drop(round_trip::<RoadmapSchemaRead>(name)),
            "roadmapMutated" => drop(round_trip::<RoadmapMutated>(name)),
            "roadmapPromotePreview" => drop(round_trip::<RoadmapPromotePreview>(name)),
            "roadmapPromoted" => drop(round_trip::<RoadmapPromoted>(name)),
            "roadmapViews" => drop(round_trip::<RoadmapViews>(name)),
            "roadmapFilterPreview" => drop(round_trip::<RoadmapFilterPreview>(name)),
            "roadmapImport" => drop(round_trip::<RoadmapImportPreview>(name)),
            "roadmapSplit" => drop(round_trip::<RoadmapSplitBoard>(name)),
            "decideDeck" => drop(round_trip::<DecideDeck>(name)),
            "chatThread" => drop(round_trip::<ChatThread>(name)),
            "chatTray" => drop(round_trip::<ChatTray>(name)),
            other => panic!("no model for {other}"),
        }
    }
}

#[test]
fn work_row_contract_constants_are_populated() {
    assert!(!WORK_ROW_GROUPS.is_empty());
    assert!(!WORK_STATUS_TONES.is_empty());
}

#[test]
fn this_build_knows_the_contract_digest() {
    let digest = contract_digest();
    assert_eq!(digest.len(), 64);
    assert_eq!(digest, CONTRACT_DIGEST);
    assert_eq!(digest, include_str!("../src/contract-digest.txt").trim());
    let hello: Hello = serde_json::from_value(read("hello.json")).unwrap();
    // The fixture's handshake is from the engine that wrote the fixtures.
    assert_eq!(
        check_hello(&Hello {
            contract: digest.clone(),
            ..hello.clone()
        }),
        Ok(())
    );
    assert!(check_hello(&Hello {
        contract: "0".repeat(64),
        ..hello.clone()
    })
    .unwrap_err()
    .contains("another Toolroll version"));
    assert!(check_hello(&Hello {
        version: 2,
        contract: digest,
        ..hello
    })
    .is_err());
}

#[test]
fn a_redemption_prints_no_secret() {
    let r: LinkRedemption = serde_json::from_value(read("link-redemption.json")).unwrap();
    let shown = format!("{r:?}");
    assert!(
        !shown.contains(&r.cookie.value) && !shown.contains(&r.csrf) && !shown.contains(&r.key)
    );
}

#[test]
fn a_key_the_contract_does_not_name_is_caught() {
    let mut rows = read("work-rows.json");
    rows["rows"][0]["need"]["surprise"] = Value::Bool(true);
    assert!(serde_json::from_value::<WorkRows>(rows).is_err());

    let mut steps = read("step-cards-just-code.json");
    steps["recovery"] = serde_json::json!({
        "kind": "route", "task": "t-7", "summary": "Choose a builder", "future": true
    });
    assert!(serde_json::from_value::<StepCards>(steps.clone()).is_ok());
    steps["surprise"] = Value::Bool(true);
    assert!(serde_json::from_value::<StepCards>(steps).is_err());
}

#[test]
fn attach_facts_are_optional_and_unknown_terminal_fields_are_refused() {
    let mut legacy = read("live-session-window-thread.json");
    let thread = legacy["thread"].as_object_mut().unwrap();
    thread.remove("runtime");
    thread.remove("terminal");
    let parsed: LiveSessionWindow = serde_json::from_value(legacy.clone()).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), legacy);

    let mut modern = read("live-session-window-thread.json");
    modern["thread"]["runtime"] = Value::String("interactive".into());
    assert!(serde_json::from_value::<LiveSessionWindow>(modern.clone()).is_ok());
    modern["thread"]["terminal"]["executable"] = Value::String("claude".into());
    assert!(serde_json::from_value::<LiveSessionWindow>(modern).is_err());
}
