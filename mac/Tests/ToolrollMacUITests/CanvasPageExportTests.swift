import AppKit
import Testing
import ToolrollCore
import ToolrollShared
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
