import Testing
@testable import ToolrollShared

struct ForYouListTests {
    private func group(open: Bool, rows: Int, first: Int = 5, seeAll: String? = nil, more: NeedAction? = nil, labels: Bool = true) -> ForYouGroup {
        ForYouGroup(id: "head", title: "Head", href: "/t/head", at: "2026-09-08T16:00:00.000Z", kind: .failed, action: NeedAction(label: "Review failure", href: "/t/head"),
                    waiting: ForYouWaiting(count: rows, approved: 0, open: open, labels: labels ? ForYouWaitingLabels(open: "Waiting on this", closed: "Then A and more") : nil,
                                           first: first, seeAll: seeAll,
                                           rows: (0..<rows).map { ForYouRow(id: "t\($0)", title: "T\($0)", href: "/t/t\($0)", line: "Approved") }, more: more))
    }

    @Test func aListOpensAsSentAndARefreshNeverFoldsIt() {
        var folds = ForYouFolds()
        let closed = group(open: false, rows: 11, seeAll: "See all 11")
        folds.keep([closed])
        #expect(folds.items(closed) == [.head, .fold("Then A and more", open: false)])
        folds.toggle(closed)
        #expect(folds.items(closed).map(\.id) == ["head", "fold", "row:t0", "row:t1", "row:t2", "row:t3", "row:t4", "all"])
        folds.showAll(closed)
        // The next read sends it closed again, a row shorter: it stays as the person left it.
        let next = group(open: false, rows: 10, seeAll: "See all 10")
        folds.keep([next])
        #expect(folds.items(next).count == 12)
        // One sent open, then closed as it grows, stays open too.
        var other = ForYouFolds()
        other.keep([group(open: true, rows: 3)])
        #expect(other.isOpen(group(open: false, rows: 11)))
    }

    @Test func theRestOfALongListIsOneRowAfterEveryRowShown() {
        var folds = ForYouFolds()
        let more = NeedAction(label: "5 more in Queued", href: "/?scope=all&view=queued")
        let long = group(open: true, rows: 20, seeAll: "See all 20", more: more)
        #expect(folds.items(long).last == .seeAll("See all 20"))
        folds.showAll(long)
        #expect(folds.items(long).last == .more(more))
        #expect(EngineLink(more.href) == .queued)
        #expect(folds.items(group(open: true, rows: 1, labels: false)).map(\.id) == ["head", "row:t0"])
    }

    @Test func onlyTheEnginesOwnAddressesOpen() {
        #expect(EngineLink("/t/a%2Fb%20c?version=x#approve") == .task("a/b c"))
        #expect(EngineLink("https://example.com/t/a") == nil)
        #expect(EngineLink("//example.com/t/a") == nil)
        #expect(EngineLink("/settings") == nil)
        #expect(EngineLink(nil) == nil)
    }

    /// The same cases as src/card-activity.ts activitySummary.
    @Test func theWorkCardSaysWaitingForWorkThatCantStart() {
        let unblock = CardUnblock(line: "1 approval unblocks 3 tasks", title: "Listing page", project: "shop", label: "Review plan", path: "/t/listing-page")
        func words(_ counts: CardCounts) -> String { counts.failure + counts.detail }
        #expect(words(CardActivity(running: 0, failed: 1, queued: 5).counts) == "1 failed · 5 queued")
        #expect(words(CardActivity(running: 0, failed: 0, queued: 5, ready: 2).counts) == "2 ready to start, 3 waiting")
        #expect(words(CardActivity(running: 0, failed: 0, queued: 5, ready: 0, unblock: unblock).counts) == "")
        #expect(words(CardProject(name: "shop", running: 2, failed: 1, queued: 5, ready: 0).counts) == "1 failed, 2 running, 5 waiting")
    }
}
