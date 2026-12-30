import Foundation
import Testing
import enum ToolrollShared.CrewSample
import struct ToolrollShared.LeadMessageCrew
@testable import ToolrollCore

@Suite("Smart composer intake and 60s take back")
struct SmartComposerAndTakeBackTests {
    @Test("Undo branches on edit, preserves retries and clears after delivery")
    func draftHistory() throws {
        var draft = ComposerDraft(text: "First")
        draft.text = "Next"
        draft.stepHistory(redo: false)
        #expect(draft.text == "First")
        draft.text = "Last"
        draft.stepHistory(redo: true)
        #expect(draft.text == "Last")
        let pending = draft.begin()
        let sent = try #require(pending)
        draft.stepHistory(redo: false)
        #expect(draft.text == "Last")
        draft.finish(sent, .sent)
        draft.stepHistory(redo: false)
        #expect(draft.text.isEmpty)
    }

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

extension SmartComposerAndTakeBackTests {
    @Test("The work composer keeps words, files and folder references through a refusal and retry")
    func workDraftRetry() throws {
        let file = ComposerAttachment(kind: .image, path: "/tmp/totals.png", displayName: "Totals")
        let folder = ComposerAttachment(kind: .folder, path: "/shop", displayName: "Shop")
        var draft = ComposerDraft(text: "  Check the rounding\n", attachments: [file, folder])
        let sentAttempt = draft.begin()
        let sent = try #require(sentAttempt)
        #expect(draft.text == sent.text && draft.attachments == [file, folder])
        #expect(draft.begin() == nil)
        draft.finish(sent, .failed("Offline"))
        #expect(draft.problem == "Offline")
        let retryAttempt = draft.begin()
        let retry = try #require(retryAttempt)
        #expect(retry.text == sent.text && retry.attachments == [file, folder])
        draft.finish(retry, .sent)
        #expect(draft.isEmpty && draft.problem == nil)
    }

    @Test("A steering receipt never clears later edits or resends a failed note to a new attempt")
    func steerDraftRetry() throws {
        var draft = ComposerDraft(text: "Keep the API")
        let sentAttempt = draft.begin(run: 7)
        let sent = try #require(sentAttempt)
        draft.finish(sent, .failed("Disconnected"))
        #expect(draft.text == sent.text)
        #expect(draft.begin(run: 8) == nil)
        let retryAttempt = draft.begin(run: 7)
        let retry = try #require(retryAttempt)
        #expect(retry.key == sent.key)
        draft.text += " and the tests"
        draft.finish(retry, .sent)
        #expect(draft.text == "Keep the API and the tests")
        #expect(draft.begin(run: 8)?.key != sent.key)
    }

    @Test func retriesFollowTheBox() throws {
        let a = CrewSample.redraw, b = CrewSample.emptyStates
        let renamed = LeadMessageCrew(board: a.board, job: "Revised list")
        let cases: [(LeadMessageCrew?, LeadMessageCrew?)] = [(a, a), (a, renamed), (a, nil), (nil, a), (a, b)]
        for (old, box) in cases {
            var draft = ComposerDraft(text: "Keep the totals")
            let first = draft.begin(crew: old)
            let sent = try #require(first)
            draft.finish(sent, .failed("Disconnected"))
            let target = draft.leadTarget(crew: box, setup: nil)
            let next = draft.begin(setup: target.setup, crew: target.crew)
            #expect(next?.crew?.board == box?.board)
            #expect((next?.key == sent.key) == (box?.board == old?.board))
        }
        var draft = ComposerDraft(text: "Check the totals")
        let first = draft.begin(setup: .automatic)
        let sent = try #require(first)
        draft.finish(sent, .failed("Disconnected"))
        #expect(draft.leadTarget(crew: nil, setup: nil).setup == .automatic)
        #expect(draft.leadTarget(crew: b, setup: nil).setup == nil)
    }

    @Test("A first Lead retry survives the conversation it started")
    func firstLeadRetry() throws {
        var draft = ComposerDraft(text: "Review the checkout")
        let first = draft.begin(destination: ["lead", "Shop"], leadSession: 0)
        let sent = try #require(first)
        draft.finish(sent, .failed("Connection lost"))
        let retry = draft.begin(destination: ["lead", "Shop"], leadSession: 24)
        #expect(retry?.key == sent.key && retry?.leadSession == 0)
        draft.finish(sent, .sent)
        draft.text = "Check the other order"
        let next = draft.begin(destination: ["lead", "Shop"], leadSession: 24)
        let later = try #require(next)
        #expect(later.key != sent.key)
        draft.finish(later, .failed("Disconnected"))
        #expect(draft.begin(destination: ["lead", "Shop"], leadSession: 25) == nil)
        #expect(!draft.isEmpty && draft.problem != nil)
    }

