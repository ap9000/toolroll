import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

private struct TaskEvidenceShotPreview: Identifiable, Equatable {
    let id = UUID()
    let caption: String
    let urlPath: String
}

private struct CockpitIrreversibleConfirmation: Identifiable {
    let id = UUID()
    let questionId: Int
    let option: QuestionOption
}

private struct CockpitStepUpPrompt: Identifiable {
    enum Kind {
        case approvePlan
        case acceptResult
        case worktreeSetup(repoPath: String, command: String)
    }
    let id = UUID()
    let kind: Kind
    let title: String
    let message: String
    let confirmLabel: String
}

public struct TaskCockpitView: View {
    @Bindable var store: WorkbenchStore
    @State private var isComposerDropTargeted: Bool = false
    @FocusState private var steerFocused: Bool
    @State private var approvalAddNote: String = ""
    @State private var sendBackOpen: Bool = false
    @State private var sendBackNote: String = ""
    @State private var expandedSteps: Set<String> = []
    @State private var expandedSubagentIds: Set<Int> = []
    @State private var showAllSteps: Bool = false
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
    @State private var showAgentWorkLog: Bool = false
    @State private var filedFollowUpTitles: Set<String> = []
    @State private var selectedEvidenceShot: TaskEvidenceShotPreview? = nil
    @State private var confirmIrreversible: CockpitIrreversibleConfirmation? = nil
    @State private var stepUpPrompt: CockpitStepUpPrompt? = nil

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
                    LiveTerminalPaneView(store: store, session: store.terminalSession, inMainPane: true)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollViewReader { proxy in
                        if let cards = store.stepCards?.cards, !cards.isEmpty {
                            pipelineStepperBar(cards: cards, proxy: proxy)
                            HairlineDivider()
                        }

                        if let overview = store.taskOverview,
                           overview.taskId == row.id,
                           let nowDoing = overview.nowDoing {
                            livingNowDoingStrip(nowDoing)
                            HairlineDivider()
                        }

                        ScrollView {
                            VStack(alignment: .leading, spacing: 18) {
                                if let moved = movedInfo(for: row) {
                                    movedToRoadmapBanner(moved)
                                        .id("moved-to-roadmap-card")
                                }

                                if let overview = store.taskOverview,
                                   overview.taskId == row.id,
                                   hasLivingOverviewBody(overview) {
                                    livingOverviewCard(row: row, overview: overview)
                                        .id("living-overview-card")
                                }

                                if let question = store.stepCards?.question ?? row.need?.question {
                                    questionCard(row: row, question: question)
                                        .id("question-card")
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

                                if let card = store.approvalCard {
                                    inAppApprovalCard(row: row, card: card)
                                        .id("approval-card")
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                .strokeBorder(
                                                    highlightedSection == "approval-card" ? ToolrollPalette.signal.opacity(0.55) : Color.clear,
                                                    lineWidth: 1.5
                                                )
                                                .animation(.easeInOut(duration: 0.25), value: highlightedSection)
                                        )
                                } else if movedInfo(for: row) == nil,
                                          row.status == .needs,
                                          (store.stepCards?.question ?? row.need?.question) == nil,
                                          store.stepCards?.review == nil,
                                          store.taskResult?.report == nil,
                                          store.stepCards?.planStopped == nil {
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
                        .safeAreaInset(edge: .bottom, spacing: 0) {
                            if store.stepCards?.movedToRoadmap == nil && row.movedToRoadmap == nil {
                                composerBar(taskId: row.id)
                                    .background(
                                        LinearGradient(
                                            colors: [ToolrollPalette.ground.opacity(0), ToolrollPalette.ground.opacity(0.92)],
                                            startPoint: .top,
                                            endPoint: .bottom
                                        )
                                        .allowsHitTesting(false)
                                    )
                            }
                        }
                    }
                }
            } else {
                emptyState
            }
        }
        .background(ToolrollPalette.ground)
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
            filedFollowUpTitles.removeAll()
            selectedEvidenceShot = nil
            confirmIrreversible = nil
            stepUpPrompt = nil
        }
        .onChange(of: store.approvalPasswordPrompt) { _, newPrompt in
            if let prompt = newPrompt, !prompt.isEmpty, stepUpPrompt == nil {
                stepUpPrompt = CockpitStepUpPrompt(
                    kind: .approvePlan,
                    title: "Confirm approval",
                    message: prompt,
                    confirmLabel: "Approve & build"
                )
            }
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
        .sheet(item: $stepUpPrompt) { prompt in
            StepUpConfirmationSheet(
                store: store,
                title: prompt.title,
                message: prompt.message,
                confirmLabel: prompt.confirmLabel,
                onTouchID: store.isTouchIDEnabled ? {
                    guard let pw = await store.unlockPasswordWithTouchID(reason: prompt.title) else {
                        return "Cancelled."
                    }
                    return await performCockpitStepUp(prompt.kind, password: pw)
                } : nil,
                onSubmitPassword: { pw in
                    await performCockpitStepUp(prompt.kind, password: pw)
                }
            )
            .dismissSheetOnOutsideClick()
            .onDisappear {
                store.approvalPasswordPrompt = nil
            }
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
                    Task {
                        await store.answerQuestion(questionId: pending.questionId, optionId: pending.option.id)
                    }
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

    private func performCockpitStepUp(_ kind: CockpitStepUpPrompt.Kind, password: String) async -> String? {
        switch kind {
        case .approvePlan:
            await store.approveSelectedTask(password: password)
            return store.approvalPasswordPrompt
        case .acceptResult:
            await store.acceptSelectedResult()
            return nil
        case .worktreeSetup(let repoPath, let command):
            let res = await store.approveProjectWorktreeSetupWithStepUp(repoPath: repoPath, command: command, password: password)
            return res.ok ? nil : res.message
        }
    }

    private func unifiedTaskBar(_ row: WorkRow) -> some View {
        let branch = store.activeWorktreeBranch(for: row)
        let siblings = store.siblingActiveTasks(for: row)

        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                taskModeGlassSwitch
                branchCopyPill(branch: branch, maxWidth: 190)
                if !siblings.isEmpty { parallelWorktreesMenu(row: row, siblings: siblings) }
                if store.isTeamWorkspace { teamOwnerMenu(row: row) }
                if let busy = store.busyLabel { busyPill(busy) }
                Spacer(minLength: 8)
                ToolrollGlassGroup(spacing: 6) {
                    previewCanvasButton(row: row, compactIconOnly: false)
                    if store.stepCards?.movedToRoadmap == nil && row.movedToRoadmap == nil {
                        forkTaskButton
                    }
                    overflowTaskMenu(row: row, branch: branch)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)

            HStack(spacing: 8) {
                taskModeGlassSwitch
                if let busy = store.busyLabel { busyPill(busy) }
                Spacer(minLength: 8)
                ToolrollGlassGroup(spacing: 6) {
                    previewCanvasButton(row: row, compactIconOnly: false)
                    overflowTaskMenu(row: row, branch: branch)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)

            HStack(spacing: 6) {
                taskModeGlassSwitch
                Spacer(minLength: 6)
                ToolrollGlassGroup(spacing: 6) {
                    previewCanvasButton(row: row, compactIconOnly: true)
                    overflowTaskMenu(row: row, branch: branch)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(ToolrollPalette.ground)
    }

    private var taskModeGlassSwitch: some View {
        HStack(spacing: 2) {
            ForEach(TaskViewMode.allCases) { mode in
                let selected = store.taskViewMode == mode
                Button {
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                        store.setTaskViewMode(mode)
                    }
                } label: {
                    Text(mode.rawValue)
                        .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
                        .foregroundStyle(selected ? ToolrollPalette.ink : ToolrollPalette.muted)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 10)
                        .frame(height: 22)
                        .background(
                            selected ? Color.white.opacity(0.14) : Color.clear,
                            in: Capsule()
                        )
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .contentShape(Capsule())
            }
        }
        .padding(2)
        .toolrollGlassCapsule(interactive: true)
        .fixedSize()
        .help("Activity: multi-agent runs, plan & approvals · Shell: interactive worktree shell (⌘T)")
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
                Circle().fill(ToolrollPalette.live).frame(width: 5.5, height: 5.5)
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
                    Task { await store.handOffTask(taskId: row.id, to: person) }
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
            .font(.system(size: 11, design: .monospaced))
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
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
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
                Button("Open Raw Terminal (⌘T)") {
                    store.setTaskViewMode(.terminal)
                }
                Button("Attach Terminal in Side Drawer") {
                    Task { await store.attachOrStartTerminal(taskId: row.id, program: "shell", openDrawer: true) }
                }
                Divider()
                if store.stepCards?.planStopped?.again != nil || store.stepCards?.plan != nil {
                    Button("Plan Again") {
                        Task { await store.planAgainSelectedTask() }
                    }
                }
                if store.stepCards?.retry != nil {
                    Button("Retry Build") {
                        Task { await store.retrySelectedTask() }
                    }
                }
                if let liveRunId = store.stepCards?.liveRun {
                    let paused = store.isRunPaused(runId: liveRunId)
                    Button(paused ? "Resume Active Run" : "Pause Active Run") {
                        Task { await store.pauseOrResumeSelectedRun() }
                    }
                    Button("Stop Active Run") {
                        Task { await store.stopSelectedTask() }
                    }
                }
                Button(store.stepCards?.held != nil ? "Resume Task" : "Pause / Hold Task") {
                    Task { await store.holdOrResumeSelectedTask() }
                }
                Divider()
                Button("Cancel Task", role: .destructive) {
                    Task { await store.cancelSelectedTask() }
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
    }

    private func inPlaceNoticeBar(_ notice: WorkbenchNotice) -> some View {
        HStack(spacing: 8) {
            Circle()
                .fill(notice.kind == .refusal ? ToolrollPalette.danger : ToolrollPalette.live)
                .frame(width: 6, height: 6)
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
        .background(notice.kind == .refusal ? ToolrollPalette.danger.opacity(0.06) : ToolrollPalette.raised)
    }

    private func hasLivingOverviewBody(_ overview: TaskOverviewResponse) -> Bool {
        if let checklist = overview.checklist, !checklist.items.isEmpty { return true }
        if overview.summary != nil && overview.nowDoing == nil { return true }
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

    private func livingNowDoingStrip(_ nowDoing: OverviewNowDoing) -> some View {
        let isBlocked = nowDoing.phase == "worktree-blocked"
        let accentColor = isBlocked ? ToolrollPalette.danger : ToolrollPalette.live
        let pillText = overviewAgentPillText(nowDoing)
        let primaryLabel = nowDoing.label.isEmpty ? (nowDoing.activeStep ?? "Working") : nowDoing.label
        let detailText: String? = {
            guard let detail = nowDoing.detail?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !detail.isEmpty,
                  detail != primaryLabel
            else { return nil }
            return detail
        }()

        return HStack(spacing: 10) {
            Circle()
                .fill(accentColor)
                .frame(width: 7, height: 7)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(primaryLabel)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(isBlocked ? ToolrollPalette.danger : ToolrollPalette.ink)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if let pillText {
                        Text(pillText)
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(ToolrollPalette.raised, in: Capsule())
                            .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.ink)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(ToolrollPalette.raised, in: Capsule())
                        .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
                }
                if let elapsed = nowDoing.elapsedSec {
                    Text(formatOverviewElapsed(elapsed))
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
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
            if showChecklist, let checklist = overview.checklist {
                livingOverviewChecklistSection(checklist)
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
        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
    }

    private func livingOverviewChecklistSection(_ checklist: OverviewChecklist) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text("Progress")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                Text("\(checklist.done)/\(checklist.total)")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .monospacedDigit()
                Spacer()
            }

            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(checklist.items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .center, spacing: 8) {
                        overviewChecklistStatusIcon(item.status)
                        Text(item.text)
                            .font(.system(size: 12.5, weight: item.status == "active" ? .semibold : .regular))
                            .foregroundStyle(
                                item.status == "done"
                                    ? ToolrollPalette.muted
                                    : (item.status == "active" ? ToolrollPalette.ink : ToolrollPalette.muted)
                            )
                            .strikethrough(item.status == "done", color: ToolrollPalette.muted.opacity(0.6))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func overviewChecklistStatusIcon(_ status: String) -> some View {
        switch status {
        case "done":
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 12))
                .foregroundStyle(ToolrollPalette.success)
                .frame(width: 14, height: 14)
        case "active":
            ProgressView()
                .controlSize(.mini)
                .tint(ToolrollPalette.live)
                .frame(width: 14, height: 14)
        default:
            Image(systemName: "circle")
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.muted.opacity(0.65))
                .frame(width: 14, height: 14)
        }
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
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.raised, in: Capsule())
                    .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
                }
                if summary.hiddenBloatCount > 0 {
                    Text("\(summary.hiddenBloatCount) temp \(summary.hiddenBloatCount == 1 ? "file" : "files") hidden")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(ToolrollPalette.raised, in: Capsule())
                        .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
                            Circle()
                                .fill(ToolrollPalette.success)
                                .frame(width: 4.5, height: 4.5)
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
                    Button {
                        if step.kind == "accept" {
                            triggerAcceptFromCard()
                        } else {
                            Task { await store.handleOverviewNextStep(step, taskId: row.id) }
                        }
                    } label: {
                        Text(step.label)
                    }
                    .buttonStyle(KitButtonStyle(step.primary ? .primary : .ghost, compact: true))
                    .help(step.description)
                }
            }
        }
    }

    private var approvalStatusLabel: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(ToolrollPalette.signal)
                .frame(width: 6, height: 6)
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

    private var primaryReviewActionLabel: String {
        if let pr = store.candidatesResponse?.candidates.first(where: { $0.publication?.prNumber != nil })?.publication?.prNumber {
            return "Merge PR #\(pr)"
        }
        return "Accept changes"
    }

    private func triggerApproveFromCard() {
        let note = approvalAddNote
        approvalAddNote = ""
        if store.requireApprovalConfirmation && !store.isTouchIDEnabled {
            let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, let taskId = store.selectedTaskId {
                Task { await store.steerTask(taskId: taskId, note: trimmed) }
            }
            stepUpPrompt = CockpitStepUpPrompt(
                kind: .approvePlan,
                title: "Confirm approval",
                message: "Enter your password to approve and start building.",
                confirmLabel: "Approve & build"
            )
            return
        }
        Task { await store.requestApprovalFromCard(note: note) }
    }

    private func triggerAcceptFromCard() {
        if store.requireApprovalConfirmation && !store.isTouchIDEnabled {
            stepUpPrompt = CockpitStepUpPrompt(
                kind: .acceptResult,
                title: "Confirm \(primaryReviewActionLabel.lowercased())",
                message: "Enter your password to confirm.",
                confirmLabel: primaryReviewActionLabel
            )
            return
        }
        Task { await store.acceptSelectedResultFromCard() }
    }

    private func inAppApprovalCard(row: WorkRow, card: ApprovalCard) -> some View {
        let digest = ApprovalPlanDigest.parse(from: card.terms)
        let visibleChecks = showFullApprovalChecks ? digest.checks : Array(digest.checks.prefix(5))
        let hiddenCheckCount = max(0, digest.checks.count - 5)
        let elevatedLine = digest.elevatedScopeLine
        let linkedPin = store.linkedCanvasPins(forTaskId: row.id, projectName: row.project).first
        let pinnedPreviewImage = resolvePinnedPreviewImage(pin: linkedPin, projectName: row.project)
        let modelLabel = store.stepCards?.modelLabel(forPhase: "build") ?? taskOrDefaultModel(forRole: "build")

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

            HStack(spacing: 10) {
                if let elevatedLine {
                    HStack(spacing: 5) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.signal)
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
                        Text("Details")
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

            if showApprovalDetails {
                VStack(alignment: .leading, spacing: 6) {
                    HairlineDivider()
                    if let agent = digest.agent {
                        approvalDetailRow("Execution", agent)
                    }
                    if !digest.files.isEmpty {
                        approvalDetailRow("Files (\(digest.files.count))", digest.files.joined(separator: ", "))
                    }
                    if let wontTouch = digest.wontTouch {
                        approvalDetailRow("Won't touch", wontTouch)
                    }
                    ForEach(digest.extraTerms) { extra in
                        approvalDetailRow(extra.label, extra.words)
                    }
                    if let digestValue = card.digest {
                        approvalDetailRow("Plan ref", String(digestValue.prefix(16)))
                    }
                    HStack(spacing: 8) {
                        Button("Open full plan ↗") {
                            store.openTaskArtifact()
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))

                        if store.stepCards?.plan != nil || store.stepCards?.planStopped?.again != nil {
                            Button("Replan") {
                                Task { await store.planAgainSelectedTask() }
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
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.inputLine, lineWidth: 1))
                    .onSubmit {
                        let trimmed = approvalAddNote.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        approvalAddNote = ""
                        Task { await store.steerTask(taskId: row.id, note: trimmed) }
                    }

                Button("Not now") {
                    Task { await store.cancelSelectedTask() }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))

                if card.problem == "Set a password to approve this." {
                    Button("Set password…") {
                        store.openSetPassword()
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                } else {
                    Button {
                        triggerApproveFromCard()
                    } label: {
                        Text("Approve & build")
                            .font(.system(size: 12, weight: .semibold))
                            .lineLimit(1)
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                }
            }
        }
        .padding(16)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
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
            Circle()
                .fill(ToolrollPalette.signal)
                .frame(width: 6, height: 6)
            Text(ApprovalPlanDigest.cleanFaceText(summary))
                .font(.system(size: 12.5))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(2)
            Spacer(minLength: 8)
            if store.canApproveInApp {
                Button("Approve & build") {
                    triggerApproveFromCard()
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
            } else {
                Button("Ping phone") {
                    Task { await store.pingApproval(taskId: taskId) }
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
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
    }

    private var hasHumanDeliverable: Bool {
        if let result = store.taskResult {
            return result.report != nil || result.handoff != nil || !result.screenshots.isEmpty
        }
        return false
    }

    private func scoutReportSection(row: WorkRow, result: TaskResultResponse, report: TaskResultReport) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .center, spacing: 6) {
                StatusChip(
                    tone: store.stepCards?.review != nil ? .needs : (row.status == .finished ? .finished : .running),
                    label: store.stepCards?.review != nil ? "Ready to review" : "Research report"
                )
                cardHeaderMeta(project: row.project, model: store.stepCards?.modelLabel(forPhase: "build"))
                Spacer(minLength: 8)
                if let review = store.stepCards?.review {
                    Button(sendBackOpen ? "Close note" : "Send back") {
                        sendBackOpen.toggle()
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    Button("Accept report") {
                        triggerAcceptFromCard()
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .keyboardShortcut(.return, modifiers: [.command])
                    .disabled(!review.accept.blockers.isEmpty)
                }
            }

            if let review = store.stepCards?.review, !review.accept.blockers.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(review.accept.blockers, id: \.self) { blocker in
                        Text("• \(blocker)")
                            .font(.system(size: 12))
                            .foregroundStyle(ToolrollPalette.warning)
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
                        .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 6))
                        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(ToolrollPalette.inputLine, lineWidth: 1))
                        .onSubmit { submitSendBack() }
                    Button("Send Back") { submitSendBack() }
                        .buttonStyle(KitButtonStyle(.danger, compact: true))
                        .disabled(sendBackNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }

            if !report.ok {
                Text(report.problem ?? "The saved report could not be read.")
                    .font(.system(size: 13))
                    .foregroundStyle(ToolrollPalette.warning)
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

                if let summary = report.summary, !summary.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        Text("SUMMARY")
                            .font(.system(size: 10, weight: .semibold))
                            .tracking(0.6)
                            .foregroundStyle(ToolrollPalette.muted)
                        Text(summary)
                            .font(.system(size: 13.5))
                            .foregroundStyle(ToolrollPalette.ink.opacity(0.94))
                            .lineSpacing(4)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(13)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ToolrollPalette.ground.opacity(0.65), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                }

                if !report.items.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("KEY FINDINGS")
                            .font(.system(size: 10.5, weight: .semibold))
                            .tracking(0.6)
                            .foregroundStyle(ToolrollPalette.muted)
                        ForEach(Array(report.items.enumerated()), id: \.element.id) { idx, item in
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text("\(idx + 1)")
                                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .frame(width: 18, height: 18)
                                        .background(ToolrollPalette.raised, in: Circle())
                                        .overlay(Circle().strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
                                                .font(.system(size: 11.5, design: .monospaced))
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
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(ToolrollPalette.ground.opacity(0.55), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                        }
                    }
                }

                let shownImages = Set(report.items.compactMap(\.image))
                let looseShots = report.shots.filter { !shownImages.contains($0.file) && $0.artifactUrl != nil }
                if !looseShots.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("SCREENSHOTS")
                            .font(.system(size: 10.5, weight: .semibold))
                            .tracking(0.6)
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
                        Text("RECOMMENDED NEXT STEPS")
                            .font(.system(size: 10.5, weight: .semibold))
                            .tracking(0.6)
                            .foregroundStyle(ToolrollPalette.muted)
                            .padding(.top, 2)
                        ForEach(report.followUps) { followUp in
                            let alreadyFiled = filedFollowUpTitles.contains(followUp.title)
                            HStack(alignment: .top, spacing: 12) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(followUp.title)
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(ToolrollPalette.ink)
                                        .textSelection(.enabled)
                                    Text(followUp.goal)
                                        .font(.system(size: 12))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .lineSpacing(3)
                                        .textSelection(.enabled)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer(minLength: 8)
                                Button {
                                    filedFollowUpTitles.insert(followUp.title)
                                    Task {
                                        await store.createTask(
                                            title: followUp.title,
                                            project: row.project,
                                            body: followUp.goal,
                                            planFirst: true
                                        )
                                    }
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: alreadyFiled ? "checkmark" : "plus")
                                            .font(.system(size: 9.5, weight: .semibold))
                                        Text(alreadyFiled ? "Filed" : "Create Task")
                                    }
                                }
                                .buttonStyle(KitButtonStyle(alreadyFiled ? .ghost : .primary, compact: true))
                                .disabled(alreadyFiled)
                            }
                            .padding(11)
                            .background(ToolrollPalette.ground.opacity(0.55), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                        }
                    }
                }
            }
        }
        .padding(18)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
    }

    private func codeResultSection(row: WorkRow, result: TaskResultResponse) -> some View {
        let review = store.stepCards?.review
        let blockers = review?.accept.blockers ?? []
        let modelLabel = store.stepCards?.modelLabel(forPhase: "build") ?? taskOrDefaultModel(forRole: "build")
        let diffFileCount = store.diffResponse?.totals?.files ?? store.diffResponse?.files.count ?? 0
        let diffAdded = store.diffResponse?.totals?.added ?? store.diffResponse?.files.compactMap(\.added).reduce(0, +) ?? 0
        let diffRemoved = store.diffResponse?.totals?.removed ?? store.diffResponse?.files.compactMap(\.removed).reduce(0, +) ?? 0
        let hasCheckDetails = (result.handoff.map {
            !$0.verification.isEmpty || !$0.decisions.isEmpty || !$0.risks.isEmpty || !$0.notDone.isEmpty
        } ?? false) || !blockers.isEmpty || result.screenshots.count > 2

        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                StatusChip(
                    tone: review != nil ? .needs : (row.status == .finished ? .finished : .running),
                    label: review != nil ? "Ready to review" : "Completed"
                )
                cardHeaderMeta(project: row.project, model: modelLabel)
                Spacer()
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(row.title)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)

                if let handoff = result.handoff {
                    Text(ApprovalPlanDigest.cleanFaceText(handoff.conclusion))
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
                Circle()
                    .fill(blockers.isEmpty ? ToolrollPalette.success : ToolrollPalette.danger)
                    .frame(width: 6, height: 6)

                Text(blockers.isEmpty ? "Checks passed" : (blockers.first ?? "Needs attention"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(blockers.isEmpty ? ToolrollPalette.ink : ToolrollPalette.danger)
                    .lineLimit(1)

                if diffFileCount > 0 {
                    Text("·")
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("\(diffFileCount) file\(diffFileCount == 1 ? "" : "s")")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("·")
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
                            .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.inputLine, lineWidth: 1))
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
                        Button(primaryReviewActionLabel) {
                            triggerAcceptFromCard()
                        }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                        .keyboardShortcut(.return, modifiers: [.command])
                    }
                }
            }
        }
        .padding(16)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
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
        let modelLabel = store.stepCards?.modelLabel(forPhase: "build") ?? taskOrDefaultModel(forRole: "build")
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

            TaskBeforeAfterProofLoader(
                store: store,
                row: row,
                screenshots: [],
                compact: false,
                onPinNote: { sendBackOpen = true }
            )

            HStack(spacing: 8) {
                Circle()
                    .fill(review.accept.blockers.isEmpty ? ToolrollPalette.success : ToolrollPalette.danger)
                    .frame(width: 6, height: 6)
                Text(review.accept.blockers.isEmpty ? "Checks passed" : (review.accept.blockers.first ?? "Needs attention"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(review.accept.blockers.isEmpty ? ToolrollPalette.ink : ToolrollPalette.danger)
                    .lineLimit(1)

                if diffFileCount > 0 {
                    Text("·")
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("\(diffFileCount) file\(diffFileCount == 1 ? "" : "s")")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("·")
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
                    .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.inputLine, lineWidth: 1))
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

                Button(primaryReviewActionLabel) {
                    triggerAcceptFromCard()
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .keyboardShortcut(.return, modifiers: [.command])
            }
        }
        .padding(16)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
    }

    private func submitSendBack() {
        let note = sendBackNote
        sendBackNote = ""
        sendBackOpen = false
        Task { await store.sendBackSelectedResult(note: note) }
    }

    private func questionCard(row: WorkRow, question: TaskQuestion) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                StatusChip(tone: .needs, label: "Question")
                cardHeaderMeta(project: row.project, model: store.stepCards?.modelLabel(forPhase: "build"))
                Spacer()
            }

            Text(question.text)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if !question.recap.isEmpty {
                Text(ApprovalPlanDigest.cleanFaceText(question.recap))
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(question.options.enumerated()), id: \.element.id) { idx, opt in
                    Button {
                        if !opt.reversible {
                            confirmIrreversible = CockpitIrreversibleConfirmation(questionId: question.id, option: opt)
                        } else {
                            Task { await store.answerQuestion(questionId: question.id, optionId: opt.id) }
                        }
                    } label: {
                        HStack(alignment: .top, spacing: 8) {
                            if idx < 4 {
                                Text("⌘\(idx + 1)")
                                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 2)
                                    .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(opt.label)
                                        .font(.system(size: 12.5, weight: .semibold))
                                        .foregroundStyle(ToolrollPalette.ink)
                                    if opt.recommended {
                                        Text("Recommended")
                                            .font(.system(size: 10, weight: .semibold))
                                            .foregroundStyle(ToolrollPalette.signal)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1.5)
                                            .background(ToolrollPalette.signalSoft, in: Capsule())
                                    }
                                    if !opt.reversible {
                                        Text("Can't be undone")
                                            .font(.system(size: 10, weight: .semibold))
                                            .foregroundStyle(ToolrollPalette.danger)
                                    }
                                }
                                if !opt.consequence.isEmpty {
                                    Text(opt.consequence)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(opt.recommended ? ToolrollPalette.signal.opacity(0.6) : ToolrollPalette.inputLine, lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(16)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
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
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                }
            }

            HStack(spacing: 8) {
                if stopped.again != nil {
                    Button("Retry") {
                        Task { await store.planAgainSelectedTask() }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                }
                Button("Open Live") {
                    store.taskViewMode = .terminal
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                Button("Discard") {
                    Task { await store.cancelSelectedTask() }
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
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                }
            }

            HStack(spacing: 8) {
                if store.stepCards?.retry != nil {
                    Button("Retry") {
                        Task { await store.retrySelectedTask() }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                } else if store.stepCards?.plan != nil {
                    Button("Retry") {
                        Task { await store.planAgainSelectedTask() }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                }
                Button("Open Live") {
                    store.taskViewMode = .terminal
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                Button("Discard") {
                    Task { await store.cancelSelectedTask() }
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
                Button("Resume") {
                    Task { await store.holdOrResumeSelectedTask() }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                Button("Open Live") {
                    store.taskViewMode = .terminal
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                Button("Discard") {
                    Task { await store.cancelSelectedTask() }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
        .padding(14)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
    }

    private func candidatesSection(taskId: String, candidates: [HandoffCandidate]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Submitted Results")
                    .font(.system(size: 11, weight: .semibold))
                    .textCase(.uppercase)
                    .tracking(0.6)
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
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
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
                            .foregroundStyle(ToolrollPalette.warning)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: 4))
                            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(ToolrollPalette.line, lineWidth: 1))

                        Button("Copy rebase command") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(cmd, forType: .string)
                            store.notice = WorkbenchNotice(kind: .info, message: "Copied `\(cmd)` to clipboard.")
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    }
                } else if candidate.promotedAt == nil {
                    Button("Apply to Task") {
                        Task { await store.promoteCandidate(taskId: taskId, candidateId: candidate.id) }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }

                if candidate.canOpenPr {
                    Button("Open PR") {
                        Task { await store.openCandidatePr(taskId: taskId, candidateId: candidate.id) }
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
        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
    }

    @ViewBuilder
    private func candidateBadge(_ cand: HandoffCandidate) -> some View {
        if let prNum = cand.publication?.prNumber {
            pill("PR #\(prNum)", color: ToolrollPalette.success)
        } else if let state = cand.publication?.state {
            pill("PR \(state)", color: ToolrollPalette.live)
        } else if cand.stale {
            pill("Stale", color: ToolrollPalette.warning)
        } else if let runId = cand.runId {
            let check = cand.liveCheckState ?? cand.checkStatus ?? "promoted"
            let c: Color = (check == "passed") ? ToolrollPalette.success : (check == "failed" ? ToolrollPalette.danger : ToolrollPalette.live)
            pill("Run #\(runId) · \(check)", color: c)
        } else {
            pill("Unverified", color: ToolrollPalette.muted)
        }
    }

    private func pill(_ text: String, color: Color) -> some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 5, height: 5)
            Text(text)
                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                .foregroundStyle(ToolrollPalette.ink)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 2.5)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 4))
        .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(ToolrollPalette.line, lineWidth: 1))
    }

    private func pipelineStepperBar(cards: [StepCard], proxy: ScrollViewProxy) -> some View {
        HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(Array(cards.enumerated()), id: \.element.id) { idx, card in
                        let isAttention = card.needsYou
                        let isDone = (card.mark.isEmpty ? card.state : card.mark).lowercased().contains("done")
                        let isRunning = card.state.lowercased().contains("run") || card.mark.lowercased().contains("run")
                        let isSelectedAgentStep = selectedAgentStepKey == card.key
                        let iconColor: Color = isAttention ? ToolrollPalette.warning : (isRunning ? ToolrollPalette.live : (isDone ? ToolrollPalette.success : ToolrollPalette.muted.opacity(0.6)))
                        Button {
                            handlePipelineStepTap(card, proxy: proxy)
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: stepSymbol(for: card))
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(iconColor)
                                Text(card.label)
                                    .font(.system(size: 11.5, weight: isAttention || isRunning || isSelectedAgentStep ? .semibold : .medium))
                                    .foregroundStyle(isAttention || isRunning || isSelectedAgentStep ? ToolrollPalette.ink : ToolrollPalette.muted)
                                    .lineLimit(1)
                                if let agent = card.agent {
                                    Text("· \(agent.displayLabel)")
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .lineLimit(1)
                                }
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4.5)
                            .background(
                                isAttention || isRunning || isSelectedAgentStep ? Color.white.opacity(0.08) : Color.clear,
                                in: Capsule()
                            )
                            .overlay(
                                Capsule()
                                    .strokeBorder(isAttention || isRunning || isSelectedAgentStep ? ToolrollPalette.inputLine : Color.clear, lineWidth: 1)
                            )
                            .toolrollHoverSurface(cornerRadius: 12, isSelected: false)
                        }
                        .buttonStyle(.plain)
                        .help(stepTooltip(for: card))

                        if idx < cards.count - 1 {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 8, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.muted.opacity(0.4))
                        }
                    }
                }
                .padding(.vertical, 6)
            }

            Button {
                modelPickerInitialRole = "build"
                isModelPickerOpen = true
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: 9.5))
                    Text("Models")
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
            .help("View or change Plan, Build, and Review models for this task")
        }
        .padding(.horizontal, 14)
        .background(ToolrollPalette.paper)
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
                                .lineLimit(1)
                        }
                        if let runId = selectedRunId {
                            Text("Run #\(runId)")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        Spacer()
                        if let at = selectedStep?.at {
                            Text(formatStepTimestamp(at))
                                .font(.system(size: 10.5, design: .monospaced))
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
                        ProgressView()
                            .controlSize(.small)
                        Text(selectedRunId.map { "Loading Run #\($0) activity…" } ?? "Loading agent activity…")
                            .font(.system(size: 12))
                            .foregroundStyle(ToolrollPalette.muted)
                        Spacer()
                    }
                    .padding(14)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
                Circle()
                    .fill(ToolrollPalette.signal)
                    .frame(width: 6, height: 6)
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
                .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
                    .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.inputLine, lineWidth: 1))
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
                        Text("Details")
                            .font(.system(size: 11.5, weight: .medium))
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
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
    }

    private func triggerWorktreeSetupApproval(repoPath: String, command: String) {
        if store.requireApprovalConfirmation {
            if store.isTouchIDEnabled {
                Task {
                    guard let pw = await store.unlockPasswordWithTouchID(reason: "Approve package setup command") else { return }
                    _ = await store.approveProjectWorktreeSetup(repoPath: repoPath, command: command, password: pw)
                }
            } else {
                stepUpPrompt = CockpitStepUpPrompt(
                    kind: .worktreeSetup(repoPath: repoPath, command: command),
                    title: "Approve package setup",
                    message: "Enter your password to allow running this setup command before builds.",
                    confirmLabel: "Approve setup"
                )
            }
            return
        }

        Task {
            let res = await store.approveProjectWorktreeSetupWithStepUp(repoPath: repoPath, command: command, password: "")
            if !res.ok && res.stepUpRequired {
                stepUpPrompt = CockpitStepUpPrompt(
                    kind: .worktreeSetup(repoPath: repoPath, command: command),
                    title: "Approve package setup",
                    message: res.message,
                    confirmLabel: "Approve setup"
                )
            }
        }
    }

    private func resolveSelectedAgentStep(in steps: [StepCard]) -> StepCard? {
        if let key = selectedAgentStepKey, let match = steps.first(where: { $0.key == key }) {
            return match
        }
        if let runId = store.selectedLiveRunId, let match = steps.first(where: { $0.runs.contains(runId) }) {
            return match
        }
        if let running = steps.first(where: { $0.state.lowercased().contains("run") || $0.mark.lowercased().contains("run") }) {
            return running
        }
        if let withRuns = steps.last(where: { !$0.runs.isEmpty }) {
            return withRuns
        }
        return steps.first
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
        let agentName = step?.agent?.displayLabel ?? step.flatMap { assignedModelLabel(forStep: $0.label) } ?? activeBuilderModelLabel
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
                Circle()
                    .fill(hasRan ? ToolrollPalette.muted : ToolrollPalette.muted.opacity(0.45))
                    .frame(width: 6, height: 6)
                Text(hasRan ? "\(stageName) · \(agentName)" : "\(stageName) · Assigned to \(agentName)")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                if let runId {
                    Text("Run #\(runId)")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
                if let cost = step?.costUsd, cost > 0 {
                    Text(String(format: "$%.2f", cost))
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                if let at = step?.at {
                    Text(formatStepTimestamp(at))
                        .font(.system(size: 10.5, design: .monospaced))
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
                            Text(store.isShowingLiveRunDiff ? "Live Diff (\(diff.files.count) \(diff.files.count == 1 ? "file" : "files"))" : "Inspect Diff (\(diff.files.count) \(diff.files.count == 1 ? "file" : "files"))")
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
                    Button("View Full Plan ↗") {
                        store.openTaskArtifact()
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }

                Spacer()
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
    }

    private func activeAgentStatusBanner(row: WorkRow) -> some View {
        let cards = store.stepCards?.cards ?? []
        let activeOrLatestStep = cards.first(where: { $0.state.lowercased().contains("run") || $0.mark.lowercased().contains("run") })
            ?? cards.last(where: { $0.agent != nil })
        let activeAgentName = activeOrLatestStep?.agent?.displayLabel ?? activeBuilderModelLabel
        let activeStage = activeOrLatestStep?.label ?? (row.status == .running ? "Working" : "Agent")
        let isRunning = row.status == .running
        let plannerModel = taskOrDefaultModel(forRole: "plan")
        let builderModel = taskOrDefaultModel(forRole: "build")
        let reviewerModel = taskOrDefaultModel(forRole: "review")

        return VStack(alignment: .leading, spacing: 8) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    activeAgentIdentity(isRunning: isRunning, status: row.status, stage: activeStage, agentName: activeAgentName, at: activeOrLatestStep?.at)
                    Spacer(minLength: 6)
                    roleAgentPillsRow(planner: plannerModel, builder: builderModel, reviewer: reviewerModel)
                }

                VStack(alignment: .leading, spacing: 7) {
                    activeAgentIdentity(isRunning: isRunning, status: row.status, stage: activeStage, agentName: activeAgentName, at: activeOrLatestStep?.at)
                    ScrollView(.horizontal, showsIndicators: false) {
                        roleAgentPillsRow(planner: plannerModel, builder: builderModel, reviewer: reviewerModel)
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
            Circle()
                .fill(isRunning ? ToolrollPalette.live : (status == .needs ? ToolrollPalette.warning : ToolrollPalette.success))
                .frame(width: 7, height: 7)
            Text(isRunning ? "\(stage) · \(agentName)" : "Last run: \(stage) · \(agentName)")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(1)
            if let at {
                Text(formatStepTimestamp(at))
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
            }
        }
    }

    private func roleAgentPillsRow(planner: String?, builder: String?, reviewer: String?) -> some View {
        HStack(spacing: 5) {
            if let p = planner, !p.isEmpty {
                roleAgentPill(prefix: "Plan", model: p, roleKey: "plan")
            }
            if let b = builder, !b.isEmpty {
                roleAgentPill(prefix: "Build", model: b, roleKey: "build")
            }
            if let r = reviewer, !r.isEmpty {
                roleAgentPill(prefix: "Review", model: r, roleKey: "review")
            }
        }
    }

    private func roleAgentPill(prefix: String, model: String, roleKey: String) -> some View {
        Button {
            modelPickerInitialRole = roleKey
            isModelPickerOpen = true
        } label: {
            HStack(spacing: 4) {
                Text(prefix)
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                Text(model)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .toolrollHoverSurface(cornerRadius: 4)
            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(ToolrollPalette.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .help("Change \(prefix) model (Claude, Gemini, or Codex)")
    }

    @ViewBuilder
    private func liveRunControlButtons(runId: Int) -> some View {
        let paused = store.isRunPaused(runId: runId)
        HStack(spacing: 6) {
            Button {
                Task { await store.pauseOrResumeSelectedRun() }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: paused ? "play.fill" : "pause.fill")
                        .font(.system(size: 9, weight: .semibold))
                    Text(paused ? "Resume" : "Pause")
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(paused ? ToolrollPalette.signal : ToolrollPalette.ink)
                .padding(.horizontal, 8)
                .frame(height: 22)
                .background(
                    paused ? ToolrollPalette.signalSoft : ToolrollPalette.paper,
                    in: Capsule()
                )
                .overlay(
                    Capsule().strokeBorder(
                        paused ? ToolrollPalette.signal.opacity(0.35) : ToolrollPalette.line,
                        lineWidth: 1
                    )
                )
            }
            .buttonStyle(.plain)
            .help(paused ? "Resume paused build" : "Pause active build without stopping")

            Button {
                Task { await store.stopSelectedTask() }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 8.5, weight: .semibold))
                    Text("Stop")
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(ToolrollPalette.danger)
                .padding(.horizontal, 8)
                .frame(height: 22)
                .background(ToolrollPalette.danger.opacity(0.08), in: Capsule())
                .overlay(Capsule().strokeBorder(ToolrollPalette.danger.opacity(0.28), lineWidth: 1))
            }
            .buttonStyle(.plain)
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
                        Circle()
                            .fill(isRunning ? (runId.map { store.isRunPaused(runId: $0) } == true ? ToolrollPalette.signal : ToolrollPalette.live) : ToolrollPalette.muted)
                            .frame(width: 6, height: 6)
                        Text(step?.label ?? "Agent")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink)
                        if let agentLabel = step?.agent?.displayLabel {
                            Text("· \(agentLabel)")
                                .font(.system(size: 11, design: .monospaced))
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
                                        .font(.system(size: 10.5, design: .monospaced))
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
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        if !subagents.isEmpty {
                            Text(subagents.count == 1 ? "1 helper" : "\(subagents.count) helpers")
                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.signal)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(ToolrollPalette.signalSoft, in: Capsule())
                        }
                        Spacer()
                        if isRunning, let activeLiveRunId = store.stepCards?.liveRun {
                            liveRunControlButtons(runId: activeLiveRunId)
                        }
                        if let cost = step?.costUsd, cost > 0 {
                            Text(String(format: "$%.2f", cost))
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        if let at = step?.at {
                            Text(formatStepTimestamp(at))
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                    }
                    HairlineDivider()
                        .padding(.bottom, 2)
                }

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
                                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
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
                                    .font(.system(size: 11, design: .monospaced))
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
                                .font(.system(size: 11, weight: .medium, design: .monospaced))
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
                                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                .foregroundStyle(ok ? ToolrollPalette.muted : ToolrollPalette.danger)
                            Text(lines.joined(separator: " · "))
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                                .lineLimit(1)
                        }
                        .padding(.leading, 8)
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
                            .foregroundStyle(ToolrollPalette.muted.opacity(0.8))
                        Text("Shell commands are hidden by project privacy")
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted)
                        Text("·")
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted.opacity(0.6))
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
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
        }
    }

    private func nestedSubagentsSection(_ subagents: [LiveSubagentItem]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.turn.down.right")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.signal)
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
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                            Spacer(minLength: 4)
                            Text(sub.status == .running ? "Live" : (sub.status == .failed ? "Failed" : "Done"))
                                .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                                .foregroundStyle(
                                    sub.status == .running
                                        ? ToolrollPalette.signal
                                        : (sub.status == .failed ? ToolrollPalette.danger : ToolrollPalette.muted)
                                )
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(
                                    sub.status == .running ? ToolrollPalette.signalSoft : ToolrollPalette.ground,
                                    in: Capsule()
                                )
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
                                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                            .foregroundStyle(ToolrollPalette.muted)
                                        Text(summary)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(ToolrollPalette.ink)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        if let out = outputPreview.first, !out.isEmpty {
                                            Text("· \(out)")
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(ToolrollPalette.muted)
                                                .lineLimit(1)
                                        }
                                    }
                                case .hiddenSteps(_, let kind, let count, let failedCount, let runningCount):
                                    Text(LiveActivityItem.hiddenStepLabel(kind: kind, count: count, failedCount: failedCount, runningCount: runningCount))
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.muted)
                                case .output(_, let ok, let lines):
                                    Text("\(ok ? "✓" : "✗") \(lines.joined(separator: " · "))")
                                        .font(.system(size: 10.5, design: .monospaced))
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
                            sub.status == .running ? ToolrollPalette.signal.opacity(0.28) : ToolrollPalette.line,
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
        case .running:
            Circle()
                .fill(ToolrollPalette.live)
                .frame(width: 6, height: 6)
        case .succeeded:
            Image(systemName: "checkmark")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.muted)
        case .failed:
            Image(systemName: "xmark")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.danger)
        case .completed:
            Circle()
                .fill(ToolrollPalette.muted.opacity(0.5))
                .frame(width: 5, height: 5)
        }
    }

    private func stepsSection() -> some View {
        let cards = store.stepCards?.cards ?? []
        let hasAttentionStep = cards.contains(where: \.needsYou)
        let isExpanded = showAllSteps || hasAttentionStep || cards.count <= 2

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.14)) {
                    showAllSteps.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                    Text("Steps (\(cards.count))")
                        .font(.system(size: 11, weight: .semibold))
                        .textCase(.uppercase)
                        .tracking(0.6)
                        .foregroundStyle(ToolrollPalette.muted)
                    if !isExpanded && !cards.isEmpty {
                        Text("· " + cards.map(\.label).joined(separator: " → "))
                            .font(.system(size: 11.5))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                    }
                    Spacer()
                    if let headline = store.stepCards?.headline, !headline.isEmpty, isExpanded {
                        Text(headline)
                            .font(.system(size: 11.5))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                if !cards.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(Array(cards.enumerated()), id: \.element.id) { idx, card in
                            stepRow(card)
                            if idx < cards.count - 1 {
                                HairlineDivider()
                            }
                        }
                    }
                    .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(ToolrollPalette.line, lineWidth: 1)
                    )
                } else {
                    Text("No step timeline recorded yet.")
                        .font(.system(size: 12.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(.vertical, 6)
                }
            }
        }
    }

    private func stepRow(_ card: StepCard) -> some View {
        let isExpanded = expandedSteps.contains(card.id) || card.needsYou
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                if expandedSteps.contains(card.id) {
                    expandedSteps.remove(card.id)
                } else {
                    expandedSteps.insert(card.id)
                }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: stepSymbol(for: card))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(stepColor(for: card))
                        .frame(width: 16, alignment: .center)

                    Text(card.label)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)

                    if let badge = stepStateBadge(for: card) {
                        Text(badge)
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(stepColor(for: card))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 4))
                            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                    }

                    if let agent = card.agent {
                        Text("\(agent.provider)\(agent.model.map { " · \($0)" } ?? "")")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.muted)
                    }

                    Spacer()

                    if let cost = card.costUsd, cost > 0 {
                        Text(String(format: "$%.2f", cost))
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    if let at = card.at {
                        Text(formatStepTimestamp(at))
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if !card.sentence.isEmpty {
                Text(card.sentence)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(isExpanded ? nil : 2)
                    .padding(.leading, 26)
                    .textSelection(.enabled)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .toolrollHoverSurface(cornerRadius: 4)
    }

    private func stepSymbol(for card: StepCard) -> String {
        let m = (card.mark.isEmpty ? card.state : card.mark).lowercased()
        if m.contains("done") || m.contains("pass") || m.contains("ok") || m == "✓" {
            return "checkmark.circle.fill"
        }
        if m.contains("stuck") || m.contains("fail") || m.contains("err") || m.contains("stop") {
            return "exclamationmark.triangle.fill"
        }
        if m.contains("skip") || m.contains("cancel") {
            return "minus.circle"
        }
        if m.contains("run") || m.contains("work") || m.contains("active") || m.contains("live") {
            return "record.circle"
        }
        if card.needsYou || m.contains("need") || m.contains("wait") {
            return "exclamationmark.circle.fill"
        }
        return "circle"
    }

    private func stepColor(for card: StepCard) -> Color {
        let m = (card.mark.isEmpty ? card.state : card.mark).lowercased()
        if m.contains("done") || m.contains("pass") || m.contains("ok") || m == "✓" {
            return ToolrollPalette.success
        }
        if m.contains("stuck") || m.contains("fail") || m.contains("err") {
            return ToolrollPalette.danger
        }
        if m.contains("run") || m.contains("work") || m.contains("active") {
            return ToolrollPalette.live
        }
        if card.needsYou || m.contains("need") || m.contains("wait") {
            return ToolrollPalette.warning
        }
        return ToolrollPalette.muted
    }

    private func stepStateBadge(for card: StepCard) -> String? {
        let raw = card.mark.trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.count >= 2 else { return nil }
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
        taskOrDefaultModel(forRole: "build") ?? store.modelsRead.roles.first?.words ?? "Models"
    }

    private func taskOrDefaultModel(forRole role: String) -> String? {
        store.stepCards?.modelLabel(forPhase: role) ?? store.modelsRead.roles.first(where: { $0.key == role })?.words
    }

    private func steerDraftBinding(for taskId: String) -> Binding<String> {
        Binding(
            get: { store.taskSteerDrafts[taskId] ?? "" },
            set: { store.taskSteerDrafts[taskId] = $0 }
        )
    }

    private func steerAttachments(for taskId: String) -> [ComposerAttachment] {
        store.taskSteerAttachments[taskId] ?? []
    }

    private func addSteerAttachments(_ incoming: [ComposerAttachment], for taskId: String) {
        var list = store.taskSteerAttachments[taskId] ?? []
        appendUniqueAttachments(incoming, to: &list)
        store.taskSteerAttachments[taskId] = list
    }

    private func removeSteerAttachment(_ id: UUID, for taskId: String) {
        var list = store.taskSteerAttachments[taskId] ?? []
        list.removeAll { $0.id == id }
        store.taskSteerAttachments[taskId] = list
    }

    private func canSubmitSteer(for taskId: String) -> Bool {
        let text = store.taskSteerDrafts[taskId] ?? ""
        return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !steerAttachments(for: taskId).isEmpty
    }

    private func composerBar(taskId: String) -> some View {
        let taskAttachments = steerAttachments(for: taskId)
        let canSubmit = canSubmitSteer(for: taskId)
        return VStack(alignment: .leading, spacing: 8) {
            if !taskAttachments.isEmpty {
                ComposerAttachmentStrip(attachments: taskAttachments) { removedId in
                    removeSteerAttachment(removedId, for: taskId)
                }
            }

            HStack(spacing: 8) {
                ComposerAttachMenuButton(
                    compact: true,
                    onAddAttachments: { incoming in
                        addSteerAttachments(incoming, for: taskId)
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
                    .frame(minWidth: 110)
                    .onSubmit {
                        submitSteer(taskId: taskId)
                    }

                Button {
                    isModelPickerOpen.toggle()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "cpu")
                            .font(.system(size: 10))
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
                    .background(Color.white.opacity(0.07), in: Capsule())
                    .overlay(Capsule().strokeBorder(Color.white.opacity(0.10), lineWidth: 1))
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .contentShape(Capsule())
                .fixedSize()
                .popover(isPresented: $isModelPickerOpen, arrowEdge: .top) {
                    ModelPickerPopover(store: store, initialRoleKey: modelPickerInitialRole, taskId: taskId, onDismiss: { isModelPickerOpen = false })
                }

                Button {
                    submitSteer(taskId: taskId)
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(ToolrollPalette.inverseInk)
                        .frame(width: 26, height: 26)
                        .background(
                            canSubmit
                                ? ToolrollPalette.ink
                                : ToolrollPalette.muted.opacity(0.32),
                            in: Circle()
                        )
                }
                .buttonStyle(.plain)
                .disabled(!canSubmit)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .toolrollGlassPanel(cornerRadius: taskAttachments.isEmpty ? 20 : 16, interactive: true)
        .overlay(
            RoundedRectangle(cornerRadius: taskAttachments.isEmpty ? 20 : 16, style: .continuous)
                .strokeBorder(
                    isComposerDropTargeted ? ToolrollPalette.live : Color.clear,
                    style: StrokeStyle(lineWidth: 1.5, dash: [5, 4])
                )
        )
        .shadow(color: Color.black.opacity(0.28), radius: 14, y: 4)
        .onComposerPaste(isActive: steerFocused) { incoming in
            addSteerAttachments(incoming, for: taskId)
        }
        .onDrop(of: ComposerDropHelper.acceptedTypes, isTargeted: $isComposerDropTargeted) { providers in
            ComposerDropHelper.handleDrop(providers: providers) { incoming in
                addSteerAttachments(incoming, for: taskId)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 14)
    }

    private func submitSteer(taskId: String) {
        guard canSubmitSteer(for: taskId) else { return }
        let draft = store.taskSteerDrafts[taskId] ?? ""
        let list = steerAttachments(for: taskId)
        let composed = ComposerAttachmentStore.composeSubmission(text: draft, attachments: list)
        store.taskSteerDrafts[taskId] = ""
        store.taskSteerAttachments[taskId] = []
        Task { await store.steerTask(taskId: taskId, note: composed.combinedMessage) }
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            Text("Select a task from the inbox")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
            Text("Press ⌘N to file a new task, or ⌘K to jump across tasks and actions.")
                .font(.system(size: 12.5))
                .foregroundStyle(ToolrollPalette.muted)
            Button("+ New Task") {
                store.isNewTaskSheetOpen = true
            }
            .buttonStyle(KitButtonStyle(.primary))
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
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
