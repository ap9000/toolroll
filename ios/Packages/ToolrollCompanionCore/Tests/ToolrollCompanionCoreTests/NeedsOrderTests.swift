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
    let old = try JSONDecoder().decode(NeedRow.self, from: Data(without.utf8))
    #expect(old.at == nil)
    #expect(old.linkedTaskID == "b")
    for (href, action, target) in [
        ("/t/root", "/t/root?version=review#approve", "review"),
        ("/t/root", "/settings/policy", "root"),
        ("/t/root?tab=result&run=4", "/unknown", "root"),
        ("//outside/t/a", "/t/b/../a", nil),
    ] {
        let request = NeedRow(id: "ask", title: "Review", href: href, age: "", state: .needs,
                              action: NeedAction(label: "Review", href: action))
        #expect(request.linkedTaskID == target)
    }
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

@Test("Work groups the selected page without losing other asks or repeating tasks from Running")
func inboxSectionsPreserveWork() throws {
    let rows = try CompanionDemoFixtures.workRows().rows
    let running = try #require(rows.first { $0.id == CompanionDemoFixtures.runningTask })
    let page = InboxPage(rows: rows + [task("another", at(1))], otherNeeds: [need("setup", at(2))], next: nil)
    let sections = page.sections(needsOnly: false, order: .oldest)
    #expect(sections.map(\.id) == [.decide, .review, .running, .finished])
    #expect(sections.flatMap(\.entries).count == page.rows.count + 1)
    #expect(sections.first?.entries.prefix(2).map(\.id) == ["task:another", "ask:setup"])
    // Running work has its own list: Needs you shows only what waits on the person.
    let needs = page.sections(needsOnly: true, order: .newest)
    #expect(needs.map(\.id) == [.decide, .review])
    #expect(running.kind.word(for: running) == "Running")
    #expect(needs.first?.entries.first?.id == "ask:setup")
    let home = page.sections(needsOnly: true, order: .newest, unifiedDeck: true)
    #expect(home.map(\.id) == [.decide])
    #expect(home.first?.entries == NeedsEntry.sorted(tasks: page.rows.filter { $0.kind.isNeedsYou },
                                                    asks: page.otherNeeds, order: .newest))
    #expect(InboxPage(rows: [], otherNeeds: [], next: nil).sections(needsOnly: true, order: .newest).isEmpty)
}

@Test("Work symbols distinguish verified results from waiting, failing and unverified work")
func inboxStatusEvidence() throws {
    let rows = try CompanionDemoFixtures.workRows().rows
    let review = try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.reviewTask)
    let running = try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.runningTask)
    #expect(rows[0].workStatus(steps: nil) == .needs)
    #expect(rows[1].workStatus(steps: review) == .done)
    #expect(rows[2].workStatus(steps: running) == .live)
    #expect(rows[3].workStatus(steps: nil) == .done)
    #expect(rows[2].workSummary(steps: running, diff: nil) == PlanSteps.progress(running)?.label)
    func result(_ check: WorkCheck?, _ detail: String = "Not all checks passed") -> WorkRow {
        WorkRow(id: "r", title: "Review", href: "/t/r", age: "", status: .init(label: "Ready", tone: .ready, token: "ready"),
                word: .init(word: "Result", tone: .ask), group: .review, rank: 0, check: check, detail: detail)
    }
    #expect(result(nil).workStatus(steps: nil) == .needs)
    #expect(result(.failed).workStatus(steps: review) == .failed)
    #expect(result(.stale).checkIssue(review) == .stale)
    #expect(result(.failed).checkIssue(review) == .failed)
    #expect(result(.stale).workStatus(steps: review) == .neutral)
    #expect(result(.unreadable).workStatus(steps: review) == .neutral)
    #expect(result(.other).workStatus(steps: review) == .neutral)

    #expect(ThreadCard.agentName("codex") == "Codex")
    #expect(ThreadCard.agentName("antigravity") == "Gemini" && ThreadCard.agentName("grok") == "Grok")
    #expect(ThreadCard.agentName("unknown-model-v1") == nil)
    let checks = ToolrollCompanionCore.StepCard(key: .checks, label: "Checks", state: .done, mark: .done, sentence: "", needsYou: false, inChain: true)
    #expect(checks.stage(check: result(.failed).checkIssue(review), paused: true, offline: true) == .failed)
    #expect(checks.stage(check: .stale, paused: false, offline: false) == .unavailable)
    #expect(checks.stage(check: nil, paused: false, offline: false) == .finished)
    let skipped = ToolrollCompanionCore.StepCard(key: .approve, label: "Approval", state: .skipped, mark: .skipped, sentence: "", needsYou: false, inChain: true)
    #expect(skipped.stage(check: nil, paused: true, offline: true) == .skipped)
    let build = try #require(running.cards?.first { $0.key == .build })
    #expect(build.stage(check: .failed, paused: false, offline: false) == .current)
    #expect(build.stage(check: nil, paused: true, offline: false) == .paused)
    #expect(build.stage(check: nil, paused: false, offline: true) == .offline)
}

@Test("Live and demo check summaries need a completed check, and a failure wins over a cached pass")
func workCheckPrecedence() throws {
    let review = try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.reviewTask)
    let row = try #require(CompanionDemoFixtures.workRows().rows.first { $0.id == review.task.id })
    func steps(_ sentence: String, state: StepState = .done, mark: StepMark = .done) -> ToolrollCompanionCore.StepCards {
        .init(task: review.task, chain: review.chain, cards: [
            .init(key: .checks, label: "Checks", state: state, mark: mark, sentence: sentence, needsYou: false, inChain: true)
        ])
    }
    #expect(row.workStatus(steps: steps("Project checks passed")) == .done)
    #expect(row.workStatus(steps: steps("Not all checks passed")) == .needs)
    #expect(row.workStatus(steps: steps("Checks passed", state: .skipped, mark: .skipped)) == .needs)
    let failed = steps("The checks failed", state: .stuck, mark: .stuck)
    #expect(row.workStatus(steps: failed) == .failed)
    #expect(!row.workSummary(steps: failed, diff: nil).contains("passed"))
}
