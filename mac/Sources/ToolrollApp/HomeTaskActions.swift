import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.StepQuestion

struct HomePlanReview {
    var card: ApprovalCard?
    var needsSetup: Bool { card?.needsPasswordSet == true }

    mutating func begin(_ shown: ApprovalCard, current: Bool, busy: Bool) -> String? {
        guard current, card == shown else { return "The plan changed. Review it again." }
        if needsSetup { return shown.problem }
        if busy { return "Another action is in progress. Try again when it finishes." }
        card = nil
        return nil
    }
}

struct HomeTaskActions: View {
    let store: WorkbenchStore
    let client: ToolrollClient
    let row: WorkRow
    let visible: Bool
    var lead = true
    @State private var review = HomePlanReview()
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
            if let problem { Text(verbatim: problem).foregroundStyle(ToolrollPalette.danger) }
            if let receipt {
                Text(verbatim: receipt)
            } else if let question {
                if question.text != row.need?.question?.text { Text(verbatim: question.text).font(.headline) }
                HomeReply(question) { option, note in
                    Task { await answer(question, option: option, note: note) }
                }
                .id(question.id)
            } else if let plan = review.card, let digest = plan.digest {
                HomePlanTerms(version: digest, plan: .init(reading: plan.reading, terms: plan.terms, task: plan.task))
                Button(review.needsSetup ? "Set password…" : "Approve and build") {
                    if review.needsSetup {
                        store.openSetPassword()
                    } else if store.requireApprovalConfirmation || needsProof || plan.problem != nil {
                        confirming = true
                    } else {
                        Task {
                            if let error = await approve(plan, password: ""), review.card == plan { problem = error }
                        }
                    }
                }
                .buttonStyle(KitButtonStyle(lead ? .primary : .ghost))
                .sheet(isPresented: Binding(get: { confirming && store.client === client }, set: { confirming = $0 })) {
                    StepUpConfirmationSheet(store: store, pressed: Pressed(client: client), title: "Confirm approval",
                        message: "\(row.title) · Version \(digest.prefix(12))", confirmLabel: "Approve and build",
                        onTouchID: {
                            guard current, visible, review.card == plan else { return "The plan changed. Review it again." }
                            guard let secret = await store.unlockPasswordWithTouchID(reason: "Approve \(row.title) · \(digest.prefix(12))")
                            else { return "Cancelled." }
                            return await approve(plan, password: secret)
                        }, onSubmitPassword: { password in
                            await approve(plan, password: password)
                        })
                }
            } else {
                Button(loading ? "Loading…" : answering ? "Answer" : "Review plan") {
                    Task { await read() }
                }
                .buttonStyle(KitButtonStyle(lead ? .primary : .ghost))
            }
        }
        .disabled(!visible || loading || store.busyLabel != nil)
        .padding([.horizontal, .bottom], 16)
        .onChange(of: store.passwordSet) {
            guard review.needsSetup else { return }
            review.card = nil
            Task { await read() }
        }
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
                review.card = card
            }
        } catch { problem = error.localizedDescription }
    }

    private func approve(_ card: ApprovalCard, password: String) async -> String? {
        guard let digest = card.digest, let nonce = card.nonce,
              !store.requireApprovalConfirmation || !password.isEmpty else { return "Review the plan again." }
        return await submit("Approving…", plan: card) {
            let words = try await client.approveTask(taskId: card.task, digest: digest, nonce: nonce, password: password)
            return "Version \(digest.prefix(12)) · \(words)"
        }
    }

    private func answer(_ ask: StepQuestion, option: StepQuestion.Option, note: String) async {
        guard current, visible, question == ask, ask.options.contains(option) else { return }
        _ = await submit("Sending…") {
            try await client.answerQuestion(questionId: ask.id, optionId: option.id, note: note, confirmed: !option.reversible)
        }
    }

    private func submit(_ label: String, plan: ApprovalCard? = nil, action: () async throws -> String) async -> String? {
        let busy = store.busyLabel != nil || receipt != nil
        if let plan {
            if let error = review.begin(plan, current: current && visible, busy: busy) { return error }
            confirming = false
        } else if busy { return nil }
        store.busyLabel = label
        defer { store.busyLabel = nil }
        problem = nil
        do {
            let words = try await action()
            guard client === store.client else { return nil }
            receipt = words
            store.notice = WorkbenchNotice(kind: .info, message: "\(row.title) · \(words)")
            await store.refreshAll()
        } catch {
            guard client === store.client else { return nil }
            if store.handleSignInRefusal(error) { return nil }
            if case ToolrollClientError.passwordRequired = error { needsProof = true }
            if current { problem = error.localizedDescription }
            else { store.notice = WorkbenchNotice(kind: .refusal, message: "\(row.title) · \(error.localizedDescription)") }
        }
        return nil
    }
}
