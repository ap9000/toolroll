import CryptoKit
import Foundation
import Testing
@testable import ToolrollApp
@testable import ToolrollCore
import struct ToolrollShared.ForYou
import struct ToolrollShared.ForYouFolds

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
    #expect(store.selectableRows.map(\.id) == ["broken", "next-plan", "alone", "other-failure", "build", "tips"])
    #expect(store.workRowsResponse.withRows([]).forYou == store.workRowsResponse.forYou)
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
@Test("A held-up task past this window's rows still opens")
func heldUpTasksOpen() throws {
    let store = try store()
    store.selectedTaskId = "far"
    #expect(store.selectedRow?.title == "Far")
    store.selectedTaskId = "gone"
    #expect(store.selectedRow == nil)
}

private final class QueueConsole: URLProtocol, @unchecked Sendable {
    static let port = 47_089
    static let asked = AsyncStream<Void>.makeStream()
    private static let lock = NSLock()
    nonisolated(unsafe) private static var held: (() -> Void)?

    nonisolated(unsafe) private static var holdCard = false
    static func holdCardRead() { lock.withLock { holdCard = true } }
    nonisolated(unsafe) private static var cardUnavailable = false
    static func interruptCardRead() { lock.withLock { cardUnavailable = true } }

    static func answer() { lock.withLock { held }?() }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.port == port }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        var reply = #"{"version":1,"needsCount":0,"needs":[],"rows":[{"id":"secret","title":"Quiet merger","rank":2}]}"#
        let send = { [self] (status: Int) in
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(reply.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
        if request.value(forHTTPHeaderField: "Cookie") == "session=one" {
            if url.path == "/work/rows", url.query == "alert=7" {
                reply = #"{"id":7,"place":"workflow","flow":3,"card":6}"#
                return send(200)
            }
            if url.path == "/work/rows", url.query?.contains("view=") != true { return send(200) }
            if url.path == "/t/late/steps" {
                reply = #"{"version":1,"task":{"id":"late","title":"Late"},"cards":[]}"#
                return Self.hold(send)
            }
            if url.path == "/t/cart/steps" {
                reply = #"{"version":1,"task":{"id":"cart","title":"Cart","state":"running"},"cards":[],"question":{"id":9,"text":"Include tax?","recap":"","options":[]}}"#
                return send(200)
            }
            if url.path == "/t/cart/conversation" {
                if url.query == "before=previous" {
                    reply = #"{"version":1,"task":"cart","root":"cart","items":[{"kind":"answer","key":"w:7","at":"then","id":7,"text":"Yes","mine":false,"from":"person","by":"Sam"}]}"#
                    return send(200)
                }
                reply = #"""
                {"version":1,"task":"cart","root":"cart","older":"previous","items":[
                  {"kind":"question","key":"d:9","at":"now","run":2,"ask":"decision","id":9,"text":"Include tax?","state":"open"}]}
                """#
                return send(200)
            }
            if url.path == "/t/offpage/steps" {
                reply = #"{"version":1,"task":{"id":"offpage","title":"Later page","state":"queued"},"cards":[]}"#
                return send(200)
            }
            let chat = String(repeating: "a", count: 32)
            if url.path == "/engine/direct-chats/\(chat)" {
                reply = #"""
                {"version":1,"room":"direct-chat:\#(chat)","thread":{
                  "id":"\#(chat)","title":"Shop","project":"Shop","branch":"shop","provider":"claude","modelId":"opus",
                  "posture":{"summary":"Local","detail":"Local","sandboxed":false},
                  "running":false,"changedFilesCount":0,"mainDirtyFiles":[],"createdAt":"2026-12-20T12:00:00Z","updatedAt":"2026-12-20T12:00:02Z"},
                  "turns":[],"attachments":[],"ships":[],"diff":{"changedFiles":[],"diffText":"","dirty":false}}
                """#
                return send(200)
            }
            if url.path == "/flows/3" {
                if Self.lock.withLock({ defer { Self.cardUnavailable = false }; return Self.cardUnavailable }) { return send(503) }
                let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                    .appendingPathComponent("ToolrollCoreTests/Fixtures/flow-view-demo.json")
                reply = (try? String(contentsOf: fixture, encoding: .utf8)) ?? ""
                if !Self.lock.withLock({ defer { Self.holdCard = false }; return Self.holdCard }) { return send(200) }
                return Self.hold(send)
            }
        }
        guard url.query?.contains("view=queued") == true else {
            return send(url.path == "/work/rows" && request.value(forHTTPHeaderField: "Cookie") == "session=late" ? 200 : 404)
        }
        Self.hold(send)
    }

    private static func hold(_ send: @escaping (Int) -> Void) {
        Self.lock.withLock { Self.held = { send(200) } }
        Self.asked.continuation.yield()
    }
}

@MainActor
@Test("A change of account closes the queue, forgets its rows and drops the answer still on its way")
func accountChangeForgetsWork() async throws {
    URLProtocol.registerClass(QueueConsole.self)
    defer { URLProtocol.unregisterClass(QueueConsole.self) }
    let root = URL(fileURLWithPath: "/private/tmp/tr-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles")),
                               pageDraftDirectory: root.appendingPathComponent("drafts"))
    func join(_ account: String, install: String = "orders.db") async {
        await store.adoptConnectedLocalSession(.init(origin: "http://127.0.0.1:\(QueueConsole.port)", account: account, cookieHeader: "session=\(account)",
            csrf: "csrf", key: "key", epoch: "epoch", databasePath: root.appendingPathComponent(install).path), silent: true)
    }
    func fill() throws {
        store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(linked.utf8))
        store.stepCards = StepCardsResponse(task: StepTaskSummary(id: "far", title: "Far", project: nil, state: "queued"))
        store.forYouFolds.toggle(try #require(store.workRowsResponse.forYou?.groups.first))
        store.open(.queued)
    }
    func cleared() -> Bool { !store.isQueueOpen && store.forYouFolds == ForYouFolds() && store.stepCards?.task.id != "far" }

    var now = ContinuousClock.now
    store.notifier = DesktopNotifier(now: { now })
    let install = ToolrollClient.installPath(root.appendingPathComponent("orders.db").path)
    let scope = Data(SHA256.hash(data: Data("http://127.0.0.1:\(QueueConsole.port)\0one\0local\0\(install)".utf8))).base64EncodedString()
    await store.notifier.receive(["scope": scope, "alertId": 7])
    store.notifier.active = true
    await store.notifier.deliver()
    #expect(store.notifier.hasPendingTap)
    #expect(store.isAutoConnectingLocal && store.workRowsResponse.rows.isEmpty)
    await join("one")
    #expect(!store.isAutoConnectingLocal)
    #expect(store.flowDecision?.card.id == 6 && store.selectedTaskId == nil)
    store.flowDecision = nil
    await store.notifier.deliver()
    #expect(!store.notifier.hasPendingTap && store.flowDecision == nil)
    await store.notifier.receive(["scope": scope, "taskId": "offpage"])
    #expect(store.stepCards?.task.id == "offpage")
    await store.notifier.receive(["scope": scope, "taskId": "cart", "decision": "question:9"])
    #expect(store.stepCards?.question?.id == 9 && store.taskChat.loaded)
    let arrival = try #require(store.taskChat.arrival)
    #expect(arrival.settled == nil && arrival.card == "question-card")
    #expect(arrival.focus == "question-card")
    store.taskChat.consume(arrival.id)
    #expect(store.taskChat.arrival == nil)
    let cart = try #require(store.stepCards?.task)
    store.stepCards = .init(task: cart, question: .init(id: 7, text: "Shipping?"))
    await store.notifier.receive(["scope": scope, "taskId": "cart", "decision": "question:7"])
    #expect(store.taskChat.arrival?.settled == "Already answered by Sam.")
    #expect(store.taskChat.arrival?.focus == "task-receipt")
    func approval(_ key: String) -> String? {
        let card = StepCard(key: "approve", label: "Plan", state: "current", mark: "current", sentence: "Review", needsYou: true, terms: .init(key: key))
        return StepCardsResponse(task: cart, scopeDigest: "same", cards: [card]).notificationDecision
    }
    #expect(approval("old") != approval("new"))
    let firstResult = StepCardsResponse(task: cart, review: .init(run: 7, receipt: "abc", source: "none"))
    let nextResult = StepCardsResponse(task: cart, review: .init(run: 7, receipt: "def", source: "none"))
    #expect(firstResult.notificationDecision != nextResult.notificationDecision)
    func reply(_ target: String) throws -> StepCardsResponse {
        let data = Data(#"{"task":{"id":"cart","title":"Cart"},"cards":[],"recovery":{"kind":"reply","task":"cart","summary":"Reply","target":"\#(target)","run":7}}"#.utf8)
        return try JSONDecoder().decode(StepCardsResponse.self, from: data)
    }
    let firstReply = try reply("1"), secondReply = try reply("2")
    #expect(firstReply.notificationDecision != secondReply.notificationDecision)
    #expect(store.stepCards?.question?.id == 9 && store.taskChat.arrival?.card == "question-card")
    store.stepCards = secondReply
    let row = try #require(store.selectedRow)
    #expect(store.taskDecision(row) == "task-recovery")
    store.stepCards = StepCardsResponse(task: cart, retry: .init(run: 7, digest: "retry"))
    #expect(store.taskDecision(row) == "task-recovery")
    await store.notifier.receive(["scope": scope, "taskId": "missing"])
    #expect(store.selectedTaskId == nil)
    let chat = String(repeating: "a", count: 32)
    await store.notifier.receive(["scope": scope, "chatThreadId": chat])
    #expect(store.selectedChatThreadId == chat && store.chatThreads.contains { $0.id == chat })
    await store.notifier.receive(["scope": scope, "chatThreadId": String(repeating: "b", count: 32)])
    #expect(store.selectedChatThreadId == nil)
    let alert: [AnyHashable: Any] = ["scope": store.bannerScope, "alertId": 7]
    store.notifier.active = false
    await store.notifier.receive(alert)
    await store.notifier.receive(["scope": scope, "requests": true])
    store.notifier.active = true
    await store.notifier.deliver()
    #expect(store.flowDecision == nil && !store.notifier.hasPendingTap)
    var asked = QueueConsole.asked.stream.makeAsyncIterator()
    let lateTap = Task { await store.notifier.receive(["scope": scope, "taskId": "late"]) }
    _ = await asked.next()
    await store.selectTask("cart")
    QueueConsole.answer()
    await lateTap.value
    #expect(!store.notifier.hasPendingTap && store.selectedTaskId == "cart")
    QueueConsole.holdCardRead()
    let earlierTap = Task { await store.notifier.receive(alert) }
    _ = await asked.next()
    await store.notifier.receive(["scope": scope, "taskId": "offpage"])
    QueueConsole.answer()
    await earlierTap.value
    #expect(store.flowDecision == nil && store.selectedTaskId == "offpage")
    QueueConsole.interruptCardRead()
    await store.notifier.receive(alert)
    #expect(store.notifier.hasPendingTap)
    now += .seconds(30)
    await store.notifier.deliver()
    #expect(store.flowDecision == nil && !store.notifier.hasPendingTap)
    QueueConsole.interruptCardRead()
    await store.notifier.receive(alert)
    store.openWorkHome()
    #expect(!store.notifier.hasPendingTap)
    QueueConsole.interruptCardRead()
    await store.notifier.receive(alert)
    store.notifier.active = false
    #expect(!store.notifier.hasPendingTap)
    await store.notifier.receive(alert)
    #expect(store.notifier.hasPendingTap && store.flowDecision == nil)
    QueueConsole.interruptCardRead()
    store.notifier.active = true
    await store.notifier.deliver()
    #expect(store.notifier.hasPendingTap && store.flowDecision == nil)
    await store.start()
    #expect(store.selectedTaskId == nil && !store.notifier.hasPendingTap)
    #expect(store.flowDecision?.flow.id == 3 && store.flowDecision?.card.id == 6)
    store.flowDecision = nil
    try fill()
    await store.selectTask("broken")
    await store.selectTask("far")
    #expect(store.isQueueOpen && store.canGoBack && !store.isOpeningTask)
    let queue = QueuedTasks()
    let loading = Task { await queue.load(from: store) }
    _ = await asked.next()

    await join("two")
    #expect(DesktopNotifier.Selection(alert, scope: store.bannerScope) == .home)
    #expect(cleared() && !store.canGoBack && store.workRowsResponse.rows.isEmpty && store.workRowsResponse.forYou == nil)
    QueueConsole.answer()
    await loading.value
    #expect(queue.rows.isEmpty)

    let earlier = ToolrollClient(localSession: .init(origin: "http://127.0.0.1:\(QueueConsole.port)", account: "late", cookieHeader: "session=late",
        csrf: "csrf", key: "key", epoch: "epoch", databasePath: root.path))
    #expect(try await earlier.fetchWorkRows().rows.map(\.id) == ["secret"])
    #expect(await store.rowsInOrder(earlier) == nil)

    try fill()
    await join("two")
    #expect(cleared() && !store.workRowsResponse.rows.isEmpty)

    try fill()
    let previous = store.bannerScope
    await join("two", install: "other/orders.db")
    #expect(store.bannerScope != previous)
    #expect(DesktopNotifier.Selection(["scope": previous, "alertId": 7], scope: store.bannerScope) == .home)
    #expect(cleared() && store.workRowsResponse.rows.isEmpty)

    try fill()
    await store.savePairedProfile(ConnectionProfile(name: "pair", origin: "http://127.0.0.1:\(QueueConsole.port)", account: "three", token: "t", label: "Pair", isDemo: false))
    #expect(store.activeProfile.account == "three" && cleared() && store.workRowsResponse.rows.isEmpty)
    let known = ConnectionProfile(name: "known", origin: "http://127.0.0.1:\(QueueConsole.port)", account: "three", token: "t", workspaceId: "w1", label: "Known", isDemo: false)
    for (id, kept) in [("w1", false), ("w1", true), ("w2", false)] {
        try fill()
        var next = known
        next.workspaceId = id
        let before = store.bannerScope
        await store.savePairedProfile(next)
        #expect((store.bannerScope == before) == kept)
        #expect(cleared() && store.workRowsResponse.rows.isEmpty == !kept)
    }

    try fill()
    store.notifier.active = false
    await store.notifier.receive(["scope": store.bannerScope, "alertId": 7])
    await store.switchProfile(name: "demo")
    #expect(!store.notifier.hasPendingTap)
    #expect(cleared() && !store.workRowsResponse.rows.contains { $0.id == "broken" } && !store.workRowsResponse.rows.isEmpty)
}

@MainActor
@Test("Back returns to a linked task past this window's rows")
func backToLinkedTask() async throws {
    let store = try store()
    await store.selectTask("past-one")
    await store.selectTask("past-two")
    await store.goBack()
    store.stepCards = StepCardsResponse(task: StepTaskSummary(id: "past-one", title: "Past one", project: nil, state: "queued"))
    #expect(store.selectedTaskId == "past-one" && store.selectedRow?.title == "Past one")
}

@MainActor
@Test("The bell and the menu bar list what their number counts, whatever the sidebar shows")
func numbersMatchLists() throws {
    let store = try store()
    for (search, project) in [("nothing like this", nil), ("", "shop")] as [(String, String?)] {
        store.sidebarSearch = search
        store.selectedProject = project
        #expect(store.waitingEverywhere.map(\.id) == ["broken", "next-plan", "alone", "other-failure"])
        #expect(store.waitingEverywhere.count == store.needsCount && store.notificationBellBadgeCount == store.needsCount)
    }
    store.workRowsResponse = WorkRowsResponse(version: 1, projectName: "All projects", needsCount: 1, rows: [WorkRow(id: "alone", title: "Alone", status: .needs, word: "Needs you")])
    store.sidebarSearch = "nothing like this"
    #expect(store.waitingEverywhere.map(\.id) == ["alone"] && store.notificationBellBadgeCount == 1)
    let failed = WorkRow(id: "broken", title: "Broken", status: .failed, word: "Failed")
    store.workRowsResponse = WorkRowsResponse(needsCount: 1, rows: [failed])
    #expect(store.waitingEverywhere.map(\.id) == ["broken"] && store.notificationBellBadgeCount == 1)
    store.sidebarSearch = ""
    store.selectedProject = nil
    let accepted = WorkRow(id: "accepted", title: "Accepted", status: .finished, word: "Complete", rank: 3, check: .failed, seen: true)
    let queued = WorkRow(id: "next", title: "Next", status: .queued, word: "Waiting", rank: 2, seen: false)
    let running = WorkRow(id: "active", title: "Active", status: .running, word: "Working", rank: 1, seen: false)
    let fresh = WorkRow(id: "result", title: "Result", status: .finished, word: "Complete", rank: 3, seen: false)
    store.workRowsResponse = WorkRowsResponse(needsCount: 1, rows: [failed, accepted, queued, running, fresh])
    #expect(store.needsRows.map(\.id) == ["broken"])
    #expect(store.waitingEverywhere == store.needsRows)
    #expect(store.settledRows.map(\.id) == ["accepted", "result"])
    #expect(store.workRowsResponse.rows.filter(\.isUnread) == [fresh])
    #expect(store.notificationBellBadgeCount == 1)
    store.workRowsResponse.alertBadge = 0
    #expect(store.needsCount == 1 && store.notificationBellBadgeCount == 0)
    let original = store.notificationPreferences
    defer { store.notificationPreferences = original }
    store.notificationPreferences = .default
    for seen in [false, true] {
        let question = WorkRow(id: "receipts", title: "Receipts", status: .needs, word: "Answer", seen: seen)
        let badge = seen ? 0 : 1
        store.workRowsResponse = WorkRowsResponse(needsCount: 1, rows: [question])
        store.workRowsResponse.alertBadge = badge
        #expect(store.needsRows == [question] && store.needsRows.first?.isUnread == !seen)
        #expect(store.notificationBellBadgeCount == badge && store.dockBadgeCount(for: store.needsRows) == badge)
    }
}

@MainActor
@Test("An older read leaves a new chat alert in the bell and Dock")
func readCutoff() throws {
    let store = try store()
    let original = store.notificationPreferences
    defer { store.notificationPreferences = original }
    store.notificationPreferences = .default
    store.notificationPreferences.done.systemNotification = false
    store.workRowsResponse = WorkRowsResponse()
    let thread = AgentChatThread(id: "test", title: "Plan", projectName: "shop", provider: .claude)
    store.recordDirectChatCompletion(thread: thread, visible: true)
    #expect(store.notificationBellBadgeCount == 0)
    store.recordDirectChatCompletion(thread: thread, visible: false)
    let arrived = try #require(store.chats.directChatAlerts.first?.timestamp)
    store.quietDirectChats([thread.id], before: arrived.addingTimeInterval(-1))
    #expect(store.notificationBellBadgeCount == 1 && store.dockBadgeCount(for: []) == 1)
    store.quietDirectChats([thread.id], before: arrived)
    #expect(store.notificationBellBadgeCount == 0 && store.dockBadgeCount(for: []) == 0)
}
