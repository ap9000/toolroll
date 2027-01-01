import AppKit
import CoreImage
import IOSurface
import SwiftUI
import Testing
@testable import ToolrollCore
@testable import ToolrollApp

@MainActor
@Test("A terminal move preserves the session and a closed pane returns it to the sidebar")
func terminalPresentationIdentity() async throws {
    let store = WorkbenchStore(demoMode: true)
    store.isSetupOpen = false
    let chat = try #require(store.chatThreads.last)
    store.selectChatThread(chat.id)
    store.toggleThreadSplitMode()
    let key = TerminalSessionStore.chatThreadKey(chat.id)
    await store.startTerminalForCurrentContext(program: "shell", projectOverride: chat.projectName, threadKey: key)
    let session = try #require(store.terminalSession(forChatThreadId: chat.id))
    let id = try #require(session.terminalId)
    let attached = session.lastAttachedAt
    let primary = store.paneWorkspace.focusedPaneId
    #expect(!store.moveTerminal(id, from: nil, beside: UUID(), axis: .vertical))
    #expect(store.terminalSession(forChatThreadId: chat.id) === session)
    #expect(store.moveTerminal(id, from: nil, beside: primary, axis: .horizontal))
    let pane = try #require(store.paneWorkspace.focusedPane)
    #expect(store.terminalSession(forChatThreadId: chat.id) == nil)
    #expect(store.paneTerminalSession(for: pane) === session)
    #expect(store.moveTerminal(id, from: pane.id, beside: primary, axis: .vertical))
    #expect(session.isAttached && session.lastAttachedAt == attached)
    #expect(store.terminalStore.sessions.count == 1)
    store.closePane(id: pane.id)
    #expect(!session.isAttached)
    #expect(store.standaloneTerminalRows.contains { $0.id == id })
    store.showTerminalDrawer(id: id)
    await store.reattachTerminal(id: id)
    #expect(session.isAttached)
    store.toggleInspector(tab: .terminal)
    #expect(!session.isAttached)
    await store.selectTerminalThread(id)
    store.toggleThreadTerminalMode()
    #expect(store.selectedChatThreadId == chat.id)
    #expect(!session.isAttached)
    store.openNewTerminal(project: chat.projectName)
    #expect(store.terminalStore.sessions.count == 1)
    #expect(store.visibleTerminalIds.isEmpty)
}

@MainActor
@Test("Copy Resume treats imported paths and IDs as data")
func terminalPresentationResume() {
    func command(_ id: String, folder: String = "/work/O'Brien") -> String? {
        LocalCliThreadView.copyableResumeCommand(for: LocalCliThread(
            provider: .codex, sessionId: id, title: "Search", projectPath: folder,
            projectName: "Website", branch: nil, filePath: "history.jsonl", updatedAt: Date()
        ))
    }
    #expect(command("abc-123") == "cd -- '/work/O'\\''Brien' && codex resume abc-123")
    #expect(command("abc; echo bad") == nil)
    #expect(command("--help") == nil)
    #expect(command("abc", folder: "/work/folder\nname") == nil)
}

@MainActor
@Test("Switching a task from the drawer to Split keeps one attachment to its selected build")
func terminalPresentationTaskDrawer() async throws {
    let store = WorkbenchStore(demoMode: true)
    store.isSetupOpen = false
    let task = "t-handoff-rebase"
    await store.selectTask(task)
    store.showTaskDrawer(task)
    let id = try #require(store.drawerSessionId)
    await store.reattachTerminal(id: id)
    let session = try #require(store.terminalStore.session(for: id))
    let attached = session.lastAttachedAt
    store.toggleThreadSplitMode()
    #expect(!store.drawerVisible)
    #expect(store.visibleTerminalIds == [id])
    #expect(session.isAttached && session.lastAttachedAt == attached)
    store.setTaskViewMode(.activity)
    #expect(!session.isAttached)
    #expect(store.taskTerminalId(task) == id)
}

