import Foundation
import Testing
@testable import ToolrollShared

@Test func pageWireAndChoice() throws {
    let json = #"""
    {"project":{"id":"opaque","name":"App"},"page":{"slug":"layouts","path":"docs/pages/layouts.md",
     "frontmatter":{"genre":"future","status":"new","title":"Layouts","chosen_option":"B"},"digest":"abc","body":""},
     "options":[{"key":"B","title":"Stack"}],"returns":[],"base":{"state":"future"}}
    """#
    let detail = try JSONDecoder().decode(CanvasPageDetail.self, from: Data(json.utf8))
    #expect(detail.page.frontmatter.chosenOption == "B")
    #expect(detail.canEdit == nil)
    #expect(detail.base?.state == "future")
    #expect(CanvasPageApply.line(slug: detail.page.slug, title: "Layouts", option: detail.options.first)
            == "Go with option B: Stack (docs/pages/layouts.md).")
    #expect(CanvasPageApply.line(slug: "layouts", title: "Layouts\nnext", option: nil)
            == "Use docs/pages/layouts.md: Layouts next.")
    let list = #"{"project":{"id":"p","name":"App"},"canEdit":false,"pages":[],"invalid":[{"slug":"bad","message":"error"}],"total":0}"#
    #expect(try JSONDecoder().decode(CanvasPageList.self, from: Data(list.utf8)).invalid.count == 1)
}

@Test func pagesSplitAsTheServerSplitsThem() throws {
    struct Case: Decodable {
        let name: String, body: String, before: String, sections: [String: String], after: String
    }
    let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../test/fixtures/canvas-page-parts.json")
    for one in try JSONDecoder().decode([Case].self, from: Data(contentsOf: file)) {
        let parts = CanvasPageParts.split(one.body)
        #expect(parts.context == one.before, "\(one.name)")
        #expect(parts.sections == one.sections, "\(one.name)")
        #expect(parts.tail == one.after, "\(one.name)")
    }
}

@Test func onlyShownChoiceIsIncluded() {
    let context = "## Option ABC\n  ~~~\n## C: example\n~~~\n"
    let a = "## Option A — First\n### Details\n```\n## B: code\n```\n"
    let b = "## B) Second\r\nBody\r\n"
    let tail = "# Decision\n## Why\n"
    let parts = CanvasPageParts.split(context + a + b + tail)
    #expect(parts.sections == ["A": a, "B": b])
    #expect(parts.body(for: "B") == context + b + tail)
    #expect(CanvasPageParts.split(a + b + a + tail).body(for: "B") == b + a + tail)
    #expect(CanvasPageParts.split(context).body(for: nil) == context)
    let old = context + a + "## B) Older\n" + tail
    let changes = CanvasPageDiff.lines(old: CanvasPageParts.split(old).body(for: "B"), new: parts.body(for: "B"))
    #expect(changes.contains(.removed("## B) Older")))
    #expect(changes.contains(.added("Body")))
    #expect(!changes.contains(.added("## Option A — First")))
    let shared = String(repeating: "unchanged\n", count: 1200)
    let large = CanvasPageDiff.lines(old: "old\n" + shared + "end", new: "new\n" + shared + "changed")
    #expect(large.contains(.folded(1196)))
    #expect(!large.contains(.removed("unchanged")))
    #expect(CanvasPageDiff.lines(old: "", new: "first") == [.added("first")])
    #expect(CanvasPageDiff.lines(old: a, new: a).isEmpty)
}
