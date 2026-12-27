import Foundation
import Testing
@testable import ToolrollApp
@testable import ToolrollCore
import struct ToolrollShared.ForYou

/// A failure holding up two tasks (one of them repeats it as its own row), a plan behind a build, and work of its own.
private let linked = #"""
{"version":1,"projectName":"All projects","needsCount":4,"room":"workspace","needs":[],"rows":[
 {"id":"alone","title":"Alone","rank":0,"status":{"label":"Needs you","tone":"attention","token":"assignment-needs-decision"}},
 {"id":"broken","title":"Broken","rank":0,"status":{"label":"Failed","tone":"problem","token":"assignment-failed"}},
 {"id":"other-failure","title":"Other failure","rank":0,"status":{"label":"Failed","tone":"problem","token":"assignment-failed"}},
 {"id":"refunds","title":"Refunds","rank":0,"status":{"label":"Needs you","tone":"attention","token":"assignment-needs-decision"}},
 {"id":"build","title":"Build","rank":1,"status":{"label":"Building","tone":"live","token":"assignment-working"}},
 {"id":"next-plan","title":"Next plan","rank":2,"status":{"label":"Waiting","tone":"muted","token":"assignment-working"}},
 {"id":"tips","title":"Tips","rank":2,"status":{"label":"Waiting","tone":"muted","token":"assignment-working"},"detail":"Waits for Refunds",
  "waitsFor":[{"text":"Waits for ","href":null},{"text":"Refunds","href":"/t/refunds"}]}],
 "forYou":{"count":4,"labels":{"first":"Up first","other":"Other tasks"},"grouped":["broken","refunds","next-plan"],"groups":[
  {"id":"broken","title":"Broken","href":"/t/broken","project":null,"at":"2026-09-08T16:00:00.000Z","kind":"failed","sentence":"Failed. Holding up 2 tasks.",
   "action":{"label":"Review failure","href":"/t/broken"},"before":null,"waiting":{"count":2,"approved":0,"open":true,
   "labels":{"open":"Waiting on this","closed":"Then Refunds and 1 more"},"first":5,"seeAll":null,"more":null,"rows":[
    {"id":"refunds","title":"Refunds","href":"/t/refunds","line":"Approved"},{"id":"far","title":"Far","href":"/t/far","line":"Approved, after Refunds"}]}},
  {"id":"next-plan","title":"Next plan","href":"/t/next-plan","project":null,"at":"2026-09-08T16:01:00.000Z","kind":"approve","sentence":null,
   "action":{"label":"Review plan","href":"/t/next-plan#approve"},"before":{"line":"Build, building","href":"/t/build","working":true},"waiting":null}]}}
"""#

@MainActor
private func store() throws -> WorkbenchStore {
    let store = WorkbenchStore(demoMode: true)
    store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(linked.utf8))
    store.chatThreads = []
    return store
}

@MainActor
@Test("Groups lead what waits on you, and no list repeats a grouped task")
func groupsLead() throws {
    let store = try store()
    #expect(store.needsRows.map(\.id) == ["broken", "next-plan", "alone", "other-failure"])
    #expect(store.runningRows.map(\.id) == ["build"] && store.queuedRows.map(\.id) == ["tips"] && store.settledRows.isEmpty)
    // Arrow keys and Shift-click follow the order on screen.
    #expect(store.selectableRows.map(\.id) == ["broken", "next-plan", "alone", "other-failure", "build", "tips"])
    // A later read keeps the groups when the waiting pages are joined to it.
    #expect(store.workRowsResponse.withRows([]).forYou == store.workRowsResponse.forYou)
    // A search shows plain rows, every one.
    store.sidebarSearch = "refunds"
    #expect(store.forYou == nil && store.needsRows.map(\.id) == ["refunds"])
}

@MainActor
@Test("Every badge says the grouped total, less only what is turned off")
func groupedTotals() throws {
    let store = try store()
    let original = store.notificationPreferences
    defer { store.notificationPreferences = original }
    let rows = store.workRowsResponse.rows
    store.notificationPreferences = .default
    #expect(store.needsCount == 4 && store.notificationBellBadgeCount == 4 && store.dockBadgeCount(for: rows) == 4)
    store.notificationPreferences.error.appBadge = false
    #expect(store.dockBadgeCount(for: rows) == 2)
    store.sidebarSearch = "refunds"
    #expect(store.needsCount == 4)
}

@MainActor
@Test("A held-up task past this window's rows still opens, and only the engine's own links do")
func heldUpTasksOpen() throws {
    let store = try store()
    store.selectedTaskId = "far"
    #expect(store.selectedRow?.title == "Far")
    store.selectedTaskId = "gone"
    store.stepCards = StepCardsResponse(task: StepTaskSummary(id: "gone", title: "Gone", project: nil, state: "queued"))
    #expect(store.selectedRow == nil)
}
