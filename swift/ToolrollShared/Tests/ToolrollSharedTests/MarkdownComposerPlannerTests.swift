import XCTest
import ToolrollShared

final class MarkdownComposerPlannerTests: XCTestCase {
    private struct Vector: Decodable {
        struct Result: Decodable { let text: String; let start, end: Int }
        let name, text: String
        let key: MarkdownComposerPlanner.Key?
        let pasted: String?
        let copies: Int?
        let snippet: Bool?
        let start, end: Int
        let isComposing: Bool
        let expected: Result?
    }

    func testSharedDraftEditsAndSelections() throws {
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../test/fixtures/composer-markdown.json")
        for v in try JSONDecoder().decode([Vector].self, from: Data(contentsOf: fixture)) {
            let range = NSRange(location: v.start, length: v.end - v.start)
            let edit: MarkdownComposerPlanner.Edit?
            if let key = v.key {
                edit = MarkdownComposerPlanner.plan(v.text, range, key, isComposing: v.isComposing)
            } else {
                let pasted = String(repeating: try XCTUnwrap(v.pasted), count: v.copies ?? 1)
                switch MarkdownComposerPlanner.planPaste(v.text, range, pasted, isComposing: v.isComposing) {
                case .link(let link): edit = link
                case .plain: edit = nil
                case .snippet: XCTAssertEqual(v.snippet, true, v.name); continue
                }
                XCTAssertNotEqual(v.snippet, true, v.name)
            }
            guard let expected = v.expected else { XCTAssertNil(edit, v.name); continue }
            let change = try XCTUnwrap(edit, v.name)
            XCTAssertEqual((v.text as NSString).replacingCharacters(in: change.range, with: change.insert), expected.text, v.name)
            XCTAssertEqual(change.selection, NSRange(location: expected.start, length: expected.end - expected.start), v.name)
        }
    }
}
