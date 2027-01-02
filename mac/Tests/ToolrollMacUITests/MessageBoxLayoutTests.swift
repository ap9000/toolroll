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
        #expect(screen.frame(of: "Start voice dictation") == nil)
        if lead {
            try await until("Lead model") { screen.exposes("GPT-6.3 Astra") }
            try expectOneLine(["Work", store.leadChat.leadName], in: screen)
            try expectOneLine(["shelf.summary", "composer.project", "lead.model"], in: screen)
            let projectPill = try place("composer.project", in: screen)
            let send = try place("home.send", in: screen)
            #expect(projectPill.minY > send.maxY)
            let controls = ["home.send", "composer.attach", "Send to"]
            try expectOneLine(controls + ["setup.menu"], in: screen)
            try checkPrompt(lines, in: screen)
            store.preferredOrchestrationMode = "chat"
            try await until("Direct chat model") { screen.exposes("Chat model") }
            try expectOneLine(["shelf.summary", "composer.project"], in: screen)
            try expectOneLine(controls + ["Chat model"], in: screen)
            try checkPrompt(lines, in: screen)
        } else {
            let controls = ["home.send", "composer.attach", "setup.menu"]
            try expectOneLine(controls, in: screen)
            let words = try place("work.prompt", in: screen), send = try place("home.send", in: screen)
            #expect(words.minY > send.maxY)
        }
    }

    private static let longName = "storefront-checkout-payments-and-refunds-service"
    private static let longLead = "Storefront Checkout and Refunds Release Lead"

    @Test("Long project and Lead names give way, so nothing leaves a narrow message box", arguments: [440, 560, 900] as [CGFloat])
    func longNamesFit(width: CGFloat) async throws {
        let store = WorkbenchStore(demoMode: true)
        store.isSetupOpen = false
        store.preferredOrchestrationMode = "lead"
        store.openLeadCanvas()
        store.activeProject = Self.longName
        store.leadChat = LeadChatResponse(leadName: Self.longLead, canSend: true, busy: false, messages: store.leadChat.messages)
        let screen = Screen(WorkHomeView(store: store))
        screen.window.setContentSize(NSSize(width: width, height: 900))
        defer { screen.close() }
        try await until("The line") { screen.containsIdentifier("composer.project") && screen.containsIdentifier("lead.model") }
        let names = ["shelf.summary", "composer.project", "lead.model"]
        try expectOneLine(names, in: screen)
        let places = try names.map { try place($0, in: screen) }
        let edge = screen.window.convertToScreen(screen.window.contentView!.frame)
        #expect(edge.width == width)
        let left = edge.minX, right = edge.maxX
        #expect(places[0].minX >= left - 1 && places[2].maxX <= right + 1)
        #expect(places[0].maxX <= places[1].minX && places[1].maxX <= places[2].minX)
        #expect(places[1].width <= 201)
        #expect(MainWorkbenchView.mainPanelMinWidth >= 440)
        #expect(places[0].width >= 130 && places[1].width >= 96)

        let line = ["composer.attach", "work.prompt", "composer.mode", "Start voice dictation"]
        try expectOneLine(line, in: screen)
        let row = try line.map { try place($0, in: screen) }
        #expect(row[0].minX >= left - 1 && row[3].maxX <= right + 1)
        for (one, next) in zip(row, row.dropFirst()) { #expect(one.maxX <= next.minX + 1) }
        #expect(row[1].width >= 119 && row[2].width >= 96)
        #expect(!screen.containsIdentifier("home.send"))
        store.workDraftText = "Keep the selected project when I switch tabs."
        try await until("Send replaces dictation") {
            screen.containsIdentifier("home.send") && screen.frame(of: "Start voice dictation") == nil
        }
        #expect(screen.exposes("Ask \(Self.longLead)"))

        store.preferredOrchestrationMode = "chat"
        try await until("Direct chat model") { screen.exposes("Chat model") }
        #expect(try place("home.send", in: screen).maxX <= right + 1)
    }

    @Test("The project can be changed while live work is open, and opening it keeps the same shelf")
    func projectWhileOpen() async throws {
        let store = WorkbenchStore(demoMode: true)
        store.isSetupOpen = false
        store.preferredOrchestrationMode = "lead"
        store.openLeadCanvas()
        let screen = Screen(WorkHomeView(store: store))
        defer { screen.close() }
        try await until("The shelf") { screen.containsIdentifier("shelf.summary") && !store.primaryShelf.mounts.isEmpty }
        let mounts = store.primaryShelf.mounts
        try await until("Open") { screen.control("shelf.summary")?.accessibilityPerformPress?() == true }
        try await until("Opened") { store.primaryShelf.selection.expanded }
        try await until("The project stays") { screen.containsIdentifier("composer.project") }
        #expect(store.primaryShelf.mounts == mounts)
        #expect(try place("composer.project", in: screen).maxY <= place("shelf.summary", in: screen).minY)
        let clicks = CountedClicks(), next = try #require(store.allProjects.last)
        try await until("Projects") { screen.control("composer.project")?.accessibilityPerformPress?() == true }
        try await until("The last project") { clicks.pressPopover(screen, "choice.project.\(next)") }
        try await until("Chosen") { store.activeProject == next }
        #expect(store.primaryShelf.selection.expanded)
    }

    private func popover(beside screen: Screen, holding id: String) -> NSWindow? {
        NSApp.windows.first { $0.isVisible && $0 !== screen.window && screen.control(id, in: $0.contentView) != nil }
    }

    private func type(_ code: UInt16, _ characters: String, in window: NSWindow) throws {
        window.sendEvent(try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
                                                       context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)))
    }

    @Test("The Project and Ask Lead lists open, say what is chosen, and take a choice", arguments: [false, true])
    func composerLists(keyboard: Bool) async throws {
        let store = WorkbenchStore(demoMode: true)
        store.isSetupOpen = false
        store.preferredOrchestrationMode = "lead"
        store.openLeadCanvas()
        store.activeProject = try #require(store.allProjects.first)
        let screen = Screen(WorkHomeView(store: store))
        defer { screen.close() }
        let clicks = CountedClicks(), first = try #require(store.allProjects.first), last = try #require(store.allProjects.last)
        #expect(first != last)
        func choose(_ id: String, steps: Int) async throws {
            try await until("The list with \(id)") { popover(beside: screen, holding: "choice." + id) != nil }
            let list = try #require(popover(beside: screen, holding: "choice." + id))
            guard keyboard else {
                #expect(clicks.pressPopover(screen, "choice." + id))
                return
            }
            list.makeKey()
            for _ in 0..<steps {
                try type(125, "\u{F701}", in: list)
                await Task.yield()
            }
            try type(36, "\r", in: list)
        }
        try await until("Projects") { screen.control("composer.project")?.accessibilityPerformPress?() == true }
        try await until("The chosen project") { popover(beside: screen, holding: "choice.project.\(first)") != nil }
        let row = screen.control("choice.project.\(first)", in: popover(beside: screen, holding: "choice.project.\(first)")?.contentView)
        #expect((row as? NSAccessibilityElementProtocol & NSObject)?.value(forKey: "accessibilitySelected") as? Bool == true)
        try await choose("project.\(last)", steps: store.allProjects.count)
        try await until("The other project") { store.activeProject == last }
        try await until("The list closes") { popover(beside: screen, holding: "choice.project.\(last)") == nil }

        try await until("Ask Lead") { screen.control("composer.mode")?.accessibilityPerformPress?() == true }
        try await choose("mode.task", steps: 3)
        try await until("New task") { store.preferredOrchestrationMode == "task" }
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
