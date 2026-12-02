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

@Test("All 41 test/fixtures/engine-api/*.json response fixtures decode cleanly")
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
}

@Test("OpenWireEnum maps unknown enum strings to .other")
func openWireEnumFallback() throws {
    let record = try JSONDecoder().decode(LiveRecord.self, from: Data(#"{"k":"future-kind","at":"now"}"#.utf8))
    #expect(record.kind == .other)
    #expect(EngineAPIConstants.diffContextMax == 100)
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
