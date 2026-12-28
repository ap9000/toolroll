import AppKit
import SwiftUI
import Testing
import ToolrollCore
import ToolrollSharedUI
@testable import ToolrollApp

@MainActor
@Test("Live work unfolds above the Lead draft and returns to the conversation")
func liveShelfJourney() async throws {
    let store = WorkbenchStore(demoMode: true)
    let history = (1...9).map { index in
        LeadMessage(id: index, role: "assistant", text: LeadWorkFixtures.answer.text, at: "2026-12-19T11:0\(index):00.000Z")
    }
    LeadWorkFixtures.open(store, history + [LeadWorkFixtures.question])
    let draft = "Which tests are still running?"
    store.workDraftText = draft
    let screen = Screen(WorkHomeView(store: store).frame(width: 880, height: 720).liveShelfBounds())
    defer { screen.close() }

    func until(_ condition: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(10)
        while !condition() {
            try #require(ContinuousClock.now < end)
            await Task.yield()
        }
    }

    func press(_ label: String) async throws {
        try await until { screen.press(label) }
    }

    func transcript(_ view: NSView?) -> NSScrollView? {
        if let scroll = view as? NSScrollView, scroll.documentVisibleRect.height > 200 { return scroll }
        return view?.subviews.lazy.compactMap(transcript).first
    }
    try await until {
        guard let scroll = transcript(screen.window.contentView), let document = scroll.documentView else { return false }
        return scroll.documentVisibleRect.minY > 300 && abs(document.frame.height - scroll.documentVisibleRect.maxY) < 2
    }
    let scroll = try #require(transcript(screen.window.contentView))
    let fullHeight = scroll.documentVisibleRect.height
    let summary = "3 live · 2 projects"
    #expect(!store.primaryShelf.selection.expanded)
    try await press(summary)
    try await until { shelfFrame("agent-clubhouse, Needs you, 1 waiting", in: screen.window.contentView) != nil }
    store.demoShelfSeen = true
    try await until { shelfFrame("agent-clubhouse, Review the plan, 1 waiting", in: screen.window.contentView) != nil }
    #expect(!MacLiveShelf(store: store).model.needsYou)
    try await press("toolroll, Start workflow on preset task creation")
    #expect(store.primaryShelf.selection.project == "toolroll")
    try await until {
        let root = screen.window.contentView
        guard let message = shelfFrame("You: " + LeadWorkFixtures.question.text, in: root),
              let header = shelfFrame("Back to projects", in: root),
              let send = shelfFrame("Ask " + store.leadChat.leadName, in: root) else { return false }
        return scroll.documentVisibleRect.height < fullHeight - 200 && !message.isEmpty && !send.isEmpty
            && message.minY >= header.maxY && header.minY > send.maxY
    }
    let first = store.primaryShelf.selection.lane
    try await press("#784 Release CI")
    #expect(first != nil && first != store.primaryShelf.selection.lane)
    try await press("Back to projects")
    #expect(store.primaryShelf.selection.expanded && store.primaryShelf.selection.project == nil)
    try await press(summary)
    #expect(!store.primaryShelf.selection.expanded)
    #expect(store.workDraftText == draft)
    try await until { abs(scroll.documentVisibleRect.height - fullHeight) < 1 }
    scroll.contentView.scroll(to: NSPoint(x: 0, y: scroll.documentVisibleRect.minY - 250))
    scroll.reflectScrolledClipView(scroll.contentView)
    try await until { shelfFrame("Jump to latest", in: screen.window.contentView) != nil }
    let reading = scroll.documentVisibleRect.minY
    let readingHeight = scroll.documentVisibleRect.height
    try await press(summary)
    try await until { scroll.documentVisibleRect.height < readingHeight - 180 }
    #expect(abs(scroll.documentVisibleRect.minY - reading) < 1)
    try await press("toolroll, Start workflow on preset task creation")
    try await until { scroll.documentVisibleRect.height < readingHeight - 210 }
    #expect(abs(scroll.documentVisibleRect.minY - reading) < 1)
    try await press("Fold shelf")
    try await until { abs(scroll.documentVisibleRect.height - readingHeight) < 1 }
    #expect(abs(scroll.documentVisibleRect.minY - reading) < 1)
    try await press("Jump to latest")
    try await until { abs(scroll.documentVisibleRect.height - fullHeight) < 1 }
    try await press(summary)
    try await press("toolroll, Start workflow on preset task creation")
    try await press("Ask " + store.leadChat.leadName)
    try await until { store.leadChat.messages.contains { $0.text == draft } }
    #expect(store.primaryShelf.selection.project == "toolroll")
    try await press("Fold shelf")
    #expect(!store.primaryShelf.selection.expanded)
    try await press(summary)
    try await until { shelfFrame("agent-clubhouse, Needs you, 1 waiting", in: screen.window.contentView) != nil }
    store.demoShelfSeen = true
    try await until { shelfFrame("agent-clubhouse, Review the plan, 1 waiting", in: screen.window.contentView) != nil }
    #expect(!MacLiveShelf(store: store).model.needsYou)
    try await press("toolroll, Start workflow on preset task creation")
    try await press("Modular Workflow Step")
    #expect(store.selectedChatThread?.title == "Modular Workflow Step")
    #expect(store.primaryShelf.selection.project == "toolroll")

    let other = MacShelfPane()
    func pane() -> some View {
        MacLiveShelf(store: store, pane: other).frame(width: 420, height: 320).shelfPane(store, other, focused: true)
    }
    let outgoing = Screen(pane())
    defer { outgoing.close() }
    try await until { other.mounted && store.ownsEscape(other) }
    let split = Screen(pane())
    try await until { other.mounts.count == 2 }
    #expect(!other.selection.expanded && !store.ownsEscape(store.primaryShelf))
    try await until { split.press(summary) }
    try await until { split.press("cadence, Running tests") }
    outgoing.window.contentView = nil
    try await until { other.mounts.count == 1 }
    #expect(store.ownsEscape(other) && other.capturesEscape && other.selection.project == "cadence")
    #expect(store.primaryShelf.selection.project == "toolroll")
    let escape = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
        windowNumber: split.window.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}",
        isARepeat: false, keyCode: 53))
    try await until { shelfFrame("Back to projects, cadence", in: split.window.contentView) != nil }
    if !split.window.performKeyEquivalent(with: escape) { split.window.sendEvent(escape) }
    try await until { other.selection.project == nil }
    #expect(other.capturesEscape && store.primaryShelf.selection.project == "toolroll")
    try await until { shelfFrame(summary, in: split.window.contentView) != nil }
    if !split.window.performKeyEquivalent(with: escape) { split.window.sendEvent(escape) }
    try await until { !other.capturesEscape }
    try await until { split.press(summary) }
    split.window.contentView = nil
    split.close()
    try await until { !other.capturesEscape && store.ownsEscape(store.primaryShelf) }
}

