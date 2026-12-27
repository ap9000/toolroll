import AppKit
import SwiftUI
import Testing
import enum ToolrollShared.DirectSecretFailure
@testable import ToolrollCore
@testable import ToolrollApp

private func madeUpKey() -> String { ["sk_", "live_", "a1B2" + UUID().uuidString.replacingOccurrences(of: "-", with: "")].joined() }
private func id32() -> String { UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() }

private final class ChatEngine: URLProtocol, @unchecked Sendable {
    struct Post { let path: String; let form: [String: String]; let raw: String }
    struct State {
        var key = "", name: String? = "STRIPE_KEY", asks = true, cardShows = true
        var posts: [Post] = [], turns: [[String: Any]] = [], chat = id32()
    }
    nonisolated(unsafe) static var state = State()
    static let lock = NSLock()
    static func with<T>(_ body: (inout State) -> T) -> T { lock.withLock { body(&state) } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!, raw = Self.body(of: request)
        var parts = URLComponents()
        parts.percentEncodedQuery = raw.replacingOccurrences(of: "+", with: "%20")
        let form = Dictionary((parts.queryItems ?? []).map { ($0.name, $0.value ?? "") }) { $1 }
        let (status, reply) = Self.with { $0.answer(request.httpMethod == "POST", url.path, form, raw) }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: reply))
        client?.urlProtocolDidFinishLoading(self)
    }

    private static func body(of request: URLRequest) -> String {
        guard let stream = request.httpBodyStream else { return String(decoding: request.httpBody ?? Data(), as: UTF8.self) }
        stream.open()
        defer { stream.close() }
        var all = Data(), some = [UInt8](repeating: 0, count: 4096)
        while case let count = stream.read(&some, maxLength: some.count), count > 0 { all.append(contentsOf: some[..<count]) }
        return String(decoding: all, as: UTF8.self)
    }
}

private extension ChatEngine.State {
    mutating func answer(_ post: Bool, _ path: String, _ form: [String: String], _ raw: String) -> (Int, [String: Any]) {
        guard path.hasPrefix("/engine/direct-chats") else { return (404, [:]) }
        if !post { return path.hasSuffix(chat) ? (200, detail) : (404, [:]) }
        posts.append(.init(path: path, form: form, raw: raw))
        let prompt = form["prompt"] ?? "", turn = id32(), secret = prompt.hasPrefix("/secret")
        let spot = (prompt as NSString).range(of: key)
        if asks, form["askSecrets"] == "1", form["sendAnyway"] == nil, !key.isEmpty, spot.length > 0 {
            var place: [String: Any] = ["start": spot.location, "length": spot.length, "sendAnyway": String(repeating: "a", count: 64)]
            place["name"] = name
            return (409, ["ok": false, "error": "This looks like a key.", "pastedSecret": place])
        }
        var made: [String: Any] = ["id": turn, "seq": turns.count + 1, "userPrompt": secret ? "" : prompt, "status": "completed",
                                   "assistantText": secret ? "" : "Done.", "createdAt": "2026-12-26T12:00:00Z", "tools": [], "artifacts": []]
        if secret, asks, cardShows {
            let named = String(prompt.dropFirst(8))
            made["secretCard"] = ["id": id32(), "name": named, "label": named.isEmpty ? "Secret" : named, "chat": "Totals", "href": "", "askName": named.isEmpty]
        }
        turns.append(made)
        var reply: [String: Any] = ["ok": true, "threadId": chat, "turnId": turn, "room": "direct-chat:" + chat]
        if secret, asks { reply["slashCommand"] = ["command": "secret", "kind": "builtin", "message": ""] }
        return (200, reply)
    }

    var detail: [String: Any] {
        ["version": 1, "room": "direct-chat:" + chat, "attachments": [], "ships": [], "turns": turns,
         "slashCommands": asks ? [["name": "secret", "usage": "", "description": "", "kind": "builtin"]] : [],
         "diff": ["changedFiles": [], "diffText": "", "dirty": false],
         "thread": ["id": chat, "title": "Totals", "project": "Shop", "branch": "totals", "provider": "claude", "modelId": "opus",
                    "posture": ["summary": "", "detail": "", "sandboxed": false], "running": false, "changedFilesCount": 0,
                    "mainDirtyFiles": [], "createdAt": "2026-12-26T12:00:00Z", "updatedAt": "2026-12-26T12:00:00Z"]]
    }
}

