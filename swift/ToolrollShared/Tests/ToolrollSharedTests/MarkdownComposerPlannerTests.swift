import XCTest
import ToolrollShared

final class MarkdownComposerPlannerTests: XCTestCase {
    private struct Vector: Decodable {
        struct Result: Decodable { let text: String; let start, end: Int }
        let name, text: String
        let key: MarkdownComposerPlanner.Key
        let start, end: Int
        let isComposing: Bool
        let expected: Result?
    }

    func testSharedDraftEditsAndSelections() throws {
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../test/fixtures/composer-markdown.json")
        for v in try JSONDecoder().decode([Vector].self, from: Data(contentsOf: fixture)) {
            let edit = MarkdownComposerPlanner.plan(v.text, NSRange(location: v.start, length: v.end - v.start),
                                                    v.key, isComposing: v.isComposing)
            guard let expected = v.expected else { XCTAssertNil(edit, v.name); continue }
            let change = try XCTUnwrap(edit, v.name)
            XCTAssertEqual((v.text as NSString).replacingCharacters(in: change.range, with: change.insert), expected.text, v.name)
            XCTAssertEqual(change.selection, NSRange(location: expected.start, length: expected.end - expected.start), v.name)
        }
    }
}
