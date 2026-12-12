import Foundation
import Testing
@testable import ToolrollShared

private func engineFixture(_ name: String, file: String = #filePath) throws -> Data {
    var dir = URL(fileURLWithPath: file).deletingLastPathComponent()
    while dir.path != "/" {
        let candidate = dir.appendingPathComponent("test/fixtures/engine-api/\(name).json")
        if FileManager.default.fileExists(atPath: candidate.path) {
            return try Data(contentsOf: candidate)
        }
        dir = dir.deletingLastPathComponent()
    }
    throw CocoaError(.fileNoSuchFile)
}

@Test("All 58 test/fixtures/engine-api/*.json response fixtures decode cleanly")
func allEngineAPIFixturesDecode() throws {
    let decoder = JSONDecoder()

    _ = try decoder.decode(AgentsReadResponse.self, from: engineFixture("agents-none-signed-in"))
    _ = try decoder.decode(AgentsReadResponse.self, from: engineFixture("agents"))
    _ = try decoder.decode(ApprovalCard.self, from: engineFixture("approval-card-problem"))
    _ = try decoder.decode(ApprovalCard.self, from: engineFixture("approval-card"))
    _ = try decoder.decode(AutomationsResponse.self, from: engineFixture("automations-every-kind"))
    _ = try decoder.decode(AutomationsResponse.self, from: engineFixture("automations"))
    _ = try decoder.decode(DirectChatAttachedResponse.self, from: engineFixture("direct-chat-attach-refused"))
    _ = try decoder.decode(DirectChatAttachedResponse.self, from: engineFixture("direct-chat-attached"))
    _ = try decoder.decode(DirectChatDetailResponse.self, from: engineFixture("direct-chat-detail"))
    _ = try decoder.decode(DirectChatMutatedResponse.self, from: engineFixture("direct-chat-mutate-refused"))
    _ = try decoder.decode(DirectChatMutatedResponse.self, from: engineFixture("direct-chat-mutated"))
    _ = try decoder.decode(DirectChatShipPreview.self, from: engineFixture("direct-chat-ship-preview"))
    _ = try decoder.decode(DirectChatShippedResponse.self, from: engineFixture("direct-chat-ship-refused"))
    _ = try decoder.decode(DirectChatShippedResponse.self, from: engineFixture("direct-chat-shipped"))
    _ = try decoder.decode(DirectChatStartedResponse.self, from: engineFixture("direct-chat-start-refused"))
    _ = try decoder.decode(DirectChatStartedResponse.self, from: engineFixture("direct-chat-started"))
    _ = try decoder.decode(DirectChatsListResponse.self, from: engineFixture("direct-chats-list"))
    let hello = try decoder.decode(EngineHello.self, from: engineFixture("hello"))
    #expect(hello.contract.count == 64)
    #expect(EngineContractDigest.engineContractDigest.count == 64)
    _ = try decoder.decode(LeadChatResponse.self, from: engineFixture("lead-chat"))
    _ = try decoder.decode(LinkRedemption.self, from: engineFixture("link-redemption"))
    _ = try decoder.decode(LiveSessionWindow.self, from: engineFixture("live-session-window-sub-missing"))
    _ = try decoder.decode(LiveSessionWindow.self, from: engineFixture("live-session-window-thread"))
    _ = try decoder.decode(LiveSessionWindow.self, from: engineFixture("live-session-window"))
    _ = try decoder.decode(LiveThreads.self, from: engineFixture("live-threads"))
    _ = try decoder.decode(ModelsReadResponse.self, from: engineFixture("models"))
    _ = try decoder.decode(ProjectsResponse.self, from: engineFixture("projects"))
    _ = try decoder.decode(EngineRefusal.self, from: engineFixture("refusal"))
    _ = try decoder.decode(ResultDiffContext.self, from: engineFixture("result-diff-context"))
    _ = try decoder.decode(ResultDiffFile.self, from: engineFixture("result-diff-file"))
    _ = try decoder.decode(ResultDiff.self, from: engineFixture("result-diff-no-result"))
    _ = try decoder.decode(ResultDiff.self, from: engineFixture("result-diff"))
    _ = try decoder.decode(StepCards.self, from: engineFixture("step-cards-just-code"))
    _ = try decoder.decode(StepCards.self, from: engineFixture("step-cards-plan-first"))
    _ = try decoder.decode(StepCards.self, from: engineFixture("step-cards-plan-stopped"))
    _ = try decoder.decode(StepCards.self, from: engineFixture("step-cards-sent-back"))
    _ = try decoder.decode(TaskResultResponse.self, from: engineFixture("task-result"))
    _ = try decoder.decode(TermStartedResponse.self, from: engineFixture("term-start-refused"))
    _ = try decoder.decode(TermStartedResponse.self, from: engineFixture("term-started"))
    _ = try decoder.decode(TermStateResponse.self, from: engineFixture("term-state"))
    _ = try decoder.decode(WorkRows.self, from: engineFixture("work-rows-every-kind"))
    _ = try decoder.decode(WorkRows.self, from: engineFixture("work-rows"))
    _ = try decoder.decode(RoadmapBoardResponse.self, from: engineFixture("roadmap-board"))
    _ = try decoder.decode(RoadmapColumnPageResponse.self, from: engineFixture("roadmap-column-page"))
    _ = try decoder.decode(RoadmapItemDetailResponse.self, from: engineFixture("roadmap-item-detail"))
    _ = try decoder.decode(RoadmapEventsResponse.self, from: engineFixture("roadmap-events"))
    _ = try decoder.decode(RoadmapSchemaResponse.self, from: engineFixture("roadmap-schema"))
    _ = try decoder.decode(RoadmapMutatedResponse.self, from: engineFixture("roadmap-mutated"))
    _ = try decoder.decode(RoadmapMutatedResponse.self, from: engineFixture("roadmap-mutated-refused"))
    _ = try decoder.decode(RoadmapPromotePreviewResponse.self, from: engineFixture("roadmap-promote-preview"))
    _ = try decoder.decode(RoadmapPromotedResponse.self, from: engineFixture("roadmap-promoted"))
    _ = try decoder.decode(RoadmapPromotedResponse.self, from: engineFixture("roadmap-promoted-refused"))
    _ = try decoder.decode(RoadmapViewsResponse.self, from: engineFixture("roadmap-views"))
    _ = try decoder.decode(RoadmapFilterPreviewResponse.self, from: engineFixture("roadmap-filter-preview"))
    _ = try decoder.decode(RoadmapImportPreviewResponse.self, from: engineFixture("roadmap-import"))
    _ = try decoder.decode(RoadmapSplitBoardResponse.self, from: engineFixture("roadmap-split"))
    _ = try decoder.decode(RoadmapSplitBoardResponse.self, from: engineFixture("roadmap-split-refused"))
    _ = try decoder.decode(DecideDeckResponse.self, from: engineFixture("decide-deck"))
    _ = try decoder.decode(DecideDeckResponse.self, from: engineFixture("decide-deck-empty"))
}

