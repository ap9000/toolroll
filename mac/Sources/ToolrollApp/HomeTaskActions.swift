import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.StepQuestion

/// Home has its own selection. Never borrow the inspector's current task or its approval form.
struct HomeTaskActions: View {
    let store: WorkbenchStore
    let client: ToolrollClient
    let row: WorkRow
    let visible: Bool
    @State private var plan: ApprovalCard?
    @State private var question: StepQuestion?
    @State private var confirming = false
    @State private var needsProof = false
    @State private var loading = false
    @State private var problem: String?
    @State private var receipt: String?

    private var answering: Bool { row.need?.ask == "answer" }
    private var current: Bool {
        store.client === client && store.isLocalSession && store.waitingRows.contains {
            $0.id == row.id && $0.need?.at == row.need?.at && $0.need?.action?.href == row.need?.action?.href
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let receipt {
                Text(verbatim: receipt)
            } else if let question {
                if question.text != row.need?.question?.text { Text(verbatim: question.text).font(.headline) }
                HomeReply(question) { option, note in
                    Task { await answer(question, option: option, note: note) }
                }
                .id(question.id)
            } else if let plan, let digest = plan.digest {
                HomePlanTerms(version: digest, rows: plan.terms)
                Button("Approve and build") {
                    if store.requireApprovalConfirmation || needsProof || plan.problem != nil {
                        confirming = true
                    } else {
                        Task { await approve(plan, password: "") }
                    }
                }
                .buttonStyle(KitButtonStyle(.primary))
                .sheet(isPresented: $confirming) {
                    StepUpConfirmationSheet(store: store, title: "Confirm approval",
                        message: "\(row.title) · Version \(digest.prefix(12))", confirmLabel: "Approve and build",
                        onTouchID: {
                            guard current, self.plan == plan,
                                  let secret = await store.unlockPasswordWithTouchID(reason: "Approve \(row.title) · \(digest.prefix(12))")
                            else { return "Cancelled." }
                            await approve(plan, password: secret)
                            return nil
                        }, onSubmitPassword: { password in
                            await approve(plan, password: password)
                            return nil
                        })
                }
            } else {
                Button(loading ? "Loading…" : answering ? "Answer" : "Review plan") {
                    Task { await read() }
                }
                .buttonStyle(KitButtonStyle(.primary))
            }
            if let problem { Text(verbatim: problem).foregroundStyle(ToolrollPalette.danger) }
        }
        .disabled(!visible || loading || store.busyLabel != nil)
        .padding([.horizontal, .bottom], 16)
    }

    private func read() async {
        guard current, !loading else { return }
        loading = true
        defer { loading = false }
        problem = nil
        do {
            if answering {
                let steps = try await client.fetchSteps(taskId: row.id)
                guard current, steps.task.id == row.id || steps.task.root == row.id,
                      let ask = steps.question, !ask.options.isEmpty,
                      row.need?.action?.href == "/d/\(ask.id)" || row.need?.question?.id == ask.id else {
                    problem = "The question changed. Open the task to check."
                    return
                }
                question = StepQuestion(id: ask.id, text: ask.text, recap: ask.recap, agent: ask.agent,
                    options: ask.options.map { .init(id: $0.id, label: $0.label, consequence: $0.consequence,
                                                     recommended: $0.recommended, reversible: $0.reversible) })
            } else {
                let card = try await client.fetchApprovalCard(taskId: row.id)
                guard current, card.digest != nil, card.nonce != nil, !card.terms.isEmpty else {
                    problem = card.problem ?? "Open the task to check the latest plan."
                    return
                }
                if card.task != row.id {
                    let steps = try await client.fetchSteps(taskId: row.id)
                    guard current, steps.task.root == row.id, steps.task.id == card.task else {
                        problem = "The plan changed. Review it again."
                        return
                    }
                }
                plan = card
            }
        } catch { problem = error.localizedDescription }
    }

    private func approve(_ card: ApprovalCard, password: String) async {
        guard current, visible, plan == card, let digest = card.digest, let nonce = card.nonce,
              !store.requireApprovalConfirmation || !password.isEmpty else { return }
        await submit("Approving…") {
            let words = try await client.approveTask(taskId: card.task, digest: digest, nonce: nonce, password: password)
            return "Version \(digest.prefix(12)) · \(words)"
        }
        // Even a refused submission may have spent its nonce. Review again before retrying.
        plan = nil
    }

    private func answer(_ ask: StepQuestion, option: StepQuestion.Option, note: String) async {
        guard current, visible, question == ask, ask.options.contains(option) else { return }
        await submit("Sending…") {
            try await client.answerQuestion(questionId: ask.id, optionId: option.id, note: note, confirmed: !option.reversible)
        }
    }

    private func submit(_ label: String, action: () async throws -> String) async {
        guard store.busyLabel == nil, receipt == nil else { return }
        store.busyLabel = label
        defer { store.busyLabel = nil }
        problem = nil
        do {
            let words = try await action()
            guard client === store.client else { return }
            receipt = words
            store.notice = WorkbenchNotice(kind: .info, message: "\(row.title) · \(words)")
            await store.refreshAll()
        } catch {
            guard client === store.client else { return }
            if case ToolrollClientError.passwordRequired = error { needsProof = true }
            if current { problem = error.localizedDescription }
            else { store.notice = WorkbenchNotice(kind: .refusal, message: "\(row.title) · \(error.localizedDescription)") }
        }
    }
}
