import SwiftUI
import ToolrollCore
import struct ToolrollShared.StepFinish
import enum ToolrollShared.WorkCheck

struct MergeConfirmation: Equatable, Identifiable {
    let root: String
    let task: String
    let finish: StepFinish
    let latestRun: Int?
    let review: TaskReview?
    let check: WorkCheck?
    let rowCheck: WorkCheck?
    let checks: [StepCard]
    let result: TaskResultResponse?
    let diff: ResultDiffResponse?
    let session: UInt64
    var id: String { task }

    init?(steps: StepCardsResponse, session: UInt64, row: WorkRow? = nil,
          result: TaskResultResponse? = nil, diff: ResultDiffResponse? = nil) {
        guard let finish = TaskAttention.resolve(steps, row: row).merge, finish.canAct, finish.canMerge == true,
              finish.state != "closed", finish.state != "merged",
              finish.pr != nil, finish.run != nil, steps.movedToRoadmap == nil, row?.movedToRoadmap == nil,
              steps.review?.accept.blockers.isEmpty != false,
              finish.anyway != nil || (steps.check == nil && row?.check == nil &&
                  !steps.cards.contains { $0.key == "checks" && $0.state == "stuck" && $0.mark == "stuck" }) else { return nil }
        root = row?.id ?? steps.task.id
        task = steps.task.id
        latestRun = steps.latestRun
        self.finish = finish
        self.session = session
        review = steps.review
        check = steps.check
        rowCheck = row?.check
        checks = steps.cards.filter { $0.key == "checks" }
        self.result = result
        self.diff = diff
    }

    func matches(_ steps: StepCardsResponse) -> Bool {
        steps.task.id == task && steps.latestRun == latestRun && TaskAttention.resolve(steps).merge == finish && steps.review == review &&
            steps.review?.accept.blockers.isEmpty != false && steps.movedToRoadmap == nil &&
            steps.check == check && steps.cards.filter { $0.key == "checks" } == checks
    }
}

enum TaskResultDecision: Equatable {
    case loading, unavailable, preview
    case accept(ShownResult)
    case merge(StepFinish)
    case blocked(String)
}

struct ShownPlan {
    let root: String
    let card: ApprovalCard
    let client: ToolrollClient?
}

struct ShownResult: Equatable {
    let root: String
    let task: String
    let title: String
    let run: Int
    let blockers: [String]
    let receipt: String
    let summary: String
    let session: UInt64

