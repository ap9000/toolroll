import AppKit
import SwiftUI
import Testing
import ToolrollCore
@testable import ToolrollApp

@MainActor
@Test("Live work unfolds above the Lead draft and returns to the conversation")
func liveShelfJourney() async throws {
    let store = WorkbenchStore(demoMode: true)
    LeadWorkFixtures.open(store, [LeadWorkFixtures.question])
    let draft = "Which tests are still running?"
    store.workDraftText = draft
    let screen = Screen(WorkHomeView(store: store).frame(width: 880, height: 720))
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

    let summary = "3 live · 2 projects"
    #expect(!store.shelfSelection.expanded)
    try await press(summary)
    try await press("toolroll, Start workflow on preset task creation")
    #expect(store.shelfSelection.project == "toolroll")
    try await until {
        let root = screen.window.contentView
        guard let message = shelfFrame("You: " + LeadWorkFixtures.question.text, in: root),
              let header = shelfFrame("Back to projects", in: root),
              let send = shelfFrame("Ask " + store.leadChat.leadName, in: root) else { return false }
        return !message.isEmpty && !send.isEmpty && message.minY >= header.maxY && header.minY > send.maxY
    }
    let first = store.shelfSelection.lane
    try await press("#784 Release CI")
    #expect(first != nil && first != store.shelfSelection.lane)
    try await press("Back to projects")
    #expect(store.shelfSelection.expanded && store.shelfSelection.project == nil)
    try await press(summary)
    #expect(!store.shelfSelection.expanded)
    #expect(store.workDraftText == draft)
    try await press(summary)
    try await press("toolroll, Start workflow on preset task creation")
    try await press("Ask " + store.leadChat.leadName)
    try await until { store.leadChat.messages.contains { $0.text == draft } }
    #expect(store.shelfSelection.project == "toolroll")
    try await press("Fold shelf")
    #expect(!store.shelfSelection.expanded)
    try await press(summary)
    try await press("toolroll, Start workflow on preset task creation")
    try await press("Modular Workflow Step")
    #expect(store.selectedChatThread?.title == "Modular Workflow Step")
    #expect(store.shelfSelection.project == "toolroll")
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
