import AppKit
import SwiftUI
import Testing
@testable import ToolrollCore
@testable import ToolrollApp

private struct Asking: View {
    let store: WorkbenchStore
    let sent: (String) -> Void
    @State private var open = true
    var body: some View {
        Color.clear.frame(width: 700, height: 500).sheet(isPresented: $open) {
            StepUpConfirmationSheet(store: store, title: "Merge", message: "Confirm", confirmLabel: "Merge", onTouchID: nil) { sent($0); return "No." }
        }
    }
}

@MainActor
extension SecretEntryTests {
    private func sentBy(_ path: String) -> [String] { ChatEngine.with { $0.posts.filter { $0.path == path }.map(\.account) } }

    private func preview(_ chat: String) -> [String: Any] {
        ["version": 1, "threadId": chat, "mode": "ship", "canAutoMerge": true, "termsDigest": "d", "title": "Totals", "goal": "Round", "baseSha": "b",
         "branch": "totals", "changedFiles": ["a.swift"], "mergeSummary": "Merges"]
    }

    @Test("The Lead goes on after a project is added only for the person who asked", arguments: ["alice", "sam"])
    func leadGoesOn(account: String) async throws {
        let (store, _) = connected()
        connect(store, as: "alice")
        ChatEngine.with {
            $0.others = ["/projects/open": ["ok": true, "words": "Added."], "/engine/projects": ["projects": []], "/chat": ["ok": true], "/engine/chat": ["leadName": "Lead"]]
            $0.holds = "/engine/projects"
        }
        store.leadChat = LeadChatResponse(canSend: true, messages: [LeadMessage(id: 1, role: "user", text: "Fix Alice's totals", at: "now")])
        await store.openLeadLink(LeadChatLink(label: "Add a project", href: "/projects"))
        let asked = store.chats
        let adding = Task { await store.addLocalProject(path: "/tmp/shop") }
        try await until("the project") { store.activeProject == "shop" }
        connect(store, as: account)
        ChatEngine.with { $0.others["/engine/projects"] = ["projects": [["name": "shop", "path": "/tmp/shop"]]] }
        ChatEngine.letGo()
        await adding.value
        #expect(sentBy("/chat") == (account == "alice" ? ["alice"] : []))
        #expect((asked.pendingLeadResumePrompt == nil) == (account == "alice"))
        #expect(store.chats.pendingLeadResumePrompt == nil && !store.workDraftText.contains("Alice"))
    }

    @Test("A task note goes only through the account it was written in", arguments: ["alice", "sam"])
    func noteStays(account: String) async throws {
        let (store, _) = connected()
        connect(store, as: "alice")
        ChatEngine.with { $0.others = ["/t/tax/steer": ["ok": true, "words": "Saved."]] }
        store.chats.taskSteerDrafts["tax"] = ComposerDraft(text: "Keep cents")
        let written = store.chats, send = store.submitSteerDraft(taskId: "tax")
        connect(store, as: account)
        await send?.value
        #expect(sentBy("/t/tax/steer") == (account == "alice" ? ["alice"] : []))
        #expect(written.taskSteerDrafts["tax"]?.text == (account == "alice" ? "" : "Keep cents"))
        #expect(account == "alice" || store.chats.taskSteerDrafts.isEmpty)
    }

