import Foundation
import Testing
@testable import ToolrollApp
@testable import ToolrollCore

private final class PlanConsole: URLProtocol, @unchecked Sendable {
    struct State {
        var digest = "one", stale = false, passwordRequired = false, emptyTerms = false
        var run = 7, receipt = "first", read = "ready", blockers: [String] = []
        var mergeRun: Int?
        var canMerge = true, reviewing = true, failedChecks = false
        var pullState = "waiting"
        var errors: [Int] = []
        var tailReads = 0, tailError = false, noRoute = false, revoked = false
        var conversations = 0
        var fillAfterReset = false
        var overflow = false
        var notes: [String] = [], refuseNote = false, holdReview = false
        var approved: [String] = [], attempts: [String] = [], completions: [String] = []
        var remote: [String] = []
        var revisions: [String] = []
        var conversationStatus = 200
        var late: (() -> Void)?
    }
    static let slow = AsyncStream<Void>.makeStream()
    static let port = 47_088
    private static let lock = NSLock()
    nonisolated(unsafe) private static var state = State()

    static func with<T>(_ body: (inout State) -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return body(&state)
    }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.port == port }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let parts = request.url!.path.split(separator: "/").map(String.init)
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var bytes = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&bytes, maxLength: bytes.count)
                guard count > 0 else { break }
                data.append(bytes, count: count)
            }
        }
        let body = String(decoding: data, as: UTF8.self)
        let (status, reply): (Int, [String: Any]) = Self.with { state in
            if parts == ["api", "cli"], let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let argv = json["argv"] as? [String] {
                if argv.starts(with: ["task", "steer"]) { return (403, ["error": "Token required."]) }
                if argv.starts(with: ["task", "complete"]) { state.remote = argv }
                return (200, ["exitCode": 0, "stdout": "Saved.", "stderr": ""])
            }
            if parts == ["r", "7", "comment"] {
                state.revisions.append(body)
                if state.refuseNote { return (400, ["outcome": "refused", "words": "Revision refused."]) }
                return (200, ["outcome": "done", "words": "Revision filed."])
            }
            if parts == ["agents", "live", "run", "8"], request.url?.query?.contains("cursor=") == true {
                state.tailReads += 1
                if state.tailError { return (503, [:]) }
                if state.overflow {
                    state.overflow = false
                    let lines = Array(repeating: ["k": "say", "t": ["Line"]] as [String: Any], count: 200)
                    return (200, ["live": true, "window": ["ok": true, "cursor": "more", "more": true, "records": lines]])
                }
            }
            if parts == ["agents", "live", "run", "8"], request.url?.query == "file=main&cursor=end" {
                return (200, ["live": true, "window": ["ok": true, "cursor": "end", "records": []]])
            }
            if parts == ["agents", "live", "run", "8"], request.url?.query == "file=main&cursor=begin" {
                return (200, ["live": true, "window": ["ok": true, "cursor": "end", "records": [["k": "say", "t": ["Checking tax."]]]]])
            }
            if parts == ["t", "working", "conversation"] {
                state.conversations += 1
                if state.revoked { return (404, ["error": "task"]) }
                if state.noRoute { return (404, [:]) }
                return (200, ["version": 1, "task": "working", "root": "working", "items": [], "live": ["run": 8, "cursor": "begin"]])
            }
            if parts == ["t", "working", "steps"] {
                return (200, ["version": 1, "task": ["id": "working-v2", "root": "working", "title": "Total"], "cards": [], "live_run": 8])
            }
            if parts == ["t", "plan", "conversation"] {
                if !state.errors.isEmpty { return (state.errors.removeFirst(), [:]) }
                if state.fillAfterReset && request.url?.query == nil {
                    return (200, ["version": 1, "task": "plan", "root": "plan", "items": [], "older": "start",
                                  "live": ["run": 8, "cursor": "begin"]])
                }
                if state.conversationStatus != 200 {
                    defer { state.conversationStatus = 200 }
                    return (state.conversationStatus, [:])
                }
                var page: [String: Any] = ["version": 1, "task": "plan", "root": "plan"]
                switch request.url?.query {
                case "before=start":
                    page["items"] = [["kind": "request", "key": "a", "at": "same", "text": "Include shipping", "mine": true, "from": "sent"]]
                case "before=empty":
                    page["items"] = []
                    page["older"] = "start"
                default:
                    page["items"] = [["kind": "agent", "key": "b", "at": "same", "text": "I checked the cart.", "run": 7],
                                     ["kind": "agent", "key": "c", "at": "same", "text": "Shipping is separate.", "run": 7]]
                    page["older"] = "empty"
                }
                return (200, page)
            }
            guard parts.count == 3, parts[0] == "t" else { return (404, ["outcome": "refused", "words": "Not found."]) }
            if parts == ["t", "middle", "steps"] { return (200, Self.waitingPlan("root")) }
            if ["slow", "plan", "root"].contains(parts[1]), parts[2] == "steps" { return (200, Self.waitingPlan(parts[1])) }
            if parts[2] == "steer" {
                guard !state.refuseNote, parts[1] != "root" else { return (400, ["outcome": "refused", "words": "Note refused."]) }
                state.notes.append(parts[1] + ":" + body)
                if parts[1] == "plan" { state.digest = "edited" }
                if parts[1] == "working-v2" { return (200, ["outcome": "done", "words": "Sent."]) }
                return (303, [:])
            }
            if parts == ["t", "result", "steps"] {
                var reply: [String: Any] = ["version": 1, "task": ["id": "result", "title": "Total"], "cards": [],
                              "review": ["run": state.run, "receipt": state.receipt, "source": "none",
                                         "accept": ["blockers": state.blockers]]]
                if !state.reviewing { reply["review"] = nil }
                if state.failedChecks { reply["check"] = "failed" }
                if let run = state.mergeRun {
                    reply["finish"] = ["step": "merge", "canAct": true, "canMerge": state.canMerge, "state": state.pullState, "run": run, "pr": 42, "detail": "Check the build."] as [String: Any]
                }
                return (200, reply)
            }
            if parts == ["t", "result", "result"] {
                if state.read == "failed" { return (503, [:]) }
                if state.read == "report" {
                    return (200, ["version": 1, "task": "result", "deliverable": "report", "run": state.run,
                                  "report": ["ok": true, "summary": "Shipping is included."], "screenshots": []])
                }
                return (200, ["version": 1, "task": "result", "deliverable": "code", "run": state.read == "old" ? 6 : state.run,
                              "summary": state.read == "empty" ? " " : "Totals now include shipping.", "screenshots": []])
            }
            if parts == ["t", "result", "diff"] {
                if ["no diff", "report"].contains(state.read) { return (503, [:]) }
                return (200, ["version": 1, "task": "result", "run": state.read == "old diff" ? 6 : state.run, "files": []])
            }
            if parts == ["t", "result", "complete"] {
                state.completions.append(body)
                return (200, ["outcome": "done", "words": "Marked complete."])
            }
            if parts[2] == "approval" {
                let terms = state.emptyTerms ? [] : [["label": "Goal", "words": "Include shipping in totals."]]
                var card: [String: Any] = ["version": 1, "task": parts[1] == "root" ? "revision" : parts[1],
                                           "digest": state.digest, "nonce": "n", "terms": terms]
                if parts[1] == "b" {
                    card["reading"] = ["document": "abc", "milestones": [], "risks": [], "protectedPaths": [], "changes": [], "checks": []] as [String: Any]
                }
                if parts[1] == "root" { card["problem"] = "Enter your password to approve." }
                return (200, card)
            }
            guard parts[2] == "approve" else { return (404, ["outcome": "refused", "words": "Not found."]) }
            state.attempts.append(body)
            if state.passwordRequired {
                state.passwordRequired = false
                return (400, ["outcome": "refused", "words": "Enter your password again."])
            }
            if state.stale {
                state.stale = false
                state.digest = "two"
                return (409, ["outcome": "refused", "words": "That approval is stale."])
            }
            state.approved.append(parts[1] + ":" + state.digest)
            return (200, ["outcome": "approved", "words": "Approved."])
        }
        let paused = parts == ["agents", "live", "run", "7"] && request.url?.query == "file=main" && Self.with { $0.holdReview }
        guard parts != ["t", "slow", "approval"], !paused else {
            let finish = FinishLate(owner: self)
            Self.with { $0.late = { finish.owner.send(status, reply) } }
            Self.slow.continuation.yield(())
            return
        }
        send(status, reply)
    }

    private struct FinishLate: @unchecked Sendable { let owner: PlanConsole }

    private static func waitingPlan(_ task: String) -> [String: Any] {
        ["version": 1, "task": ["id": task == "root" ? "revision" : task, "root": task, "title": "Total", "state": "queued"],
         "cards": [["key": "approve", "label": "Approve", "state": "now", "mark": "hand", "sentence": "Waiting for you",
                    "needsYou": true, "inChain": true, "runs": [], "terms": ["digest": "one", "rows": []]]]]
    }

    private func send(_ status: Int, _ reply: [String: Any]) {
        let headers = status == 303 ? ["Location": "/t/" + request.url!.deletingLastPathComponent().lastPathComponent] : ["Content-Type": "application/json"]
        let answer = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers)!
        client?.urlProtocol(self, didReceive: answer, cacheStoragePolicy: .notAllowed)
        if status != 303 { client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: reply)) }
        client?.urlProtocolDidFinishLoading(self)
    }
}