    var confirmationMessage: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Run \(run)" : "\(trimmed) (run \(run))"
    }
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
        guard let shown = shownResult(for: row.id), !shown.summary.isEmpty,
              shown.blockers.isEmpty else { return .reviewResult }
        return .accept(shown)
    }

    func answerFromCard(_ task: String, questionId: Int, optionId: String) -> Task<Void, Never> {
        fromCard(task) { await self.answerQuestion(questionId: questionId, optionId: optionId, from: $0) }
    }

    func sendBackFromCard(_ task: String, review: TaskReview, note: String,
                          sent: @escaping @MainActor () -> Void = {}) -> Task<Void, Never> {
        fromCard(task) { sender in
            guard let steps = self.stepCards, steps.task.id == task || steps.task.root == task,
                  steps.review == review else {
                self.notice = WorkbenchNotice(kind: .refusal, message: "This result changed. Open it before sending feedback.")
                return
            }
            guard await self.sendBackSelectedResult(note: note, from: sender),
                  self.still(sender) != nil else { return }
            sent()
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
        let attention = taskAttention(selectedRow)
        guard client != nil, attention.review != nil, attention.merge == nil else { return nil }
        return matchingResult(for: root)
    }

    func resultDecision(for row: WorkRow) -> TaskResultDecision {
        if loadingResult { return .loading }
        let attention = taskAttention(row)
        if let steps = stepCards, let finish = attention.merge {
            guard selectedTaskId == row.id, steps.task.id == row.id || steps.task.root == row.id,
                  row.movedToRoadmap == nil, steps.movedToRoadmap == nil else { return .unavailable }
            if let blocker = steps.review?.accept.blockers.first { return .blocked(blocker) }
            if finish.state == "merged" || finish.state == "closed" {
                return .blocked(finish.detail ?? finish.label ?? "This pull request is closed.")
            }
            guard finish.canAct, isLocalSession, client != nil else { return .blocked("A project approver must merge on this Mac.") }
            guard finish.canMerge == true, finish.pr != nil, let run = finish.run else {
                if finish.state == "ready" && finish.canMerge == false { return .blocked("Merging isn’t enabled for this project.") }
                return .blocked(finish.detail ?? finish.label ?? "Merge is unavailable.")
            }
            let checks = row.checkSummary(steps: steps)
            if finish.anyway == nil && (checks.tone == .failed || steps.check != nil || row.check != nil) {
                return .blocked(checks.label)
            }
            guard !isShowingLiveRunDiff, selectedDiffRunId == nil || selectedDiffRunId == run,
                  steps.review == nil || matchingResult(for: row.id)?.run == run else { return .unavailable }
            if let result = taskResult, result.run != run || (result.task != row.id && result.task != steps.task.id) { return .unavailable }
            if let diff = diffResponse, diff.run != run || (diff.task != row.id && diff.task != steps.task.id) { return .unavailable }
            return .merge(finish)
        }
        guard attention.review != nil, let shown = matchingResult(for: row.id) else { return .unavailable }
        if activeProfile.isDemo {
            guard client == nil, demoReview, demoWatch == .done, row.id == "t-handoff-rebase",
                  shown.blockers.isEmpty else { return .unavailable }
            return .preview
        }
        guard client != nil else { return .unavailable }
        return .accept(shown)
    }

    func mergeConfirmation(for row: WorkRow) -> MergeConfirmation? {
        guard case .merge = resultDecision(for: row), let steps = stepCards else { return nil }
        return MergeConfirmation(steps: steps, session: terminalStore.sessionGeneration, row: row, result: taskResult, diff: diffResponse)
    }

    func acceptDemoResult(_ row: WorkRow) async {
        guard resultDecision(for: row) == .preview else { return }
        demoReview = false
        await loadSelectedTaskDetails(taskId: row.id)
    }

    private func matchingResult(for root: String) -> ShownResult? {
        guard !loadingResult, selectedTaskId == root, let steps = stepCards,
              steps.task.id == root || steps.task.root == root,
              let review = steps.review, !review.receipt.isEmpty,
              let result = taskResult, result.task == root || result.task == steps.task.id,
              result.run == review.run,
              !isShowingLiveRunDiff, selectedDiffRunId == nil || selectedDiffRunId == review.run else { return nil }
        if let diff = diffResponse {
            guard diff.task == root || diff.task == steps.task.id, diff.run == review.run else { return nil }
        } else if result.deliverable != "report" { return nil }
        let title = [steps.task.title, selectedRow?.title]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty } ?? ""
        return ShownResult(root: root, task: steps.task.id, title: title, run: review.run,
                           blockers: review.accept.blockers, receipt: review.receipt, summary: result.reviewSummary ?? "", session: terminalStore.sessionGeneration)
    }

    static let resultChangedWords = "The result changed. Review it, then accept."

    @discardableResult
    func acceptSelectedResultFromCard(_ shown: ShownResult, confirmed: Bool = false) async -> ResultAcceptance {
        func refuse(_ words: String) -> ResultAcceptance {
            notice = WorkbenchNotice(kind: .refusal, message: words)
            return .finished(words)
        }
        guard shownResult(for: shown.root) == shown else { return refuse(Self.resultChangedWords) }
        if let blocker = shown.blockers.first { return refuse(blocker) }
        guard busyLabel == nil else { return refuse("Wait for the current action to finish.") }
        if requireApprovalConfirmation && !confirmed {
            let title = selectedRow?.title ?? shown.root
            let unlocked = await unlockPasswordWithTouchID(reason: "Accept changes for \(title)")
            guard busyLabel == nil, shownResult(for: shown.root) == shown else { return refuse(Self.resultChangedWords) }
            guard unlocked?.isEmpty == false else { return .confirm }
        }
        guard let client, terminalStore.isCurrent(generation: shown.session, client: client) else {
            return refuse(Self.reconnectedWords)
        }
        busyLabel = "Accepting result…"
        defer { busyLabel = nil }
        do {
            let reply = try await client.acceptResult(taskId: shown.task, runId: shown.run, receipt: shown.receipt)
            guard self.client === client else { return .finished(Self.reconnectedWords) }
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
            return .finished(nil)
        } catch {
            guard self.client === client else { return .finished(Self.reconnectedWords) }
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
        if store.loadingResult {
            ProgressView("Loading result…").controlSize(.small)
        } else {
            HStack {
                Text("Result unavailable.").foregroundStyle(.secondary)
                Button("Retry") { Task { await store.loadSelectedTaskDetails(taskId: task) } }
                    .buttonStyle(.link)
            }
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
        Button(label) { submit(shown) }
        .disabled(submitting || store.busyLabel != nil || !shown.blockers.isEmpty)
        .accessibilityIdentifier("task.complete")
        .alert("Accept result?", isPresented: Binding(
            get: { pending != nil }, set: { if !$0 { pending = nil } }
        ), presenting: pending) { pressed in
            Button("Accept result") { submit(pressed, confirmed: true) }
            Button("Cancel", role: .cancel) {}
        } message: { pressed in
            Text(pressed.confirmationMessage)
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