@MainActor
@Test("Side panel terminal opens a live project shell when a task has no saved build and reuses it on toggle")
func sidePanelTerminalDefaultsToLiveProjectShell() async throws {
    let store = WorkbenchStore(demoMode: true)
    store.isSetupOpen = false

    // Simulate a task with no saved build on a local session by selecting a demo task without a build run,
    // and also verify a revision task whose stepCards.task.root matches selectedTaskId finds its build run.
    let noBuildTask = "t-no-build"
    store.selectedTaskId = noBuildTask
    store.stepCards = StepCardsResponse(
        task: StepTaskSummary(id: noBuildTask, title: "Plan only", project: "toolroll", state: "queued")
    )
    #expect(store.taskBuildRun(noBuildTask) == nil)

    // Revision task: selectedTaskId is the root, stepCards.task.id is the revision with a saved review build.
    let revRoot = "t-rev-root"
    store.stepCards = StepCardsResponse(
        task: StepTaskSummary(id: "t-rev-2", root: revRoot, title: "Revised build", project: "toolroll", state: "review"),
        review: TaskReview(run: 42, receipt: "r1", source: "diff")
    )
    #expect(store.taskBuildRun(revRoot) == 42)

    // Switch back to the buildless task and open the side-panel terminal from scratch.
    store.stepCards = StepCardsResponse(
        task: StepTaskSummary(id: noBuildTask, title: "Plan only", project: "toolroll", state: "queued")
    )
    store.selectedTaskId = nil
    store.toggleInspector(tab: .terminal)
    #expect(store.isInspectorVisible && store.inspectorTab == .terminal)
    await store.ensureDrawerTerminalForCurrentContext()
    let firstId = try #require(store.drawerSessionId)
    let firstSession = try #require(store.terminalStore.session(for: firstId))
    #expect(store.drawerTaskId == nil)
    #expect(firstSession.isAttached && firstSession.isRendering && !firstSession.isExited)

    // Switching tabs away and back reuses the same live project shell without creating a duplicate.
    store.inspectorTab = .diff
    #expect(!firstSession.isAttached)
    store.toggleInspector(tab: .terminal)
    #expect(store.drawerSessionId == firstId)
    await store.ensureDrawerTerminalForCurrentContext()
    #expect(firstSession.isAttached)
    #expect(store.terminalStore.sessions.count == 1)

    // If that shell ends, reopening the side-panel terminal starts a fresh live shell instead of sticking on the ended one.
    store.terminalStore.markExited(terminalId: firstId, code: 0, signal: nil)
    store.inspectorTab = .diff
    store.toggleInspector(tab: .terminal)
    #expect(store.drawerSessionId == nil)
    await store.ensureDrawerTerminalForCurrentContext()
    let secondId = try #require(store.drawerSessionId)
    #expect(secondId != firstId)
    let secondSession = try #require(store.terminalStore.session(for: secondId))
    #expect(secondSession.isAttached && !secondSession.isExited)
}

@Test("Agent output is bounded literal text, preserving hidden commands and completion order")
func terminalWatchOutput() async throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../test/fixtures/live-words.json").standardizedFileURL
    let updates = try JSONDecoder().decode([LiveAgentRecord].self, from: Data(contentsOf: url))
    let transcript = await AgentOutputView.transcript(updates)
    #expect(transcript == "Reading the tests\nToolroll › Part 4 of 14\nReviewer › Part 4 of 14\nReviewer › Checking totals")
    let items = LiveActivityTimeline.build(from: updates).items
    #expect(items.count == updates.count)
    let notes = items.compactMap { item -> String? in
        if case let .reviewNote(_, author, text) = item { return author + " · " + text }
        return nil
    }
    #expect(notes == ["Toolroll · Part 4 of 14", "Reviewer · Part 4 of 14\nChecking totals"])

    let records = [
        LiveAgentRecord(k: "step", kind: "command"),
        LiveAgentRecord(k: "done", ok: false, out: ["\u{1b}]52;c;data\u{7}", "last line"]),
        LiveAgentRecord(k: "end", ok: false)
    ]
    let text = await AgentOutputView.transcript(records)
    let controls = text.unicodeScalars.filter { $0.value == 27 || $0.value == 7 }
    #expect(controls.isEmpty)
    #expect(text.contains("last line"))
    let first = try #require(text.firstIndex(of: "]"))
    let last = try #require(text.range(of: "last line"))
    #expect(first < last.lowerBound)
    let huge = LiveAgentRecord(k: "done", out: [String(repeating: "x", count: 200_000)])
    let result = await AgentOutputView.transcript([huge] + records)
    #expect(result.count < 132_000)
    #expect(result.hasSuffix(text))
}

