import AppKit
import SwiftUI
import Testing
import ToolrollCore
import ToolrollSharedUI
@testable import ToolrollApp

@MainActor
struct LeadMenuBarJourneys {
    private func sample() -> WorkbenchStore {
        WorkbenchStore(demoMode: true)
    }

    @Test("Closing at either permission prompt cancels only that start", arguments: [true, false])
    func permissions(speech: Bool) async {
        let store = sample()
        var starts = 0, micQuestions = 0
        var close: () -> Void = {}
        let voice = VoiceDictationController(speech: {
            if speech { close() }
            return true
        }, microphone: {
            micQuestions += 1
            if !speech { close() }
            return true
        }, capture: { starts += 1 })
        let panel = LeadMenuBarController(offscreen: voice)
        panel.bind(store: store)
        defer { panel.teardown() }
        close = { [weak panel] in panel?.hide(restoreFocus: false) }
        panel.show()
        await voice.startListening(mode: .handsFree)?.value
        #expect(!panel.isVisible && !voice.isListening && voice.mode == .idle)
        #expect(micQuestions == (speech ? 0 : 1))
        #expect(starts == 0 && voice.errorMessage == nil)
    }

    @Test("The retained panel takes and returns dictation on every opening")
    func voiceRouting() async throws {
        var main = "Main"
        let store = sample()
        let voice = VoiceDictationController(speech: { true }, microphone: { true }, capture: {})
        let panel = LeadMenuBarController(offscreen: voice)
        panel.bind(store: store)
        defer { panel.teardown() }
        voice.write(into: Binding(get: { main }, set: { main = $0 }), as: UUID())
        panel.show()
        try await press("lead.mic", in: panel)
        try await until { voice.isListening }
        voice.applyTranscriptToDraft("First")
        panel.hide(restoreFocus: false)
        #expect(!voice.isListening && store.workDraftText == "First")
        await voice.startListening(mode: .handsFree)?.value
        voice.applyTranscriptToDraft("window")
        #expect(main == "Main window")
        voice.stopListening()
        panel.show()
        await voice.startListening(mode: .holdToTalk)?.value
        voice.applyTranscriptToDraft("again")
        #expect(store.workDraftText == "First again")
        voice.cancelPanelDictation(panel.openSessionId)
        #expect(store.workDraftText == "First")
        await voice.startListening(mode: .holdToTalk)?.value
        voice.applyTranscriptToDraft("again")
        voice.stopListening()
        voice.toggleHandsFree()
        try await until { voice.isListening }
        panel.hide(restoreFocus: false)
        #expect(voice.isListening)
        voice.applyTranscriptToDraft("still")
        #expect(main == "Main window still" && store.workDraftText == "First again")
        voice.stopListening()
    }

    @Test("Launch without a workbench keeps demo changes local and Open Toolroll available")
    func launch() {
        let store = sample()
        #if DEBUG
        #expect(store.applyDemoScreen(["--demo", "--screen", "home"]))
        #endif
        var opened = 0
        let panel = LeadMenuBarController(offscreen: VoiceDictationController(), openWindow: { opened += 1 })
        ToolrollAppDelegate.startCompanion(store, panel: panel)
        defer { panel.teardown() }
        #expect(panel.settings == .default && !panel.usesLiveServices)
        panel.dismissShortcutTip()
        panel.setEnabled(false)
        ToolrollAppDelegate.startCompanion(store, panel: panel)
        #expect(panel.settings.shortcutTipDismissed && !panel.settings.enabled)
        panel.statusClick()
        #expect(panel.isVisible)
        panel.openMainWindow()
        #expect(!panel.isVisible && opened == 1)
    }

