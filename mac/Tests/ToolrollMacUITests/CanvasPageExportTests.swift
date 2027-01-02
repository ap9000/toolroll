import AppKit
import Testing
import ToolrollCore
import struct ToolrollShared.CanvasPageDetail
import struct ToolrollShared.CanvasPageList
import struct ToolrollShared.CanvasPageOption
import struct ToolrollShared.CanvasPageSummary
@testable import ToolrollApp

@Test("A Canvas attachment is a 2x PNG capped at 8,000 pixels high")
@MainActor
func canvasPagePNG() throws {
    let option = CanvasPageOption(key: "A", title: "Keep both views")
    let page = CanvasPageDetail.Page(slug: "layout", path: "docs/pages/layout.md",
        frontmatter: .init(title: "Layout", genre: "ab-decision", status: "active"),
        digest: "v1", body: "## A: Keep both views\nTake notes while reading.\n## B: Full width\n"
            + String(repeating: "More room for the document.\n\n", count: 200))
    let detail = CanvasPageDetail(project: .init(id: "one", name: "Shop"), page: page, canEdit: false,
                                  options: [option, .init(key: "B", title: "Full width")], returns: [])
    for choice in detail.options {
        let png = try CanvasPageDocument(detail: detail, option: choice).png()
        #expect(png.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]))
        let image = try #require(NSBitmapImageRep(data: png))
        #expect(image.pixelsWide == 1440)
        if choice.key == "A" { #expect(image.pixelsHigh > 0 && image.pixelsHigh < 8000) }
        else { #expect(image.pixelsHigh == 8000) }
    }
}

@MainActor
extension AccountSwitchTests {
    @Test("A task's result or failure sits above the project's pages", arguments: ["review", "failure"])
    func taskNeedsComeBeforePages(state: String) async throws {
        let page = CanvasPageSummary(slug: "layout", title: "Checkout layout", genre: "note", status: "active", updatedAt: "",
                                     path: "docs/pages/layout.md", digest: "v1", threadIds: [], taskIds: ["totals"],
                                     options: [], preview: "Show the total once.")
        let list = CanvasPageList(project: .init(id: "shop", name: "Shop"), canEdit: false, pages: [page], total: 1)
        var steps: [String: Any] = ["version": 1, "task": ["id": "totals", "title": "Round once at checkout", "state": "done"], "cards": []]
        steps[state] = state == "review" ? ["run": 7, "receipt": "r", "source": "build", "accept": ["blockers": [String]()]]
            : ["line": "The checks failed.", "failedInARow": 1]
        let store = opened(["/engine/canvas/pages": ["data": try JSONEncoder().encode(list)], "/t/totals/steps": steps])
        store.isSetupOpen = false
        store.workRowsResponse = WorkRowsResponse(rows: [WorkRow(id: "totals", title: "Round once at checkout", status: .finished, word: "Done")])
        store.selectedTaskId = "totals"
        await store.loadSelectedTaskDetails(taskId: "totals")
        let screen = Screen(TaskCockpitView(store: store))
        defer { screen.close() }
        let ask = state == "review" ? "Ready for review" : "Needs attention"
        try await until("\(ask) and the page") { screen.frame(of: ask) != nil && screen.frame(of: "Checkout layout") != nil }
        let need = try #require(screen.frame(of: ask)), card = try #require(screen.frame(of: "Checkout layout"))
        #expect(need.minY >= card.maxY)
    }
}
