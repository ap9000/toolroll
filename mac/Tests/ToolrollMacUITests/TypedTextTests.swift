import AppKit
import SwiftUI
import Testing
@testable import ToolrollCore
@testable import ToolrollApp

@MainActor
extension AccountSwitchTests {
    private func box(_ view: NSView?) -> NSTextField? {
        if let field = view as? NSTextField, field.isEditable { return field }
        return view?.subviews.lazy.compactMap(box).first
    }

    private func write(_ text: String, on screen: Screen, into words: () -> String) async throws {
        try await until("the box") { box(screen.window.contentView) != nil }
        let field = try #require(box(screen.window.contentView))
        screen.window.makeFirstResponder(field)
        let editor = try #require(field.currentEditor() as? NSTextView)
        editor.insertText(text, replacementRange: editor.selectedRange())
        try await until("the words") { field.stringValue == text && (words() == text || words() == "?") }
    }

    private func enter(on screen: Screen) {
        (box(screen.window.contentView)?.currentEditor() as? NSTextView)?.insertNewline(nil)
    }

    private func pause() async throws { for _ in 0..<40 { try await Task.sleep(for: .milliseconds(5)) } }

    @Test("A first message that couldn't be sent is there again when its account returns", arguments: ["same", "alice", "sam"], ["busy", "key"])
    func firstMessageReturns(account: String, reply: String) async throws {
        let words = "Round the invoice " + UUID().uuidString, start = "/engine/direct-chats"
        var refused: [String: Any] = ["status": 400, "ok": false, "error": "This project is busy."]
        if reply == "key" { refused["status"] = 409; refused["pastedSecret"] = ["start": 0, "length": 5, "sendAnyway": "s"] }
        let store = opened([start: refused])
        let gear = store.preferredOrchestrationMode
        store.preferredOrchestrationMode = "chat"
        let screen = Screen(WorkHomeView(store: store)), saved = store.draftHistoryKey("home")
        defer { screen.close(); store.preferredOrchestrationMode = gear; UserDefaults.standard.removeObject(forKey: saved) }
        try await write(words, on: screen) { store.workDraftText }
        AccountEngine.with { $0.holds = start }
        enter(on: screen)
        try await until("the request") { sentBy(start) == ["alice"] }
        if account != "same" { connect(store, as: account) }
        AccountEngine.letGo()
        try await pause()
        if account == "sam" {
            #expect(store.workDraftText.isEmpty && store.notice == nil && store.chatThreads.isEmpty)
            connect(store, as: "alice")
            try await pause()
        }
        if reply == "busy" {
            #expect(store.workDraftText == words && (account == "sam" || store.workDraft.problem == "This project is busy."))
        } else {
            #expect(store.workDraftText.isEmpty && UserDefaults.standard.data(forKey: saved) == nil)
            #expect(store.chatReplyDrafts.values.map(\.text) == (account == "sam" ? [] : [words]))
        }
    }

    @Test("A new chat that couldn't start keeps its words and says why")
    func newWorkKeepsItsWords() async throws {
        let store = opened()
        store.client = nil
        store.isLocalSession = false
        let screen = Screen(NewWorkCanvasView(store: store))
        defer { screen.close() }
        try await write("Round the invoice", on: screen) { "?" }
        enter(on: screen)
        try await pause()
        #expect(box(screen.window.contentView)?.stringValue == "Round the invoice")
    }

    @Test("Words typed in one account are never in another account's box", arguments: ["Lead tab", "New work"], ["alice", "sam"])
    func boxStays(place: String, account: String) async throws {
        let store = opened(["/chat": ["ok": true, "words": "Sent."]])
        store.leadChat = LeadChatResponse(leadName: "Lead", canSend: true)
        store.inspectorTab = .lead
        let screen = place == "Lead tab" ? Screen(InspectorView(store: store)) : Screen(NewWorkCanvasView(store: store))
        defer { screen.close() }
        try await write("Alice's words", on: screen) { "?" }
        connect(store, as: account)
        store.leadChat = LeadChatResponse(leadName: "Lead", canSend: true)
        try await pause()
        #expect(box(screen.window.contentView)?.stringValue == (account == "alice" ? "Alice's words" : ""))
        enter(on: screen)
        try await pause()
        #expect(account == "alice" || AccountEngine.with { $0.posts.isEmpty })
    }

