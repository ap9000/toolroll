import Foundation
import Testing
@testable import ToolrollCore

@Suite("Smart composer intake and 60s take back")
struct SmartComposerAndTakeBackTests {
    @Test("Long paste threshold converts >20 lines or >2000 chars and preserves normal pastes")
    func longPasteThreshold() throws {
        let twentyLines = (1...20).map { "line \($0)" }.joined(separator: "\n")
        let twentyOneLines = (1...21).map { "line \($0)" }.joined(separator: "\n")
        #expect(ComposerAttachmentStore.countPasteLines(twentyLines) == 20)
        #expect(ComposerAttachmentStore.shouldConvertLongPaste(twentyLines) == false)
        #expect(ComposerAttachmentStore.shouldConvertLongPaste(twentyOneLines) == true)

        let exactChars = String(repeating: "a", count: 2000)
        let overChars = String(repeating: "a", count: 2001)
        #expect(ComposerAttachmentStore.shouldConvertLongPaste(exactChars) == false)
        #expect(ComposerAttachmentStore.shouldConvertLongPaste(overChars) == true)

        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("toolroll-paste-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let snippet = try ComposerAttachmentStore.savePastedTextSnippet(twentyOneLines, in: tempDir)
        #expect(snippet.kind == .file)
        #expect(snippet.displayName == "pasted-snippet.txt")
        #expect(snippet.subtitle?.contains("21 lines") == true)
        #expect(FileManager.default.fileExists(atPath: snippet.path) == true)
        let written = try String(contentsOfFile: snippet.path, encoding: .utf8)
        #expect(written == twentyOneLines)
    }

    @Test("LeadMessage takeBackRemainingSeconds enforces 60-second window")
    func takeBackWindowCalculation() {
        let now = Date(timeIntervalSince1970: 1_800_000_060)
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

        let fresh = LeadMessage(id: 10, role: "operator", text: "Recent", at: iso.string(from: now.addingTimeInterval(-12)))
        #expect(fresh.takeBackRemainingSeconds(now: now) == 48)

        let expired = LeadMessage(id: 11, role: "operator", text: "Expired", at: iso.string(from: now.addingTimeInterval(-61)))
        #expect(expired.takeBackRemainingSeconds(now: now) == 0)
    }
}
