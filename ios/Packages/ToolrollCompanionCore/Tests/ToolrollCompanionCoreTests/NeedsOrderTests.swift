import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

private func at(_ minute: Int) -> String { String(format: "2026-11-29T10:%02d:00.000Z", minute) }
private func need(_ id: String, _ raised: String?) -> NeedRow {
    NeedRow(id: id, title: id, href: "/t/\(id)", age: "", at: raised, state: .needs, ask: .approve, group: .decide)
}
private func task(_ id: String, _ raised: String?) -> WorkRow {
    WorkRow(id: id, title: id, href: "/t/\(id)", age: "", status: WorkStatus(label: "Plan", tone: .attention, token: "plan"),
            word: WorkWord(word: "Plan", tone: .needs), group: .decide, rank: 0, need: need(id, raised))
}

@Test("Needs you merges waiting tasks and other asks, sorted by when each was raised, and drops nothing")
func needsOrderSortsEveryEntry() {
    // 50 waiting tasks and 9 other asks: more than any cap, all listed.
    let tasks = (0..<50).map { task("t\($0)", at($0)) }
    let asks = (50..<59).map { need("flow:\($0)", at($0)) } + [need("setup:builder", nil)]
    let newest = NeedsEntry.sorted(tasks: tasks, asks: asks, order: .newest)
    let oldest = NeedsEntry.sorted(tasks: tasks, asks: asks, order: .oldest)
    #expect(newest.count == 60)
    #expect(oldest.count == 60)
    #expect(newest.prefix(3).map(\.id) == ["ask:flow:58", "ask:flow:57", "ask:flow:56"])
    #expect(oldest.prefix(2).map(\.id) == ["task:t0", "task:t1"])
    // Strictly by time each way; the step with no time keeps its place after the timed ones.
    let timed = newest.dropLast().compactMap(\.raisedAt)
    #expect(timed == timed.sorted(by: >))
    #expect(oldest.dropLast().compactMap(\.raisedAt) == timed.reversed())
    #expect(newest.last?.id == "ask:setup:builder")
    #expect(oldest.last?.id == "ask:setup:builder")
    #expect(NeedsOrder.allCases.map(\.title) == ["Newest first", "Oldest first"])
}

@Test("A Needs-you row's raised time decodes from the wire, and an older Mac that sends none still decodes")
func needRowRaisedAtDecodes() throws {
    let with = #"{"id":"a","title":"A","href":"/t/a","project":null,"age":"2m ago","at":"2026-11-29T10:00:00.000Z","state":"needs","ask":"approve","reason":null,"line":null,"action":null,"question":null}"#
    let without = #"{"id":"b","title":"B","href":"/t/b","project":null,"age":"","state":"needs","ask":null,"reason":null,"line":null,"action":null,"question":null}"#
    #expect(try JSONDecoder().decode(NeedRow.self, from: Data(with.utf8)).at == "2026-11-29T10:00:00.000Z")
    #expect(try JSONDecoder().decode(NeedRow.self, from: Data(without.utf8)).at == nil)
}
