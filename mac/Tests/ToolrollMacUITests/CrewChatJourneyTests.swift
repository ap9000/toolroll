import AppKit
import SwiftUI
import Testing
import enum ToolrollShared.CrewSample
import ToolrollSharedUI
@testable import ToolrollApp

@MainActor
func crewFind(_ match: (AnyObject) -> Bool, in object: AnyObject) -> AnyObject? {
    if match(object) { return object }
    for child in (object.accessibilityChildren?() ?? nil) ?? [] {
        if let found = crewFind(match, in: child as AnyObject) { return found }
    }
    return nil
}

@MainActor
func showCrew(in host: NSView) async throws {
    AccessibilityReaders.start()
    defer { AccessibilityReaders.stop() }
    try await crewWait("crew.pile", in: host)
    let pile = try #require(crewFind({ $0.accessibilityIdentifier?() == "crew.pile" }, in: host))
    let pressed = pile.accessibilityPerformPress?()
    try #require(pressed == true)
    try await crewWait("crew.fan.close", in: host)
    try await crewWait("crew.cost", in: host)
    try await crewWait("crew.pile", in: host, present: false)
}

@MainActor
private func crewText(_ node: AnyObject) -> String {
    ["accessibilityLabel", "accessibilityTitle", "accessibilityValue"].compactMap { key -> String? in
        let selector = NSSelectorFromString(key)
        guard let object = node as? NSObject, object.responds(to: selector) else { return nil }
        return object.perform(selector)?.takeUnretainedValue() as? String
    }.joined(separator: " ")
}

@MainActor
func crewFrame(_ id: String, in host: NSView, reading: String = "") throws -> CGRect {
    let node = try #require(crewFind({ $0.accessibilityIdentifier?() == id }, in: host))
    let rect: CGRect? = node.accessibilityFrame?()
    let frame = try #require(rect)
    let window = try #require(host.window)
    let bounds = window.convertToScreen(host.convert(host.bounds, to: nil))
    try #require(!frame.isEmpty && bounds.contains(frame), "\(id) at \(frame) outside \(bounds)")
    if !reading.isEmpty {
        let text = crewText(node)
        try #require(text.contains(reading), "\(id) expected \(reading), found \(text)")
    }
    return CGRect(x: frame.minX - bounds.minX, y: bounds.maxY - frame.maxY, width: frame.width, height: frame.height)
}

@MainActor
func checkPageEdges(_ identifiers: [String], in host: NSView) async throws {
    AccessibilityReaders.start()
    defer { AccessibilityReaders.stop() }
    let window = try #require(host.window)
    let bounds = window.convertToScreen(host.convert(host.bounds, to: nil))
    let margin = max(DesignTokens.space2xl, (bounds.width - 800) / 2)
    for id in identifiers {
        try await crewWait(id, in: host)
        let node = try #require(crewFind({ $0.accessibilityIdentifier?() == id }, in: host))
        let rect: CGRect? = node.accessibilityFrame?()
        let frame = try #require(rect)
        #expect(abs(frame.minX - bounds.minX - margin) <= 1, "Left edge of \(id): \(frame)")
        #expect(abs(bounds.maxX - frame.maxX - margin) <= 1, "Right edge of \(id): \(frame)")
    }
}

@MainActor
func crewWait(_ id: String, in view: NSView, present: Bool = true, reading: String = "") async throws {
    AccessibilityReaders.start()
    defer { AccessibilityReaders.stop() }
    let deadline = ContinuousClock.now.advanced(by: .seconds(5))
    func shown() -> Bool {
        view.layoutSubtreeIfNeeded()
        guard let node = crewFind({ $0.accessibilityIdentifier?() == id }, in: view) else { return false }
        return reading.isEmpty || crewText(node).contains(reading)
    }
    while shown() != present && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
    try #require(shown() == present, "Expected \(id) \(reading), present = \(present)")
}

