import SwiftUI
import ToolrollCore

struct ShownPlan {
    let root: String
    let card: ApprovalCard
    let client: ToolrollClient?
}

struct ShownResult: Equatable {
    let root: String
    let task: String
    let run: Int
    let receipt: String
    let summary: String
    let session: UInt64
}

extension TaskResultResponse {
    var reviewSummary: String? {
        if let report {
            guard report.ok else { return nil }
            return (report.summary ?? summary)?.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return (handoff?.conclusion ?? summary).map(ApprovalPlanDigest.cleanFaceText)
    }
}

extension TaskResultResponse {
    var summaryWords: String {
        guard let words = reviewSummary, !words.isEmpty else { return "No summary was written. Check the changes before you accept." }
        return words
    }
}

enum ResultAcceptance: Equatable {
    case confirm
    case finished(String?)
}

enum OverlayTaskAction: Equatable {
    case reviewPlan
    case reviewResult
    case accept(ShownResult)

    var summary: String? {
        if case .accept(let result) = self { return result.summary }
        return nil
    }
}

extension WorkbenchStore {
    func overlayAction(for row: WorkRow) -> OverlayTaskAction {
        guard row.need?.ask != "approve", row.chip != "Plan ready", !row.word.localizedCaseInsensitiveContains("plan"),
              row.group == "review" || row.need?.ask == "review" || row.need?.state == "review"
                || row.word.localizedCaseInsensitiveContains("ready")
                || row.word.localizedCaseInsensitiveContains("review") else { return .reviewPlan }
        guard let shown = shownResult(for: row.id), !shown.summary.isEmpty else { return .reviewResult }
        return .accept(shown)
    }

    func answerFromCard(_ task: String, questionId: Int, optionId: String) -> Task<Void, Never> {
        fromCard(task) { await self.answerQuestion(questionId: questionId, optionId: optionId, from: $0) }
    }

    func sendBackFromCard(_ task: String, note: String, onSuccess: @escaping @MainActor () -> Void = {}) -> Task<Void, Never> {
        let shown = selectedTaskId == task ? stepCards?.review : nil
        return fromCard(task) { sender in
            if let shown, self.stepCards?.review?.run != shown.run || self.stepCards?.review?.source != shown.source {
                self.notice = WorkbenchNotice(kind: .refusal, message: "This result changed. Open it before sending feedback.")
                return
            }
            if await self.sendBackSelectedResult(note: note, from: sender) { onSuccess() }
        }
    }

    private func fromCard(_ task: String, _ send: @escaping @MainActor (Sender) async -> Void) -> Task<Void, Never> {
        let pressed = sender
        return Task {
            guard client === pressed.client else { return }
            await selectTask(task, recordHistory: false)
            guard client === pressed.client, selectedTaskId == task else { return }
            await send(pressed)
        }
    }

    func reviewFromCard(_ task: String) async {
        let alreadyOpen = selectedTaskId == task && stepCards?.task.id == task
        await selectTask(task)
        guard selectedTaskId == task else { return }
        setTaskViewMode(.activity)
        if alreadyOpen { await loadSelectedTaskDetails(taskId: task) }
    }

    func shownResult(for root: String) -> ShownResult? {
        guard !loadingResult, selectedTaskId == root, client != nil, let steps = stepCards,
              steps.task.id == root || steps.task.root == root,
              let review = steps.review, !review.receipt.isEmpty,
              let result = taskResult, result.task == root || result.task == steps.task.id,
              result.run == review.run,
              !isShowingLiveRunDiff, selectedDiffRunId == nil || selectedDiffRunId == review.run else { return nil }
        if let diff = diffResponse {
            guard diff.task == root || diff.task == steps.task.id, diff.run == review.run else { return nil }
        } else if result.deliverable != "report" { return nil }
        return ShownResult(root: root, task: steps.task.id, run: review.run,
                           receipt: review.receipt, summary: result.reviewSummary ?? "", session: terminalStore.sessionGeneration)
    }

    static let resultChangedWords = "The result changed. Review it, then accept."

    @discardableResult
    func acceptSelectedResultFromCard(_ shown: ShownResult, confirmed: Bool = false) async -> ResultAcceptance {
        func refuse(_ words: String) -> ResultAcceptance {
            notice = WorkbenchNotice(kind: .refusal, message: words)
            return .finished(words)
        }
        guard shownResult(for: shown.root) == shown else { return refuse(Self.resultChangedWords) }
        if requireApprovalConfirmation && !confirmed {
            let title = selectedRow?.title ?? shown.root
            let unlocked = await unlockPasswordWithTouchID(reason: "Accept changes for \(title)")
            guard shownResult(for: shown.root) == shown else { return refuse(Self.resultChangedWords) }
            guard unlocked?.isEmpty == false else { return .confirm }
        }
        guard let client, terminalStore.isCurrent(generation: shown.session, client: client) else {
            return refuse(Self.reconnectedWords)
        }
        busyLabel = "Accepting result…"
        defer { busyLabel = nil }
        do {
            let reply = try await client.acceptResult(taskId: shown.task, runId: shown.run, receipt: shown.receipt)
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
            return .finished(nil)
        } catch {
            let words = error.localizedDescription
            if words.localizedCaseInsensitiveContains("result changed") {
                await loadSelectedTaskDetails(taskId: shown.root)
                return refuse(Self.resultChangedWords)
            }
            return refuse(words)
        }
    }
}

struct ReloadResultButton: View {
    let store: WorkbenchStore
    let task: String

    var body: some View {
        Button(store.loadingResult ? "Loading result…" : "Reload result") {
            Task { await store.loadSelectedTaskDetails(taskId: task) }
        }
        .disabled(store.loadingResult)
    }
}

struct ResultAcceptanceButton: View {
    let store: WorkbenchStore
    let shown: ShownResult
    let label: String
    var onFinish: (String?) -> Void = { _ in }
    @State private var pending: ShownResult?
    @State private var submitting = false

    var body: some View {
        Button(label) { submit(shown) }
        .disabled(submitting || store.busyLabel != nil)
        .accessibilityIdentifier("task.complete")
        .alert("Accept result?", isPresented: Binding(
            get: { pending != nil }, set: { if !$0 { pending = nil } }
        ), presenting: pending) { pressed in
            Button("Accept result") { submit(pressed, confirmed: true) }
            Button("Cancel", role: .cancel) {}
        } message: { pressed in
            Text("Run \(pressed.run) · \(pressed.task)")
        }
    }

    private func submit(_ pressed: ShownResult, confirmed: Bool = false) {
        submitting = true
        Task {
            let outcome = await store.acceptSelectedResultFromCard(pressed, confirmed: confirmed)
            submitting = false
            switch outcome {
            case .confirm: pending = pressed
            case .finished(let error): onFinish(error)
            }
        }
    }
}
