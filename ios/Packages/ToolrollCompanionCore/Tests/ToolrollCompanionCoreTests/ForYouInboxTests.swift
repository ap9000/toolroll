import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

private func row(_ id: String, rank: Int, waits: [LinkedWords]? = nil) -> WorkRow {
    WorkRow(id: id, title: id, href: "/t/\(id)", age: "", status: WorkStatus(label: rank == 0 ? "Needs you" : "Waiting", tone: rank == 0 ? .attention : .muted, token: "plan"),
            word: WorkWord(word: "Plan", tone: .needs), group: rank == 0 ? .decide : .rest, rank: rank, waitsFor: waits)
}
private func group(_ id: String, _ kind: ForYouKind) -> ForYouGroup {
    ForYouGroup(seen: id == "next" ? true : nil, id: id, title: id, href: "/t/\(id)", at: "2026-09-08T16:00:00.000Z", kind: kind, action: NeedAction(label: "Review", href: "/t/\(id)"))
}
/// A failure two rows repeat, a plan behind a build (its row waits, so Needs you doesn't list it) and one task of its own.
private let forYou = ForYou(count: 3, labels: ForYouLabels(first: "Up first", other: "Other tasks"),
                            groups: [group("broken", .failed), group("next", .approve)], grouped: ["broken", "repeats", "late-repeat", "next"])
private func page(_ rows: [WorkRow], next: String? = nil, forYou: ForYou? = nil) -> WorkRows {
    WorkRows(projectName: "All projects", needsCount: 5, forYou: forYou, rows: rows, next: next, room: "workspace")
}

@Test("Page 1's groups stay for every later page, so no page repeats a task they hold")
func groupsOutliveTheirPage() throws {
    let first = InboxMerge.refreshed(current: nil, firstPage: page([row("broken", rank: 0), row("alone", rank: 0), row("repeats", rank: 0)], next: "2", forYou: forYou))
    let loaded = try #require(InboxMerge.appended(current: first, cursor: "2", page: page([row("late-repeat", rank: 0), row("next", rank: 2), row("tail", rank: 2)])))
    #expect(loaded.forYou == forYou)
    #expect(loaded.sections(needsOnly: false, order: .newest, unifiedDeck: true).flatMap(\.entries).map(\.id) == ["task:alone", "task:tail"])
    // It is saved with the page, and a refresh brings its own (or none, from a Mac with nothing linked).
    #expect(try JSONDecoder().decode(InboxPage.self, from: JSONEncoder().encode(loaded)) == loaded)
    #expect(InboxMerge.refreshed(current: loaded, firstPage: page([row("broken", rank: 0)], next: "2")).forYou == nil)
}

@Test("The widget and the list of Macs count and lead as the list does")
func surfacesFollowTheGroups() throws {
    let needs = InboxPage(firstPage: page([row("alone", rank: 0), row("broken", rank: 0), row("repeats", rank: 0)], forYou: forYou))
    let snapshot = CompanionSnapshot(machineId: "m", deviceId: "d", savedAt: Date(), workspaceLabel: "Studio Mac", needsCount: page([], forYou: forYou).askingCount, inbox: ["needs-you": needs])
    let glance = CompanionGlance(snapshot: snapshot, showTitles: true)
    #expect(glance.needsCount == 3)
    #expect(glance.needs.map(\.taskId) == ["broken", "next", "alone"])
    #expect(needs.waitingRows.map(\.id) == ["broken", "next", "alone"])
    #expect(needs.waitingRows.map(\.seen) == [nil, true, nil])
    // An older Mac's page counts and lists as before.
    let plain = CompanionSnapshot(machineId: "m", deviceId: "d", savedAt: Date(), workspaceLabel: "Studio Mac", needsCount: 1, inbox: ["needs-you": InboxPage(firstPage: page(needs.rows))])
    #expect(CompanionGlance(snapshot: plain, showTitles: true).needsCount == 3)
}

@Test("With only All loaded every surface still counts and lists linked tasks once, and never a task that waits on nothing")
func onlyAllLoaded() throws {
    let record = PairedWorkspaceRecord(workspaceId: "w", workspaceLabel: "Studio Mac", machineId: "m", paths: [], macStaticPubBase64Url: "", deviceId: "d",
                                       recoveryGeneration: "0", pairedAt: Date())
    let rows = [row("alone", rank: 0), row("broken", rank: 0), row("repeats", rank: 0), row("late-repeat", rank: 0), row("next", rank: 2), row("tail", rank: 2)]
    for view in [["all"], ["needs-you"], ["needs-you", "all"]] {
        let kept = view.first == "all" ? rows : rows.filter { $0.rank == 0 }
        let snapshot = CompanionSnapshot(machineId: "m", deviceId: "d", savedAt: Date(), workspaceLabel: "Studio Mac", needsCount: 3,
                                         inbox: Dictionary(uniqueKeysWithValues: view.map { ($0, InboxPage(firstPage: page($0 == "all" ? rows : kept, forYou: forYou))) }))
        let glance = CompanionGlance(snapshot: snapshot, showTitles: true)
        #expect(glance.needsCount == 3 && glance.needs.map(\.taskId) == ["broken", "next", "alone"])
        let mac = PairedMac(id: "mac", record: record, label: nil, keyPrefix: "", lastUsedAt: Date())
        let summary = try #require(CompanionMacSummaries.make(macs: [mac], snapshots: [mac.id: snapshot], reach: [mac.id: .reachable]).first)
        #expect(summary.needsCount == 3 && summary.needs.map(\.id) == ["broken", "next", "alone"])
        #expect(summary.needs.allSatisfy { $0.kind.isNeedsYou })
    }
}

@Test("A waiting task says what it waits for in place of Queued")
func waitingRowsSayWhatFor() {
    let waits = [LinkedWords(text: "Waits for "), LinkedWords(text: "Listing page", href: "/t/listing-page")]
    let waiting = row("held", rank: 2, waits: waits)
    #expect(waiting.workSummary(steps: nil, diff: nil) == "Waits for Listing page")
    #expect(waiting.kind.word(for: waiting) == "Waiting")
    #expect(ThreadCard(waiting, tile: nil).activity == "Waits for Listing page")
}
