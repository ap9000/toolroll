import Foundation
import CoreGraphics
import Testing
import SwiftUI
import ToolrollSharedUI
@testable import ToolrollShared
@testable import ToolrollSharedUI

@Test func pagePrefixKeepsCaretInText() {
    for (offset, expected) in [(3, 3), (4, 10), (5, 10), (6, 10), (8, 12)] {
        #expect(offset + prefixShift(at: offset, line: 4, old: 2, new: 6) == expected)
    }
    #expect(prefixShift(at: 1, line: 0, old: 6, new: 2) == 1)
    #expect(prefixShift(at: 1, line: 0, old: 6, new: 0) == -1)
}

#if os(iOS)
import SwiftUI
import UIKit

private final class DraftTextView: UITextView {
    var dismissed = false
    override func resignFirstResponder() -> Bool { dismissed = true; return true }
}

@MainActor @Test func pageMarkedDraft() throws {
    var saved = ""
    var requested = true
    let editor = PageTextEditor(text: Binding(get: { saved }, set: { saved = $0 }),
                                selection: .constant(NSRange(location: 0, length: 0)),
                                focusRequested: Binding(get: { requested }, set: { requested = $0 }))
    let coordinator = editor.makeCoordinator()
    let view = DraftTextView()
    coordinator.focusIfRequested(view)
    #expect(!requested)
    let bar = coordinator.bar(for: view)
    func button(_ label: String, in root: UIView) -> UIButton? {
        if let item = root as? UIButton, item.accessibilityLabel == label { return item }
        return root.subviews.compactMap { button(label, in: $0) }.first
    }
    for label in ["Undo", "Redo"] {
        let item = try #require(button(label, in: bar))
        #expect(!item.isEnabled)
    }
    view.setMarkedText("日本語", selectedRange: NSRange(location: 3, length: 0))
    try #require(view.markedTextRange != nil)
    coordinator.textViewDidChange(view)
    #expect(saved == "日本語")
    #expect(view.markedTextRange != nil)
    let hide = try #require(button("Hide keyboard", in: bar))
    hide.sendActions(for: .primaryActionTriggered)
    #expect(view.dismissed)
}
#endif