    @Test("Merging a chat sends the password only where its window was opened", arguments: ["alice", "sam"], ["preview", "typing"])
    func mergeStays(account: String, moment: String) async throws {
        let (store, chat) = connected(), typed = madeUpKey()
        connect(store, as: "alice")
        let path = "/engine/direct-chats/" + chat
        ChatEngine.with { $0.others = [path + "/ship-preview": preview(chat), path + "/ship": ["ok": true, "said": "Shipped."]] }
        await store.openChatShipSheet(threadId: chat)
        try #require(store.chatShipPreview != nil && store.isChatShipSheetOpen)
        if moment == "typing" { connect(store, as: account) } else { ChatEngine.with { $0.waits = true } }
        let ship = Task {
            if moment == "preview" { await store.reloadChatShipPreview(mode: "ship", title: "New title", goal: "Round") }
            return await store.executeChatShip(mode: "ship", title: "New title", goal: "Round", password: typed)
        }
        if moment == "preview" {
            try await until("the preview") { sentBy(path + "/ship-preview").count == 2 }
            connect(store, as: account)
            ChatEngine.letGo()
        }
        #expect(await ship.value == false)
        #expect(ChatEngine.with { !$0.posts.contains { $0.raw.contains(typed) } })
        #expect(!store.isChatShipSheetOpen && store.chatShipPreview == nil)
        #expect(store.notice?.message.contains(typed) != true)
    }