    @Test("Windows with typed words close when their account leaves, and stay when Toolroll first connects")
    func typedWindowsClose() {
        let store = opened()
        (store.isNewTaskSheetOpen, store.isAddProjectSheetOpen) = (true, true)
        connect(store, as: "alice")
        #expect(store.isNewTaskSheetOpen && store.isAddProjectSheetOpen)
        connect(store, as: "sam")
        #expect(!store.isNewTaskSheetOpen && !store.isAddProjectSheetOpen)
        let new = WorkbenchStore(profileStore: ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)), demoMode: false)
        (new.isNewTaskSheetOpen, new.isAddProjectSheetOpen) = (true, true)
        connect(new, as: "alice")
        #expect(new.isNewTaskSheetOpen && new.isAddProjectSheetOpen)
    }

    @Test("What was typed on Home after leaving the demo is there once Toolroll connects")
    func typedAfterDemo() {
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)), demoMode: true)
        store.workDraftText = "Demo words"
        store.leavePreviewForLocalWorkspace()
        #expect(store.workDraftText.isEmpty)
        store.workDraftText = "Round the invoice"
        connect(store, as: "alice")
        #expect(store.workDraftText == "Round the invoice")
        connect(store, as: "sam")
        #expect(store.workDraftText.isEmpty)
    }

    @Test("Dictation stays with the box it began in", arguments: ["alice", "sam"])
    func dictation(account: String) {
        let store = opened(), voice = VoiceDictationController.shared
        voice.bind(store: store)
        defer { voice.teardown() }
        store.workDraftText = "Alice's words"
        voice.beginDraft()
        voice.applyTranscriptToDraft("round")
        #expect(store.workDraftText == "Alice's words round")
        connect(store, as: account)
        voice.applyTranscriptToDraft("round the invoice")
        #expect(store.workDraftText == (account == "alice" ? "Alice's words round the invoice" : ""))
    }

    @Test("The shared browser takes an address or typed words only from the account it was opened in", arguments: ["alice", "sam"], ["press", "late page"])
    func sharedBrowser(account: String, moment: String) async throws {
        let page: [String: Any] = ["id": "b1", "profile": "default", "url": "http://a", "origin": "http://a", "title": "A", "width": 1, "height": 1, "takeover": true, "updatedAt": "now"]
        let store = opened(["/engine/browser/state": ["profiles": [], "activeSession": page, "onePasswordAvailable": false],
                            "/engine/browser/open": ["session": page], "/engine/browser/input": ["session": page]])
        store.isSharedBrowserSheetOpen = true
        if moment == "press" {
            await store.refreshSharedBrowser()
            #expect(store.sharedBrowserState?.activeSession?.id == "b1")
            let open = Task { await store.openSharedBrowser(profile: "default", url: "http://a") }
            let type = Task { await store.sendSharedBrowserInput(kind: "type", text: typed) }
            connect(store, as: account)
            await open.value
            await type.value
            #expect(sentBy("/engine/browser/open") == (account == "alice" ? ["alice"] : []) && passwordSent == (account == "alice"))
        } else {
            AccountEngine.with { $0.holds = "/engine/browser/state" }
            let read = Task { await store.refreshSharedBrowser() }
            try await until("the page") { AccountEngine.with { !$0.waiting.isEmpty } }
            connect(store, as: account)
            AccountEngine.letGo()
            await read.value
            #expect((store.sharedBrowserState == nil) == (account == "sam"))
        }
        #expect(account == "alice" || (store.sharedBrowserError == nil && store.sharedBrowserStatus == nil && !store.sharedBrowserBusy))
    }
}