    @Test("Typing and rendering do not rescan the Lead’s history")
    func transcript() async throws {
        let store = sample()
        let panel = LeadMenuBarController(offscreen: VoiceDictationController())
        panel.bind(store: store)
        defer { panel.teardown() }
        let messages = (1...300).map { LeadMessage(id: $0, role: "assistant", text: "Update \($0)") }
        store.leadChat = LeadChatResponse(messages: messages)
        panel.isExpanded = true
        panel.show()
        let transcript = store.menuBarTranscript
        #expect(transcript.messages.map(\.id) == Array(277...300))
        let scans = transcript.scans
        for index in 1...10 {
            store.workDraftText = "Draft \(index)"
            panel.content?.layoutSubtreeIfNeeded()
            await Task.yield()
        }
        #expect(store.menuBarTranscript.scans == scans)
        store.liveLeadTurn = .init(room: "chat", text: "Working")
        #expect(store.menuBarTranscript.scans == scans)
        store.leadChat = LeadChatResponse(messages: [messages[0]])
        #expect(store.menuBarTranscript.messages.map(\.id) == [1])
        #expect(store.menuBarTranscript.scans == scans + 1)
    }

    @Test("Menu bar click, shortcut, Escape and outside clicks share the same panel")
    func dismiss() throws {
        let store = sample()
        let panel = LeadMenuBarController(offscreen: VoiceDictationController())
        panel.bind(store: store)
        defer { panel.teardown() }
        panel.statusClick()
        let window = try #require(panel.content?.window)
        #expect(panel.isVisible && !window.canBecomeKey && !window.isKeyWindow && window.alphaValue == 0)
        panel.statusClick()
        #expect(!panel.isVisible)
        panel.hotKeyPressed()
        #expect(panel.isVisible && panel.content?.window === window)
        #expect(panel.handleKey(53))
        #expect(!panel.isVisible)
        panel.hotKeyPressed()
        panel.click(at: .init(x: window.frame.midX, y: window.frame.midY))
        #expect(panel.isVisible)
        panel.click(at: .init(x: window.frame.maxX + 1, y: window.frame.midY))
        #expect(!panel.isVisible && !window.isVisible)
    }

    private func until(_ ready: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !ready() {
            try #require(ContinuousClock.now < deadline)
            await Task.yield()
        }
    }

    private func press(_ id: String, in panel: LeadMenuBarController) async throws {
        AccessibilityReaders.start()
        defer { AccessibilityReaders.stop() }
        let content = try #require(panel.content)
        try await until {
            content.layoutSubtreeIfNeeded()
            let control = crewFind({ $0.accessibilityIdentifier?() == id }, in: content)
            return control?.accessibilityPerformPress?() == true
        }
    }

