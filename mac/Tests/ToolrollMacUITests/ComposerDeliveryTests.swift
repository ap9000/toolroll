import Foundation
import SwiftUI
import Testing
import ToolrollCore
@testable import ToolrollApp

@MainActor
struct ComposerDeliveryTests {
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
        store.workDraft.finish(sent, error: "Offline")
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
        store.taskSteerDrafts["tax"] = ComposerDraft(text: "Keep cents")
        await store.submitSteerDraft(taskId: "tax")?.value
        let draft = store.taskSteerDrafts["tax"]
        #expect(draft?.delivered == false && draft?.problem != nil && draft?.text == "Keep cents")
    }
}
