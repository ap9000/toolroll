import AppKit
import SwiftUI
import Testing
import ToolrollSharedUI
@testable import ToolrollApp
@testable import ToolrollCore

@MainActor
extension AccountSwitchTests {
    private func place(_ name: String, in screen: Screen) throws -> CGRect {
        let found = screen.control(name)?.accessibilityFrame?() ?? screen.frame(of: name)
        let place = try #require(found, "Missing: \(name)")
        try #require(place.width > 0 && place.height > 0, "No room: \(name)")
        return place
    }

    func expectOneLine(_ names: [String], in screen: Screen) throws {
        let middles = try names.map { (name: $0, y: try place($0, in: screen).midY) }
        let first = try #require(middles.first)
        for one in middles { #expect(abs(one.y - first.y) <= 1, "\(one.name) is \(one.y - first.y) points off \(first.name)") }
    }

    @Test("The message box keeps its controls on one line", arguments: [true, false], [1, 3])
    func messageBoxLines(lead: Bool, lines: Int) async throws {
        let store = WorkbenchStore(demoMode: true)
        store.isSetupOpen = false
        store.preferredOrchestrationMode = "lead"
        if lead { store.openLeadCanvas() }
        store.workDraftText = Array(repeating: "Keep the place", count: lines).joined(separator: "\n")
        let screen = Screen(WorkHomeView(store: store))
        defer { screen.close() }
        try await until("The message box") { screen.containsIdentifier("work.prompt") && screen.containsIdentifier("setup.menu") }
        if lead {
            try await until("Lead model") { screen.exposes("GPT-6.3 Astra") }
            try expectOneLine(["shelf.summary", "composer.project", "lead.model"], in: screen)
            let projectPill = try place("composer.project", in: screen)
            let send = try place("home.send", in: screen)
            #expect(projectPill.minY > send.maxY)
            let controls = ["home.send", "composer.attach", "Start voice dictation", "Send to"]
            try expectOneLine(controls + ["setup.menu"], in: screen)
            try checkPrompt(lines, in: screen)
            store.preferredOrchestrationMode = "chat"
            try await until("Direct chat model") { screen.exposes("Chat model") }
            try expectOneLine(["shelf.summary", "composer.project"], in: screen)
            try expectOneLine(controls + ["Chat model"], in: screen)
            try checkPrompt(lines, in: screen)
        } else {
            let controls = ["home.send", "composer.attach", "Start voice dictation", "setup.menu"]
            try expectOneLine(controls, in: screen)
            let words = try place("work.prompt", in: screen), send = try place("home.send", in: screen)
            #expect(words.minY > send.maxY)
        }
    }

    private func checkPrompt(_ lines: Int, in screen: Screen) throws {
        let words = try place("work.prompt", in: screen), send = try place("home.send", in: screen)
        if lines == 1 {
            #expect(abs(words.midY - send.midY) <= 1)
        } else {
            #expect(words.height > send.height)
            #expect(send.minY >= words.minY - 4 && send.midY < words.midY)
        }
    }

    @Test("The buttons on a drafted workflow end where its card's text ends", arguments: [360.0, 440, 900])
    func proposalButtonsReachTheEdge(width: Double) async throws {
        let screen = Screen(WorkflowProposalSample().frame(width: width, height: 840))
        defer { screen.close() }
        try await until("The draft") {
            screen.containsIdentifier("proposal.cost") && screen.control("proposal.edit")?.isAccessibilityEnabled?() == true
        }
        let approve = try place("proposal.approve", in: screen), edit = try place("proposal.edit", in: screen)
        let row = try place("proposal.cost", in: screen)
        #expect(abs(edit.maxX - row.maxX) <= 1)
        #expect(abs(approve.minX - row.minX) <= 1)
        #expect(approve.width > edit.width && abs(approve.midY - edit.midY) <= 1)
    }
}