    @Test("The panel submits once, clearing only a delivered message", arguments: [true, false])
    func send(connected: Bool) async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: file), demoMode: connected)
        store.leadChat = LeadChatResponse()
        let panel = LeadMenuBarController(offscreen: VoiceDictationController())
        panel.bind(store: store)
        defer { panel.teardown() }
        panel.show()
        let words = "Check the shipping estimate for Juniper Books"
        store.workDraftText = words
        try await press("lead.send", in: panel)
        try await until { !store.workDraft.isSending && (store.workDraftText.isEmpty || store.workDraft.problem != nil) }
        #expect(store.leadChat.messages.filter { $0.text == words }.count == (connected ? 1 : 0))
        #expect(store.workDraftText == (connected ? "" : words))
        #expect((store.workDraft.problem == nil) == connected)
    }

    @Test("Needs opens the selected task and returns to the panel")
    func needs() async throws {
        let store = sample()
        let panel = LeadMenuBarController(offscreen: VoiceDictationController())
        panel.bind(store: store)
        defer { panel.teardown() }
        store.isComposingNewWork = true
        let row = try #require(store.waitingEverywhere.first)
        let count = store.needsCount
        #expect(count > 0)
        panel.statusClick()
        try await press("lead.needs.\(count)", in: panel)
        try await until { panel.showingNeeds }
        try await press("lead.task.\(row.id)", in: panel)
        try await until { store.selectedTaskId == row.id }
        #expect(!panel.isVisible)
        await store.goBack()
        #expect(store.isComposingNewWork)
        panel.statusClick()
        #expect(!panel.showingNeeds)
        try await press("lead.needs.\(count)", in: panel)
        try await until { panel.showingNeeds }
        try await press("lead.needs.\(count)", in: panel)
        try await until { !panel.showingNeeds }
    }

    @Test("Expanding Needs you or conversation resizes the panel so header and composer stay inside bounds")
    func expandedPanelFitsBounds() async throws {
        AccessibilityReaders.start()
        defer { AccessibilityReaders.stop() }
        let store = sample()
        let messages = (1...25).map { LeadMessage(id: $0, role: $0.isMultiple(of: 2) ? "assistant" : "operator", text: "Message \($0) with enough detail to scroll cleanly.") }
        store.leadChat = LeadChatResponse(messages: messages)
        let panel = LeadMenuBarController(offscreen: VoiceDictationController())
        panel.bind(store: store)
        defer { panel.teardown() }
        panel.statusClick()
        let window = try #require(panel.content?.window)
        let content = try #require(panel.content)
        content.layoutSubtreeIfNeeded()
        await Task.yield()
        let compactHeight = window.frame.height

        func frameOf(_ id: String) -> CGRect? {
            content.layoutSubtreeIfNeeded()
            return crewFind({ $0.accessibilityIdentifier?() == id }, in: content)?.accessibilityFrame?()
        }

        let count = store.needsCount
        #expect(count > 0)
        try await press("lead.needs.\(count)", in: panel)
        try await until {
            content.layoutSubtreeIfNeeded()
            return panel.showingNeeds && window.frame.height >= 450
        }
        #expect(window.frame.height > compactHeight + 100)
        let needsBack = try #require(frameOf("lead.needs.\(count)"))
        let needsSend = try #require(frameOf("lead.send"))
        #expect(window.frame.contains(needsBack), "Header button \(needsBack) clipped outside \(window.frame)")
        #expect(window.frame.contains(needsSend), "Composer send \(needsSend) clipped outside \(window.frame)")

        panel.showingNeeds = false
        panel.isExpanded = true
        try await until {
            content.layoutSubtreeIfNeeded()
            return window.frame.height >= 450 && frameOf("lead.send") != nil
        }
        let chatHeader = try #require(frameOf("lead.needs.\(count)"))
        let chatSend = try #require(frameOf("lead.send"))
        #expect(window.frame.contains(chatHeader), "Chat header \(chatHeader) clipped outside \(window.frame)")
        #expect(window.frame.contains(chatSend), "Chat composer \(chatSend) clipped outside \(window.frame)")

        panel.isExpanded = false
        try await until {
            content.layoutSubtreeIfNeeded()
            return window.frame.height < 400
        }
    }

    @Test("A long Needs you list builds only the rows in view and stays inside the panel",
          arguments: [CGRect(x: 0, y: 0, width: 1440, height: 875), CGRect(x: 0, y: 0, width: 1024, height: 360)])
    func longNeedsList(screen: CGRect) async throws {
        AccessibilityReaders.start()
        defer { AccessibilityReaders.stop() }
        let store = sample(), total = 2_000
        store.workRowsResponse = WorkRowsResponse(needsCount: total, rows: (1...total).map {
            WorkRow(id: "t-\($0)", title: "Waiting \($0)", project: "toolroll", status: .needs, word: "Question")
        })
        let panel = LeadMenuBarController(offscreen: VoiceDictationController(), screen: screen)
        panel.bind(store: store)
        defer { panel.teardown() }
        panel.statusClick()
        let window = try #require(panel.content?.window), content = try #require(panel.content)
        func row(_ n: Int) -> AnyObject? { crewFind({ $0.accessibilityIdentifier?() == "lead.task.t-\(n)" }, in: content) }
        try await press("lead.needs.\(store.needsCount)", in: panel)
        try await until {
            content.layoutSubtreeIfNeeded()
            return panel.showingNeeds && window.frame.height >= min(450, screen.height - 60) && row(1) != nil
        }
        #expect(screen.contains(window.frame), "\(window.frame) leaves \(screen)")
        #expect(store.waitingEverywhere.count == total)
        #expect(row(total) == nil && row(200) == nil)
        for id in ["lead.needs.\(store.needsCount)", "lead.send"] {
            let frame = try #require(crewFind({ $0.accessibilityIdentifier?() == id }, in: content)?.accessibilityFrame?())
            #expect(window.frame.contains(frame), "\(id) at \(frame) is outside \(window.frame)")
        }
    }

    @Test("Lead text meets AA on glass and solid surfaces", arguments: [ColorScheme.light, .dark])
    func contrast(scheme: ColorScheme) {
        var environment = EnvironmentValues()
        environment.colorScheme = scheme
        typealias RGB = (Double, Double, Double)
        func blend(_ color: Color, on background: RGB) -> RGB {
            let value = color.resolve(in: environment)
            func channel(_ component: Float, _ behind: Double) -> Double {
                Double(component * value.opacity) + behind * Double(1 - value.opacity)
            }
            return (channel(value.red, background.0), channel(value.green, background.1), channel(value.blue, background.2))
        }
        func luminance(_ rgb: RGB) -> Double {
            ToolrollColor.relativeLuminance(r: rgb.0, g: rgb.1, b: rgb.2)
        }
        func check(_ text: Color, on surface: RGB) {
            let fg = luminance(blend(text, on: surface))
            let bg = luminance(surface)
            #expect((max(bg, fg) + 0.05) / (min(bg, fg) + 0.05) >= 4.5)
        }
        for solid in [true, false] {
            for backdrop in [0.0, 1.0] {
                let glass = blend(LeadMenuBarSurface.fill(solid: solid), on: (backdrop, backdrop, backdrop))
                let field = blend(ToolrollPalette.field, on: glass)
                check(ToolrollPalette.ink, on: glass)
                check(ToolrollPalette.ink, on: field)
                check(ToolrollPalette.seenTitle, on: field)
                check(ToolrollPalette.ink, on: blend(ToolrollPalette.raised, on: glass))
            }
        }
    }
}