    @Test("Allowing an agent's request sends the password only where it was typed", arguments: ["alice", "sam"])
    func requestStays(account: String) async throws {
        let (store, _) = connected(), typed = madeUpKey(), digest = String(repeating: "a", count: 32)
        connect(store, as: "alice")
        let setting = #"{"mode":"open","hosts":[],"loopback":"on"}"#
        let terms = #"{"id":"r1","repo":"/shop","digest":"\#(digest)","words":["Allow"],"change":{"add":[],"remove":[]},"before":\#(setting),"after":\#(setting)}"#
        let page = "<div data-agent-request=\"r1\" data-agent-request-digest=\"\(digest)\" data-agent-request-terms=\"\(terms.replacingOccurrences(of: "\"", with: "&quot;"))\"></div>"
        ChatEngine.with { ($0.others, $0.holds) = (["/settings/project": ["html": page], "/settings/project/network": ["ok": true]], "/settings/project") }
        let request = AgentRequest(id: "r1", kind: .network, repo: "/shop", projectName: "Shop", requester: "Claude", summary: "s", why: "w", params: .init())
        let allowing = Task { await store.readAndApproveAgentRequest(request, typedPassword: typed) }
        try await until("the request") { ChatEngine.with { !$0.waiting.isEmpty } }
        connect(store, as: account)
        ChatEngine.letGo()
        _ = await allowing.value
        #expect(sentBy("/settings/project/network").isEmpty)
        #expect(ChatEngine.with { !$0.posts.contains { $0.raw.contains(typed) } })
    }

    @Test("Switching accounts closes open confirmations, and signing in again as the same person doesn't", arguments: ["alice", "sam"])
    func confirmationsClose(account: String) async throws {
        let (store, chat) = connected()
        connect(store, as: "alice")
        let thread = AgentChatThread(id: chat, title: "Alice's chat", projectName: "Shop", branch: "totals", provider: .claude, modelId: "opus", messages: [])
        ChatEngine.with { $0.others = ["/engine/direct-chats/\(chat)/ship-preview": preview(chat)] }
        await store.openChatShipSheet(threadId: chat)
        store.chatDeleteConfirmationThread = thread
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
        connect(store, as: account)
        let open = [store.isChatShipSheetOpen, store.chatShipPreview != nil, store.chatDeleteConfirmationThread != nil, store.pendingCancel != nil,
                    store.pendingModelPick != nil, store.modelPickerTaskId != nil, store.modelPasswordPrompt != nil, store.isProjectSettingsOpen,
                    store.isForkSheetOpen, store.isNewLeadSheetOpen, store.isSetPasswordOpen, store.isPhonePairSheetOpen, store.isSharedBrowserSheetOpen]
        #expect(open == Array(repeating: account == "alice", count: open.count))
    }

    @Test("The password window closes with the account and sends nothing", arguments: ["alice", "sam"])
    func passwordWindow(account: String) async throws {
        let (store, _) = connected(), typed = madeUpKey()
        connect(store, as: "alice")
        var sent: [String] = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 700, height: 500), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: Asking(store: store) { sent.append($0) })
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
        connect(store, as: account)
        if account == "sam" { try await until("the window to close") { window.attachedSheet == nil } }
        else { try await until("the password") { !sent.isEmpty } }
        #expect(sent == (account == "alice" ? [typed] : []))
    }

    @Test("Archiving several tasks stops when the account changes", arguments: ["alice", "sam"])
    func archiveStops(account: String) async throws {
        let (store, _) = connected()
        connect(store, as: "alice")
        ChatEngine.with { ($0.waits, $0.others) = (true, ["/t/a/archive": ["ok": true, "words": "Archived."], "/t/b/archive": ["ok": true, "words": "Archived."]]) }
        let rows = ["a", "b"].map { WorkRow(id: $0, title: "Alice's " + $0, status: .finished, word: "Done") }
        let archiving = Task { await store.archiveTasks(rows) }
        try await until("the first") { sentBy("/t/a/archive").count == 1 }
        connect(store, as: account)
        ChatEngine.letGo()
        await archiving.value
        #expect(sentBy("/t/b/archive") == (account == "alice" ? ["alice"] : []))
        #expect((store.notice == nil) == (account == "sam"))
    }

    @Test("Pausing a workflow with several triggers stops when the account changes", arguments: ["alice", "sam"])
    func workflowStops(account: String) async throws {
        let (store, _) = connected()
        connect(store, as: "alice")
        ChatEngine.with { ($0.waits, $0.others) = (true, ["/flows/7/triggers/1/pause": ["ok": true], "/flows/7/triggers/2/pause": ["ok": true]]) }
        let trigger = { (id: Int) in ["id": id, "kind": "schedule", "words": "Daily", "state": "on", "failures": 0, "canPress": false, "canCheck": true] as [String: Any] }
        let flow: [String: Any] = ["id": 7, "name": "Alice's flow", "group": "on", "starts": "Daily", "waiting": 0, "inProgress": 0, "triggers": [trigger(1), trigger(2)]]
        let automation = try JSONDecoder().decode(Automation.self, from: JSONSerialization.data(withJSONObject: flow))
        let pausing = Task { await store.toggleAutomation(automation) }
        try await until("the first") { sentBy("/flows/7/triggers/1/pause").count == 1 }
        connect(store, as: account)
        ChatEngine.letGo()
        await pausing.value
        #expect(sentBy("/flows/7/triggers/2/pause") == (account == "alice" ? ["alice"] : []))
        #expect((store.notice == nil) == (account == "sam"))
    }

    @Test("What one account's Lead answers late never shows in another", arguments: ["alice", "sam"], ["read", "take back", "stop"])
    func lateLead(account: String, kind: String) async throws {
        let (store, _) = connected()
        connect(store, as: "alice")
        store.leadChat = LeadChatResponse(leadName: "Alice's Lead", canSend: true, busy: true)
        let path = ["read": "/engine/chat", "take back": "/engine/chat/take-back", "stop": "/chat/mate/stop"][kind]!
        ChatEngine.with { $0.others = [path: ["ok": true, "restoredText": "Alice's words"]].merging(["/engine/chat": ["leadName": "Alice's Lead"]]) { $1 } }
        ChatEngine.with { $0.holds = path }
        let mine = store.chats
        let reading = Task {
            switch kind {
            case "read": await store.refreshLeadChat()
            case "take back": _ = await store.takeBackLeadMessage(messageId: 1)
            default: await store.stopLeadTurn()
            }
        }
        try await until("the request") { ChatEngine.with { !$0.waiting.isEmpty } }
        connect(store, as: account)
        ChatEngine.with { $0.others["/engine/chat"] = ["leadName": account == "alice" ? "Alice's Lead" : "Sam's Lead"] }
        ChatEngine.letGo()
        await reading.value
        #expect(account == "alice" || (store.leadChat.leadName != "Alice's Lead" && store.workDraftText.isEmpty && store.leadDraftSeed == nil && store.notice == nil))
        if kind == "take back" { #expect(mine.home.text == "Alice's words") }
    }
}