@MainActor
private func shelfFrame(_ label: String, in root: Any?) -> CGRect? {
    guard let node = root as? NSObject else { return nil }
    func read(_ name: String) -> Any? {
        node.responds(to: Selector((name))) ? node.perform(Selector((name)))?.takeUnretainedValue() : nil
    }
    if ["accessibilityLabel", "accessibilityTitle"].contains(where: { (read($0) as? String)?.hasPrefix(label) == true }) {
        return (node as AnyObject).accessibilityFrame?()
    }
    for child in read("accessibilityChildren") as? [Any] ?? [] {
        if let rect = shelfFrame(label, in: child) { return rect }
    }
    return nil
}

extension AccountSwitchTests {
    @Test("The workbench follows a run while the Lead draft stays open")
    func liveShelfPushes() async throws {
        let store = opened()
        store.workspaceMode = .workbench
        store.workDraftText = "Keep this draft"
        let shelf = MacLiveShelf(store: store)
        #expect(shelf.model.projects.isEmpty)
        let room = try #require(LiveStreamPolicy.workbenchRooms.first { $0 == "agents-live" })
        for (state, step, expected) in [("working", "Read", "Read"), ("working", "Test", "Test"),
                                        ("needs-you", "Test", "Needs you"), ("done", "Test", "")] {
            let tile: [String: Any] = ["runId": 12, "taskId": "a", "project": "Shop", "state": state,
                                       "current": ["text": step, "plan": ["items": [["text": step, "status": "active"]]]]]
            AccountEngine.with { $0.replies["/agents/live"] = ["tiles": [tile]] }
            await store.receiveLiveStreamSignal(.change(room: room), reconnecting: false)
            try await until("Shelf follows \(state)") { (shelf.model.projects.first?.detail ?? "") == expected }
            #expect(shelf.model.needsYou == (state == "needs-you"))
            #expect(store.workDraftText == "Keep this draft")
        }
        let tool = AgentChatToolEvent(name: "Read", detail: "Orders.swift", status: "running")
        let message = AgentChatMessage(role: .assistant, text: "", tools: [tool], isStreaming: true)
        store.chatThreads = [AgentChatThread(id: chat, title: "Orders", projectName: "Shop", provider: .codex,
                                            running: true, messages: [message])]
        #expect(shelf.model.projects.first?.detail == "Reading Orders.swift")
        #expect(shelf.model.projects.first?.lanes.first?.progress == "0/1 step")
        var streaming = try #require(store.chatThreads.first)
        let builds = store.shelfFeed.builds
        for token in "Reading orders" {
            streaming.messages[0].text.append(token)
            store.chats.replaceDetail(streaming)
            store.workDraftText.append(token)
            store.primaryShelf.selection.expanded.toggle()
            _ = shelf.model
        }
        #expect(store.shelfFeed.builds == builds)
        store.chatThreads = []
        #expect(shelf.model.projects.isEmpty)
    }
}