@Test("OpenWireEnum maps unknown enum strings to .other")
func openWireEnumFallback() throws {
    let record = try JSONDecoder().decode(LiveRecord.self, from: Data(#"{"k":"future-kind","at":"now"}"#.utf8))
    #expect(record.kind == .other)
    #expect(EngineAPIConstants.diffContextMax == 100)
}

@Test("An agent id this client doesn't know keeps its raw string and is sent back unchanged")
func agentIdsRoundTripLosslessly() throws {
    let json = #"{"provider":"futura","id":"m","label":"M","efforts":[],"defaultEffort":null,"contextWindow":null}"#
    let option = try JSONDecoder().decode(DirectChatModelOption.self, from: Data(json.utf8))
    #expect(option.provider.rawValue == "futura")
    #expect(!option.provider.isKnown)
    let again = try JSONSerialization.jsonObject(with: try JSONEncoder().encode(option)) as? [String: Any]
    #expect(again?["provider"] as? String == "futura")
    // Known ids, Pi and the ACP agents included, are themselves; nothing collapses to "other".
    for id in ["pi", "antigravity", "gemini", "opencode"] {
        let provider = try JSONDecoder().decode(DirectChatProvider.self, from: Data("\"\(id)\"".utf8))
        #expect(provider.rawValue == id)
        #expect(provider.isKnown)
    }
    #expect(DirectChatProvider.pi == DirectChatProvider(rawValue: "pi"))
}

@Test("An agents read carries each agent's chat and build uses, and still decodes without them")
func agentUsesDecode() throws {
    let base = try JSONDecoder().decode(AgentsReadResponse.self, from: engineFixture("agents"))
    #expect(base.agents.allSatisfy { $0.chat == nil && $0.build == nil })
    let row = #"{"id":"pi","name":"Pi","state":"signed-in","how":null,"signIn":null,"ready":false,"next":null,"setup":{"install":null,"canInstall":false,"signIn":null,"canSignIn":false,"key":null,"check":null,"note":null,"registry":null,"registryUnsure":false},"chat":{"supported":true,"ready":true,"mark":null,"reason":null,"fix":null},"build":{"supported":false,"ready":false,"mark":"not yet","reason":"Pi can't build tasks yet.","fix":null,"roles":[]}}"#
    let agent = try JSONDecoder().decode(AgentRow.self, from: Data(row.utf8))
    #expect(agent.chat?.ready == true)
    #expect(agent.build?.supported == false)
    #expect(agent.build?.mark == "not yet")
}

@Test("SharedDemoFixtures bundle resources decode consistently")
func sharedDemoFixturesDecode() throws {
    let rows = try SharedDemoFixtures.workRows()
    #expect(rows.rows.count == 4)
    #expect(rows.needsCount == rows.rows.filter { $0.rank == 0 }.count)
    for row in rows.rows {
        let steps = try SharedDemoFixtures.steps(task: row.id)
        #expect(steps.task.id == row.id)
        let diff = try SharedDemoFixtures.diff(task: row.id)
        for entry in diff.files {
            let file = try SharedDemoFixtures.diffFile(task: row.id, file: entry.file)
            #expect(file.file.path == entry.path)
        }
    }
    #expect(try SharedDemoFixtures.liveWindow(run: SharedDemoFixtures.runningRun).window.ok)
    #expect(throws: SharedDemoFixtures.FixtureError.missing("No such task")) {
        _ = try SharedDemoFixtures.steps(task: "missing")
    }
}

@Test("Home only shows a non-empty pair of counts for the same task and run")
func homeChangesMatchRun() {
    func totals(_ task: String, _ run: Int?, _ added: Int?, _ removed: Int?) -> HomeChanges? {
        HomeChanges(task: "task", expectedRun: 4, sourceTask: task, run: run, added: added, removed: removed)
    }
    #expect(totals("other", 4, 5, 3) == nil)
    #expect(totals("task", 3, 5, 3) == nil)
    #expect(totals("task", nil, 5, 3) == nil)
    #expect(totals("task", 4, nil, 3) == nil)
    #expect(totals("task", 4, -1, 3) == nil)
    #expect(totals("task", 4, 0, 0) == nil)
    #expect(totals("task", 4, 0, 3)?.removed == 3)
}

@Test("A Home preview belongs to the same waiting item, kind and candidate")
func homePreviewIdentity() throws {
    let deck = try JSONDecoder().decode(DecideDeckResponse.self, from: engineFixture("decide-deck"))
    let plan = try #require(deck.cards.first { $0.kind == "plan" })
    let task = try #require(plan.taskId)
    #expect(plan.homePreview(task: task, title: plan.title, at: plan.at, result: false)?.summary == plan.summary)
    #expect(plan.homePreview(task: task, title: plan.title, at: "earlier", result: false) == nil)
    #expect(plan.homePreview(task: task, title: plan.title, at: plan.at, result: true) == nil)
    #expect(plan.homePreview(task: "other", title: plan.title, at: plan.at, result: false) == nil)
    let choice = DecideChoice(id: "accept", label: "Accept", tone: "primary", destructive: false,
                              swipeAllowed: false, requiresAuth: "none", opensPrompt: "card",
                              actKind: "accept", taskId: task, runId: 22, withAcceptance: false)
    let result = DecideCard(id: "r", kind: "result", source: "needs-you", title: plan.title, age: "2m",
                            href: plan.href, chip: "Ready", chipTone: "done", swipeAllowed: false,
                            requiresAuth: "none", mainChoice: choice, taskId: task, isPaid: false,
                            hasSecurityFinding: false, alreadyAnswered: false, hasUnansweredRequiredQuestion: false)
    #expect(result.homePreview(task: task, title: plan.title, at: nil, result: true, run: 21) == nil)
    #expect(result.homePreview(task: task, title: plan.title, at: nil, result: true, run: 22) != nil)
}