@MainActor
private func waitForWindow(_ condition: () -> Bool, sourceLocation: SourceLocation = #_sourceLocation) async throws {
    let deadline = ContinuousClock.now.advanced(by: .seconds(5))
    while !condition() {
        try #require(ContinuousClock.now < deadline, sourceLocation: sourceLocation)
        if let event = NSApp.nextEvent(matching: .any, until: .distantPast, inMode: .default, dequeue: true) {
            NSApp.sendEvent(event)
        }
        NSApp.updateWindows()
        await Task.yield()
    }
}

@MainActor
private func presentedFrame(_ layer: CALayer?) -> CIImage? {
    guard let layer else { return nil }
    if let contents = layer.contents, CFGetTypeID(contents as CFTypeRef) == IOSurfaceGetTypeID() {
        let image = CIImage(ioSurface: contents as! IOSurface)
        if image.extent.width > 1 && image.extent.height > 1 { return image }
    }
    for child in layer.sublayers ?? [] {
        if let image = presentedFrame(child) { return image }
    }
    return nil
}

@MainActor
@Test("Presented Mac terminal windows, focus, Find and process exit")
func terminalWindowProof() async throws {
    guard let out = ProcessInfo.processInfo.environment["TOOLROLL_TERMINAL_WINDOW_OUT"] else { return }
    try await runWindowProof(out: out, interactive: true)
}

@MainActor
@Test("Capture terminal views without keyboard input on headless builders")
func terminalRenderProof() async throws {
    guard let out = ProcessInfo.processInfo.environment["TOOLROLL_TERMINAL_RENDER_OUT"] else { return }
    try await runWindowProof(out: out, interactive: false)
}

