import Foundation
import ToolrollCore
#if DEBUG
import enum ToolrollShared.CrewSample
import struct ToolrollShared.CrewResult
import struct ToolrollShared.LeadAnswered
#endif
import struct ToolrollSharedUI.LeadAnswerActs

extension WorkbenchStore {
    var canChangeLeadAnswers: Bool {
        #if DEBUG
        if activeProfile.isDemo { return crewSample == "crew-answers" }
        #endif
        return isLocalSession
    }

    #if DEBUG
    var demoLeadAnswers: [LeadAnswered] {
        CrewSample.answers(running: "t-handoff-rebase", review: "t-diff-stream").map { card in
            guard let words = demoChangedAnswer, card.sent.answer?.change == true else { return card }
            return LeadAnswered(card: card.card, sent: CrewSample.changed(card.sent, to: words))
        }
    }
    #endif

    func answerActs(changed: @escaping @MainActor () async -> Void) -> LeadAnswerActs {
        let client = client, project = resolvedProjectPath(for: selectedProject)
        let page = pageSessionID
        return LeadAnswerActs(send: { [weak self] call in
            guard let self, self.pageSessionID == page, self.canChangeLeadAnswers else { throw ToolrollClientError.unauthenticated }
            #if DEBUG
            if self.activeProfile.isDemo {
                guard call.method == "crew.answer.change", let words = call.params.answer,
                      self.demoLeadAnswers.contains(where: { $0.card == call.params.card && $0.sent.answer?.change == true })
                else { throw URLError(.badServerResponse) }
                self.demoChangedAnswer = words
                self.openCrewSample(on: false)
                return CrewResult()
            }
            #endif
            guard let client, self.client === client else { throw ToolrollClientError.unauthenticated }
            return try await client.crewChat(call, project: project)
        }, back: { [weak self] task, note in
            Task {
                guard let self, self.pageSessionID == page, self.canChangeLeadAnswers else { return }
                await self.sendBackAnswer(task, note: note)
            }
        }, changed: changed)
    }

    func sendBackAnswer(_ task: String, note: String) async {
        let page = pageSessionID
        if stepCards?.task.id != task { await selectTask(task) }
        guard pageSessionID == page, let shown = selectedTaskId, stepCards?.task.id == task else { return }
        guard stepCards?.review != nil else {
            notice = WorkbenchNotice(kind: .refusal, message: "This result was accepted or changed meanwhile.")
            return
        }
        let draft = chats.taskSendBackNotes[shown] ?? ""
        if !draft.contains(note) { chats.taskSendBackNotes[shown] = [note, draft].filter { !$0.isEmpty }.joined(separator: "\n\n") }
        pendingSendBackPrefill = ""
    }
}
