import AppKit
import SwiftUI
import ToolrollCore
import struct ToolrollRoadmapUI.ResultProofLine
import struct ToolrollShared.LinkedWords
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

public struct TaskCockpitView: View {
    @Bindable var store: WorkbenchStore
    @State private var isComposerDropTargeted: Bool = false
    @FocusState private var steerFocused: Bool
    @State private var pages = CanvasPageSession()
    @Namespace private var pageTransition
    @State private var approvalAddNote: String = ""
    @State private var sendBackOpen: Bool = false
    @State private var sendBackNote: String = ""
    @State private var expandedSubagentIds: Set<Int> = []
    @State private var isModelPickerOpen: Bool = false
    @State private var modelPickerInitialRole: String = "build"
    @State private var copiedBranch: Bool = false
    @State private var showFullApprovalChecks: Bool = false
    @State private var showApprovalDetails: Bool = false
    @State private var showReviewDetails: Bool = false
    @State private var showFailureDetails: Bool = false
    @State private var showSetupDetails: Bool = false
    @State private var expandedCheckIds: Set<String> = []
    @State private var highlightedSection: String? = nil
    @State private var selectedAgentStepKey: String? = nil
    @State private var setupCommandDraft: String = ""
    @State private var showingOutput = false
    @State private var showAgentWorkLog: Bool = false
    @State private var followUpDrafts: [[String]: ComposerDraft] = [:]
    @State private var selectedEvidenceShot: TaskEvidenceShotPreview? = nil
    @State private var confirmIrreversible: CockpitIrreversibleConfirmation? = nil
    @State private var questionNote = ""
    @State private var acceptedAnswer: AcceptedAnswer?
    @State private var stepUpPrompt: PasswordRequest<CockpitApproval>? = nil

