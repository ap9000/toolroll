import Foundation
import ToolrollCore
import struct ToolrollShared.DirectChatGuardrails
import struct ToolrollShared.DirectChatStepsResponse
import struct ToolrollShared.TurboRequest
import struct ToolrollShared.TurboStep

extension WorkbenchStore {
    var turboNeeds: [NeedRow] {
        var rows = workRowsResponse.needs.flatMap(\.rows).filter { $0.turboThreadId != nil }
        let candidates = activeProfile.isDemo ? chats.summaries : [selectedChatThreadId.flatMap(chats.summary)].compactMap { $0 }
        for chat in candidates where !chat.pending.isEmpty {
            rows.removeAll { $0.turboThreadId == chat.id }
            for step in chat.pending {
                var row = NeedRow(id: "turbo:\(step.id)", title: "Allow this step?", state: "needs", ask: "answer")
                row.href = "/direct-chats/\(chat.id)"
                row.at = step.askedAt
                row.project = chat.projectName
                rows.append(row)
            }
        }
        return needsOrder.sorted(rows) { $0.at }
    }

    func turboTitle(_ need: NeedRow) -> String {
        need.turboThreadId.flatMap(chats.summary)?.title ?? need.line ?? "Claude Direct Chat"
    }

    func openTurboChat(_ id: String) {
        isNotificationBellOpen = false
        selectChatThread(id)
        setChatThreadViewMode(.chat, for: id)
    }

    func loadTurboSteps(_ id: String, before: Int?) async throws -> DirectChatStepsResponse {
        if activeProfile.isDemo {
            return DirectChatStepsResponse(steps: demoStepHistory[id] ?? demoHistory(id))
        }
        guard let client else { throw ToolrollClientError.unauthenticated }
        let response = try await client.fetchDirectChatSteps(threadId: id, before: before)
        guard self.client === client else { throw ToolrollClientError.unauthenticated }
        return response
    }

    func answerTurbo(_ id: String, step: TurboRequest, decision: TurboDecision) async -> String? {
        guard let index = chatThreads.firstIndex(where: { $0.id == id }), chatThreads[index].pendingStep == step,
              decision == .deny || TurboStepText(step).canAllow,
              turboSending.insert(id).inserted else { return nil }
        defer { turboSending.remove(id) }
        if activeProfile.isDemo {
            finishDemoStep(at: index, decision: decision)
            return nil
        }
        guard let client else { return "Sign in again to answer this step." }
        var problem: String?
        do {
            try await client.decideDirectChatStep(threadId: id, step: step, decision: decision)
        } catch {
            problem = turboProblem(error)
        }
        guard self.client === client else { return nil }
        if problem == nil, let index = chatThreads.firstIndex(where: { $0.id == id }),
           let rules = chatThreads[index].guardrails, rules.pending.first == step {
            chatThreads[index].guardrails = DirectChatGuardrails(
                state: rules.state, governed: rules.governed, scopes: rules.scopes, line: rules.line, note: rules.note,
                canPause: rules.canPause, canResume: rules.canResume, autoCount: rules.autoCount,
                pending: Array(rules.pending.dropFirst()))
            Task { await refreshTurboNeeds() }
        }
        await reloadTurbo(threadId: id)
        guard self.client === client else { return nil }
        if chatThreads.first(where: { $0.id == id })?.pendingStep != step {
            if let problem { notice = WorkbenchNotice(kind: .refusal, message: problem) }
            return nil
        }
        return problem ?? "Answer sent. Refresh the chat to see the next step."
    }

    func changeTurbo(_ id: String, action: TurboAction) async {
        guard let index = chatThreads.firstIndex(where: { $0.id == id }),
              let rules = chatThreads[index].guardrails, rules.governed,
              action == .pause ? rules.canPause : rules.canResume,
              turboSending.insert(id).inserted else { return }
        defer { turboSending.remove(id) }
        if activeProfile.isDemo {
            chatThreads[index].guardrails = rules.demo(paused: action == .pause, pending: rules.pending)
            return
        }
        guard let client else { return }
        do {
            try await client.changeDirectChatTurbo(threadId: id, action: action)
        } catch {
            guard self.client === client else { return }
            notice = WorkbenchNotice(kind: .refusal, message: turboProblem(error))
        }
        guard self.client === client else { return }
        await reloadTurbo(threadId: id)
    }

    private func turboProblem(_ error: Error) -> String {
        if case ToolrollClientError.decoding = error { return "Toolroll couldn’t confirm the change. Refresh the chat." }
        return error.localizedDescription
    }

    private func demoHistory(_ id: String) -> [TurboStep] {
        chatThreads.first { $0.id == id }?.guardrails?.autoCount == 2 ? DemoFixtures.turboHistory : []
    }

    func finishDemoStep(at index: Int, decision: TurboDecision?) {
        guard activeProfile.isDemo, let rules = chatThreads[index].guardrails, let step = rules.pending.first else { return }
        let id = chatThreads[index].id
        let outcome = decision == nil ? "withdrawn" : decision == .allow ? "allowed" : "denied"
        let entry = TurboStep(id: step.id, summary: step.title, outcome: outcome, by: decision == nil ? nil : "Alex", at: step.askedAt)
        demoStepHistory[id] = [entry] + (demoStepHistory[id] ?? demoHistory(id))
        let remaining = decision == nil ? [] : Array(rules.pending.dropFirst())
        chatThreads[index].guardrails = rules.demo(paused: rules.state == "paused", pending: remaining)
        guard remaining.isEmpty else { return }
        chatThreads[index].running = false
        if let last = chatThreads[index].messages.indices.last {
            chatThreads[index].messages[last].isStreaming = false
            chatThreads[index].messages[last].status = decision == nil ? "stopped" : "completed"
            if let decision {
                chatThreads[index].messages[last].text += decision == .allow
                    ? " You allowed the push. This copy has no remote." : " The changes stayed in this copy."
            }
        }
        finishDemoTurboTurn(id)
    }
}

private extension DirectChatGuardrails {
    func demo(paused: Bool, pending: [TurboRequest]) -> Self {
        Self(state: paused ? "paused" : "on", governed: governed, scopes: scopes,
             line: paused ? "Turbo mode paused" : "Turbo mode on", canPause: !paused, canResume: paused,
             autoCount: autoCount, pending: pending)
    }
}