@MainActor
@Test("Lead companion renders compact and expanded in light and dark")
func leadMenuBarStatesRender() async throws {
    let out = ProcessInfo.processInfo.environment["TOOLROLL_RENDER_OUT"]
    if let out { try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true) }
    try await renderReviewShots(leadMenuBarShots(), theme: .system, only: nil, out: out)
}

@MainActor
func leadMenuBarShots() -> [ReviewShot] {
    ["compact", "expanded", "error"].map { state in
        let size = CGSize(width: 464, height: state == "compact" ? 284 : 560)
        return ("menubar-" + state, size, { store in
            let controller = LeadMenuBarController(offscreen: VoiceDictationController())
            controller.bind(store: store)
            controller.isExpanded = state != "compact"
            let panel = LeadMenuBarView(store: store, controller: controller)
                .foregroundStyle(ToolrollPalette.ink)
                .tint(ToolrollPalette.tint)
                .frame(width: LeadMenuBarLayout.panelWidth)
            return AnyView(panel.dynamicTypeSize(state == "error" ? .accessibility5 : .large)
                .frame(width: size.width, height: size.height)
                .background(ToolrollPalette.ground))
        }, { store in
            let question = "Can I review the new order form for Juniper Books?"
            let reply = "Yes. The shipping estimate now appears before checkout. Both pickup and delivery passed their checks."
            store.leadChat = LeadChatResponse(messages: state == "compact" ? [] : [
                LeadMessage(id: 1, role: "operator", text: question),
                LeadMessage(id: 2, role: "assistant", text: reply)
            ])
            if state == "error" {
                store.workDraftText = "Show the shipping estimate beside the total, and keep it visible when I change the delivery address."
                if let send = store.workDraft.begin() {
                    store.workDraft.finish(send, .failed("Couldn’t reach Juniper Books. Check your connection and try again."))
                }
            }
        })
    }
}