    public init(store: WorkbenchStore) {
        self.store = store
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
                            withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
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
                                  hasComposer: store.stepCards?.movedToRoadmap == nil && store.selectedRow?.movedToRoadmap == nil,
                                  minWidth: store.taskViewMode == .split ? 641 : 380))
        .modifier(VisibleThread(store: store, opening: store.taskViewMode == .terminal || pages.open ? nil : store.taskOpening))
        .onChange(of: store.selectedTaskId) { _, _ in
            approvalAddNote = ""
            sendBackOpen = false
            sendBackNote = ""
            showFullApprovalChecks = false
            expandedSubagentIds = []
            showApprovalDetails = false
            showReviewDetails = false
            showFailureDetails = false
            showSetupDetails = false
            expandedCheckIds.removeAll()
            selectedAgentStepKey = nil
            showAgentWorkLog = false
            showingOutput = false
            followUpDrafts.removeAll()
            selectedEvidenceShot = nil
            confirmIrreversible = nil
            stepUpPrompt = nil
            questionNote = ""
            acceptedAnswer = nil
        }
        .onChange(of: store.composerFocusTick) { _, _ in
            steerFocused = true
        }
        .onChange(of: store.pendingSendBackPrefill) { _, prefill in
            guard let prefill else { return }
            if store.stepCards?.review != nil {
                if !prefill.isEmpty {
                    sendBackNote = prefill
                }
                sendBackOpen = true
            }
            store.pendingSendBackPrefill = nil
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
            .dismissSheetOnOutsideClick()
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

    private func taskActivityPane(_ row: WorkRow) -> some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                if (row.check != nil || store.stepCards?.check != nil) &&
                    store.stepCards?.review == nil && store.taskResult?.handoff == nil {
                    let checks = row.checkSummary(steps: store.stepCards)
                    StatusChip(tone: checks.tone, label: checks.label).padding(8)
                }
                if row.status != .running, question(of: row) == nil, let cards = store.stepCards?.cards, !cards.isEmpty {
                    pipelineStepperBar(cards: cards, proxy: proxy)
                    HairlineDivider()
                }

                if let waits = waitsFor(row) {
                    WaitsForText(waits) { store.open(.task($0)) }
                        .font(.callout).foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: 816, alignment: .leading)
                        .padding(.horizontal, 22).padding(.vertical, 10)
                        .frame(maxWidth: .infinity)
                }
                if let overlap = store.stepCards?.fileOverlap ?? row.fileOverlap {
                    Text(verbatim: overlap).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                if let overview = store.taskOverview,
                   overview.taskId == row.id,
                   question(of: row) == nil,
                   let nowDoing = overview.nowDoing {
                    livingNowDoingStrip(nowDoing, line: overview.now?.text)
                    HairlineDivider()
                }

                ShelfThreadScroll(proxy) {
                    VStack(alignment: .leading, spacing: 18) {
                        if let moved = movedInfo(for: row) {
                            movedToRoadmapBanner(moved)
                                .id("moved-to-roadmap-card")
                        }

                        if let question = question(of: row) {
                            questionCard(row: row, question: question)
                                .id("question-card")
                        } else if let acceptedAnswer {
                            answerReceipt(acceptedAnswer)
                        }

                        if pages.scope == .task(row.id) {
                            CanvasPageCards(store: store, pages: pages, namespace: pageTransition,
                                            hasComposer: store.stepCards?.movedToRoadmap == nil && row.movedToRoadmap == nil)
                        }

                        if let overview = store.taskOverview,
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
                                .id("review-card")
                        } else if let result = store.taskResult,
                                  result.handoff != nil || !result.screenshots.isEmpty {
                            codeResultSection(row: row, result: result)
                                .id("review-card")
                        } else if let review = store.stepCards?.review {
                            resultReviewCard(row: row, review: review)
                                .id("review-card")
                        }
                        if store.stepCards == nil && (row.group == "review" || row.need?.ask == "review") {
                            ReloadResultButton(store: store, task: row.id)
                        }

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
                                    TaskRecoveryButton(request) { edited in
                                        Task { [sender = store.sender] in await store.recoverTask(edited, from: sender) }
                                    }
                                    .id(request)
                                    .disabled(store.busyLabel != nil)
                                }
                            }
                        } else if store.stepCards?.retry != nil && store.stepCards?.failure == nil {
                            Button("Retry build") {
                                Task { [sender = store.sender] in await store.retrySelectedTask(from: sender) }
                            }
                            .buttonStyle(KitButtonStyle(.primary, compact: true))
                            .disabled(store.busyLabel != nil)
                            .accessibilityIdentifier("task.retry")
                        } else if let card = store.approvalCard {
                            inAppApprovalCard(row: row, card: card)
                                .id("approval-card")
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .strokeBorder(
                                            highlightedSection == "approval-card" ? ToolrollPalette.tint.opacity(0.55) : Color.clear,
                                            lineWidth: 1.5
                                        )
                                        .animation(.easeInOut(duration: 0.25), value: highlightedSection)
                                )
                        } else if movedInfo(for: row) == nil,
                                  row.status == .needs,
                                  question(of: row) == nil,
                                  store.stepCards?.review == nil, row.group != "review", row.need?.ask != "review",
                                  store.taskResult?.report == nil,
                                  store.stepCards?.held == nil, store.stepCards?.planStopped == nil {
                            fallbackApprovalCard(taskId: row.id, summary: row.ask ?? row.need?.ask ?? "Approval waiting on this task.")
                                .id("approval-card")
                        }

                        if let stopped = store.stepCards?.planStopped {
                            planStoppedCard(stopped)
                                .id("recovery-card")
                        } else if let failure = store.stepCards?.failure {
                            failureCard(failure)
                                .id("recovery-card")
                        }

                        if let held = store.stepCards?.held {
                            heldBanner(held)
                        }

                        if row.status == .running, let steps = store.stepCards, steps.task.id == row.id {
                            runningTimeline(steps, proxy: proxy)
                        }

                        multiAgentActivitySection(row: row)
                            .id("agent-activity")

                        if let cands = store.candidatesResponse?.candidates, !cands.isEmpty {
                            candidatesSection(taskId: row.id, candidates: cands)
                                .id("candidates-card")
                        }
                    }
                    .padding(.horizontal, 22)
                    .padding(.top, 18)
                    .padding(.bottom, 22)
                    .frame(maxWidth: 860, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                if store.stepCards?.movedToRoadmap == nil && row.movedToRoadmap == nil {
                    MacLiveShelf(store: store).equatable().padding(.horizontal, 16)
                    composerBar(taskId: row.id)
                }
            }
        }
        .shelfPane(store, store.primaryShelf, focused: steerFocused)
    }

    private func approve(_ subject: CockpitApproval, password: String, on pressed: Pressed) async -> String? {
        switch subject {
        case .plan(let plan):
            return await submitPlan(plan, password: password)
        case .setup(let repoPath, let command):
            return await store.approveProjectWorktreeSetup(repoPath: repoPath, command: command, password: password, on: pressed).problem
        }
    }

    private func unifiedTaskBar(_ row: WorkRow) -> some View {
        let branch = store.activeWorktreeBranch(for: row)
        let siblings = store.siblingActiveTasks(for: row)
        let hostBadge = HostBadgePolicy.nonDefaultHost(host: row.host, defaultHost: store.defaultHostName)

        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                ThreadBreadcrumbView(project: row.project, title: row.title, host: hostBadge)
                Spacer(minLength: 8)
                taskModePicker
                branchCopyPill(branch: branch, maxWidth: 160)
                if !siblings.isEmpty { parallelWorktreesMenu(row: row, siblings: siblings) }
                if store.isTeamWorkspace { teamOwnerMenu(row: row) }
                if let busy = store.busyLabel { busyPill(busy) }
                ToolrollGlassGroup(spacing: 6) {
                    previewCanvasButton(row: row, compactIconOnly: false)
                    if store.stepCards?.movedToRoadmap == nil && row.movedToRoadmap == nil {
                        forkTaskButton
                    }
                    overflowTaskMenu(row: row, branch: branch)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 9)

            HStack(spacing: 8) {
                ThreadBreadcrumbView(project: row.project, title: row.title, host: hostBadge)
                Spacer(minLength: 8)
                taskModePicker
                if let busy = store.busyLabel { busyPill(busy) }
                ToolrollGlassGroup(spacing: 6) {
                    previewCanvasButton(row: row, compactIconOnly: false)
                    overflowTaskMenu(row: row, branch: branch)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)

            HStack(spacing: 6) {
                ThreadBreadcrumbView(project: row.project, title: row.title, host: hostBadge)
                Spacer(minLength: 6)
                taskModePicker
                ToolrollGlassGroup(spacing: 6) {
                    previewCanvasButton(row: row, compactIconOnly: true)
                    overflowTaskMenu(row: row, branch: branch)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
        }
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
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .toolrollGlassCapsule(interactive: true)
        .help("Isolated worktree branch (\(branch)) — click to copy")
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
            Button("Fork Another Parallel Approach…") {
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
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .toolrollGlassCapsule(interactive: true)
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
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .toolrollGlassCapsule(interactive: true)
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
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .toolrollGlassCapsule(interactive: true)
        .fixedSize()
        .help("Open this project's visual Canvas (⌘3)")
    }

    private var forkTaskButton: some View {
        Button {
            store.isForkSheetOpen = true
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 10.5))
                Text("Fork")
                    .font(.system(size: 11.5, weight: .medium))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, 10)
            .frame(height: 26)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .toolrollGlassCapsule(interactive: true)
        .fixedSize()
        .help("Fork into a parallel worktree (⌘⇧F)")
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
            Button("Copy Worktree Branch (\(branch))") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(branch, forType: .string)
            }
            if !isMoved {
                Button("Fork Approach into Parallel Worktree…") {
                    store.isForkSheetOpen = true
                }
            }
            Button("Open Task Plan in Artifact Window (⌘4)") {
                store.openTaskArtifact()
            }
            if !isMoved {
                Button("Open Terminal (⌘T)") {
                    store.setTaskViewMode(.terminal)
                }
                Button("Open in terminal drawer") {
                    store.showTaskDrawer(row.id)
                }
                Divider()
                if store.stepCards?.recovery == nil, store.stepCards?.planStopped?.again != nil || store.stepCards?.plan != nil {
                    Button("Plan Again") {
                        Task { [sender = store.sender] in await store.planAgainSelectedTask(from: sender) }
                    }
                    .accessibilityIdentifier("task.requestPlan")
                }
                if store.stepCards?.retry != nil {
                    Button("Retry Build") {
                        Task { [sender = store.sender] in await store.retrySelectedTask(from: sender) }
                    }
                }
                if let liveRunId = store.stepCards?.liveRun {
                    let paused = store.isRunPaused(runId: liveRunId)
                    Button(paused ? "Resume Active Run" : "Pause Active Run") {
                        Task { [sender = store.sender] in await store.pauseOrResumeSelectedRun(from: sender) }
                    }
                    Button("Stop Active Run") {
                        Task { [sender = store.sender] in await store.stopSelectedTask(from: sender) }
                    }
                }
                Button(store.stepCards?.held != nil ? "Resume Task" : "Pause / Hold Task") {
                    Task { [sender = store.sender] in await store.holdOrResumeSelectedTask(from: sender) }
                }
                Divider()
                Button("Cancel Task", role: .destructive) {
                    Task { [sender = store.sender] in await store.cancelSelectedTask(from: sender) }
                }
            }
            Divider()
            Button("Open in Browser ↗") {
                store.openTaskInBrowser(taskId: row.id)
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .frame(width: 26, height: 26)
        .contentShape(Circle())
        .toolrollGlassCapsule(interactive: true)
        .fixedSize()
        .help("More Task Actions")
        .accessibilityIdentifier("task.more")
    }

    private func inPlaceNoticeBar(_ notice: WorkbenchNotice) -> some View {
        HStack(spacing: 8) {
            Image(systemName: notice.kind == .refusal ? "xmark.circle.fill" : "info.circle")
            Text(notice.message)
                .font(.system(size: 12))
                .foregroundStyle(notice.kind == .refusal ? ToolrollPalette.danger : ToolrollPalette.ink)
                .textSelection(.enabled)
            NoticeActionButton(store: store, notice: notice)
            Spacer()
            Button {
                store.notice = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 8)
        .workspaceStrip(notice.kind == .refusal ? ToolrollPalette.danger.opacity(0.06) : ToolrollPalette.raised)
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
                    Text(verbatim: primaryLabel)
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
        .padding(.horizontal, 20)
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
                Text(verbatim: line).textSelection(.enabled)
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

    private var approvalStatusLabel: some View {
        HStack(spacing: 6) {
            StatusGlyph(tone: .needs)
            Text("Needs approval")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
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
    private func acceptButton(_ row: WorkRow, label: String = "Accept result", blocked: Bool = false) -> some View {
        if let shown = store.shownResult(for: row.id) {
            ResultAcceptanceButton(store: store, shown: shown, label: label)
                .disabled(blocked)
        } else {
            ReloadResultButton(store: store, task: row.id)
        }
    }

    private func submitPlan(_ pressed: ShownPlan, password: String? = nil) async -> String? {
        let note = approvalAddNote
        let reply = await store.requestApprovalFromCard(pressed, note: note, password: password)
        guard store.selectedTaskId == pressed.root else { return nil }
        if reply.noteSent && approvalAddNote == note { approvalAddNote = "" }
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
        let digest = ApprovalPlanDigest.parse(from: card.terms)
        let visibleChecks = showFullApprovalChecks ? digest.checks : Array(digest.checks.prefix(5))
        let hiddenCheckCount = max(0, digest.checks.count - 5)
        let elevatedLine = digest.elevatedScopeLine
        let linkedPin = store.linkedCanvasPins(forTaskId: row.id, projectName: row.project).first
        let pinnedPreviewImage = resolvePinnedPreviewImage(pin: linkedPin, projectName: row.project)
        let modelLabel = taskOrDefaultModel(forRole: "build")

        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                approvalStatusLabel
                cardHeaderMeta(project: row.project, model: modelLabel)
                Spacer(minLength: 6)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(row.title)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)

                if let goal = digest.plainGoal, goal.lowercased() != row.title.lowercased() {
                    Text(goal)
                        .font(.system(size: 13))
                        .foregroundStyle(ToolrollPalette.ink.opacity(0.86))
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            HStack(alignment: .top, spacing: 14) {
                if let pin = linkedPin, let previewImage = pinnedPreviewImage {
                    PinnedScreenPreviewCard(
                        routeLabel: pin.isAppPin ? pin.artboardRoute : pin.artboardPath,
                        image: previewImage,
                        pinXFrac: pin.xFrac,
                        pinYFrac: pin.yFrac
                    ) {
                        store.openCanvas(for: row.project)
                    }
                    .frame(width: 210)
                }

                VStack(alignment: .leading, spacing: 6) {
                    if !digest.addedFiles.isEmpty || !digest.removedFiles.isEmpty {
                        ForEach(digest.addedFiles.prefix(4), id: \.self) { file in
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text("•")
                                    .foregroundStyle(ToolrollPalette.success)
                                Text("Update \(file)")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(ToolrollPalette.ink.opacity(0.9))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                        ForEach(digest.removedFiles.prefix(2), id: \.self) { file in
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text("•")
                                    .foregroundStyle(ToolrollPalette.danger)
                                Text("Remove \(file)")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(ToolrollPalette.ink.opacity(0.9))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                    } else if let fallbackChanged = digest.changedFallback.map(ApprovalPlanDigest.cleanFaceText), !fallbackChanged.isEmpty {
                        Text(fallbackChanged)
                            .font(.system(size: 12.5))
                            .foregroundStyle(ToolrollPalette.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if !visibleChecks.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(visibleChecks) { item in
                                let isRowExpanded = expandedCheckIds.contains(item.id)
                                Button {
                                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                                        if isRowExpanded {
                                            expandedCheckIds.remove(item.id)
                                        } else {
                                            expandedCheckIds.insert(item.id)
                                        }
                                    }
                                } label: {
                                    HStack(alignment: .top, spacing: 7) {
                                        Text("•")
                                            .font(.system(size: 12, weight: .semibold))
                                            .foregroundStyle(ToolrollPalette.muted)
                                        Text(item.text)
                                            .font(.system(size: 12.5))
                                            .foregroundStyle(ToolrollPalette.ink.opacity(0.9))
                                            .lineLimit(isRowExpanded ? nil : 2)
                                            .multilineTextAlignment(.leading)
                                            .fixedSize(horizontal: false, vertical: true)
                                        Spacer(minLength: 4)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }

                            if hiddenCheckCount > 0 {
                                Button {
                                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                                        showFullApprovalChecks.toggle()
                                    }
                                } label: {
                                    Text(showFullApprovalChecks ? "Show fewer" : "+\(hiddenCheckCount) more")
                                        .font(.system(size: 11))
                                        .foregroundStyle(ToolrollPalette.muted)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            ForEach(digest.extraTerms) { term in
                approvalDetailRow(term.label, term.words)
            }

            HStack(spacing: 10) {
                if let elevatedLine {
                    HStack(spacing: 5) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.tint)
                        Text(elevatedLine)
                            .font(.system(size: 11.5))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                }

                Spacer(minLength: 4)

                Button {
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                        showApprovalDetails.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: showApprovalDetails ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                        Text("Approval details").font(.callout)
                    }
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .toolrollHoverSurface(cornerRadius: 5, isSelected: false)
            }

            if showApprovalDetails {
                VStack(alignment: .leading, spacing: 6) {
                    HairlineDivider()
                    if let revision = digest.revision { approvalDetailRow("Revision", revision) }
                    if let agent = digest.agent {
                        approvalDetailRow("Execution", agent)
                    }
                    if !digest.files.isEmpty {
                        approvalDetailRow("Files (\(digest.files.count))", digest.files.joined(separator: ", "))
                    }
                    if let wontTouch = digest.wontTouch {
                        approvalDetailRow("Won't touch", wontTouch)
                    }
                    if let digestValue = card.digest {
                        approvalDetailRow("Plan ref", String(digestValue.prefix(16)))
                    }
                    HStack(spacing: 8) {
                        Button("Open full plan ↗") {
                            store.openTaskArtifact()
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))

                        if store.stepCards?.recovery == nil, store.stepCards?.plan != nil || store.stepCards?.planStopped?.again != nil {
                            Button("Replan") {
                                Task { [sender = store.sender] in await store.planAgainSelectedTask(from: sender) }
                            }
                            .buttonStyle(KitButtonStyle(.ghost, compact: true))
                        }
                        Spacer()
                    }
                    .padding(.top, 2)
                }
            }

            HairlineDivider()

            HStack(spacing: 8) {
                TextField("Anything to add?", text: $approvalAddNote)
                    .disabled(store.busyLabel != nil || store.isApproving)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .onSubmit {
                        let trimmed = approvalAddNote.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        let draft = approvalAddNote, sender = store.sender
                        store.act {
                            if store.stillShowing(pressed), await store.steerTask(taskId: pressed.card.task, note: trimmed, from: sender),
                               store.selectedTaskId == row.id, approvalAddNote == draft { approvalAddNote = "" }
                        }
                    }

                Button("Not now") {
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
        .padding(16)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func approvalDetailRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(label)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ToolrollPalette.muted)
                .frame(width: 88, alignment: .leading)
            Text(value)
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.ink.opacity(0.82))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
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
            StatusGlyph(tone: .needs)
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
                Button("Ping phone") {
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
        .background(ToolrollPalette.ground.opacity(0.55), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
    }

    private func scoutReportSection(row: WorkRow, result: TaskResultResponse, report: TaskResultReport) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .center, spacing: 6) {
                StatusChip(
                    tone: store.stepCards?.review != nil ? .needs : row.displayTone,
                    label: store.stepCards?.review != nil ? "Ready to review" : "Research report"
                )
                cardHeaderMeta(project: row.project, model: taskOrDefaultModel(forRole: "build"))
                Spacer(minLength: 8)
                if let review = store.stepCards?.review {
                    Button(sendBackOpen ? "Close note" : "Send back") {
                        sendBackOpen.toggle()
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    acceptButton(row, label: "Accept report", blocked: !review.accept.blockers.isEmpty)
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                        .keyboardShortcut(.return, modifiers: [.command])
                }
            }

            if let review = store.stepCards?.review, !review.accept.blockers.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(review.accept.blockers, id: \.self) { blocker in
                        Text("• \(blocker)")
                            .font(.system(size: 12))
                            .foregroundStyle(ToolrollPalette.cautionText)
                    }
                }
            }

            if sendBackOpen {
                HStack(spacing: 8) {
                    TextField("Tell the agent what to revise or investigate further…", text: $sendBackNote)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12.5))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 7)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 6))
                        .onSubmit { submitSendBack() }
                    Button("Send Back") { submitSendBack() }
                        .buttonStyle(KitButtonStyle(.danger, compact: true))
                        .disabled(sendBackNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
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
        .padding(18)
        .background(ToolrollPalette.card, in: RoundedRectangle(cornerRadius: 10))
    }

    private func codeResultSection(row: WorkRow, result: TaskResultResponse) -> some View {
        let review = store.stepCards?.review
        let blockers = review?.accept.blockers ?? []
        let modelLabel = taskOrDefaultModel(forRole: "build")
        let diffFileCount = store.diffResponse?.totals?.files ?? store.diffResponse?.files.count ?? 0
        let diffAdded = store.diffResponse?.totals?.added ?? store.diffResponse?.files.compactMap(\.added).reduce(0, +) ?? 0
        let diffRemoved = store.diffResponse?.totals?.removed ?? store.diffResponse?.files.compactMap(\.removed).reduce(0, +) ?? 0
        let hasCheckDetails = (result.handoff.map {
            !$0.verification.isEmpty || !$0.decisions.isEmpty || !$0.risks.isEmpty || !$0.notDone.isEmpty
        } ?? false) || !blockers.isEmpty || result.screenshots.count > 2

        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                StatusChip(
                    tone: review != nil ? .needs : row.status,
                    label: review != nil ? "Ready to review" : row.word
                )
                cardHeaderMeta(project: row.project, model: modelLabel)
                Spacer()
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(row.title)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)

                if store.stepCards?.review != nil || result.reviewSummary?.isEmpty == false {
                    Text(result.summaryWords)
                        .font(.system(size: 13))
                        .foregroundStyle(ToolrollPalette.ink.opacity(0.88))
                        .lineSpacing(3.5)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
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

            if let handoff = result.handoff, !handoff.changes.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(handoff.changes.prefix(5), id: \.self) { line in
                        HStack(alignment: .firstTextBaseline, spacing: 7) {
                            Text("•")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.muted)
                            Text(ApprovalPlanDigest.cleanFaceText(line))
                                .font(.system(size: 12.5))
                                .foregroundStyle(ToolrollPalette.ink.opacity(0.9))
                                .lineSpacing(3)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }

            HStack(spacing: 8) {
                let checks = row.checkSummary(steps: store.stepCards)
                StatusChip(tone: checks.tone, label: checks.label)
                    .fixedSize(horizontal: false, vertical: true)

                if diffFileCount > 0 {
                    Text("·")
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("\(diffFileCount) file\(diffFileCount == 1 ? "" : "s")")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("·")
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("+\(diffAdded) −\(diffRemoved)")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                    DiffStatPips(
                        additions: diffAdded,
                        deletions: diffRemoved,
                        successColor: ToolrollPalette.success,
                        dangerColor: ToolrollPalette.danger,
                        neutralColor: ToolrollPalette.line
                    )
                }

                Spacer(minLength: 6)

                if hasCheckDetails {
                    Button {
                        withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                            showReviewDetails.toggle()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: showReviewDetails ? "chevron.down" : "chevron.right")
                                .font(.system(size: 9, weight: .semibold))
                            Text("Details & checks")
                                .font(.system(size: 11.5, weight: .medium))
                        }
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .toolrollHoverSurface(cornerRadius: 5, isSelected: false)
                }
            }

            if showReviewDetails {
                VStack(alignment: .leading, spacing: 10) {
                    HairlineDivider()
                    if !blockers.isEmpty {
                        handoffBulletGroup(title: "Blockers", items: blockers)
                    }
                    if let handoff = result.handoff {
                        if !handoff.verification.isEmpty {
                            handoffBulletGroup(title: "Verification", items: handoff.verification)
                        }
                        if !handoff.decisions.isEmpty {
                            handoffBulletGroup(title: "Decisions", items: handoff.decisions)
                        }
                        if !handoff.risks.isEmpty {
                            handoffBulletGroup(title: "Risks & caveats", items: handoff.risks)
                        }
                        if !handoff.notDone.isEmpty {
                            handoffBulletGroup(title: "Not done", items: handoff.notDone)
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

            if review != nil || (store.diffResponse?.files.isEmpty == false) {
                HairlineDivider()

                HStack(spacing: 8) {
                    if review != nil {
                        TextField("Anything to add, or ask for changes…", text: $sendBackNote)
                            .textFieldStyle(.plain)
                            .font(.system(size: 12.5))
                            .foregroundStyle(ToolrollPalette.ink)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .onSubmit {
                                guard !sendBackNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                                submitSendBack()
                            }

                        Button("Send back") {
                            if sendBackNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                sendBackOpen.toggle()
                            } else {
                                submitSendBack()
                            }
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    } else {
                        Spacer()
                    }

                    if let diff = store.diffResponse, !diff.files.isEmpty {
                        Button("View diff") {
                            store.isInspectorVisible = true
                            store.inspectorTab = .diff
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    }

                    if review != nil {
                        acceptButton(row)
                            .buttonStyle(KitButtonStyle(.primary, compact: true))
                            .keyboardShortcut(.return, modifiers: [.command])
                    }
                }
            }
        }
        .padding(16)
        .background(ToolrollPalette.card, in: RoundedRectangle(cornerRadius: 10))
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

    private func resultReviewCard(row: WorkRow, review: TaskReview) -> some View {
        let modelLabel = taskOrDefaultModel(forRole: "build")
        let diffFileCount = store.diffResponse?.totals?.files ?? store.diffResponse?.files.count ?? 0
        let diffAdded = store.diffResponse?.totals?.added ?? store.diffResponse?.files.compactMap(\.added).reduce(0, +) ?? 0
        let diffRemoved = store.diffResponse?.totals?.removed ?? store.diffResponse?.files.compactMap(\.removed).reduce(0, +) ?? 0

        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                StatusChip(tone: .needs, label: "Ready to review")
                cardHeaderMeta(project: row.project, model: modelLabel)
                Spacer()
            }

            Text(row.title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let result = store.taskResult {
                Text(result.summaryWords).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }

            TaskBeforeAfterProofLoader(
                store: store,
                row: row,
                screenshots: [],
                compact: false,
                onPinNote: { sendBackOpen = true }
            )

            HStack(spacing: 8) {
                let checks = row.checkSummary(steps: store.stepCards)
                StatusChip(tone: checks.tone, label: checks.label)
                    .fixedSize(horizontal: false, vertical: true)

                if diffFileCount > 0 {
                    Text("·")
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("\(diffFileCount) file\(diffFileCount == 1 ? "" : "s")")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("·")
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("+\(diffAdded) −\(diffRemoved)")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                    DiffStatPips(
                        additions: diffAdded,
                        deletions: diffRemoved,
                        successColor: ToolrollPalette.success,
                        dangerColor: ToolrollPalette.danger,
                        neutralColor: ToolrollPalette.line
                    )
                }

                Spacer()

                if !review.accept.blockers.isEmpty {
                    Button {
                        withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                            showReviewDetails.toggle()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: showReviewDetails ? "chevron.down" : "chevron.right")
                                .font(.system(size: 9, weight: .semibold))
                            Text("Details & checks")
                                .font(.system(size: 11.5, weight: .medium))
                        }
                        .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                }
            }

            if showReviewDetails && !review.accept.blockers.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    HairlineDivider()
                    ForEach(review.accept.blockers, id: \.self) { blocker in
                        Text("• \(blocker)")
                            .font(.system(size: 12))
                            .foregroundStyle(ToolrollPalette.danger)
                    }
                }
            }

            HairlineDivider()

            HStack(spacing: 8) {
                TextField("Anything to add, or ask for changes…", text: $sendBackNote)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .onSubmit {
                        guard !sendBackNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                        submitSendBack()
                    }

                Button("Send back") {
                    guard !sendBackNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                    submitSendBack()
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .disabled(sendBackNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Button("View diff") {
                    store.isInspectorVisible = true
                    store.inspectorTab = .diff
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))

                acceptButton(row)
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .keyboardShortcut(.return, modifiers: [.command])
            }
        }
        .padding(16)
        .background(ToolrollPalette.card, in: RoundedRectangle(cornerRadius: 10))
    }

    private func submitSendBack() {
        let note = sendBackNote, sender = store.sender
        sendBackNote = ""
        sendBackOpen = false
        Task { await store.sendBackSelectedResult(note: note, from: sender) }
    }

    private func question(of row: WorkRow) -> TaskQuestion? {
        store.stepCards?.question ?? row.need?.question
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
            HStack(spacing: 14) {
                AgentFace(agent: askingAgent(question) ?? "Agent", status: .asking, size: 48)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(askingAgent(question) ?? "The agent") needs your answer").font(.headline)
                    if let at = row.need?.at.flatMap(Self.date) {
                        Text("Paused for \(at, style: .relative)").font(.subheadline).foregroundStyle(muted)
                    }
                }
            }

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
            }, note: $questionNote, busy: store.busyLabel != nil, direct: true) { id in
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
        let agent = askingAgent(question) ?? "The agent", note = questionNote, sender = store.sender
        store.act {
            guard await store.answerQuestion(questionId: questionId, optionId: option.id, note: note, advance: false, from: sender),
                  store.selectedTaskId == task else { return }
            questionNote = ""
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

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                StatusChip(tone: .failed, label: "Needs attention")
                Spacer()
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(ApprovalPlanDigest.cleanFaceText(stopped.line))
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Your main branch wasn't changed. Work so far is saved.")
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
            }

            if hasTechnical {
                Button {
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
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
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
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
        let safeLine = failure.suggestion.flatMap {
            let clean = ApprovalPlanDigest.cleanFaceText($0)
            return clean.isEmpty ? nil : clean
        } ?? "Your main branch wasn't changed. Work so far is saved."

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                StatusChip(tone: .failed, label: "Needs attention")
                if failure.failedInARow > 1 {
                    Text("After \(failure.failedInARow) tries")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(cleanHeadline)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Text(safeLine)
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if hasTechnical {
                Button {
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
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
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(store.busyLabel != nil)
                    .accessibilityIdentifier("task.retry")
                } else if store.stepCards?.plan != nil {
                    Button("Retry") {
                        Task { [sender = store.sender] in await store.planAgainSelectedTask(from: sender) }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                }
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
        .background(ToolrollPalette.danger.opacity(0.05), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(ToolrollPalette.danger.opacity(0.32), lineWidth: 1)
        )
    }

    private func heldBanner(_ held: TaskHold) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                StatusChip(tone: .needs, label: "Paused")
                Spacer()
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(ApprovalPlanDigest.cleanFaceText(held.reason))
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Your main branch wasn't changed. Work so far is saved.")
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
            }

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
            StatusChip(tone: .unknown, label: "Stale")
        } else if let runId = cand.runId {
            let check = cand.liveCheckState ?? cand.checkStatus ?? "Unverified"
            let tone: TaskStatusTone = switch check {
            case "passed": .finished
            case "failed": .failed
            case "running": .running
            default: .unknown
            }
            StatusChip(tone: tone, label: "Run #\(runId) · \(check)")
        } else {
            StatusChip(tone: .unknown, label: "Unverified")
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
        .padding(.horizontal, 14)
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
            .toolrollHoverSurface(cornerRadius: 6)
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
        if label.contains("approv") {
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

        withAnimation(.easeInOut(duration: 0.22)) {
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

    private func multiAgentActivitySection(row: WorkRow) -> some View {
        let cards = store.stepCards?.cards ?? []
        let agentSteps = cards.filter { card in
            let l = card.label.lowercased()
            if l.contains("approv") && card.agent == nil && card.runs.isEmpty {
                return false
            }
            return true
        }
        let selectedStep = resolveSelectedAgentStep(in: agentSteps)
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
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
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
                    .background(ToolrollPalette.raised.opacity(0.6), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
        let joined = (records.flatMap(\.textLines) + (store.stepCards?.failure.map { [$0.line, $0.suggestion ?? ""] } ?? []))
            .joined(separator: " ")
            .lowercased()
        return joined.contains("enotfound")
            || joined.contains("registry.npmjs.org")
            || joined.contains("eai_again")
            || (joined.contains("tsr") && joined.contains("unavailable"))
            || (joined.contains("vite") && joined.contains("unavailable"))
    }

    private func offlineDependencyFixCallout(row: WorkRow) -> some View {
        let repoPath = row.project.flatMap { store.localFolderPath(for: $0) }
        let suggested = repoPath.flatMap { LocalWorkspaceDiscovery.suggestSetupCommand(forRepoPath: $0) } ?? "pnpm install --frozen-lockfile"
        let effectiveCmd = setupCommandDraft.isEmpty ? suggested : setupCommandDraft

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                StatusGlyph(tone: .needs)
                Text("Install packages before builds start?")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Spacer()
            }

            Text("Builds run offline, so dependencies need to install beforehand.")
                .font(.system(size: 12))
                .foregroundStyle(ToolrollPalette.muted)
                .fixedSize(horizontal: false, vertical: true)

            Text(effectiveCmd)
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(ToolrollPalette.ink)
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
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
                    Text("Runs automatically before future builds in this project.")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }

            HStack(spacing: 8) {
                Button {
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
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
                }
            }
        }
        .padding(14)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func triggerWorktreeSetupApproval(repoPath: String, command: String) {
        let subject = CockpitApproval.setup(repoPath: repoPath, command: command), pressed = store.pressed
        if store.requireApprovalConfirmation {
            if store.isTouchIDEnabled {
                Task {
                    guard let pw = await store.unlockPasswordWithTouchID(reason: "Approve package setup command") else { return }
                    _ = await approve(subject, password: pw, on: pressed)
                }
            } else {
                stepUpPrompt = PasswordRequest(subject: subject, message: "Enter your password to allow running this setup command before builds.", pressed: pressed)
            }
            return
        }

        Task {
            let reply = await store.approveProjectWorktreeSetup(repoPath: repoPath, command: command, password: "", on: pressed)
            stepUpPrompt = store.passwordRequest(subject, after: reply, on: pressed)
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
        } else if lower.contains("review") || lower.contains("check") || lower.contains("ready") {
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
                Text(hasRan ? "\(stageName) · \(agentName)" : "\(stageName) · Assigned to \(agentName)")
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

            Text(summaryText)
                .font(.system(size: 12.5))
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

    @ViewBuilder
    private func liveRunControlButtons(runId: Int) -> some View {
        let paused = store.isRunPaused(runId: runId)
        HStack(spacing: 6) {
            Button {
                Task { [sender = store.sender] in await store.pauseOrResumeSelectedRun(from: sender) }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: paused ? "play.fill" : "pause.fill")
                        .font(.system(size: 9, weight: .semibold))
                    Text(paused ? "Resume" : "Pause")
                        .font(.system(size: 11, weight: .semibold))
                }
            }
            .buttonStyle(.bordered)
            .help(paused ? "Resume paused build" : "Pause active build without stopping")

            Button(role: .destructive) {
                Task { [sender = store.sender] in await store.stopSelectedTask(from: sender) }
            } label: {
                Label("Stop", systemImage: "stop.fill")
            }
            .buttonStyle(.bordered)
            .keyboardShortcut(store.ownsEscape(store.primaryShelf) && !store.primaryShelf.capturesEscape ? .cancelAction : nil)
            .help("Stop active run")
        }
    }

    private func liveStreamSection(records: [LiveAgentRecord], step: StepCard?, runId: Int?) -> some View {
        let isRunning = (store.stepCards?.liveRun != nil && store.stepCards?.liveRun == runId)
            || (runId == nil && store.selectedRow?.status == .running)
        let timeline = LiveActivityTimeline.build(from: records, isLive: isRunning)
        let subagents = (runId != nil && runId == store.selectedLiveRunId)
            ? LiveSubagentGroup.build(from: store.liveRunSubRecords, isLive: isRunning)
            : []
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
                        if !subagents.isEmpty {
                            Text(subagents.count == 1 ? "1 helper" : "\(subagents.count) helpers")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.tint)
                        }
                        Spacer()
                        if isRunning, let activeLiveRunId = store.stepCards?.liveRun {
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

                Picker("Run view", selection: $showingOutput) {
                    Text("Activity").tag(false)
                    Text("Output").tag(true)
                }
                .pickerStyle(.segmented).labelsHidden().fixedSize()

                if showingOutput {
                    AgentOutputView(records: records, isRunning: isRunning)
                        .id(runId)
                } else {
                    ForEach(Array(timeline.items.suffix(40))) { item in
                        switch item {
                        case .message(_, let text):
                            NativeMarkdownView(markdown: text, compact: true, bodyFontSize: 13)
                                .frame(maxWidth: .infinity, alignment: .leading)

                        case .step(_, let kind, let summary, let status, let outputPreview):
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 7) {
                                    liveStepStatusIcon(status)
                                    Text(kind)
                                        .font(.system(size: 10.5, weight: .semibold))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 3))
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
                                liveStepStatusIcon(status)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3.5)
                            .background(ToolrollPalette.raised.opacity(0.75), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .strokeBorder(ToolrollPalette.line, lineWidth: 1)
                            )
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
                if !subagents.isEmpty {
                    HairlineDivider()
                        .padding(.top, 4)
                    nestedSubagentsSection(subagents)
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
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }

    private func nestedSubagentsSection(_ subagents: [LiveSubagentItem]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.turn.down.right")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.tint)
                Text(subagents.count == 1 ? "Helper agent" : "Helper agents (\(subagents.count))")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Spacer()
            }
            .padding(.top, 2)

            ForEach(subagents) { sub in
                let isExpanded = expandedSubagentIds.contains(sub.index) || sub.status == .running
                VStack(alignment: .leading, spacing: 6) {
                    Button {
                        withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                            if expandedSubagentIds.contains(sub.index) {
                                expandedSubagentIds.remove(sub.index)
                            } else {
                                expandedSubagentIds.insert(sub.index)
                            }
                        }
                    } label: {
                        HStack(spacing: 7) {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 8.5, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.muted)
                                .frame(width: 10)
                            liveStepStatusIcon(sub.status)
                            Text(sub.title)
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.ink)
                                .lineLimit(1)
                            if let latest = sub.latestLine, !latest.isEmpty {
                                Text("· \(latest)")
                                    .font(.system(size: 11))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                            Spacer(minLength: 4)
                            Text(sub.status == .running ? "Live" : (sub.status == .failed ? "Failed" : "Done"))
                                .font(.callout)
                                .foregroundStyle(.secondary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if isExpanded && !sub.timeline.items.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(Array(sub.timeline.items.suffix(12))) { item in
                                switch item {
                                case .message(_, let text):
                                    Text(text)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(ToolrollPalette.ink.opacity(0.9))
                                        .lineLimit(4)
                                case .step(_, let kind, let summary, let status, let outputPreview):
                                    HStack(spacing: 6) {
                                        liveStepStatusIcon(status)
                                        Text(kind)
                                            .font(.system(size: 10, weight: .semibold))
                                            .foregroundStyle(ToolrollPalette.muted)
                                        Text(summary)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(ToolrollPalette.ink)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        if let out = outputPreview.first, !out.isEmpty {
                                            Text("· \(out)")
                                                .font(.system(size: 10.5))
                                                .foregroundStyle(ToolrollPalette.muted)
                                                .lineLimit(1)
                                        }
                                    }
                                case .hiddenSteps(_, let kind, let count, let failedCount, let runningCount):
                                    Text(LiveActivityItem.hiddenStepLabel(kind: kind, count: count, failedCount: failedCount, runningCount: runningCount))
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(ToolrollPalette.muted)
                                case .output(_, let ok, let lines):
                                    Text("\(ok ? "✓" : "✗") \(lines.joined(separator: " · "))")
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(ok ? ToolrollPalette.muted : ToolrollPalette.danger)
                                        .lineLimit(1)
                                }
                            }
                        }
                        .padding(.leading, 18)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(
                            sub.status == .running ? ToolrollPalette.tint.opacity(0.28) : ToolrollPalette.line,
                            lineWidth: 1
                        )
                )
                .padding(.leading, sub.via != nil ? 16 : 0)
            }
        }
    }

    @ViewBuilder
    private func liveStepStatusIcon(_ status: LiveStepStatus) -> some View {
        switch status {
        case .running: StatusGlyph(tone: .running)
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
                    let detail = checks != nil && (steps.check != nil || store.selectedRow?.check != nil)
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
            set: { store.chats.taskSteerDrafts[taskId, default: ComposerDraft()].text = $0 }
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

    private func composerBar(taskId: String) -> some View {
        let taskAttachments = steerAttachments(for: taskId)
        let draft = store.chats.taskSteerDrafts[taskId] ?? ComposerDraft()
        let canSubmit = !draft.isEmpty && !draft.isSending
        return VStack(alignment: .leading, spacing: 8) {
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

            HStack(spacing: 8) {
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

                TextField("Steer task, paste screenshot, or leave a note…", text: steerDraftBinding(for: taskId))
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.ink)
                    .focused($steerFocused)
            .draftHistory(store: store, thread: "task:" + taskId, focused: steerFocused, draft: Binding(
                get: { store.chats.taskSteerDrafts[taskId] ?? ComposerDraft() },
                set: { store.chats.taskSteerDrafts[taskId] = $0 }
            ))
                    .frame(minWidth: 110)
                    .onSubmit {
                        store.submitSteerDraft(taskId: taskId)
                    }

                Button {
                    isModelPickerOpen.toggle()
                } label: {
                    HStack(spacing: 4) {
                        if let provider = modelProvider("build") { ProviderBrandGlyph(provider: provider, size: 20) }
                        Text(activeBuilderModelLabel)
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
                .popover(isPresented: $isModelPickerOpen, arrowEdge: .top) {
                    ModelPickerPopover(store: store, initialRoleKey: modelPickerInitialRole, taskId: taskId, onDismiss: { isModelPickerOpen = false })
                }

                Button {
                    store.submitSteerDraft(taskId: taskId)
                } label: {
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
        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: taskAttachments.isEmpty ? DesignTokens.radiusComposer : DesignTokens.radiusXl, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: taskAttachments.isEmpty ? DesignTokens.radiusComposer : DesignTokens.radiusXl, style: .continuous)
                .strokeBorder(
                    isComposerDropTargeted ? ToolrollPalette.live : ToolrollPalette.line.opacity(0.45),
                    style: isComposerDropTargeted ? StrokeStyle(lineWidth: 1.5, dash: [5, 4]) : StrokeStyle(lineWidth: 0.75)
                )
        )
        .onComposerPaste(isActive: !store.activeProfile.isDemo && steerFocused) { incoming in
            addSteerAttachments(incoming, for: taskId, to: store.chats)
        }
        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isComposerDropTargeted) { providers in
            let chats = store.chats
            return ComposerDropHelper.handleDrop(providers: providers) { incoming in
                addSteerAttachments(incoming, for: taskId, to: chats)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, 12)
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

    @State private var imageData: Data? = nil

    var body: some View {
        Button(action: onTap) {
            VStack(alignment: .leading, spacing: 5) {
                Group {
                    if let data = imageData ?? store.taskEvidenceImages[urlPath], let nsImage = NSImage(data: data) {
                        Image(nsImage: nsImage)
                            .resizable()
                            .aspectRatio(contentMode: .fill)
                            .frame(width: 210, height: 126)
                            .clipped()
                    } else {
                        ZStack {
                            ToolrollPalette.ground
                            ProgressView().controlSize(.small)
                        }
                        .frame(width: 210, height: 126)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))

                if !caption.isEmpty {
                    Text(caption)
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(width: 210, alignment: .leading)
                }
            }
        }
        .buttonStyle(.plain)
        .task(id: urlPath) {
            if imageData == nil {
                imageData = await store.loadTaskEvidenceImage(urlPath: urlPath)
            }
        }
    }
}

private struct TaskEvidenceLightbox: View {
    @Bindable var store: WorkbenchStore
    let caption: String
    let urlPath: String
    @Environment(\.dismiss) private var dismiss
    @State private var imageData: Data? = nil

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
                    .keyboardShortcut(.escape, modifiers: [])
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(ToolrollPalette.raised)

            HairlineDivider()

            ZStack {
                ToolrollPalette.ground
                if let data = imageData ?? store.taskEvidenceImages[urlPath], let nsImage = NSImage(data: data) {
                    Image(nsImage: nsImage)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .padding(16)
                } else {
                    ProgressView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(minWidth: 720, idealWidth: 880, minHeight: 500, idealHeight: 620)
        .background(ToolrollPalette.ground)
        .task(id: urlPath) {
            if imageData == nil {
                imageData = await store.loadTaskEvidenceImage(urlPath: urlPath)
            }
        }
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
                        Text(verbatim: text.isEmpty ? (isRunning ? "Waiting for output…" : "No output recorded") : text)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.terminal.terminalForeground)
                            .textSelection(.enabled)
                            .padding(12)
                            .frame(minWidth: area.size.width, minHeight: area.size.height, alignment: .topLeading)
                            .id("agent-output")
                    }
                    .onChange(of: records.last?.id, initial: true) { _, _ in
                        if isRunning { proxy.scrollTo("agent-output", anchor: .bottomLeading) }
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: 180, maxHeight: 360, alignment: .topLeading)
            .background(ToolrollPalette.terminal.terminalBackground)
        }
    }
}
