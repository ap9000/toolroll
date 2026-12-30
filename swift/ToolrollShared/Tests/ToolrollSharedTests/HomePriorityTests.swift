import Foundation
import Testing
import ToolrollShared

@Test func nextDecisionAndRemainingCardOrder() {
    let cards: [HomePriority] = [
        .init("merge", ask: "review", at: "2026-01-01"),
        .init("failure", ask: "wrong", at: nil),
        .init("plan", ask: "approve", at: nil),
        .init("later", ask: "answer", at: "2026-12-02"),
        .init("b", ask: "flow", at: "2026-12-01"),
        .init("a", ask: nil, at: "2026-12-01", question: true)
    ]
    for n in 1...cards.count {
        let order = HomePriority.order(Array(cards.prefix(n)), running: 2)
        #expect(order.hero == .card(cards[n-1].id))
        #expect(order.ids == [cards[n-1].id] + cards.prefix(n-1).map(\.id))
    }
    #expect(HomePriority.order(cards.reversed(), running: 0).hero == .card("a"))
    #expect(HomePriority.order([], running: 2).hero == .running(2))
    #expect(HomePriority.order([], running: 0).hero == .quiet)
}

@Test func homeSampleOrder() throws {
    let data = try SharedDemoFixtures.loadData(named: "work-rows")
    for (sample, expected) in [(HomeSample.decision, ["t-refund-rounding"]), (.plan, ["t-auth-refresh"]),
                               (.failure, ["t-check-failed"]), (.merge, ["t-frame-limits"]), (.running, []), (.quiet, []),
                               (.three, ["t-refund-rounding", "t-auth-refresh", "t-frame-limits"])] {
        let page = try JSONDecoder().decode(WorkRows.self, from: sample.data("work-rows", from: data))
        let order = HomePriority.order(page.rows.compactMap { $0.need.map { HomePriority($0.id, ask: $0.ask?.rawValue, at: $0.at) } },
                                       running: sample.shelf.agents.count)
        #expect(order.ids == expected)
        #expect(page.needsCount == expected.count)
        if sample == .failure { #expect(page.rows.first?.status.tone == .problem) }
        if expected.isEmpty { #expect(order.hero == (sample == .running ? .running(1) : .quiet)) }
    }
}
