import AppKit
import SwiftUI
import ToolrollCore
import struct ToolrollRoadmapUI.ResultProofLine
import struct ToolrollShared.TaskChat
import struct ToolrollShared.FeedbackNote
import struct ToolrollShared.PlanReview
import struct ToolrollShared.LinkedWords
import struct ToolrollShared.HelperShelf
import class ToolrollShared.WatchCache
import enum ToolrollShared.HostBadgePolicy
import ToolrollSharedUI

private struct TaskEvidenceShotPreview: Identifiable, Equatable {
    let id = UUID()
    let caption: String
    let urlPath: String
}

private struct AcceptedAnswer {
    let agent: String
    let label: String
}

private struct CockpitIrreversibleConfirmation: Identifiable {
    let id = UUID()
    let question: TaskQuestion
    var questionId: Int { question.id }
    let option: QuestionOption
}

private enum CockpitApproval {
    case plan(ShownPlan)
    case setup(repoPath: String, command: String)

    var title: String { if case .plan = self { "Confirm approval" } else { "Approve package setup" } }
    var confirmLabel: String { if case .plan = self { "Approve plan" } else { "Approve setup" } }
}

struct RevisionFeedbackEditor: View {
    @Bindable var store: WorkbenchStore
    let root: String
    let task: String
    let review: TaskReview
    @Environment(\.dismiss) private var dismiss
    @State private var loadedReview: TaskReview?
    @State private var comments: [ToolrollClient.RevisionComment]?
    @State private var problem: String?
    @State private var sending = false
    @State private var request = UUID()
    @State private var reload = UUID()
    @FocusState private var focused: Bool

    private var current: Bool {
        store.selectedTaskId == root && store.stepCards?.task.id == task && store.stepCards?.review == review
            && (loadedReview == nil || loadedReview == review)
    }

    var body: some View {
        let chats = store.chats
        let draft = Binding(get: { chats.taskSendBackNotes[root] ?? "" },
                            set: { chats.taskSendBackNotes[root] = $0.isEmpty ? nil : $0 })
        let feedback = FeedbackNote(draft.wrappedValue)
        let scope = "task:\(task):\(review.run)"
        let queued = chats.pendingTaskComments(for: scope)
        VStack(alignment: .leading, spacing: 12) {
            Text("Request changes · Build #\(review.run)").font(.headline)
            if !current {
                Text("This result changed. Reopen it to review your feedback.")
            } else {
                if let comments, !comments.isEmpty {
                    Text("Saved comments included (\(comments.count))").font(.subheadline.weight(.medium))
                    ScrollView {
                        VStack(alignment: .leading, spacing: 10) {
                            ForEach(comments) { comment in
                                VStack(alignment: .leading, spacing: 3) {
                                    let location = (comment.path ?? "") + (comment.line.map { ":\($0)" } ?? "")
                                    Text(verbatim: [comment.author, location].filter { !$0.isEmpty }.joined(separator: " · "))
                                        .font(.caption).foregroundStyle(.secondary)
                                    Text(verbatim: comment.note)
                                    if let image = comment.image {
                                        Text("Screenshot #\(image.artifact) · \(image.caption ?? "Preview unavailable")")
                                    }
                                }
                                .fixedSize(horizontal: false, vertical: true)
                            }
                        }.frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
                    }.frame(maxHeight: 210)
                } else if comments == nil, problem == nil {
                    ProgressView("Loading saved comments…")
                }
                if !store.isLocalSession && !store.activeProfile.isDemo {
                    Text("Remote revisions include only your typed note.").foregroundStyle(.secondary)
                }
                TextField("What should change?", text: draft, axis: .vertical)
                    .lineLimit(2...6).focused($focused)
                FeedbackCount(feedback)
                if !queued.isEmpty, store.diffReviewKey != scope {
                    Text("Open Changes to save your queued comments.").foregroundStyle(ToolrollPalette.danger)
                } else if let problem {
                    Text(problem).foregroundStyle(ToolrollPalette.danger)
                }
            }
            HStack {
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                if current, !queued.isEmpty {
                    Button("Include \(queued.count) queued") {
                        guard !sending else { return }
                        sending = true
                        Task { [sender = store.sender] in
                            defer { sending = false }
                            guard current, store.still(sender) != nil else { return }
                            await store.sendQueuedTaskReviewBatch(from: sender, scope: scope, openReview: false)
                            guard chats.pendingTaskComments(for: scope).isEmpty else {
                                problem = store.notice?.message ?? "Couldn’t save all comments. Try again."
                                return
                            }
                            reload = UUID()
                        }
                    }.disabled(store.diffReviewKey != scope || store.busyLabel != nil)
                } else if current, comments == nil, problem != nil {
                    Button("Retry") { reload = UUID() }
                } else if current, let comments {
                    Button("Send back") {
                        guard !sending else { return }
                        sending = true
                        let text = draft.wrappedValue
                        Task { [sender = store.sender] in
                            defer { sending = false }
                            guard current, store.still(sender) != nil else { return }
                            if await store.sendBackSelectedResult(note: text, from: sender, expected: review,
                                                                  comments: comments, request: request) {
                                dismiss()
                            } else {
                                problem = store.notice?.message ?? "Couldn’t send feedback. Try again."
                            }
                        }
                    }
                    .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                    .disabled(feedback.tooLong || (!feedback.canSend && comments.isEmpty) || store.busyLabel != nil)
                }
            }
        }
        .padding(20).frame(width: 440).disabled(sending).interactiveDismissDisabled(sending)
        .onChange(of: draft.wrappedValue) { request = UUID() }
        .onChange(of: comments) { request = UUID() }
        .onChange(of: current) { if !current { dismiss() } }
        .task(id: reload) {
            if loadedReview == nil { loadedReview = review }
            focused = true
            comments = nil
            problem = nil
            guard let client = store.client, current else {
                problem = "Connect to Toolroll to review saved comments."
                return
            }
            do {
                let shown = try await client.revisionComments(taskId: task, review: review)
                guard !Task.isCancelled, current, store.client === client else { return }
                comments = shown
            } catch {
                if !Task.isCancelled { problem = error.localizedDescription }
            }
        }
    }
}

