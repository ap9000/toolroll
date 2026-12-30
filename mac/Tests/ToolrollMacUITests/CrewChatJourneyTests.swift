import AppKit
import SwiftUI
import Testing
import ToolrollSharedUI
@testable import ToolrollApp

@MainActor
private func crewFind(_ match: (AnyObject) -> Bool, in object: AnyObject) -> AnyObject? {
    if match(object) { return object }
    for child in (object.accessibilityChildren?() ?? nil) ?? [] {
        if let found = crewFind(match, in: child as AnyObject) { return found }
    }
    return nil
}

@MainActor
func crewWait(_ id: String, in view: NSView, present: Bool = true) async throws {
    AccessibilityReaders.start()
    defer { AccessibilityReaders.stop() }
    let deadline = ContinuousClock.now.advanced(by: .seconds(5))
    func shown() -> Bool {
        view.layoutSubtreeIfNeeded()
        return crewFind({ $0.accessibilityIdentifier?() == id }, in: view) != nil
    }
    while shown() != present && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
    try #require(shown() == present, "Expected \(id), present = \(present)")
}

#if DEBUG
@MainActor
private final class CrewWindow {
    let store = WorkbenchStore(demoMode: true)
    let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 800, height: 880), styleMask: [.titled], backing: .buffered, defer: false)
    var taps = 0

    init(_ state: String) {
        store.crewSample = state
        if state == "crew-card" { store.openCrewSample(on: false) }
        AccessibilityReaders.start()
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: LeadTranscript(store: store, wide: true))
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

    func choose(_ title: String, from control: String = "crew.cost") async throws {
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
        func field(_ view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable { return field }
            return view.subviews.lazy.compactMap(field).first
        }
        let sheet = try #require(window.attachedSheet)
        let input = try #require(sheet.contentView.flatMap(field))
        sheet.makeFirstResponder(input)
        let editor = try #require(input.currentEditor() as? NSTextView)
        editor.insertText(text, replacementRange: editor.selectedRange())
        try await press("crew.send")
        try await wait("crew.input", present: false)
        try await wait("crew.notice")
    }
}

@MainActor @Suite(.serialized)
struct CrewChatJourneyTests {
    @Test func readSteerAndStop() async throws {
        let ui = CrewWindow("crew")
        defer { ui.close() }
        try await ui.wait("crew.post.6", present: false)
        try await ui.wait("crew.cost")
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
        try await ui.press("crew.stop.1")
        #expect(ui.taps == 1)
        try await ui.wait("crew.notice")
        #expect(ui.has("crew.cost") && ui.has("crew.stop.3"))
        try await ui.wait("crew.stop.1", present: false)
        ui.taps = 0
        try await ui.choose("Stop Claude")
        #expect(ui.taps == 2)
        try await ui.wait("crew.stop.3", present: false)
    }

    @Test func turnOnFromTheCard() async throws {
        let ui = CrewWindow("crew-card")
        defer { ui.close() }
        try await ui.wait("crew.options")
        #expect(!ui.has("crew.cost"))
        ui.taps = 0
        try await ui.press(label: "Turn on")
        #expect(ui.taps == 1)
        try await ui.wait("crew.cost")
        try await ui.wait("crew.post.1")
    }

    @Test(arguments: ["crew-finished", "crew-viewer", "crew-offline"])
    func readOnly(_ state: String) async throws {
        let ui = CrewWindow(state)
        defer { ui.close() }
        try await ui.wait("crew.post.4")
        #expect(!ui.has("crew.reply.4") && !ui.has("crew.actions.4") && !ui.has("crew.stop.1") && !ui.has("crew.first.3"))
    }
}
#endif