private struct LeadSheetWindow: View {
    @Bindable var store: WorkbenchStore

    var body: some View {
        WorkHomeView(store: store)
            .sheet(isPresented: $store.isNewLeadSheetOpen) {
                Text("New conversation").frame(width: 420, height: 240)
            }
    }
}

private final class ShelfLayoutHost: NSHostingView<LeadSheetWindow> {
    var layouts = 0

    override func layout() {
        layouts += 1
        super.layout()
    }
}

@MainActor
@Test("A sheet over a just-sent Lead message settles across the take-back clock tick")
func leadSheetLayouts() async throws {
    for expanded in [false, true] {
        let store = WorkbenchStore(demoMode: true)
        let history = (1...32).map {
            LeadMessage(id: $0, role: "assistant", text: LeadWorkFixtures.answer.text, at: LeadWorkFixtures.answer.at)
        }
        LeadWorkFixtures.open(store, history)
        store.primaryShelf.selection.expanded = expanded
        let host = ShelfLayoutHost(rootView: LeadSheetWindow(store: store))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 830, height: 710),
                              styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        host.sizingOptions = []
        window.contentView = host
        window.makeKeyAndOrderFront(nil)
        defer {
            if let child = window.attachedSheet { window.endSheet(child) }
            window.contentView = nil
            window.close()
        }

        func until(_ ready: () -> Bool) async throws {
            let deadline = ContinuousClock.now + .seconds(5)
            while !ready() && ContinuousClock.now < deadline {
                await Task.yield()
                host.layoutSubtreeIfNeeded()
            }
            try #require(ready())
        }
        func transcript(_ view: NSView) -> NSScrollView? {
            if let scroll = view as? NSScrollView, scroll.documentVisibleRect.height > 300 { return scroll }
            return view.subviews.lazy.compactMap(transcript).first
        }
        try await until { transcript(host)?.documentVisibleRect.minY ?? 0 > 500 }
        let scroll = try #require(transcript(host))
        let before = scroll.documentVisibleRect.minY
        let question = LeadMessage(id: 33, role: "operator", text: "Which checks are left?", at: Date.now.ISO8601Format())
        store.chats.sendingLeadMessage = question
        try await until { scroll.documentVisibleRect.minY > before + 200 }
        store.leadChat = LeadChatResponse(messages: history + [question], session: 7)
        store.chats.sendingLeadMessage = nil
        try await until { abs((scroll.documentView?.frame.height ?? 0) - scroll.documentVisibleRect.maxY) < 2 }

        host.layouts = 0
        store.isNewLeadSheetOpen = true
        window.setContentSize(NSSize(width: 830, height: 674))
        try await until { window.attachedSheet != nil }
        let sent = try #require(question.createdDate)
        let nextTick = sent.addingTimeInterval(LeadMessage.takeBackWindowSeconds - Double(question.takeBackRemainingSeconds()) + 2)
        try await until { host.layouts > 60 || Date.now >= nextTick }
        for height in [667, 673, 667, 673, 667, 710] {
            window.setContentSize(NSSize(width: 830, height: height))
            host.layoutSubtreeIfNeeded()
        }
        store.isNewLeadSheetOpen = false
        try await until { window.attachedSheet == nil }
        try await until { abs((scroll.documentView?.frame.height ?? 0) - scroll.documentVisibleRect.maxY) < 2 }
        #expect(host.layouts <= 60, "Shelf open \(expanded), \(host.layouts) layouts")
        #expect(store.primaryShelf.selection.expanded == expanded)
    }
}
