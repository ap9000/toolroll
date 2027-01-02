import ToolrollSharedUI
import AppKit
import os
import SwiftUI
import Testing
@testable import ToolrollCore
@testable import ToolrollApp

final class AccountEngine: URLProtocol, @unchecked Sendable {
    struct State {
        var replies: [String: [String: Any]] = [:], holds: String?
        var afterPost: [String: [String: [String: Any]]] = [:]
        var posts: [(path: String, account: String, raw: String)] = [], waiting: [() -> Void] = [], reads: [String] = []
    }
    nonisolated(unsafe) private static var state = State()
    private static let lock = NSLock()
    static func with<T>(_ body: (inout State) -> T) -> T { lock.withLock { body(&state) } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!, account = request.value(forHTTPHeaderField: "Cookie")?.components(separatedBy: "tr_s=").last ?? "", raw = body()
        let reply = Self.with { $0.replies[url.path] }
        let finish = { [self] in
            let data = reply?["data"] as? Data ?? (reply?["html"] as? String).map { Data($0.utf8) }
                ?? (try! JSONSerialization.data(withJSONObject: reply ?? [:]))
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: (reply?["landed"] as? String).flatMap { URL(string: $0, relativeTo: url)?.absoluteURL } ?? url, statusCode: reply == nil ? 404 : reply?["status"] as? Int ?? 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        }
        let held = Self.with { state in
            if request.httpMethod != "GET" {
                state.posts.append((url.path, account, raw))
                state.replies.merge(state.afterPost[url.path] ?? [:]) { $1 }
            }
            if request.httpMethod == "GET" { state.reads.append(url.path + (url.query(percentEncoded: false).map { "?" + $0 } ?? "")) }
            if state.holds == url.path { state.waiting.append(finish) }
            return state.holds == url.path
        }
        if !held { finish() }
    }

    static func letGo() {
        with { state in
            state.holds = nil
            defer { state.waiting = [] }
            return state.waiting
        }.forEach { $0() }
    }

    private func body() -> String {
        guard let stream = request.httpBodyStream else { return String(decoding: request.httpBody ?? Data(), as: UTF8.self) }
        stream.open()
        defer { stream.close() }
        var all = Data(), some = [UInt8](repeating: 0, count: 4096)
        while case let count = stream.read(&some, maxLength: some.count), count > 0 { all.append(contentsOf: some[..<count]) }
        return String(decoding: all, as: UTF8.self)
    }
}

private struct Asking: View {
    let store: WorkbenchStore
    let pressed: Pressed
    let sent: (String) -> Void
    @State private var open = true
    var body: some View {
        Color.clear.frame(width: 700, height: 500).sheet(isPresented: $open) {
            StepUpConfirmationSheet(store: store, pressed: pressed, title: "Merge", message: "Confirm", confirmLabel: "Merge", onTouchID: nil) { sent($0); return "No." }
        }
    }
}

@MainActor
@Suite("What one account started stays with it", .serialized)
struct AccountSwitchTests {
    let install = "/nonexistent/" + UUID().uuidString + "/orders.db"
    let typed = UUID().uuidString, chat = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()

