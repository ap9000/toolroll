import Foundation
import Testing
@testable import ToolrollShared
@testable import ToolrollSharedUI

#if DEBUG
@MainActor struct LeadAnswersTests {
    private let card = LeadSentCard(id: 164, sent: CrewSample.answers(running: "a", review: "b")[0].sent)

    /// Keeps every call, and answers each with the next reply.
    @MainActor private final class Mac {
        var calls = [CrewCall](), replies: [Result<CrewResult, URLError>], reads = 0, sentBack = [String]()
        init(_ replies: [Result<CrewResult, URLError>]) { self.replies = replies }
        var acts: LeadAnswerActs {
            LeadAnswerActs(send: { call in
                self.calls.append(call)
                return try self.replies.removeFirst().get()
            }, back: { task, note in self.sentBack.append("\(task): \(note)") }, changed: { self.reads += 1 })
        }
    }

    @Test func thePersonsWordsAreSentOnceAndThePageReadsAgain() async throws {
        let mac = Mac([.success(CrewResult())]), answers = LeadAnswers()
        answers.open(mac.acts, allowed: true)
        answers.change(card)
        for invalid in ["", "  \n ", String(repeating: "a", count: 1_501)] {
            answers.draft?.text = invalid
            await answers.send()
            try #require(mac.calls.isEmpty && mac.reads == 0)
            #expect(answers.draft?.text == invalid)
        }
        answers.draft?.text = "Only here."
        await answers.send()
        await answers.send()
        let call = try #require(mac.calls.first)
        #expect(mac.calls.count == 1 && mac.reads == 1)
        #expect(call.method == "crew.answer.change" && call.params.card == 164 && call.params.answer == "Only here." && call.params.idempotencyKey != nil)
        #expect(answers.draft == nil && answers.finished == nil)
    }

    @Test func aLostReplyRetriesTheSameRequestAndChangedWordsAreANewOne() async throws {
        let mac = Mac([.failure(URLError(.networkConnectionLost)), .failure(URLError(.networkConnectionLost)), .success(CrewResult())]), answers = LeadAnswers()
        answers.open(mac.acts, allowed: true)
        answers.change(card)
        answers.draft?.text = "Only here."
        await answers.send()
        #expect(answers.failure != nil && answers.draft?.text == "Only here.")
        await answers.send()
        answers.draft?.text = "Everywhere."
        answers.edited()
        #expect(answers.failure == nil)
        await answers.send()
        let keys = mac.calls.map(\.params.idempotencyKey)
        #expect(keys[0] == keys[1] && keys[1] != keys[2] && answers.draft == nil)
    }

    @Test func losingAccessKeepsTheDraftAndBlocksBothActions() async {
        let mac = Mac([.success(CrewResult())]), answers = LeadAnswers()
        answers.open(mac.acts, allowed: true)
        answers.change(card)
        answers.draft?.text = "Only here."
        answers.open(mac.acts, allowed: false)
        await answers.send()
        answers.back("a", "Only here.")
        #expect(mac.calls.isEmpty && mac.sentBack.isEmpty && answers.draft?.text == "Only here.")
        answers.open(mac.acts, allowed: true)
        await answers.send()
        #expect(mac.calls.count == 1 && answers.draft == nil)
    }

    @Test func aReplyCannotCloseANewDraftForTheSameCard() async {
        let answers = LeadAnswers()
        let replacement = card
        let acts = LeadAnswerActs(send: { _ in
            answers.draft = nil
            answers.change(replacement)
            answers.draft?.text = "Other project."
            return CrewResult()
        }, back: { _, _ in }, changed: {})
        answers.open(acts, allowed: true)
        answers.change(card)
        answers.draft?.text = "Only here."
        await answers.send()
        #expect(answers.draft?.text == "Other project.")
    }

    @Test func aRefusalKeepsTheWordsAndSaysWhy() async {
        var said = CrewResult()
        said.said = "That answer was changed already."
        let mac = Mac([.success(said)]), answers = LeadAnswers()
        answers.open(mac.acts, allowed: true)
        answers.change(card)
        answers.draft?.text = "Only here."
        await answers.send()
        #expect(answers.failure == "That answer was changed already." && answers.draft?.text == "Only here." && mac.reads == 0)
    }

    @Test func whenTheAgentHadFinishedTheAnswerIsOfferedToGoBackWithTheResult() async {
        var late = CrewResult()
        late.finished = true
        late.sendBack = "New answer"
        let mac = Mac([.success(late), .success(late)]), answers = LeadAnswers()
        answers.open(mac.acts, allowed: true)
        answers.change(card)
        answers.draft?.text = "Only here."
        await answers.send()
        await answers.send()
        #expect(answers.finished == "New answer" && answers.draft != nil && mac.reads == 1 && mac.calls.count == 1)
        answers.back("a", "New answer")
        #expect(mac.sentBack == ["a: New answer"] && answers.draft == nil)
    }
}
#endif
