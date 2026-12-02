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

private func rowsJSON(_ ids: [String], next: String?) -> String {
    let rows = ids.map { id in
        #"{"id":"\#(id)","title":"\#(id)","href":"/t/\#(id)","project":null,"age":"","status":{"label":"Plan","tone":"attention","token":"plan"},"word":{"word":"Plan","tone":"needs"},"ask":"decide","chip":null,"group":"decide","rank":0,"detail":null,"problem":null,"need":{"id":"\#(id)","title":"\#(id)","href":"/t/\#(id)","project":null,"age":"","at":"2026-11-29T10:00:00.000Z","state":"needs","ask":"approve","group":"decide","reason":null,"line":null,"action":null,"question":null},"waiting":null}"#
    }.joined(separator: ",")
    let cursor = next.map { #""\#($0)""# } ?? "null"
    return #"{"version":1,"project":null,"projectName":"Studio","needsCount":3,"groups":null,"rows":[\#(rows)],"needs":[],"next":\#(cursor),"room":"workspace","spend":null,"limits":null}"#
}

@Test("Load more asks the Mac for the next page in the chosen order, and the page joins in the Mac's order")
func loadMoreKeepsTheOrder() async throws {
    let h = try Harness()
    _ = try await h.connect()
    let source = LiveCompanionSource(client: h.client)
    await h.mac.set("work.rows", .result(rowsJSON(["oldest", "older"], next: "c2")))
    let first = try await source.workRows(view: .needsYou, cursor: nil, order: .oldest)
    await h.mac.set("work.rows", .result(rowsJSON(["old"], next: nil)))
    let second = try await source.workRows(view: .needsYou, cursor: "c2", order: .oldest)
    // Newest first is the request a Mac from before the sort always read: no order sent.
    _ = try await source.workRows(view: .needsYou, cursor: nil, order: .newest)
    let sent = await h.mac.params.filter { $0["view"] != nil }
    #expect(sent.map { $0["order"] } == ["oldest", "oldest", nil])
    #expect(sent.map { $0["cursor"] } == [nil, "c2", nil])
    let page = InboxPage(rows: first.rows, otherNeeds: [], next: first.next)
    let joined = try #require(InboxMerge.appended(current: page, cursor: "c2", page: second))
    #expect(joined.rows.map(\.id) == ["oldest", "older", "old"])
    #expect(joined.next == nil)
}

@Test("A read asked before the order changed never touches the list that replaced it, whether it lands or fails")
func staleOrderReadsAreDropped() async throws {
    // The app applies a reply (a page, a failure, an expired cursor) only while the ticket it was asked under is the
    // current one (AppState.loadInbox / loadMore). Load more is asked under Oldest first; the person switches to
    // Newest first, whose page 1 loads; then the old read fails with its cursor refused.
    let asked = InboxTicket(view: .needsYou, epoch: 1, demo: false, order: .oldest)
    let current = InboxTicket(view: .needsYou, epoch: 1, demo: false, order: .newest)
    let h = try Harness()
    _ = try await h.connect()
    let source = LiveCompanionSource(client: h.client)
    await h.mac.set("work.rows", .result(rowsJSON(["newest", "newer"], next: "n2")))
    let fresh = try await source.workRows(view: .needsYou, cursor: nil, order: current.order)
    let shown = InboxPage(rows: fresh.rows, otherNeeds: [], next: fresh.next)
    await h.mac.set("work.rows", .error(code: "invalid_cursor", message: "Open the first page."))
    await #expect(throws: CompanionRPCError.self) { _ = try await source.workRows(view: .needsYou, cursor: "o2", order: asked.order) }
    // Stale: the failure (and the restart an expired cursor would start) is dropped; the new list stays as it is.
    #expect(asked != current)
    #expect(shown.rows.map(\.id) == ["newest", "newer"] && shown.next == "n2" && shown.moreFailure == nil)
    // The old order's next page landing late is just as stale; the current order's own is not.
    #expect(InboxMerge.appended(current: shown, cursor: "o2", page: fresh) == nil)
    #expect(InboxTicket(view: .needsYou, epoch: 1, demo: false, order: .newest) == current)
    // A view that lists nothing waiting keeps one order whatever the person picks: its reads stay current.
    #expect(InboxTicket(view: .running, epoch: 1, demo: false, order: .oldest) == InboxTicket(view: .running, epoch: 1, demo: false, order: .newest))
    // A new Mac, or demo, is a new generation: an earlier read is stale there too.
    #expect(InboxTicket(view: .needsYou, epoch: 2, demo: false, order: .newest) != current)
    #expect(InboxTicket(view: .needsYou, epoch: 1, demo: true, order: .newest) != current)
}