    @Test("A running chat without a turn cannot queue against a later completion")
    func missingTurn() {
        for turn: String? in [nil, "", "   "] {
            var draft = ComposerDraft(text: "Keep cents")
            #expect(draft.begin(running: true, turn: turn) == nil)
            #expect(!draft.isQueued && draft.problem != nil)
            #expect(draft.turnEnded(running: false, turn: "later", status: "completed") == nil)
            #expect(draft.text == "Keep cents" && !draft.isSending)
        }
    }

    @Test("A queued reply submits the latest edits once, only after the turn, and only a receipt clears it")
    func queuedDraftDelivery() throws {
        var draft = ComposerDraft(text: "Round totals")
        #expect(draft.begin(running: true, turn: "first") == nil && draft.isQueued)
        draft.text += " at checkout"
        let file = ComposerAttachment(kind: .file, path: "/tmp/tax", displayName: "Tax")
        draft.attachments.append(file)
        #expect(draft.turnEnded(running: true, status: "running") == nil)
        let sentAttempt = draft.turnEnded(running: false, turn: "first", status: "completed")
        let sent = try #require(sentAttempt)
        #expect(sent.expectedPredecessor == "first")
        #expect(sent.text == "Round totals at checkout" && sent.attachments == [file])
        #expect(draft.turnEnded(running: false, turn: "first", status: "completed") == nil)
        draft.finish(sent, .failed("Not connected"))
        #expect(!draft.delivered && draft.text == sent.text && draft.attachments == [file])
        #expect(draft.turnEnded(running: false, turn: "first", status: "completed") == nil)
        let retryAttempt = draft.begin()
        let retry = try #require(retryAttempt)
        #expect(retry.key == sent.key && retry.expectedPredecessor == "first")
        draft.finish(retry, .sent)
        #expect(draft.delivered && draft.isEmpty)
        draft.text = "Wait"
        #expect(!draft.delivered)
        _ = draft.begin(running: true, turn: "first")
        draft.cancelQueue()
        #expect(draft.turnEnded(running: false, turn: "first", status: "completed") == nil && draft.text == "Wait")
    }

    @Test("An interrupted, replaced or held turn leaves the queued message for review")
    func queuedDraftHeld() {
        for (turn, status, held) in [("1", "interrupted", nil), ("1", "failed", nil),
                                     ("2", "completed", nil), ("1", "completed", "Switch paused")] {
            var draft = ComposerDraft(text: "Add a chart")
            _ = draft.begin(running: true, turn: "1")
            #expect(draft.turnEnded(running: false, turn: turn, status: status, held: held) == nil)
            #expect(!draft.isQueued && !draft.delivered && draft.problem != nil)
            #expect(draft.text == "Add a chart")
        }
    }

    @Test("Only retries of the same chat creation reuse the original request")
    func chatDraftRetry() throws {
        var draft = ComposerDraft(text: "Compare orders")
        let first = draft.begin(destination: ["shop"])
        let sent = try #require(first)
        draft.finish(sent, .failed("Image upload failed"))
        let second = draft.begin(destination: ["shop"])
        let retry = try #require(second)
        #expect(retry.key == sent.key)
        draft.finish(retry, .failed("Offline"))
        #expect(draft.begin(destination: ["store"])?.key != sent.key)
    }

    @Test("Typing coalesces undo steps by word and respects the injected clock pause boundary")
    func wordLevelUndoCoalescing() {
        final class MutableClock: @unchecked Sendable {
            var current = Date(timeIntervalSince1970: 1_800_000_000)
        }
        let clock = MutableClock()
        var draft = ComposerDraft(now: { clock.current })
        let words = ["check", "the", "rounding", "for", "every", "single", "invoice", "line", "before", "shipping"]
        var typed = ""
        for (idx, word) in words.enumerated() {
            for ch in word {
                clock.current = clock.current.addingTimeInterval(0.05)
                typed.append(ch)
                draft.text = typed
            }
            if idx < words.count - 1 {
                clock.current = clock.current.addingTimeInterval(0.05)
                typed.append(" ")
                draft.text = typed
            }
        }
        #expect(typed.count > 60)
        draft.stepHistory(redo: false)
        #expect(draft.text == "check the rounding for every single invoice line before ")
        for _ in 0..<(words.count - 1) {
            draft.stepHistory(redo: false)
        }
        #expect(draft.text.isEmpty)

        draft.stepHistory(redo: true)
        #expect(draft.text == "check ")

        var paused = ComposerDraft(now: { clock.current })
        paused.text = "a"
        clock.current = clock.current.addingTimeInterval(0.05)
        paused.text = "ab"
        clock.current = clock.current.addingTimeInterval(2.0)
        paused.text = "abc"
        clock.current = clock.current.addingTimeInterval(0.05)
        paused.text = "abcd"
        paused.stepHistory(redo: false)
        #expect(paused.text == "ab")
        paused.stepHistory(redo: false)
        #expect(paused.text.isEmpty)
    }
}
