import Foundation
import Testing
@testable import ToolrollApp
@testable import ToolrollCore

private final class PlanConsole: URLProtocol, @unchecked Sendable {
    struct State {
        var digest = "one", stale = false, passwordRequired = false, emptyTerms = false
        var run = 7, receipt = "first"
        var approved: [String] = [], attempts: [String] = [], completions: [String] = []
        var remote: [String] = []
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
                if argv.starts(with: ["task", "steer", "plan"]) { state.digest = "edited" }
                if argv.starts(with: ["task", "complete"]) { state.remote = argv }
                return (200, ["exitCode": 0, "stdout": "Saved.", "stderr": ""])
            }
            guard parts.count == 3, parts[0] == "t" else { return (404, ["outcome": "refused", "words": "Not found."]) }
            if ["slow", "plan"].contains(parts[1]), parts[2] == "steps" { return (200, Self.waitingPlan(parts[1])) }
            if parts == ["t", "result", "steps"] {
                return (200, ["version": 1, "task": ["id": "result", "title": "Total"], "cards": [],
                              "review": ["run": state.run, "receipt": state.receipt, "source": "none",
                                         "accept": ["blockers": []]]])
            }
            if parts == ["t", "result", "result"] {
                return (200, ["version": 1, "task": "result", "deliverable": "code", "run": state.run,
                              "summary": "Totals now include shipping.", "screenshots": []])
            }
            if parts == ["t", "result", "complete"] {
                state.completions.append(body)
                return (200, ["outcome": "done", "words": "Marked complete."])
            }
            if parts[2] == "approval" {
                let terms = state.emptyTerms ? [] : [["label": "Goal", "words": "Include shipping in totals."]]
                return (200, ["version": 1, "task": parts[1], "digest": state.digest, "nonce": "n", "terms": terms])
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
        // The slow task's plan arrives when the test says so.
        guard parts != ["t", "slow", "approval"] else {
            let finish = FinishLate(owner: self)
            Self.with { $0.late = { finish.owner.send(status, reply) } }
            Self.slow.continuation.yield(())
            return
        }
        send(status, reply)
    }

    private struct FinishLate: @unchecked Sendable { let owner: PlanConsole }

    private static func waitingPlan(_ task: String) -> [String: Any] {
        ["version": 1, "task": ["id": task, "root": task, "title": "Total", "state": "queued"],
         "cards": [["key": "approve", "label": "Approve", "state": "now", "mark": "hand", "sentence": "Waiting for you",
                    "needsYou": true, "inChain": true, "runs": [], "terms": ["digest": "one", "rows": []]]]]
    }

    private func send(_ status: Int, _ reply: [String: Any]) {
        let answer = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: answer, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: reply))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@Test("The Mac approves only the plan it shows, for the task that was pressed")
@MainActor
func approvesOnlyThePlanOnScreen() async throws {
    URLProtocol.registerClass(PlanConsole.self)
    defer { URLProtocol.unregisterClass(PlanConsole.self) }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles")),
                               pageDraftDirectory: root.appendingPathComponent("drafts"))
    await store.adoptConnectedLocalSession(.init(origin: "http://127.0.0.1:\(PlanConsole.port)", account: "fixture",
        cookieHeader: "session=one", csrf: "csrf", key: "key", epoch: "epoch",
        databasePath: root.appendingPathComponent("orders.db").path), silent: true)
    func approved() -> [String] { PlanConsole.with { $0.approved } }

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

    // A plan that arrives after another task was opened stays off that task.
    let opening = Task { await store.selectTask("slow") }
    var events = PlanConsole.slow.stream.makeAsyncIterator()
    _ = await events.next()
    await store.selectTask("a")
    PlanConsole.with { $0.late }?()
    await opening.value
    #expect(store.selectedTaskId == "a")
    #expect(store.approvalCard == nil)

    try await macCardDecisionJourney(store)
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

    let result = WorkRow(id: "result", title: "Total", status: .needs, word: "Result ready", group: "review")
    #expect(store.overlayAction(for: result) == .reviewResult)
    await store.reviewFromCard(result.id)
    try #require(store.needsResultConfirmation)
    guard case .accept(let overlay, _) = store.overlayAction(for: result) else {
        Issue.record("The reviewed result was unavailable.")
        return
    }
    let cockpit = try #require(store.shownResult(for: result.id))
    #expect(overlay == cockpit)
    await store.acceptSelectedResultFromCard(cockpit)
    #expect(PlanConsole.with { $0.completions.isEmpty })

    for (run, receipt) in [(8, "first"), (7, "second")] {
        PlanConsole.with { $0.run = run; $0.receipt = receipt }
        await store.loadSelectedTaskDetails(taskId: result.id)
        for shown in [overlay, cockpit] {
            let error = await store.acceptSelectedResultFromCard(shown, confirmed: true)
            #expect(error == "The result changed. Review it, then accept.")
            #expect(PlanConsole.with { $0.completions.isEmpty })
        }
    }
    let current = try #require(store.shownResult(for: result.id))
    await store.acceptSelectedResultFromCard(current, confirmed: true)
    #expect(PlanConsole.with { $0.completions } == ["csrf=csrf&receipt=second&run=7"])

    let remote = ToolrollClient(profile: .init(name: "remote", origin: "http://127.0.0.1:\(PlanConsole.port)",
                                               account: "fixture", token: "fixture"))
    _ = try await remote.acceptResult(taskId: current.task, runId: current.run, receipt: current.receipt)
    #expect(PlanConsole.with { $0.remote } == ["task", "complete", "result", "--digest", "second"])
}