    @Test("Review an advice request and send only the saved brief")
    func sendAdviceRequest() async throws {
        let path = "/api/consultations/62a27bdb-d32f-4bbf-9e16-a94ea65ab470/confirm"
        let sample = #"{"result":[{"id":"62a27bdb-d32f-4bbf-9e16-a94ea65ab470","source":{"name":"Lead"},"destination":{"name":"Design","roomTitle":"Booking experience"},"requestedBy":"Alex","purpose":"review","audienceNote":"Shared with thread members.","projectIds":["Bookings"],"brief":{"objective":"Can an agent compare offers and see the payout before accepting a booking?","currentState":"Shortlist ready for review.","acceptance":["Show the net payout before confirmation."],"constraints":["Keep the talent roster private."],"refs":["booking/checkout"]}}]}"#
        let store = opened(["/api/consultations": ["data": Data(sample.utf8)], path: ["ok": true]])
        AccountEngine.with { $0.afterPost[path] = ["/api/consultations": ["result": []]] }
        let client = try #require(store.client)
        let screen = Screen(AdviceReview {
            try await client.adviceInbox()
        } decide: { id, send in
            try await client.decideAdvice(id: id, send: send)
        }.frame(width: 500, height: 520))
        defer { screen.close() }
        try await until("advice review") { screen.exposes("Booking experience") }
        #expect(sentBy(path).isEmpty)
        if let out = ProcessInfo.processInfo.environment["TOOLROLL_RENDER_OUT"] {
            let view = try #require(screen.window.contentView)
            view.layoutSubtreeIfNeeded()
            screen.window.displayIfNeeded()
            let rep = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: rep)
            let png = try #require(rep.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: out).appendingPathComponent("mac-advice-demo.png"))
        }
        try await until("send request") { screen.press("Send request") }
        try await until("sent") { screen.exposes("Request sent.") }
        #expect(sentBy(path) == ["alice"])
    }

    func opened(_ replies: [String: [String: Any]] = [:], database: String? = nil) -> WorkbenchStore {
        AccountEngine.with { $0 = .init(replies: replies) }
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)), demoMode: false)
        store.isLocalSession = true
        connect(store, as: "alice", database: database)
        return store
    }

    func connect(_ store: WorkbenchStore, as account: String, database: String? = nil) {
        store.activeProfile = ConnectionProfile(name: "local", origin: "http://127.0.0.1:9", account: account, token: "", label: "", isDemo: false)
        let database = database ?? install
        store.localDatabasePath = database
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [AccountEngine.self]
        store.client = ToolrollClient(localSession: LocalSessionCredentials(
            origin: "http://127.0.0.1:9", account: account, cookieHeader: "tr_s=\(account)", csrf: "c", key: "k", epoch: "e",
            databasePath: database, passwordSet: true, authMethod: .passwordSignIn), session: URLSession(configuration: config))
        store.terminalStore.bindClient(store.client)
    }

    func sentBy(_ path: String) -> [String] { AccountEngine.with { $0.posts.filter { $0.path == path }.map(\.account) } }
    var passwordSent: Bool { AccountEngine.with { $0.posts.contains { $0.raw.contains(typed) } } }

    func until(_ what: String, _ ready: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(10)
        while !ready() {
            try #require(ContinuousClock.now < end, "Never: \(what)")
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    var chatPath: String { "/engine/direct-chats/" + chat }
    var preview: [String: Any] {
        ["version": 1, "threadId": chat, "mode": "ship", "canAutoMerge": true, "termsDigest": "d", "title": "Totals", "goal": "Round", "baseSha": "b",
         "branch": "totals", "changedFiles": ["a.swift"], "mergeSummary": "Merges"]
    }

    @Test("A refused login file never hides a verified, removable Keychain password")
    func approvalPassword() async throws {
        let root = URL(fileURLWithPath: "/private/tmp/tr-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let folder = root.appendingPathComponent(".toolroll-secrets"), file = folder.appendingPathComponent("up-login.txt")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try Data("alice old-password".utf8).write(to: file)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        let target = LocalConsoleDescriptor(origin: "http://127.0.0.1:9", databasePath: root.appendingPathComponent("orders.db").path, account: "alice")
        let suite = UUID().uuidString, prefs = try #require(UserDefaults(suiteName: suite))
        defer { prefs.removePersistentDomain(forName: suite) }
        let id = try #require(LoginFile.inspect(target)?.id)
        prefs.set([id], forKey: "toolroll.refusedLoginFileIDs")
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles")), demoMode: false, preferences: prefs)
        let item = OSAllocatedUnfairLock(initialState: String?.none)
        var stored: String? { item.withLock { $0 } }
        store.approvalKeychain = .init(available: { true }, contains: { _, _ in item.withLock { $0 != nil } },
            save: { value, _, _ in item.withLock { $0 = value } }, remove: { _, _ in item.withLock { $0 = nil } })
        store.isLocalSession = true
        connect(store, as: target.account, database: target.databasePath)
        store.refreshTouchIDState()
        AccountEngine.with { $0 = .init(replies: ["/login": ["status": 403, "error": "Wrong password"]]) }
        let refused = await store.enableTouchID(password: "wrong")
        #expect(!refused.ok && stored == nil)
        AccountEngine.with { $0.replies["/login"] = ["version": 1, "account": "alice", "cookie": ["name": "s", "value": "fresh"], "key": "k", "csrf": "c", "epoch": "e"] }
        let saved = await store.enableTouchID(password: typed)
        #expect(saved.ok && stored == typed)
        #expect(!store.usesSavedLogin && store.isTouchIDEnabled && store.hasKeychainPassword == true)
        store.approvalKeychain.available = { false }
        store.refreshTouchIDState()
        #expect(!store.isTouchIDEnabled && store.hasKeychainPassword == true)
        let remove = store.approvalKeychain.remove
        store.approvalKeychain.remove = { _, _ in throw TouchIDVaultError.cancelled }
        #expect(store.disableTouchID() != nil && store.hasKeychainPassword == true)
        store.approvalKeychain.remove = remove
        #expect(store.disableTouchID() == nil)
        #expect(store.hasKeychainPassword == false && stored == nil)
        #expect(SavedLogin(preferences: prefs).wasRefused(target))
    }

    @Test("Evidence from an earlier connection cannot fill the current cache", arguments: ["alice", "sam"])
    func evidenceScope(account: String) async throws {
        let path = "/r/7/evidence/1"
        let artifact = try #require(DemoFixtures.directChatThreads.flatMap(\.messages).flatMap(\.artifacts).first)
        func image(width: CGFloat) throws -> Data {
            let picture = NSImage(size: NSSize(width: width, height: 4), flipped: false) { rect in
                NSColor.blue.setFill()
                rect.fill()
                return true
            }
            return try #require(picture.tiffRepresentation)
        }
        let screenshot = try image(width: 6), preview = try image(width: 4)
        let store = opened([path: ["data": screenshot], artifact.url: ["data": preview]])
        let attachment = await store.loadDirectChatArtifactData(for: artifact)
        #expect(attachment == preview)
        let first = await store.loadTaskEvidenceImage(urlPath: path)
        #expect(first == screenshot)
        connect(store, as: account)
        try #require(store.taskEvidenceImages.isEmpty && store.chatArtifactImages.isEmpty)
        AccountEngine.with { $0.holds = path }
        defer { AccountEngine.letGo() }
        let reading = Task { await store.loadTaskEvidenceImage(urlPath: path) }
        try await until("evidence request") { AccountEngine.with { !$0.waiting.isEmpty } }
        connect(store, as: account, database: install + ".other")
        AccountEngine.letGo()
        let late = await reading.value
        #expect(late == nil && store.taskEvidenceImages.isEmpty)
    }

    @Test("A push during a run read continues from its cursor and another workspace starts empty")
    func overlappingRunReads() async throws {
        let path = "/agents/live/run/7"
        func window(_ line: String) -> [String: Any] {
            ["cursor": line, "records": [["k": "text", "t": [line]]]]
        }
        let store = opened([path: window("First")])
        store.selectedLiveRunId = 7
        AccountEngine.with { $0.holds = path }
        defer { AccountEngine.letGo() }
        let first = Task { await store.pollLiveRunIncremental(runId: 7, includeDiff: false) }
        try await until("run windows") { AccountEngine.with { $0.waiting.count == 2 } }
        AccountEngine.with { $0.replies[path] = window("Last") }
        AccountEngine.letGo()
        await store.pollLiveRunIncremental(runId: 7, includeDiff: false)
        await first.value
        #expect(store.liveRunRecords.flatMap(\.textLines) == ["First", "Last"])
        #expect(store.liveRunSubRecords.flatMap(\.textLines) == ["First", "Last"])
        connect(store, as: "sam")
        #expect(store.liveRunRecords.isEmpty && store.liveRunSubRecords.isEmpty)
    }

    @Test("A slower chat read cannot undo a newer reply", arguments: [false, true])
    func chatReadOrder(fromAlert: Bool) async throws {
        func detail(_ title: String) -> [String: Any] {
            ["version": 1, "room": "direct-chat:" + chat, "attachments": [], "ships": [], "turns": [],
             "diff": ["changedFiles": [], "diffText": "", "dirty": false],
             "thread": ["id": chat, "title": title, "project": "Shop", "branch": "tax", "provider": "claude",
                        "modelId": "sonnet", "posture": ["summary": "Local", "detail": "Shop", "sandboxed": true],
                        "running": false, "changedFilesCount": 0, "mainDirtyFiles": [],
                        "createdAt": "2026-12-01T10:00:00Z", "updatedAt": "2026-12-01T10:00:01Z"]]
        }
        let store = opened([chatPath: detail("First")])
        if fromAlert {
            store.notifier = DesktopNotifier()
            await store.notifier.receive(["scope": store.bannerScope, "chatThreadId": chat])
            store.notifier.active = true
        }
        AccountEngine.with { $0.holds = chatPath }
        defer { AccountEngine.letGo() }
        let earlier = Task {
            if fromAlert { return await store.openNotification(.chat(chat)) }
            return await store.refreshDirectChatDetail(threadId: chat)
        }
        try await until("the earlier read") { AccountEngine.with { !$0.waiting.isEmpty } }
        AccountEngine.with { $0.holds = nil; $0.replies[chatPath] = detail("Latest") }
        let applied = await store.refreshDirectChatDetail(threadId: chat)
        AccountEngine.letGo()
        let opened = await earlier.value
        #expect(applied && opened == fromAlert)
        #expect(store.selectedChatThreadId == (fromAlert ? chat : nil))
        #expect(store.chatThreads.first?.title == "Latest")
    }

    @Test("Only a connected local workspace can manage this Mac’s background service")
    func localService() {
        let store = opened()
        #expect(store.canManageBackgroundService)
        store.client = nil
        #expect(!store.canManageBackgroundService)
        connect(store, as: "sam")
        store.isLocalSession = false
        #expect(!store.canManageBackgroundService)
    }

    @Test("Merging a chat sends the password only where its window was opened", arguments: ["alice", "sam"], ["preview", "typing"])
    func merge(account: String, moment: String) async throws {
        let store = opened([chatPath + "/ship-preview": preview, chatPath + "/ship": ["ok": true, "said": "Shipped."]])
        await store.openChatShipSheet(threadId: chat)
        try #require(store.chatShipPreview != nil && store.isChatShipSheetOpen)
        if moment == "typing" { connect(store, as: account) } else { AccountEngine.with { $0.holds = chatPath + "/ship-preview" } }
        let ship = Task {
            if moment == "preview" { await store.reloadChatShipPreview(mode: "ship", title: "New title", goal: "Round") }
            return await store.executeChatShip(mode: "ship", title: "New title", goal: "Round", password: typed)
        }
        if moment == "preview" {
            try await until("the preview") { sentBy(chatPath + "/ship-preview").count == 2 }
            connect(store, as: account)
            AccountEngine.letGo()
        }
        #expect(await ship.value == .reconnected)
        #expect(!passwordSent && sentBy(chatPath + "/ship").isEmpty)
        #expect(!store.isChatShipSheetOpen && store.chatShipPreview == nil && store.notice?.message.contains(typed) != true)
    }

    @Test("Allowing an agent's request goes only where it was pressed", arguments: ["alice", "sam"], [true, false])
    func request(account: String, password: Bool) async throws {
        let digest = String(repeating: "a", count: 32), setting = #"{"mode":"open","hosts":[],"loopback":"on"}"#
        let terms = #"{"id":"r1","repo":"/shop","digest":"\#(digest)","words":["Allow"],"change":{"add":[],"remove":[]},"before":\#(setting),"after":\#(setting)}"#
        let page = "<div data-agent-request=\"r1\" data-agent-request-digest=\"\(digest)\" data-agent-request-terms=\"\(terms.replacingOccurrences(of: "\"", with: "&quot;"))\"></div>"
        let store = opened(["/settings/project": ["html": page], "/settings/project/network": ["ok": true]])
        store.approvalSecuritySettings = .default
        AccountEngine.with { $0.holds = "/settings/project" }
        let request = AgentRequest(id: "r1", kind: .network, repo: "/shop", projectName: "Shop", requester: "Claude", summary: "s", why: "w", params: .init())
        let pressed = store.pressed, allowing = Task {
            let shown = await store.networkRequestTerms(for: request)
            return await store.approveAgentRequest(request, terms: shown, typedPassword: password ? typed : nil, on: pressed)
        }
        try await until("the request") { AccountEngine.with { !$0.waiting.isEmpty } }
        connect(store, as: account)
        AccountEngine.letGo()
        #expect(await allowing.value == .reconnected)
        #expect(sentBy("/settings/project/network").isEmpty && !passwordSent)
    }

    @Test("An answer or a note from a card goes only where it was pressed", arguments: ["alice", "sam", "same"], ["answer", "send back", "changed result"])
    func card(account: String, kind: String) async throws {
        let option: [String: Any] = ["id": "yes", "label": "Yes", "consequence": "", "recommended": true, "reversible": true]
        var steps: [String: Any] = ["version": 1, "task": ["id": "tax", "title": "Tax", "state": "running", "root": "tax"], "cards": []]
        if kind == "answer" { steps["question"] = ["id": 4, "text": "Round?", "recap": "", "options": [option]] }
        else { steps["review"] = ["run": 7, "receipt": "r", "source": "build", "accept": ["blockers": [String]()]] }
        let store = opened(["/t/tax/steps": steps, "/d/4/answer": ["ok": true], "/r/7/comment": ["ok": true]])
        AccountEngine.with { $0.holds = "/t/tax/steps" }
        let acting: Task<Void, Never>
        if kind == "answer" {
            acting = store.answerFromCard("tax", questionId: 4, optionId: "yes")
        } else {
            let review = TaskReview(run: kind == "changed result" ? 6 : 7, receipt: "r", source: "build")
            acting = store.sendBackFromCard("tax", review: review, note: "Alice's note")
        }
        try await until("the task") { AccountEngine.with { !$0.waiting.isEmpty } }
        if account != "same" {
            connect(store, as: account)
            let row: [String: Any] = ["id": "tax", "title": "Tax", "status": "needs", "need": ["id": "tax", "state": "needs", "question": steps["question"] ?? NSNull()]]
            store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: JSONSerialization.data(withJSONObject: ["rows": [row]]))
            store.selectedTaskId = "tax"
            #expect(kind != "answer" || store.selectedRow?.need?.question?.id == 4)
        }
        AccountEngine.letGo()
        await acting.value
        #expect(sentBy(kind == "answer" ? "/d/4/answer" : "/r/7/comment") == (account == "same" && kind != "changed result" ? ["alice"] : []))
        #expect(sentBy("/r/6/comment").isEmpty)
        if account == "same", kind == "send back" {
            let review = try #require(store.stepCards?.review)
            let html = """
            <script type="application/json" id="standing-orders-workspace-data">
            {"view":{"kind":"run","runId":7,"taskId":"tax","comments":[
              {"id":11,"author":"Alex","path":"tax.swift","line":3,"note":"Round each item before adding tax."},
              {"id":4,"author":"Alex","path":"total.swift","line":18,"note":"Show the unrounded subtotal."}],
              "revisionSeal":{"batch":"11,4","source":"build"}}}</script>
            """
            AccountEngine.with { $0.replies["/r/7"] = ["html": html] }
            let comments = try await store.review.savedComments(in: store, task: "tax", review: review)
            #expect(comments.map(\.id) == [11, 4])
            #expect(comments.map(\.path) == ["tax.swift", "total.swift"])
            #expect(comments.map(\.line) == [3, 18])
            #expect(comments.map(\.note) == ["Round each item before adding tax.", "Show the unrounded subtotal."])
            let stale = TaskReview(run: review.run, receipt: review.receipt, source: "previous")
            #expect(await !store.sendBackSelectedResult(note: "", from: store.sender, expected: stale, comments: comments))
            store.chats.taskSendBackNotes["tax"] = "Include the rounding example."
            let editor = Screen(RevisionFeedbackEditor(store: store, root: "tax", task: "tax", review: review))
            defer { editor.close() }
            try await until("saved line comment") { editor.exposes("Round each item") && editor.exposes("tax.swift:3") }
            #expect(sentBy("/r/7/comment").count == 1)
            try await until("send back with saved comment") { editor.press("Send back") }
            try await until("revision filed") { store.chats.taskSendBackNotes["tax"] == nil }
            let sent = try #require(AccountEngine.with { $0.posts.last?.raw })
            #expect(sent.removingPercentEncoding?.contains("batch=11,4&source=build") == true)
            #expect(sent.contains("note=Include%20the%20rounding%20example."))
            #expect(sentBy("/r/7/comment") == ["alice", "alice"])
        }
    }

    @Test("Changing tasks clears the selected diff and keeps saved comments with their original run")
    func reviewSelection() async throws {
        let diff: [String: Any] = ["version": 1, "task": "tax", "run": 7, "files": [["file": 0, "path": "tax.swift"]],
                                   "path": "tax.swift", "hunks": []]
        let store = opened(["/t/tax/diff": diff, "/r/7/comment": ["ok": true]])
        store.selectedTaskId = "tax"
        await store.selectDiffRun(7)
        let scope = try #require(store.diffReviewKey)
        try #require(scope == "task:tax:7" && store.review.selectedDiffFile?.path == "tax.swift")
        let comment = InlineDiffComment(path: "tax.swift", line: 3, text: "Round each item.")
        try #require(await store.saveReviewComment(comment, from: store.sender, scope: scope))
        store.queueTaskReviewComment(path: "tax.swift", startLine: 9, text: "Check currency.")
        store.pendingSendBackPrefill = "Add a rounding example."
        store.selectedTaskId = "shipping"
        #expect(store.selectedDiffRunId == nil && store.selectedDiffPath == nil && store.selectedDiffFile == nil)
        #expect(store.diffReviewKey == nil && store.pendingSendBackPrefill == nil)
        #expect(store.chats.pendingTaskReviewComments.isEmpty)
        #expect(store.chats.savedTaskComments(for: scope) == [comment])
        #expect(await !store.saveReviewComment(comment, from: store.sender, scope: scope))
        #expect(sentBy("/r/7/comment") == ["alice"])
        connect(store, as: "sam")
        #expect(store.chats.savedTaskComments(for: scope).isEmpty)
    }

    @Test("Switching accounts closes open confirmations, and signing in again as the same person doesn't", arguments: ["alice", "sam"])
    func confirmations(account: String) async throws {
        let store = opened([chatPath + "/ship-preview": preview])
        await store.openChatShipSheet(threadId: chat)
        store.chatDeleteConfirmationThread = AgentChatThread(id: chat, title: "Alice's chat", projectName: "Shop", branch: "totals", provider: .claude, modelId: "opus", messages: [])
        store.pendingCancel = .init(taskId: "tax", title: "Alice's task", state: "running", shownRun: nil, alsoArchive: false)
        store.pendingModelPick = .init(taskId: "tax", phase: "build", value: "claude|opus", label: "Opus", sawDigest: "d")
        store.modelPickerTaskId = "tax"
        store.modelPasswordPrompt = "Enter your password."
        store.isProjectSettingsOpen = true
        store.isForkSheetOpen = true
        store.isNewLeadSheetOpen = true
        store.isSetPasswordOpen = true
        store.isPhonePairSheetOpen = true
        store.isSharedBrowserSheetOpen = true
        store.selectedTaskId = "tax"
        store.automationToResume = try JSONDecoder().decode(Automation.self, from: Data(#"{"id":7,"name":"Alice's flow","group":"paused","starts":"Daily","waiting":0,"inProgress":0,"triggers":[]}"#.utf8))
        store.pendingDroppedFolderURL = URL(fileURLWithPath: "/tmp/alice")
        let session = store.canvasSession
        store.addCanvasArtboard(route: "/tax", path: "/tax", viewport: .desktop)
        await store.createCanvasPin(session: session, route: "/tax", path: "/tax", xFrac: 0.5, yFrac: 0.5,
                                    kind: .change, body: "Show the tax rate.", fileImmediately: false)
        store.canvasServerProgress = "Capturing"
        store.canvasAppCaptureRuns["ios"] = .running(progress: "Starting")
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().resolvingSymlinksInPath().path
        let surface = try #require(AppSurfaceStorage.loadManifest(projectRoot: root)?.surfaces.first { $0.kind == "ios" })
        store.canvasCaptureConfirmation = try #require(CanvasAppTarget(root: root, surface: surface))
        store.review.revisionDraft(for: "tax", in: store.chats).wrappedValue = "Check the tax rate."
        store.queueTaskReviewComment(path: "tax.swift", startLine: 3, text: "Check rounding.")
        store.pendingSendBackPrefill = "Alice's words"
        store.waitingToOpenChatTerminal = [chat: .terminal]
        store.bulkSelection = ["tax"]
        (store.isCommandPaletteOpen, store.isNotificationBellOpen, store.isActivityOpen, store.isWorkflowListOpen) = (true, true, true, true)
        connect(store, as: account)
        let open = [store.automationToResume != nil, store.pendingDroppedFolderURL != nil, store.pendingSendBackPrefill != nil, !store.waitingToOpenChatTerminal.isEmpty,
                    !store.bulkSelection.isEmpty, store.isCommandPaletteOpen, store.isNotificationBellOpen, store.isActivityOpen, store.isWorkflowListOpen,
                    store.isChatShipSheetOpen, store.chatShipPreview != nil, store.chatDeleteConfirmationThread != nil, store.pendingCancel != nil,
                    store.pendingModelPick != nil, store.modelPickerTaskId != nil, store.modelPasswordPrompt != nil, store.isProjectSettingsOpen,
                    store.isForkSheetOpen, store.isNewLeadSheetOpen, store.isSetPasswordOpen, store.isPhonePairSheetOpen, store.isSharedBrowserSheetOpen,
                    store.selectedTaskId != nil]
        #expect(open == Array(repeating: account == "alice", count: open.count))
        if account == "alice" {
            #expect(store.canvas.canvasSession == session && store.canvasArtboards.count == 1)
            #expect(store.canvasCaptureConfirmation?.surface == surface)
            #expect(store.draftCanvasPins.map(\.body) == ["Show the tax rate."])
            #expect(store.chats.taskSendBackNotes["tax"] == "Check the tax rate.")
            #expect(store.chats.pendingTaskReviewComments.map(\.text) == ["Check rounding."])
            connect(store, as: account, database: install + ".other")
        }
        #expect(store.canvasSession != session && store.canvasPins.isEmpty && store.canvasArtboards.isEmpty)
        #expect(store.canvasServerProgress == nil && store.canvasAppCaptureRuns.isEmpty)
        #expect(store.canvasCaptureConfirmation == nil)
        #expect(!store.browser.isSharedBrowserSheetOpen && store.review.pendingSendBackPrefill == nil)
        #expect(store.chats.taskSendBackNotes.isEmpty && store.chats.pendingTaskReviewComments.isEmpty)
        let new = WorkbenchStore(profileStore: ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)), demoMode: false)
        (new.pendingDroppedFolderURL, new.isCommandPaletteOpen) = (URL(fileURLWithPath: "/tmp/shop"), true)
        connect(new, as: account)
        #expect(new.pendingDroppedFolderURL != nil && new.isCommandPaletteOpen, "The first connection keeps what is open")
    }

    @Test("The password window closes with the account and sends nothing", arguments: ["same", "alice", "sam"])
    func passwordWindow(account: String) async throws {
        let store = opened()
        var sent: [String] = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 700, height: 500), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: Asking(store: store, pressed: store.pressed) { sent.append($0) })
        window.makeKeyAndOrderFront(nil)
        defer { window.close() }
        func box(_ view: NSView?) -> NSSecureTextField? { (view as? NSSecureTextField) ?? view?.subviews.lazy.compactMap(box).first }
        try await until("the password box") { box(window.attachedSheet?.contentView) != nil }
        let sheet = try #require(window.attachedSheet), field = try #require(box(sheet.contentView))
        sheet.makeFirstResponder(field)
        let editor = try #require(field.currentEditor() as? NSTextView)
        editor.insertText(typed, replacementRange: editor.selectedRange())
        try await until("the words") { field.stringValue == typed }
        for _ in 0..<10 { try await Task.sleep(for: .milliseconds(5)) }
        editor.insertNewline(nil)
        if account != "same" { connect(store, as: account) }
        try await until("the answer") { account == "same" ? !sent.isEmpty : window.attachedSheet == nil }
        #expect(sent == (account == "same" ? [typed] : []) && field.stringValue.isEmpty)
    }

    @Test("The Lead goes on after a project is added only for the person who asked", arguments: ["alice", "sam"])
    func leadGoesOn(account: String) async throws {
        let store = opened()
        AccountEngine.with {
            $0.replies = ["/projects/open": ["ok": true, "words": "Added."], "/engine/projects": ["projects": []], "/chat": ["ok": true], "/engine/chat": ["leadName": "Lead"]]
            $0.holds = "/engine/projects"
        }
        store.leadChat = LeadChatResponse(canSend: true, messages: [LeadMessage(id: 1, role: "user", text: "Fix Alice's totals", at: "now")])
        await store.openLeadLink(LeadChatLink(label: "Add a project", href: "/projects"))
        let asked = store.chats
        let adding = Task { await store.addLocalProject(path: "/tmp/shop", from: store.sender) }
        try await until("the project") { store.activeProject == "shop" }
        connect(store, as: account)
        AccountEngine.with { $0.replies["/engine/projects"] = ["projects": [["name": "shop", "path": "/tmp/shop"]]] }
        AccountEngine.letGo()
        await adding.value
        #expect(sentBy("/chat") == (account == "alice" ? ["alice"] : []))
        #expect((asked.pendingLeadResumePrompt == nil) == (account == "alice"))
        #expect(store.chats.pendingLeadResumePrompt == nil && !store.workDraftText.contains("Alice"))
    }

    @Test("A task note goes only through the account it was written in", arguments: ["alice", "sam"])
    func noteStays(account: String) async throws {
        let store = opened()
        AccountEngine.with { $0.replies = ["/t/tax/steer": ["ok": true, "words": "Saved."]] }
        store.chats.taskSteerDrafts["tax"] = ComposerDraft(text: "Keep cents")
        let written = store.chats, send = store.submitSteerDraft(taskId: "tax")
        connect(store, as: account)
        await send?.value
        #expect(sentBy("/t/tax/steer") == (account == "alice" ? ["alice"] : []))
        #expect(written.taskSteerDrafts["tax"]?.text == (account == "alice" ? "" : "Keep cents"))
        #expect(account == "alice" || store.chats.taskSteerDrafts.isEmpty)
    }

    @Test("Archiving several tasks stops when the account changes", arguments: ["alice", "sam"])
    func archiveStops(account: String) async throws {
        let store = opened()
        AccountEngine.with { ($0.holds, $0.replies) = ("/t/a/archive", ["/t/a/archive": ["ok": true, "words": "Archived."], "/t/b/archive": ["ok": true, "words": "Archived."]]) }
        let rows = ["a", "b"].map { WorkRow(id: $0, title: "Alice's " + $0, status: .finished, word: "Done") }
        let archiving = Task { await store.archiveTasks(rows, from: store.sender) }
        try await until("the first") { sentBy("/t/a/archive").count == 1 }
        connect(store, as: account)
        AccountEngine.letGo()
        await archiving.value
        #expect(sentBy("/t/b/archive") == (account == "alice" ? ["alice"] : []))
        #expect((store.notice == nil) == (account == "sam"))
    }

    @Test("Pausing a workflow with several triggers stops when the account changes", arguments: ["alice", "sam"])
    func workflowStops(account: String) async throws {
        let store = opened()
        AccountEngine.with { ($0.holds, $0.replies) = ("/flows/7/triggers/1/pause", ["/flows/7/triggers/1/pause": ["ok": true], "/flows/7/triggers/2/pause": ["ok": true]]) }
        let trigger = { (id: Int) in ["id": id, "kind": "schedule", "words": "Daily", "state": "on", "failures": 0, "canPress": false, "canCheck": true] as [String: Any] }
        let flow: [String: Any] = ["id": 7, "name": "Alice's flow", "group": "on", "starts": "Daily", "waiting": 0, "inProgress": 0, "triggers": [trigger(1), trigger(2)]]
        let automation = try JSONDecoder().decode(Automation.self, from: JSONSerialization.data(withJSONObject: flow))
        let pausing = Task { await store.toggleAutomation(automation, from: store.sender) }
        try await until("the first") { sentBy("/flows/7/triggers/1/pause").count == 1 }
        connect(store, as: account)
        AccountEngine.letGo()
        await pausing.value
        #expect(sentBy("/flows/7/triggers/2/pause") == (account == "alice" ? ["alice"] : []))
        #expect((store.notice == nil) == (account == "sam"))
    }

    @Test("What one account's Lead answers late never shows in another", arguments: ["alice", "sam"], ["read", "take back", "stop"])
    func lateLead(account: String, kind: String) async throws {
        let store = opened()
        store.leadChat = LeadChatResponse(leadName: "Alice's Lead", canSend: true, busy: true)
        let path = ["read": "/engine/chat", "take back": "/engine/chat/take-back", "stop": "/chat/mate/stop"][kind]!
        AccountEngine.with { $0.replies = [path: ["ok": true, "restoredText": "Alice's words"]].merging(["/engine/chat": ["leadName": "Alice's Lead"]]) { $1 } }
        AccountEngine.with { $0.holds = path }
        let mine = store.chats
        let reading = Task {
            switch kind {
            case "read": await store.refreshLeadChat()
            case "take back": _ = await store.takeBackLeadMessage(messageId: 1, from: store.sender)
            default: await store.stopLeadTurn(from: store.sender)
            }
        }
        try await until("the request") { AccountEngine.with { !$0.waiting.isEmpty } }
        connect(store, as: account)
        AccountEngine.with { $0.replies["/engine/chat"] = ["leadName": account == "alice" ? "Alice's Lead" : "Sam's Lead"] }
        AccountEngine.letGo()
        await reading.value
        #expect(account == "alice" || (store.leadChat.leadName != "Alice's Lead" && store.workDraftText.isEmpty && store.chats.leadTab.text.isEmpty && store.notice == nil))
        if kind == "take back" { #expect(mine.home.text == "Alice's words") }
    }
}
