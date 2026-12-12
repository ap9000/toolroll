import Foundation
import Testing
import ToolrollApp
import ToolrollCore

@Test("A disconnected Mac keeps an immediate pin as the same draft through retries")
@MainActor
func canvasFilingRetry() async throws {
    let profiles = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: profiles))
    await store.createCanvasPin(route: "/work", path: "/work", xFrac: 0.3, yFrac: 0.7,
                                kind: .change, body: "Move the status below the title.", fileImmediately: true)
    let original = try #require(store.canvasPins.first)
    #expect(store.draftCanvasPins == [original])
    let identity = CanvasPinTaskText.filingKey(project: nil, batch: [original])
    await store.submitDraftPins(grouping: .perPin)
    #expect(CanvasPinTaskText.filingKey(project: nil, batch: store.draftCanvasPins) == identity)
    #expect(store.draftCanvasPins == [original])
    #expect(store.canvasPins.count == 1)
    #expect(store.canvasPins.first?.linkedTaskId == nil)
}
