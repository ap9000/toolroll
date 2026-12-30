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

@MainActor
@Test("A local opening and a workspace change refresh For you without a visible inbox")
func threadOpeningRefreshesForYou() async throws {
    var opened = false
    var displayed: [(WorkView, Int, Bool)] = []
    let inbox = LiveInboxReads { view in
        let ask = row("receipts", rank: 0)
        let question = WorkRow(seen: opened, id: ask.id, title: ask.title, href: ask.href, age: "",
                               status: ask.status, word: ask.word, group: ask.group, rank: 0)
        let response = WorkRows(alertBadge: opened ? 13 : 14, projectName: "All projects", needsCount: 14, rows: [question], room: "workspace")
        let page = InboxPage(firstPage: response)
        let counts = page.visibleCounts(total: response.askingCount, badge: response.alertBadge, lists: ListPreferences(), demo: false)
        if let waiting = page.waitingRows.first { displayed.append((view, counts.unread, waiting.isUnread)) }
    }
    await inbox.request(.needsYou).value
    let local = try await inbox.openedThread { opened = true }
    await local.value
    #expect(displayed.map { $0.1 } == [14, 13])

    let event = try #require(LiveEventsPolicy.refresh(for: .change(room: "workspace")))
    opened = false
    await inbox.refresh(event)?.value
    opened = true
    for _ in 0..<10 { inbox.refresh(event) }
    await inbox.refresh(event)?.value
    #expect(displayed.allSatisfy { $0.0 == .needsYou })
    #expect(displayed.map { $0.1 } == [14, 13, 14, 13])
    #expect(displayed.map { $0.2 } == [true, false, true, false])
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
    var archived = loaded
    archived.removeArchived(["task:broken", "task:tail"])
    #expect(archived.groups?.groups.map(\.id) == ["next"])
    #expect(!archived.rows.contains { $0.id == "tail" })
    #expect(!archived.firstPageIds.contains("broken"))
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
    var phone = needs
    let local = NeedRow(id: "flow:1", title: "Review", href: "/flow", age: "", state: .needs)
    phone.otherNeeds = [local]
    var lists = ListPreferences()
    lists[local.listKey] = .archived
    let counts = phone.visibleCounts(total: 4, badge: 4, lists: lists, demo: false)
    #expect(counts.needs == 3 && counts.unread == 3)
    #expect(phone.visibleCounts(total: 4, badge: 2, lists: lists, demo: false).unread == 2)
    #expect(phone.visibleCounts(total: 4, badge: nil, lists: lists, demo: false).unread == 3)
    // An older Mac's page counts and lists as before.
    let plain = CompanionSnapshot(machineId: "m", deviceId: "d", savedAt: Date(), workspaceLabel: "Studio Mac", needsCount: 1, inbox: ["needs-you": InboxPage(firstPage: page(needs.rows))])
    #expect(CompanionGlance(snapshot: plain, showTitles: true).needsCount == 3)
}

private func card(_ id: String, kind: String = "plan", task: String? = nil, root: String? = nil, seen: Bool? = nil) -> DecideCard {
    DecideCard(id: id, kind: kind, source: "needs-you", title: id, age: "2m", href: task.map { "/t/" + $0 } ?? "/flow", chip: "Plan", chipTone: "ask", swipeAllowed: true,
               requiresAuth: "none", taskId: task, isPaid: false, hasSecurityFinding: false, alreadyAnswered: false, hasUnansweredRequiredQuestion: false, seen: seen, rootId: root)
}

@MainActor
@Test("A ready merge is in the line and the badge, the badge drops what was opened, and what is put off leaves both until it's back")
func oneCount() {
    let rows = WorkRows(alertBadge: 3, projectName: "All projects", needsCount: 3, readyMerges: 1,
                        rows: [row("one", rank: 0), row("two", rank: 0), row("three", rank: 0)], room: "workspace")
    #expect(rows.askingCount == 4)
    let store = CompanionObservedStore()
    func read(_ rows: WorkRows) {
        store.applyInbox(.needsYou, page: InboxPage(firstPage: rows), updatedAt: nil, needsCount: rows.askingCount, alertBadge: rows.alertBadge, updateCounts: true, demo: false)
    }
    func figures() -> [Int?] { [store.counts.visibleNeeds, store.counts.visibleUnread] }
    read(rows)
    // The merge was opened: it stays in the line.
    #expect(figures() == [4, 3])
    let merge = card("merge:7", kind: "merge", task: "ship", seen: true), plan = card("decision:1", task: "two-again", root: "two")
    store.setAway([merge], demo: false)
    #expect(figures() == [3, 3])
    store.setAway([merge, plan], demo: false)
    #expect(figures() == [2, 2])
    // The Mac says the put-off one is over before its cards are read again: it isn't taken off twice.
    read(WorkRows(alertBadge: 2, projectName: "All projects", needsCount: 2, readyMerges: 1, rows: [row("one", rank: 0), row("three", rank: 0)], room: "workspace"))
    #expect(figures() == [2, 2])
    store.setAway([], demo: false)
    #expect(figures() == [3, 2])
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
    for (rank, seen, archived, unread) in [(0, false, false, true), (1, false, false, false), (2, false, false, false),
                                            (3, false, false, true), (3, true, false, false), (0, false, true, false)] {
        let sample = row("work", rank: rank)
        let task = WorkRow(seen: seen, id: sample.id, title: sample.title, href: sample.href, age: "",
                           status: rank == 3 ? WorkStatus(label: "Complete", tone: .done, token: "assignment-complete") : sample.status,
                           word: sample.word, group: rank == 1 ? .building : sample.group, rank: rank,
                           archived: archived ? .init(by: "alex", byKind: "person", reason: "Later", at: "") : nil)
        #expect(task.isUnread == unread)
        #expect(ThreadCard(task, tile: nil).isUnread == unread)
    }
    let waiting = row("held", rank: 2, waits: waits)
    #expect(waiting.workSummary(steps: nil, diff: nil) == "Waits for Listing page")
    #expect(waiting.kind.word(for: waiting) == "Waiting")
    #expect(ThreadCard(waiting, tile: nil).activity == "Waits for Listing page")
}

@Test("Only a plan waiting for approval says Approve plan; other decisions use the Mac's own words")
func decisionsSayWhatTheyAre() {
    func label(_ ask: WorkAsk?, _ action: String) -> String {
        let sample = row("work", rank: 0)
        let need = NeedRow(id: "work", title: "Work", href: "/t/work", age: "", state: .needs, ask: ask, group: .decide,
                           action: NeedAction(label: action, href: "/t/work#findings"))
        let task = WorkRow(id: "work", title: "Work", href: "/t/work", age: "", status: sample.status, word: sample.word,
                           group: .decide, rank: 0, need: need)
        return task.kind.word(for: task)
    }
    #expect(label(.other, "Open finding") == "Open finding")
    #expect(label(.approve, "Review scope") == "Approve plan")
    #expect(label(.answer, "Answer question") == "Answer")
}
