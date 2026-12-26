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
    let session: UInt64
}

enum OverlayTaskAction: Equatable {
    case reviewPlan
    case reviewResult
    case accept(ShownResult, String)

    var summary: String? {
        if case .accept(_, let text) = self { return text }
        return nil
    }
}

extension WorkbenchStore {
    func overlayAction(for row: WorkRow) -> OverlayTaskAction {
        guard row.need?.ask != "approve", row.chip != "Plan ready", !row.word.localizedCaseInsensitiveContains("plan"),
              row.group == "review" || row.need?.ask == "review" || row.need?.state == "review"
                || row.word.localizedCaseInsensitiveContains("ready")
                || row.word.localizedCaseInsensitiveContains("review") else { return .reviewPlan }
        guard let shown = shownResult(for: row.id),
              let summary = taskResult?.handoff?.conclusion ?? taskResult?.report?.summary ?? taskResult?.summary,
              !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !requireApprovalConfirmation || !isTouchIDEnabled || canPrompt else { return .reviewResult }
        return .accept(shown, summary)
    }

    func reviewFromCard(_ task: String) async {
        let alreadyOpen = selectedTaskId == task && stepCards?.task.id == task
        await selectTask(task)
        guard selectedTaskId == task else { return }
        setTaskViewMode(.activity)
        if alreadyOpen { await loadSelectedTaskDetails(taskId: task) }
    }

    func shownResult(for root: String) -> ShownResult? {
        guard selectedTaskId == root, client != nil, let steps = stepCards,
              steps.task.id == root || steps.task.root == root,
              let review = steps.review, !review.receipt.isEmpty else { return nil }
        if let result = taskResult {
            guard result.task == root || result.task == steps.task.id, result.run == review.run else { return nil }
        }
        if let run = diffResponse?.run, run != review.run { return nil }
        return ShownResult(root: root, task: steps.task.id, run: review.run,
                           receipt: review.receipt, session: terminalStore.sessionGeneration)
    }

    static let resultChangedWords = "The result changed. Review it, then accept."

    var needsResultConfirmation: Bool { requireApprovalConfirmation && !isTouchIDEnabled }

    @discardableResult
    func acceptSelectedResultFromCard(_ shown: ShownResult, confirmed: Bool = false) async -> String? {
        func refuse(_ words: String) -> String {
            notice = WorkbenchNotice(kind: .refusal, message: words)
            return words
        }
        guard shownResult(for: shown.root) == shown else { return refuse(Self.resultChangedWords) }
        guard !needsResultConfirmation || confirmed else { return refuse("Confirm before accepting this result.") }
        if requireApprovalConfirmation && isTouchIDEnabled {
            let title = selectedRow?.title ?? shown.root
            let unlocked = await unlockPasswordWithTouchID(reason: "Accept changes for \(title)")
            guard shownResult(for: shown.root) == shown else { return refuse(Self.resultChangedWords) }
            guard unlocked != nil else { return nil }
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
            return nil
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

struct ResultAcceptanceButton: View {
    let store: WorkbenchStore
    let shown: ShownResult
    let label: String
    var onFinish: (String?) -> Void = { _ in }
    @State private var pending: ShownResult?
    @State private var submitting = false

    var body: some View {
        Button(label) {
            if store.needsResultConfirmation {
                pending = shown
            } else {
                submit(shown)
            }
        }
        .disabled(submitting || store.busyLabel != nil)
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
            let error = await store.acceptSelectedResultFromCard(pressed, confirmed: confirmed)
            submitting = false
            onFinish(error)
        }
    }
}