@Test("The Mac approves only the plan it shows, for the task that was pressed")
@MainActor
func approvesOnlyThePlanOnScreen() async throws {
    URLProtocol.registerClass(PlanConsole.self)
    defer { URLProtocol.unregisterClass(PlanConsole.self) }
    let root = URL(fileURLWithPath: "/private/tmp/tr-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles")),
                               pageDraftDirectory: root.appendingPathComponent("drafts"))
    await store.adoptConnectedLocalSession(.init(origin: "http://127.0.0.1:\(PlanConsole.port)", account: "fixture",
        cookieHeader: "session=one", csrf: "csrf", key: "key", epoch: "epoch",
        databasePath: root.appendingPathComponent("orders.db").path), silent: true)
    func approved() -> [String] { PlanConsole.with { $0.approved } }

    let middle = LeadChatCard(id: 23, kind: "control", label: "Total", state: "pending",
                              links: [.init(label: "Total", href: "/t/middle?run=5", task: "middle")],
                              taskHeadline: "Needs you", taskNeed: .init(sentence: "Review the plan.", action: "Review plan", destination: "approve-scope"))
    await store.openLeadTask(try #require(middle.taskMention), active: true)
    #expect(store.selectedTaskId == "revision")
    #expect(store.selectedRow?.id == "revision")
    #expect(store.approvalCard?.task == "revision")
    #expect(store.leadRecord == nil)
    #expect(approved().isEmpty)

    await store.selectTask("a")
    try #require(store.selectedTaskId == "a" && store.approvalCard == nil)
    await store.reviewSelectedPlan(task: "a")
    #expect(approved().isEmpty)
    #expect(store.approvalCard?.task == "a")

    PlanConsole.with { $0.stale = true }
    let first = ShownPlan(root: "a", card: try #require(store.approvalCard), client: store.client)
    await store.approveSelectedTask(first, password: "typed")
    #expect(approved().isEmpty)
    #expect(store.approvalCard?.digest == "two")
    #expect(store.notice?.message == WorkbenchStore.planChangedWords)

    let other = ShownPlan(root: "a", card: try #require(store.approvalCard), client: store.client)
    await store.selectTask("b")
    #expect(store.approvalCard == nil)
    await store.approveSelectedTask(other, password: "typed")
    #expect(approved().isEmpty)
    #expect(store.approvalCard == nil)

    await store.reviewSelectedPlan(task: "b")
    #expect(approved().isEmpty)
    let second = ShownPlan(root: "b", card: try #require(store.approvalCard), client: store.client)
    PlanConsole.with { $0.stale = true }
    await store.approveSelectedTask(second, password: "typed")
    #expect(approved() == ["b:two"])
    #expect(PlanConsole.with { $0.attempts.last?.contains("digest=two") == true })

    let opening = Task { await store.selectTask("slow") }
    var events = PlanConsole.slow.stream.makeAsyncIterator()
    _ = await events.next()
    await store.selectTask("a")
    PlanConsole.with { $0.late }?()
    await opening.value
    #expect(store.selectedTaskId == "a")
    #expect(store.approvalCard == nil)

    store.isSetupOpen = false
    try await macCardDecisionJourney(store)
    await store.selectTask("plan")
    store.toggleInspector(tab: .terminal)
    await store.selectTask("result")
    #expect(store.drawerTaskId == "result" && !store.taskChat.loaded)
    await store.selectTask("plan")
    PlanConsole.with { $0.conversationStatus = 404 }
    await store.readOlderChat()
    #expect(!store.taskChat.loaded && store.taskChat.chat.items.isEmpty)
    let savedKey = store.draftHistoryKey("task:working")
    defer { UserDefaults.standard.removeObject(forKey: savedKey) }
    var persisted = ComposerDraft()
    persisted.restoreHistory(key: savedKey)
    persisted.text = "Unsent on the previous attempt."
    PlanConsole.with { $0.noRoute = true }
    await store.selectTask("working")
    let reads = PlanConsole.with { $0.conversations }
    await store.followTaskChat(run: 8)?.value
    #expect(store.selectedTaskId == "working" && PlanConsole.with { $0.conversations } == reads)
    let running = try #require(store.stepCards)
    #expect(!store.taskChat.loaded && running.liveRun == 8)
    let saved = store.chats.taskSteerDrafts["working"]
    let restored = store.chats.restoredSteer.contains("working")
    store.stepCards = StepCardsResponse(task: running.task)
    store.chats.taskSteerDrafts["working"] = ComposerDraft(text: "Check edge cases")
    store.chats.restoredSteer.remove("working")
    store.bindSteerDraft("working", to: nil)
    try checkTaskComposerWithoutChat(store)
    store.stepCards = running
    #expect(!store.canSubmitSteer("working", expectedRun: 8))
    #expect(store.submitSteerDraft(taskId: "working", expectedRun: nil) == nil)
    #expect(store.submitSteerDraft(taskId: "working", expectedRun: 8) == nil)
    store.quoteForSteering("Tax", taskId: "working")
    #expect(store.chats.taskSteerDrafts["working"]?.text == "Check edge cases\n\nTax")
    #expect(!store.canSubmitSteer("working", expectedRun: 8))
    store.useSteerDraft("working", for: 8)
    #expect(store.canSubmitSteer("working", expectedRun: 8))
    store.chats.taskSteerDrafts["working"] = ComposerDraft()
    store.bindSteerDraft("working", to: nil)
    store.quoteForSteering("Tax", taskId: "working")
    #expect(store.chats.taskSteerRuns["working"] == 8 && store.canSubmitSteer("working", expectedRun: 8))
    let priorNotes = PlanConsole.with { $0.notes }
    let pending = try #require(store.submitSteerDraft(taskId: "working", expectedRun: 8))
    store.stepCards = StepCardsResponse(task: running.task, liveRun: 9)
    await pending.value
    #expect(PlanConsole.with { $0.notes } == priorNotes)
    #expect(store.chats.taskSteerDrafts["working"]?.text == "Tax")
    store.stepCards = running
    await store.submitSteerDraft(taskId: "working", expectedRun: 8)?.value
    #expect(PlanConsole.with { $0.notes.last?.hasPrefix("working-v2:csrf=csrf&note=Tax&return=task&run=8&key=") == true })
    store.chats.taskSteerDrafts["working"] = saved
    if restored { store.chats.restoredSteer.insert("working") }
    PlanConsole.with { $0.noRoute = false; $0.revoked = true }
    await store.selectTask("working", fresh: true)
    #expect(store.selectedTaskId == nil && store.stepCards == nil)
    PlanConsole.with { $0.revoked = false }
    await store.selectTask("working")
    #expect(store.chats.taskSteerDrafts["working"]?.text == persisted.text)
    store.bindSteerDraft("working", to: 8)
    #expect(store.chats.taskSteerRuns["working"] == nil)
    #expect(store.submitSteerDraft(taskId: "working", expectedRun: 8) == nil)
    store.chats.taskSteerDrafts["working"]?.text = ""
    store.bindSteerDraft("working", to: nil)
    await store.followTaskChat(run: 8)?.value
    #expect(store.chatMessageRun == 8 && store.taskChat.chat.tail.first?.text == ["Checking tax."])
    let runningChat = store.taskChat
    let beforeFailure = PlanConsole.with { $0.tailError = true; return $0.conversations }
    await store.followTaskChat(run: 8)?.value
    #expect(runningChat.retry != nil && PlanConsole.with { $0.conversations } == beforeFailure)
    PlanConsole.with { $0.tailError = false }
    await store.refreshTaskChat()?.value
    await runningChat.tailTask?.value
    PlanConsole.with { $0.overflow = true }
    await store.followTaskChat(run: 8)?.value
    await runningChat.pageTask?.value
    await runningChat.tailTask?.value
    #expect(runningChat.chat.tail.first?.text == ["Checking tax."])
    runningChat.following = false
    runningChat.newest = runningChat.chat
    let prior = PlanConsole.with { $0.tailReads }
    store.setChatFollowing(true)
    await runningChat.pageTask?.value
    await runningChat.tailTask?.value
    #expect(runningChat.newest == nil && PlanConsole.with { $0.tailReads } > prior)
    store.chats.taskSteerDrafts["working"] = ComposerDraft(text: "Please include shipping.")
    store.bindSteerDraft("working", to: 7)
    #expect(store.submitSteerDraft(taskId: "working", expectedRun: 8) == nil)
    #expect(store.chats.taskSteerDrafts["working"]?.text == "Please include shipping.")
    var failed = try #require(store.chats.taskSteerDrafts["working"])
    let submission = failed.begin(run: 7)
    let earlier = try #require(submission)
    failed.finish(earlier, .failed("Try again."))
    store.chats.taskSteerDrafts["working"] = failed
    store.useSteerDraft("working", for: 8)
    await store.submitSteerDraft(taskId: "working", expectedRun: 8)?.value
    #expect(store.chats.taskSteerDrafts["working"]?.isEmpty == true && store.chats.taskSteerRuns["working"] == nil)
    #expect(PlanConsole.with { $0.notes.last?.contains("note=Please%20include%20shipping.&return=task&run=8&key=") == true })
    #expect(PlanConsole.with { $0.notes.last?.hasPrefix("working-v2:") == true })
    let endedKey = store.draftHistoryKey("task:plan")
    defer { UserDefaults.standard.removeObject(forKey: endedKey) }
    var ended = ComposerDraft()
    ended.restoreHistory(key: endedKey)
    ended.text = "Still here after the run."
    store.chats.taskSteerDrafts["plan"] = nil
    await store.selectTask("plan")
    #expect(store.chatMessageRun == nil && store.chats.taskSteerDrafts["plan"]?.text == ended.text)
    PlanConsole.with { $0.conversationStatus = 401 }
    await store.readOlderChat()
    #expect(store.selectedTaskId == nil && !store.taskChat.loaded)
    try await savedConfirmation(root)
}

@MainActor
private func checkTaskComposerWithoutChat(_ store: WorkbenchStore) throws {
    let local = store.isLocalSession
    let original = store.stepCards
    let rows = store.workRowsResponse
    let overview = store.taskOverview
    defer {
        store.isLocalSession = local
        store.stepCards = original
        store.workRowsResponse = rows
        store.taskOverview = overview
    }
    try #require(!store.taskChat.loaded && store.selectedTaskId == "working")
    for session in [true, false] {
        store.isLocalSession = session
        store.taskOverview = nil
        let row = WorkRow(id: "working", title: "Total", status: .needs, word: "Review")
        store.workRowsResponse = WorkRowsResponse(rows: [row])
        for state in ["done", "cancelled", "queued", "failed"] {
            let task = StepTaskSummary(id: "working-v2", root: row.id, title: row.title, project: nil, state: state)
            store.stepCards = StepCardsResponse(task: task)
            let allowed = state == "queued" || state == "failed"
            #expect(store.hasTaskComposer == allowed)
            #expect(store.canSubmitSteer(row.id, expectedRun: nil) == allowed)
            if !allowed { #expect(store.submitSteerDraft(taskId: row.id) == nil) }
            #expect(store.chats.taskSteerDrafts[row.id]?.text == "Check edge cases")
        }
        store.stepCards = nil
        store.workRowsResponse = WorkRowsResponse(rows: [WorkRow(id: row.id, title: row.title, status: .needs, word: "Ready", group: "review")])
        #expect(!store.hasTaskComposer && !store.canSubmitSteer(row.id, expectedRun: nil))
        store.workRowsResponse = WorkRowsResponse(rows: [row])
        store.taskOverview = TaskOverviewResponse(taskId: row.id, title: row.title, state: "done")
        #expect(!store.hasTaskComposer && !store.canSubmitSteer(row.id, expectedRun: nil))
        store.taskOverview = nil
        store.workRowsResponse = WorkRowsResponse(rows: [WorkRow(id: row.id, title: row.title, status: .finished, word: "Complete")])
        #expect(!store.hasTaskComposer && !store.canSubmitSteer(row.id, expectedRun: nil))
    }
}

@MainActor
private func revisionDecisions(_ store: WorkbenchStore) throws {
    let original = store.stepCards
    defer { store.stepCards = original }
    let phases: [(String, String?)] = [("approval", "approval-card"), ("running", nil), ("failed", "recovery-card"),
                                      ("stopped", "recovery-card"), ("held", "held-card"), ("review", "review-card")]
    for (phase, target) in phases {
        let row = WorkRow(id: "result", title: "Total", status: phase == "running" ? .running : .needs,
                          word: phase, group: phase == "review" ? "review" : "")
        let state = phase == "review" ? "done" : phase == "running" || phase == "failed" ? phase : "queued"
        let task = ["id": "result-v2", "root": "result", "title": "Total", "state": state]
        var reply: [String: Any] = ["version": 1, "task": task, "cards": []]
        switch phase {
        case "running": reply["live_run"] = 7
        case "failed": reply["failure"] = ["line": "Build failed"]
        case "stopped": reply["plan_stopped"] = ["incident": 1, "line": "Plan stopped", "kind": "plan"] as [String: Any]
        case "held": reply["held"] = ["id": 1, "reason": "Wait"] as [String: Any]
        case "review": reply["review"] = ["run": 7, "receipt": "first", "source": "none", "accept": ["blockers": []]] as [String: Any]
        default: break
        }
        for state in ["failing", "closed", "merged", "running", "waiting", "ready"] {
            reply["finish"] = ["step": "merge", "canAct": true, "canMerge": state == "ready", "state": state,
                               "run": 6, "pr": 42, "label": "Old pull request"] as [String: Any]
            let steps = try JSONDecoder().decode(StepCardsResponse.self, from: JSONSerialization.data(withJSONObject: reply))
            store.stepCards = steps
            #expect(steps.finish?.run == 6)
            #expect(store.taskDecision(row) == target)
            #expect(MergeConfirmation(steps: steps, session: 1) == nil)
            #expect(store.taskAttention(row).merge == nil)
            #expect(store.mergeConfirmation(for: row) == nil)
            #expect(MergeConfirmation(steps: steps, session: 1, row: row) == nil)
            if phase == "review" {
                let shown = try #require(store.shownResult(for: row.id))
                #expect(shown.task == "result-v2" && shown.run == 7)
                #expect(store.resultDecision(for: row) == .accept(shown))
                #expect(store.overlayAction(for: row) == .accept(shown))
            } else {
                #expect(store.resultDecision(for: row) == .unavailable)
            }
        }
    }
}

@MainActor
private func macCardDecisionJourney(_ store: WorkbenchStore) async throws {
    func plan() throws -> ShownPlan {
        ShownPlan(root: "plan", card: try #require(store.approvalCard), client: store.client)
    }
    let row = WorkRow(id: "plan", title: "Total", status: .needs, word: "Plan ready",
                      need: NeedRow(id: "plan", ask: "approve"))
    let attempts = PlanConsole.with { $0.attempts }
    let deck = store.decideController
    deck.applyDeck(DemoFixtures.decideDeck)
    let card = try #require(deck.currentCard)
    let choice = try #require(card.mainChoice)
    var opened: String?
    deck.onOpenCard = { opened = $0.taskId }
    _ = deck.triggerSwipe(.right, autoFlush: false)
    #expect(opened == card.taskId && deck.pendingCommits.isEmpty)
    let client = try #require(store.client)
    PlanConsole.with { $0.digest = choice.digest ?? "one" }
    let direct = try await client.executeDecideChoice(card: card, choice: choice)
    #expect(!direct.ok && direct.needsCardOpen)

    store.approvalSecuritySettings = .init(requireConfirmation: false)
    #expect(store.overlayAction(for: row) == .reviewPlan)
    await store.reviewFromCard(row.id)
    let chat = store.taskChat
    #expect(chat.chat.rows().map(\.id) == ["b", "c"])
    PlanConsole.with { $0.conversationStatus = 400 }
    await store.readOlderChat()
    #expect(chat.chat.older == "empty")
    PlanConsole.with { $0.errors = [400, 503] }
    await store.readOlderChat()
    #expect(chat.chat.rows().map(\.id) == ["b", "c"] && chat.problem != nil)
    #expect(chat.resetNeeded)
    PlanConsole.with { $0.fillAfterReset = true }
    await store.refreshTaskChat()?.value
    await chat.tailTask?.value
    #expect(chat.chat.rows().first?.id == "a" && chat.chat.tail.first?.text == ["Checking tax."])
    #expect(!chat.resetNeeded)
    PlanConsole.with { $0.fillAfterReset = false }
    await store.refreshTaskChat()?.value
    await store.readOlderChat()
    #expect(chat.chat.rows().map(\.id) == ["a", "b", "c"])
    #expect(store.visibleInspectorTabs == [.terminal, .diff])
    store.toggleInspector(tab: .terminal)
    #expect(store.inspectorTab == .terminal && store.drawerTaskId == nil)
    store.toggleInspector(tab: .diff)
    #expect(store.inspectorTab == .diff && chat === store.taskChat)
    for tab in [InspectorTab.lead, .artifact, .session] {
        store.inspectorTab = tab
        #expect(store.visibleInspectorTabs == [.terminal, .diff, tab])
    }
    let home = store.workDraftText
    store.askTaskLead(row)
    #expect(store.chats.leadTab.text.contains("/t/plan") && store.workDraftText == home)
    store.chats.leadTab.text = "Check shipping."
    store.askTaskLead(row)
    #expect(store.chats.leadTab.text == "Check shipping." && store.taskChat === chat)
    store.askTaskLead(row, quote: "line 1")
    let quoted = store.chats.leadTab.text
    #expect(quoted.contains("(/t/plan)") && quoted.hasSuffix("line 1"))
    let lead = store.chats.leadTab.begin()
    let sending = try #require(lead)
    store.askTaskLead(row, quote: "line 2")
    #expect(store.chats.leadTab.text == quoted)
    store.chats.leadTab.finish(sending, .sent)
    store.chats.leadTab.text = "About \(row.title) (/t/plan) — first\n\nAbout Another (/t/other)\nsecond"
    store.askTaskLead(row, quote: "line 3")
    #expect(store.chats.leadTab.text.hasSuffix("(/t/plan)\nline 3"))
    store.inspectorTab = .diff
    #expect(store.chatMessageRun == nil)

    let original = try plan()
    #expect(original.card.terms.first?.words == "Include shipping in totals.")
    #expect(PlanConsole.with { $0.attempts } == attempts)

    let edited = await store.requestApprovalFromCard(original, note: "Include tax too.")
    #expect(edited.noteSent && edited.prompt == nil)
    #expect(store.approvalCard?.digest == "edited")
    #expect(store.notice?.message == WorkbenchStore.planChangedWords)
    #expect(PlanConsole.with { $0.attempts } == attempts)

    store.approvalSecuritySettings = .init(requireConfirmation: true)
    let pressed = try plan()
    let challenge = await store.requestApprovalFromCard(pressed)
    try #require(challenge.prompt != nil)
    PlanConsole.with { $0.digest = "new" }
    await store.loadSelectedTaskDetails(taskId: row.id)
    await store.approveSelectedTask(pressed, password: "typed")
    #expect(store.notice?.message == WorkbenchStore.planChangedWords)
    #expect(PlanConsole.with { $0.attempts } == attempts)

    let retry = try plan()
    PlanConsole.with { $0.passwordRequired = true }
    let refusal = await store.approveSelectedTask(retry, password: "typed")
    #expect(refusal == "Enter your password again.")
    PlanConsole.with { $0.digest = "latest" }
    await store.loadSelectedTaskDetails(taskId: row.id)
    await store.approveSelectedTask(retry, password: "typed")
    #expect(store.notice?.message == WorkbenchStore.planChangedWords)
    #expect(PlanConsole.with { $0.attempts } == attempts + ["csrf=csrf&digest=new&nonce=n&token=typed"])

    PlanConsole.with { $0.emptyTerms = true }
    await store.loadSelectedTaskDetails(taskId: row.id)
    #expect(store.approvalCard == nil)
    await store.reviewSelectedPlan(task: row.id)
    #expect(store.approvalCard == nil)
    await store.approveSelectedTask(retry, password: "typed")
    #expect(PlanConsole.with { $0.approved } == ["b:two"])

    PlanConsole.with { $0.emptyTerms = false }
    await store.reviewFromCard("root")
    let revision = ShownPlan(root: "root", card: try #require(store.approvalCard), client: client)
    let note = "Include postage."
    let before = PlanConsole.with { $0.notes }
    #expect(before == ["plan:csrf=csrf&note=Include%20tax%20too."])
    for confirmation in [false, true] {
        store.approvalSecuritySettings = .init(requireConfirmation: confirmation)
        let cancelled = await store.requestApprovalFromCard(revision, note: note)
        #expect(!cancelled.noteSent && cancelled.prompt != nil)
        #expect(PlanConsole.with { $0.notes } == before)
    }
    PlanConsole.with { $0.refuseNote = true }
    let failed = await store.requestApprovalFromCard(revision, note: note, password: "typed")
    #expect(!failed.noteSent && PlanConsole.with { $0.approved } == ["b:two"])
    PlanConsole.with { $0.refuseNote = false; $0.passwordRequired = true }
    async let doubled = store.requestApprovalFromCard(revision, note: note, password: "typed")
    async let once = store.requestApprovalFromCard(revision, note: note, password: "typed")
    let both = await [once, doubled]
    let sent = try #require(both.first { $0.noteSent })
    try #require(sent.prompt != nil && both.filter { $0.noteSent }.count == 1)
    #expect(PlanConsole.with { $0.approved } == ["b:two"])
    _ = await store.requestApprovalFromCard(revision, password: "typed")
    #expect(PlanConsole.with { $0.notes } == before + ["revision:csrf=csrf&note=Include%20postage."])
    #expect(PlanConsole.with { $0.approved } == ["b:two", "revision:latest"])

    let result = WorkRow(id: "result", title: "Total", status: .needs, word: "Result ready", group: "review")
    #expect(store.overlayAction(for: result) == .reviewResult)
    PlanConsole.with { $0.holdReview = true }
    let loading = Task { await store.reviewFromCard(result.id) }
    var events = PlanConsole.slow.stream.makeAsyncIterator()
    _ = await events.next()
    #expect(store.stepCards?.review?.run == 7 && store.loadingResult)
    #expect(store.resultDecision(for: result) == .loading)
    #expect(store.shownResult(for: result.id) == nil)
    PlanConsole.with { $0.holdReview = false; return $0.late }?()
    await loading.value
    try #require(store.requireApprovalConfirmation)
    guard case .accept(let overlay) = store.overlayAction(for: result) else {
        Issue.record("The reviewed result was unavailable.")
        return
    }
    let cockpit = try #require(store.shownResult(for: result.id))
    #expect(overlay == cockpit)
    #expect(store.resultDecision(for: result) == .accept(cockpit))
    #expect(cockpit.confirmationMessage == "Total (run 7)")
    #expect(!cockpit.confirmationMessage.contains("result"))
    let confirmation = await store.acceptSelectedResultFromCard(cockpit)
    #expect(confirmation == .confirm)
    #expect(PlanConsole.with { $0.completions.isEmpty })

    PlanConsole.with { $0.mergeRun = 7 }
    await store.loadSelectedTaskDetails(taskId: result.id)
    let finish = try #require(store.stepCards?.finish)
    #expect(store.resultDecision(for: result) == .merge(finish))
    let pin = try #require(store.mergeConfirmation(for: result))
    let initialSteps = try #require(store.stepCards)
    #expect(pin.matches(initialSteps))
    let outside = try #require(MergeConfirmation(steps: initialSteps, session: pin.session))
    #expect(outside.matches(initialSteps))
    PlanConsole.with { $0.receipt = "updated" }
    await store.loadSelectedTaskDetails(taskId: result.id)
    let changed = try #require(store.stepCards)
    #expect(!pin.matches(changed) && store.mergeConfirmation(for: result) != pin)
    #expect(!outside.matches(changed))
    PlanConsole.with { $0.receipt = "first"; $0.read = "empty" }
    await store.loadSelectedTaskDetails(taskId: result.id)
    #expect(store.mergeConfirmation(for: result) != pin)
    PlanConsole.with { $0.read = "ready" }
    PlanConsole.with { $0.receipt = "first"; $0.failedChecks = true }
    await store.loadSelectedTaskDetails(taskId: result.id)
    let checked = try #require(store.stepCards)
    #expect(!pin.matches(checked) && store.mergeConfirmation(for: result) != pin)
    #expect(!outside.matches(checked) && MergeConfirmation(steps: checked, session: pin.session) == nil)
    #expect(store.resultDecision(for: result) == .blocked("Checks failed"))
    PlanConsole.with { $0.failedChecks = false; $0.blockers = ["Missing approval"] }
    await store.loadSelectedTaskDetails(taskId: result.id)
    #expect(store.resultDecision(for: result) == .blocked("Missing approval"))
    #expect(store.mergeConfirmation(for: result) == nil)
    let blockedSteps = try #require(store.stepCards)
    #expect(MergeConfirmation(steps: blockedSteps, session: pin.session) == nil)
    PlanConsole.with { $0.blockers = []; $0.canMerge = false }
    await store.loadSelectedTaskDetails(taskId: result.id)
    #expect(store.resultDecision(for: result) == .blocked("Check the build."))
    #expect(store.shownResult(for: result.id) == nil)
    PlanConsole.with { $0.pullState = "ready" }
    await store.loadSelectedTaskDetails(taskId: result.id)
    #expect(store.resultDecision(for: result) == .blocked("Merging isn’t enabled for this project."))
    PlanConsole.with { $0.pullState = "closed"; $0.canMerge = true }
    await store.loadSelectedTaskDetails(taskId: result.id)
    #expect(store.resultDecision(for: result) == .blocked("Check the build."))
    for state in ["closed", "merged"] {
        PlanConsole.with { $0.pullState = state; $0.reviewing = false }
        await store.loadSelectedTaskDetails(taskId: result.id)
        #expect(store.taskDecision(result) == nil && store.mergeConfirmation(for: result) == nil)
    }
    PlanConsole.with { $0.pullState = "waiting"; $0.reviewing = false }
    await store.loadSelectedTaskDetails(taskId: result.id)
    #expect(store.stepCards?.review == nil && store.resultDecision(for: result) == .merge(finish))
    #expect(store.taskDecision(result) == "review-card")
    PlanConsole.with { $0.reviewing = true; $0.mergeRun = 6 }
    await store.loadSelectedTaskDetails(taskId: result.id)
    #expect(store.resultDecision(for: result) == .accept(cockpit))
    #expect(store.overlayAction(for: result) == .accept(cockpit))
    try revisionDecisions(store)
    PlanConsole.with { $0.mergeRun = nil; $0.blockers = ["Tests failed on main."] }
    await store.loadSelectedTaskDetails(taskId: result.id)
    #expect(store.overlayAction(for: result) == .reviewResult)
    let blockedShown = try #require(store.shownResult(for: result.id))
    let blockedReply = await store.acceptSelectedResultFromCard(blockedShown, confirmed: true)
    #expect(blockedReply == .finished("Tests failed on main."))
    #expect(PlanConsole.with { $0.completions.isEmpty })
    PlanConsole.with { $0.blockers = [] }
    await store.loadSelectedTaskDetails(taskId: result.id)
    let originalReview = try #require(store.stepCards?.review)
    let feedback = "Keep shipping separate."
    store.chats.taskSendBackNotes[result.id] = feedback
    PlanConsole.with { $0.refuseNote = true }
    let refused = await store.sendBackSelectedResult(note: feedback, from: store.sender, expected: originalReview)
    #expect(!refused && store.chats.taskSendBackNotes[result.id] == feedback)
    #expect(PlanConsole.with { $0.revisions.count == 1 && $0.revisions.first?.contains("intent=revise&note=Keep%20shipping%20separate.") == true })
    PlanConsole.with { $0.refuseNote = false }

    for read in ["failed", "empty", "old", "no diff", "old diff"] {
        PlanConsole.with { $0.read = read }
        await store.loadSelectedTaskDetails(taskId: result.id)
        #expect(!store.loadingResult && (store.shownResult(for: result.id) == nil) == (read != "empty"))
        if read != "empty" { #expect(store.resultDecision(for: result) == .unavailable) }
        #expect(store.overlayAction(for: result) == .reviewResult)
        if read != "empty" { #expect(store.diffResponse == nil) }
        await store.acceptSelectedResultFromCard(cockpit, confirmed: true)
        #expect(PlanConsole.with { $0.completions.isEmpty })
    }
    PlanConsole.with { $0.read = "empty" }
    await store.loadSelectedTaskDetails(taskId: result.id)
    #expect(store.taskResult?.summaryWords == "No summary was written. Check the changes before you accept.")
    #expect(store.shownResult(for: result.id)?.receipt == "first")
    PlanConsole.with { $0.read = "ready" }

    for (run, receipt) in [(8, "first"), (7, "second")] {
        PlanConsole.with { $0.run = run; $0.receipt = receipt }
        await store.loadSelectedTaskDetails(taskId: result.id)
        for shown in [overlay, cockpit] {
            let error = await store.acceptSelectedResultFromCard(shown, confirmed: true)
            #expect(error == .finished("The result changed. Review it, then accept."))
            #expect(PlanConsole.with { $0.completions.isEmpty })
        }
    }
    let stale = await store.sendBackSelectedResult(note: feedback, from: store.sender, expected: originalReview)
    #expect(!stale && PlanConsole.with { $0.revisions.count } == 1)
    #expect(store.chats.taskSendBackNotes[result.id] == feedback)
    let current = try #require(store.shownResult(for: result.id))
    await store.acceptSelectedResultFromCard(current, confirmed: true)
    #expect(PlanConsole.with { $0.completions } == ["csrf=csrf&receipt=second&run=7"])

    PlanConsole.with { $0.read = "report"; $0.run = 9; $0.receipt = "report" }
    await store.loadSelectedTaskDetails(taskId: result.id)
    let report = try #require(store.shownResult(for: result.id))
    #expect(report.summary == "Shipping is included." && store.diffResponse == nil)
    await store.acceptSelectedResultFromCard(report, confirmed: true)
    #expect(PlanConsole.with { $0.completions.last } == "csrf=csrf&receipt=report&run=9")

    let accept = DecideChoice(id: "accept", label: "Accept", tone: "primary", destructive: false, swipeAllowed: true,
                              requiresAuth: "none", opensPrompt: "none", actKind: "accept-result", taskId: result.id,
                              runId: current.run, digest: current.receipt, withAcceptance: false)
    let review = DecideCard(id: "task:result", kind: "result", source: "task", title: result.title, age: "2m",
                            href: "/t/result", chip: "Ready", chipTone: "needs", swipeAllowed: true, requiresAuth: "none",
                            mainChoice: accept, taskId: result.id, isPaid: false, hasSecurityFinding: false,
                            alreadyAnswered: false, hasUnansweredRequiredQuestion: false)
    deck.cards = [review]
    deck.currentIndex = 0
    opened = nil
    deck.triggerSwipe(.right, autoFlush: false)
    #expect(opened == result.id && deck.pendingCommits.isEmpty)
    let blocked = try await client.executeDecideChoice(card: review, choice: accept)
    #expect(!blocked.ok && blocked.needsCardOpen)
    store.approvalSecuritySettings = .init(requireConfirmation: false)
    opened = nil
    deck.triggerSwipe(.right, autoFlush: false)
    #expect(opened == nil && deck.pendingCommit?.card == review)
    store.approvalSecuritySettings = .init(requireConfirmation: true)
    await deck.flushDue(at: .distantFuture)
    #expect(opened == result.id && PlanConsole.with { $0.completions.count } == 2)
    store.approvalSecuritySettings = .init(requireConfirmation: false)
    deck.triggerSwipe(.right, autoFlush: false)
    await deck.flushDue(at: .distantFuture)
    #expect(PlanConsole.with { $0.completions.count } == 3)
    #expect(PlanConsole.with { $0.completions.last } == "csrf=csrf&receipt=second&run=7")

    PlanConsole.with { $0.read = "ready"; $0.run = 7; $0.receipt = "third" }
    await store.selectTask(result.id)
    await store.loadSelectedTaskDetails(taskId: result.id)
    let latest = try #require(store.stepCards?.review)
    let sentRevision = await store.sendBackSelectedResult(note: feedback, from: store.sender, expected: latest)
    #expect(sentRevision && PlanConsole.with { $0.revisions.count } == 2)
    #expect(store.chats.taskSendBackNotes[result.id] == nil)

    let remote = ToolrollClient(profile: .init(name: "remote", origin: "http://127.0.0.1:\(PlanConsole.port)",
                                               account: "fixture", token: "fixture"))
    _ = try await remote.acceptResult(taskId: current.task, runId: current.run, receipt: current.receipt)
    #expect(PlanConsole.with { $0.remote } == ["task", "complete", "result", "--digest", "second"])
}

@MainActor
private func savedConfirmation(_ root: URL) async throws {
    let target = LocalConsoleDescriptor(origin: "http://127.0.0.1:\(PlanConsole.port)",
                                        databasePath: root.appendingPathComponent("orders.db").path, account: "fixture")
    let folder = root.appendingPathComponent(".toolroll-secrets")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let file = folder.appendingPathComponent("up-login.txt")
    try "fixture \(UUID().uuidString)".write(to: file, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    let secret = UUID().uuidString
    let login = SavedLogin(authenticate: { _ in }, record: { local in
        LoginConsole(target: local, secret: secret, pid: 1, port: PlanConsole.port,
                     socket: "fixture", build: "test", epoch: "epoch")
    }, post: { _, request in
        let body = Data(#"{"outcome":"refused","words":"That approval is stale."}"#.utf8)
        return (body, HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!)
    })
    let client = ToolrollClient(localSession: .init(origin: target.origin, account: target.account, cookieHeader: "session=one",
        csrf: "csrf", key: "key", epoch: "epoch", databasePath: target.databasePath), savedLogin: login)
    let ticket = try await login.authorize(target, reason: "Approve plan")
    await #expect(throws: ToolrollClientError.passwordRequired("Confirm again to approve this plan.")) {
        _ = try await client.approveTask(taskId: "plan", digest: "one", nonce: "n", password: ticket)
    }
}
