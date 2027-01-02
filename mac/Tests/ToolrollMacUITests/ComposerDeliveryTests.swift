import Foundation
import SwiftUI
import Testing
import struct ToolrollShared.WorkflowList
import struct ToolrollShared.WorkflowInput
import struct ToolrollShared.WorkflowReview
import struct ToolrollShared.WorkflowResult
@testable import ToolrollCore
@testable import ToolrollApp

@MainActor
struct ComposerDeliveryTests {
    @Test("Reviewing a workflow keeps the composer intact and sends only the selected revision and answers")
    func workflowSelection() throws {
        let store = workbench(demo: true)
        store.workDraftText = "Also check the return date"
        let catalog = WorkflowList.example
        let row = try #require(catalog.rows.first)
        let input = WorkflowInput(project: catalog.project, row: row, answers: ["Order 82"])
        let data = try JSONEncoder().encode(input)
        let fields = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(Set(fields.keys) == ["id", "project", "revision", "answers"])
        #expect(WorkflowReview.example(input).lines.contains("Order 82"))
        #expect(store.workDraftText == "Also check the return date")
        let draft = try JSONDecoder().decode(LeadChatCard.self, from: Data(#"{"id":32,"kind":"action","workflow":true}"#.utf8))
        #expect(draft.workflow == true)
        #expect(WorkflowReview.example(WorkflowInput(proposal: draft.id)).button == "Create workflow")
    }

    @Test("Only full local sign-in can confirm a workflow")
    func workflowAuthority() async {
        let store = workbench()
        store.isLocalSession = true
        for method in [LocalSessionAuthMethod.localOwnerProver, .passwordSignIn, .keychainSignIn] {
            let local = LocalSessionCredentials(origin: "http://127.0.0.1", account: "operator", cookieHeader: "session=fixture",
                                                csrf: "", key: "", epoch: "", databasePath: "fixture.db", authMethod: method)
            let client = ToolrollClient(localSession: local)
            let permitted = await client.canConfirmWorkflow
            #expect(permitted == (method != .localOwnerProver))
            store.client = client
            #expect(!store.hasFullLocalSession)
            store.adoptRenewedSession(local)
            #expect(store.hasFullLocalSession == permitted)
        }
        store.client = nil
        #expect(!store.hasFullLocalSession)
    }

    @Test("A workflow survives local sign-in only on the same server, account and installation")
    func workflowSignIn() {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profile")),
                                   pageDraftDirectory: root.appendingPathComponent("drafts"))
        func login(_ method: LocalSessionAuthMethod, _ server: String = "https://one.invalid",
                   _ account: String = "operator", _ database: String = "first.db") {
            store.adoptRenewedSession(.init(origin: server, account: account, cookieHeader: "session=" + UUID().uuidString,
                                          csrf: "", key: "", epoch: "", databasePath: database, authMethod: method))
        }
        login(.localOwnerProver)
        let original = store.pageSessionID
        login(.passwordSignIn)
        login(.keychainSignIn)
        #expect(store.pageSessionID == original)
        login(.passwordSignIn, "https://two.invalid")
        let otherServer = store.pageSessionID
        #expect(otherServer != original)
        login(.passwordSignIn, "https://two.invalid", "reviewer")
        let otherPerson = store.pageSessionID
        #expect(otherPerson != otherServer)
        login(.passwordSignIn, "https://two.invalid", "reviewer", "second.db")
        #expect(store.pageSessionID != otherPerson)
    }

    private func workbench(demo: Bool = false) -> WorkbenchStore {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        return WorkbenchStore(profileStore: ProfileStore(fileURL: file), demoMode: demo)
    }

    @Test("Overlay cannot send or clear Work Home’s in-flight draft")
    func overlayInFlight() throws {
        let store = workbench()
        store.workDraftText = "Check the total"
        let attempt = store.workDraft.begin()
        let sent = try #require(attempt)
        CardOverlayView(store: store, controller: .shared).sendOverlayMessage()
        #expect(store.workDraftText == sent.text && store.workDraft.isSending)
        store.workDraft.finish(sent, .failed("Offline"))
        #expect(store.workDraftText == sent.text && !store.workDraft.delivered)
    }

    @Test("An unconfirmed overlay send keeps the draft and attachment")
    func overlayFailure() async {
        let store = workbench()
        let folder = ComposerAttachment(kind: .folder, path: "/shop", displayName: "Shop")
        store.workDraft = ComposerDraft(text: "Check totals", attachments: [folder])
        let overlay = CardOverlayView(store: store, controller: .shared)
        let send = overlay.sendOverlayMessage()
        #expect(store.workDraft.isSending)
        #expect(overlay.sendOverlayMessage() == nil)
        await send?.value
        #expect(store.workDraftText == "Check totals" && store.workDraftAttachments == [folder])
        #expect(store.workDraft.problem != nil && !store.workDraft.delivered)
    }

    @Test("Work Home and Auto overlay share a Lead retry key until the destination changes")
    func crossSurfaceLeadRetry() async throws {
        @Bindable var store = workbench()
        store.workDraftText = "Check totals"
        store.activeProject = "Shop"
        let overlay = CardOverlayView(store: store, controller: .shared)

        func failedKey(_ send: Task<Void, Never>?) async throws -> String {
            let task = try #require(send)
            await task.value
            try #require(store.workDraft.problem != nil)
            return try #require(store.workDraft.retry).key
        }

        let home = try await failedKey(store.submitLeadDraft($store.workDraft, project: store.activeProject))
        let auto = try await failedKey(overlay.sendOverlayMessage())
        #expect(auto == home)
        let back = try await failedKey(store.submitLeadDraft($store.workDraft, project: store.activeProject))
        #expect(back == auto)

        store.activeProject = "Orders"
        let orders = try await failedKey(overlay.sendOverlayMessage())
        #expect(orders != back)
        store.activeProject = "Shop"
        let shop = try await failedKey(overlay.sendOverlayMessage())
        #expect(shop != orders)
        store.selectedProject = "/shop"
        let scoped = try await failedKey(overlay.sendOverlayMessage())
        #expect(scoped == shop)
        store.activeProject = "/billing"
        let billing = try await failedKey(store.submitLeadDraft($store.workDraft, project: store.composerProject))
        #expect(billing != scoped)
        #expect(store.leadDestination("Check totals", project: nil).path == "/billing")
        #expect(store.leadProjectPath == "/billing")
        store.selectedProject = "/orders"
        let filtered = try await failedKey(overlay.sendOverlayMessage())
        #expect(filtered == billing)
        #expect(store.leadProjectPath == "/billing")
    }

    @Test("A task filing in progress cannot be submitted twice and an offline draft stays editable")
    func offlineFiling() async {
        @Bindable var store = workbench()
        store.workDraft = ComposerDraft(text: "Round the invoice")
        let send = store.submitTaskDraft($store.workDraft, project: "/shop", planFirst: true)
        #expect(store.workDraft.isSending)
        #expect(store.submitTaskDraft($store.workDraft, project: "/shop", planFirst: true) == nil)
        await send?.value
        #expect(!store.workDraft.delivered && store.workDraft.problem != nil)
        #expect(store.workDraft.text == "Round the invoice")
        store.workDraft.text += " after tax"
        #expect(store.workDraft.problem == nil)
    }

    @Test("Demo steering cannot acknowledge a note")
    func demoSteering() async {
        let store = workbench(demo: true)
        store.chats.taskSteerDrafts["tax"] = ComposerDraft(text: "Keep cents")
        await store.submitSteerDraft(taskId: "tax")?.value
        let draft = store.chats.taskSteerDrafts["tax"]
        #expect(draft?.delivered == false && draft?.problem != nil && draft?.text == "Keep cents")
    }

    @Test("Home keeps waiting work visible with existing Lead history and independent sort ranks")
    func homeWithHistory() {
        let store = workbench(demo: true)
        store.openWorkHome()
        #expect(!store.leadChat.messages.isEmpty)
        #expect(!store.showLeadConversation)
        let home = WorkHomeView(store: store)
        #expect(!home.waiting.isEmpty && home.waiting == store.needsRows)
        #expect(home.running == store.runningRows)
        let history = store.leadChat.messages.count
        store.workDraftText = "Check the checkout total"
        store.prepareLeadPrompt("Catch me up")
        #expect(store.workDraftText == "Check the checkout total" && !store.showLeadConversation)
        store.workDraftText = ""
        store.prepareLeadPrompt("Catch me up")
        #expect(store.workDraftText == "Catch me up" && store.leadChat.messages.count == history)
        #expect(store.showLeadConversation)
        store.openWorkHome()
        store.openLeadCanvas()
        #expect(store.showLeadConversation)
        store.openWorkHome()
        #expect(!store.showLeadConversation)
    }
}
