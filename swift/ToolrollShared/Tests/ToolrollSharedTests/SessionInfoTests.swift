import Foundation
import Testing
@testable import ToolrollShared

@Suite struct SessionInfoTests {
    @Test func recordedUsageAndProcessGroups() throws {
        let info = try JSONDecoder().decode(SessionInfo.self, from: engineFixture("session-info"))
        let view = SessionInfoModel(info)
        #expect(view.live)
        #expect(view.facts.prefix(3).map(\.value) == ["Claude", "claude-sonnet-5-6", "High"])
        let cost = try #require(view.facts.first { $0.label == "Cost" })
        #expect(cost.value.contains("Covered by plan"))
        #expect(cost.value.contains("024"))
        let processes = view.facts.suffix(2)
        #expect(processes.first?.value.contains("% CPU") == true)
        #expect(processes.last?.value == "4200003")
    }

    @Test func finishedAndMissingFacts() throws {
        let empty = try JSONDecoder().decode(SessionInfo.self, from: Data(#"{"version":1,"threadId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","live":false}"#.utf8))
        #expect(SessionInfoModel(empty).facts.isEmpty)
        let info = SessionInfo(run: 7, live: false, requestedEffort: "low", finishedAt: "2026-12-01T12:05:00Z",
                               elapsedMs: 300000, tokensOut: 0, costUsd: 0.000002, processes: [SessionProcess(pid: 4200001, group: false)])
        let view = SessionInfoModel(info)
        #expect(!view.live)
        #expect(view.facts.map(\.label) == ["Requested effort", "Finished", "Elapsed", "Output tokens", "Cost"])
        #expect(view.facts.last?.value.contains("000002") == true)
        #expect(SessionInfoModel(SessionInfo(run: 8, live: true, coveredByPlan: true)).facts.map(\.value) == ["Covered by plan"])
    }
}