public struct TaskCockpitView: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isComposerDropTargeted: Bool = false
    @AccessibilityFocusState private var decisionFocus: String?
    @FocusState private var steerFocused: Bool
    @State private var pages = CanvasPageSession()
    @State private var proposals: [LeadChatCard] = []
    @State private var proposalReads = 0
    @Namespace private var pageTransition
    @State private var planChanges: Set<String> = []
    @State private var sendBackOpen: Bool = false
    @State private var helperCache = WatchCache(LiveSubagentGroup.build)
    @State private var timelineCache = WatchCache(LiveActivityTimeline.build)
    @State private var dependencyCache = WatchCache<LiveAgentRecord, Set<String>> { records, _ in
        let log = records.flatMap(\.textLines).joined(separator: " ").lowercased()
        return Set(["enotfound", "registry.npmjs.org", "eai_again", "tsr", "vite", "unavailable"].filter { log.contains($0) })
    }
    @State private var helperSelection = HelperShelf.Selection.folded
    @State private var isModelPickerOpen: Bool = false
    @State private var modelPickerInitialRole: String = "build"
    @State private var copiedBranch: Bool = false
    @State private var showReviewDetails: Bool = false
    @State private var showFailureDetails: Bool = false
    @State private var approvingSetup = false
    @State private var showSetupDetails: Bool = false
    @State private var highlightedSection: String? = nil
    @State private var selectedAgentStepKey: String? = nil
    @State private var setupCommandDraft: String = ""
    @State private var liveOutput = false
    @State private var showingOutput = false
    @State private var showAgentWorkLog: Bool = false
    @State private var followUpDrafts: [[String]: ComposerDraft] = [:]
    @State private var selectedEvidenceShot: TaskEvidenceShotPreview? = nil
    @State private var confirmIrreversible: CockpitIrreversibleConfirmation? = nil
    @State private var acceptedAnswer: AcceptedAnswer?
    @State private var stepUpPrompt: PasswordRequest<CockpitApproval>? = nil
    @State private var followUpText: String = ""
    @State private var followUpToLead: Bool = false
    @FocusState private var followUpFocused: Bool

    public init(store: WorkbenchStore) {
        self.store = store
    }

    private func note(_ key: ReferenceWritableKeyPath<AccountChats, [String: String]>, for taskId: String) -> Binding<String> {
        let chats = store.chats
        return Binding(
            get: { chats[keyPath: key][taskId] ?? "" },
            set: { chats[keyPath: key][taskId] = $0.isEmpty ? nil : $0 }
        )
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let row = store.selectedRow {
                unifiedTaskBar(row)
                HairlineDivider()

                if let notice = store.notice {
                    inPlaceNoticeBar(notice)
                    HairlineDivider()
                }

                if store.taskViewMode == .terminal {
                    taskTerminalPane(row)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if store.taskViewMode == .split {
                    HSplitView {
                        taskActivityPane(row)
                            .frame(minWidth: 340, maxWidth: .infinity, maxHeight: .infinity)
                        taskTerminalPane(row, onCloseSplit: {
                            withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                                store.setTaskViewMode(.activity)
                            }
                        })
                        .frame(minWidth: 300, maxWidth: .infinity, maxHeight: .infinity)
                    }
                } else {
                    taskActivityPane(row)
                }
            } else {
                emptyState
            }
        }
        .background(ToolrollPalette.codeBg)
        .modifier(CanvasPageSplit(store: store, pages: pages, scope: .task(store.selectedTaskId ?? ""),
                                  running: store.selectedRow?.status == .running,
                                  namespace: pageTransition, composer: $steerFocused,
                                  hasComposer: hasComposer,
                                  minWidth: store.taskViewMode == .split ? 641 : 380))
        .modifier(VisibleThread(store: store, opening: store.taskViewMode == .terminal || pages.open ? nil : store.taskOpening))
        .onChange(of: store.approvalCard) { previous, current in
            guard let previous, let current, previous.task == current.task else {
                planChanges = []
                return
            }
            if previous.digest != current.digest || previous.reading?.documentHash != current.reading?.documentHash {
                planChanges = PlanReview.changedLabels(from: previous, to: current)
                store.notice = WorkbenchNotice(kind: .refusal, message: WorkbenchStore.planChangedWords)
            }
        }
        .onChange(of: store.selectedLiveRunId) { _, _ in helperSelection = .folded }
        .onChange(of: store.liveRunSubRecords.isEmpty) { _, empty in if empty { helperSelection = .folded } }
        .onChange(of: helperSelection) { _, next in
            if next != .folded { store.focusedShelf = store.primaryShelf }
        }
        .onChange(of: store.selectedTaskId) { _, _ in
            planChanges = []
            helperSelection = .folded
            sendBackOpen = false
            setupCommandDraft = ""
            showReviewDetails = false
            showFailureDetails = false
            showSetupDetails = false
            selectedAgentStepKey = nil
            showAgentWorkLog = false
            liveOutput = false
            showingOutput = false
            followUpDrafts.removeAll()
            selectedEvidenceShot = nil
            confirmIrreversible = nil
            followUpText = ""
            followUpToLead = false
            stepUpPrompt = nil
            acceptedAnswer = nil
        }
        .onChange(of: store.composerFocusTick) { _, _ in
            steerFocused = true
        }
        .leadAnswers(key: "\(store.pageSessionID.uuidString)-\(store.selectedTaskId ?? "")", allowed: store.canChangeLeadAnswers, store.answerActs { [weak store] in
            if let store, let task = store.selectedTaskId { await store.loadSelectedTaskDetails(taskId: task) }
        })
        .onChange(of: store.accountMark) { sendBackOpen = false }
        .sheet(isPresented: $sendBackOpen) {
            if let task = store.selectedTaskId, let steps = store.stepCards, let review = steps.review {
                RevisionFeedbackEditor(store: store, root: task, task: steps.task.id, review: review)
                    .id(store.accountMark)
            } else {
                Text("The result changed. Reopen the task.").padding()
            }
        }
        .onChange(of: store.pendingSendBackPrefill, initial: true) { _, prefill in
            guard let prefill else { return }
            if store.stepCards?.review != nil, let taskId = store.selectedTaskId {
                if !prefill.isEmpty, store.chats.taskSendBackNotes[taskId] == nil {
                    store.chats.taskSendBackNotes[taskId] = prefill
                }
                sendBackOpen = true
            }
            store.pendingSendBackPrefill = nil
        }
        .sheet(isPresented: Binding(get: { store.leadRecord != nil }, set: { if !$0 { store.leadRecord = nil } })) {
            if let result = store.leadRecord, let run = result.run {
                VStack(alignment: .leading, spacing: 14) {
                    Text("Result #\(run)").font(.headline)
                    ScrollView {
                        Text(verbatim: result.report?.document ?? result.handoff?.conclusion ?? result.summary ?? result.outcome ?? "No saved summary")
                            .textSelection(.enabled)
                    }
                    HStack {
                        Button("Close") { store.leadRecord = nil }.keyboardShortcut(.cancelAction)
                        Button("Review diff") {
                            store.leadRecord = nil
                            store.isInspectorVisible = true
                            store.inspectorTab = .diff
                            store.act { await store.selectDiffRun(run) }
                        }.buttonStyle(ThemeButtonStyle())
                    }
                }.padding(20).frame(width: 520, height: 400)
            }
        }
        .sheet(item: $selectedEvidenceShot) { shot in
            TaskEvidenceLightbox(store: store, caption: shot.caption, urlPath: shot.urlPath)
                .dismissSheetOnOutsideClick()
        }
        .sheet(item: store.whileCurrent($stepUpPrompt)) { prompt in
            StepUpConfirmationSheet(
                store: store,
                pressed: prompt.pressed,
                title: prompt.subject.title,
                message: prompt.message,
                confirmLabel: prompt.subject.confirmLabel,
                onTouchID: store.isTouchIDEnabled ? {
                    let unlocked = await store.unlockPasswordWithTouchID(reason: prompt.subject.title)
                    if case .plan(let plan) = prompt.subject, !store.stillShowing(plan) { return nil }
                    guard let pw = unlocked else { return "Cancelled." }
                    return await approve(prompt.subject, password: pw, on: prompt.pressed)
                } : nil,
                onSubmitPassword: { pw in
                    await approve(prompt.subject, password: pw, on: prompt.pressed)
                }
            )
        }
        .alert(
            confirmIrreversible.map { "“\($0.option.label)” can't be undone" } ?? "Confirm answer",
            isPresented: Binding(
                get: { confirmIrreversible != nil },
                set: { if !$0 { confirmIrreversible = nil } }
            )
        ) {
            if let pending = confirmIrreversible {
                Button("Confirm", role: .destructive) {
                    confirmIrreversible = nil
                    sendAnswer(pending.question, option: pending.option)
                }
            }
            Button("Cancel", role: .cancel) {
                confirmIrreversible = nil
            }
        } message: {
            if let pending = confirmIrreversible {
                Text(pending.option.consequence.isEmpty ? "This choice cannot be undone once sent." : pending.option.consequence)
            }
        }
    }

    private func taskTerminalPane(_ row: WorkRow, onCloseSplit: (() -> Void)? = nil) -> some View {
        LiveTerminalPaneView(
            store: store,
            session: store.terminalSession(forTaskId: row.id),
            summary: store.terminalSummary(forId: store.taskTerminalId(row.id)),
            inMainPane: true,
            projectOverride: row.project,
            threadKey: TerminalSessionStore.taskThreadKey(row.id),
            onCloseSplit: onCloseSplit,
            isFocused: !store.paneWorkspace.isSplit || store.paneWorkspace.isPrimaryWorkFocused
        )
    }

    private func waitsFor(_ row: WorkRow) -> [LinkedWords]? {
        store.stepCards.map(\.waitsFor) ?? row.waitsFor
    }

    private func asksSomething(_ row: WorkRow) -> Bool {
        row.status == .needs || store.taskDecision(row) != nil
    }

    @ViewBuilder private func pageCards(_ row: WorkRow) -> some View {
        if pages.scope == .task(row.id) {
            CanvasPageCards(store: store, pages: pages, namespace: pageTransition,
                            hasComposer: hasComposer)
        }
    }

    private var hasComposer: Bool { store.hasTaskComposer }

    private func elsewhere(_ row: WorkRow) -> TaskChat.Elsewhere {
        let result = store.taskResult
        let showsCode = result?.handoff != nil || result?.screenshots.isEmpty == false
        let showsResult = store.stepCards?.review != nil || result?.report?.ok == true || (showsCode && result?.reviewSummary?.isEmpty == false)
        return .init(ask: "decision", question: question(of: row)?.id, result: showsResult ? result?.run : nil)
    }

    private func taskActivityPane(_ row: WorkRow) -> some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                if (row.check != nil || store.stepCards?.check != nil) &&
                    store.stepCards?.review == nil && store.taskResult?.handoff == nil {
                    let checks = row.checkSummary(steps: store.stepCards)
                    Text(checks.label).font(DesignTokens.typeCallout).padding(8)
                }
                if !store.taskChat.loaded, row.status != .running, question(of: row) == nil, let cards = store.stepCards?.cards, !cards.isEmpty {
                    pipelineStepperBar(cards: cards, proxy: proxy)
                    HairlineDivider()
                }

                if let waits = waitsFor(row) {
                    WaitsForText(waits) { store.open(.task($0)) }
                        .font(.callout).foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.vertical, 10)
                        .pageColumn()
                }
                if let overlap = store.stepCards?.fileOverlap ?? row.fileOverlap {
                    Text(verbatim: overlap).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                if !store.taskChat.loaded, let steps = store.stepCards, steps.task.id == row.id, let progress = steps.liveProgress, let run = steps.liveRun, question(of: row) == nil {
                    Button {
                        selectedAgentStepKey = steps.cards.first { $0.runs.contains(run) }?.key
                        showAgentWorkLog = true
                        Task { await store.selectLiveRun(run) }
                        proxy.scrollTo("agent-activity", anchor: .top)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: progress.title).font(.headline)
                            if !progress.detail.isEmpty { Text(verbatim: progress.detail) }
                            if !store.isRunPaused(runId: run), let iso = progress.startedAt, let start = Self.date(iso) {
                                Text(start, style: .timer).monospacedDigit().foregroundStyle(.secondary)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 10)
                        .pageColumn()
                    }
                    .buttonStyle(.plain)
                    .help("Open Live output")
                    HairlineDivider()
                } else if !store.taskChat.loaded, let overview = store.taskOverview,
                   overview.taskId == row.id,
                   question(of: row) == nil,
                   let nowDoing = overview.nowDoing {
                    livingNowDoingStrip(nowDoing, line: overview.now?.text)
                    HairlineDivider()
                }

                ShelfThreadScroll(proxy) {
                    VStack(alignment: .leading, spacing: 18) {
                        if store.taskChat.loaded {
                            TaskChatPane(store: store, session: store.taskChat, elsewhere: elsewhere(row),
                                         proxy: proxy, decision: store.taskDecision(row))
                                .equatable().id(ObjectIdentifier(store.taskChat))
                        }
                        if let receipt = store.taskChat.receipt {
                            Text(verbatim: receipt).font(.callout).id("task-receipt")
                                .accessibilityFocused($decisionFocus, equals: "task-receipt")
                        }
                        taskCards(row, proxy: proxy)
                        if store.taskChat.loaded || store.taskChat.arrival != nil {
                            Color.clear.frame(height: 1).id("chat-bottom")
                                .onGeometryChange(for: Bool.self) { geometry in
                                    guard let bounds = geometry.bounds(of: .scrollView) else { return false }
                                    return bounds.maxY >= -24
                                } action: { store.setChatFollowing($0) }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("task.content")
                    .padding(.top, 18)
                    .padding(.bottom, 22)
                    .pageColumn()
                }
                .onChange(of: store.taskChat.arrival?.id, initial: true) { _, _ in
                    guard let arrival = store.taskChat.arrival else { return }
                    let target = arrival.focus
                    proxy.scrollTo(target, anchor: target == "chat-bottom" ? .bottom : .top)
                    decisionFocus = target
                    store.taskChat.consume(arrival.id)
                }
                .background { TaskProposalReader(store: store, task: row.id, reads: proposalReads, cards: $proposals) }
                if store.stepCards?.movedToRoadmap == nil && row.movedToRoadmap == nil {
                    if store.taskChat.loaded { chatActions(row, proxy: proxy) } else { taskShelf }
                    if hasComposer {
                        composerBar(taskId: row.id)
                    } else {
                        taskFollowUpComposerBar(row: row)
                    }
                }
            }
        }
        .shelfPane(store, store.primaryShelf, focused: steerFocused)
    }

    @ViewBuilder private func taskCards(_ row: WorkRow, proxy: ScrollViewProxy) -> some View {
        if let receipt = store.stepCards?.setup?.receipt {
            Text(receipt).font(.callout).foregroundStyle(DesignTokens.textSecondaryOpaque)
        }
        ForEach(proposals) { card in
            MacWorkflowProposal(store: store, card: card) { proposalReads += 1 }
        }
        if let moved = movedInfo(for: row) {
            movedToRoadmapBanner(moved)
                .id("moved-to-roadmap-card")
        }

        if let answered = store.stepCards?.leadAnswers, !answered.isEmpty {
            LeadSentList(answered.map { LeadSentCard(id: $0.card, sent: $0.sent) }, open: nil)
                .buttonStyle(KitButtonStyle(compact: true))
                .environment(\.providerMark) { id, size in AnyView(ProviderBrandGlyph(provider: id, size: size)) }
        }
        if let question = question(of: row) {
            questionCard(row: row, question: question)
                .id("question-card").accessibilityElement(children: .contain).accessibilityFocused($decisionFocus, equals: "question-card")
        } else if let acceptedAnswer, !store.taskChat.loaded {
            answerReceipt(acceptedAnswer)
        }

        let attention = store.taskAttention(row)
        recoveryOrApproval(row, attention: attention)
        if !asksSomething(row) { pageCards(row) }
        taskResults(row, attention: attention)
        if asksSomething(row) { pageCards(row) }
        taskActivity(row, proxy: proxy)
    }

    @ViewBuilder private func recoveryOrApproval(_ row: WorkRow, attention: TaskAttention) -> some View {
        if let request = store.stepCards?.recovery {
            VStack(alignment: .leading, spacing: 8) {
                Text(request.summary).fixedSize(horizontal: false, vertical: true)
                if request.choices?.isEmpty == true {
                    Button(request.kind == "route" ? "Set up agents" : "Open projects") {
                        if request.kind == "route" { store.showSettings(.agents) }
                        else { store.openProjectSettings() }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                } else {
                    if let prompt = request.fixPrompt {
                        Button("Ask for a fix") {
                            guard store.stepCards?.recovery == request else { return }
                            store.prepareLeadPrompt(prompt)
                        }
                        .disabled(!store.workDraft.isEmpty || store.workDraft.isSending || store.busyLabel != nil)
                        .help(store.workDraft.isEmpty ? "Open a draft in Lead chat" : "Finish your existing draft first")
                    }
                    TaskRecoveryButton(request) { edited in
                        Task { [sender = store.sender] in await store.recoverTask(edited, from: sender) }
                    }
                    .id(request)
                    .disabled(store.busyLabel != nil)
                }
            }
            .id("task-recovery").accessibilityElement(children: .contain)
            .accessibilityFocused($decisionFocus, equals: "task-recovery")
        } else if store.stepCards?.retry != nil && store.stepCards?.failure == nil {
            Button("Retry build") {
                Task { [sender = store.sender] in await store.retrySelectedTask(from: sender) }
            }
            .buttonStyle(KitButtonStyle(.primary, compact: true))
            .disabled(store.busyLabel != nil)
            .accessibilityIdentifier("task.retry")
            .id("task-recovery").accessibilityFocused($decisionFocus, equals: "task-recovery")
        } else if attention.card == "approval-card", let card = store.approvalCard {
            inAppApprovalCard(row: row, card: card)
                .id("approval-card").accessibilityElement(children: .contain).accessibilityFocused($decisionFocus, equals: "approval-card")
                .background(highlightedSection == "approval-card" ? ToolrollPalette.tint.opacity(0.1) : Color.clear,
                            in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup))
        } else if movedInfo(for: row) == nil, attention.card == "approval-card" {
            fallbackApprovalCard(taskId: row.id, summary: row.ask ?? row.need?.ask ?? "Approval waiting on this task.")
                .id("approval-card").accessibilityElement(children: .contain).accessibilityFocused($decisionFocus, equals: "approval-card")
        }
    }

    @ViewBuilder private func taskResults(_ row: WorkRow, attention: TaskAttention) -> some View {
        if !store.taskChat.loaded, let overview = store.taskOverview,
           overview.taskId == row.id,
           hasLivingOverviewBody(overview) {
            livingOverviewCard(row: row, overview: overview)
                .id("living-overview-card")
        }

        if let client = store.client, let run = store.stepCards?.review?.run ?? store.taskResult?.run {
            ResultProofLine(client: client, task: row.id, run: run)
        }
        if let result = store.taskResult, let report = result.report {
            scoutReportSection(row: row, result: result, report: report)
                .id("review-card").accessibilityElement(children: .contain).accessibilityFocused($decisionFocus, equals: "review-card")
        } else if let result = store.taskResult,
                  result.handoff != nil || !result.screenshots.isEmpty {
            codeResultSection(row: row, result: result)
                .id("review-card").accessibilityElement(children: .contain).accessibilityFocused($decisionFocus, equals: "review-card")
        } else if attention.card == "review-card" {
            resultReviewCard(row: row, review: attention.review)
                .id("review-card").accessibilityElement(children: .contain).accessibilityFocused($decisionFocus, equals: "review-card")
        }
        if store.stepCards == nil && (row.group == "review" || row.need?.ask == "review") {
            ReloadResultButton(store: store, task: row.id)
        }

        if let stopped = store.stepCards?.planStopped {
            planStoppedCard(stopped)
                .id("recovery-card").accessibilityElement(children: .contain).accessibilityFocused($decisionFocus, equals: "recovery-card")
        } else if let failure = store.stepCards?.failure {
            failureCard(failure)
                .id("recovery-card").accessibilityElement(children: .contain).accessibilityFocused($decisionFocus, equals: "recovery-card")
        }

        if let held = store.stepCards?.held {
            heldBanner(held).id("held-card").accessibilityElement(children: .contain).accessibilityFocused($decisionFocus, equals: "held-card")
        }
    }

    @ViewBuilder private func taskActivity(_ row: WorkRow, proxy: ScrollViewProxy) -> some View {
        if !store.taskChat.loaded { stages(row, proxy: proxy) }
        if !hasComposer, let draft = store.chats.taskSteerDrafts[row.id], !draft.isEmpty {
            DisclosureGroup("Unsent message") {
                if let problem = draft.problem { Text(verbatim: problem).foregroundStyle(ToolrollPalette.danger) }
                Text(verbatim: draft.text).textSelection(.enabled)
                ForEach(draft.attachments, id: \.path) { Text(verbatim: $0.path).textSelection(.enabled) }
            }
        }

        if let cands = store.candidatesResponse?.candidates, !cands.isEmpty {
            if store.taskChat.loaded {
                DisclosureGroup("Submitted results") {
                    ForEach(cands) { candidateCard(taskId: row.id, candidate: $0) }
                }.id("candidates-card")
            } else {
                candidatesSection(taskId: row.id, candidates: cands).id("candidates-card")
            }
        }
    }

    @ViewBuilder private func stages(_ row: WorkRow, proxy: ScrollViewProxy) -> some View {
        if let steps = store.stepCards, row.status == .running || liveOutput {
            runningTimeline(steps, proxy: proxy)
        }
        multiAgentActivitySection(row: row).id("agent-activity")
    }

    private func chatActions(_ row: WorkRow, proxy: ScrollViewProxy) -> some View {
        HStack(spacing: 8) {
            if store.stepCards?.cards.isEmpty == false || store.selectedLiveRunId != nil {
                Button {
                    showAgentWorkLog = true
                    liveOutput = true
                } label: {
                    Label("Live output", systemImage: "waveform.path.ecg")
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
            if store.taskChat.newest != nil {
                Button {
                    store.setChatFollowing(true)
                    proxy.scrollTo("chat-bottom", anchor: .bottom)
                } label: {
                    Label("Latest messages", systemImage: "arrow.down.to.line")
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
            Spacer(minLength: 4)
            if let run = store.stepCards?.liveRun {
                liveRunControlButtons(runId: run)
            } else {
                Button {
                    store.askTaskLead(row)
                } label: {
                    Label("Ask the Lead", systemImage: "bubble.left.and.text.bubble.right")
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
        .transformEnvironment(\.toolrollThemeColors) { $0.buttons.set("buttons.shape", "rounded") }
        .fixedSize(horizontal: false, vertical: true)
        .pageColumn().padding(.vertical, DesignTokens.spaceSm)
        .sheet(isPresented: $liveOutput) {
            VStack {
                HStack {
                    Text("Live output").font(.headline)
                    Spacer()
                    Button("Done") { liveOutput = false }.keyboardShortcut(.cancelAction)
                }
                ScrollViewReader { output in
                    ScrollView { VStack(alignment: .leading, spacing: 12) { stages(row, proxy: output) } }
                }
                if helperRun != nil { taskShelf }
            }.padding(16).frame(minWidth: 520, minHeight: 420)
        }
    }

    private func approve(_ subject: CockpitApproval, password: String, on pressed: Pressed) async -> String? {
        switch subject {
        case .plan(let plan):
            return await submitPlan(plan, password: password)
        case .setup(let repoPath, let command):
            return await store.approveProjectWorktreeSetup(repoPath: repoPath, command: command, password: password, on: pressed).problem
        }
    }

    @ViewBuilder private func taskHeading(_ row: WorkRow, host: String?) -> some View {
        if store.taskChat.loaded {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.title).font(.headline).lineLimit(2).help(row.title)
                Text(verbatim: [row.project, row.word, host].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(DesignTokens.typeCallout).foregroundStyle(DesignTokens.textSecondaryOpaque).lineLimit(1)
            }
        } else {
            ThreadBreadcrumbView(project: row.project, title: row.title, host: host)
        }
    }

    private func unifiedTaskBar(_ row: WorkRow) -> some View {
        let branch = store.activeWorktreeBranch(for: row)
        let siblings = store.siblingActiveTasks(for: row)
        let hostBadge = HostBadgePolicy.nonDefaultHost(host: row.host, defaultHost: store.defaultHostName)

        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                taskHeading(row, host: hostBadge)
                Spacer(minLength: 8)
                if !store.taskChat.loaded || store.taskViewMode != .activity { taskModePicker }
                if !store.taskChat.loaded { branchCopyPill(branch: branch, maxWidth: 160) }
                if !siblings.isEmpty { parallelWorktreesMenu(row: row, siblings: siblings) }
                if store.isTeamWorkspace { teamOwnerMenu(row: row) }
                if let busy = store.busyLabel { busyPill(busy) }
                HStack(spacing: 6) {
                    previewCanvasButton(row: row, compactIconOnly: false)
                    if store.stepCards?.movedToRoadmap == nil && row.movedToRoadmap == nil {
                        forkTaskButton
                    }
                    overflowTaskMenu(row: row, branch: branch)
                }
            }

            HStack(spacing: 8) {
                taskHeading(row, host: hostBadge)
                Spacer(minLength: 8)
                if !store.taskChat.loaded || store.taskViewMode != .activity { taskModePicker }
                if let busy = store.busyLabel { busyPill(busy) }
                HStack(spacing: 6) {
                    previewCanvasButton(row: row, compactIconOnly: false)
                    overflowTaskMenu(row: row, branch: branch)
                }
            }

            HStack(spacing: 6) {
                taskHeading(row, host: hostBadge)
                Spacer(minLength: 6)
                if !store.taskChat.loaded || store.taskViewMode != .activity { taskModePicker }
                HStack(spacing: 6) {
                    previewCanvasButton(row: row, compactIconOnly: true)
                    overflowTaskMenu(row: row, branch: branch)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("task.bar")
        .padding(.vertical, 6)
        .pageColumn()
        .background(ToolrollPalette.codeBg)
    }

    private var taskModePicker: some View {
        Picker("Task view", selection: Binding(get: { store.taskViewMode }, set: { store.setTaskViewMode($0) })) {
            ForEach(TaskViewMode.allCases) { mode in Text(mode.rawValue).tag(mode) }
        }
        .labelsHidden()
        .pickerStyle(.segmented)
        .fixedSize()
        .help("Activity, Terminal (⌘T), or side-by-side Split (⌥⌘T)")
    }

    private func branchCopyPill(branch: String, maxWidth: CGFloat) -> some View {
        Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(branch, forType: .string)
            copiedBranch = true
            Task {
                try? await Task.sleep(for: .seconds(1.4))
                copiedBranch = false
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: copiedBranch ? "checkmark" : "arrow.triangle.branch")
                    .font(.system(size: 10))
                    .foregroundStyle(copiedBranch ? ToolrollPalette.success : ToolrollPalette.muted)
                Text(copiedBranch ? "Copied" : branch)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .padding(.horizontal, 9)
            .frame(height: 26)
            .frame(maxWidth: maxWidth, alignment: .leading)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
        }
        .buttonStyle(.plain)
        .help("Copy branch name")
    }

    private func parallelWorktreesMenu(row: WorkRow, siblings: [WorkRow]) -> some View {
        Menu {
            Section("Parallel worktrees in \(row.project ?? "project")") {
                ForEach(siblings) { sib in
                    Button {
                        Task { await store.selectTask(sib.id) }
                    } label: {
                        Text("[\(sib.status.rawValue)] \(sib.title)")
                    }
                }
            }
            Divider()
            Button("Try another approach…") {
                store.isForkSheetOpen = true
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.triangle.branch")
                Text("\(siblings.count) parallel")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 9)
            .frame(height: 26)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Other active worktrees in this repository")
    }

    private func teamOwnerMenu(row: WorkRow) -> some View {
        Menu {
            ForEach(store.presence.accounts, id: \.self) { person in
                Button {
                    Task { [sender = store.sender] in await store.handOffTask(taskId: row.id, to: person, from: sender) }
                } label: {
                    HStack {
                        Text(person == store.presence.me ? "@\(person) (me)" : "@\(person)")
                        if store.selectedTaskOwner == person {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(store.selectedTaskOwner.map { "@\($0)" } ?? "Unassigned")
                    .font(.system(size: 11.5, weight: .medium))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
            }
            .foregroundStyle(ToolrollPalette.muted)
            .padding(.horizontal, 8)
            .frame(height: 26)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
    }

    private func busyPill(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 11))
            .foregroundStyle(ToolrollPalette.muted)
            .lineLimit(1)
    }

    private func previewCanvasButton(row: WorkRow, compactIconOnly: Bool) -> some View {
        Button {
            if let proj = row.project, !proj.isEmpty {
                store.selectedProject = proj
            }
            store.workspaceMode = .canvas
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "macwindow.on.rectangle")
                    .font(.system(size: 11))
                if !compactIconOnly {
                    Text("Preview")
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, compactIconOnly ? 0 : 10)
            .frame(width: compactIconOnly ? 26 : nil, height: 26)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help("Open this project's Canvas")
        .accessibilityLabel("Preview in Canvas")
    }

    private var forkTaskButton: some View {
        Button {
            store.isForkSheetOpen = true
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 10.5))
                Text("Try another approach…")
                    .font(.system(size: 11.5, weight: .medium))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help("Try another approach… (⌘⇧F)")
    }

    private func movedInfo(for row: WorkRow) -> TaskMovedToRoadmapInfo? {
        if let moved = store.stepCards?.movedToRoadmap {
            return moved
        }
        if let rowMoved = row.movedToRoadmap {
            return TaskMovedToRoadmapInfo(itemId: rowMoved.itemId, itemTitle: nil, by: rowMoved.by, reason: rowMoved.reason, at: rowMoved.at)
        }
        return nil
    }

    private func movedToRoadmapBanner(_ moved: TaskMovedToRoadmapInfo) -> some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Moved to Roadmap → \(moved.itemId)")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                if let title = moved.itemTitle, !title.isEmpty {
                    Text(title)
                        .font(.system(size: 12.5))
                        .foregroundStyle(ToolrollPalette.ink.opacity(0.85))
                }
                Text(moved.reason.isEmpty || moved.reason == "Moved to Roadmap" ? "Moved by \(moved.by)" : "Moved by \(moved.by): \(moved.reason)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            Spacer(minLength: 8)
            Button("Open \(moved.itemId)") {
                store.openRoadmap(itemId: moved.itemId)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(14)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func overflowTaskMenu(row: WorkRow, branch: String) -> some View {
        let isMoved = store.stepCards?.movedToRoadmap != nil || row.movedToRoadmap != nil
        return Menu {
            Button("Copy branch name") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(branch, forType: .string)
            }
            if !isMoved {
                Button("Try another approach…") {
                    store.isForkSheetOpen = true
                }
            }
            Button("Open task plan in document viewer") {
                store.openTaskArtifact()
            }
            if !isMoved {
                Button("Open terminal") {
                    store.setTaskViewMode(.terminal)
                }
                Button("Open in terminal drawer") {
                    store.showTaskDrawer(row.id)
                }
                Divider()
                if store.stepCards?.recovery == nil, store.stepCards?.planStopped?.again != nil || store.stepCards?.plan != nil {
                    Button("Plan again") {
                        Task { [sender = store.sender] in await store.planAgainSelectedTask(from: sender) }
                    }
                    .accessibilityIdentifier("task.requestPlan")
                }
                if store.stepCards?.retry != nil {
                    Button("Retry build") {
                        Task { [sender = store.sender] in await store.retrySelectedTask(from: sender) }
                    }
                }
                if let liveRunId = store.stepCards?.liveRun {
                    liveRunControlButtons(runId: liveRunId, inMenu: true)
                } else {
                    Button(store.stepCards?.held != nil ? "Resume task" : "Hold task") {
                        Task { [sender = store.sender] in await store.holdOrResumeSelectedTask(from: sender) }
                    }
                }
                Divider()
                if store.canArchiveTasks {
                    if row.status == .running {
                        Button("Stop & Archive…", role: .destructive) {
                            store.prepareStopAndArchive(row, from: store.sender)
                        }
                    } else {
                        Button("Archive") {
                            Task { [sender = store.sender] in await store.archiveTask(row, from: sender) }
                        }
                    }
                } else {
                    Button("Archive in Browser…") {
                        store.openTaskInBrowser(taskId: row.id)
                    }
                }
                if row.status == .needs || row.status == .queued || row.status == .failed {
                    Button("Cancel task…", role: .destructive) {
                        Task { [sender = store.sender] in await store.cancelSelectedTask(from: sender) }
                    }
                }
            }
            Divider()
            Button("Open in browser ↗") {
                store.openTaskInBrowser(taskId: row.id)
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .frame(width: 26, height: 26)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("More task actions")
        .accessibilityLabel("More task actions")
        .accessibilityIdentifier("task.more")
    }

    private func inPlaceNoticeBar(_ notice: WorkbenchNotice) -> some View {
        WorkbenchNoticeBanner(store: store, notice: notice)
    }

    private func hasLivingOverviewBody(_ overview: TaskOverviewResponse) -> Bool {
        if let checklist = overview.checklist, !checklist.items.isEmpty { return true }
        if (overview.now != nil && store.stepCards?.waitsFor == nil || overview.summary != nil) && overview.nowDoing == nil { return true }
        if !overview.snags.isEmpty { return true }
        if !overview.nextSteps.isEmpty { return true }
        return false
    }

    private func formatOverviewElapsed(_ seconds: Int) -> String {
        let clamped = max(0, seconds)
        if clamped < 60 { return "\(clamped)s" }
        let mins = clamped / 60
        let secs = clamped % 60
        if mins < 60 { return secs > 0 ? "\(mins)m \(secs)s" : "\(mins)m" }
        let hrs = mins / 60
        let remMins = mins % 60
        return remMins > 0 ? "\(hrs)h \(remMins)m" : "\(hrs)h"
    }

    private func overviewAgentPillText(_ nowDoing: OverviewNowDoing) -> String? {
        let parts = [nowDoing.agent, nowDoing.model]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    static func statusLine(_ line: String) -> String {
        line.replacingOccurrences(of: #"([0-9]+) (s|min|h|d) ago\b"#, with: "$1\u{a0}$2\u{a0}ago", options: .regularExpression)
    }

    private func livingNowDoingStrip(_ nowDoing: OverviewNowDoing, line: String?) -> some View {
        let isBlocked = nowDoing.phase == "worktree-blocked" || store.taskOverview?.now?.tone == "needs"
        let pillText = overviewAgentPillText(nowDoing)
        let primaryLabel = line ?? (nowDoing.label.isEmpty ? (nowDoing.activeStep ?? "") : nowDoing.label)
        let detailText: String? = {
            guard let detail = nowDoing.detail?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !detail.isEmpty,
                  detail != primaryLabel
            else { return nil }
            return detail
        }()

        return HStack(spacing: 10) {
            StatusGlyph(tone: isBlocked ? .failed : .running)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(verbatim: Self.statusLine(primaryLabel))
                        .textSelection(.enabled)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(isBlocked ? ToolrollPalette.danger : ToolrollPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .layoutPriority(1)

                    if let pillText {
                        Text(pillText)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                    }
                }

                if let detailText {
                    Text(detailText)
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }

            Spacer(minLength: 8)

            HStack(spacing: 8) {
                if nowDoing.filesEdited > 0 {
                    Text("\(nowDoing.filesEdited) \(nowDoing.filesEdited == 1 ? "file" : "files")")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(ToolrollPalette.ink)
                }
                if let elapsed = nowDoing.elapsedSec {
                    Text(formatOverviewElapsed(elapsed))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                        .monospacedDigit()
                }
            }
        }
        .pageColumn()
        .padding(.vertical, 9)
        .background(isBlocked ? ToolrollPalette.danger.opacity(0.06) : ToolrollPalette.live.opacity(0.06))
    }

    private func livingOverviewCard(row: WorkRow, overview: TaskOverviewResponse) -> some View {
        let showCompletionSummary = overview.summary != nil && overview.nowDoing == nil
        let showChecklist = (overview.checklist?.items.isEmpty == false)
        let showSnags = !overview.snags.isEmpty
        let showNextSteps = !overview.nextSteps.isEmpty

        return VStack(alignment: .leading, spacing: 14) {
            if overview.nowDoing == nil, waitsFor(row) == nil, let line = overview.now?.text {
                Text(verbatim: Self.statusLine(line)).textSelection(.enabled)
            }
            if showChecklist, let checklist = overview.checklist {
                LivePlanDisclosure(checklist: checklist, provider: overview.nowDoing?.agent ?? latestAgent?.provider, asking: overview.now?.tone == "needs", startsOpen: question(of: row) == nil)
            }

            if showCompletionSummary, let summary = overview.summary {
                if showChecklist { HairlineDivider() }
                livingOverviewSummarySection(summary)
            }

            if showSnags {
                if showChecklist || showCompletionSummary { HairlineDivider() }
                livingOverviewSnagsSection(overview.snags)
            }

            if showNextSteps {
                if showChecklist || showCompletionSummary || showSnags { HairlineDivider() }
                livingOverviewNextStepsSection(row: row, steps: overview.nextSteps)
            }
        }
        .padding(16)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func livingOverviewSummarySection(_ summary: OverviewSummary) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .center, spacing: 8) {
                Text("What landed")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer(minLength: 6)
                if summary.sourceFilesCount > 0 || summary.additions > 0 || summary.deletions > 0 {
                    HStack(spacing: 5) {
                        Text("\(summary.sourceFilesCount) \(summary.sourceFilesCount == 1 ? "file" : "files")")
                            .foregroundStyle(ToolrollPalette.ink)
                        Text("·")
                            .foregroundStyle(ToolrollPalette.muted)
                        Text("+\(summary.additions)")
                            .foregroundStyle(ToolrollPalette.success)
                        Text("/")
                            .foregroundStyle(ToolrollPalette.muted)
                        Text("−\(summary.deletions)")
                            .foregroundStyle(ToolrollPalette.danger)
                    }
                    .font(.system(size: 11, weight: .medium))
                }
                if summary.hiddenBloatCount > 0 {
                    Text("\(summary.hiddenBloatCount) temp \(summary.hiddenBloatCount == 1 ? "file" : "files") hidden")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }

            if !summary.headline.isEmpty {
                Text(summary.headline)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            let bullets = Array(summary.shippedBullets.prefix(3))
            if !bullets.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(bullets.enumerated()), id: \.offset) { _, bullet in
                        HStack(alignment: .firstTextBaseline, spacing: 7) {
                            Image(systemName: "checkmark").accessibilityHidden(true)
                            Text(bullet)
                                .font(.system(size: 12.5))
                                .foregroundStyle(ToolrollPalette.ink)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                        }
                    }
                }
            }

            if let verification = summary.verificationLine?.trimmingCharacters(in: .whitespacesAndNewlines),
               !verification.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.shield")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.success)
                    Text(verification)
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
            }
        }
    }

    private func livingOverviewSnagsSection(_ snags: [OverviewSnag]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Snags hit")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ToolrollPalette.danger)

            VStack(alignment: .leading, spacing: 7) {
                ForEach(Array(snags.enumerated()), id: \.offset) { _, snag in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(snag.title)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        if !snag.detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text(snag.detail)
                                .font(.system(size: 11.5))
                                .foregroundStyle(ToolrollPalette.muted)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 8)
                    .background(ToolrollPalette.danger.opacity(0.05), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(ToolrollPalette.danger.opacity(0.32), lineWidth: 1)
                    )
                }
            }
        }
    }

    private func livingOverviewNextStepsSection(row: WorkRow, steps: [OverviewNextStep]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Next steps")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ToolrollPalette.muted)

            OverviewActionFlowLayout(spacing: 8) {
                ForEach(steps) { step in
                    Group {
                        if step.kind == "accept" {
                            acceptButton(row, label: step.label)
                        } else {
                            Button(step.label) { Task { [sender = store.sender] in await store.handleOverviewNextStep(step, taskId: row.id, from: sender) } }
                        }
                    }
                    .buttonStyle(KitButtonStyle(step.primary ? .primary : .ghost, compact: true))
                    .help(step.description)
                }
            }
        }
    }

    private func cardHeaderMeta(project: String?, model: String?) -> some View {
        HStack(spacing: 5) {
            if let project, !project.isEmpty {
                Text("·")
                    .foregroundStyle(ToolrollPalette.muted)
                Text(project)
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
            }
            if let model, !model.isEmpty {
                Text("·")
                    .foregroundStyle(ToolrollPalette.muted)
                Text(model)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
            }
        }
    }

    @ViewBuilder
    private func acceptButton(_ row: WorkRow, label: String = "Accept") -> some View {
        switch store.resultDecision(for: row) {
        case .preview:
            Button(label) { Task { await store.acceptDemoResult(row) } }
                .accessibilityIdentifier("task.complete")
        case .accept(let shown):
            ResultAcceptanceButton(store: store, shown: shown, label: label)
        case .merge:
            if let client = store.client, let snapshot = store.mergeConfirmation(for: row) {
                HomeMerge(store: store, client: client, title: row.title, snapshot: snapshot, reviewRow: row)
            }
        case .blocked(let reason):
            Text(verbatim: reason).fixedSize(horizontal: false, vertical: true)
        case .loading, .unavailable:
            ReloadResultButton(store: store, task: row.id)
        }
    }

    private func submitPlan(_ pressed: ShownPlan, password: String? = nil) async -> String? {
        let chats = store.chats
        let note = chats.taskApprovalNotes[pressed.root] ?? ""
        let reply = await store.requestApprovalFromCard(pressed, note: note, password: password)
        if reply.noteSent && chats.taskApprovalNotes[pressed.root]?.utf8.elementsEqual(note.utf8) == true {
            chats.taskApprovalNotes.removeValue(forKey: pressed.root)
        }
        guard store.selectedTaskId == pressed.root else { return nil }
        return reply.prompt
    }

    private func triggerApproveFromCard(_ pressed: ShownPlan) {
        Task {
            if let prompt = await submitPlan(pressed), store.stillShowing(pressed) {
                stepUpPrompt = PasswordRequest(subject: .plan(pressed), message: prompt, pressed: Pressed(client: pressed.client))
            }
        }
    }

    private func inAppApprovalCard(row: WorkRow, card: ApprovalCard) -> some View {
        let pressed = ShownPlan(root: row.id, card: card, client: store.client)
        let fallback = (store.stepCards?.cards ?? []).filter { $0.inChain && $0.key != "plan" && $0.key != "approve" }
            .map { [$0.label, $0.sentence].filter { !$0.isEmpty }.joined(separator: " — ") }
        let plan = PlanReview(reading: card.reading, terms: card.terms, fallbackSteps: fallback, changed: planChanges, task: card.task, latestRun: store.stepCards?.latestRun)
        let pin = store.linkedCanvasPins(forTaskId: row.id, projectName: row.project).first
        let planRecommendation = DecisionRecommendation.forPlanApproval(
            plan: plan,
            isDoneTask: store.stepCards?.task.state == "done"
        )
        return VStack(alignment: .leading, spacing: 12) {
            HomePlanTerms(version: card.digest ?? "", plan: plan)
            if planRecommendation.action == .reviewWarnings {
                DecisionRecommendationBanner(planRecommendation, compact: true)
            }
            if let pin, let image = resolvePinnedPreviewImage(pin: pin, projectName: row.project) {
                PinnedScreenPreviewCard(routeLabel: pin.isAppPin ? pin.artboardRoute : pin.artboardPath,
                                        image: image, pinXFrac: pin.xFrac, pinYFrac: pin.yFrac) {
                    store.openCanvas(for: row.project)
                }.frame(width: 210)
            }
            HStack(spacing: 8) {
                TextField("Anything to add?", text: note(\.taskApprovalNotes, for: row.id))
                    .disabled(store.busyLabel != nil || store.isApproving)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    .onSubmit {
                        let draft = store.chats.taskApprovalNotes[row.id] ?? ""
                        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        let sender = store.sender
                        store.act {
                            if store.stillShowing(pressed), await store.steerTask(taskId: pressed.card.task, note: trimmed, from: sender),
                               sender.chats.taskApprovalNotes[row.id]?.utf8.elementsEqual(draft.utf8) == true {
                                sender.chats.taskApprovalNotes.removeValue(forKey: row.id)
                            }
                        }
                    }

                Menu {
                    Button("Open plan file") { store.openTaskArtifact() }
                    if store.stepCards?.recovery == nil, store.stepCards?.plan != nil || store.stepCards?.planStopped?.again != nil {
                        Button("Change plan") {
                            Task { [sender = store.sender] in await store.planAgainSelectedTask(from: sender) }
                        }
                    }
                } label: { Label("More choices", systemImage: "ellipsis") }
                .labelStyle(.iconOnly).menuStyle(.borderlessButton).fixedSize()

                Button("Cancel task…") {
                    Task { [sender = store.sender] in await store.cancelSelectedTask(from: sender) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))

                if card.needsPasswordSet {
                    Button("Set password…") {
                        store.openSetPassword()
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                } else {
                    Button {
                        triggerApproveFromCard(pressed)
                    } label: {
                        Text(store.stepCards?.task.state == "done" ? "Approve plan" : "Approve and build")
                            .font(.system(size: 12, weight: .semibold))
                            .lineLimit(1)
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(store.busyLabel != nil)
                    .accessibilityIdentifier("task.approve")
                }
            }
        }
    }

    private func resolvePinnedPreviewImage(pin: CanvasPin?, projectName: String?) -> NSImage? {
        guard let pin else { return nil }
        if let shotPath = store.resolvedPinScreenshotPath(pin, projectName: projectName),
           let img = CanvasThumbnailCache.shared.image(atPath: shotPath, maxPixelDimension: 720) {
            return img
        }
        if let board = store.linkedCanvasArtboard(for: pin, projectName: projectName),
           let path = board.baselineImagePath ?? board.latestImagePath,
           let img = CanvasThumbnailCache.shared.image(atPath: path, maxPixelDimension: 720) {
            return img
        }
        return nil
    }

    private func fallbackApprovalCard(taskId: String, summary: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "questionmark")
            Text(ApprovalPlanDigest.cleanFaceText(summary))
                .font(.system(size: 12.5))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(2)
            Spacer(minLength: 8)
            if store.canApproveInApp {
                Button("Review plan") {
                    Task { await store.reviewSelectedPlan(task: taskId) }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
            } else {
                Button("Notify my phone") {
                    Task { [sender = store.sender] in await store.pingApproval(taskId: taskId, from: sender) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))

                Button {
                    store.openTaskInBrowser(taskId: taskId)
                } label: {
                    HStack(spacing: 4) {
                        Text("Open in browser")
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9.5, weight: .semibold))
                    }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var hasHumanDeliverable: Bool {
        if let result = store.taskResult {
            return result.report != nil || result.handoff != nil || !result.screenshots.isEmpty
        }
        return false
    }

    private func followUpRow(row: WorkRow, title: String, goal: String) -> some View {
        let key = [row.id, title, goal]
        let draft = Binding(get: { followUpDrafts[key] ?? ComposerDraft(text: title) },
                            set: { followUpDrafts[key] = $0 })
        let alreadyFiled = draft.wrappedValue.delivered
        let action = draft.wrappedValue.problem == nil ? "Create task" : "Retry"
        let label = alreadyFiled ? "Filed" : draft.wrappedValue.isSending ? "Filing…" : action
        return HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .textSelection(.enabled)
                Text(goal)
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                if let problem = draft.wrappedValue.problem {
                    Text(verbatim: problem).font(.callout).foregroundStyle(ToolrollPalette.danger)
                }
            }
            Spacer(minLength: 8)
            Button {
                store.submitTaskDraft(draft, project: row.project, planFirst: true, details: goal)
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: alreadyFiled ? "checkmark" : "plus")
                        .font(.system(size: 9.5, weight: .semibold))
                    Text(label).fixedSize()
                }
            }
            .buttonStyle(KitButtonStyle(alreadyFiled ? .ghost : .primary, compact: true))
            .disabled(alreadyFiled || draft.wrappedValue.isSending)
        }
        .padding(11)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
    }

    private func scoutReportSection(row: WorkRow, result: TaskResultResponse, report: TaskResultReport) -> some View {
        return VStack(alignment: .leading, spacing: 16) {
            let attention = store.taskAttention(row)
            let reportBlockers = attention.review?.accept.blockers ?? []
            let reportRec = DecisionRecommendation.forResultReview(
                blockers: reportBlockers,
                checkStatus: reviewChecks(row),
                mergeLabel: attention.merge?.label,
                acceptLabel: "Accept report",
                canSendBack: attention.review != nil
            )
            HStack(spacing: 7) {
                if attention.card == "review-card" {
                    recommendationStatusDot(reportRec.tone)
                }
                Text(attention.card == "review-card" ? reportRec.statusTitle : (attention.merge?.label ?? "Research report"))
                    .font(.headline)
            }
            if attention.card == "review-card" {
                let review = attention.review
                DecisionRecommendationBanner(reportRec)
                if reportBlockers.count > 1 {
                    reviewBlockersGroup(Array(reportBlockers.dropFirst()))
                }
                reviewActions(row, review: review, label: "Accept report")
            }

            if !report.ok {
                Text(report.problem ?? "The saved report could not be read.")
                    .font(.system(size: 13))
                    .foregroundStyle(ToolrollPalette.cautionText)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                if let title = report.title, !title.isEmpty {
                    Text(title)
                        .font(.system(size: 18, weight: .bold))
                        .tracking(-0.3)
                        .foregroundStyle(ToolrollPalette.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let summary = result.reviewSummary, !summary.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        Text("Summary")
                            .font(.headline)
                            .foregroundStyle(ToolrollPalette.muted)
                        Text(summary)
                            .font(.system(size: 13.5))
                            .foregroundStyle(ToolrollPalette.ink.opacity(0.94))
                            .lineSpacing(4)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }

                if !report.items.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Key findings")
                            .font(.headline)
                            .foregroundStyle(ToolrollPalette.muted)
                        ForEach(Array(report.items.enumerated()), id: \.element.id) { idx, item in
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text("\(idx + 1)")
                                        .font(.system(size: 11, weight: .bold))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .frame(width: 18, height: 18)
                                    Text(item.title)
                                        .font(.system(size: 13.5, weight: .semibold))
                                        .foregroundStyle(ToolrollPalette.ink)
                                        .textSelection(.enabled)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                Text(item.why)
                                    .font(.system(size: 13))
                                    .foregroundStyle(ToolrollPalette.ink.opacity(0.86))
                                    .lineSpacing(3.5)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .padding(.leading, 26)
                                if !item.url.isEmpty {
                                    Button {
                                        store.openExternalURL(item.url)
                                    } label: {
                                        HStack(spacing: 4) {
                                            Image(systemName: "link")
                                                .font(.system(size: 10))
                                            Text(item.url)
                                                .font(.system(size: 11.5))
                                                .lineLimit(1)
                                                .truncationMode(.middle)
                                        }
                                        .foregroundStyle(ToolrollPalette.live)
                                    }
                                    .buttonStyle(.plain)
                                    .padding(.leading, 26)
                                }
                                if let imgName = item.image,
                                   let shot = report.shots.first(where: { $0.file == imgName }),
                                   let artifactUrl = shot.artifactUrl {
                                    TaskEvidenceThumb(store: store, caption: shot.caption, urlPath: artifactUrl) {
                                        selectedEvidenceShot = TaskEvidenceShotPreview(caption: shot.caption, urlPath: artifactUrl)
                                    }
                                    .padding(.leading, 26)
                                    .padding(.top, 2)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }

                let shownImages = Set(report.items.compactMap(\.image))
                let looseShots = report.shots.filter { !shownImages.contains($0.file) && $0.artifactUrl != nil }
                if !looseShots.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Screenshots")
                            .font(.headline)
                            .foregroundStyle(ToolrollPalette.muted)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 10) {
                                ForEach(looseShots) { shot in
                                    if let artifactUrl = shot.artifactUrl {
                                        TaskEvidenceThumb(store: store, caption: shot.caption, urlPath: artifactUrl) {
                                            selectedEvidenceShot = TaskEvidenceShotPreview(caption: shot.caption, urlPath: artifactUrl)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if let doc = report.document, !doc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        HairlineDivider()
                        NativeMarkdownView(markdown: doc, compact: false, bodyFontSize: 13.5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }

                if !report.followUps.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        HairlineDivider()
                        Text("Recommended next steps")
                            .font(.headline)
                            .foregroundStyle(ToolrollPalette.muted)
                            .padding(.top, 2)
                        ForEach(report.followUps) { followUp in
                            followUpRow(row: row, title: followUp.title, goal: followUp.goal)
                        }
                    }
                }
            }
        }
        .reviewSurface()
    }

    private func recommendationStatusDot(_ tone: DecisionRecommendation.Tone) -> some View {
        let color: Color
        switch tone {
        case .positive: color = DesignTokens.statusDone
        case .caution: color = DesignTokens.statusNeeds
        case .warning: color = DesignTokens.statusFailed
        case .neutral: color = DesignTokens.tint
        }
        return Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .accessibilityHidden(true)
    }

    private func codeResultSection(row: WorkRow, result: TaskResultResponse) -> some View {
        let attention = store.taskAttention(row)
        let review = attention.review
        let blockers = review?.accept.blockers ?? []
        let diffFileCount = store.diffResponse?.totals?.files ?? store.diffResponse?.files.count ?? 0
        let diffAdded = store.diffResponse?.totals?.added ?? store.diffResponse?.files.compactMap(\.added).reduce(0, +) ?? 0
        let diffRemoved = store.diffResponse?.totals?.removed ?? store.diffResponse?.files.compactMap(\.removed).reduce(0, +) ?? 0
        let handoff = result.handoff
        let recommendation = DecisionRecommendation.forResultReview(
            blockers: blockers,
            checkStatus: reviewChecks(row),
            risks: handoff?.risks ?? [],
            notDone: handoff?.notDone ?? [],
            mergeLabel: attention.merge?.label,
            canSendBack: review != nil
        )
        let checks = row.checkSummary(steps: store.stepCards)
        let checkLine = DecisionRecommendation.deduplicatedCheckLabel(checks.label, blockers: blockers)
        let secondaryItemCount: Int = {
            guard let handoff else { return 0 }
            let counts = [
                handoff.changes.count,
                handoff.decisions.count,
                handoff.risks.count,
                handoff.notDone.count,
                handoff.verification.count,
                handoff.followUps.count,
            ]
            return counts.reduce(0, +)
        }()
        let hasDetails = secondaryItemCount > 0 || result.screenshots.count > 2

        return VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 8) {
                    if review != nil || attention.merge != nil {
                        recommendationStatusDot(recommendation.tone)
                    }
                    Text(review != nil || attention.merge != nil ? recommendation.statusTitle : row.word)
                        .font(.headline)
                    Spacer(minLength: 8)
                    if diffFileCount > 0 {
                        HStack(spacing: 5) {
                            Text("\(diffFileCount) file\(diffFileCount == 1 ? "" : "s")")
                                .font(.system(size: 11.5))
                                .foregroundStyle(ToolrollPalette.muted)
                            Text("+\(diffAdded) −\(diffRemoved)")
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                            DiffStatPips(
                                additions: diffAdded,
                                deletions: diffRemoved,
                                successColor: ToolrollPalette.success,
                                dangerColor: ToolrollPalette.danger,
                                neutralColor: ToolrollPalette.line
                            )
                        }
                    }
                }

                if review != nil || result.reviewSummary?.isEmpty == false {
                    Text(result.summaryWords)
                        .font(.system(size: 13))
                        .foregroundStyle(ToolrollPalette.ink.opacity(0.88))
                        .lineSpacing(3.5)
                        .lineLimit(showReviewDetails ? nil : 4)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if review != nil || attention.merge != nil {
                DecisionRecommendationBanner(recommendation)
            }

            if let checkLine, !checkLine.isEmpty, !blockers.isEmpty || checkLine.contains(" · ") || (review == nil && attention.merge == nil) {
                Text(checkLine)
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if blockers.count > 1 {
                reviewBlockersGroup(Array(blockers.dropFirst()))
            }

            TaskBeforeAfterProofLoader(
                store: store,
                row: row,
                screenshots: result.screenshots,
                compact: false,
                onPinNote: review != nil ? { sendBackOpen = true } : nil
            )
            .id(result.run)

            if result.screenshots.count == 1,
               let onlyShot = result.screenshots.first,
               store.linkedCanvasPins(forTaskId: row.id, projectName: row.project).isEmpty {
                TaskEvidenceThumb(store: store, caption: onlyShot.caption, urlPath: onlyShot.url) {
                    selectedEvidenceShot = TaskEvidenceShotPreview(caption: onlyShot.caption, urlPath: onlyShot.url)
                }
            }

            reviewActions(row, review: review)

            if hasDetails {
                VStack(alignment: .leading, spacing: 10) {
                    HairlineDivider()
                    Button {
                        withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                            showReviewDetails.toggle()
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: showReviewDetails ? "chevron.down" : "chevron.right")
                                .font(.system(size: 9.5, weight: .semibold))
                            Text(secondaryItemCount > 0
                                 ? "Details, decisions & checks (\(secondaryItemCount))"
                                 : "Details & checks")
                                .font(.system(size: 12, weight: .medium))
                            Spacer()
                        }
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if showReviewDetails {
                        VStack(alignment: .leading, spacing: 10) {
                            if let handoff {
                                if !handoff.changes.isEmpty {
                                    handoffBulletGroup(
                                        title: "What changed",
                                        items: handoff.changes.map(ApprovalPlanDigest.cleanFaceText)
                                    )
                                }
                                if !handoff.decisions.isEmpty {
                                    handoffBulletGroup(title: "Decisions", items: handoff.decisions)
                                }
                                if !handoff.risks.isEmpty {
                                    handoffBulletGroup(title: "Risks and caveats", items: handoff.risks)
                                }
                                if !handoff.notDone.isEmpty {
                                    handoffBulletGroup(title: "Not done", items: handoff.notDone)
                                }
                                if !handoff.verification.isEmpty {
                                    handoffBulletGroup(title: "Verification", items: handoff.verification)
                                }
                                if !handoff.followUps.isEmpty {
                                    handoffBulletGroup(title: "Follow-ups", items: handoff.followUps)
                                }
                            }
                            if result.screenshots.count > 2 {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 10) {
                                        ForEach(result.screenshots) { shot in
                                            TaskEvidenceThumb(store: store, caption: shot.caption, urlPath: shot.url) {
                                                selectedEvidenceShot = TaskEvidenceShotPreview(caption: shot.caption, urlPath: shot.url)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        .reviewSurface()
    }

    private func reviewBlockersGroup(_ blockers: [String]) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle")
                Text("Blockers")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.danger)
            }
            ForEach(blockers, id: \.self) { blocker in
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Text("•")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.danger)
                    Text(blocker)
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.danger)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollPalette.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
    }

    private func handoffBulletGroup(title: String, items: [String]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ToolrollPalette.muted)
            ForEach(items, id: \.self) { line in
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Text("•")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                    Text(line)
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.ink.opacity(0.86))
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func resultReviewCard(row: WorkRow, review: TaskReview?) -> some View {
        let attention = store.taskAttention(row)
        let blockers = review?.accept.blockers ?? []
        let diffFileCount = store.diffResponse?.totals?.files ?? store.diffResponse?.files.count ?? 0
        let diffAdded = store.diffResponse?.totals?.added ?? store.diffResponse?.files.compactMap(\.added).reduce(0, +) ?? 0
        let diffRemoved = store.diffResponse?.totals?.removed ?? store.diffResponse?.files.compactMap(\.removed).reduce(0, +) ?? 0
        let recommendation = DecisionRecommendation.forResultReview(
            blockers: blockers,
            checkStatus: reviewChecks(row),
            mergeLabel: attention.merge?.label,
            canSendBack: review != nil
        )
        let checkLine = DecisionRecommendation.deduplicatedCheckLabel(
            row.checkSummary(steps: store.stepCards).label,
            blockers: blockers
        )

        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 8) {
                recommendationStatusDot(recommendation.tone)
                Text(recommendation.statusTitle).font(.headline)
                Spacer(minLength: 8)
                if diffFileCount > 0 {
                    HStack(spacing: 5) {
                        Text("\(diffFileCount) file\(diffFileCount == 1 ? "" : "s")")
                            .font(.system(size: 11.5))
                            .foregroundStyle(ToolrollPalette.muted)
                        Text("+\(diffAdded) −\(diffRemoved)")
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.muted)
                        DiffStatPips(
                            additions: diffAdded,
                            deletions: diffRemoved,
                            successColor: ToolrollPalette.success,
                            dangerColor: ToolrollPalette.danger,
                            neutralColor: ToolrollPalette.line
                        )
                    }
                }
            }

            if let result = store.taskResult {
                Text(result.summaryWords)
                    .font(.system(size: 13))
                    .foregroundStyle(ToolrollPalette.ink.opacity(0.88))
                    .lineSpacing(3.5)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }

            DecisionRecommendationBanner(recommendation)

            if let checkLine, !blockers.isEmpty || checkLine.contains(" · ") {
                Text(checkLine)
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if blockers.count > 1 {
                reviewBlockersGroup(Array(blockers.dropFirst()))
            }

            TaskBeforeAfterProofLoader(
                store: store,
                row: row,
                screenshots: [],
                compact: false,
                onPinNote: { sendBackOpen = true }
            )

            reviewActions(row, review: review)
        }
        .reviewSurface()
    }

    private func reviewChecks(_ row: WorkRow) -> DecisionRecommendation.CheckStatus {
        let card = store.stepCards?.cards.first { $0.key == "checks" }
        return .init(row: row.check, steps: store.stepCards?.check, state: card?.state, mark: card?.mark, sentence: card?.sentence)
    }

    @ViewBuilder private func reviewActions(
        _ row: WorkRow,
        review: TaskReview?,
        label: String = "Accept"
    ) -> some View {
        let hasDraft = store.chats.taskSendBackNotes[row.id]?.isEmpty == false
        let hasDiff = store.diffResponse?.files.isEmpty == false
        let diffAlreadyOpen = store.isInspectorVisible && store.inspectorTab == .diff
        let blockers = review?.accept.blockers ?? []
        let requestChangesIsPrimary = !blockers.isEmpty && review != nil
        let merge = store.taskAttention(row).merge != nil
        let decision = store.resultDecision(for: row)
        if case .merge(let finish) = decision, let risk = finish.anyway { Text(verbatim: risk).fixedSize(horizontal: false, vertical: true) }
        if case .blocked(let reason) = decision, review?.accept.blockers.contains(reason) != true,
           store.taskResult?.report != nil || reason != row.checkSummary(steps: store.stepCards).label {
            Text(verbatim: reason).fixedSize(horizontal: false, vertical: true)
        }
        if review != nil || merge || (hasDiff && !diffAlreadyOpen) {
            OverviewActionFlowLayout(spacing: DesignTokens.spaceSm) {
                if hasDiff && !diffAlreadyOpen {
                    Button {
                        store.isInspectorVisible = true
                        store.inspectorTab = .diff
                    } label: {
                        Text("View diff")
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                if review != nil || merge {
                    if review != nil {
                        Button {
                            sendBackOpen = true
                        } label: {
                            Text(hasDraft ? "Resume feedback" : "Request changes")
                        }
                        .buttonStyle(KitButtonStyle(requestChangesIsPrimary ? .primary : .ghost, compact: true))
                        .keyboardShortcut(.return, modifiers: [.command, .shift])
                    }
                    if case .blocked = decision { EmptyView() } else {
                        acceptButton(row, label: label)
                            .buttonStyle(KitButtonStyle(requestChangesIsPrimary ? .ghost : .primary, compact: true))
                            .keyboardShortcut(requestChangesIsPrimary ? nil : KeyboardShortcut(.return, modifiers: [.command]))
                    }
                }
            }
            .transformEnvironment(\.toolrollThemeColors) { $0.buttons.set("buttons.shape", "rounded") }
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
    }

    private func question(of row: WorkRow) -> TaskQuestion? {
        if store.taskChat.loaded, let steps = store.stepCards { return steps.question }
        return store.stepCards?.question ?? row.need?.question
    }

    private static func date(_ iso: String) -> Date? {
        (try? Date(iso, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) ?? (try? Date(iso, strategy: .iso8601))
    }

    private func askingAgent(_ question: TaskQuestion) -> String? {
        question.agent ?? latestAgent.map { AgentChatProvider(rawValue: $0.provider).displayName }
    }

    private var latestAgent: StepAgent? {
        store.stepCards?.cards.last(where: { $0.agent != nil })?.agent
    }

    private func questionCard(row: WorkRow, question: TaskQuestion) -> some View {
        let muted = Color.primary.opacity(0.74)
        return VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: question.text)
                    .font(.title2.bold())
                    .textSelection(.enabled)
                    .accessibilityAddTraits(.isHeader)
                if !question.recap.isEmpty, question.recap != question.text {
                    Text(ApprovalPlanDigest.cleanFaceText(question.recap)).font(.callout).foregroundStyle(muted)
                }
            }
            .fixedSize(horizontal: false, vertical: true)

            QuestionAnswers(question.options.map {
                .init($0.id, $0.label, $0.consequence, recommended: $0.recommended, irreversible: !$0.reversible)
            }, note: note(\.taskQuestionNotes, for: row.id), busy: store.busyLabel != nil, direct: true) { id in
                guard let option = question.options.first(where: { $0.id == id }) else { return }
                if option.reversible {
                    sendAnswer(question, option: option)
                } else {
                    confirmIrreversible = CockpitIrreversibleConfirmation(question: question, option: option)
                }
            }
            .disabled(store.busyLabel != nil)
            .id(question.id)
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: DesignTokens.radiusXl, style: .continuous))
    }

    private func sendAnswer(_ question: TaskQuestion, option: QuestionOption) {
        let questionId = question.id
        guard let task = store.selectedTaskId else { return }
        let agent = askingAgent(question) ?? "The agent", note = store.chats.taskQuestionNotes[task] ?? "", sender = store.sender
        store.act {
            guard store.selectedTaskId == task, store.client === sender.client,
                  (store.stepCards?.question ?? store.selectedRow?.need?.question) == question,
                  await store.answerQuestion(questionId: questionId, optionId: option.id, note: note, advance: false, from: sender) else { return }
            if sender.chats.taskQuestionNotes[task]?.utf8.elementsEqual(note.utf8) == true {
                sender.chats.taskQuestionNotes.removeValue(forKey: task)
            }
            guard store.still(sender) != nil, store.selectedTaskId == task else { return }
            acceptedAnswer = AcceptedAnswer(agent: agent, label: option.label)
        }
    }

    private func answerReceipt(_ answer: AcceptedAnswer) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "checkmark").font(.headline).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text("\(answer.agent) has your answer").font(.headline)
                Text(verbatim: answer.label).font(.callout).foregroundStyle(Color.primary.opacity(0.74))
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let next = store.needsRows.first(where: { $0.id != store.selectedTaskId && $0.need?.question != nil }) {
                Button("Next question") { Task { await store.selectTask(next.id) } }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollPalette.card, in: RoundedRectangle(cornerRadius: DesignTokens.radiusXl, style: .continuous))
    }

    private func planStoppedCard(_ stopped: PlanStopped) -> some View {
        let hasTechnical = !(stopped.agentSaid ?? []).isEmpty
        let rec = DecisionRecommendation.forFailure(failedInARow: 1, canRetry: stopped.again != nil)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                recommendationStatusDot(rec.tone)
                Text("Needs attention").font(.headline)
                Spacer()
            }

            Text(ApprovalPlanDigest.cleanFaceText(stopped.line))
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)

            DecisionRecommendationBanner(rec, compact: true)

            if hasTechnical {
                Button {
                    withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                        showFailureDetails.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: showFailureDetails ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                        Text("Technical details")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .foregroundStyle(ToolrollPalette.muted)
                }
                .buttonStyle(.plain)

                if showFailureDetails, let said = stopped.agentSaid {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(said, id: \.self) { line in
                            Text(line)
                                .font(.system(size: 11))
                                .foregroundStyle(ToolrollPalette.muted)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
            }

            HStack(spacing: 8) {
                if stopped.again != nil {
                    Button("Retry") {
                        Task { [sender = store.sender] in await store.planAgainSelectedTask(from: sender) }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .accessibilityIdentifier("task.plan")
                }
                Button("Open Live") {
                    store.setTaskViewMode(.terminal)
                }
                .buttonStyle(KitButtonStyle(stopped.again == nil ? .primary : .ghost, compact: true))
                Button("Discard") {
                    Task { [sender = store.sender] in await store.cancelSelectedTask(from: sender) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
        .padding(14)
        .background(ToolrollPalette.danger.opacity(0.05), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(ToolrollPalette.danger.opacity(0.32), lineWidth: 1)
        )
    }

    private func failureCard(_ failure: TaskFailure) -> some View {
        let hasTechnical = !(failure.agentSaid ?? []).isEmpty
        let cleanHeadline = ApprovalPlanDigest.cleanFaceText(failure.line)
        let suggestion = failure.suggestion.flatMap {
            let clean = ApprovalPlanDigest.cleanFaceText($0)
            return clean.isEmpty ? nil : clean
        }
        let canRetry = store.stepCards?.retry != nil || store.stepCards?.plan != nil
        let rec = DecisionRecommendation.forFailure(
            failedInARow: failure.failedInARow,
            canRetry: canRetry,
            suggestion: suggestion
        )
        let liveIsPrimary = rec.action == .inspectLive

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                recommendationStatusDot(rec.tone)
                Text("Needs attention").font(.headline)
                if failure.failedInARow > 1 {
                    Text("After \(failure.failedInARow) tries")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
            }

            Text(cleanHeadline)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)

            DecisionRecommendationBanner(rec, compact: true)

            if hasTechnical {
                Button {
                    withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                        showFailureDetails.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: showFailureDetails ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                        Text("Technical details")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .foregroundStyle(ToolrollPalette.muted)
                }
                .buttonStyle(.plain)

                if showFailureDetails, let said = failure.agentSaid {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(said, id: \.self) { line in
                            Text(line)
                                .font(.system(size: 11))
                                .foregroundStyle(ToolrollPalette.muted)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
            }

            HStack(spacing: 8) {
                if store.stepCards?.retry != nil {
                    Button("Retry") {
                        Task { [sender = store.sender] in await store.retrySelectedTask(from: sender) }
                    }
                    .buttonStyle(KitButtonStyle(liveIsPrimary ? .ghost : .primary, compact: true))
                    .disabled(store.busyLabel != nil)
                    .accessibilityIdentifier("task.retry")
                } else if store.stepCards?.plan != nil {
                    Button("Retry") {
                        Task { [sender = store.sender] in await store.planAgainSelectedTask(from: sender) }
                    }
                    .buttonStyle(KitButtonStyle(liveIsPrimary ? .ghost : .primary, compact: true))
                }
                Button("Open Live") {
                    store.setTaskViewMode(.terminal)
                }
                .buttonStyle(KitButtonStyle(liveIsPrimary ? .primary : .ghost, compact: true))
                Button("Discard") {
                    Task { [sender = store.sender] in await store.cancelSelectedTask(from: sender) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
        .padding(14)
        .background(ToolrollPalette.danger.opacity(0.05), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(ToolrollPalette.danger.opacity(0.32), lineWidth: 1)
        )
    }

    private func heldBanner(_ held: TaskHold) -> some View {
        let rec = DecisionRecommendation.forHold(reason: ApprovalPlanDigest.cleanFaceText(held.reason))
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                recommendationStatusDot(rec.tone)
                Text("Paused").font(.headline)
                Spacer()
            }

            DecisionRecommendationBanner(rec, compact: true)

            HStack(spacing: 8) {
                Button("Release hold") {
                    Task { [sender = store.sender] in await store.holdOrResumeSelectedTask(from: sender) }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .accessibilityIdentifier("task.unhold")
                Button("Open Live") {
                    store.setTaskViewMode(.terminal)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                Button("Discard") {
                    Task { [sender = store.sender] in await store.cancelSelectedTask(from: sender) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
        .padding(14)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func candidatesSection(taskId: String, candidates: [HandoffCandidate]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Submitted results")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
            }

            VStack(spacing: 8) {
                ForEach(candidates) { cand in
                    candidateCard(taskId: taskId, candidate: cand)
                }
            }
        }
    }

    private func candidateCard(taskId: String, candidate: HandoffCandidate) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(String(candidate.id.prefix(10)))
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)

                Text("by @\(candidate.author)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)

                Text("· \(candidate.files.count) \(candidate.files.count == 1 ? "file" : "files")")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)

                Spacer()

                candidateBadge(candidate)
            }

            if !candidate.note.isEmpty {
                Text(candidate.note)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.ink)
            }

            HStack(spacing: 8) {
                if candidate.stale {
                    let cmd = "toolroll handoff rebase \(taskId)"
                    HStack(spacing: 6) {
                        Text(cmd)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.cautionText)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 4))

                        Button("Copy rebase command") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(cmd, forType: .string)
                            store.notice = WorkbenchNotice(kind: .info, message: "Copied `\(cmd)` to clipboard.")
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    }
                } else if candidate.promotedAt == nil {
                    Button("Apply to Task") {
                        Task { [sender = store.sender] in await store.promoteCandidate(taskId: taskId, candidateId: candidate.id, from: sender) }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }

                if candidate.canOpenPr {
                    Button("Open PR") {
                        Task { [sender = store.sender] in await store.openCandidatePr(taskId: taskId, candidateId: candidate.id, from: sender) }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                }

                if let pub = candidate.publication, let prNum = pub.prNumber {
                    Button {
                        if let url = pub.prUrl { store.openExternalURL(url) }
                    } label: {
                        HStack(spacing: 4) {
                            Text("PR #\(prNum)")
                            Image(systemName: "arrow.up.right")
                                .font(.system(size: 9.5))
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }

                if let runId = candidate.runId {
                    Button("View Diff (Run #\(runId))") {
                        store.isInspectorVisible = true
                        store.inspectorTab = .diff
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }

                Spacer()
            }
        }
        .padding(12)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    }

    @ViewBuilder
    private func candidateBadge(_ cand: HandoffCandidate) -> some View {
        if let prNum = cand.publication?.prNumber {
            Text("PR #\(prNum)")
        } else if let state = cand.publication?.state {
            Text("PR \(state)")
        } else if cand.stale {
            Text("Out of date")
        } else if let runId = cand.runId {
            let check = cand.liveCheckState ?? cand.checkStatus ?? "Unverified"
            Text("Run #\(runId) · \(check)")
        } else {
            Text("Unverified")
        }
    }

    private func pipelineStepperBar(cards: [StepCard], proxy: ScrollViewProxy) -> some View {
        HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(Array(cards.enumerated()), id: \.element.id) { idx, card in
                        let isAttention = card.needsYou
                        let isRunning = stepTone(card) == .running
                        let isSelectedAgentStep = selectedAgentStepKey == card.key
                        Button {
                            handlePipelineStepTap(card, proxy: proxy)
                        } label: {
                            HStack(spacing: 5) {
                                StatusGlyph(tone: stepTone(card))
                                Text(card.label)
                                    .font(.system(size: 11.5, weight: isAttention || isRunning || isSelectedAgentStep ? .semibold : .medium))
                                    .foregroundStyle(isAttention || isRunning || isSelectedAgentStep ? ToolrollPalette.ink : ToolrollPalette.muted)
                                    .lineLimit(1)
                                if let agent = card.agent {
                                    ProviderBrandGlyph(provider: agent.provider, size: 20)
                                    Text(stepAgentName(agent))
                                        .font(.callout)
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .lineLimit(1)
                                }
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4.5)
                            .toolrollHoverSurface(cornerRadius: 5, isSelected: isSelectedAgentStep)
                        }
                        .buttonStyle(.plain)
                        .help(stepTooltip(for: card))

                        if idx < cards.count - 1 {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 8, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.secondary(0.4))
                        }
                    }
                }
                .padding(.vertical, 6)
            }

            modelsButton
        }
        .pageColumn()
        .background(ToolrollPalette.paper)
    }

    private var modelsButton: some View {
        Button {
            modelPickerInitialRole = "build"
            isModelPickerOpen = true
        } label: {
            HStack(spacing: 4) {
                Text("Models…")
                    .font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(ToolrollPalette.muted)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help("View or change the planning and build models for this task")
    }

    private func stepTooltip(for card: StepCard) -> String {
        var parts: [String] = [card.label]
        if let agent = card.agent {
            parts.append(agent.displayLabel)
        }
        if let latest = card.runs.max() {
            parts.append("Run #\(latest)")
        }
        if !card.sentence.isEmpty {
            parts.append(card.sentence)
        }
        return parts.joined(separator: " · ")
    }

    private func handlePipelineStepTap(_ card: StepCard, proxy: ScrollViewProxy) {
        let label = card.label.lowercased()
        let targetId: String
        if let run = store.stepCards?.liveRun, card.runs.contains(run) || (card.key == "checks" && card.state == "current") {
            selectedAgentStepKey = store.stepCards?.cards.first { $0.runs.contains(run) }?.key
            showAgentWorkLog = true
            Task { await store.selectLiveRun(run) }
            targetId = "agent-activity"
        } else if label.contains("approv") {
            targetId = "approval-card"
        } else if label.contains("ready") || label.contains("review") {
            if store.stepCards?.review != nil || hasHumanDeliverable {
                targetId = "review-card"
            } else {
                selectedAgentStepKey = card.key
                showAgentWorkLog = true
                targetId = "agent-activity"
            }
        } else if !card.runs.isEmpty || card.agent != nil {
            selectedAgentStepKey = card.key
            showAgentWorkLog = true
            if let latestRun = card.runs.max() {
                Task { await store.selectLiveRun(latestRun) }
            }
            targetId = "agent-activity"
        } else if label.contains("build") {
            selectedAgentStepKey = card.key
            showAgentWorkLog = true
            targetId = store.approvalCard != nil ? "approval-card" : "agent-activity"
        } else {
            selectedAgentStepKey = card.key
            showAgentWorkLog = true
            targetId = "agent-activity"
        }

        withAnimation(reduceMotion ? nil : .easeInOut(duration: DesignTokens.motionQuick)) {
            proxy.scrollTo(targetId, anchor: .top)
            highlightedSection = targetId
        }
        Task {
            try? await Task.sleep(for: .seconds(1.1))
            if highlightedSection == targetId {
                highlightedSection = nil
            }
        }
    }

    private var agentStep: StepCard? {
        let cards = store.stepCards?.cards ?? []
        let agentSteps = cards.filter { card in
            let l = card.label.lowercased()
            if l.contains("approv") && card.agent == nil && card.runs.isEmpty {
                return false
            }
            return true
        }
        return resolveSelectedAgentStep(in: agentSteps)
    }

    private var helpers: HelperShelf {
        let live = store.selectedLiveRunId.map { store.stepCards?.liveRun == $0 && !store.endedLiveRuns.contains($0) } ?? false
        return helperCache.value(store.liveRunSubRecords, live: live)
    }

    private var helperRun: Int? {
        guard let run = store.selectedLiveRunId, !helpers.helpers.isEmpty,
              agentStep?.runs.contains(run) != false else { return nil }
        return run
    }

    @ViewBuilder private var taskShelf: some View {
        if let run = helperRun {
            let live = store.stepCards?.liveRun == run && !store.endedLiveRuns.contains(run)
            HelperShelfView(helpers, selection: $helperSelection, handlesEscape: store.ownsEscape(store.primaryShelf))
                .pageColumn()
            if live { liveRunControlButtons(runId: run).padding(.top, 6) }
        } else {
            MacLiveShelf(store: store).equatable().pageColumn()
        }
    }

    private func multiAgentActivitySection(row: WorkRow) -> some View {
        let selectedStep = agentStep
        let selectedRunId: Int? = {
            guard let step = selectedStep else { return store.selectedLiveRunId }
            if let current = store.selectedLiveRunId, step.runs.contains(current) {
                return current
            }
            return step.runs.max()
        }()
        let hasStreamForSelectedRun = selectedRunId != nil
            && selectedRunId == store.selectedLiveRunId
            && (!store.liveRunRecords.isEmpty || !store.liveRunSubRecords.isEmpty)
        let shouldCollapseByDefault = hasHumanDeliverable && row.status != .running
        let isLogExpanded = !shouldCollapseByDefault || showAgentWorkLog

        return VStack(alignment: .leading, spacing: 10) {
            if let pending = store.stepCards?.pendingAgentChange {
                pendingAgentChangeLine(pending)
            }

            if shouldCollapseByDefault {
                Button {
                    withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                        showAgentWorkLog.toggle()
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: isLogExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                        Text("Agent work log")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink.opacity(0.85))
                        if let step = selectedStep {
                            Text("· \(step.label)\(step.agent.map { " · \($0.displayLabel)" } ?? "")")
                                .font(.system(size: 11.5))
                                .foregroundStyle(ToolrollPalette.muted)
                                .lineLimit(step.agent?.modelChange == nil ? 1 : nil)
                        }
                        if let runId = selectedRunId {
                            Text("Run #\(runId)")
                                .font(.system(size: 11))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        Spacer()
                        if let at = selectedStep?.at {
                            Text(formatStepTimestamp(at))
                                .font(.system(size: 10.5))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            if isLogExpanded {
                if store.isLoadingLiveRun && !hasStreamForSelectedRun {
                    HStack(spacing: 8) {
                        Text(selectedRunId.map { "Loading Run #\($0) activity…" } ?? "Loading agent activity…")
                            .font(.system(size: 12))
                            .foregroundStyle(ToolrollPalette.muted)
                        Spacer()
                    }
                    .padding(14)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                } else if hasStreamForSelectedRun {
                    liveStreamSection(
                        records: store.liveRunRecords,
                        step: selectedStep,
                        runId: selectedRunId
                    )
                    if showsOfflineDependencyHint(records: store.liveRunRecords) {
                        offlineDependencyFixCallout(row: row)
                    }
                } else {
                    emptyStepAgentCard(row: row, step: selectedStep, runId: selectedRunId)
                }
            }
        }
    }

    private func showsOfflineDependencyHint(records: [LiveAgentRecord]) -> Bool {
        let log = dependencyCache.value(records, live: false)
        let failure = store.stepCards?.failure.map { [$0.line, $0.suggestion ?? ""].joined(separator: " ").lowercased() } ?? ""
        func contains(_ text: String) -> Bool { failure.contains(text) || log.contains(text) }
        return contains("enotfound") || contains("registry.npmjs.org") || contains("eai_again")
            || ((contains("tsr") || contains("vite")) && contains("unavailable"))
    }

    private func offlineDependencyFixCallout(row: WorkRow) -> some View {
        let repoPath = row.project.flatMap { store.localFolderPath(for: $0) }
        let suggested = repoPath.flatMap { LocalWorkspaceDiscovery.suggestSetupCommand(forRepoPath: $0) } ?? "pnpm install --frozen-lockfile"
        let effectiveCmd = setupCommandDraft.isEmpty ? suggested : setupCommandDraft

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                Image(systemName: "questionmark")
                Text("Install packages before builds start?")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Spacer()
            }

            Text("This command runs before every future build in this project.")
                .font(.system(size: 12))
                .foregroundStyle(ToolrollPalette.muted)
                .fixedSize(horizontal: false, vertical: true)

            Text(effectiveCmd)
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(ToolrollPalette.ink)
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                .textSelection(.enabled)

            if showSetupDetails {
                VStack(alignment: .leading, spacing: 6) {
                    HairlineDivider()
                    Text("Setup command")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                    TextField("e.g. pnpm install --frozen-lockfile", text: Binding(
                        get: { setupCommandDraft.isEmpty ? suggested : setupCommandDraft },
                        set: { setupCommandDraft = $0 }
                    ))
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5, design: .monospaced))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
            }

            HStack(spacing: 8) {
                Button {
                    withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                        showSetupDetails.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: showSetupDetails ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                        Text("Approval details").font(.callout)
                    }
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                }
                .buttonStyle(.plain)
                .toolrollHoverSurface(cornerRadius: 5, isSelected: false)

                Spacer()

                Button("Switch model") {
                    modelPickerInitialRole = "build"
                    isModelPickerOpen = true
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))

                Button("Settings…") {
                    store.openProjectSettings(projectName: row.project)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))

                if let repoPath {
                    Button("Approve setup") {
                        triggerWorktreeSetupApproval(repoPath: repoPath, command: effectiveCmd)
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(approvingSetup || store.busyLabel != nil || effectiveCmd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .padding(14)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func triggerWorktreeSetupApproval(repoPath: String, command: String) {
        guard !approvingSetup, store.busyLabel == nil, let task = store.selectedTaskId else { return }
        let subject = CockpitApproval.setup(repoPath: repoPath, command: command), pressed = store.pressed
        let draft = setupCommandDraft
        approvingSetup = true
        Task {
            defer { approvingSetup = false }
            var password = ""
            if store.requireApprovalConfirmation {
                if store.isTouchIDEnabled {
                    password = await store.unlockPasswordWithTouchID(reason: "Approve package setup command") ?? ""
                }
                guard store.isCurrent(pressed), store.selectedTaskId == task, draft == setupCommandDraft else { return }
                if password.isEmpty {
                    stepUpPrompt = PasswordRequest(subject: subject, message: "Run \(command) before future builds in \(repoPath).", pressed: pressed)
                    return
                }
            }
            guard store.isCurrent(pressed), store.selectedTaskId == task, draft == setupCommandDraft else { return }
            let reply = await store.approveProjectWorktreeSetup(repoPath: repoPath, command: command, password: password, on: pressed)
            if store.selectedTaskId == task { stepUpPrompt = store.passwordRequest(subject, after: reply, on: pressed) }
        }
    }

    private func resolveSelectedAgentStep(in steps: [StepCard]) -> StepCard? {
        if let key = selectedAgentStepKey, let match = steps.first(where: { $0.key == key }) {
            return match
        }
        if let runId = store.selectedLiveRunId, let match = steps.first(where: { $0.runs.contains(runId) }) {
            return match
        }
        if let running = steps.first(where: { $0.displayTone == .running }) {
            return running
        }
        if let withRuns = steps.last(where: { !$0.runs.isEmpty }) {
            return withRuns
        }
        return steps.first
    }

    private func stepAgentName(_ agent: StepAgent) -> String {
        if let change = agent.modelChange { return change }
        let provider = AgentChatProvider(rawValue: agent.provider)
        guard let model = agent.model, !model.isEmpty else { return store.agentName(for: provider) }
        return store.directChatModelLabel(provider: provider, modelId: model)
    }

    private func assignedModelLabel(forStep label: String) -> String? {
        let lower = label.lowercased()
        let roleKey: String
        if lower.contains("plan") {
            roleKey = "plan"
        } else if lower.contains("build") {
            roleKey = "build"
        } else if lower.contains("review") || lower.contains("ready") {
            roleKey = "review"
        } else {
            return nil
        }
        return taskOrDefaultModel(forRole: roleKey)
    }

    private func emptyStepAgentCard(row: WorkRow, step: StepCard?, runId: Int?) -> some View {
        let agentName = step?.agent.map(stepAgentName) ?? step.flatMap { assignedModelLabel(forStep: $0.label) } ?? activeBuilderModelLabel
        let stageName = step?.label ?? "Agent"
        let hasRan = (runId != nil) || (step?.agent != nil)
        let summaryText: String = {
            if let s = step?.sentence, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return s
            }
            if store.approvalCard != nil && (step?.label.lowercased().contains("build") == true) {
                return "Waiting for your approval above before the builder agent starts."
            }
            if let headline = store.stepCards?.headline, !headline.isEmpty {
                return headline
            }
            if let detail = row.detail, !detail.isEmpty {
                return detail
            }
            if row.word.lowercased().contains("cancel") {
                return "This task was cancelled before this step recorded live agent output."
            }
            return "Queued — no live agent output recorded for this step yet."
        }()

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                StatusGlyph(tone: step.map(stepTone) ?? .unknown)
                if let agent = step?.agent { ProviderBrandGlyph(provider: agent.provider, size: 20) }
                Text(step?.key == "checks" ? stageName : hasRan ? "\(stageName) · \(agentName)" : "\(stageName) · Assigned to \(agentName)")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                if let runId {
                    Text("Run #\(runId)")
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
                if let cost = step?.costUsd, cost > 0 {
                    Text(String(format: "$%.2f", cost))
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                if let at = step?.at {
                    Text(formatStepTimestamp(at))
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }

            if let runId, runId == store.stepCards?.liveRun { waitingForActivity() }
            Text(verbatim: summaryText)
                .font(.callout)
                .foregroundStyle(ToolrollPalette.muted)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                if let diff = store.effectiveDiffResponse, !diff.files.isEmpty {
                    Button {
                        store.isInspectorVisible = true
                        store.inspectorTab = .diff
                    } label: {
                        HStack(spacing: 4) {
                            Text(store.isShowingLiveRunDiff ? "Live diff (\(diff.files.count) \(diff.files.count == 1 ? "file" : "files"))" : "Inspect diff (\(diff.files.count) \(diff.files.count == 1 ? "file" : "files"))")
                            Image(systemName: "arrow.right")
                                .font(.system(size: 9, weight: .semibold))
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }

                if let liveRunId = store.stepCards?.liveRun, liveRunId == runId || runId == nil {
                    liveRunControlButtons(runId: liveRunId)
                }

                if step?.label.lowercased().contains("plan") == true {
                    Button("View full plan ↗") {
                        store.openTaskArtifact()
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }

                Spacer()
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func activeAgentStatusBanner(row: WorkRow) -> some View {
        let cards = store.stepCards?.cards ?? []
        let activeOrLatestStep = cards.first(where: { $0.displayTone == .running })
            ?? cards.last(where: { $0.agent != nil })
        let activeAgentName = activeOrLatestStep?.agent?.displayLabel ?? activeBuilderModelLabel
        let activeStage = activeOrLatestStep?.label ?? "Agent"
        let isRunning = row.status == .running
        let plannerModel = taskOrDefaultModel(forRole: "plan")
        let builderModel = taskOrDefaultModel(forRole: "build")
        let reviewerModel = taskOrDefaultModel(forRole: "review")

        return VStack(alignment: .leading, spacing: 8) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    activeAgentIdentity(isRunning: isRunning, status: row.displayTone, stage: activeStage, agentName: activeAgentName, at: activeOrLatestStep?.at)
                    Spacer(minLength: 6)
                    roleAgentMenusRow(planner: plannerModel, builder: builderModel, reviewer: reviewerModel)
                }

                VStack(alignment: .leading, spacing: 7) {
                    activeAgentIdentity(isRunning: isRunning, status: row.displayTone, stage: activeStage, agentName: activeAgentName, at: activeOrLatestStep?.at)
                    ScrollView(.horizontal, showsIndicators: false) {
                        roleAgentMenusRow(planner: plannerModel, builder: builderModel, reviewer: reviewerModel)
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            if let pending = store.stepCards?.pendingAgentChange {
                pendingAgentChangeLine(pending)
            }
        }
    }

    private func pendingAgentChangeLine(_ pending: PendingAgentChange) -> some View {
        let step = pending.phase == "plan" ? "Planner" : "Builder"
        let model = "\(pending.provider) · \(pending.model)"
        let words = pending.problem.map { "\(step) didn't switch to \(model): \($0)" }
            ?? (pending.when == "restart" ? "Restarting: \(step) switches to \(model)." : "\(step) switches to \(model) when this run ends.")
        return HStack(spacing: 6) {
            Image(systemName: pending.problem == nil ? "clock.arrow.circlepath" : "exclamationmark.circle")
                .font(.system(size: 10.5))
            Text(words)
                .font(.system(size: 11.5))
                .lineLimit(2)
        }
        .foregroundStyle(pending.problem == nil ? ToolrollPalette.muted : ToolrollPalette.danger)
        .padding(.horizontal, 4)
    }

    private func activeAgentIdentity(isRunning: Bool, status: TaskStatusTone, stage: String, agentName: String, at: String?) -> some View {
        HStack(spacing: 7) {
            StatusGlyph(tone: isRunning ? .running : status)
            Text(isRunning ? "\(stage) · \(agentName)" : "Last run: \(stage) · \(agentName)")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(1)
            if let at {
                Text(formatStepTimestamp(at))
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
            }
        }
    }

    private func roleAgentMenusRow(planner: String?, builder: String?, reviewer: String?) -> some View {
        HStack(spacing: 5) {
            if let p = planner, !p.isEmpty {
                roleAgentMenu(prefix: "Plan", model: p, roleKey: "plan")
            }
            if let b = builder, !b.isEmpty {
                roleAgentMenu(prefix: "Build", model: b, roleKey: "build")
            }
            if let r = reviewer, !r.isEmpty {
                roleAgentMenu(prefix: "Review", model: r, roleKey: "review")
            }
        }
    }

    private func modelProvider(_ role: String) -> String? {
        store.stepCards?.models?.first { $0.phase == role }?.provider
            ?? store.modelsRead.roles.first { $0.key == role }?.providerID
    }

    private func roleAgentMenu(prefix: String, model: String, roleKey: String) -> some View {
        Button {
            modelPickerInitialRole = roleKey
            isModelPickerOpen = true
        } label: {
            HStack(spacing: 4) {
                Text(prefix).foregroundStyle(.secondary)
                if let provider = modelProvider(roleKey) { ProviderBrandGlyph(provider: provider, size: 20) }
                Text(model).lineLimit(1)
            }
            .font(.callout)
        }
        .buttonStyle(.plain)
        .help("Change \(prefix) model")
    }

    static func stopTakesEscape(liveOutput: Bool, inMenu: Bool, ownsEscape: Bool) -> Bool {
        !liveOutput && !inMenu && ownsEscape
    }

    @ViewBuilder
    private func liveRunControlButtons(runId: Int, inMenu: Bool = false) -> some View {
        let paused = store.isRunPaused(runId: runId)
        if store.stepCards?.liveRun == runId, let controls = store.stepCards?.liveControls {
            HStack(spacing: 6) {
                if controls.pause {
                    Button(paused ? "Resume" : "Pause") {
                        Task { [sender = store.sender] in await store.pauseOrResumeSelectedRun(from: sender) }
                    }
                }
                if controls.stopRun != nil {
                    let stop = Button(store.stepCards?.steer?.stopLabel ?? "Stop", role: .destructive) {
                        Task { [sender = store.sender] in await store.stopSelectedTask(from: sender) }
                    }
                    if Self.stopTakesEscape(liveOutput: liveOutput, inMenu: inMenu, ownsEscape: store.ownsEscape(store.primaryShelf)) && !store.primaryShelf.capturesEscape && (helperRun == nil || helperSelection == .folded) {
                        stop.keyboardShortcut(.cancelAction)
                    } else {
                        stop
                    }
                }
            }
            .buttonStyle(.bordered)
        }
    }

    @ViewBuilder
    private func waitingForActivity() -> some View {
        if let iso = store.stepCards?.liveProgress?.startedAt, let start = Self.date(iso) {
            Text("Started at \(start, style: .time)").font(.callout).foregroundStyle(.secondary)
        }
    }

    private func liveStreamSection(records: [LiveAgentRecord], step: StepCard?, runId: Int?) -> some View {
        let isRunning = (runId.map { store.stepCards?.liveRun == $0 && !store.endedLiveRuns.contains($0) } == true)
            || (runId == nil && store.selectedRow?.status == .running)
        let moving = isRunning && runId.map { !store.isRunPaused(runId: $0) } != false
        let timeline = timelineCache.value(records, live: isRunning)
        return VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 8) {
                if step != nil || runId != nil {
                    HStack(spacing: 7) {
                        StatusGlyph(tone: isRunning && runId.map { !store.isRunPaused(runId: $0) } == true ? .running : .unknown)
                        Text(step?.label ?? "Agent")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink)
                        if let agentLabel = step?.agent?.displayLabel {
                            Text("· \(agentLabel)")
                                .font(.system(size: 11))
                                .foregroundStyle(ToolrollPalette.muted)
                                .lineLimit(1)
                        }
                        if let step, step.runs.count > 1, let activeRun = runId {
                            let sortedRuns = step.runs.sorted(by: >)
                            let latestRun = sortedRuns.first ?? activeRun
                            Menu {
                                ForEach(sortedRuns, id: \.self) { candidateId in
                                    Button {
                                        selectedAgentStepKey = step.key
                                        Task { await store.selectLiveRun(candidateId) }
                                    } label: {
                                        HStack {
                                            Text("Attempt #\(candidateId)\(candidateId == latestRun ? " (latest)" : "")")
                                            if store.selectedLiveRunId == candidateId {
                                                Image(systemName: "checkmark")
                                            }
                                        }
                                    }
                                }
                            } label: {
                                HStack(spacing: 3) {
                                    Text("Run #\(activeRun)")
                                        .font(.system(size: 10.5))
                                    Image(systemName: "chevron.down")
                                        .font(.system(size: 7.5, weight: .semibold))
                                }
                                .foregroundStyle(ToolrollPalette.muted)
                            }
                            .menuStyle(.borderlessButton)
                            .menuIndicator(.hidden)
                            .fixedSize()
                        } else if let runId {
                            Text("Run #\(runId)")
                                .font(.system(size: 10.5))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        Spacer()
                        if helperRun == nil, isRunning, let activeLiveRunId = store.stepCards?.liveRun {
                            liveRunControlButtons(runId: activeLiveRunId)
                        }
                        if let cost = step?.costUsd, cost > 0 {
                            Text(String(format: "$%.2f", cost))
                                .font(.system(size: 10.5))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        if let at = step?.at {
                            Text(formatStepTimestamp(at))
                                .font(.system(size: 10.5))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                    }
                    HairlineDivider()
                        .padding(.bottom, 2)
                }

                let hasOutput = records.contains { $0.k == "step" || !$0.textLines.isEmpty || !$0.out.isEmpty }
                if hasOutput {
                    Picker("Run view", selection: $showingOutput) {
                        Text("Activity").tag(false)
                        Text("Output").tag(true)
                    }
                    .pickerStyle(.segmented).labelsHidden().fixedSize()
                }

                if timeline.items.isEmpty {
                    if isRunning {
                        Text(verbatim: store.stepCards?.liveProgress?.title ?? "Starting work")
                        waitingForActivity()
                    } else {
                        Text("No activity was recorded for this run.")
                    }
                } else if showingOutput && hasOutput {
                    AgentOutputView(records: records, isRunning: isRunning)
                        .id(runId)
                } else {
                    ForEach(Array(timeline.items.suffix(40))) { item in
                        switch item {
                        case .reviewNote(_, let author, let text):
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: author).font(.caption.weight(.semibold))
                                Text(verbatim: text).font(.body).textSelection(.enabled)
                            }
                            .accessibilityElement(children: .combine)
                        case .message(_, let text):
                            NativeMarkdownView(markdown: text, compact: true, bodyFontSize: 13)
                                .frame(maxWidth: .infinity, alignment: .leading)

                        case .step(_, let kind, let summary, let status, let outputPreview):
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 7) {
                                    liveStepStatusIcon(status, moving: moving)
                                    Text(kind)
                                        .font(.system(size: 10.5, weight: .semibold))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.inset(DesignTokens.Radius.card, by: 14), style: .continuous))
                                    Text(summary)
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.ink)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    Spacer(minLength: 0)
                                }
                                if !outputPreview.isEmpty {
                                    Text(outputPreview.joined(separator: " · "))
                                        .font(.system(size: 11))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                        .padding(.leading, 20)
                                }
                            }

                        case .hiddenSteps(_, let kind, let count, let failedCount, let runningCount):
                            let label = LiveActivityItem.hiddenStepLabel(
                                kind: kind,
                                count: count,
                                failedCount: failedCount,
                                runningCount: runningCount
                            )
                            let status: LiveStepStatus = failedCount > 0 ? .failed : (runningCount > 0 ? .running : .succeeded)
                            HStack(spacing: 6) {
                                Image(systemName: kind == "command" ? "terminal" : "wrench")
                                    .font(.system(size: 10, weight: .medium))
                                    .foregroundStyle(ToolrollPalette.muted)
                                Text(label)
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(ToolrollPalette.muted)
                                liveStepStatusIcon(status, moving: moving)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3.5)
                            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous))
                            .help("Shell command text is hidden by Toolroll's default project privacy setting so secrets aren't logged. Enable 'Show commands in the live view' in Settings → Project to view full commands on future runs.")

                        case .output(_, let ok, let lines):
                            HStack(spacing: 6) {
                                Text(ok ? "✓" : "✗")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(ok ? ToolrollPalette.muted : ToolrollPalette.danger)
                                Text(lines.joined(separator: " · "))
                                    .font(.system(size: 11))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .lineLimit(1)
                            }
                            .padding(.leading, 8)
                        }
                    }

                }
                if timeline.hasHiddenCommands {
                    HairlineDivider()
                        .padding(.top, 4)
                    HStack(spacing: 6) {
                        Image(systemName: "eye.slash")
                            .font(.system(size: 10))
                            .foregroundStyle(ToolrollPalette.secondary(0.8))
                        Text("Shell commands are hidden by project privacy")
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted)
                        Text("·")
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.secondary(0.6))
                        Button {
                            store.openProjectSettings(projectName: store.selectedRow?.project)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "slider.horizontal.3")
                                    .font(.system(size: 9.5, weight: .semibold))
                                Text("Show in Settings")
                            }
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(ToolrollPalette.ink.opacity(0.85))
                        }
                        .buttonStyle(.plain)
                        .help("Open Project Settings in-app to turn on 'Show commands in the live view' for future runs")
                        Spacer()
                    }
                    .padding(.top, 2)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
        }
    }

    @ViewBuilder
    private func liveStepStatusIcon(_ status: LiveStepStatus, moving: Bool) -> some View {
        switch status {
        case .running: StatusGlyph(tone: moving ? .running : .unknown)
        case .succeeded: StatusGlyph(tone: .finished)
        case .failed: StatusGlyph(tone: .failed)
        case .completed: StatusGlyph(tone: .unknown)
        }
    }

    private func runningTimeline(_ steps: StepCardsResponse, proxy: ScrollViewProxy) -> some View {
        let chain = steps.cards.filter(\.inChain)
        let paused = steps.held != nil || steps.liveRun.map { store.isRunPaused(runId: $0) } == true
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Stages").font(.headline)
                Spacer()
                modelsButton
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(chain.enumerated()), id: \.offset) { index, card in
                    let status = stepTone(card)
                    let checks = card.key == "checks" ? store.selectedRow?.checkSummary(steps: steps) : nil
                    let detail = checks != nil && (card.mark == "stuck" || card.sentence.isEmpty)
                        ? checks?.label ?? "" : card.sentence
                    Button { handlePipelineStepTap(card, proxy: proxy) } label: {
                        TimelineStep(paused && status == .running ? .neutral : status.workTone, last: index == chain.count - 1) {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 8) {
                                    Text(card.label).font(.body.weight(.semibold))
                                    if status == .running && paused {
                                        Text("Paused")
                                    } else if status != .running, let state = stepStateBadge(for: card) {
                                        Text(state).foregroundStyle(ToolrollPalette.muted)
                                    }
                                    Spacer(minLength: 0)
                                    if let at = card.at {
                                        Text(formatStepTimestamp(at)).font(.footnote.monospacedDigit())
                                            .foregroundStyle(ToolrollPalette.muted)
                                    }
                                }
                                if !detail.isEmpty && detail != card.label {
                                    Text(verbatim: detail).font(.callout)
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(stepTooltip(for: card))
                }
            }
        }
        .padding(16)
        .foregroundStyle(ToolrollPalette.ink)
        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSheet))
    }

    private func stepTone(_ card: StepCard) -> TaskStatusTone {
        if card.key == "checks", let row = store.selectedRow {
            if row.check != nil || store.stepCards?.check != nil || card.state == "done" {
                return row.checkSummary(steps: store.stepCards).tone
            }
        }
        return card.displayTone
    }

    private func stepStateBadge(for card: StepCard) -> String? {
        let raw = card.mark.trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.count >= 2 else { return nil }
        switch raw {
        case "done": return nil
        case "wait": return "Waiting"
        case "skipped": return "Skipped"
        case "todo": return "Queued"
        case "stuck": return "Blocked"
        case "live": return "Running"
        case "needs": return "Needs you"
        default: break
        }
        if raw.lowercased() == card.label.lowercased() { return nil }
        return raw.lowercased()
    }

    private func formatStepTimestamp(_ raw: String) -> String {
        let isoFrac = ISO8601DateFormatter()
        isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let isoBasic = ISO8601DateFormatter()
        isoBasic.formatOptions = [.withInternetDateTime]
        guard let date = isoFrac.date(from: raw) ?? isoBasic.date(from: raw) else {
            return raw
        }
        let fmt = DateFormatter()
        fmt.dateFormat = "MMM d, h:mm a"
        return fmt.string(from: date)
    }

    private var activeBuilderModelLabel: String {
        taskOrDefaultModel(forRole: "build") ?? store.modelsRead.roles.first?.selectedName ?? "Models"
    }

    private func taskOrDefaultModel(forRole role: String) -> String? {
        if let selection = store.stepCards?.models?.first(where: { $0.phase == role }) {
            return store.directChatModelLabel(provider: AgentChatProvider(rawValue: selection.provider), modelId: selection.model)
        }
        return store.modelsRead.roles.first(where: { $0.key == role })?.selectedName
    }

    private func steerDraftBinding(for taskId: String) -> Binding<String> {
        Binding(
            get: { store.chats.taskSteerDrafts[taskId]?.text ?? "" },
            set: {
                let empty = store.chats.taskSteerDrafts[taskId]?.isEmpty != false
                store.chats.taskSteerDrafts[taskId, default: ComposerDraft()].text = $0
                if empty || store.chats.taskSteerDrafts[taskId]?.isEmpty == true {
                    store.bindSteerDraft(taskId, to: store.steerAttempt)
                }
            }
        )
    }

    private func steerAttachments(for taskId: String) -> [ComposerAttachment] {
        store.chats.taskSteerDrafts[taskId]?.attachments ?? []
    }

    private func addSteerAttachments(_ incoming: [ComposerAttachment], for taskId: String, to chats: AccountChats) {
        appendUniqueAttachments(incoming, to: &chats.taskSteerDrafts[taskId, default: ComposerDraft()].attachments)
    }

    private func removeSteerAttachment(_ id: UUID, for taskId: String) {
        var list = store.chats.taskSteerDrafts[taskId]?.attachments ?? []
        list.removeAll { $0.id == id }
        store.chats.taskSteerDrafts[taskId, default: ComposerDraft()].attachments = list
    }

    private func taskFollowUpComposerBar(row: WorkRow) -> some View {
        let review = store.taskAttention(row).review
        let sendsRevision = review != nil && !followUpToLead
        let trimmed = followUpText.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSend = !trimmed.isEmpty && store.busyLabel == nil && (!sendsRevision || FeedbackNote(trimmed).canSend)
        let placeholder = sendsRevision
            ? "Reply to request changes or tell the task what to do next…"
            : "Message Lead about this task, delegate a subagent, or ask a question…"

        let submit: () -> Void = {
            guard canSend else { return }
            if sendsRevision {
                let prior = store.chats.taskSendBackNotes[row.id] ?? ""
                store.chats.taskSendBackNotes[row.id] = [prior, trimmed].filter { !$0.isEmpty }.joined(separator: "\n\n")
                followUpText = ""
                sendBackOpen = true
            } else {
                let message = trimmed
                store.askTaskLead(row, quote: message)
                store.submitLeadDraft(store.leadTabDraft, text: "About \(row.title) (/t/\(row.id)) — \(message)", project: row.project, setup: nil)
                followUpText = ""
            }
        }

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .bottom, spacing: 8) {
                TextField(placeholder, text: $followUpText, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(DesignTokens.typeBody)
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1...5)
                    .focused($followUpFocused)
                    .frame(minWidth: 120, minHeight: 24)
                    .padding(.vertical, 2)
                    .onSubmit(submit)

                if review != nil {
                    Button {
                        followUpToLead.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: sendsRevision ? "pencil" : "sparkles")
                                .font(.system(size: 10, weight: .semibold))
                            Text(sendsRevision ? "Revise" : "Ask Lead")
                                .font(.system(size: 11, weight: .medium))
                        }
                        .foregroundStyle(ToolrollPalette.ink)
                        .padding(.horizontal, 8)
                        .frame(height: 24)
                        .background(ToolrollPalette.raised, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .help(sendsRevision ? "Review feedback before sending back (click to switch to Lead)" : "Sends your reply to Lead (click to switch to task revision)")
                }

                Button(action: submit) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 12, weight: .bold))
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .accessibilityLabel(sendsRevision ? "Review feedback" : "Ask Lead")
                .disabled(!canSend)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.composer, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.Radius.composer, style: .continuous)
                .strokeBorder(ToolrollPalette.line.opacity(0.65), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.18), radius: 10, y: 3)
        .pageColumn()
        .padding(.bottom, 10)
    }

    private func composerBar(taskId: String) -> some View {
        let taskAttachments = steerAttachments(for: taskId)
        let draft = store.chats.taskSteerDrafts[taskId] ?? ComposerDraft()
        let attempt = store.steerAttempt
        let agent = store.taskChat.chat.agent
        let placeholder = store.taskChat.loaded ? "Message " + (agent?.name ?? "agent") : "Steer task, paste screenshot, or leave a note…"
        let moved = attempt != nil && !draft.isEmpty && store.chats.taskSteerRuns[taskId] != attempt
        let canSubmit = store.canSubmitSteer(taskId, expectedRun: attempt)
        let submit: () -> Void = {
            guard canSubmit else { return }
            store.submitSteerDraft(taskId: taskId, expectedRun: attempt)
        }
        return VStack(alignment: .leading, spacing: 8) {
            if moved, let run = attempt {
                Text(store.chats.restoredSteer.contains(taskId) ? "This saved draft isn’t linked to this attempt." : "This draft was for another attempt.")
                Button("Use draft for this attempt") {
                    store.useSteerDraft(taskId, for: run)
                }.disabled(draft.isSending)
            }
            if let problem = draft.problem {
                Text(verbatim: problem)
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            if !taskAttachments.isEmpty {
                ComposerAttachmentStrip(attachments: taskAttachments) { removedId in
                    removeSteerAttachment(removedId, for: taskId)
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                ComposerAttachMenuButton(
                    demoMode: store.activeProfile.isDemo,
                    compact: true,
                    onAddAttachments: { incoming in
                        addSteerAttachments(incoming, for: taskId, to: store.chats)
                    },
                    onNoClipboardImage: {
                        store.notice = WorkbenchNotice(kind: .info, message: "No image found on the clipboard — copy a screenshot (⌘⌃⇧4) or image first.")
                    }
                )

                TextField(placeholder, text: steerDraftBinding(for: taskId), axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(DesignTokens.typeBody)
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1...5)
                    .focused($steerFocused)
                    .draftHistory(store: store, thread: "task:" + taskId, focused: steerFocused, draft: Binding(
                        get: { store.chats.taskSteerDrafts[taskId] ?? ComposerDraft() },
                        set: { store.chats.taskSteerDrafts[taskId] = $0 }
                    ))
                    .frame(minWidth: 110, minHeight: 24)
                    .padding(.vertical, 2)
                    .onSubmit(submit)

                Button {
                    isModelPickerOpen.toggle()
                } label: {
                    HStack(spacing: 4) {
                        if let provider = agent?.provider ?? modelProvider("build"), ProviderBrandGlyph.image(for: provider) != nil { ProviderBrandGlyph(provider: provider, size: 20) }
                        Text(agent?.model ?? activeBuilderModelLabel)
                            .font(.system(size: 11, weight: .medium))
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 7.5, weight: .semibold))
                    }
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.horizontal, 8)
                    .frame(height: 24)
                    .frame(maxWidth: 155)
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .contentShape(Capsule())
                .fixedSize()
                .popover(isPresented: $isModelPickerOpen, attachmentAnchor: .rect(.bounds), arrowEdge: .bottom) {
                    ModelPickerPopover(store: store, initialRoleKey: modelPickerInitialRole, taskId: taskId, onDismiss: { isModelPickerOpen = false })
                }

                Button(action: submit) {
                    if draft.isSending {
                        ProgressView().controlSize(.small)
                    } else if draft.problem != nil {
                        Text("Retry").fixedSize()
                    } else {
                        Image(systemName: "arrow.up")
                    }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .accessibilityLabel(draft.problem == nil ? "Send note" : "Retry")
                .disabled(!canSubmit)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.composer, style: .continuous))
        .overlay {
            if isComposerDropTargeted {
                RoundedRectangle(cornerRadius: DesignTokens.Radius.composer, style: .continuous)
                    .strokeBorder(ToolrollPalette.live, style: StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
            }
        }
        .onChange(of: draft.isEmpty) { _, _ in store.bindSteerDraft(taskId, to: attempt) }
        .onComposerPaste(isActive: !store.activeProfile.isDemo && steerFocused) { incoming in
            addSteerAttachments(incoming, for: taskId, to: store.chats)
        }
        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isComposerDropTargeted) { providers in
            let chats = store.chats
            return ComposerDropHelper.handleDrop(providers: providers) { incoming in
                addSteerAttachments(incoming, for: taskId, to: chats)
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("task.composer")
        .padding(.top, 6)
        .padding(.bottom, 12)
        .pageColumn()
    }

    private var emptyState: some View {
        ContentUnavailableView {
            Label("No task selected", systemImage: "checklist")
        } actions: {
            Button("New task") { store.isNewTaskSheetOpen = true }
        }
    }
}

private struct TaskEvidenceThumb: View {
    @Bindable var store: WorkbenchStore
    let caption: String
    let urlPath: String
    let onTap: () -> Void

    @State private var loadFailed: Bool = false
    @State private var reloadTick: Int = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if let data = store.taskEvidenceImages[urlPath], let nsImage = NSImage(data: data) {
                Button(action: onTap) {
                    Image(nsImage: nsImage)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: 210, height: 126)
                        .clipped()
                        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(caption.isEmpty ? "Open screenshot" : "Open screenshot, " + caption)
            } else if loadFailed {
                VStack(spacing: 6) {
                    Image(systemName: "photo")
                        .font(.system(size: 18))
                        .foregroundStyle(ToolrollPalette.muted)
                        .accessibilityHidden(true)
                    Text("Couldn't load screenshot")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                    Button("Retry") {
                        loadFailed = false
                        reloadTick &+= 1
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                .frame(width: 210, height: 126)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            } else {
                ZStack {
                    ToolrollPalette.raised
                    ProgressView().controlSize(.small)
                }
                .frame(width: 210, height: 126)
                .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            }

            if !caption.isEmpty {
                Text(caption)
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(width: 210, alignment: .leading)
            }
        }
        .task(id: [store.pageSessionID.uuidString, urlPath, String(reloadTick)]) {
            loadFailed = false
            let fetched = await store.loadTaskEvidenceImage(urlPath: urlPath)
            guard !Task.isCancelled else { return }
            loadFailed = fetched == nil
        }
    }
}

private struct TaskEvidenceLightbox: View {
    @Bindable var store: WorkbenchStore
    let caption: String
    let urlPath: String
    @Environment(\.dismiss) private var dismiss
    @State private var loadFailed: Bool = false
    @State private var reloadTick: Int = 0

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text(caption.isEmpty ? "Screenshot" : caption)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                Spacer()
                Button("Close") { dismiss() }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(ToolrollPalette.raised)

            HairlineDivider()

            ZStack {
                ToolrollPalette.ground
                if let data = store.taskEvidenceImages[urlPath], let nsImage = NSImage(data: data) {
                    Image(nsImage: nsImage)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .padding(16)
                } else if loadFailed {
                    ContentUnavailableView {
                        Label("Couldn't load screenshot", systemImage: "photo")
                    } actions: {
                        Button("Retry") {
                            loadFailed = false
                            reloadTick &+= 1
                        }
                    }
                } else {
                    ProgressView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(minWidth: 720, idealWidth: 880, minHeight: 500, idealHeight: 620)
        .background(ToolrollPalette.ground)
        .task(id: [store.pageSessionID.uuidString, urlPath, String(reloadTick)]) {
            loadFailed = false
            let fetched = await store.loadTaskEvidenceImage(urlPath: urlPath)
            guard !Task.isCancelled else { return }
            loadFailed = fetched == nil
        }
    }
}

private extension View {
    func reviewSurface() -> some View {
        frame(maxWidth: .infinity, alignment: .leading)
            .padding(DesignTokens.spaceMd)
            .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
            .padding(.horizontal, -DesignTokens.spaceMd)
    }
}

private struct OverviewActionFlowLayout: Layout {
    let spacing: CGFloat

    init(spacing: CGFloat = 8) {
        self.spacing = spacing
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var lineHeight: CGFloat = 0
        var totalWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > 0 && currentX + size.width > maxWidth {
                currentX = 0
                currentY += lineHeight + spacing
                lineHeight = 0
            }
            currentX += size.width + spacing
            totalWidth = max(totalWidth, currentX - spacing)
            lineHeight = max(lineHeight, size.height)
        }

        return CGSize(width: totalWidth, height: currentY + lineHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var currentX = bounds.minX
        var currentY = bounds.minY
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > bounds.minX && currentX + size.width > bounds.maxX {
                currentX = bounds.minX
                currentY += lineHeight + spacing
                lineHeight = 0
            }
            subview.place(at: CGPoint(x: currentX, y: currentY), proposal: ProposedViewSize(size))
            currentX += size.width + spacing
            lineHeight = max(lineHeight, size.height)
        }
    }
}

struct AgentOutputView: View {
    let records: [LiveAgentRecord]
    let isRunning: Bool
    @State private var atEnd = true

    static func transcript(_ records: [LiveAgentRecord]) -> String {
        let limit = 128 * 1024
        var remaining = limit
        var chunks: [String] = []
        for record in records.reversed() {
            let lines: [String]
            switch record.k {
            case "step":
                let action = [record.target, record.detail, record.desc].compactMap { $0 }.first { !$0.isEmpty }
                lines = [action.map { record.kind == "command" ? "$ " + $0 : $0 } ?? "Command hidden"]
            case "done":
                lines = record.out + (record.ok == false ? ["Command failed"] : [])
            case "progress", "reviewer":
                let prefix = record.k == "progress" ? "Toolroll › " : "Reviewer › "
                lines = record.textLines.map { prefix + $0 }
            case "say": lines = record.textLines
            case "end", "over": lines = [record.ok == false ? "Run failed" : "Run ended"]
            case "skip", "skipped": lines = [record.detail ?? "Earlier output skipped"]
            default: continue
            }
            for line in lines.reversed() {
                let text = line.unicodeScalars.suffix(remaining).filter {
                    $0 == "\n" || $0 == "\t" || !CharacterSet.controlCharacters.contains($0)
                }
                chunks.append(String(text))
                remaining -= text.count + 1
                if remaining <= 0 { break }
            }
            if remaining <= 0 { break }
        }
        if remaining <= 0 || records.count >= 2000 { chunks.append("Earlier output omitted") }
        return chunks.reversed().joined(separator: "\n")
    }

    var body: some View {
        let text = Self.transcript(records)
        VStack(alignment: .leading, spacing: 6) {
            Label("Read only", systemImage: "eye").font(.callout).foregroundStyle(.secondary)
            ScrollViewReader { proxy in
                GeometryReader { area in
                    ScrollView([.horizontal, .vertical]) {
                        VStack(alignment: .leading, spacing: 0) {
                            Text(verbatim: text.isEmpty ? (isRunning ? "Waiting for output…" : "No output recorded") : text)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.terminal.terminalForeground)
                                .textSelection(.enabled)
                                .padding(12)
                                .frame(minWidth: area.size.width, minHeight: area.size.height, alignment: .topLeading)
                            Color.clear
                                .frame(height: 1)
                                .onGeometryChange(for: Bool.self) { anchor in
                                    guard let viewport = anchor.bounds(of: .scrollView) else { return false }
                                    return viewport.maxY >= 0 && viewport.minY <= 1
                                } action: { atEnd = $0 }
                                .id("agent-output")
                        }
                    }
                    .onChange(of: text, initial: true) { _, _ in
                        if isRunning && atEnd { proxy.scrollTo("agent-output", anchor: .bottomLeading) }
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: 180, maxHeight: 360, alignment: .topLeading)
            .background(ToolrollPalette.terminal.terminalBackground)
        }
    }
}

private struct TaskProposalReader: View {
    let store: WorkbenchStore
    let task: String
    let reads: Int
    @Binding var cards: [LeadChatCard]

    var body: some View {
        Color.clear
            .onChange(of: task) { cards = [] }
            .onChange(of: store.accountMark) { cards = [] }
            .task(id: [task, "\(reads)", "\(store.workRowsResponse.needsCount)", "\(store.leadChat.busy)"]) {
                guard let client = store.client, store.isLocalSession, !store.activeProfile.isDemo,
                      let next = try? await client.taskWorkflowCards(task),
                      store.client === client, !Task.isCancelled else { return }
                cards = next
            }
    }
}