@MainActor
private func runWindowProof(out: String, interactive: Bool) async throws {
    let directory = URL(fileURLWithPath: out, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let app = NSApplication.shared
    if interactive {
        app.setActivationPolicy(.regular)
        app.finishLaunching()
        app.activate()
    }
    for (mode, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
        let store = WorkbenchStore(demoMode: true)
        store.isSetupOpen = false
        let project = "Website"
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
                              styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        defer { window.orderOut(nil); store.terminalStore.reset() }
        window.appearance = NSAppearance(named: appearance)
        window.title = "Toolroll · Terminal demo"
        window.center()

        func mount<V: View>(_ view: V) async throws {
            let size = CGSize(width: 1440, height: 900)
            let content = NSHostingView(rootView: view.frame(width: size.width, height: size.height))
            content.sizingOptions = []
            let container = NSView(frame: NSRect(origin: .zero, size: size))
            window.contentView = container
            container.addSubview(content)
            content.autoresizingMask = []
            content.frame = NSRect(origin: .zero, size: size)
            if interactive {
                window.orderFrontRegardless()
                NSRunningApplication.current.activate(options: [.activateAllWindows])
                window.makeKeyAndOrderFront(nil)
                try #require(window.windowNumber > 0, "No WindowServer window was allocated.")
                try await waitForWindow { window.isKeyWindow && window.isVisible }
            } else {
                window.alphaValue = 0
                window.ignoresMouseEvents = true
                window.orderBack(nil)
            }
            container.setFrameSize(size)
            content.wantsLayer = true
            window.layoutIfNeeded()
            window.displayIfNeeded()
            await Task.yield()
        }

        func capture(_ name: String, _ sessions: [LiveTerminalSession] = []) async throws {
            window.layoutIfNeeded()
            window.displayIfNeeded()
            CATransaction.flush()
            let view = try #require(window.contentView?.subviews.first)
            for session in sessions {
                let host = try #require(session.hostView)
                try #require(host.window === window && host.bounds.width > 100)
            }
            let rep = try windowBitmap(view, sessions: sessions)
            let png = try #require(rep.representation(using: .png, properties: [:]))
            let prefix = interactive ? "window" : "offscreen"
            try png.write(to: directory.appendingPathComponent("\(prefix)-\(name)-\(mode).png"))
        }

        store.openNewTerminal(project: project)
        await store.startTerminalForCurrentContext(program: "shell", projectOverride: project)
        let id = try #require(store.selectedTerminalId)
        let first = try #require(store.terminalStore.session(for: id))
        try await mount(PaneSplitCanvasView(store: store) {
            StandaloneTerminalThreadView(store: store, terminalId: id)
        })
        var firstHost = try #require(first.hostView)
        try await waitForWindow { firstHost.window === window && firstHost.bounds.width > 100 }
        if interactive {
            try await waitForWindow { window.firstResponder === firstHost && TerminalMenuFocus.shared.active }
            #expect(TerminalContainerNSView.keyboardTarget === firstHost)
            if let swiftTerm = firstHost as? ToolrollTerminalNSView {
                let original = swiftTerm.currentFontSize
                swiftTerm.adjustFontSize(delta: original > 12 ? -1 : 1)
                TerminalMenuAction.reset.perform()
                #expect(swiftTerm.currentFontSize == original)
            }
        }
        first.feedBytes(Data("\r\n$ ls --color=always\r\n\u{1b}[34mSources  Tests\u{1b}[0m  README.md  café  ✓\r\n$ ".utf8))
        try await capture("01-colour", [first])
        first.feedBytes(Data("\u{1b}[?1049h\u{1b}[2J\u{1b}[H  1  import SwiftUI\r\n  2  struct SearchView: View {\r\n  3      var body: some View {\r\n  4          Text(\"Search\")\r\n  5      }\r\n  6  }\r\n\u{1b}[18;1H-- INSERT --".utf8))
        try await capture("02-alternate", [first])
        first.feedBytes(Data("\u{1b}[?1049l".utf8))
        store.detachTerminal(id: id)
        try await waitForWindow { firstHost.window == nil }
        try await capture("10-detached")
        await store.reattachTerminal(id: id)
        try #require(store.terminalStore.session(for: id) === first)
        firstHost = try #require(first.hostView)
        try await waitForWindow { firstHost.window === window && firstHost.bounds.width > 100 }
        first.feedBytes(Data(" pwd\r\n/work/Website\r\n$ ".utf8))
        try await capture("05-reattach", [first])
        let originalContainer = try #require(firstHost.superview)
        let fullWidth = firstHost.bounds.width
        store.splitPane(axis: .horizontal, content: .terminal(program: "shell", project: project))
        let pane = try #require(store.paneWorkspace.focusedPane)
        await store.startPaneTerminal(paneId: pane.id)
        let second = try #require(store.paneTerminalSession(for: pane))
        let secondHost = try #require(second.hostView)
        try #require(first !== second && first.terminalId != second.terminalId)
        try await waitForWindow { secondHost.window === window && secondHost.bounds.width > 100 && firstHost.window === window }
        try await waitForWindow { firstHost.bounds.width < fullWidth * 0.55 }
        try #require(firstHost.superview === originalContainer)
        guard case .split(let divider, _, _, _) = store.paneWorkspace.root else {
            Issue.record("Expected a divider")
            return
        }
        store.paneRatios[divider] = 0.65
        try await waitForWindow { firstHost.bounds.width > fullWidth * 0.6 && secondHost.bounds.width < fullWidth * 0.4 }
        #expect(firstHost.superview === originalContainer && second.hostView === secondHost)
        if let ghostty = first.currentSurface as? GhosttySurface {
            ghostty.terminalDidChangeWorkingDirectory("/work/Website/Sources")
            ghostty.terminalDidFinishCommand(exitCode: 2, durationNanos: 1)
            ghostty.terminalDidRingBell()
            ghostty.terminalDidUpdateHoverLink("https://docs.example.org/guide/" + String(repeating: "section/", count: 30))
        }
        second.feedBytes(Data(" git status --short\r\n M Sources/SearchView.swift\r\n$ ".utf8))
        if interactive {
            try await waitForWindow { window.firstResponder === secondHost && firstHost.window === window }
            let before = first.plainText()
            let key = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, characters: "x", charactersIgnoringModifiers: "x", isARepeat: false, keyCode: 7))
            app.sendEvent(key)
            try await waitForWindow { second.plainText().contains("$ x") }
            #expect(first.plainText() == before)
        }
        try await capture("06-independent-panes", [first, second])
        (first.currentSurface as? GhosttySurface)?.terminalDidUpdateHoverLink(nil)
        store.focusPreviousPane()
        if interactive { try await waitForWindow { window.firstResponder === firstHost } }
        first.showFindBar()
        if interactive {
            try await waitForWindow { window.firstResponder is NSTextView && !TerminalMenuFocus.shared.active }
            #expect(TerminalContainerNSView.keyboardTarget == nil)
        }
        try await capture("07-find", [first, second])
        let hideFind = NSMenuItem()
        hideFind.tag = NSTextFinder.Action.hideFindInterface.rawValue
        firstHost.performTextFinderAction(hideFind)
        store.closePane(id: pane.id)
        try await waitForWindow { firstHost.bounds.width == fullWidth }
        #expect(firstHost.superview === originalContainer)
        first.feedBytes(Data("exit 17\r\n".utf8))
        first.markExited(code: 17, signal: nil)
        try await waitForWindow { firstHost.window === window && secondHost.window == nil }
        try await capture("08-exit", [first])
        await store.removeTerminal(id: id)
        try #require(store.terminalStore.session(for: id) == nil)
    }
}