private struct OpenChat: View {
    let store: WorkbenchStore
    var body: some View {
        if let thread = store.selectedChatThread { AgentChatView(store: store, thread: thread).id(thread.id) }
    }
}

@MainActor
@Suite("Secrets in the Mac message box", .serialized)
struct SecretEntryTests {
    private func connected(_ key: String = "", _ set: (inout ChatEngine.State) -> Void = { _ in }) -> (WorkbenchStore, String) {
        let chat = ChatEngine.with { state in
            state = .init()
            state.key = key
            set(&state)
            return state.chat
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ChatEngine.self]
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)),
                                   demoMode: false)
        store.isLocalSession = true
        store.client = ToolrollClient(localSession: LocalSessionCredentials(
            origin: "http://127.0.0.1:9", account: "alice", cookieHeader: "tr_s=a", csrf: "c", key: "k", epoch: "e",
            databasePath: "/nonexistent/orders.db", passwordSet: true, authMethod: .passwordSignIn), session: URLSession(configuration: config))
        store.chatThreads = [AgentChatThread(id: chat, title: "Totals", projectName: "Shop", branch: "totals", provider: .claude, modelId: "opus", messages: [])]
        return (store, chat)
    }

    private struct Engine: Decodable { let url: String; let name: String; let password: String; let dir: String; let out: String }

    private func signedIn(_ engine: Engine) async throws -> LocalSessionCredentials {
        let session = URLSession(configuration: .ephemeral), root = try #require(URL(string: engine.url))
        var form = URLComponents()
        form.queryItems = [URLQueryItem(name: "name", value: engine.name), URLQueryItem(name: "token", value: engine.password)]
        var login = URLRequest(url: root.appending(path: "login"))
        login.httpMethod = "POST"
        login.setValue(engine.url, forHTTPHeaderField: "Origin")
        login.httpBody = Data((form.percentEncodedQuery ?? "").utf8)
        _ = try await session.data(for: login)
        let page = String(decoding: try await session.data(from: root.appending(path: "settings/phone")).0, as: UTF8.self)
        let csrf = try #require(page.firstMatch(of: /name="csrf" value="([0-9a-f]+)"/)?.1)
        let cookies = session.configuration.httpCookieStorage?.cookies(for: root) ?? []
        return LocalSessionCredentials(origin: engine.url, account: engine.name, cookieHeader: cookies.map { $0.name + "=" + $0.value }.joined(separator: "; "),
                                       csrf: String(csrf), key: "", epoch: "", databasePath: "/nonexistent/orders.db", passwordSet: true, authMethod: .passwordSignIn)
    }

    private func onScreen(_ store: WorkbenchStore) -> (NSWindow, NSView) {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 860, height: 560), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: OpenChat(store: store))
        host.sizingOptions = []
        window.contentView = host
        window.orderFront(nil)
        return (window, host)
    }

    private func until(_ what: String, _ ready: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(10)
        while !ready() {
            try #require(ContinuousClock.now < end, "Never: \(what)")
            await Task.yield()
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    private func write(_ text: String, in id: String, _ store: WorkbenchStore) {
        var draft = store.chatReplyDrafts[id] ?? ComposerDraft()
        draft.restoreHistory(key: "test.secret-entry." + id)
        draft.text = text
        store.chatReplyDrafts[id] = draft
    }

    private func nothingKept(_ key: String, _ store: WorkbenchStore, sent: Bool = false) {
        for (name, value) in UserDefaults.standard.dictionaryRepresentation() {
            let saved = (value as? Data).map { String(decoding: $0, as: UTF8.self) } ?? String(describing: value)
            #expect(!saved.contains(key), "Kept in \(name)")
        }
        #expect(store.notice?.message.contains(key) != true)
        for thread in store.chatThreads where !sent {
            #expect(!thread.title.contains(key) && !String(describing: thread).contains(key), "Kept in the chat")
        }
        for draft in store.chatReplyDrafts.values { #expect(draft.problem?.contains(key) != true) }
    }

    @Test("A key stops the message, and goes from the box to its card without being written anywhere")
    func pastedKeyIsSaved() async throws {
        let key = madeUpKey(), text = "Hi \u{1F44B}\nUse " + key + " to list customers"
        let (store, chat) = connected(key)
        write(text, in: chat, store)
        store.sendChatMessage(threadId: chat)
        try await until("the question") { store.pastedQuestion(in: chat) != nil }
        let question = try #require(store.pastedQuestion(in: chat))
        #expect(question.words == "This looks like a key." && question.name == "STRIPE_KEY")
        #expect((text as NSString).substring(with: try #require(question.mark)) == key)
        #expect(store.chatReplyDrafts[chat]?.text == text && store.chatReplyDrafts[chat]?.isSending == false)
        nothingKept(key, store)

        store.sendChatMessage(threadId: chat)
        try await until("the card") { store.chatReplyDrafts[chat]?.text == "Hi \u{1F44B}\nUse STRIPE_KEY to list customers" }
        let turn = try #require(store.chatThreads.first?.messages.last)
        #expect(turn.secretCard?.name == "STRIPE_KEY" && store.secrets(in: chat).entry(for: turn.turnID ?? "")?.value == key)
        #expect(store.pastedQuestion(in: chat) == nil)
        nothingKept(key, store)
        store.chatReplyDrafts[chat]?.stepHistory(redo: false)
        #expect(store.chatReplyDrafts[chat]?.text.contains(key) == false)
        let posts = ChatEngine.with { $0.posts }
        #expect(posts.map { $0.form["prompt"] } == [text, "/secret STRIPE_KEY"] && !posts[1].raw.contains(key))

        store.chatShown(chat)
        store.chatHidden(chat)
        #expect(store.secrets(in: chat).entry(for: turn.turnID ?? "")?.value == "")
    }

    @Test("Send anyway sends the same message and the same request with the engine's yes")
    func pastedKeyIsSentAnyway() async throws {
        let key = madeUpKey(), text = "Use " + key
        let (store, chat) = connected(key) { $0.name = nil }
        write(text, in: chat, store)
        store.sendChatMessage(threadId: chat)
        try await until("the question") { store.pastedQuestion(in: chat) != nil }
        store.sendPastedAnyway(in: chat)
        try await until("the message to go") { store.chatReplyDrafts[chat]?.isEmpty == true }
        let posts = ChatEngine.with { $0.posts }
        #expect(posts.count == 2 && posts[0].form["request"] == posts[1].form["request"] && posts[1].form["prompt"] == text)
        #expect(posts[0].form["sendAnyway"] == nil && posts[1].form["sendAnyway"] == String(repeating: "a", count: 64))
        #expect(store.pastedQuestion(in: chat) == nil)

        try await until("the reply") { !store.runningChatThreadIds.contains(chat) }
        write(text, in: chat, store)
        store.sendChatMessage(threadId: chat)
        try await until("the question again") { store.pastedQuestion(in: chat) != nil }
        store.savePasted(in: chat)
        #expect(store.chatReplyDrafts[chat]?.text == "Use " && ChatEngine.with { $0.posts.count } == 3)
        nothingKept(key, store, sent: true)
    }

    @Test("The question is about one message: its words and its files")
    func questionIsForOneMessage() async throws {
        let key = madeUpKey(), text = "Use " + key
        let first = ComposerAttachment(kind: .folder, path: "/tmp/one", displayName: "one"), second = ComposerAttachment(kind: .folder, path: "/tmp/two", displayName: "two")
        for change in ["add", "remove", "swap"] {
            let (store, chat) = connected(key)
            write(text, in: chat, store)
            if change != "add" { store.chatReplyDrafts[chat]?.attachments = [first] }
            store.sendChatMessage(threadId: chat)
            try await until("the question") { store.pastedQuestion(in: chat) != nil }
            store.chatReplyDrafts[chat]?.attachments = change == "remove" ? [] : change == "add" ? [first] : [second]
            #expect(store.pastedQuestion(in: chat) == nil, "\(change)")
            store.sendPastedAnyway(in: chat)
            store.savePasted(in: chat)
            store.chatReplyDrafts[chat]?.attachments = change == "add" ? [] : [first]
            #expect(store.pastedQuestion(in: chat) == nil, "Changing it back doesn't bring the question back")
            #expect(ChatEngine.with { $0.posts.count } == 1 && store.chatReplyDrafts[chat]?.isSending == false)
            store.sendChatMessage(threadId: chat)
            try await until("a question about this message") { store.pastedQuestion(in: chat) != nil }
        }
    }

    @Test("/secret opens a card, and what follows the name never leaves the box")
    func secretCommand() async throws {
        let value = id32()
        let (store, chat) = connected()
        for (typed, sent) in [("/secret CHECKOUT_KEY " + value, "/secret CHECKOUT_KEY"), ("/secret", "/secret"), ("/secret " + value, "/secret")] {
            write(typed, in: chat, store)
            nothingKept(value, store)
            store.sendChatMessage(threadId: chat)
            try await until("the card for " + sent) { store.chatReplyDrafts[chat]?.isEmpty == true }
            #expect(ChatEngine.with { $0.posts.last?.form["prompt"] } == sent)
            #expect(store.chatThreads.first?.messages.last?.secretCard?.askName == (sent == "/secret"))
        }
        #expect(ChatEngine.with { !$0.posts.contains { $0.raw.contains(value) } })
        write("/secret " + String(repeating: "A_", count: 30), in: chat, store)
        store.sendChatMessage(threadId: chat)
        #expect(store.chatReplyDrafts[chat]?.problem?.hasPrefix("Use a name like STRIPE_KEY") == true)
        #expect(ChatEngine.with { $0.posts.count } == 3)
        nothingKept(value, store)
    }

    @Test("A card that doesn't show leaves the message, and asking again opens no second card")
    func lateCard() async throws {
        let (store, chat) = connected { $0.cardShows = false }
        write("/secret CHECKOUT_KEY", in: chat, store)
        store.sendChatMessage(threadId: chat)
        try await until("why it isn't there") { store.chatReplyDrafts[chat]?.problem != nil }
        #expect(store.chatReplyDrafts[chat]?.text == "/secret CHECKOUT_KEY")
        ChatEngine.with { state in
            state.turns[0]["secretCard"] = ["id": id32(), "name": "CHECKOUT_KEY", "label": "CHECKOUT_KEY", "chat": "Totals", "href": ""]
        }
        store.sendChatMessage(threadId: chat)
        try await until("the card") { store.chatReplyDrafts[chat]?.isEmpty == true }
        #expect(ChatEngine.with { $0.posts.count } == 1)
    }

    @Test("An older engine gets a message as before, and /secret says what to do")
    func olderEngine() async throws {
        let key = madeUpKey()
        let (store, chat) = connected(key) { $0.asks = false }
        write("/secret CHECKOUT_KEY", in: chat, store)
        store.sendChatMessage(threadId: chat)
        try await until("the words") { store.chatReplyDrafts[chat]?.problem != nil }
        #expect(store.chatReplyDrafts[chat]?.problem?.contains("Update Toolroll to add a secret here.") == true)
        #expect(ChatEngine.with { $0.posts.isEmpty })
        write("Use " + key, in: chat, store)
        store.sendChatMessage(threadId: chat)
        try await until("the message to go") { store.chatReplyDrafts[chat]?.isEmpty == true }
        #expect(ChatEngine.with { $0.posts.count } == 1)
    }

    @Test("A new chat keeps a key out of its title, and starts with the card")
    func newChat() async throws {
        let key = madeUpKey(), text = "Use " + key + " to list customers"
        let (store, chat) = connected(key)
        let (window, host) = onScreen(store)
        defer { window.close() }
        #expect(await store.startChatThread(prompt: text, project: "Shop") == nil)
        let waiting = try #require(store.selectedChatThreadId)
        try await until("the question") { store.pastedQuestion(in: waiting) != nil }
        #expect(store.chatThreads.first?.id == waiting && store.chatThreads.first?.title == "New chat")
        #expect(store.chatReplyDrafts[waiting]?.text == text)
        nothingKept(key, store)
        func boxes(_ view: NSView) -> [NSRect] { (view as? NSTextField).map { [$0.convert($0.bounds, to: nil)] } ?? view.subviews.flatMap(boxes) }
        try await until("the message box") { !boxes(host).isEmpty }
        host.layoutSubtreeIfNeeded()
        #expect(boxes(host).allSatisfy { host.bounds.contains($0) }, "The question pushed the message box out of the window")
        store.savePasted(in: waiting)
        try await until("the card") { store.chatReplyDrafts[chat]?.text == "Use STRIPE_KEY to list customers" }
        #expect(store.selectedChatThreadId == chat && !store.chatThreads.contains { $0.id == waiting })
        let turn = try #require(store.chatThreads.first { $0.id == chat }?.messages.last)
        try await until("the new chat on screen") { store.chatViews[chat] == 1 && store.chatViews[waiting] == 0 }
        #expect(store.secrets(in: chat).entry(for: turn.turnID ?? "")?.value == key)
        let posts = ChatEngine.with { $0.posts }
        #expect(posts.map(\.path) == ["/engine/direct-chats", "/engine/direct-chats"] && posts[1].form["prompt"] == "/secret STRIPE_KEY")
        nothingKept(key, store)
    }

    @Test("Closing a chat drops a message that holds a key, and an unsent chat with it")
    func closedChat() async throws {
        let key = madeUpKey()
        let (store, chat) = connected(key)
        write("Check the totals", in: chat, store)
        store.chatShown(chat)
        store.chatHidden(chat)
        #expect(store.chatReplyDrafts[chat]?.text == "Check the totals")
        write("Use " + key, in: chat, store)
        store.chatShown(chat)
        store.chatShown(chat)
        store.chatHidden(chat)
        #expect(store.chatReplyDrafts[chat]?.text == "Use " + key)
        store.chatHidden(chat)
        #expect(store.chatReplyDrafts[chat]?.isEmpty == true)
        #expect(await store.startChatThread(prompt: "Use " + key, project: "Shop") == nil)
        let waiting = try #require(store.selectedChatThreadId)
        store.chatShown(waiting)
        store.chatHidden(waiting)
        try await until("the unsent chat to go") { !store.chatThreads.contains { $0.id == waiting } }
        #expect(store.chatReplyDrafts[waiting] == nil)
    }

    @Test("With a real engine: a pasted key in a new chat, a card that is named, and both saved",
          .enabled(if: ProcessInfo.processInfo.environment["TOOLROLL_SECRET_ENGINE"] != nil))
    func realEngine() async throws {
        let engine = try JSONDecoder().decode(Engine.self, from: Data(#require(ProcessInfo.processInfo.environment["TOOLROLL_SECRET_ENGINE"]).utf8))
        let (store, _) = connected()
        store.chatThreads = []
        store.client = ToolrollClient(localSession: try await signedIn(engine))
        let key = madeUpKey(), typed = id32() + id32(), project = engine.dir + "/app"
        let (window, host) = onScreen(store)
        defer { window.close() }
        func picture(_ name: String) async throws {
            for (suffix, look) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
                window.appearance = NSAppearance(named: look)
                for _ in 0..<6 { try await Task.sleep(for: .milliseconds(50)); host.layoutSubtreeIfNeeded() }
                let image = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: image)
                try image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: engine.out + "/mac-\(name)-\(suffix).png"))
            }
        }
        func card() -> AgentChatMessage? { store.selectedChatThread?.messages.last { $0.secretCard != nil } }
        func answer(_ fields: [String: String]) async throws {
            let turn = try #require(card()), chat = try #require(store.selectedChatThreadId)
            try await store.client?.answerDirectSecret(threadId: chat, fields: fields.merging(["turn": turn.turnID!, "secretCard": turn.secretCard!.id]) { a, _ in a })
            await store.refreshDirectChatDetail(threadId: chat)
        }

        #expect(await store.startChatThread(prompt: "Use " + key + " to list customers \u{1F44B}", project: project, provider: .codex) == nil)
        try await until("the question") { store.selectedChatThreadId.flatMap { store.pastedQuestion(in: $0) } != nil }
        try await picture("1-pasted")
        nothingKept(key, store)
        store.savePasted(in: try #require(store.selectedChatThreadId))
        try await until("the card, filled in") { card()?.secretCard?.name == "STRIPE_KEY" }
        let chat = try #require(store.selectedChatThreadId), entry = try #require(store.secrets(in: chat).entry(for: card()?.turnID ?? ""))
        try await until("the rest in the box") { store.chatReplyDrafts[chat]?.text == "Use STRIPE_KEY to list customers \u{1F44B}" }
        #expect(entry.value == key)
        try await picture("2-card")
        nothingKept(key, store)
        let choice = try #require(card()?.secretCard?.choices.first { $0.needsValue })
        try await answer(["destination": choice.id, "secretValue": entry.value])
        try await picture("3-receipt")
        try await until("the agent to go on") { store.runningChatThreadIds.contains(chat) }
        store.stopChatThread(threadId: chat)
        try await until("the agent to stop") { !store.runningChatThreadIds.contains(chat) }
        store.notice = nil

        write("/secret " + typed, in: chat, store)
        store.sendChatMessage(threadId: chat)
        try await until("the card that asks for a name") { card()?.secretCard?.askName == true }
        try await picture("4-name")
        await #expect(throws: DirectSecretFailure.name) { try await answer(["secretName": "not a name"]) }
        try await answer(["secretName": "PAYMENTS_KEY"])
        #expect(card()?.secretCard?.name == "PAYMENTS_KEY" && card()?.secretCard?.askName != true)
        try await picture("5-named")
        try await answer(["destination": "decline"])
        nothingKept(key, store)
        nothingKept(typed, store)
        for one in try #require(FileManager.default.enumerator(atPath: engine.dir)).compactMap({ $0 as? String }) {
            guard let file = try? Data(contentsOf: URL(fileURLWithPath: engine.dir + "/" + one)) else { continue }
            #expect(file.range(of: Data(typed.utf8)) == nil, "What followed /secret is in \(one)")
            #expect(file.range(of: Data(key.utf8)) == nil, "The key is in \(one)")
        }
    }

    @Test("A draft that has held a key isn't saved again until it is empty, whatever is left in it")
    func savedDraft() throws {
        let key = madeUpKey(), name = "test.secret-entry.saved", id = ["AK", "IA", "Q3EGRZ7TWYDL2MNB"].joined(), word = "hunter2", half = String(key.prefix(30))
        let loose = (UUID().uuidString + UUID().uuidString).filter { $0 != "-" }.prefix(40)
        defer { UserDefaults.standard.removeObject(forKey: name) }
        func saved() -> String { UserDefaults.standard.data(forKey: name).map { String(decoding: $0, as: UTF8.self) } ?? "" }
        var draft = ComposerDraft()
        draft.restoreHistory(key: name)
        let edits: [[String]] = [
            ["Use " + key, "Use " + key.dropLast(), "Use " + half, "Check " + key.suffix(20), "Use STRIPE_KEY"],
            ["Use " + key, "Use " + half + " and " + madeUpKey(), "Use " + half + " and STRIPE_KEY"],
            [#"{"key":"\#(key)","url":"https://toolroll.dev"}"#, #"{"key":"\#(key.dropFirst(12))","url":"https://toolroll.dev"}"#],
            [id + " " + loose, String(loose)],
            ["https://shop:pa)" + word + "@db.internal/x", ")" + word + "@db.internal/x"],
            ["/secret STRIPE_KEY " + word, word],
        ]
        for texts in edits {
            for cutting in [false, true] {
                draft.text = "Check the totals"
                #expect(saved().contains("Check the totals"))
                for text in texts {
                    if cutting, text != texts[0] { draft.cutKey(leaving: text) } else { draft.text = text }
                    #expect(saved().isEmpty, "\(text.prefix(4)) \(text.count)")
                }
                if !cutting {
                    draft.stepHistory(redo: false)
                    #expect(draft.text == texts[texts.count - 2] && saved().isEmpty)
                    draft.stepHistory(redo: true)
                }
                draft.text = ""
                draft.text = "Check the footer"
                #expect(saved().contains("Check the footer") && !saved().contains(key.prefix(8)) && !saved().contains(loose) && !saved().contains(word))
                draft.cutKey(leaving: "")
            }
        }
        let older = #"{"text":"Use \#(half)","undo":["First","\#(key)"],"redo":[],"saved":\#(Date().timeIntervalSinceReferenceDate)}"#
        UserDefaults.standard.set(Data(older.utf8), forKey: name)
        var next = ComposerDraft()
        next.restoreHistory(key: name)
        #expect(next.text == "Use " + half && saved().isEmpty)
    }

    @Test("No eight characters of a key are saved, however its draft is edited")
    func randomEdits() {
        let key = madeUpKey(), name = "test.secret-entry.random", all = Array(key)
        let parts = (0...(all.count - 8)).map { String(all[$0..<($0 + 8)]) }
        defer { UserDefaults.standard.removeObject(forKey: name) }
        var draft = ComposerDraft(), written = 0
        draft.restoreHistory(key: name)
        for step in 0..<600 {
            var text = Array(draft.text)
            let from = Int.random(in: 0...text.count), to = Int.random(in: from...text.count)
            switch Int.random(in: 0..<8) {
            case 0: draft.text += "Use " + key
            case 1: draft.text = ""
            case 2, 3: draft.stepHistory(redo: Bool.random())
            case 4: draft.cutKey(leaving: String(text[..<from] + text[to...]))
            case 5:
                text.insert(contentsOf: " STRIPE_KEY ", at: from)
                draft.text = String(text)
            default:
                text.removeSubrange(from..<to)
                draft.text = String(text)
            }
            guard let data = UserDefaults.standard.data(forKey: name) else { continue }
            written += 1
            let saved = String(decoding: data, as: UTF8.self)
            guard let part = parts.first(where: saved.contains) else { continue }
            Issue.record("After edit \(step) the saved draft has a part of the key, from character \(parts.firstIndex(of: part) ?? 0)")
            return
        }
        #expect(written > 0, "Ordinary drafts are still saved")
    }
}
