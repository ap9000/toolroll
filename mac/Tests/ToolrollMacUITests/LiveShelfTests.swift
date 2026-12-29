import AppKit
import SwiftUI
import Testing
import os
import ToolrollCore
import ToolrollSharedUI
@testable import ToolrollApp

@MainActor
@Test("Live work unfolds above the Lead draft and returns to the conversation")
func liveShelfJourney() async throws {
    try await checkShelfJourney(animated: false)
}

@MainActor
@Test("The Lead shelf keeps the reading position while animating in a window",
      .enabled(if: ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_OUT"] != nil))
func animatedLiveShelfJourney() async throws {
    try await checkShelfJourney(animated: true)
}

@MainActor
private func checkShelfJourney(animated: Bool) async throws {
    let store = WorkbenchStore(demoMode: true)
    let history = (1...9).map { index in
        LeadMessage(id: index, role: "assistant", text: LeadWorkFixtures.answer.text, at: "2026-12-19T11:0\(index):00.000Z")
    }
    LeadWorkFixtures.open(store, history + [LeadWorkFixtures.question])
    let draft = "Which tests are still running?"
    store.workDraftText = draft
    let screen = Screen(
        WorkHomeView(store: store).frame(width: 880, height: 720).liveShelfBounds()
            .transaction { if !animated { $0.animation = nil } }
    )
    defer { screen.close() }

    func until(_ what: String, _ condition: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(10)
        while !condition() {
            try #require(ContinuousClock.now < end, "Waiting for \(what)")
            await Task.yield()
        }
    }

    func press(_ label: String) async throws {
        try await until("button \(label)") { screen.press(label) }
    }

    func transcript(_ view: NSView?) -> NSScrollView? {
        if let scroll = view as? NSScrollView, scroll.documentVisibleRect.height > 200 { return scroll }
        return view?.subviews.lazy.compactMap(transcript).first
    }
    func atEnd(_ scroll: NSScrollView?) -> Bool {
        guard let scroll, let document = scroll.documentView else { return false }
        return scroll.documentVisibleRect.minY > 300 && abs(document.frame.height - scroll.documentVisibleRect.maxY) < 2
    }
    let summary = "3 live · 2 projects"
    #expect(store.primaryShelf.selection.expanded)
    try await until("the open shelf above the Lead transcript") {
        shelfFrame("toolroll, ", in: screen.window.contentView) != nil && atEnd(transcript(screen.window.contentView))
    }
    let openHeight = try #require(transcript(screen.window.contentView)).documentVisibleRect.height
    try await press(summary)
    #expect(!store.primaryShelf.selection.expanded)
    try await until("the folded shelf to give the Lead transcript its height back") {
        guard let scroll = transcript(screen.window.contentView) else { return false }
        return scroll.documentVisibleRect.height > openHeight + 100 && atEnd(scroll)
    }
    let scroll = try #require(transcript(screen.window.contentView))
    let fullHeight = scroll.documentVisibleRect.height
    try await press(summary)
    try await until("the unseen waiting project") { shelfFrame("Make the refresh cookie strict, agent-clubhouse · Needs you, 1 waiting", in: screen.window.contentView) != nil }
    store.demoShelfSeen = true
    try await until("the waiting project after opening it") { shelfFrame("Make the refresh cookie strict, agent-clubhouse · Review the plan, 1 waiting", in: screen.window.contentView) != nil }
    #expect(!MacLiveShelf(store: store).model.needsYou)
    try await press("toolroll, Start workflow on preset task creation")
    #expect(store.primaryShelf.selection.project == "toolroll")
    try await until("the latest message above the steps and Send below them") {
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
    try await until("the folded height after leaving the project") { abs(scroll.documentVisibleRect.height - fullHeight) < 1 }
    scroll.contentView.scroll(to: NSPoint(x: 0, y: scroll.documentVisibleRect.minY - 250))
    scroll.reflectScrolledClipView(scroll.contentView)
    try await until("Jump to latest after scrolling up") { shelfFrame("Jump to latest", in: screen.window.contentView) != nil }
    let reading = scroll.documentVisibleRect.minY
    let readingHeight = scroll.documentVisibleRect.height
    try await press(summary)
    try await until("the project list while reading earlier messages") { scroll.documentVisibleRect.height < readingHeight - 180 }
    #expect(abs(scroll.documentVisibleRect.minY - reading) < 1)
    try await press("toolroll, Start workflow on preset task creation")
    try await until("the steps while reading earlier messages") { scroll.documentVisibleRect.height < readingHeight - 210 }
    #expect(abs(scroll.documentVisibleRect.minY - reading) < 1)
    try await press("Fold shelf")
    try await until("the original height while reading earlier messages") { abs(scroll.documentVisibleRect.height - readingHeight) < 1 }
    #expect(abs(scroll.documentVisibleRect.minY - reading) < 1)
    try await press("Jump to latest")
    try await until("the full height after jumping to the latest message") { abs(scroll.documentVisibleRect.height - fullHeight) < 1 }
    try await press(summary)
    try await press("toolroll, Start workflow on preset task creation")
    try await press("Ask " + store.leadChat.leadName)
    try await until("the draft in the Lead transcript") { store.leadChat.messages.contains { $0.text == draft } }
    #expect(store.primaryShelf.selection.project == "toolroll")
    try await press("Fold shelf")
    #expect(!store.primaryShelf.selection.expanded)
    #expect(!MacLiveShelf(store: store).model.needsYou)
    store.demoShelfSeen = false
    try await press(summary)
    try await until("a new unseen question after sending") { shelfFrame("Make the refresh cookie strict, agent-clubhouse · Needs you, 1 waiting", in: screen.window.contentView) != nil }
    store.demoShelfSeen = true
    try await until("the new question after opening it") { shelfFrame("Make the refresh cookie strict, agent-clubhouse · Review the plan, 1 waiting", in: screen.window.contentView) != nil }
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
    try await until("the outgoing pane to own Escape") { other.mounted && store.ownsEscape(other) }
    let split = Screen(pane())
    try await until("both shelf views to be mounted") { other.mounts.count == 2 }
    #expect(other.selection.expanded && !store.ownsEscape(store.primaryShelf))
    try await until("the split pane to open cadence") { split.press("Check the build, cadence · Running tests") }
    outgoing.window.contentView = nil
    try await until("the outgoing shelf to unmount") { other.mounts.count == 1 }
    #expect(store.ownsEscape(other) && other.capturesEscape && other.selection.project == "cadence")
    #expect(store.primaryShelf.selection.project == "toolroll")
    let escape = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
        windowNumber: split.window.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}",
        isARepeat: false, keyCode: 53))
    try await until("the cadence header before Escape") { shelfFrame("Back to projects, cadence", in: split.window.contentView) != nil }
    if !split.window.performKeyEquivalent(with: escape) { split.window.sendEvent(escape) }
    try await until("Escape to return to projects") { other.selection.project == nil }
    #expect(other.capturesEscape && store.primaryShelf.selection.project == "toolroll")
    try await until("the summary before a second Escape") { shelfFrame(summary, in: split.window.contentView) != nil }
    if !split.window.performKeyEquivalent(with: escape) { split.window.sendEvent(escape) }
    try await until("Escape to fold the split shelf") { !other.capturesEscape }
    try await until("the split shelf to reopen") { split.press(summary) }
    split.window.contentView = nil
    split.close()
    try await until("Escape to return to the primary pane") { !other.capturesEscape && store.ownsEscape(store.primaryShelf) }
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
    var now: Date
    let lastTick = OSAllocatedUnfairLock<Date?>(initialState: nil)

    var body: some View {
        WorkHomeView(store: store)
            .environment(\.liveShelfClock, { [now, lastTick] in
                lastTick.withLock { $0 = now }
                return now
            })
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
@Test("Resizing a Lead chat after sending settles across the take-back clock tick",
      .enabled(if: ProcessInfo.processInfo.environment["TOOLROLL_LAYOUT_COUNT"] != nil))
func leadResizeLayouts() async throws {
    try await checkLeadLayouts(presentSheet: false)
}

@MainActor
@Test("A sheet over a just-sent Lead message settles across the take-back clock tick",
      .enabled(if: ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_OUT"] != nil))
func leadSheetLayouts() async throws {
    try await checkLeadLayouts(presentSheet: true)
}

@MainActor
private func checkLeadLayouts(presentSheet: Bool) async throws {
    for expanded in [false, true] {
        let store = WorkbenchStore(demoMode: true)
        let history = (1...32).map {
            LeadMessage(id: $0, role: "assistant", text: LeadWorkFixtures.answer.text, at: LeadWorkFixtures.question.at)
        }
        LeadWorkFixtures.open(store, history)
        store.primaryShelf.selection.expanded = expanded
        let question = LeadMessage(id: 33, role: "operator", text: "Which checks are left?", at: LeadWorkFixtures.answer.at)
        let sent = try #require(question.createdDate)
        let host = ShelfLayoutHost(rootView: LeadSheetWindow(store: store, now: sent))
        let bounds = NSRect(x: 0, y: 0, width: 830, height: 710)
        let window = NSWindow(contentRect: bounds,
                              styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        host.sizingOptions = []
        host.frame = bounds
        if presentSheet {
            window.contentView = host
            window.makeKeyAndOrderFront(nil)
        } else {
            let container = NSView()
            window.contentView = container
            container.addSubview(host)
            window.alphaValue = 0
            window.ignoresMouseEvents = true
            window.orderFront(nil)
        }
        func resize(to height: CGFloat) {
            let size = NSSize(width: bounds.width, height: height)
            if presentSheet { window.setContentSize(size) } else { host.setFrameSize(size) }
            host.layoutSubtreeIfNeeded()
        }
        defer {
            if let child = window.attachedSheet { window.endSheet(child) }
            window.contentView = nil
            window.close()
        }

        func transcript(_ view: NSView) -> NSScrollView? {
            if let scroll = view as? NSScrollView, (scroll.documentView?.frame.height ?? 0) > 500 { return scroll }
            return view.subviews.lazy.compactMap(transcript).first
        }
        func until(_ what: String, _ ready: () -> Bool) async throws {
            let deadline = ContinuousClock.now + .seconds(5)
            repeat {
                host.layoutSubtreeIfNeeded()
                if ready() { return }
                await Task.yield()
            } while ContinuousClock.now < deadline
            host.layoutSubtreeIfNeeded()
            let scroll = transcript(host)
            let rect = scroll?.documentVisibleRect ?? .zero
            let height = scroll?.documentView?.frame.height ?? 0
            let detail = scroll == nil ? "no long document in host \(host.bounds)" :
                "visible \(rect), document \(height), end gap \(height - rect.maxY)"
            try #require(ready(), "Waiting for \(what), shelf open \(expanded), \(detail), \(host.layouts) layouts")
        }
        func quiet() async {
            var idle = 0
            while idle < 20, host.layouts <= 200 {
                let before = host.layouts
                await Task.yield()
                host.layoutSubtreeIfNeeded()
                idle = host.layouts == before ? idle + 1 : 0
            }
        }
        func atEnd(_ scroll: NSScrollView) -> Bool {
            guard let document = scroll.documentView else { return false }
            return abs(document.frame.height - scroll.documentVisibleRect.maxY) < 2
        }
        try await until("history scrolled past 500 points and within 2 points of the end") {
            guard let scroll = transcript(host) else { return false }
            return scroll.documentVisibleRect.minY > 500 && atEnd(scroll)
        }
        let scroll = try #require(transcript(host))
        let before = scroll.documentVisibleRect.minY
        store.chats.sendingLeadMessage = question
        try await until("the sent question to scroll past \(before + 200)") { scroll.documentVisibleRect.minY > before + 200 }
        store.leadChat = LeadChatResponse(messages: history + [question], session: 7)
        store.chats.sendingLeadMessage = nil
        try await until("the saved question at the end") { atEnd(scroll) }
        let clock = host.rootView.lastTick
        let initial = clock.withLock { $0 }
        #expect(initial == sent, "The saved question did not read the initial take-back time")

        host.layouts = 0
        defer { #expect(host.layouts <= 60, "Shelf open \(expanded), \(host.layouts) layouts") }
        if presentSheet { store.isNewLeadSheetOpen = true }
        resize(to: 674)
        if presentSheet { try await until("the sheet to attach") { window.attachedSheet != nil } }
        for second in 1...3 {
            let tick = sent.addingTimeInterval(Double(second))
            host.rootView.now = tick
            host.layoutSubtreeIfNeeded()
            let rendered = clock.withLock { $0 }
            #expect(rendered == tick, "Missing take-back tick \(second), shelf open \(expanded)")
            for height: CGFloat in [667, 673, 667, 673, 667, bounds.height] {
                resize(to: height)
                await quiet()
            }
        }
        if presentSheet {
            store.isNewLeadSheetOpen = false
            try await until("the sheet to close") { window.attachedSheet == nil }
        }
        try await until("the end after resizing") { atEnd(scroll) }
        #expect(store.primaryShelf.selection.expanded == expanded)
    }
}