@MainActor
func windowBitmap(_ view: NSView, sessions: [LiveTerminalSession]) throws -> NSBitmapImageRep {
    let rep = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
    let context = try #require(NSGraphicsContext(bitmapImageRep: rep))
    let scale = CGFloat(rep.pixelsWide) / view.bounds.width
    let cg = context.cgContext
    if abs(cg.ctm.a - scale) > 0.01 {
        cg.scaleBy(x: scale / max(cg.ctm.a, 0.01), y: scale / max(cg.ctm.d, 0.01))
    }
    view.cacheDisplay(in: view.bounds, to: rep)
    for session in sessions {
        guard let host = session.hostView, host.isDescendant(of: view) else { continue }
        let image: CGImage
        if let frame = presentedFrame(host.layer) {
            image = try #require(CIContext().createCGImage(frame, from: frame.extent))
        } else {
            let glyphs = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: glyphs)
            image = try #require(glyphs.cgImage)
        }
        let rect = host.convert(host.bounds, to: view)
        let y = view.isFlipped ? view.bounds.height - rect.maxY : rect.minY
        let box = CGRect(origin: CGPoint(x: rect.minX, y: y), size: rect.size)
        cg.setFillColor(host.layer?.backgroundColor ?? NSColor.textBackgroundColor.cgColor)
        cg.fill(box)
        cg.draw(image, in: box)
    }
    return rep
}
