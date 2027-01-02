import AppKit
import SwiftUI
import Testing
import os
import ToolrollCore
import struct ToolrollShared.ShelfMemory
import struct ToolrollShared.TaskChat
import struct ToolrollShared.TaskConversation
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
        while true {
            screen.window.contentView?.layoutSubtreeIfNeeded()
            if condition() { return }
            if ContinuousClock.now >= end {
                let view = transcript(screen.window.contentView)
                let rect = view?.documentVisibleRect ?? .zero
                let height = view?.documentView?.frame.height ?? 0
                try #require(Bool(false), "Waiting for \(what), visible \(rect), document \(height), end gap \(height - rect.maxY)")
            }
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
        let visible = scroll.documentVisibleRect
        return visible.height > 200 && visible.minY > 300 && abs(document.frame.height - visible.maxY) < 2
    }
    let summary = "3 live · 1 needs you"
    try await until("the closed shelf to say what waits above the draft") {
        shelfFrame(summary, in: screen.window.contentView) != nil && atEnd(transcript(screen.window.contentView))
    }
    #expect(!store.primaryShelf.selection.expanded)
    let scroll = try #require(transcript(screen.window.contentView))
    let fullHeight = scroll.documentVisibleRect.height
    try await press(summary)
    #expect(store.primaryShelf.selection.expanded)
    try await until("the open shelf to shorten the \(fullHeight)-point Lead transcript") {
        shelfFrame("toolroll, ", in: screen.window.contentView) != nil
            && scroll.documentVisibleRect.height < fullHeight - 180 && atEnd(scroll)
    }
    let openHeight = scroll.documentVisibleRect.height
    try await press(summary)
    #expect(!store.primaryShelf.selection.expanded)
    try await until("the folded shelf to restore the Lead transcript from \(openHeight) to \(fullHeight) points") {
        let height = scroll.documentVisibleRect.height
        return height > openHeight + 100 && abs(height - fullHeight) < 1 && atEnd(scroll)
    }
    try await press(summary)
    try await until("the unseen waiting project") { shelfFrame("Make the refresh cookie strict, agent-clubhouse · Needs you, 1 waiting", in: screen.window.contentView) != nil }
    store.demoShelfSeen = true
    try await until("the waiting project after opening it") { shelfFrame("Make the refresh cookie strict, agent-clubhouse · Review the plan, 1 waiting", in: screen.window.contentView) != nil }
    #expect(MacLiveShelf(store: store).model.needsYou)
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
    try await until("the folded height after leaving the project") { abs(scroll.documentVisibleRect.height - fullHeight) < 1 && atEnd(scroll) }
    scroll.contentView.scroll(to: NSPoint(x: 0, y: scroll.documentVisibleRect.minY - 250))
    scroll.reflectScrolledClipView(scroll.contentView)
    try await until("Scroll to end after scrolling up") { shelfFrame("Scroll to end", in: screen.window.contentView) != nil }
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
    try await press("Scroll to end")
    try await until("the full height after jumping to the latest message") { abs(scroll.documentVisibleRect.height - fullHeight) < 1 }
    try await press(summary)
    try await press("toolroll, Start workflow on preset task creation")
    try await press("Ask " + store.leadChat.leadName)
    try await until("the draft in the Lead transcript") { store.leadChat.messages.contains { $0.text == draft } }
    #expect(store.primaryShelf.selection.project == "toolroll")
    try await press("Fold shelf")
    #expect(!store.primaryShelf.selection.expanded)
    #expect(MacLiveShelf(store: store).model.needsYou)
    store.demoShelfSeen = false
    try await press(summary)
    try await until("a new unseen question after sending") { shelfFrame("Make the refresh cookie strict, agent-clubhouse · Needs you, 1 waiting", in: screen.window.contentView) != nil }
    store.demoShelfSeen = true
    try await until("the new question after opening it") { shelfFrame("Make the refresh cookie strict, agent-clubhouse · Review the plan, 1 waiting", in: screen.window.contentView) != nil }
    #expect(MacLiveShelf(store: store).model.needsYou)
    try await press("toolroll, Start workflow on preset task creation")
    try await press("Modular Workflow Step")
    #expect(store.selectedChatThread?.title == "Modular Workflow Step")
    #expect(store.primaryShelf.selection.project == "toolroll")

    let other = MacShelfPane()
    other.selection.expanded = true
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
    @Test("An empty shelf keeps the model reachable after a failed read")
    func liveShelfModelRecovery() async throws {
        let store = opened(["/engine/models": [:]])
        store.primaryShelf.selection.expanded = true
        let screen = Screen(MacShelfRow(store: store).frame(width: 800))
        defer { screen.close() }
        let clicks = CountedClicks()
        try await until("Lead model without live work") { screen.press("Lead model") }
        try await until("the failed model read") {
            NSApp.windows.contains { $0.isVisible && screen.control("lead.reload", in: $0.contentView) != nil }
        }
        let model: [String: Any] = ["value": "astra", "label": "Astra", "efforts": ["high"]]
        let group: [String: Any] = ["provider": "codex-subscription", "label": "Codex", "options": [model]]
        let settings: [String: Any] = ["scope": "installation", "digest": "sample", "provider": "codex-subscription",
                                       "model": "astra", "overridden": false, "projects": [], "catalog": [group]]
        AccountEngine.with { $0.replies["/engine/models"] = ["lead": settings] }
        try await until("Reload") { clicks.pressPopover(screen, "lead.reload") }
        try await until("the model's own effort choices") { clicks.pressPopover(screen, "lead.effort") }
        try await until("High") {
            NSApp.windows.contains { $0.isVisible && screen.control("lead.effort.high", in: $0.contentView) != nil }
        }
        try await until("Done") { clicks.pressPopover(screen, "lead.done") }
        #expect(screen.exposes("Astra"))
        #expect(AccountEngine.with { $0.posts.isEmpty })
    }

    @Test("The shelf opens only when pressed, and the next launch finds it as it was left")
    func liveShelfRemembers() async throws {
        let suite = UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        let profiles = ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(suite))
        func launch() -> WorkbenchStore {
            let instance = WorkbenchStore(profileStore: profiles, demoMode: false, preferences: preferences)
            instance.isLocalSession = true
            connect(instance, as: "alice")
            return instance
        }
        AccountEngine.with { $0 = .init() }
        let store = launch()
        func work(_ id: String) -> AgentChatThread {
            AgentChatThread(id: String(repeating: id, count: 32), title: "Orders " + id, projectName: "Shop", provider: .codex, running: true,
                            messages: [AgentChatMessage(role: .assistant, text: "", tools: [], isStreaming: true)])
        }
        let screen = Screen(MacLiveShelf(store: store).frame(width: 420, height: 320))
        defer { screen.close() }
        store.chatThreads = [work("1")]
        try await until("One live chat") { shelfFrame("1 live · 1 project", in: screen.window.contentView) != nil }
        #expect(!store.primaryShelf.selection.expanded)
        for threads in [[work("1"), work("2")], [], [work("3")]] {
            store.chatThreads = threads
            _ = MacLiveShelf(store: store).model
            await Task.yield()
            #expect(!store.primaryShelf.selection.expanded)
        }
        try await until("Open the shelf") { screen.press("1 live · 1 project") }
        #expect(store.primaryShelf.selection.expanded)
        #expect(ShelfMemory(preferences).open)
        #expect(launch().primaryShelf.selection.expanded)
        try await until("Close the shelf") { screen.press("1 live · 1 project") }
        #expect(!store.primaryShelf.selection.expanded)
        #expect(!ShelfMemory(preferences).open)
        #expect(!launch().primaryShelf.selection.expanded)
    }

    @Test("A terminal follows pushes while the first detail is slow and reconciles once after a burst")
    func chatInvalidations() async throws {
        let room = "direct-chat:" + chat
        let summary = DirectChatSummaryDTO(id: chat, title: "Totals", project: "Shop", branch: "tax",
                                           provider: .claude, modelId: "sonnet", posture: .defaultFor(.claude),
                                           running: false, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:01Z",
                                           sessionView: .init(driver: "terminal", open: true))
        func detail(_ text: String) throws -> [String: Any] {
            let turn = DirectChatTurnDTO(id: "1", seq: 1, userPrompt: "Check", status: "running",
                                         assistantText: text, createdAt: summary.createdAt)
            return ["data": try JSONEncoder().encode(DirectChatDetailResponse(room: room, thread: summary,
                                                                             turns: [turn], sessionView: summary.sessionView))]
        }
        let store = opened([chatPath: try detail("First"),
                            "/engine/direct-chats": ["data": try JSONEncoder().encode(DirectChatsListResponse(threads: [summary]))]])
        store.selectedChatThreadId = chat
        AccountEngine.with { $0.holds = chatPath }
        defer { AccountEngine.letGo(); store.client = nil }
        let first = Task { await store.receiveLiveStreamSignal(.change(room: room), reconnecting: false) }
        try await until("first detail") { AccountEngine.with { !$0.waiting.isEmpty } }
        for _ in 0..<30 { await store.receiveLiveStreamSignal(.turn(room: room), reconnecting: false) }
        await store.receiveLiveStreamSignal(.tick, reconnecting: false)
        for text in ["Checking", "Checking tax"] {
            let turn = LiveLeadTurn(room: "chat", turnId: 1, text: text)
            await store.receiveLiveStreamSignal(.leadTurn(room: "chat", turn: turn), reconnecting: false)
        }
        #expect(store.liveLeadTurn?.text == "Checking tax")
        #expect(AccountEngine.with { $0.waiting.count } == 1)
        let last = try detail("Last")
        AccountEngine.with { $0.replies[chatPath] = last }
        AccountEngine.letGo()
        await first.value
        try await until("last detail") { store.selectedChatThread?.messages.last?.text == "Last" }
        await store.refreshDirectChats()
        #expect(AccountEngine.with { $0.reads.filter { $0.hasPrefix(chatPath + "?") }.count } == 2)
        #expect(store.sessionView(for: chat)?.open == true)
        #expect(store.polling?.interval(attempt: 0) == .seconds(15))
        for policy in [WorkbenchStore.ChatPolling(connected: false, pending: []),
                       WorkbenchStore.ChatPolling(connected: true, pending: [chat])] {
            #expect(policy.interval(attempt: 0) == .milliseconds(450))
            #expect(policy.interval(attempt: 12) == .seconds(2))
        }
    }

    @Test("One main window advances the log and conversation without loading a hidden diff")
    func sharedRunWindow() async throws {
        let path = "/agents/live/run/7"
        let suite = UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(suite)
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: file), demoMode: false, preferences: preferences)
        AccountEngine.with { $0 = .init(replies: [path: ["live": true, "window": ["ok": true, "cursor": "a", "records": []]]]) }
        store.isLocalSession = true
        connect(store, as: "alice")
        defer { store.client = nil }
        store.isInspectorVisible = false
        store.workspaceMode = .workbench
        store.isSetupOpen = false
        store.selectedTaskId = "totals"
        store.selectedLiveRunId = 7
        let steps = #"{"version":1,"task":{"id":"totals","title":"Totals"},"liveRun":7,"cards":[]}"#
        store.stepCards = try JSONDecoder().decode(StepCardsResponse.self, from: Data(steps.utf8))
        await store.pollLiveRunIncremental(runId: 7, includeDiff: false)
        let page = TaskConversation(task: "totals", root: "totals", live: .init(run: 7, cursor: "a"))
        store.taskChat.take(TaskChat(page))
        AccountEngine.with {
            $0.reads = []
            $0.replies[path] = ["live": true, "window": ["ok": true, "cursor": "b", "records": [["k": "text", "t": ["Checking tax"]]]]]
        }
        await store.receiveLiveStreamSignal(.change(room: "agent:7"), reconnecting: false)
        try await until("both readers advance") { store.taskChat.cursor == "b" && store.liveRunRecords.last?.textLines == ["Checking tax"] }
        #expect(store.taskChat.chat.tail.last?.text == ["Checking tax"])
        #expect(AccountEngine.with { $0.reads.filter { $0.contains("file=main") }.count } == 1)
        await store.refreshLiveRunDiff(runId: 7, force: true)
        let diff = path + "/diff"
        #expect(!AccountEngine.with { $0.reads.contains(diff) })
        AccountEngine.with {
            $0.replies[diff] = ["task": "totals", "run": 7, "live": true, "files": [["path": "tax.swift", "file": 0]],
                                "path": "tax.swift", "hunks": []]
        }
        store.inspectorTab = .diff
        store.isInspectorVisible = true
        try await until("open live file") { store.selectedDiffFile?.path == "tax.swift" }
        await store.refreshLiveRunDiff(runId: 7)
        #expect(AccountEngine.with { $0.reads.filter { $0.hasPrefix(diff) } } == [diff, diff + "?file=0"])
    }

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
