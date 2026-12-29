import Foundation
import Testing
@testable import ToolrollApp
@testable import ToolrollCore

private final class PlanConsole: URLProtocol, @unchecked Sendable {
    struct State {
        var digest = "one", stale = false, passwordRequired = false, emptyTerms = false
        var run = 7, receipt = "first", read = "ready", blockers: [String] = []
        var notes: [String] = [], refuseNote = false, holdReview = false
        var approved: [String] = [], attempts: [String] = [], completions: [String] = []
        var remote: [String] = []
        var revisions: [String] = []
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
            guard parts.count == 3, parts[0] == "t" else { return (404, ["outcome": "refused", "words": "Not found."]) }
            if parts == ["t", "middle", "steps"] { return (200, Self.waitingPlan("root")) }
            if ["slow", "plan", "root"].contains(parts[1]), parts[2] == "steps" { return (200, Self.waitingPlan(parts[1])) }
            if parts[2] == "steer" {
                guard !state.refuseNote, parts[1] != "root" else { return (400, ["outcome": "refused", "words": "Note refused."]) }
                state.notes.append(parts[1] + ":" + body)
                if parts[1] == "plan" { state.digest = "edited" }
                return (303, [:])
            }
            if parts == ["t", "result", "steps"] {
                return (200, ["version": 1, "task": ["id": "result", "title": "Total"], "cards": [],
                              "review": ["run": state.run, "receipt": state.receipt, "source": "none",
                                         "accept": ["blockers": state.blockers]]])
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

    try await macCardDecisionJourney(store)
    try await savedConfirmation(root)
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
    #expect(cockpit.confirmationMessage == "Total (run 7)")
    #expect(!cockpit.confirmationMessage.contains("result"))
    let confirmation = await store.acceptSelectedResultFromCard(cockpit)
    #expect(confirmation == .confirm)
    #expect(PlanConsole.with { $0.completions.isEmpty })

    PlanConsole.with { $0.blockers = ["Tests failed on main."] }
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
