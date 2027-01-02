import AppKit
import SwiftUI
import Testing
@testable import ToolrollApp
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.DemoProposal
import struct ToolrollShared.JobSetup
import struct ToolrollShared.WorkflowInput

@MainActor
extension AccountSwitchTests {
    @Test("Approve a drafted workflow from its card in one click")
    func approveWorkflowProposal() async throws {
        var confirmations = [WorkflowInput]()
        let screen = Screen(WorkflowProposalSample(onConfirm: { confirmations.append($0) }))
        defer { screen.close() }
        var clicks = 0
        try await until("Approve is ready") { screen.press("Approve") }
        clicks += 1
        try await until("a single confirmation") { !confirmations.isEmpty }
        #expect(clicks == 1)
        #expect(confirmations.count == 1 && confirmations.first?.replace == nil)
    }

    @Test("Turn on crew chat for a running workflow in one click")
    func turnOnCrewChat() async throws {
        var confirmations = [WorkflowInput]()
        let screen = Screen(WorkflowProposalSample(state: "chat", onConfirm: { confirmations.append($0) }))
        defer { screen.close() }
        #expect(!screen.press("Edit"))
        var clicks = 0
        try await until("Turn on is ready") { screen.press("Turn on") }
        clicks += 1
        try await until("a single confirmation") { !confirmations.isEmpty }
        #expect(clicks == 1)
        #expect(confirmations.count == 1)
    }

    @Test("Choose the setup beside Send in two clicks, then approve the draft it brings in one")
    func sendWithSetupFromTheLeadComposer() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: file), demoMode: true)
        store.openLeadCanvas()
        store.workDraftText = "Make lists work offline"
        let before = store.leadChat.messages.count
        let screen = Screen(WorkHomeView(store: store))
        defer { screen.close() }
        var clicks = 0
        try await until("the setup arrow") { screen.press("Send with setup") }
        clicks += 1
        try await until("the setup choices") {
            NSApplication.shared.windows.contains { $0.isVisible && press("setup.send.both", in: $0.contentView) }
        }
        clicks += 1
        try await until("the message and its draft") { store.leadChat.messages.count == before + 2 }
        #expect(clicks == 2)
        let sent = store.leadChat.messages[before]
        #expect(sent.text == "Make lists work offline")
        #expect(sent.setup == JobSetup(planning: "dynamic", communication: "crew"))
        #expect(store.workDraftText.isEmpty)
        clicks = 0
        try await until("Approve is ready") { screen.press("Approve") }
        clicks += 1
        try await until("the approval") { screen.containsIdentifier("proposal.result") }
        #expect(clicks == 1)
    }

    @Test("Read why, change a step, then approve it on the same card")
    func editWorkflowProposal() async throws {
        var confirmations = [WorkflowInput]()
        let screen = Screen(WorkflowProposalSample(state: "replan", onConfirm: { confirmations.append($0) }))
        defer { screen.close() }
        var clicks = 0
        try await until("the details") { screen.control("proposal.details")?.accessibilityPerformPress?() == true }
        clicks += 1
        try await until("other options") { screen.containsIdentifier("proposal.alternatives") }
        #expect(clicks == 1)
        #expect(confirmations.isEmpty)
        clicks = 0
        try await until("Edit") { screen.press("Edit") }
        clicks += 1
        try await until("the step name") { proposalElement("proposal.title.conflicts", in: screen.window.attachedSheet?.contentView) != nil }
        let field = try #require(proposalElement("proposal.title.conflicts", in: screen.window.attachedSheet?.contentView))
        field.setAccessibilityValue?("Check the upload queue")
        try await until("Save") { screen.press("Save") }
        clicks += 1
        try await until("the revised draft") { screen.window.attachedSheet == nil && confirmations.count == 1 }
        #expect(confirmations.first?.replace?.steps.first?.title == "Check the upload queue")
        try await until("Approve") { screen.press("Approve") }
        clicks += 1
        try await until("the approval") { confirmations.count == 2 }
        #expect(clicks == 3)
        #expect(confirmations.last?.replace == nil)
    }

    @Test("A task page shows the setup its sender chose and approves its waiting draft in one click")
    func approveFromTheTaskPage() async throws {
        func object(_ value: some Encodable) throws -> [String: Any] {
            try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
        }
        let demo = DemoProposal(state: "chat")
        let card = LeadChatCard(id: DemoProposal.id, kind: "action", label: DemoProposal.title, workflow: true, workflowDraft: demo.summary)
        var reply = try object(demo.preview(.init(proposal: DemoProposal.id)))
        reply["said"] = "Crew chat is on."
        let store = opened([
            "/engine/workflows": reply,
            "/engine/chat": ["version": 1, "leadName": "Lead", "canSend": true, "busy": false, "room": "chat?task=lists",
                             "messages": [["id": 1, "role": "assistant", "text": "Both agents now edit the same code.", "cards": [try object(card)]]]],
            "/t/lists/steps": ["version": 1, "task": ["id": "lists", "title": "Make lists work offline", "state": "running"], "cards": [],
                               "setup": ["planning": "auto", "communication": "crew", "by": "Sam", "you": false]],
        ])
        store.isSetupOpen = false
        store.workRowsResponse = WorkRowsResponse(rows: [WorkRow(id: "lists", title: "Make lists work offline", status: .running, word: "Running")])
        store.selectedTaskId = "lists"
        await store.loadSelectedTaskDetails(taskId: "lists")
        #expect(store.stepCards?.setup?.receipt == "Crew chat · Chosen by Sam")
        let screen = Screen(TaskCockpitView(store: store))
        defer { screen.close() }
        var clicks = 0
        try await until("Turn on is ready") { screen.press("Turn on") }
        clicks += 1
        try await until("the change") { screen.containsIdentifier("proposal.result") }
        #expect(clicks == 1)
        let posts = AccountEngine.with { $0.posts.filter { $0.path == "/engine/workflows" }.map(\.raw) }
        #expect(posts.filter { $0.contains("step=confirm") }.count == 1)
    }

    private func press(_ id: String, in view: NSView?) -> Bool {
        proposalElement(id, in: view)?.accessibilityPerformPress?() == true
    }

    private func proposalElement(_ id: String, in view: NSView?) -> AnyObject? {
        func find(_ node: NSObject) -> NSObject? {
            func read(_ key: String) -> Any? {
                let selector = NSSelectorFromString(key)
                return node.responds(to: selector) ? node.perform(selector)?.takeUnretainedValue() : nil
            }
            if read("accessibilityIdentifier") as? String == id { return node }
            for child in read("accessibilityChildren") as? [NSObject] ?? [] {
                if let found = find(child) { return found }
            }
            return nil
        }
        view?.layoutSubtreeIfNeeded()
        return view.flatMap(find)
    }
}