@Test func pageWireAndChoice() throws {
    let json = #"""
    {"project":{"id":"opaque","name":"App"},"page":{"slug":"layouts","path":"docs/pages/layouts.md",
     "frontmatter":{"genre":"future","status":"new","title":"Layouts","chosen_option":"B"},"digest":"abc","body":""},
     "options":[{"key":"B","title":"Stack"}],"returns":[],"base":{"state":"future"}}
    """#
    let detail = try JSONDecoder().decode(CanvasPageDetail.self, from: Data(json.utf8))
    var edit = CanvasPageEdit(project: "opaque", owner: "owner", slug: "layouts", title: "Layouts", body: "", expectedDigest: nil)
    #expect(edit.fields["genre"] == nil)
    edit.genre = "spec"
    #expect(try JSONDecoder().decode(CanvasPageEdit.self, from: JSONEncoder().encode(edit)).fields["genre"] == "spec")
    #expect(detail.page.frontmatter.chosenOption == "B")
    #expect(detail.canEdit == nil)
    #expect(detail.base?.state == "future")
    #expect(CanvasPageApply.line(slug: detail.page.slug, title: "Layouts", option: detail.options.first)
            == "Go with option B: Stack (docs/pages/layouts.md).")
    #expect(CanvasPageApply.line(slug: "layouts", title: "Layouts\nnext", option: nil)
            == "Use docs/pages/layouts.md: Layouts next.")
    let recommended = CanvasPageOption(key: "A", title: "Per order (Recommended)")
    #expect(recommended.displayTitle == "Per order" && recommended.isRecommended)
    #expect(CanvasPageApply.line(slug: "discounts", title: "Discounts", option: recommended)
            == "Go with option A: Per order (docs/pages/discounts.md).")
    let explicit = CanvasPageOption(key: "B", title: "Per item", recommended: true)
    #expect(explicit.displayTitle == "Per item" && explicit.isRecommended)
    let prefixed = InlineOptionText.parse("(Recommended) Keep subtle shadow")
    #expect(prefixed.label == "Keep subtle shadow" && prefixed.recommended)
    let plain = InlineOptionText.parse("Keep subtle shadow")
    #expect(plain.label == "Keep subtle shadow" && !plain.recommended)
    let list = #"{"project":{"id":"p","name":"App"},"canEdit":false,"pages":[],"invalid":[{"slug":"bad","message":"error"}],"total":0}"#
    #expect(try JSONDecoder().decode(CanvasPageList.self, from: Data(list.utf8)).invalid.count == 1)
    let original = PagePicture("Cart", source: "/r/2/evidence/5") { _ in Data() }
    let revision = PagePicture("Cart total", source: "/r/2/evidence/5") { _ in Data() }
    let other = PagePicture("Cart", source: "/r/3/evidence/6") { _ in Data() }
    var pictures = [original]
    pictures.appendScreens([revision, other])
    #expect(pictures.map(\.id) == [original.id, other.id])
}

@Test func pageAppRequiresTheSavedVersionAndPolicy() throws {
    let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../test/fixtures/page-app.json")
    let json = try String(contentsOf: file, encoding: .utf8)
    let page = CanvasPageDetail.Page(slug: "counter", path: "docs/pages/counter.md",
                                     frontmatter: .init(title: "Counter", genre: "app", status: "draft"),
                                     digest: String(repeating: "a", count: 64), body: "App unavailable.")
    var detail = CanvasPageDetail(project: .init(id: "project", name: "Shop"), page: page,
                                  canEdit: false, options: [], returns: [])
    func read(_ text: String) throws -> CanvasPageApp {
        let reply = try JSONDecoder().decode(CanvasPageApp.Reply.self, from: Data(text.utf8))
        return try CanvasPageApp(reply, for: detail)
    }
    let app = try read(json)
    #expect(app.html.contains("canary"))
    let header = try #require(app.responseHeaders["Content-Security-Policy"])
    #expect(header.contains("sandbox allow-scripts"))
    #expect(!header.contains("navigate-to"))
    #expect(throws: CanvasPageConflict.self) {
        try read(json.replacingOccurrences(of: header, with: header + "; navigate-to 'none'"))
    }
    #expect(!String(decoding: CanvasPageExport(page).html(), as: UTF8.self).contains("canary"))
    #expect(throws: CanvasPageConflict.self) {
        try read(json.replacingOccurrences(of: "allow-scripts", with: "allow-scripts allow-same-origin"))
    }
    detail.page.digest = String(repeating: "b", count: 64)
    #expect(throws: CanvasPageConflict.self) { try read(json) }
}

@Test func checklistUsesTheOriginalLineInTheSelectedOption() throws {
    let source = "## Option A\r\n- [ ] Ship\r\n## Option B\r\n🎁\r\n- [ ] Ship\r\n```\r\n- [ ] Ship\r\n```"
    let checklist = PageChecklist(source)
    let shown = CanvasPageParts.split(checklist.marked(source)).body(for: "B")
    let boxes = checklist.parts(shown).compactMap(\.item)
    #expect(boxes.count == 1)
    let box = try #require(boxes.first)
    #expect(checklist.toggling(box) == source.replacingOccurrences(of: "🎁\r\n- [ ]", with: "🎁\r\n- [x]"))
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

@MainActor @Test func pageDraftSignOutAndRetention() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let store = CanvasPageDraftStore(directory: folder)
    var draft = CanvasPageDraft(edit: .init(project: "shop", owner: "one", slug: "notes",
                                             title: "Summary", body: "Private", expectedDigest: "base"))
    try store.save(draft)
    #expect(store.load(owner: "one", project: "shop", slug: "notes") == draft)
    #expect(store.load(owner: "two", project: "shop", slug: "notes") == nil)
    let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.isExcludedFromBackupKey])
    let file = try #require(files.first)
    #if os(macOS)
    // On macOS the URL getter can return false even with the Time Machine exclusion present.
    #expect(getxattr(file.path, "com.apple.metadata:com_apple_backup_excludeItem", nil, 0, 0, 0) > 0)
    #expect(try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int == 0o600)
    #else
    #expect(try file.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
    #expect(try FileManager.default.attributesOfItem(atPath: file.path)[.protectionKey] as? FileProtectionType == .complete)
    #endif
    let retired = CanvasPageDraftStore(directory: folder) { _ in false }
    retired.removeIfMatching(draft)
    #expect(throws: Error.self) { try retired.save(draft) }
    #expect(retired.load(owner: "one", project: "shop", slug: "notes") == nil)
    let otherWindow = CanvasPageDraftStore(directory: folder)
    #expect(otherWindow.load(owner: "one", project: "shop", slug: "notes") == draft)
    var continued = draft
    continued.edit.body = "Second window"
    try otherWindow.save(continued)
    store.removeIfMatching(draft)
    #expect(otherWindow.load(owner: "one", project: "shop", slug: "notes") == continued)
    otherWindow.removeIfMatching(continued)
    #expect(store.load(owner: "one", project: "shop", slug: "notes") == nil)
    try store.save(draft)
    let later = Date().addingTimeInterval(86_401)
    #expect(store.load(owner: "one", project: "shop", slug: "notes", now: later) == nil)
    draft.earlier = String(repeating: "z", count: 257 * 1024)
    #expect(throws: Error.self) { try store.save(draft) }
    draft.earlier = nil
    for i in 0..<9 {
        draft.edit = .init(project: "shop", owner: "one", slug: "p-\(i)", title: "Summary", body: "Private", expectedDigest: "base")
        try store.save(draft)
    }
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).count == 8)
    let next = CanvasPageDraftStore(directory: folder, session: "next")
    #expect(next.load(owner: "one", project: "shop", slug: "p-8") == nil)
    try store.save(draft)
    store.endSession()
    #expect(throws: Error.self) { try store.save(draft) }
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
    #expect(CanvasPageDraftStore(directory: folder).load(owner: "one", project: "shop", slug: "p-8") == nil)
}

@MainActor @Test func pageHistoryMatchesRequestedVersion() throws {
    let response = ###"{"state":"version","ref":"first","title":"Receipts","body":"## A: Short\nTotal\n## B: Long\nDetails"}"###
    let version = try JSONDecoder().decode(CanvasPageHistory.self, from: Data(response.utf8))
    #expect(throws: CanvasPageHistory.Failure.self) { try version.document(for: "other") }
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let store = CanvasPageDraftStore(directory: folder)
    var detail = CanvasPageDetail(project: .init(id: "shop", name: "Shop"),
        page: .init(slug: "receipt", path: "docs/pages/receipt.md",
                    frontmatter: .init(title: "Now", genre: "note", status: "active"), digest: "current", body: "Latest"),
        canEdit: true, options: [], returns: [])
    detail.draftScope = "reader"
    try store.stageVersion(version, ref: "first", for: detail)
    #expect(throws: CanvasPageHistory.Failure.self) {
        try store.stageVersion(.demo("bbbb2222"), ref: "bbbb2222", for: detail)
    }
    let draft = try #require(store.load(owner: "reader", project: "shop", slug: "receipt"))
    #expect(draft.edit.title == version.title && draft.edit.body == version.body)
    #expect(draft.edit.expectedDigest == "current")
    let before = try version.document(for: "first")
    let after = try CanvasPageHistory.demo("bbbb2222").document(for: "bbbb2222")
    let lines = CanvasPageDiff.lines(old: before.title + "\n" + before.body, new: after.title + "\n" + after.body)
    #expect(lines.contains(.removed("Receipts")))
    #expect(lines.contains(.removed("Total")))
    #expect(lines.contains(.removed("Details")))
    #expect(lines.contains(.added("Discount totals")))
}

@Test func pageTableKeepsMissingAmountsAndUnitsDistinct() throws {
    let lines = ["| Method | Cost |", "| --- | ---: |", #"| Express \| next day | $10 |"#, "| Standard | |", "| Credit | -$2.50 |"]
    let table = try #require(CanvasPageTable.read(lines, at: 0))
    #expect(table.rows[0][0] == "Express | next day")
    #expect(CanvasPageTable.amounts(table.rows.map { $0[1] }) == [10, nil, -2.5])
    for cells in [["$2", "10"], ["£7", "$5"], ["12%", "12"], ["=1+1", "2"], ["12", "unknown"], ["", ""]] {
        #expect(CanvasPageTable.amounts(cells) == nil)
    }
}

@Test func pageCitationGrammar() throws {
    struct Example: Decodable { let body: String, labels: [String] }
    let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../test/fixtures/page-citations.json")
    for item in try JSONDecoder().decode([Example].self, from: Data(contentsOf: file)) {
        let citations = PageCitations(item.body)
        #expect(citations.labels == item.labels)
        let rendered = citations.links(in: AttributedString(citations.markdown))
        #expect(rendered.runs.compactMap { $0.link }.compactMap(PageCitations.index) == Array(item.labels.indices))
    }
    #expect(PageCitations(String(repeating: "[[run:1|Build]] ", count: 500)).labels.count == 40)
    #expect(PageCitations("[[run:1|" + String(repeating: "a", count: 161) + "]]").labels.isEmpty)
}

@Test func pageExportKeepsExamplesAndPaginatesWithoutResolvingLiveRows() throws {
    let page = CanvasPageDetail.Page(slug: "receipt", path: "receipt.md",
        frontmatter: .init(title: "</title><script>", genre: "note", status: "draft"), digest: "saved",
        body: "[[live:spend period=month limit=2]]\n~~~\n[[live:tasks limit=1]]\n~~~\n" +
            String(repeating: "Receipt line\n", count: 160))
    let copy = CanvasPageExport(page)
    let html = String(decoding: copy.html(), as: UTF8.self)
    #expect(!html.contains("<script>"))
    #expect(!html.contains("live:spend"))
    #expect(html.contains("[[live:tasks limit=1]]"))
    #expect(html.contains("Live data is not included."))
    let data = try copy.pdf()
    let provider = try #require(CGDataProvider(data: data as CFData))
    let pdf = try #require(CGPDFDocument(provider))
    #expect(pdf.numberOfPages > 1)

    var deck = page
    deck.frontmatter.genre = "deck"
    deck.body = "## Totals\r\n~~~\r\n## Example\r\n~~~\r\n### Details\n---\n## Savings\n" + page.body
    let slides = CanvasPageExport(deck)
    let exported = String(decoding: slides.html(), as: UTF8.self)
    #expect(exported.components(separatedBy: "</section>").count == 3)
    #expect(!exported.contains("live:spend"))
    let slideData = try slides.pdf()
    let slideProvider = try #require(CGDataProvider(data: slideData as CFData))
    let presentation = try #require(CGPDFDocument(slideProvider))
    #expect(presentation.numberOfPages == 2)
}

@Test func pageBlockGrammar() throws {
    struct Example: Decodable { let body: String, blocks: [PageBlock], labels: [String]? }
    let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../test/fixtures/page-blocks.json")
    for item in try JSONDecoder().decode([Example].self, from: Data(contentsOf: file)) {
        #expect(PageCitations(item.body).labels == (item.labels ?? []))
        #expect(PageBlock.parse(item.body) == item.blocks)
    }
}

@MainActor @Test func replyPageDisconnectKeepsReadOnlyCardsUntilAccessIsDenied() async {
    @MainActor final class State { var window = LeadPageWindow() }
    enum Failure: Error { case disconnected, refused }
    let state = State()
    let binding = Binding(get: { state.window }, set: { state.window = $0 })
    let refs = [LeadPageRef(id: 1, latest: true, options: false)]
    let card = LeadPage.examples[0]
    await LeadPageWindow.load(refs, into: binding) { _ in LeadPageBatch(cards: [card], canEdit: true) }
    #expect(state.window.canEdit)
    await LeadPageWindow.load(refs, into: binding, disconnected: { $0 as? Failure == .disconnected }) { _ in
        throw Failure.disconnected
    }
    #expect(state.window.cards == [card])
    #expect(state.window.failed && !state.window.canEdit)
    await LeadPageWindow.load(refs, into: binding) { _ in throw Failure.refused }
    #expect(state.window.cards.isEmpty)
    #expect(!state.window.canEdit)
}

@Test func presenterKeepsOrdinaryNotesAndFencedHeadingsOnScreen() {
    let visible = "## Proposal\nNote:\nShip today.\n~~~\n### Presenter notes\n~~~"
    let slide = CanvasSlide(visible + "\n### Presenter notes\nAsk for feedback.")
    #expect(slide.content == visible)
    #expect(slide.notes == "Ask for feedback.")
    #expect(CanvasSlide(visible).notes == nil)
}

@Test func canvasPageAppPolicyBlocksUnexpectedNavigationsAndPreservesCSP() throws {
    let digest = String(repeating: "a", count: 64)
    let expected = try #require(CanvasPageAppPolicy.documentURL(digest: digest))
    #expect(CanvasPageAppPolicy.documentURL(digest: "not-a-digest") == nil)
    #expect(CanvasPageAppPolicy.permitsNavigation(url: expected, expected: expected, isMainFrame: true, isOtherNavigation: true))
    #expect(!CanvasPageAppPolicy.permitsNavigation(url: expected, expected: expected, isMainFrame: false, isOtherNavigation: true))
    #expect(!CanvasPageAppPolicy.permitsNavigation(url: expected, expected: expected, isMainFrame: true, isOtherNavigation: false))
    #expect(!CanvasPageAppPolicy.permitsNavigation(url: URL(string: "https://example.com"), expected: expected, isMainFrame: true, isOtherNavigation: true))

    let csp = "default-src 'none'; sandbox allow-scripts; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    let raw = #"{"digest":"\#(digest)","csp":"\#(csp)","htmlBase64":"\#(Data("<h1>Hi</h1>".utf8).base64EncodedString())"}"#
    let reply = try JSONDecoder().decode(CanvasPageApp.Reply.self, from: Data(raw.utf8))
    let detail = CanvasPageDetail(
        project: .init(id: "p1", name: "App"),
        page: .init(slug: "demo", path: "docs/pages/demo.md", frontmatter: .init(title: "Demo", genre: "app", status: "active"), digest: digest, body: "This viewer can’t run interactive apps."),
        canEdit: false, options: [], returns: []
    )
    let app = try CanvasPageApp(reply, for: detail)
    let headers = CanvasPageAppPolicy.responseHeaders(for: app)
    #expect(headers["Content-Security-Policy"] == csp)
    #expect(headers["Content-Type"] == "text/html; charset=utf-8")
    #expect(headers["Referrer-Policy"] == "no-referrer")
}

@Test func pageBlockStatusPillMapsSemanticTones() {
    #expect(PageBlockStatusPill.tone(for: "Complete") == .done)
    #expect(PageBlockStatusPill.tone(for: "Running") == .live)
    #expect(PageBlockStatusPill.tone(for: "Needs you") == .needs)
    #expect(PageBlockStatusPill.tone(for: "Failed") == .failed)
    #expect(PageBlockStatusPill.tone(for: "Stopped") == .neutral)
}