#if DEBUG
@MainActor
private final class CrewWindow {
    let store = WorkbenchStore(demoMode: true), crew = CrewChatModel()
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 800, height: 880), styleMask: [.titled], backing: .buffered, defer: false)
    var taps = 0

    init(_ state: String) {
        store.crewSample = state
        if CrewSample.inChat(state) { store.openCrewSample(on: false) }
        AccessibilityReaders.start()
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: LeadTranscript(store: store, crew: crew, wide: true))
        window.orderBack(nil)
    }

    func close() {
        window.close()
        AccessibilityReaders.stop()
    }

    private var content: NSView? { (window.attachedSheet ?? window).contentView }

    private func element(_ match: (AnyObject) -> Bool) -> AnyObject? {
        guard let content else { return nil }
        content.layoutSubtreeIfNeeded()
        return crewFind(match, in: content)
    }

    func has(_ id: String) -> Bool { element { $0.accessibilityIdentifier?() == id } != nil }

    func wait(_ id: String, present: Bool = true) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while has(id) != present && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        try #require(has(id) == present, "Expected \(id), present = \(present)")
    }

    private func press(_ name: String, _ match: (AnyObject) -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while ContinuousClock.now < deadline {
            if let control = element(match), control.isAccessibilityEnabled?() != false, control.accessibilityPerformPress?() == true {
                taps += 1
                return
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(Bool(false), "Press \(name)")
    }

    func checkAnswerLayout() async throws {
        func frame(_ id: String) -> CGRect? {
            element { $0.accessibilityIdentifier?() == id }?.accessibilityFrame?()
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        func atCrew() -> Bool {
            guard let header = frame("crew.pile"), let first = frame("crew.post.1"),
                  let last = frame("crew.post.4"), let back = frame("lead.answer.back.166") else { return false }
            return back.minY >= header.minY && first.maxY < header.minY && window.frame.contains(last)
        }
        while !atCrew() && ContinuousClock.now < deadline { await Task.yield() }
        try #require(atCrew())
        let back = try #require(frame("lead.answer.back.166"))
        let open = try #require(frame("lead.sent.open.166"))
        #expect(open.minX - back.maxX >= 8)
        #expect(back.height < DesignTokens.targetTouch)
        #expect(open.height == back.height)
    }

    func press(_ id: String) async throws {
        try await press(id) { $0.accessibilityIdentifier?() == id }
    }

    func press(label: String) async throws {
        try await press(label) { $0.accessibilityRole?() == .radioButton || $0.accessibilityRole?() == .button
            ? $0.accessibilityLabel?() == label || $0.accessibilityTitle?() == label : false }
    }

    private func menu(_ control: String) -> (button: NSPopUpButton, menu: NSMenu)? {
        guard let content, let frame = element({ $0.accessibilityIdentifier?() == control })?.accessibilityFrame?() else { return nil }
        func buttons(_ view: NSView) -> [NSPopUpButton] {
            (view as? NSPopUpButton).map { [$0] } ?? view.subviews.flatMap(buttons)
        }
        let found = buttons(content).first {
            let place = window.convertToScreen($0.convert($0.bounds, to: nil))
            return frame.insetBy(dx: -1, dy: -1).contains(.init(x: place.midX, y: place.midY))
        }
        return found.flatMap { button in button.menu.map { (button, $0) } }
    }

    func choose(_ title: String, from control: String = "crew.options") async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        let fill = Selector(("popUpButtonCell:willShowMenu:"))
        var seen = [String]()
        while ContinuousClock.now < deadline {
            if let (button, menu) = menu(control), button.isEnabled, let delegate = menu.delegate as? NSObject, delegate.responds(to: fill) {
                delegate.perform(fill, with: button.cell, with: menu)
                seen = menu.items.map(\.title)
                if let index = menu.items.firstIndex(where: { $0.title == title && $0.isEnabled }) {
                    menu.performActionForItem(at: index)
                    taps += 2
                    return
                }
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(Bool(false), "Choose \(title) from \(control): \(seen)")
    }

    func send(_ action: String, from menu: String? = nil, text: String) async throws {
        taps = 0
        if let menu { try await choose(action, from: menu) } else { try await press(action) }
        #expect(taps <= 2)
        try await wait("crew.input")
        try enter(text)
        try await press("crew.send")
        try await wait("crew.input", present: false)
        try await wait("crew.notice")
    }

    func enter(_ text: String) throws {
        func field(_ view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable { return field }
            return view.subviews.lazy.compactMap(field).first
        }
        let sheet = try #require(window.attachedSheet)
        let input = try #require(sheet.contentView.flatMap(field))
        sheet.makeFirstResponder(input)
        let editor = try #require(input.currentEditor() as? NSTextView)
        editor.insertText(text, replacementRange: editor.selectedRange())
    }
}

@MainActor @Suite(.serialized)
struct CrewChatJourneyTests {
    @Test func chooseWhoGetsTheNextMessage() async throws {
        let ui = CrewWindow("crew")
        defer { ui.close() }
        try await ui.wait("crew.pile")
        #expect(ui.crew.box("").placeholder == "Message everyone")
        try await ui.press("crew.pile")
        try await ui.press("crew.agent.1")
        #expect(ui.taps == 2)
        #expect(ui.crew.box("").placeholder == "Message Codex")
        ui.store.workDraftText = "Check the narrowest phone."
        ui.crew.send(ui.crew.box(ui.store.workDraftText), setup: nil, draft: ui.store.homeDraft, store: ui.store)
        try await ui.wait("crew.notice")
        #expect(ui.crew.told?.text == "Check the narrowest phone.")
        #expect(ui.crew.box("").placeholder == "Message everyone")
        try await ui.press("crew.pile")
        try await ui.press("crew.lead")
        #expect(ui.crew.box("").placeholder == "Message Lead")

        let failed = CrewWindow("crew-failed")
        defer { failed.close() }
        try await failed.wait("crew.pile")
        try await failed.choose("Problems")
        try await failed.press("crew.pile")
        try await failed.press("crew.agent.3")
        let words = "Check the largest text size."
        failed.store.workDraftText = words
        failed.crew.send(failed.crew.box(words), setup: nil, draft: failed.store.homeDraft, store: failed.store)
        try await failed.wait("crew.retry")
        try await failed.send("Redirect Codex", from: "crew.actions.4", text: words)
        #expect(failed.crew.box(words).agent?.provider == "claude")
        #expect(failed.crew.told == nil)
    }

    @Test func readSteerAndStop() async throws {
        let ui = CrewWindow("crew")
        defer { ui.close() }
        try await ui.wait("crew.post.6", present: false)
        try await ui.wait("crew.pile")
        try await ui.choose("Decisions")
        try await ui.wait("crew.post.4", present: false)
        try await ui.wait("crew.post.1")
        try await ui.choose("Problems")
        try await ui.press("crew.thread.4")
        try await ui.wait("crew.post.5")
        try await ui.press("crew.thread.4")
        try await ui.wait("crew.post.5", present: false)
        try await ui.choose("All messages")
        try await ui.press("crew.thread.6")
        try await ui.wait("crew.post.6")
        try await ui.press("crew.thread.6")
        try await ui.wait("crew.post.6", present: false)
        try await ui.choose("Plans")
        ui.taps = 0
        try await ui.press("crew.first.3")
        #expect(ui.taps == 1)
        try await ui.wait("crew.first.3", present: false)
        try await ui.choose("Problems")
        try await ui.send("crew.reply.4", text: "Keep the selection visible.")
        try await ui.press("crew.thread.4")
        try await ui.wait("crew.post.8")
        try await ui.send("Redirect Codex", from: "crew.actions.4", text: "Check the narrowest phone.")
        ui.taps = 0
        try await ui.press("crew.pile")
        try await ui.wait("crew.cost")
        try await ui.press("crew.stop.1")
        #expect(ui.taps == 2)
        try await ui.wait("crew.stop.1", present: false)
        #expect(ui.has("crew.cost") && ui.has("crew.stop.3"))
        try await ui.wait("crew.notice")
        #expect(ui.crew.notice == "Stop requested")
        try await ui.press("crew.stop.3")
        try await ui.wait("crew.stop.3", present: false)
        try await ui.press("crew.fan.close")
        try await ui.wait("crew.pile")
    }

    @Test func escapeClosesTheCrewBeforeTheShelf() async throws {
        let suite = "crew-test-" + UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        preferences.set(true, forKey: "toolroll.shelf.open")
        let store = WorkbenchStore(demoMode: true, preferences: preferences)
        let other = store.makeShelfPane()
        #expect(!other.selection.expanded && other.memory.open)
        store.crewSample = "crew"
        store.openLeadCanvas()
        store.primaryShelf.selection.expanded = true
        let screen = Screen(WorkHomeView(store: store).frame(width: 900, height: 820).liveShelfBounds())
        defer { screen.close() }
        let host = try #require(screen.window.contentView)
        try await crewWait("crew.pile", in: host)
        try await crewWait("shelf.project.toolroll", in: host)
        let escape = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: screen.window.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}",
            isARepeat: false, keyCode: 53))
        func dismiss() {
            if !screen.window.performKeyEquivalent(with: escape) { screen.window.sendEvent(escape) }
        }
        #expect(screen.control("lead.model") == nil)
        let closed = try CrewRowPicture(host)
        try await showCrew(in: host)
        try await crewWait("crew.agent.1", in: host, reading: "Codex, problem")
        try await closed.checkOpened(in: host) { try windowBitmap(host, sessions: []) }
        dismiss()
        try await crewWait("crew.pile", in: host)
        #expect(store.primaryShelf.selection.expanded)
        dismiss()
        try await crewWait("shelf.project.toolroll", in: host, present: false)
        #expect(!store.primaryShelf.selection.expanded)
        #expect(screen.exposes("1 needs you"))
        let summaryRect: CGRect? = screen.control("shelf.summary")?.accessibilityFrame?()
        let summary = try #require(summaryRect)
        let modelRect: CGRect? = screen.control("lead.model")?.accessibilityFrame?()
        let model = try #require(modelRect)
        #expect(abs(summary.width - 2 * model.width) < 3)
        #expect(abs(summary.midY - model.midY) <= 1)
        try await showCrew(in: host)
        let agent = try #require(screen.control("crew.agent.1"))
        let choseAgent = agent.accessibilityPerformPress?()
        try #require(choseAgent == true)
        try await crewWait("lead.model", in: host, present: false)
        try await showCrew(in: host)
        let lead = try #require(screen.control("crew.lead"))
        let choseLead = lead.accessibilityPerformPress?()
        try #require(choseLead == true)
        try await crewWait("lead.model", in: host, reading: "GPT-6.3 Astra")
    }

    @Test func turnOnFromTheCard() async throws {
        let ui = CrewWindow("crew-card")
        defer { ui.close() }
        try await ui.wait("crew.options")
        #expect(!ui.has("crew.pile"))
        ui.taps = 0
        try await ui.press(label: "Turn on")
        #expect(ui.taps == 1)
        try await ui.wait("crew.pile")
        try await ui.wait("crew.post.1")
    }

    @Test func turnOffWhatTheLeadTurnedOn() async throws {
        let ui = CrewWindow("crew-line")
        defer { ui.close() }
        try await ui.wait("crew.pile")
        ui.taps = 0
        try await ui.press(label: "Turn off crew chat")
        #expect(ui.taps == 1)
        try await ui.wait("crew.pile", present: false)
    }

    @Test func seeWhatTheLeadPassedOn() async throws {
        let ui = CrewWindow("crew-line")
        defer { ui.close() }
        try await ui.wait("lead.sent.161")
        #expect(ui.has("lead.sent.again.162") && !ui.has("lead.sent.change.161"))
        try await ui.press("lead.sent.161")
        try await ui.wait("lead.sent.change.161")
        try await ui.press("lead.sent.again.162")
        try await ui.wait("crew.notice")
    }

    @Test func taskStatusKeepsElapsedTimeTogether() {
        #expect(TaskCockpitView.statusLine("Item 2 of 3 · 8 s ago") == "Item 2 of 3 · 8\u{a0}s\u{a0}ago")
        #expect(TaskCockpitView.statusLine("Quiet · 13 min ago") == "Quiet · 13\u{a0}min\u{a0}ago")
        #expect(TaskCockpitView.statusLine("Part 4 of 14") == "Part 4 of 14")
    }

    @Test func changeAnAnswerTheLeadGave() async throws {
        let ui = CrewWindow("crew-answers")
        defer { ui.close() }
        try await ui.wait("lead.answer.164")
        #expect(ui.has("lead.answer.change.164") && !ui.has("lead.answer.change.165") && ui.has("lead.answer.back.166"))
        try await ui.checkAnswerLayout()
        try await ui.press("lead.answer.164")
        ui.taps = 0
        try await ui.press("lead.answer.change.164")
        try await ui.wait("lead.answer.input")
        #expect(ui.taps == 1)
        let words = "Give the thread list its own heights."
        try ui.enter(words)
        try await ui.press("lead.answer.send")
        try await ui.wait("lead.answer.input", present: false)
        try await ui.wait("lead.answer.164")
        #expect(!ui.has("lead.answer.change.164"))
        let card = try #require(ui.store.leadChat.messages.flatMap(\.cards).first { $0.id == 164 }?.sent)
        #expect(card.text == words && card.answer?.was != nil)
        await ui.store.selectTask(card.task)
        #expect(ui.store.stepCards?.leadAnswers?.first?.sent == card)
        let late = try #require(ui.store.leadChat.messages.flatMap(\.cards).first { $0.id == 166 }?.sent)
        let note = try #require(late.answer?.sendBack)
        await ui.store.sendBackAnswer(late.task, note: note)
        let task = try #require(ui.store.selectedTaskId)
        #expect(ui.store.chats.taskSendBackNotes[task]?.contains("Keep the session for a week.") == true)
    }

    @Test(arguments: ["crew-finished", "crew-viewer", "crew-offline"])
    func readOnly(_ state: String) async throws {
        let ui = CrewWindow(state)
        defer { ui.close() }
        try await ui.wait("crew.post.4")
        if state == "crew-finished" { try await ui.wait("crew.cost") }
        #expect(!ui.has("crew.reply.4") && !ui.has("crew.actions.4") && !ui.has("crew.stop.1") && !ui.has("crew.first.3"))
    }
}
#endif
