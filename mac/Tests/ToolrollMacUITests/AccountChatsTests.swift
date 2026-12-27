import AppKit
import SwiftUI
import Testing
@testable import ToolrollApp
@testable import ToolrollCore

@MainActor
@Suite("What was typed stays with its account", .serialized)
struct AccountChatsTests {
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("tr-" + UUID().uuidString)
    private let key = ["sk_", "live_", "a1B2" + UUID().uuidString.replacingOccurrences(of: "-", with: "")].joined()

    private func launched() -> WorkbenchStore {
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles")), demoMode: false,
                                   pageDraftDirectory: root.appendingPathComponent("drafts"))
        store.activeProfile = ConnectionProfile(name: "local", origin: "http://launch." + UUID().uuidString, account: "local", token: "", label: "", isDemo: false)
        return store
    }

    private func join(_ store: WorkbenchStore, _ account: String, install: String = "orders.db", port: Int = 9) async {
        await store.adoptConnectedLocalSession(.init(origin: "http://127.0.0.1:\(port)", account: account, cookieHeader: "tr_s=a", csrf: "c", key: "k", epoch: "e",
                                                     databasePath: root.appendingPathComponent(install).path), silent: true)
    }

    private func pair(_ store: WorkbenchStore, _ account: String, workspace: String? = nil) async {
        await store.savePairedProfile(ConnectionProfile(name: account, origin: "http://127.0.0.1:9", account: account, token: "t", workspaceId: workspace, label: "", isDemo: false))
    }

    private func homeKey(_ account: String, install: String = "orders.db") -> String {
        "toolroll.draft." + [root.appendingPathComponent(install).path, account, "home"].map { "\($0.utf8.count):\($0)" }.joined()
    }

    private func saved(_ key: String) -> String { UserDefaults.standard.data(forKey: key).map { String(decoding: $0, as: UTF8.self) } ?? "" }

    private func save(_ text: String, for key: String) {
        var draft = ComposerDraft()
        draft.restoreHistory(key: key)
        draft.text = text
    }

    private func forget() {
        for name in UserDefaults.standard.dictionaryRepresentation().keys where name.contains(root.path) || name.contains("http://launch.") {
            UserDefaults.standard.removeObject(forKey: name)
        }
    }

    private func until(_ what: String, _ ready: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(10)
        while !ready() {
            try #require(ContinuousClock.now < end, "Never: \(what)")
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    private func settle(_ host: NSView? = nil) async throws {
        for _ in 0..<20 { host?.layoutSubtreeIfNeeded(); try await Task.sleep(for: .milliseconds(5)) }
    }

    private func onHome(_ store: WorkbenchStore) async throws -> (NSWindow, NSView) {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 820), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: WorkHomeView(store: store))
        host.sizingOptions = []
        window.contentView = host
        window.makeKeyAndOrderFront(nil)
        try await settle(host)
        return (window, host)
    }

    @Test("What was typed on Home before Toolroll ran is there once it does, and the saved draft returns after it", arguments: ["typed", "chat", "task"])
    func launchText(sent: String) async throws {
        defer { forget() }
        for (text, earlier) in [("Round the invoice", ""), ("Round the invoice", "Check the totals"), ("Use " + key, "Check the totals")] {
            let store = launched(), install = UUID().uuidString, home = homeKey("alice", install: install)
            if !earlier.isEmpty { save(earlier, for: home) }
            let (window, host) = try await onHome(store)
            defer { window.close() }
            let offline = store.draftHistoryKey("home")
            store.workDraftText = text
            switch sent {
            case "chat":
                let begun = store.workDraft.begin(), attempt = try #require(begun)
                let outcome = await store.startChatThread(prompt: text, project: nil, requestID: attempt.key, fromHome: true, from: store.sender)
                store.workDraft.finish(attempt, outcome)
                #expect(store.workDraft.problem != nil)
            case "task":
                await store.submitTaskDraft(store.homeDraft, project: nil, planFirst: true)?.value
                #expect(store.workDraft.problem != nil)
            default: break
            }
            await join(store, "alice", install: install)
            try await settle(host)
            #expect(store.workDraftText == text && saved(offline).isEmpty)
            #expect(saved(home).contains(text) == !text.contains(key) && (earlier.isEmpty || saved(home).contains(earlier)))
            var next = ComposerDraft()
            next.restoreHistory(key: home)
            #expect(next.text == (text.contains(key) ? earlier : text))

            let begun = store.workDraft.begin(), attempt = try #require(begun)
            store.workDraft.finish(attempt, .sent)
            #expect(store.workDraftText == earlier && (earlier.isEmpty || saved(home).contains(earlier)))
            #expect(!saved(home).contains(text) && !saved(home).contains(key))
        }
    }

    @Test("Only the first account after launch gets it, whatever comes in between")
    func launchTextOnce() async throws {
        defer { forget() }
        let text = "Use " + key
        let paired = launched()
        paired.workDraftText = text
        await pair(paired, "alice")
        #expect(paired.workDraftText == text)
        await pair(paired, "sam")
        #expect(paired.workDraftText.isEmpty, "Neither has a workspace id")

        let store = launched()
        await join(store, "alice")
        store.workDraftText = text
        store.client = nil
        await join(store, "sam")
        #expect(store.workDraftText.isEmpty)
        store.workDraftText = text
        await store.switchProfile(name: "demo")
        #expect(store.workDraftText.isEmpty)
        store.workDraftText = text
        await join(store, "alice")
        #expect(store.workDraftText.isEmpty)

        let demo = launched()
        await demo.switchProfile(name: "demo")
        demo.workDraftText = text
        await join(demo, "alice")
        #expect(demo.workDraftText.isEmpty)
    }

    @Test("The same install at another address keeps everything, and another account there gets nothing")
    func anotherPort() async throws {
        defer { forget() }
        let store = launched(), text = "Use " + key, rows = #"{"rows":[{"id":"tax","title":"Tax","status":"needs"}]}"#
        func fill() throws {
            store.workDraftText = text
            store.chatReplyDrafts["c"] = ComposerDraft(text: text)
            store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(rows.utf8))
        }
        func kept() -> [Bool] { [store.workDraftText == text, store.chatReplyDrafts["c"]?.text == text, !store.workRowsResponse.rows.isEmpty] }
        await join(store, "alice")
        try fill()
        await join(store, "alice", port: 10)
        #expect(kept() == [true, true, true])
        await join(store, "sam", port: 9)
        #expect(kept() == [false, false, false])
        try fill()
        await join(store, "sam", install: "other.db", port: 9)
        #expect(kept() == [false, false, false])
        await pair(store, "sam", workspace: "w1")
        try fill()
        await store.savePairedProfile(ConnectionProfile(name: "sam", origin: "http://127.0.0.1:10", account: "sam", token: "t", workspaceId: "w1", label: "", isDemo: false))
        #expect(kept() == [false, false, false])
    }

    @Test("What was typed for a task or a review stays behind too")
    func typedElsewhere() async throws {
        defer { forget() }
        let store = launched()
        await join(store, "alice")
        store.chats.taskSteerDrafts["tax"] = ComposerDraft(text: "Use " + key)
        store.queueChatReviewComment(threadId: "c", comment: InlineDiffComment(path: "a.swift", line: 1, text: "Use " + key))
        await join(store, "sam")
        #expect(store.chats.taskSteerDrafts.isEmpty && store.chats.pendingChatReviewComments.isEmpty)
    }

    @Test("The Home box on screen changes with the account, and Undo doesn't bring back the other one's words")
    func homeBox() async throws {
        defer { forget() }
        let store = launched()
        await join(store, "alice")
        let (window, host) = try await onHome(store)
        defer { window.close() }
        func box(_ view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable { return field }
            return view.subviews.lazy.compactMap(box).first
        }
        let field = try #require(box(host))
        func type(_ text: String) async throws {
            window.makeFirstResponder(field)
            let editor = try #require(field.currentEditor() as? NSTextView)
            editor.insertText(text, replacementRange: editor.selectedRange())
            try await settle(host)
        }
        func undo(menu: Bool = false, redo: Bool = false, printed: String = "z") async throws {
            let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: redo ? [.command, .shift] : .command, timestamp: 0, windowNumber: window.windowNumber,
                                                      context: nil, characters: "z", charactersIgnoringModifiers: redo ? printed.uppercased() : printed, isARepeat: false, keyCode: 6))
            try await until("Undo to reach the box") { window.performKeyEquivalent(with: event) }
            if menu, let own = field.currentEditor()?.undoManager, own.canUndo { own.undo() }
            try await settle(host)
        }
        try await type("Alice's words")
        try await until("the words") { store.workDraftText == "Alice's words" }
        try await undo(printed: "\u{44F}")
        try await until("the box to empty") { store.workDraftText.isEmpty && field.stringValue.isEmpty }
        try await undo(redo: true)
        try await until("the words again") { store.workDraftText == "Alice's words" }

        await join(store, "sam")
        try await settle(host)
        #expect(store.workDraftText.isEmpty && field.stringValue.isEmpty)
        #expect(field.currentEditor() != nil, "The box keeps the cursor")
        for menu in [false, true, true] { try await undo(menu: menu) }
        #expect(store.workDraftText.isEmpty && field.stringValue.isEmpty)
        try await type("Sam's words")
        #expect(store.workDraftText == "Sam's words" && saved(homeKey("sam")).contains("Sam's words"))
        #expect(saved(homeKey("alice")).contains("Alice's words") && !saved(homeKey("alice")).contains("Sam"))

        await join(store, "alice")
        try await settle(host)
        #expect(field.stringValue == "Alice's words" && store.workDraftText == "Alice's words")
    }
}
