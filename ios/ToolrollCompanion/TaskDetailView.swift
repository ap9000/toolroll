import SwiftUI
import enum ToolrollShared.EngineLink
import ToolrollCompanionCore
import ToolrollSharedUI
import struct ToolrollShared.FeedbackNote

struct TaskDetailView: View {
    let appState: CompanionAppState
    let taskId: String
    var linkedRun: Int?
    @State private var resultSelection = LinkedResultSelection.loading
    @State private var loadedTask: String?
    private var visibleOpening: String? {
        guard loadedTask == taskId, steps.phase == .loaded, steps.failure == nil, liveSheet == nil, finishItem == nil, exceptionTarget == nil,
              let cards = steps.value, cards.task.id == taskId || cards.task.root == taskId else { return nil }
        return cards.opening
    }

    @State private var liveSheet: LiveSheet?
    @State private var showFiles = false
    @State private var showDetails = false
    @State private var showFullPlan = false
    @State private var showHistory = false
    @State private var refreshed = 0
    @State private var actionSuccessCount = 0
    @State private var showOpenOnMac = false
    @State private var exceptionTarget: ExceptionTarget?
    @State private var finishItem: FinishSheetItem?
    @State private var answerNote = ""
    @State private var liveDraft = ""
    @State private var draftQuestion: Int?
    @State private var recoverySettings: SettingsPage?
    @State private var acceptedAnswer: AcceptedAnswer?
    @State private var sendingQuestion: Int?
    @State private var showSteps = false
    @State private var decisionNote = ""
    @State private var changingPlan = false
    @State private var approvedFlash = false
    @State private var doneToast = "Approved"
    @State private var confirmIrreversibleOption: StepQuestion.Option?
    @State private var writingRetry = false
    @State private var retryNote = ""
    @State private var retryTarget: StepRetry?
    @State private var showReleaseChanges = false
    /// The result a Send back was opened for (its run and revision source, pinned at the tap).
    @State private var sendBackTarget: SendBackTarget?
    @State private var deciding: StepRecovery?
    @State private var answered = 0
    @State private var decisionReason = ""
    /// The current result's saved evidence, as its section loaded it: the failure above it is said from the same read.
    @State private var resultEvidence: TaskResultEvidence?
    @State private var showHandoff = false
    @State private var showFullReport = false
    @ScaledMetric(relativeTo: .footnote) private var termLabelWidth: CGFloat = 62
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.inThreadsTab) private var inThreadsTab
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openRoute) private var openRoute
    @Environment(\.replaceTaskRoute) private var replaceTaskRoute

    static let handoffActivity = "dev.toolroll.ios.task"

    private struct AcceptedAnswer {
        let id: Int
        let agent: String
        let label: String
        var nextTask: String?
    }

    struct LiveSheet: Identifiable {
        let run: Int
        var id: Int { run }
    }

    /// The result a Send back names: the run and the revision source the review read, never whatever is current later.
    struct SendBackTarget: Identifiable {
        let run: Int
        let source: String
        var decision: StepRecovery?
        var id: Int { run }
    }

    /// The result an exception sheet was opened for (Codex C3: it never submits for another one).
    struct ExceptionTarget: Identifiable {
        let pin: PinnedResult
        var id: String { "\(pin.run):\(pin.receipt)" }
    }

    private var row: WorkRow? { appState.row(taskId) }
    private var steps: Loadable<StepCards> { appState.steps(taskId) }
    private var diff: Loadable<ResultDiff> { appState.diff(taskId) }
    private var next: NextStep {
        // The Needs you refresh drops the answered row from the list but may leave it in the task cache.
        if let acceptedAnswer, steps.value?.question?.id == acceptedAnswer.id { return .none }
        let stale = acceptedAnswer != nil && row?.need?.ask == .answer
            && (row?.need?.question == nil || row?.need?.question?.id == acceptedAnswer?.id)
        return NextStep(row: stale ? nil : row, steps: steps.value, diff: diff.value, supportsWorkV2: appState.supportsWorkV2,
                        stepsCurrent: steps.failure == nil)
    }

    /// True from the list row alone, so the shelf doesn't open and then close while the steps load.
    private var asksSomething: Bool {
        switch next {
        case .approvePlan, .answerQuestion, .reviewChanges, .unblockTask: true
        case .watchLive, .viewChanges: false
        case .none: steps.value == nil && row?.need != nil
        }
    }

    private var showsProgress: Bool {
        if case .watchLive = next { return true }
        return waitingToContinue
    }

    private var sendingAnswer: Bool { sendingQuestion != nil }
    private var waitingForAnswer: Bool { next == .answerQuestion && (activeQuestion != nil || liveAsk != nil) }
    /// The answer is saved but the agent hasn't started again. The stages and steps stay on screen.
    private var waitingToContinue: Bool { acceptedAnswer != nil && next == .none && checkIssue == nil && row?.kind != .done }
    private var checkIssue: WorkCheck? { row?.checkIssue(steps.value) ?? steps.value?.check }

    private var tile: LiveFleetTile? {
        let run = steps.value?.liveRun ?? (waitingForAnswer || waitingToContinue ? steps.value?.latestRun ?? row?.threadRun : nil)
        return run.flatMap { appState.threadTile(run: $0) }
    }

    private var agent: String? {
        let current = steps.value?.cards?.first { $0.state == .current || $0.mark == .live }
        let thread = row?.threadRun == nil || row?.threadRun == (steps.value?.liveRun ?? steps.value?.latestRun)
            ? row?.threadAgent : nil
        return ThreadCard.agentName(tile?.provider) ?? ThreadCard.agentName(thread) ?? ThreadCard.agentName(current?.agent?.provider)
    }
    private var notice: TaskNotice? { appState.notice(for: taskId) }
    @State private var updateProblem: String?
    private var isDemoDone: Bool { appState.demoDoneTasks.contains(taskId) }
    private var activeQuestion: StepQuestion? { steps.value?.question }
    private var liveAsk: AgentQuestion? {
        guard activeQuestion == nil, let ask = steps.value?.agentQuestion, ask.closed == nil else { return nil }
        return ask
    }
    private var closedAsk: AgentQuestion? {
        guard activeQuestion == nil, let ask = steps.value?.agentQuestion, ask.closed != nil,
              steps.value?.review.map({ $0.run == ask.run }) ?? true else { return nil }
        return ask
    }
    /// Open pull request, Merge or Land: the console's next step once a result is ready or accepted (FinishViews.swift).
    private var finishOffer: FinishOffer? {
        guard steps.value?.movedToRoadmap == nil && row?.movedToRoadmap == nil else { return nil }
        return FinishOffer.from(steps.value?.finish, task: taskId, review: steps.value?.review, behind: steps.value?.behindMain, phoneMerge: appState.supportsChangeSessions)
    }
    private var hasDecisionCard: Bool { next == .approvePlan && !isRelease && steps.value?.waitingTerms?.decision != nil }
    /// A release waiting for its person: shown as the Mac's release card (`release.card`), never the plan's Approve.
    private var isRelease: Bool { steps.value?.approvesRelease == true }
    private var releaseCard: ReleaseCard? { appState.releaseCards[taskId] }

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("TaskDetailView")
            DebugScrollBenchMetrics.mark("TaskDetailView.body")
            #endif
        }()
        if let run = linkedRun, resultSelection == .loading {
            ProgressView("Loading result…").task {
                let scope = appState.chatScope
                await appState.loadResult(taskId)
                guard !Task.isCancelled, scope == appState.chatScope else { return }
                let result = appState.result(taskId)
                resultSelection.resolve(run: run, latest: result.value?.run, failed: result.failure != nil)
            }
        } else if let run = linkedRun, resultSelection == .historical {
            ScrollView {
                VStack(alignment: .leading, spacing: DesignTokens.spaceLg) {
                    Text("Build #\(run)").font(DesignTokens.typeTitle2)
                    if appState.supportsResultEvidence {
                        ResultEvidenceSection(appState: appState, task: taskId, run: run, latestRun: nil, onDemand: true)
                    } else {
                        Text("This Mac can’t show earlier builds here.")
                    }
                    Button("Open current task") { resultSelection = .current }
                        .frame(minHeight: DesignTokens.targetTouch)
                }
                .padding(DesignTokens.phoneGutter)
            }
            .phoneTitle("Result")
        } else {
            currentTask
        }
    }

    private var currentTask: some View {
        ScrollViewReader { proxy in
            ShelfThreadScroll(proxy) {
                VStack(alignment: .leading, spacing: 14) {
                    if waitingForAnswer {
                        Text(verbatim: title).font(.callout).foregroundStyle(Color.primary.opacity(0.74))
                            .fixedSize(horizontal: false, vertical: true)
                    } else if !hasDecisionCard {
                        if let ask = steps.value?.resultAsk, ask.act != "task" || steps.value?.retry != nil {
                            Text(verbatim: ask.sentence).font(DesignTokens.typeHeadline)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("result.ask")
                        } else { statusLine }
                        Text(isRelease ? (releaseCard?.title ?? title) : title)
                            .font(.title2.bold())
                            .foregroundStyle(ToolrollTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityAddTraits(.isHeader)
                    }

                    if let overlap = tile?.fileOverlap ?? steps.value?.fileOverlap {
                        Text(verbatim: overlap).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    if let failure = steps.failure, steps.value == nil {
                        loadFailure(failure)
                    } else if steps.value == nil {
                        HStack { Spacer(); ProgressView(); Spacer() }
                            .padding(.vertical, 32)
                    }
                    if appState.isOffline, steps.value != nil {
                        StaleDataBanner(lastUpdated: appState.lastUpdated)
                    }

                    if !hasDecisionCard { pageCards }
                    if showsProgress, let cards = steps.value { stages(cards) }
                    if let acceptedAnswer, !waitingForAnswer { answerReceipt(acceptedAnswer) }
                    if !waitingForAnswer, closedAsk == nil, let messages = steps.value?.messages {
                        TaskMessages(messages: messages.filter { !$0.answer || acceptedAnswer == nil })
                    }
                    bodyContent
                    if !pinTaskActions && sendBackTarget == nil && !writingRetry { dock(proxy: proxy) }
                }
                // A short page (a title and nothing loaded yet) still fills the screen's width.
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .environment(\.showsStaleData, appState.isOffline)
            .refreshable {
                await appState.loadTask(taskId)
                if isRelease { await appState.loadReleaseCard(taskId, again: true) }
                if steps.phase == .loaded { refreshed += 1 }
            }
            .sensoryFeedback(.success, trigger: refreshed)
            .overlay(alignment: .bottom) {
                if approvedFlash {
                    DoneToast(text: doneToast)
                        .padding(.bottom, 28)
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                }
            }
            .animation(.spring(response: 0.3, dampingFraction: 0.8), value: approvedFlash)
            .sensoryFeedback(.success, trigger: actionSuccessCount)
            .scrollDismissesKeyboard(.interactively)
            .scrollPauseGate(appState.scrollGate, surface: "task:\(taskId)")
            .composerBar {
                VStack(spacing: 6) {
                    PhoneLiveShelf(app: appState, decision: pinDecisionActions && (waitingForAnswer || next == .approvePlan),
                                   folded: asksSomething).equatable()
                        .frame(maxWidth: 680)
                        .padding(.horizontal, 12)
                    if let target = sendBackTarget {
                        SendBackComposer(review: DiffReviews.shared.review(task: taskId, run: target.run, app: appState),
                                         current: isCurrent(target), cancel: { sendBackTarget = nil }) { await sendBack(target) }
                    } else if writingRetry {
                        retryComposer
                    } else {
                        if pinTaskActions { dock(proxy: proxy) }
                    }
                }
            }
        }
        .overlay(alignment: .top) { SigningBanner(wording: appState.signingWording) }
        .discardingLinks()
        .navigationBarTitleDisplayMode(.inline)
        // By where this page lives, not the tab on show: a task left open in Threads would hide the dock everywhere.
        .toolbar(inThreadsTab ? .visible : .hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                SessionTitle { unlocked in
                    if unlocked {
                        Text(title).font(.headline).lineLimit(1)
                    } else {
                        ThreadBreadcrumbView(project: headerProject, title: title,
                                             subtitle: steps.value?.latestRun.map { "#\($0)" }, compact: true)
                    }
                }
            }
            ToolbarItem(placement: .topBarTrailing) { AskLeadButton(appState: appState, taskId: taskId, title: title) }
        }
        .background(VisibleThread(app: appState, opening: visibleOpening))
        .onDisappear { loadedTask = nil }
        .task(id: "\(taskId)#\(appState.refreshTick)") {
            await appState.loadTask(taskId, quiet: steps.value != nil)
            if !Task.isCancelled { loadedTask = taskId }
            if steps.value?.liveRun != nil || waitingForAnswer || waitingToContinue { await appState.loadLiveFleet() }
            if appState.passkeyStatus == nil {
                await appState.refreshPasskeyStatus()
            }
            #if DEBUG
            if appState.debugScreen == "openLive" {
                appState.debugScreen = nil
                if case .watchLive(let run) = next { liveSheet = LiveSheet(run: run) }
            }
            if appState.debugScreen == "finish", case .act(_, let request, _, _)? = finishOffer {
                appState.debugScreen = nil
                finishItem = FinishSheetItem(request: request)
            }
            if appState.debugScreen == "exception", let review = steps.value?.review {
                appState.debugScreen = nil
                exceptionTarget = ExceptionTarget(pin: PinnedResult(review))
            }
            #endif
        }
        .task(id: taskId) {
            // The stream joins this task's room while it is on show; a timed read runs only while the stream is down.
            appState.focusLiveTask(taskId)
            while !Task.isCancelled {
                try? await Task.sleep(for: appState.fallbackPoll(legacy: 15))
                guard !Task.isCancelled else { return }
                if appState.needsTimedRefresh { await appState.loadTask(taskId, quiet: true) }
            }
        }
        .background {
            TaskLiveTickObserver(taskBox: appState.taskBox(taskId)) {
                guard appState.canAutoRefresh else { return }
                Task { await appState.loadTask(taskId, quiet: true) }
            }
        }
        .onDisappear { appState.unfocusLiveTask(taskId) }
        .cancelAlertOnPresentation(deciding != nil || sendBackTarget != nil || recoverySettings != nil || writingRetry)
        .sheet(isPresented: Binding(get: { recoverySettings != nil }, set: { if !$0 { recoverySettings = nil } }), onDismiss: {
            Task { await appState.loadTask(taskId, quiet: true) }
        }) {
            SettingsView(appState: appState, initialPage: recoverySettings)
        }
        .onChange(of: liveAsk?.id, initial: true) { _, id in
            if let id, id != draftQuestion {
                liveDraft = ""
                draftQuestion = id
            }
        }
        .onChange(of: activeQuestion?.id) { _, id in
            if let id, id != acceptedAnswer?.id {
                answerNote = ""
                acceptedAnswer = nil
            }
            showSteps = false
            confirmIrreversibleOption = nil
        }
        .onChange(of: appState.chatScope) { _, _ in
            deciding = nil
            decisionReason = ""
            exceptionTarget = nil
            resultEvidence = nil
            sendBackTarget = nil
            acceptedAnswer = nil
            sendingQuestion = nil
            liveDraft = ""
            draftQuestion = nil
            answerNote = ""
            confirmIrreversibleOption = nil
        }
        .sheet(isPresented: Binding(get: { deciding != nil }, set: { if !$0 { deciding = nil } })) {
            NavigationStack {
                if let request = deciding, let cards = steps.value, cards.recovery == request, cards.resultAsk?.act == "decide",
                   let one = cards.decisions.first(where: { $0.id == request.finding }) {
                    decisionSheet(cards, request, one).id(one.id)
                } else {
                    ContentUnavailableView("This finding changed", systemImage: "arrow.clockwise", description: Text("Close this sheet and review the latest result."))
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { deciding = nil } } }
                }
            }
            .presentationDragIndicator(.visible)
        }
        .onChange(of: taskId) { _, _ in
            deciding = nil
            acceptedAnswer = nil
            sendingQuestion = nil
            liveDraft = ""
            draftQuestion = nil
            confirmIrreversibleOption = nil
            showSteps = false
            writingRetry = false
            retryNote = ""
            retryTarget = nil
            sendBackTarget = nil
            resultEvidence = nil
            answerNote = ""
            decisionNote = ""
            showFullPlan = false
            showFiles = false
            showDetails = false
            showHistory = false
            showHandoff = false
            showFullReport = false
        }
        .onChange(of: steps.value?.review) { _, review in
            // The exception sheet is pinned to the result it showed: a new result closes it, nothing is submitted.
            if let target = exceptionTarget, !target.pin.isCurrent(review) {
                exceptionTarget = nil
                appState.noteResultChanged(task: taskId)
            }
        }
        .onChange(of: steps.value?.waitingTerms?.key) { old, new in
            // A confirmation or failure belongs to the plan it was about; a newer plan clears it (a stale notice
            // stays: it explains the change).
            if old != nil, new != old, notice?.kind != .changed { appState.clearNotice(for: taskId) }
        }
        .onDisappear {
            if notice?.kind == .confirmed { appState.clearNotice(for: taskId) }
        }
        .fullScreenCover(item: $liveSheet) { sheet in
            LiveWatchView(appState: appState, taskId: taskId, run: sheet.run, title: title, steer: steps.value?.steer)
        }
        .confirmationDialog(
            confirmIrreversibleOption.map { "“\($0.label)” can't be undone" } ?? "Confirm answer",
            isPresented: Binding(get: { confirmIrreversibleOption != nil }, set: { if !$0 { confirmIrreversibleOption = nil } }),
            titleVisibility: .visible
        ) {
            if let opt = confirmIrreversibleOption, let q = activeQuestion {
                Button("Confirm and send", role: .destructive) {
                    confirmIrreversibleOption = nil
                    sendAnswer(q, option: opt, confirm: true)
                }
            }
            Button("Cancel", role: .cancel) { confirmIrreversibleOption = nil }
        } message: {
            if let opt = confirmIrreversibleOption {
                Text(opt.consequence.isEmpty ? "This choice can't be reversed once the agent continues." : opt.consequence)
            }
        }
        .sheet(item: $finishItem) { item in
            FinishSheet(appState: appState, request: item.request, hasHandoff: handoffURL != nil) { showOpenOnMac = true }
        }
        .sheet(item: $exceptionTarget) { target in
            ExceptionAcceptSheet(
                title: title,
                pin: target.pin,
                blockers: steps.value?.review?.accept?.blockers ?? [],
                inFlight: appState.actionInFlight
            ) { note in
                // Only for the pinned result, and only while it's still the task's current result.
                guard target.pin.isCurrent(steps.value?.review) else {
                    exceptionTarget = nil
                    appState.noteResultChanged(task: taskId)
                    return
                }
                exceptionTarget = nil
                Task {
                    let intent = ApprovalIntent.accept(task: taskId, runId: target.pin.run, receiptDigest: target.pin.receipt, note: note, publish: false)
                    if await appState.perform(intent) { actionSuccessCount += 1 }
                }
            }
        }
        .alert("Check this task", isPresented: Binding(
            get: { appState.outcomeUnknownMessage != nil },
            set: { if !$0 { appState.outcomeUnknownMessage = nil } }
        )) {
            Button("Refresh") {
                appState.outcomeUnknownMessage = nil
                Task { await appState.loadTask(taskId) }
            }
            Button("OK", role: .cancel) { appState.outcomeUnknownMessage = nil }
        } message: {
            Text(appState.outcomeUnknownMessage ?? "")
        }
        .userActivity(Self.handoffActivity, isActive: handoffURL != nil) { activity in
            activity.title = title
            activity.webpageURL = handoffURL
            activity.isEligibleForHandoff = true
            activity.isEligibleForSearch = false
            activity.isEligibleForPublicIndexing = false
        }
        .confirmationDialog("Open on your Mac", isPresented: $showOpenOnMac, titleVisibility: .visible) {
            if let url = handoffURL {
                Button("Copy link") { UIPasteboard.general.url = url }
            }
            Button("OK", role: .cancel) {}
        } message: {
            Text("Your Mac shows this task in its Dock as a Handoff icon. Click it to open the task in Toolroll, or copy the link.")
        }
    }

    @ViewBuilder
    private var bodyContent: some View {
        if let moved = steps.value?.movedToRoadmap {
            movedToRoadmapCard(moved)
            if let cards = steps.value { historySection(cards) }
        } else if let ask = liveAsk, let cards = steps.value {
            liveQuestion(ask, cards)
            historySection(cards)
        } else if let request = steps.value?.recovery, next == .unblockTask {
            Text(request.summary).fixedSize(horizontal: false, vertical: true)
            if let cards = steps.value, request.kind != "archive" { historySection(cards) }
        } else if next == .approvePlan, isRelease {
            releaseContent
        } else if next == .approvePlan, let cards = steps.value, let terms = cards.waitingTerms {
            decideContent(terms: terms, cards: cards)
        } else if let question = activeQuestion, next == .answerQuestion {
            questionContent(question)
            if let cards = steps.value { historySection(cards) }
        } else if let cards = steps.value, next == .reviewChanges {
            closedQuestion(cards)
            reviewContent(cards)
            reviewHandoff(cards)
            findingsSection(cards)
            taskTerminalRow(cards)
            changesSection.id("changes")
            historySection(cards)
        } else if let cards = steps.value {
            if showsProgress {
                if let tile, let items = tile.planSteps {
                    PlanProgress(items, agent: agent, asking: tile.state == "needs-you" && acceptedAnswer == nil,
                                 paused: waitingToContinue || appState.isOffline || tile.isQuietOrOffline || tile.state != "working")
                        .padding(.horizontal, 16).padding(.vertical, 8).card(radius: 16)
                }
            } else if acceptedAnswer == nil && closedAsk == nil && problemNotes(cards).isEmpty {
                subtitleLine
            }
            closedQuestion(cards)
            if !showsProgress { nowSection(cards) }
            // A finished result that isn't ready (its check failed) still shows what it saved.
            if cards.liveRun == nil, cards.latestRun != nil {
                ResultEvidenceSection(appState: appState, task: taskId, run: nil, latestRun: cards.latestRun)
            }
            if cards.liveRun == nil, cards.waiting == nil {
                resultSection
                findingsSection(cards)
            }
            if showsProgress {
                historySection(cards)
                changesSection.id("changes")
            } else {
                taskTerminalRow(cards)
                changesSection.id("changes")
                historySection(cards)
            }
        }
    }

    private var pageCards: some View {
        CanvasPageCards(app: appState, place: .task(taskId), running: steps.value?.liveRun != nil)
            .id(appState.canvasSession + taskId)
    }

    private var handoffURL: URL? { appState.handoffURL(task: taskId) }

    private var title: String {
        row?.title ?? steps.value?.task.title ?? "Task"
    }

    private var headerProject: String? {
        let project = row?.project ?? steps.value?.task.project.map(projectName)
        return project?.isEmpty == false ? project : nil
    }

    // MARK: Status line

    @ViewBuilder
    private var statusLine: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if let moved = steps.value?.movedToRoadmap {
                StatusLabel(word: "Moved to Roadmap → \(moved.itemId)", tone: .neutral, size: .subheadline)
            } else if case .watchLive = next {
                if appState.isOffline {
                    StatusLabel(word: "Offline · Last known progress", tone: .neutral, size: .callout)
                } else if tile?.isPaused == true {
                    StatusLabel(word: "Paused", tone: .neutral, size: .callout)
                } else if tile?.isQuietOrOffline == true {
                    StatusLabel(word: tile?.watchLine ?? "No recent updates", tone: .neutral, size: .callout)
                } else if let tile, !tile.isActive {
                    StatusLabel(word: tile.state == "failed" ? "Failed" : tile.state == "stopped" ? "Stopped" : "Waiting for an update",
                                tone: tile.state == "failed" ? .failed : .neutral, size: .callout)
                } else if tile?.state == "needs-you" {
                    StatusLabel(word: acceptedAnswer == nil ? "Waiting for you" : "Waiting for an update",
                                tone: .neutral, size: .callout)
                } else {
                    let name = agent ?? "An agent"
                    let line = tile?.watchLine?.replacingOccurrences(of: "An agent is ", with: "\(name) is ", options: .anchored)
                    if acceptedAnswer != nil, tile?.state == "working", line == nil {
                        AgentFace(agent: name, status: .working, size: 28, badge: false)
                        Text("\(name) is back to work").font(.callout).foregroundStyle(Color.primary.opacity(0.74))
                    } else {
                        StatusLabel(word: line ?? "\(name) is working", tone: .live, size: .callout)
                    }
                }
            } else if waitingToContinue {
                StatusLabel(word: appState.isOffline ? "Offline · Last known progress" : "Waiting for \(agent ?? "the agent") to continue",
                            tone: .neutral, size: .callout)
            } else if acceptedAnswer != nil, next == .none, row?.need?.ask == .answer {
                if let checkIssue {
                    StatusLabel(word: checkIssue == .failed ? "Checks failed" : "Checks unavailable",
                                tone: checkIssue == .failed ? .failed : .neutral, size: .callout)
                }
            } else if next == .approvePlan, steps.value?.waitingTerms != nil {
                StatusLabel(word: "Needs your approval", tone: .needs, size: .subheadline)
                ageText(prefix: notice?.kind == .changed ? "Plan updated" : "Planned")
            } else if next == .reviewChanges {
                let tone = row?.workStatus(steps: steps.value) ?? (steps.value?.passedChecks == nil ? WorkTone.needs : .done)
                StatusLabel(word: steps.value?.review?.checksFailed == true ? "Checks failed" : "Ready for your review", tone: tone, size: .subheadline)
                ageText(prefix: "Finished")
            } else if next == .unblockTask {
                StatusLabel(word: steps.value?.phoneHold != nil ? "On hold" : "Blocked", tone: .needs, size: .subheadline)
            } else if next != .approvePlan, row?.kind == .decide,
                      row?.need?.ask.map({ [.approve, .release].contains($0) }) ?? true {
                StatusLabel(word: steps.value?.headline ?? "Waiting", tone: .neutral, size: .subheadline)
            } else if waitsFor != nil {
                StatusLabel(word: row?.status.label ?? "Waiting", tone: .neutral, size: .subheadline)
                ageText(prefix: nil)
            } else if let row {
                let word = row.check != nil || steps.value?.check != nil
                    ? row.workSummary(steps: steps.value, diff: diff.value) : row.kind.word(for: row)
                StatusLabel(word: word, tone: row.workStatus(steps: steps.value), size: .subheadline)
                ageText(prefix: nil)
            } else if let status = next.fallbackStatus {
                StatusLabel(word: status.word, tone: status.tone, size: .subheadline)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func movedToRoadmapCard(_ moved: StepMovedToRoadmap) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Moved to Roadmap → \(moved.itemId)")
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
            if let itemTitle = moved.itemTitle, !itemTitle.isEmpty {
                Text(itemTitle)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.ink)
            }
            Text(moved.reason.isEmpty || moved.reason == "Moved to Roadmap" ? "Moved by \(moved.by)" : "Moved by \(moved.by): \(moved.reason)")
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
            Button {
                SystemRouter.shared.route(.roadmapItem(moved.itemId))
            } label: {
                Text("Open \(moved.itemId)")
                    .font(.subheadline.weight(.medium))
            }
            .buttonStyle(ThemeButtonStyle(.secondary))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    @ViewBuilder
    private func ageText(prefix: String?) -> some View {
        if notice?.kind == .changed, prefix == "Plan updated" {
            Text("Plan updated just now").font(.footnote).foregroundStyle(ToolrollTheme.muted)
        } else if let age = row?.age, !age.isEmpty {
            Text(prefix.map { "\($0) \(age)" } ?? age)
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }

    // MARK: Decide

    @ViewBuilder
    private func decideContent(terms: ApprovalTerms, cards: StepCards) -> some View {
        if let decision = terms.decision {
            decisionCardContent(decision: decision, terms: terms, cards: cards)
        } else {
            legacyDecideContent(terms: terms, cards: cards)
        }
    }

    @ViewBuilder
    private func decisionCardContent(decision: ApprovalDecision, terms: ApprovalTerms, cards: StepCards) -> some View {
        let alwaysAsks = cards.approveAlwaysAsks
        let bullets = decision.summaryBullets

        // Work that always asks (protected paths): the same banner as the full view, above everything on the card.
        if let reason = alwaysAsks {
            RiskBanner(reason: reason, paths: cards.passkey?.protectedPaths ?? [], verb: "Approving")
        }

        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 8) {
                StatusGlyph(tone: .needs)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Needs your approval").font(.subheadline)
                    if let waitingLine = decision.waitingLine ?? appState.waitingPositionLine(for: taskId) {
                        Text(verbatim: waitingLine).font(.footnote)
                    }
                }
                .foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Button {
                    Task {
                        if let nextId = await appState.putAside(from: taskId) {
                            replaceTaskRoute(nextId)
                        } else {
                            dismiss()
                        }
                    }
                } label: {
                    Image(systemName: "minus")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.ink)
                        .frame(width: 34, height: 34)
                        .background(Circle().fill(ToolrollTheme.raised))
                        .overlay(Circle().strokeBorder(ToolrollTheme.border, lineWidth: 1))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(appState.actionInFlight)
                .accessibilityLabel("Put aside")
                .accessibilityHint("Moves to the next waiting task without answering")
            }

            Text(verbatim: decision.question)
                .font(.title2.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)

            if !bullets.isEmpty { decisionSummaryBullets(bullets) }

            if decision.fromLine != nil || decision.executionLine != nil {
                VStack(alignment: .leading, spacing: 2) {
                    if let from = decision.fromLine { Text("Plan \(from)") }
                    if let executionLine = decision.executionLine { Text(verbatim: executionLine) }
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            }

            let notable = decision.risk.notable
            if !notable.isEmpty {
                VStack(spacing: 6) {
                    ForEach(notable, id: \.label) { fact in
                        LabeledContent(fact.label, value: fact.level.spokenWord.capitalized)
                    }
                }
                .font(.subheadline)
            }

            let consent = terms.consentSurface(decision: decision)
            let changed = changedLabels(terms)

            if !consent.warnings.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(consent.warnings.enumerated()), id: \.offset) { _, item in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: "exclamationmark.circle")
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.dangerInk)
                                .accessibilityHidden(true)
                            Text(verbatim: item)
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(ToolrollTheme.dangerInk)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(11)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(ToolrollTheme.dangerSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .accessibilityElement(children: .combine)
                    }
                }
            }

            if consent.revision != nil || !consent.rows.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    if let revision = consent.revision {
                        Text(verbatim: revision)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    ForEach(Array(consent.rows.enumerated()), id: \.offset) { _, row in
                        let label = matches(row.label, ["may cost", "budget", "cost"]) ? "Budget" : row.label
                        let layout = dynamicTypeSize.isAccessibilitySize
                            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
                        layout {
                            Text(verbatim: label)
                                .foregroundStyle(.secondary)
                                .frame(width: dynamicTypeSize.isAccessibilitySize ? nil : termLabelWidth, alignment: .leading)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(verbatim: row.words)
                                    .background(changed.contains(row.label.lowercased()) ? ToolrollTheme.changedMark : .clear)
                                ForEach(Array(row.lines.enumerated()), id: \.offset) { _, extra in
                                    Text(verbatim: extra)
                                        .font(matches(row.label, ["files"]) ? .caption.monospaced() : .footnote)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .font(.footnote)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            if !pinDecisionActions {
                decisionActions(decision: decision, terms: terms, cards: cards)
            }
        }

        pageCards

        DisclosureGroup(isExpanded: $showFullPlan) {
            VStack(alignment: .leading, spacing: 12) {
                Divider().overlay(ToolrollTheme.hairline)
                fullPlanDetailRows(terms: terms, cards: cards)
            }
            .padding(.top, 6)
            .padding(.bottom, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            HStack(spacing: 8) {
                Text("See the full plan")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                Spacer(minLength: 8)
                if let scopeMeta = decision.planScopeLine {
                    Text(verbatim: scopeMeta)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .tint(ToolrollTheme.muted)
        .padding(.horizontal, 16)
        .padding(.vertical, 4)
        .card()
        .accessibilityLabel(decision.planScopeLine.map { "See the full plan, \($0)" } ?? "See the full plan")

        let finished = (cards.cards ?? []).filter {
            $0.inChain && ($0.state == .done || $0.state == .skipped) && !($0.key == .checks && checkIssue != nil)
        }
        if !finished.isEmpty {
            historySection(cards)
        }
    }

    private func decisionSummaryBullets(_ bullets: [String]) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(Array(bullets.enumerated()), id: \.offset) { _, line in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Circle()
                        .fill(ToolrollTheme.muted)
                        .frame(width: 4.5, height: 4.5)
                        .offset(y: -2)
                        .accessibilityHidden(true)
                    Text(verbatim: line)
                        .font(.subheadline)
                        .lineSpacing(2)
                        .foregroundStyle(ToolrollTheme.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    /// A tall dock can leave no room to read the plan in landscape or at accessibility sizes.
    private var pinTaskActions: Bool {
        verticalSizeClass != .compact && !dynamicTypeSize.isAccessibilitySize
    }

    private var pinDecisionActions: Bool {
        pinTaskActions && !needsPasskeySetup && notice == nil
    }

    @ViewBuilder
    private func decisionActions(decision: ApprovalDecision, terms: ApprovalTerms, cards: StepCards) -> some View {
        let alwaysAsks = cards.approveAlwaysAsks
        let until = unlockedUntil(alwaysAsks: alwaysAsks)
        if let notice {
            NoticeView(notice: notice, verb: .approve)
        }

        if !isDemoDone {
            let feedback = FeedbackNote(decisionNote)
            let decline = cards.liveRun == nil ? "Decline (up to \(FeedbackNote.declineLimit) characters)" : "Decline"
            let more = CardMenu(label: "More choices") {
                Button(decline, systemImage: "xmark", role: .destructive) {
                    let note = decisionNote
                    Task {
                        if await appState.declineDecision(
                            taskId: taskId,
                            cards: cards,
                            note: note,
                            onOpenOnMac: { showOpenOnMac = true }
                        ) {
                            decisionNote = ""
                            actionSuccessCount += 1
                            await advanceAfterPlanDecision()
                        }
                    }
                }
                .disabled(cards.liveRun == nil && !feedback.fitsDecline)
                .accessibilityHint("Declines or stops this task")
            }
            .disabled(appState.actionInFlight || !appState.canRunActions)
            HStack(alignment: .bottom, spacing: 6) {
                TextField("Anything to add?", text: $decisionNote, axis: .vertical)
                    .lineLimit(1...4)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.ink)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 11)
                    .frame(minHeight: 44)
                    .composerFill()
                    .disabled(appState.actionInFlight || !appState.canRunActions)
                    .accessibilityIdentifier("decision.note")
                    .accessibilityLabel("Anything to add?")
                    .accessibilityHint("Optional note sent with the button you press")
            }
            FeedbackCount(feedback)

            if appState.isOffline {
                pausedBar
            } else if needsPasskeySetup {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                let approvalTitle = cards.task.state == "done" ? "Approve plan" : "Approve and build"
                let approve = Button {
                    let note = decisionNote
                    Task {
                        if await appState.approveAndBuild(taskId: taskId, terms: terms, note: note) {
                            decisionNote = ""
                            actionSuccessCount += 1
                            doneToast = "Approved"
                            withAnimation(.snappy(duration: 0.3)) { approvedFlash = true }
                            try? await Task.sleep(for: .milliseconds(reduceMotion ? 250 : 650))
                            await advanceAfterPlanDecision()
                            approvedFlash = false
                        }
                    }
                } label: {
                    actionLabel(approvalTitle, glyph: until == nil)
                }
                .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight && !changingPlan))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                .accessibilityLabel(decision.recommended == .approve ? approvalTitle + ", Recommended" : approvalTitle)
                .accessibilityIdentifier("task.approve")
                .accessibilityHint(approveCaption(alwaysAsks: alwaysAsks, unlocked: until != nil))

                let replan = Button("Change plan") {
                    let note = decisionNote
                    Task {
                        changingPlan = true
                        defer { changingPlan = false }
                        if await appState.planDifferently(taskId: taskId, cards: cards, note: note) {
                            decisionNote = ""
                            actionSuccessCount += 1
                            await advanceAfterPlanDecision()
                        }
                    }
                }
                .buttonStyle(ThemeButtonStyle(.secondary, busy: changingPlan))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                .accessibilityHint("Sends the plan back to the planner with your note")


                CardActionRow { approve; replan; more }
                    .disabled(feedback.tooLong)
            }
        }
    }

    @ViewBuilder
    private func fullPlanDetailRows(terms: ApprovalTerms, cards: StepCards) -> some View {
        let goalRow = terms.rows.first { matches($0.label, ["goal"]) && !$0.words.lowercased().hasPrefix("was ") }
        let doneRow = terms.rows.first { matches($0.label, ["done when", "done", "verify"]) && !$0.words.lowercased().hasPrefix("was ") }
        let filesRow = terms.rows.first { matches($0.label, ["files"]) && !$0.words.lowercased().hasPrefix("was ") }
        let changed = changedLabels(terms)
        let plan = PlanSteps.after(approvalIn: cards)

        if let goalRow {
            compactDetailRow("Goal", sentenceCased(goalRow.words).trimmingTrailingPeriod + ".", changed: changed.contains(goalRow.label.lowercased()))
        }
        if let doneRow {
            compactDetailRow("Done when", sentenceCased(doneRow.words).trimmingTrailingPeriod + ".", changed: changed.contains(doneRow.label.lowercased()))
        }
        if !plan.isEmpty {
            Divider().overlay(ToolrollTheme.hairline)
            SectionLabel("Steps")
            ForEach(Array(plan.enumerated()), id: \.offset) { _, step in
                HStack(alignment: .top, spacing: 10) {
                    Text("\(step.number)")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                        .frame(width: 20, height: 20)
                        .overlay(Circle().strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(step.title)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                        if let detail = step.detail {
                            markdownText(detail.trimmingTrailingPeriod)
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .accessibilityElement(children: .combine)
            }
        }
        if let filesRow, !filesRow.lines.isEmpty || filesRow.words.contains(",") {
            Divider().overlay(ToolrollTheme.hairline)
            DisclosureGroup(isExpanded: $showFiles) {
                filesList(filesRow)
            } label: {
                HStack {
                    Text("Files").font(.caption).foregroundStyle(ToolrollTheme.muted)
                    Spacer(minLength: 8)
                    Text(filesCountLabel(filesRow))
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.ink)
                        .padding(.horizontal, changed.contains(filesRow.label.lowercased()) ? 3 : 0)
                        .background(changed.contains(filesRow.label.lowercased()) ? ToolrollTheme.changedMark : .clear, in: RoundedRectangle(cornerRadius: 3))
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .tint(ToolrollTheme.muted)
        }
        if !terms.usual.isEmpty {
            Divider().overlay(ToolrollTheme.hairline)
            SectionLabel(terms.usualLabel)
            ForEach(Array(terms.usual.enumerated()), id: \.offset) { _, item in
                compactDetailRow(item.label, item.words, changed: false)
            }
        }
        detailsBlock(cards)
    }

    @ViewBuilder
    private func legacyDecideContent(terms: ApprovalTerms, cards: StepCards) -> some View {
        let goalRow = terms.rows.first { matches($0.label, ["goal"]) }
        let doneRow = terms.rows.first { matches($0.label, ["done when", "done", "verify"]) }
        let filesRow = terms.rows.first { matches($0.label, ["files"]) }
        let costRow = terms.rows.first { matches($0.label, ["may cost", "budget", "cost"]) }
        let networkRow = terms.rows.first { matches($0.label, ["network"]) }
        let shown = Set([doneRow, filesRow, costRow, networkRow].compactMap { $0?.label.lowercased() })
        let detailRows = terms.rows.filter { !shown.contains($0.label.lowercased()) && !(doneRow == nil && $0.label == goalRow?.label) }
        let changed = changedLabels(terms)
        let plan = PlanSteps.after(approvalIn: cards)

        if let reason = cards.approveAlwaysAsks {
            RiskBanner(reason: reason, paths: cards.passkey?.protectedPaths ?? [], verb: "Approving")
        }

        if !terms.warnings.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(terms.warnings.enumerated()), id: \.offset) { _, warning in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: "exclamationmark.circle")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.dangerInk)
                            .accessibilityHidden(true)
                        Text(verbatim: warning)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(ToolrollTheme.dangerInk)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ToolrollTheme.dangerSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
        }

        if let criterion = doneRow ?? goalRow {
            VStack(alignment: .leading, spacing: 6) {
                SectionLabel(doneRow != nil ? "Done when" : "Goal")
                Text(verbatim: sentenceCased(criterion.words).trimmingTrailingPeriod + ".")
                    .font(.subheadline)
                    .lineSpacing(3)
                    .foregroundStyle(ToolrollTheme.ink)
                    .padding(.horizontal, changed.contains(criterion.label.lowercased()) ? 3 : 0)
                    .background(changed.contains(criterion.label.lowercased()) ? ToolrollTheme.changedMark : .clear, in: RoundedRectangle(cornerRadius: 3))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        }

        if !plan.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                SectionLabel("Plan")
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                    .padding(.bottom, 4)
                ForEach(Array(plan.enumerated()), id: \.offset) { _, step in
                    HStack(alignment: .top, spacing: 12) {
                        Text("\(step.number)")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                            .frame(width: 20, height: 20)
                            .overlay(Circle().strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(step.title)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(ToolrollTheme.ink)
                            if let detail = step.detail {
                                markdownText(detail.trimmingTrailingPeriod)
                                    .font(.footnote)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .accessibilityElement(children: .combine)
                }
                Spacer().frame(height: 4)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        }

        VStack(spacing: 0) {
            if let costRow {
                factRow("Budget", changed: changed.contains(costRow.label.lowercased())) {
                    Text(verbatim: costRow.words)
                        .font(.subheadline)
                }
            }
            if let filesRow {
                if costRow != nil { rowDivider }
                DisclosureGroup(isExpanded: $showFiles) {
                    filesList(filesRow)
                } label: {
                    HStack {
                        Text("Files").font(.subheadline).foregroundStyle(ToolrollTheme.muted)
                        Spacer(minLength: 8)
                        Text(filesCountLabel(filesRow))
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.ink)
                            .padding(.horizontal, changed.contains(filesRow.label.lowercased()) ? 3 : 0)
                            .background(changed.contains(filesRow.label.lowercased()) ? ToolrollTheme.changedMark : .clear, in: RoundedRectangle(cornerRadius: 3))
                    }
                }
                .tint(ToolrollTheme.muted)
                .padding(.horizontal, 16)
                .padding(.vertical, 13)
            }
            if let networkRow {
                if costRow != nil || filesRow != nil { rowDivider }
                factRow("Network", changed: changed.contains(networkRow.label.lowercased())) {
                    Text(verbatim: sentenceCased(networkRow.words))
                        .font(.subheadline)
                        .multilineTextAlignment(.trailing)
                }
            }
            if !detailRows.isEmpty || !terms.usual.isEmpty || terms.revision != nil {
                rowDivider
                DisclosureGroup(isExpanded: $showDetails) {
                    VStack(alignment: .leading, spacing: 12) {
                        if let revision = terms.revision {
                            Text(verbatim: revision).font(.caption).foregroundStyle(ToolrollTheme.muted)
                        }
                        ForEach(Array(detailRows.enumerated()), id: \.offset) { _, item in
                            compactDetailRow(item.label, sentenceCased(item.words), changed: changed.contains(item.label.lowercased()))
                        }
                        if !terms.usual.isEmpty {
                            Divider().overlay(ToolrollTheme.hairline)
                            ForEach(Array(terms.usual.enumerated()), id: \.offset) { _, item in
                                compactDetailRow(item.label, item.words, changed: false)
                            }
                        }
                        detailsBlock(cards)
                    }
                    .padding(.top, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    Text("Details").font(.subheadline).foregroundStyle(ToolrollTheme.muted)
                }
                .tint(ToolrollTheme.muted)
                .padding(.horizontal, 16)
                .padding(.vertical, 13)
            }
        }
        .card()
    }

    /// The rows that changed since the plan the person was reading (after a stale-plan refusal).
    private func changedLabels(_ terms: ApprovalTerms) -> Set<String> {
        guard let notice, notice.kind == .changed, let shown = notice.shownTerms, shown.key != terms.key || shown != terms else { return [] }
        return ApprovalTermsChange.changedLabels(old: shown, new: terms)
    }

    private var rowDivider: some View {
        Divider().overlay(ToolrollTheme.hairline)
    }

    private func factRow<Value: View>(_ label: String, changed: Bool, @ViewBuilder value: () -> Value) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label).font(.subheadline).foregroundStyle(ToolrollTheme.muted)
            Spacer(minLength: 8)
            value()
                .foregroundStyle(ToolrollTheme.ink)
                .padding(.horizontal, changed ? 3 : 0)
                .background(changed ? ToolrollTheme.changedMark : .clear, in: RoundedRectangle(cornerRadius: 3))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func filesList(_ filesRow: ApprovalTerms.Row) -> some View {
        if !filesRow.lines.isEmpty {
            VStack(alignment: .leading, spacing: 7) {
                ForEach(Array(filesRow.lines.enumerated()), id: \.offset) { _, line in
                    Text(verbatim: line)
                        .font(.caption.monospaced())
                        .foregroundStyle(ToolrollTheme.ink)
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 10)
        } else if !filesRow.words.isEmpty {
            Text(verbatim: sentenceCased(filesRow.words))
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 8)
        }
    }

    private func filesCountLabel(_ row: ApprovalTerms.Row) -> String {
        if !row.lines.isEmpty { return "\(row.lines.count) in scope" }
        return row.words.isEmpty ? "In scope" : sentenceCased(row.words)
    }

    private func compactDetailRow(_ label: String, _ value: String, changed: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: label).font(.caption).foregroundStyle(ToolrollTheme.muted)
            Text(verbatim: value)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.ink)
                .padding(.horizontal, changed ? 3 : 0)
                .background(changed ? ToolrollTheme.changedMark : .clear, in: RoundedRectangle(cornerRadius: 3))
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    private func sentenceCased(_ raw: String) -> String {
        guard let first = raw.first, first.isLowercase else { return raw }
        return first.uppercased() + raw.dropFirst()
    }

    // MARK: Review

    @ViewBuilder
    private func reviewContent(_ cards: StepCards) -> some View {
        if let reason = cards.acceptAlwaysAsks, reason == .protectedWork {
            RiskBanner(reason: reason, paths: cards.passkey?.protectedPaths ?? [], verb: "Accepting")
        }
        let blockers = (cards.review?.accept?.blockers ?? []).filter { $0 != cards.resultAsk?.sentence }
        // "All 42 checks passed": with a result run, the evidence section says it (openable once the check's output
        // arrives), so it shows once.
        let passed = cards.passedChecks
        if cards.review?.checksFailed == true {
            ResultFailureCard(failure: ResultFailure(resultEvidence?.checks), others: blockers.filter { !$0.hasPrefix("Checks failed") })
        } else if !blockers.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Label(blockers.count == 1 ? "1 problem to know about" : "\(blockers.count) problems to know about", systemImage: "exclamationmark.circle")
                    .font(.subheadline.weight(.semibold))
                ForEach(Array(blockers.enumerated()), id: \.offset) { _, line in
                    markdownText(line).font(.footnote)
                }
            }
            .foregroundStyle(ToolrollTheme.dangerInk)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollTheme.dangerSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        } else if let passed, cards.review?.run == nil {
            PassedChecksLabel(text: passed)
        }
        if let changed = writtenConclusion ?? whatChanged(cards) {
            VStack(alignment: .leading, spacing: 6) {
                SectionLabel("What changed")
                ResultSummaryText(text: changed.trimmingTrailingPeriod + ".").id(changed)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        }
        if cards.review != nil || cards.resultAsk != nil {
            ResultEvidenceSection(appState: appState, task: taskId, run: cards.review?.run ?? cards.resultAsk?.run, latestRun: cards.latestRun, passedSummary: passed,
                                  failureSaid: cards.review?.checksFailed == true) { resultEvidence = $0 }
        }
    }

    // MARK: Result and findings

    /// The result's own summary, said first in a review; nil for a scout's report, which has its own section.
    private var writtenConclusion: String? {
        guard let result = appState.result(taskId).value, result.run != nil, result.run == steps.value?.review?.run, result.report == nil else { return nil }
        return result.writtenSummary ?? result.handoffConclusionShown
    }

    /// A review's handoff: its summary is already said above, so the agent's lists wait behind one line.
    @ViewBuilder
    private func reviewHandoff(_ cards: StepCards) -> some View {
        let result = appState.result(taskId).value
        if let result, result.run != nil, result.run == cards.review?.run, result.report == nil, result.handoff != nil || writtenConclusion != nil || whatChanged(cards) != nil {
            let lists = result.handoffLists
            if !lists.isEmpty {
                DisclosureGroup(isExpanded: $showHandoff) {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(lists, id: \.label) { list in resultList(list.label, list.lines) }
                    }
                    .padding(.top, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    Label("Agent's notes", systemImage: "list.bullet")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                }
                .tint(ToolrollTheme.muted)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .card()
            }
        } else {
            resultSection
        }
    }

    /// The task's readable result (`task.result`): a scout's report, or a build's handoff (what changed and how it
    /// was verified in view; risks and what wasn't done behind one disclosure) under the written summary when the Mac
    /// sent one. "No written summary" only when there is neither a summary nor a handoff to show. Nothing
    /// before there is a result, or for a Mac that doesn't send one; one plain line when it can't be read.
    @ViewBuilder
    private var resultSection: some View {
        let loaded = appState.result(taskId)
        if let result = loaded.value, result.run != nil {
            VStack(alignment: .leading, spacing: 10) {
                if let report = result.report, report.ok {
                    SectionLabel("Report")
                    if let title = report.title, !title.isEmpty {
                        Text(verbatim: title).font(.headline).foregroundStyle(ToolrollTheme.ink).fixedSize(horizontal: false, vertical: true)
                    }
                    if let summary = report.summary, !summary.isEmpty {
                        Text(verbatim: summary).font(.subheadline).lineSpacing(3).foregroundStyle(ToolrollTheme.ink).fixedSize(horizontal: false, vertical: true)
                    }
                    if let body = result.reportBody {
                        reportBody(body, truncated: report.truncated)
                    }
                    ForEach(Array(report.items.enumerated()), id: \.offset) { _, item in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: item.title).font(.subheadline.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
                            Text(verbatim: item.why).font(.footnote).foregroundStyle(ToolrollTheme.muted)
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                    }
                    if !report.followUps.isEmpty {
                        resultList("Follow-ups", report.followUps.map(\.title))
                    }
                } else if let report = result.report {
                    resultLine("The report couldn't be read: \((report.problem ?? "it is damaged").trimmingTrailingPeriod).")
                } else if result.hasWrittenResult {
                    let lists = result.handoffLists
                    let shown = lists.filter { !$0.secondary }
                    let more = lists.filter(\.secondary)
                    if result.handoff != nil, result.handoffConclusionShown != nil || !lists.isEmpty {
                        SectionLabel("Handoff")
                    }
                    if let summary = result.writtenSummary {
                        resultText(summary)
                    }
                    if let conclusion = result.handoffConclusionShown {
                        resultText(conclusion)
                    }
                    ForEach(shown, id: \.label) { list in resultList(list.label, list.lines) }
                    if !more.isEmpty {
                        DisclosureGroup(isExpanded: $showHandoff) {
                            VStack(alignment: .leading, spacing: 10) {
                                ForEach(more, id: \.label) { list in resultList(list.label, list.lines) }
                            }
                            .padding(.top, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        } label: {
                            Text(more.count == 2 ? "Risks and not done" : more[0].label)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.ink)
                        }
                        .tint(ToolrollTheme.muted)
                    }
                } else {
                    resultLine("No written summary for this result.")
                }
                if appState.supportsResultEvidence ? result.reportShotCount > 0 : result.screenshotCount > 0 {
                    resultLine("Open on your Mac to see screenshots.")
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        } else if loaded.value == nil, loaded.failure != nil {
            resultLine("Couldn't load this result. Pull to try again.")
                .padding(.horizontal, 2)
        }
    }

    /// The scout's written report under its summary, with the chat's markdown (headings bold, code in its own block, links
    /// never tappable). A long one shows its first lines and one Show full report control that opens it in place.
    private func reportBody(_ body: String, truncated: Bool) -> some View {
        let preview = ReportBodyPreview(body)
        return VStack(alignment: .leading, spacing: 6) {
            ReplyText(text: showFullReport || !preview.clipped ? body : preview.text, font: .subheadline)
            if preview.clipped {
                Button(showFullReport ? "Show less" : "Show full report") {
                    withAnimation(reduceMotion ? nil : .spring()) { showFullReport.toggle() }
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
                .buttonStyle(.plain)
            }
            if truncated {
                resultLine("Part of this report wasn't saved.")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// A written summary or handoff conclusion.
    private func resultText(_ text: String) -> some View {
        Text(verbatim: text).font(.subheadline).lineSpacing(3).foregroundStyle(ToolrollTheme.ink)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func resultList(_ label: String, _ lines: [String]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.footnote.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(verbatim: "• " + line).font(.footnote).foregroundStyle(ToolrollTheme.ink).fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func resultLine(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func findingsSection(_ cards: StepCards) -> some View {
        if let findings = cards.findings, !findings.isEmpty {
            let earlier = Set(cards.earlier ?? [])
            let current = findings.filter { $0.state == "with-person" || (!earlier.contains($0.id) && $0.state != "closed" && $0.state != "accepted") }
            let history = findings.filter { !current.contains($0) }
            let groups = FindingGroup.groups(current)
            VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                if !groups.isEmpty {
                    SectionLabel(groups.count == 1 ? "1 open finding" : "\(groups.count) open findings")
                    findingRows(groups)
                }
                if !history.isEmpty {
                    DisclosureGroup("Earlier and resolved findings") { findingRows(FindingGroup.groups(history)) }
                        .frame(minHeight: DesignTokens.targetTouch)
                }
            }
            .padding(DesignTokens.spaceLg)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        }
    }

    private func findingRows(_ groups: [FindingGroup]) -> some View {
        ForEach(groups) { group in
            let one = group.representative
            VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                if let file = one.file { Text(verbatim: file + (one.line.map { ":\($0)" } ?? "")).font(.caption.monospaced()) }
                Text(verbatim: one.summary).font(DesignTokens.typeCallout)
                Text([group.severity, findingStateWord(one.state), group.count > 1 ? "Reported \(group.count) times" : nil]
                    .compactMap { $0 }.joined(separator: " · ")).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .combine)
        }
    }

    private func revisionTarget(_ cards: StepCards) -> SendBackTarget? {
        guard canSendBack else { return nil }
        if let review = cards.review { return SendBackTarget(run: review.run, source: review.source) }
        guard let run = cards.resultAsk?.run, let source = cards.resultAsk?.source else { return nil }
        return SendBackTarget(run: run, source: source)
    }

    private func decisionSheet(_ cards: StepCards, _ request: StepRecovery, _ one: StepFinding) -> some View {
        let changed = cards.resultAsk?.changed
        let count = answered + cards.decisions.count
        let reason = decisionReason.trimmingCharacters(in: .whitespacesAndNewlines)
        return Form {
            Section {
                if let file = one.file {
                    Text(verbatim: file + (one.line.map { ":\($0)" } ?? "")).font(.footnote.monospaced())
                }
                if let changed { Label(changed, systemImage: "clock.arrow.circlepath").font(DesignTokens.typeHeadline) }
                sideOfFinding(one.source == "build-review" ? "Reviewer" : one.from, one.summary)
                sideOfFinding("Builder", cards.resultAsk?.reply ?? "No reply was saved for this round.")
                DisclosureGroup("Finding details") {
                    Text("Finding #\(one.id) · Round \(request.round ?? 0)")
                    if let head = request.head { Text(verbatim: head).textSelection(.enabled) }
                    Text(verbatim: request.summary)
                }
            } header: {
                Text([one.severity, request.run.map { "Build #\($0)" }].compactMap { $0 }.joined(separator: " · "))
            }
            Section {
                if let review = revisionTarget(cards), review.run == request.run {
                    Button("Send back to fix") {
                        let draft = DiffReviews.shared.review(task: taskId, run: review.run, app: appState)
                        let note = "Fix finding #\(one.id): \(one.summary)"
                        if !draft.overallNote.contains(note) { draft.overallNote += (draft.overallNote.isEmpty ? "" : "\n") + note }
                        deciding = nil
                        sendBackTarget = SendBackTarget(run: review.run, source: review.source, decision: request)
                    }
                    .buttonStyle(ThemeButtonStyle(.secondary))
                    .accessibilityHint("Opens a draft with this finding.")
                }
                TextField("Reason for closing", text: $decisionReason, axis: .vertical)
                    .accessibilityIdentifier("finding.reason")
                Button(changed == nil ? "Close as is" : "Close as outdated") {
                    var edit = TaskRecovery(request)
                    edit.note = reason
                    let scope = appState.chatScope
                    Task {
                        guard scope == appState.chatScope, deciding == request else { return }
                        let saved = await appState.recoverTask(edit, on: taskId)
                        guard scope == appState.chatScope, deciding == request else { return }
                        if saved {
                            answered += 1
                            if let next = steps.value?.recovery, next.kind == "finding", next.finding != request.finding,
                               next.run == request.run, next.head == request.head, next.digest == request.digest {
                                decisionReason = steps.value?.resultAsk?.changed ?? ""
                                deciding = next
                            } else { deciding = nil }
                        } else {
                            deciding = nil
                            await appState.loadSteps(taskId, quiet: true)
                        }
                    }
                }
                .buttonStyle(ThemeButtonStyle(changed == nil ? .secondary : .primary))
                .disabled(reason.isEmpty)
            } footer: {
                Text("Closing keeps this version and resolves this finding.")
            }
            .disabled(appState.actionInFlight || !appState.canRunActions || steps.failure != nil)
        }
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(count > 1 ? "Decision \(answered + 1) of \(count)" : "Does this need a fix?")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { deciding = nil } } }
    }

    private func sideOfFinding(_ name: String, _ words: String) -> some View {
        let sentences = words.components(separatedBy: ". ")
        let short = sentences.prefix(2).joined(separator: ". ")
        return VStack(alignment: .leading, spacing: 4) {
            Text(name).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
            Text(verbatim: String(short.prefix(280)) + (words.count > min(short.count, 280) ? "…" : ""))
        }
    }

    private func findingStateWord(_ state: String) -> String {
        switch state {
        case "open": return "Sent to the agent"
        case "accepted": return "The agent fixed it"
        case "rejected": return "The agent disagreed"
        case "with-person": return "Waiting on you"
        case "closed": return "Closed"
        default: return state
        }
    }

    /// The build step's own summary of the result, when it wrote one.
    private func whatChanged(_ cards: StepCards) -> String? {
        guard let build = cards.cards?.last(where: { $0.key == .build && $0.state == .done }), !build.sentence.isEmpty,
              !build.sentence.localizedCaseInsensitiveContains("build finished") else { return nil }
        return build.sentence
    }

    /// What holds this task up, in the Mac's words: a task past the loaded lists has only its steps to say it.
    private var waitsFor: [LinkedWords]? { steps.value == nil ? row?.waitsFor : steps.value?.waitsFor }

    private var subtitleLine: some View {
        Group {
            if let waitsFor {
                WaitsForText(waitsFor) { SystemRouter.shared.route(.task($0)) }
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else if let line = headerLine {
                markdownText(line.trimmingTrailingPeriod)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var headerLine: String? {
        let line: String?
        if let question = row?.need?.question { line = question.text }
        else if let need = row?.need?.line ?? row?.need?.reason { line = need }
        else if let landing = steps.value?.landing { line = landing.words }
        else { line = row?.problem ?? row?.detail }
        guard let line, !repeats(line, next.headline) else { return nil }
        return line
    }

    private func repeats(_ a: String, _ b: String) -> Bool {
        func words(_ s: String) -> String {
            s.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.map(String.init).joined()
        }
        let x = words(a), y = words(b)
        guard !x.isEmpty, !y.isEmpty else { return false }
        if x == y { return true }
        return min(x.count, y.count) >= 10 && (x.hasPrefix(y) || y.hasPrefix(x))
    }

    private func matches(_ label: String, _ keys: [String]) -> Bool {
        keys.contains(label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    // MARK: Now / steps (running)

    @ViewBuilder
    private func nowSection(_ cards: StepCards) -> some View {
        let notes = problemNotes(cards)
        if !notes.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(notes.enumerated()), id: \.offset) { _, note in
                    markdownText(note)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        }
    }

    private func problemNotes(_ cards: StepCards) -> [String] {
        var notes: [String] = []
        if let failure = cards.failure {
            notes.append(failure.line)
            if let suggestion = failure.suggestion { notes.append(suggestion) }
        }
        if let stopped = cards.planStopped {
            notes.append(stopped.line)
            notes.append(contentsOf: stopped.problems ?? [])
        }
        if let held = cards.phoneHold { notes.append(held.reason) }
        if notes.isEmpty, let waiting = cards.waiting, let last = waiting.lastFailure { notes.append("Trying again. Last try: \(last)") }
        return notes
    }

    @ViewBuilder
    private func stages(_ cards: StepCards) -> some View {
        let chain = (cards.cards ?? []).filter(\.inChain)
        if !chain.isEmpty {
            TaskStages(chain: chain, check: checkIssue,
                       paused: tile?.isPaused == true, offline: appState.isOffline || tile?.watchLine?.hasPrefix("Worker offline") == true)
        }
    }

    // MARK: Changes

    @ViewBuilder
    private var changesSection: some View {
        if let value = diff.value, !value.files.isEmpty, let run = value.run {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline) {
                    SectionLabel("Files")
                    Spacer()
                    filesSummary(value)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
                .padding(.horizontal, 2)

                LazyVStack(spacing: 0) {
                    let protected = Set(steps.value?.passkey?.protectedPaths ?? [])
                    ForEach(Array(value.files.enumerated()), id: \.element.file) { index, entry in
                        Button {
                            openRoute(.diff(DiffRoute(
                                task: taskId, run: run, file: entry.file, path: entry.path,
                                additions: entry.additions, deletions: entry.deletions
                            )))
                        } label: {
                            FileRow(entry: entry, isProtected: protected.contains(entry.path))
                                .equatable()
                        }
                        .buttonStyle(.plain)
                        .disabled(entry.binary)
                        if index < value.files.count - 1 { rowDivider }
                    }
                }
                .card()

                if value.patchTruncated || value.totals?.filesTruncated == true {
                    Text("Some changes are too large to show here. Open the result on your Mac for all of it.")
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                        .padding(.horizontal, 4)
                }
            }
        } else if let failure = diff.failure, next == .reviewChanges || next == .viewChanges {
            loadFailure(failure)
        }
    }

    private func filesSummary(_ diff: ResultDiff) -> Text {
        let shown = diff.files.count
        let added = diff.files.reduce(0) { $0.addingReportingOverflow(max($1.additions, 0)).partialValue }
        let removed = diff.files.reduce(0) { $0.addingReportingOverflow(max($1.deletions, 0)).partialValue }
        let files: String
        if let total = diff.totals?.files, total > shown { files = "\(shown) of \(total) files" } else { files = shown == 1 ? "1 file" : "\(shown) files" }
        return Text("\(files) · ") + Text("+\(added)").foregroundColor(ToolrollTheme.success) + Text(" ") + Text("−\(removed)").foregroundColor(ToolrollTheme.danger)
    }

    // MARK: History

    @ViewBuilder
    private func historySection(_ cards: StepCards) -> some View {
        let finished = (cards.cards ?? []).filter {
            $0.inChain && ($0.state == .done || $0.state == .skipped) && !($0.key == .checks && checkIssue != nil)
        }
        VStack(alignment: .leading, spacing: 0) {
            if waitingForAnswer, let items = tile?.planSteps {
                pausedSteps(items)
                Divider().padding(.leading, 16)
            }
            historyDisclosure(cards, finished: finished)
            if showsProgress, appState.supportsPhoneTerminals {
                Divider().padding(.leading, 16)
                taskTerminalRow(cards)
            }
        }
        .card(radius: 16)
    }

    private func historyDisclosure(_ cards: StepCards, finished: [StepCard]) -> some View {
        DisclosureGroup(isExpanded: $showHistory) {
            VStack(alignment: .leading, spacing: 0) {
                Divider().overlay(ToolrollTheme.hairline).padding(.bottom, 12)
                ForEach(Array(finished.enumerated()), id: \.offset) { index, card in
                    historyRow(card, isLast: index == finished.count - 1)
                }
                if let tile, let start = RelativeTime.date(tile.startedAt) {
                    Text("Started \(start, style: .relative) ago").font(.footnote).foregroundStyle(.secondary)
                }
                if let messages = cards.messages {
                    TaskMessages(messages: messages.filter { waitingForAnswer || closedAsk != nil || ($0.answer && acceptedAnswer != nil) })
                }
                detailsBlock(cards)
            }
            .padding(.top, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            Text(cards.approval?.you == true && cards.approval?.automatic == false ? "What you approved" : finished.isEmpty ? "Details" : "History")
                .font(.callout)
                .foregroundStyle(ToolrollTheme.ink)
        }
        .disclosureGroupStyle(QuietDisclosure())
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
        .frame(minHeight: DesignTokens.targetTouch)
    }

    private func historyRow(_ card: StepCard, isLast: Bool) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(spacing: 0) {
                Image(systemName: card.state == .skipped ? "forward.end" : "checkmark")
                    .font(.footnote).foregroundStyle(.secondary)
                if !isLast {
                    Rectangle()
                        .fill(ToolrollTheme.hairline)
                        .frame(width: 1)
                        .frame(maxHeight: .infinity)
                        .padding(.vertical, 4)
                }
            }
            .frame(width: 12)
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline) {
                    Text(card.label)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.ink)
                    Spacer()
                    if let at = RelativeTime.date(card.finishedAt ?? card.at) {
                        TimelineView(.periodic(from: .now, by: 60)) { context in
                            Text(RelativeTime.ago(at, now: context.date))
                                .font(.caption2)
                                .foregroundStyle(ToolrollTheme.subtle)
                        }
                    }
                }
                if !card.sentence.isEmpty {
                    markdownText(card.sentence)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                let facts = stepFacts(card)
                if !facts.isEmpty {
                    Text(facts)
                        .font(.caption2)
                        .foregroundStyle(ToolrollTheme.subtle)
                }
            }
            .padding(.bottom, isLast ? 4 : 12)
        }
        .accessibilityElement(children: .combine)
    }

    private func stepFacts(_ card: StepCard) -> String {
        var parts: [String] = []
        if let name = ThreadCard.agentName(card.agent?.provider) { parts.append(name) }
        if let change = card.agent?.modelChange { parts.append(change) }
        if let cost = card.costUsd { parts.append(String(format: "$%.2f", cost)) }
        if !card.runs.isEmpty { parts.append("run " + card.runs.map { "#\($0)" }.joined(separator: ", ")) }
        return parts.joined(separator: " · ")
    }

    private func detailsBlock(_ cards: StepCards) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Divider().overlay(ToolrollTheme.hairline).padding(.vertical, 8)
            fact("Task", cards.task.id)
            if let run = cards.latestRun { fact("Latest run", "#\(run)") }
            if let approval = cards.approval {
                fact("Approved by", approval.automatic ? "a rule" : (approval.you ? "you" : approval.by))
            }
            if let review = cards.review { fact("Result", String(review.receipt.prefix(12))) }
            if let terms = cards.waitingTerms { fact("Terms", String(terms.key.prefix(12))) }
        }
    }

    /// The working page groups Terminal with the history, away from the primary action dock.
    @ViewBuilder
    private func taskTerminalRow(_ cards: StepCards) -> some View {
        if appState.supportsPhoneTerminals, let run = cards.liveRun ?? cards.latestRun {
            let store = appState.phoneTerminals
            let matching = store.sessions(forTask: taskId).filter { store.demoMode || $0.runNumber == run }
            let projectTitle = (cards.task.project ?? row?.project).map(projectName) ?? ""
            Button {
                Task {
                    await store.refresh()
                    guard appState.phoneTerminals === store else { return }
                    let resolved = store.sessions(forTask: taskId).filter { store.demoMode || $0.runNumber == run }
                    if resolved.count == 1, let single = resolved.first {
                        openRoute(.terminalSession(id: single.id, direction: .fullWidth))
                    } else {
                        openRoute(.taskTerminal(TaskTerminalRoute(
                            taskID: taskId, taskTitle: title, projectName: projectTitle, runNumber: run,
                            commitShort: store.demoMode ? "e2a07bd" : nil,
                            commitFull: store.demoMode ? store.demoProject(named: projectTitle).commitFull : nil,
                            commitIsResult: cards.liveRun == nil
                        )))
                    }
                }
            } label: {
                let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading))
                    : AnyLayout(HStackLayout(spacing: 12))
                layout {
                    Text("Terminal")
                        .font(.body)
                        .foregroundStyle(ToolrollTheme.ink)
                    if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 8) }
                    if matching.count == 1, let single = matching.first {
                        Text(single.title)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    } else if matching.count > 1 {
                        Text("\(matching.count)")
                            .font(.footnote.monospacedDigit())
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                    if !dynamicTypeSize.isAccessibilitySize {
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.subtle).accessibilityHidden(true)
                    }
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .frame(minHeight: DesignTokens.targetTouch)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .card()
            .accessibilityIdentifier("task.terminal.row")
            .task(id: appState.refreshTick) { await store.refresh() }
        }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).font(.caption).foregroundStyle(ToolrollTheme.muted)
            Spacer()
            Text(value)
                .font(.caption)
                .foregroundStyle(ToolrollTheme.ink)
                .textSelection(.enabled)
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: Dock

    @ViewBuilder
    private func dock(proxy: ScrollViewProxy) -> some View {
        if hasDecisionCard, next == .approvePlan {
            if pinDecisionActions, !isDemoDone, let cards = steps.value,
               let terms = cards.waitingTerms, let decision = terms.decision {
                VStack(spacing: 8) {
                    decisionActions(decision: decision, terms: terms, cards: cards)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(ToolrollTheme.paper)
                .overlay(alignment: .top) { Divider() }
            }
        } else if waitingForAnswer && !appState.isOffline && (notice == nil || sendingAnswer) {
            EmptyView()
        } else if notice != nil || (next != .none && !dockIsEmpty) || finishOffer != nil {
            VStack(spacing: 10) {
                if let notice, !(sendingAnswer && notice.kind == .confirmed) {
                    NoticeView(notice: notice, verb: next == .reviewChanges ? .accept : .approve, answering: waitingForAnswer)
                }
                switch next {
                case .approvePlan:
                    if isRelease { releaseDock } else { approveDock }
                case .answerQuestion:
                    if appState.isOffline { pausedBar }
                    else if !waitingForAnswer { recoveryAction }
                case .unblockTask:
                    if let cards = steps.value { unblockDock(cards) }
                case .reviewChanges:
                    reviewDock(proxy: proxy)
                case .viewChanges:
                    if let finishOffer { finishDock(finishOffer) }
                    if !finishOffer.isAct {
                        Button("View changes") { jumpToChanges(proxy) }
                            .buttonStyle(OutlineButtonStyle())
                    }
                case .watchLive(let run):
                    Button {
                        liveSheet = LiveSheet(run: run)
                    } label: {
                        Text("Watch live output")
                    }
                    .buttonStyle(OutlineButtonStyle())
                case .none:
                    if let finishOffer { finishDock(finishOffer) }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 8)
            .background {
                ToolrollTheme.paper
                    .overlay(alignment: .top) { Divider().overlay(ToolrollTheme.border) }
                    .ignoresSafeArea(edges: .bottom)
            }
        }
    }

    /// The next step has nothing to say or press yet (still loading), or any more (settled): no bar, not an empty one.
    private var dockIsEmpty: Bool {
        switch next {
        case .approvePlan where isRelease: return releaseOffer == .loading || releaseOffer == .settled
        case .approvePlan: return isDemoDone || (steps.value?.waitingTerms == nil && !appState.isOffline && stepsOnTheWay)
        case .answerQuestion, .unblockTask: return steps.value == nil
        default: return false
        }
    }

    private var stepsOnTheWay: Bool { steps.value == nil || steps.isLoading }
    /// Unlocked, eligible, and not overridden by "Always ask": the tap won't prompt.
    private func unlockedUntil(alwaysAsks: AlwaysAsksReason?) -> Date? {
        guard alwaysAsks == nil, !appState.isOffline else { return nil }
        return appState.approvalsUnlockedUntil(now: Date())
    }

    // MARK: Question & Unblock (Wave 2)

    /// The agent that asked this question: the console's own word on the row, else the agent on the task now.
    private func asker(_ question: StepQuestion) -> String? {
        question.agent ?? (row?.need?.question?.id == question.id ? row?.need?.question?.agent : nil) ?? agent
    }

    private func liveQuestion(_ ask: AgentQuestion, _ cards: StepCards) -> some View {
        let answer = liveDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            HStack {
                AgentFace(agent: ask.agent ?? "Agent", status: .asking, size: 44)
                Text("\(ask.agent ?? "The agent") needs your answer").font(DesignTokens.typeHeadline)
            }
            Text(verbatim: ask.text).font(DesignTokens.typeTitle2).accessibilityAddTraits(.isHeader)
            TextField("Your answer", text: $liveDraft, axis: .vertical)
                .lineLimit(2...6).textFieldStyle(.plain)
                .padding(.horizontal, 14).padding(.vertical, 12)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .accessibilityIdentifier("question.answer")
                .disabled(sendingAnswer)
            if answer.utf16.count > 1500 {
                Text("Shorten your answer to 1,500 characters.").foregroundStyle(ToolrollTheme.dangerInk)
            }
            if needsPasskeySetup {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                Button {
                    guard liveAsk == ask, !sendingAnswer else { return }
                    let scope = appState.chatScope
                    sendingQuestion = ask.id
                    dismissKeyboard()
                    Task {
                        defer { if sendingQuestion == ask.id { sendingQuestion = nil } }
                        if await appState.respond(TaskResponse(task: cards.task.id, question: ask, answer: answer), on: taskId),
                           scope == appState.chatScope, draftQuestion == ask.id {
                            liveDraft = ""
                            actionSuccessCount += 1
                        }
                    }
                } label: { Label("Send answer", systemImage: "person.badge.key") }
                .keyboardShortcut(.return, modifiers: .command)
                .buttonStyle(ThemeButtonStyle(busy: sendingAnswer))
                .disabled(answer.isEmpty || answer.utf16.count > 1500 || sendingAnswer || appState.actionInFlight || !appState.canRunActions)
                .accessibilityIdentifier("question.submit")
            }
        }
        .padding(DesignTokens.spaceLg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: DesignTokens.radiusComposerPhone))
    }

    @ViewBuilder
    private func closedQuestion(_ cards: StepCards) -> some View {
        if let ask = closedAsk, let outcome = ask.closed {
            VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                Text("Question closed").font(DesignTokens.typeHeadline)
                Text(verbatim: ask.text)
                Text(verbatim: outcome).font(DesignTokens.typeCallout)
                if let review = cards.review, review.run == ask.run, canSendBack {
                    Button("Send back with an answer") {
                        let draft = DiffReviews.shared.review(task: taskId, run: review.run, app: appState)
                        if draft.overallNote.isEmpty, draftQuestion == ask.id {
                            draft.overallNote = liveDraft
                        }
                        sendBackTarget = SendBackTarget(run: review.run, source: review.source)
                    }
                    .buttonStyle(ThemeButtonStyle(.secondary))
                    .disabled(appState.actionInFlight || !appState.canRunActions)
                }
            }
            .padding(DesignTokens.spaceLg)
            .frame(maxWidth: .infinity, alignment: .leading).card()
        }
    }

    private func questionContent(_ question: StepQuestion) -> some View {
        let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading))
            : AnyLayout(HStackLayout(spacing: 16))
        let muted = Color.primary.opacity(0.74)
        return VStack(alignment: .leading, spacing: 16) {
            layout {
                AgentFace(agent: asker(question) ?? "Agent", status: .asking, size: 56)
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(asker(question) ?? "The agent") needs your answer").font(.headline)
                    // Irreversible questions have only the question text on the inbox row.
                    if let need = row?.need, need.ask == .answer,
                       need.question?.id == question.id || (need.question == nil && need.line == question.text) {
                        if let at = RelativeTime.date(need.at) {
                            Text("Paused for \(at, style: .relative)").font(.subheadline).foregroundStyle(muted)
                        } else if !need.age.isEmpty {
                            Text("Paused \(need.age)").font(.subheadline).foregroundStyle(muted)
                        }
                    }
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                Text(verbatim: question.text).font(.title.bold()).accessibilityAddTraits(.isHeader)
                if !question.recap.isEmpty && question.recap != question.text {
                    markdownText(question.recap).font(.callout).foregroundStyle(muted)
                }
            }
            if !appState.supportsWorkV2 || question.options.isEmpty {
                recoveryAction
            } else {
                QuestionAnswers(question.options.map {
                    .init($0.id, $0.label, $0.consequence, recommended: $0.recommended, irreversible: !$0.reversible)
                }, note: $answerNote, busy: sendingAnswer, direct: true) { id in
                    guard let option = question.options.first(where: { $0.id == id }) else { return }
                    dismissKeyboard()
                    if option.reversible { sendAnswer(question, option: option, confirm: false) }
                    else { confirmIrreversibleOption = option }
                }
                .id(question.id)
                .disabled(isDemoDone || sendingAnswer || appState.isOffline || appState.actionInFlight || !appState.canRunActions)
                if sendingAnswer { ProgressView("Sending answer…") }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: DesignTokens.radiusComposerPhone))
        .padding(.horizontal, -4)
    }

    private func pausedSteps(_ items: [PlanProgress.Step]) -> some View {
        let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading))
            : AnyLayout(HStackLayout())
        return Button { showSteps = true } label: {
            layout {
                VStack(alignment: .leading, spacing: 3) {
                    Text(PlanProgress.title(agent: agent)).font(.callout)
                    if let step = items.first(where: { $0.status == "active" }) {
                        Text("Paused at “\(step.text)”").font(.footnote).foregroundStyle(Color.primary.opacity(0.74))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                HStack {
                    Text("\(items.count { $0.status == "done" }) of \(items.count)").monospacedDigit()
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.subtle).accessibilityHidden(true)
                }
                .font(.subheadline).foregroundStyle(Color.primary.opacity(0.74))
            }
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 16).padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .sheet(isPresented: $showSteps) {
            NavigationStack {
                ScrollView { PlanProgress(items, agent: agent, asking: true).padding() }
                    .toolbar { Button("Done") { showSteps = false } }
            }
            .presentationDetents([.medium, .large])
        }
    }

    private func answerReceipt(_ answer: AcceptedAnswer) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Image(systemName: "checkmark").accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(answer.agent) has your answer").font(.headline)
                    Text(verbatim: answer.label).font(.subheadline).foregroundStyle(Color.primary.opacity(0.74))
                }
            }
            if let id = answer.nextTask, appState.row(id)?.kind.isNeedsYou == true {
                Button("Next question") { replaceTaskRoute(id) }
                    .buttonStyle(ThemeButtonStyle(.secondary))
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(16).frame(maxWidth: .infinity, alignment: .leading).card(radius: 16)
    }

    private func sendAnswer(_ question: StepQuestion, option: StepQuestion.Option, confirm: Bool) {
        guard activeQuestion == question, question.options.contains(option), !sendingAnswer, !appState.actionInFlight else { return }
        let note = answerNote
        let scope = appState.chatScope
        let name = asker(question) ?? "The agent"
        sendingQuestion = question.id
        Task {
            defer { if sendingQuestion == question.id { sendingQuestion = nil } }
            guard await appState.answerDecision(taskId: taskId, decisionId: question.id, choice: option.id,
                                               label: option.label, note: note, confirm: confirm),
                  scope == appState.chatScope, sendingQuestion == question.id else { return }
            if notice?.kind == .confirmed { appState.clearNotice(for: taskId) }
            guard activeQuestion == nil || activeQuestion?.id == question.id else { return }
            answerNote = ""
            actionSuccessCount += 1
            acceptedAnswer = AcceptedAnswer(id: question.id, agent: name, label: option.label)
            let nextId = await appState.nextWaiting(after: taskId)
            if acceptedAnswer?.id == question.id { acceptedAnswer?.nextTask = nextId }
            await appState.loadLiveFleet()
        }
    }

    /// Only plan decisions advance automatically. A question leaves its receipt on this task.
    private func advanceAfterPlanDecision() async {
        guard appState.steps(taskId).value?.retry == nil else { return }
        let nextId = await appState.nextWaiting(after: taskId)
        var transaction = Transaction(animation: reduceMotion ? nil : .spring())
        transaction.disablesAnimations = reduceMotion
        withTransaction(transaction) {
            if let nextId { replaceTaskRoute(nextId) } else { dismiss() }
        }
    }

    @ViewBuilder
    private func unblockDock(_ cards: StepCards) -> some View {
        if isDemoDone {
            EmptyView()
        } else if appState.isOffline {
            pausedBar
        } else if steps.failure != nil {
            recoveryAction
        } else if let request = cards.recovery, request.choices?.isEmpty == true {
            Button(request.kind == "route" ? "Set up agents" : "Open projects") {
                recoverySettings = request.kind == "route" ? .agents : .projects
            }.buttonStyle(ThemeButtonStyle())
        } else if let request = cards.recovery, request.kind != "plan" && needsPasskeySetup {
            ApprovalsNeedPasskeyCard(appState: appState)
        } else if let request = cards.recovery {
            TaskRecoveryButton(request) { edited in
                Task {
                    if await appState.recoverTask(edited, on: taskId) { actionSuccessCount += 1 }
                }
            }
            .id(request)
            .disabled(appState.actionInFlight || !appState.canRunActions)
        } else if let stopped = cards.stopped {
            // A stopped attempt: Resume lifts exactly that stop (Gate 2 `task.resume`), with the passkey or inside the
            // unlocked approvals window (ApprovalIntent.resume.alwaysLive is false).
            if needsPasskeySetup {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                let until = unlockedUntil(alwaysAsks: nil)
                Button {
                    Task {
                        if await appState.perform(.resume(task: cards.task.id, runId: stopped.run)) { actionSuccessCount += 1 }
                    }
                } label: {
                    actionLabel(until == nil ? "Resume with passkey" : "Resume", glyph: until == nil)
                }
                .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                if cards.resultAsk == nil { caption("Picks up where the stopped attempt left off.") }
            }
        } else if !appState.supportsWorkV2 {
            recoveryAction
        } else if cards.releasable?.digest != nil && needsPasskeySetup {
            ApprovalsNeedPasskeyCard(appState: appState)
        } else if let held = cards.phoneHold {
            Button {
                Task {
                    if let digest = cards.releasable?.digest {
                        if await appState.respond(TaskResponse(task: cards.task.id, hold: held.id, digest: digest), on: taskId) {
                            actionSuccessCount += 1
                        }
                    } else if await appState.unholdTask(taskId: cards.task.id, holdId: held.id) { actionSuccessCount += 1 }
                }
            } label: {
                Text("Release hold")
            }
            .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
            .disabled(appState.actionInFlight || !appState.canRunActions)
            .accessibilityIdentifier("task.unhold")

        } else if let stopped = cards.planStopped {
            Button {
                Task {
                    if await appState.planTaskAgain(taskId: cards.task.id, incident: stopped.incident) { actionSuccessCount += 1 }
                }
            } label: {
                Text("Plan again")
            }
            .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
            .disabled(appState.actionInFlight || !appState.canRunActions)
            .accessibilityIdentifier("task.plan")

        } else if let retry = cards.retry {
            CardActionRow {
                Button("With note") {
                    retryTarget = cards.retry
                    writingRetry = true
                }
                .buttonStyle(ThemeButtonStyle(.secondary))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                Button {
                    Task {
                        if await appState.requeueTask(taskId: cards.task.id, run: retry.run, digest: retry.digest, note: nil) {
                            actionSuccessCount += 1
                        }
                    }
                } label: {
                    Text("Retry build")
                }
                .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
                .accessibilityIdentifier("task.retry")
                .disabled(appState.actionInFlight || !appState.canRunActions)
            }
            .fixedSize(horizontal: false, vertical: true)
            if cards.resultAsk == nil { caption("Queues another attempt under the same approved plan.") }
        } else {
            recoveryAction
        }
    }

    // MARK: Release

    /// The release card as the Mac's sheet shows it: commit, pull request, CI, what approving does (visible before the
    /// passkey), and the changes on demand. Without `release.v1` the dock says to update the Mac.
    @ViewBuilder
    private var releaseContent: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let card = releaseCard {
                VStack(alignment: .leading, spacing: 12) {
                    Text(verbatim: "Commit \(card.shortCommit) · PR #\(card.pr)")
                        .font(.footnote.monospaced().weight(.medium))
                        .foregroundStyle(ToolrollTheme.muted)
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: card.ci.state == "passed" ? "checkmark.circle.fill" : card.ci.state == "failed" ? "xmark.circle.fill" : "clock")
                            .font(.footnote)
                            .foregroundStyle(card.ci.state == "failed" ? ToolrollTheme.dangerInk : ToolrollTheme.muted)
                            .accessibilityHidden(true)
                        Text(verbatim: card.ci.words)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(card.ci.state == "failed" ? ToolrollTheme.dangerInk : ToolrollTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    ForEach(Array((card.consequence + [card.stopped].compactMap { $0 }).enumerated()), id: \.offset) { _, line in
                        Text(verbatim: line)
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.body)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let refusal = card.refusal {
                        Text(verbatim: refusal)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(ToolrollTheme.dangerInk)
                            .padding(11)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(ToolrollTheme.dangerSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    } else if let approved = card.approved {
                        Text(verbatim: "Approved by \(approved.by)")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .card()

                DisclosureGroup(isExpanded: $showReleaseChanges) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(verbatim: card.changes.heading)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                        ForEach(card.changes.commits ?? [], id: \.self) { commit in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(verbatim: String(commit.sha.prefix(7)))
                                    .font(.footnote.monospaced())
                                    .foregroundStyle(ToolrollTheme.muted)
                                Text(verbatim: commit.subject)
                                    .font(.footnote)
                                    .foregroundStyle(ToolrollTheme.body)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    Text(card.changes.commits.map { "Changes (\($0.count))" } ?? "Changes")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .tint(ToolrollTheme.muted)
                .padding(.horizontal, 16)
                .padding(.vertical, 4)
                .card()
            } else if releaseOffer == .loading {
                HStack { Spacer(); ProgressView(); Spacer() }
                    .padding(.vertical, 24)
            }
        }
        .task(id: "\(taskId)#\(appState.refreshTick)#release") { await appState.loadReleaseCard(taskId) }
    }

    private var releaseOffer: ReleaseDock {
        .from(card: releaseCard, features: appState.macFeatures, offline: appState.isOffline, needsPasskey: needsPasskeySetup,
              failure: appState.releaseCardFailures[taskId])
    }

    @ViewBuilder
    private var releaseDock: some View {
        switch releaseOffer {
        case .loading, .settled:
            EmptyView()
        case .paused:
            pausedBar
        case .setUpPasskey:
            ApprovalsNeedPasskeyCard(appState: appState)
        case .updateMac:
            caption("\(ReleaseApprovalCopy.updateMac).")
        case .tryAgain(let why):
            caption(why)
            Button("Try again") { Task { await appState.loadReleaseCard(taskId, again: true) } }
                .buttonStyle(ThemeButtonStyle(busy: false))
                .accessibilityIdentifier("release.tryAgain")
        case .approve(let card):
            Button {
                Task { if await appState.approveRelease(card) { actionSuccessCount += 1 } }
            } label: {
                actionLabel(ReleaseApprovalCopy.action, glyph: true)
            }
            .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
            .disabled(appState.actionInFlight || !appState.canRunActions)
            caption(AlwaysAsksReason.release.caption)
        }
    }

    // MARK: Approve

    @ViewBuilder
    private var approveDock: some View {
        if isDemoDone {
            EmptyView()
        } else if let terms = steps.value?.waitingTerms {
            let alwaysAsks = steps.value?.approveAlwaysAsks
            let until = unlockedUntil(alwaysAsks: alwaysAsks)
            if appState.isOffline {
                pausedBar
            } else if needsPasskeySetup {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                Button {
                    Task {
                        if await appState.perform(.approve(task: taskId, digest: terms.key), shownTerms: terms) {
                            actionSuccessCount += 1
                        }
                    }
                } label: {
                    actionLabel(
                        notice?.kind == .changed ? "Approve the new plan" : (until == nil ? "Approve with passkey" : "Approve plan"),
                        glyph: until == nil
                    )
                }
                .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                .accessibilityIdentifier("task.approve")
                if notice?.kind != .changed {
                    caption(approveCaption(alwaysAsks: alwaysAsks, unlocked: until != nil))
                }
            }
        } else if appState.isOffline {
            pausedBar
        } else if !stepsOnTheWay {
            tryAgain(steps.failure ?? "This plan isn't ready to approve yet.")
        }
    }

    private func approveCaption(alwaysAsks: AlwaysAsksReason?, unlocked: Bool) -> String {
        if let alwaysAsks { return alwaysAsks.caption }
        if unlocked { return "No passkey prompt while approvals are unlocked." }
        if case .viewingOnly(let reason) = appState.approvalsAccess, reason == .macAsksEveryTime || reason == .alwaysAsk {
            return AppLockPolicy.viewingOnlyMessage(reason)
        }
        if steps.value?.task.state == "done" { return "After approval, choose Retry build to start." }
        return "\(DeviceUnlockName.current) confirms it's you. The build starts right after."
    }

    @ViewBuilder
    private func reviewDock(proxy: ScrollViewProxy) -> some View {
        let alwaysAsks = steps.value?.acceptAlwaysAsks
        let until = unlockedUntil(alwaysAsks: alwaysAsks)
        let ask = steps.value?.resultAsk
        let review = steps.value?.review
        let act = ask?.act ?? (review?.checksFailed == true ? "fix" : review?.cannotAccept == true ? "wait" : "accept")
        let revision = steps.value.flatMap { revisionTarget($0) }
        if !isDemoDone, let cards = steps.value {
            if appState.isOffline { pausedBar }
            else if steps.failure != nil { recoveryAction }
            else if needsPasskeySetup && ResultAsk.requiresPasskeySetup(act) {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                if ask == nil, let line = review?.accept?.blockers.first {
                    caption(line).accessibilityIdentifier("review.effect")
                } else if act == "accept", let review, !review.cannotAccept {
                    caption(alwaysAsks?.caption ?? "Marks the task complete without publishing.")
                        .accessibilityIdentifier("review.effect")
                }
                HStack(spacing: DesignTokens.spaceSm) {
                    Button {
                        if let first = firstFileRoute { openRoute(.diff(first)) } else { jumpToChanges(proxy) }
                    } label: { Image(systemName: "doc.text.magnifyingglass") }
                    .accessibilityLabel("Review diff")
                    .buttonStyle(RoundIconButtonStyle())
                    .disabled(firstFileRoute == nil && (diff.value?.files.isEmpty ?? true))
                    if act == "accept", let review, !review.cannotAccept {
                        Button {
                            if alwaysAsks == .exception {
                                exceptionTarget = ExceptionTarget(pin: PinnedResult(review))
                            } else {
                                Task {
                                    let intent = ApprovalIntent.accept(task: taskId, runId: review.run, receiptDigest: review.receipt, note: nil, publish: false)
                                    if await appState.perform(intent) {
                                        actionSuccessCount += 1
                                        doneToast = "Accepted"
                                        withAnimation(.snappy(duration: 0.3)) { approvedFlash = true }
                                        try? await Task.sleep(for: .milliseconds(reduceMotion ? 300 : 900))
                                        approvedFlash = false
                                    }
                                }
                            }
                        } label: {
                            actionLabel(ask?.label ?? (alwaysAsks != nil ? "Accept with passkey" : "Accept result"), glyph: until == nil)
                        }
                        .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
                        .accessibilityIdentifier("task.complete")
                        .disabled(appState.actionInFlight || !appState.canRunActions)
                    } else if act == "wait" {
                        Spacer()
                        if let run = cards.liveRun { Button("Watch live output") { liveSheet = LiveSheet(run: run) } }
                    } else if act == "fix", let review = revision {
                        Button("Send back to fix") { sendBackTarget = SendBackTarget(run: review.run, source: review.source) }
                            .buttonStyle(ThemeButtonStyle())
                    } else if act == "decide", let request = cards.recovery {
                        Button("Decide") {
                            answered = 0
                            decisionReason = ask?.changed ?? ""
                            deciding = request
                        }
                        .buttonStyle(ThemeButtonStyle())
                    } else if let ask, ["review", "checks"].contains(act) {
                        Button(ask.label) {
                            let scope = appState.chatScope
                            Task {
                                guard scope == appState.chatScope else { return }
                                await appState.retryResult(cards, on: taskId)
                            }
                        }
                            .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
                    } else if act == "models" {
                        Button("Choose review model") { recoverySettings = .agents }.buttonStyle(ThemeButtonStyle())
                    } else if act == "mac" {
                        recoveryAction
                    }
                    if act != "fix", closedAsk == nil, let review = revision {
                        CardMenu(label: "More choices") {
                            Button("Send back", systemImage: "arrow.uturn.backward") {
                                sendBackTarget = SendBackTarget(run: review.run, source: review.source)
                            }
                            if act == "accept", case .act(let label, let request, _, _)? = finishOffer, case .openPullRequest = request {
                                Button(label, systemImage: "arrow.triangle.pull") { finishItem = FinishSheetItem(request: request) }
                            }
                        }
                    }
                }
                .disabled(appState.actionInFlight || !appState.canRunActions)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /// Send back goes to a Mac that takes it (work.v1), never offline; the demo refuses it in plain words when sent.
    private var canSendBack: Bool {
        !isDemoDone && !appState.isOffline && (appState.usesDemoData || appState.macFeatures?.contains(WorkFeature.flag) == true)
    }

    private var retryComposer: some View {
        let note = retryNote.trimmingCharacters(in: .whitespacesAndNewlines)
        let current = steps.value?.retry == retryTarget && retryTarget != nil
        return VStack(alignment: .leading, spacing: 6) {
            if !current {
                Text("This attempt changed. Close the note and review the task.")
                    .font(.footnote).foregroundStyle(ToolrollTheme.danger)
            } else if let notice {
                NoticeView(notice: notice, verb: .approve)
            } else if let suggestion = steps.value?.failure?.suggestion, !suggestion.isEmpty {
                ScrollView { Text(verbatim: suggestion).frame(maxWidth: .infinity, alignment: .leading) }
                    .font(.footnote).foregroundStyle(.secondary)
                    .frame(maxHeight: 72).scrollBounceBehavior(.basedOnSize)
            }
            InlineComposer(text: $retryNote, prompt: "Note for the next attempt", action: "Retry",
                           busy: appState.actionInFlight, enabled: current && !note.isEmpty && appState.canRunActions,
                           cancel: { writingRetry = false }) {
                guard let cards = steps.value, let target = retryTarget, cards.retry == target else { return }
                Task {
                    if await appState.requeueTask(taskId: cards.task.id, run: target.run, digest: target.digest, note: note) {
                        writingRetry = false
                        retryNote = ""
                        actionSuccessCount += 1
                    }
                }
            }
        }
        .composerDock()
    }

    private func isCurrent(_ target: SendBackTarget) -> Bool {
        guard let cards = steps.value, let review = revisionTarget(cards) else { return false }
        if let pin = target.decision, cards.resultAsk?.act != "decide" || cards.recovery != pin || FindingPin(pin) == nil { return false }
        return review.run == target.run && review.source == target.source
    }

    private func sendBack(_ target: SendBackTarget) async {
        guard isCurrent(target) else { return }
        let scope = appState.chatScope
        let review = DiffReviews.shared.review(task: taskId, run: target.run, app: appState)
        guard let result = await review.sendBack(source: target.source, app: appState, decision: target.decision.flatMap { FindingPin($0) }),
              scope == appState.chatScope else { return }
        sendBackTarget = nil
        actionSuccessCount += 1
        await appState.loadTask(taskId, quiet: true)
        if scope == appState.chatScope, result.task != taskId { replaceTaskRoute(result.task) }
    }

    /// Update and check again: the same send back, with the Mac's own note about the branch, on the exact result shown.
    private func bringUpToDate(_ behind: BehindMain) async {
        guard steps.value?.behindMain == behind else { return }
        let review = DiffReviews.shared.review(task: taskId, run: behind.run, app: appState)
        if !review.overallNote.contains(behind.note) {
            review.overallNote = [behind.note, review.overallNote].filter { !$0.isEmpty }.joined(separator: "\n\n")
        }
        guard review.canSend else {
            sendBackTarget = SendBackTarget(run: behind.run, source: behind.source)
            return
        }
        guard let result = await review.sendBack(source: behind.source, app: appState) else {
            updateProblem = review.sendProblem
            return
        }
        updateProblem = nil
        actionSuccessCount += 1
        await appState.loadTask(taskId, quiet: true)
        if result.task != taskId { replaceTaskRoute(result.task) }
    }

    /// Finishing requires a review of the current terms from the Mac.
    @ViewBuilder
    private func finishDock(_ offer: FinishOffer) -> some View {
        if offer.isAct, appState.isOffline {
            pausedBar
        } else if offer.isAct, needsPasskeySetup {
            ApprovalsNeedPasskeyCard(appState: appState)
        } else if case .update(let behind) = offer {
            FinishUpdateDock(behind: behind, enabled: canSendBack && !appState.actionInFlight && appState.canRunActions,
                             problem: updateProblem) { await bringUpToDate(behind) }
        } else {
            FinishDock(offer: offer, enabled: !appState.actionInFlight && appState.canRunActions, hasHandoff: handoffURL != nil,
                       onAct: { dismissKeyboard(); finishItem = FinishSheetItem(request: $0) }, onOpenOnMac: { showOpenOnMac = true })
        }
    }

    private var needsPasskeySetup: Bool {
        !appState.isDemoMode && appState.passkeyStatus?.registered == false
    }

    @ViewBuilder
    private func actionLabel(_ text: String, glyph: Bool) -> some View {
        if glyph {
            Label(text, systemImage: "faceid").fixedSize(horizontal: false, vertical: true)
        } else {
            Text(text).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func caption(_ text: String) -> some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(ToolrollTheme.muted)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var pausedBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "wifi.slash").font(.footnote).accessibilityHidden(true)
            Text("Paused · your Mac is offline").font(.subheadline.weight(.medium))
        }
        .foregroundStyle(ToolrollTheme.muted)
        .frame(maxWidth: .infinity, minHeight: 52)
        .card(radius: 12)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var recoveryAction: some View {
        let href = row?.need?.action?.href ?? ""
        if let failure = steps.failure {
            tryAgain(failure)
        } else if !appState.supportsWorkV2 || next == .answerQuestion && steps.value?.taskReplies != true {
            Button("Check for updates") { appState.openUpdateRoute(.updates) }
                .buttonStyle(ThemeButtonStyle())
        } else if href.hasPrefix("/settings/agents") || href.hasPrefix("/settings/computers") {
            Button("Check agents") { recoverySettings = .agents }.buttonStyle(ThemeButtonStyle())
        } else if href.hasPrefix("/settings/projects") || href.hasPrefix("/projects") {
            Button("Review projects") { recoverySettings = .projects }.buttonStyle(ThemeButtonStyle())
        } else if case .task(let earlier) = EngineLink(href), earlier != taskId {
            Button("Open required task") { SystemRouter.shared.route(.task(earlier)) }.buttonStyle(ThemeButtonStyle())
        } else {
            Button("Refresh task") {
                Task {
                    await appState.loadInbox(.needsYou, quiet: true)
                    await appState.loadTask(taskId)
                }
            }.buttonStyle(ThemeButtonStyle(busy: steps.isLoading))
        }
    }

    @ViewBuilder
    private func tryAgain(_ why: String) -> some View {
        caption(why)
        Button("Try again") { Task { await appState.loadTask(taskId) } }
            .buttonStyle(ThemeButtonStyle(busy: false))
            .accessibilityIdentifier("task.tryAgain")
    }

    private var firstFileRoute: DiffRoute? {
        guard let value = diff.value, let run = value.run,
              let entry = value.files.first(where: { !$0.binary }) else { return nil }
        return DiffRoute(task: taskId, run: run, file: entry.file, path: entry.path,
                         additions: entry.additions, deletions: entry.deletions)
    }

    private func jumpToChanges(_ proxy: ScrollViewProxy) {
        withAnimation(interactionSpring) { proxy.scrollTo("changes", anchor: .top) }
    }

    // MARK: Bits

    private func loadFailure(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Couldn't load this task")
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
            Button("Try again") { Task { await appState.loadTask(taskId) } }
                .buttonStyle(PillButtonStyle(filled: true))
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    private func projectName(_ path: String) -> String {
        (path as NSString).lastPathComponent
    }
}

private struct TaskStages: View {
    let chain: [StepCard]
    let check: WorkCheck?
    let paused: Bool
    let offline: Bool
    @State private var expanded = false
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        Button { expanded.toggle() } label: {
            ViewThatFits(in: .horizontal) {
                if !type.isAccessibilitySize {
                    HStack(spacing: 6) {
                        ForEach(Array(chain.enumerated()), id: \.offset) { index, card in
                            if index > 0 {
                                Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                                    .accessibilityHidden(true)
                            }
                            stageLabel(card)
                        }
                    }
                    .fixedSize()
                }
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(chain) { stageLabel($0) }
                }
            }
            .font(.footnote)
            .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .multilineTextAlignment(.leading)
        .accessibilityHint(expanded ? "Hides stage notes" : "Shows stage notes")
        .accessibilityIdentifier("task.stages")

        if expanded {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(chain) { card in
                    VStack(alignment: .leading, spacing: 4) {
                        stageLabel(card)
                        let superseded = card.key == .checks && check != nil
                        if !superseded && !card.sentence.isEmpty && card.sentence != card.label {
                            Text(verbatim: card.sentence).foregroundStyle(Color.primary.opacity(0.74))
                        }
                    }
                }
            }
            .font(.subheadline).fixedSize(horizontal: false, vertical: true)
            .padding(16).frame(maxWidth: .infinity, alignment: .leading).card()
        }
    }

    private func stageLabel(_ card: StepCard) -> some View {
        let state = card.stage(check: check, paused: paused, offline: offline)
        let name = card.key == .ready && card.label == "Ready" && !chain.contains(where: { $0.key == .review })
            ? "Review" : card.label
        let text = switch state {
        case .failed: "\(name) failed"
        case .unavailable: check == .stale ? "\(name) out of date" : check == .unreadable ? "\(name) unreadable" : "\(name) unavailable"
        case .skipped: "\(name) skipped"
        case .paused: "\(name) paused"
        case .offline: "\(name) offline"
        case .waiting: "\(name) waiting"
        default: name
        }
        return HStack(spacing: 3) {
            if state == .finished { Image(systemName: "checkmark").font(.caption2).accessibilityHidden(true) }
            Text(verbatim: text)
        }
        .fontWeight(state == .current || state == .failed || card.state == .current ? .bold : .regular)
        .foregroundStyle(state == .finished || state == .pending ? Color.primary.opacity(0.74) : Color.primary)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(state == .finished ? "\(name) finished" : text)
    }
}

/// A protected or release plan / result: outlined in ink, saying it always asks.
private struct RiskBanner: View {
    let reason: AlwaysAsksReason
    let paths: [String]
    let verb: String

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "checkmark.shield")
                .font(.title3)
                .foregroundStyle(ToolrollTheme.ink)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(reason == .release ? "Release" : "Protected work")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                Text(detail)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.body)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(ToolrollTheme.ink, lineWidth: 1.5))
        .accessibilityElement(children: .combine)
    }

    private var detail: AttributedString {
        let tail = "\(verb) always asks for your passkey, even when approvals are unlocked."
        if reason == .release { return AttributedString("This is a release. " + tail) }
        guard !paths.isEmpty else { return AttributedString("This task touches protected paths. " + tail) }
        var text = AttributedString("Changes ")
        var list = AttributedString(paths.joined(separator: ", "))
        list.font = .footnote.monospaced()
        text += list
        text += AttributedString(paths.count == 1 ? ", a protected path. " : ", protected paths. ")
        text += AttributedString(tail)
        return text
    }
}

/// The task's one notice: a confirmation (green), a changed plan/result (outlined), or why nothing happened.
private struct NoticeView: View {
    let notice: TaskNotice
    let verb: PasskeyApprovalVerb
    var answering = false

    var body: some View {
        switch notice.kind {
        case .confirmed:
            HStack(spacing: 10) {
                Image(systemName: "checkmark.circle.fill").accessibilityHidden(true)
                Text(notice.text).font(.subheadline.weight(.medium))
                Spacer(minLength: 8)
                if let at = notice.at {
                    Text(at.formatted(date: .omitted, time: .shortened)).font(.caption).opacity(0.85)
                }
            }
            .foregroundStyle(ToolrollTheme.successInk)
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(ToolrollTheme.successSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.updatesFrequently)
        case .changed, .failed:
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.circle")
                    .foregroundStyle(notice.kind == .failed ? ToolrollTheme.danger : ToolrollTheme.ink)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(heading).font(.subheadline.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
                    Text(notice.text)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
            .accessibilityElement(children: .combine)
        }
    }

    private var heading: String {
        switch notice.kind {
        case .changed: return verb == .approve ? "The plan changed while you were reading" : "The result changed while you were reading"
        case .failed: return answering ? "Answer not confirmed" : verb == .approve ? "Not approved" : "Not accepted"
        case .confirmed: return ""
        }
    }
}

/// Shown above the system passkey sheet: what this assertion signs, in the Mac's words (ADR 0005).
struct SigningBanner: View {
    let wording: String?

    var body: some View {
        if let wording {
            VStack(alignment: .leading, spacing: 4) {
                Text("Confirming with your passkey")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                Text(wording)
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.body)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
            .shadow(color: .black.opacity(0.08), radius: 12, y: 4)
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .transition(.move(edge: .top).combined(with: .opacity))
            .accessibilityElement(children: .combine)
        }
    }
}

/// Accept with exception: failed checks first, the pinned result, then why it's OK.
private struct ExceptionAcceptSheet: View {
    let title: String
    let pin: PinnedResult
    let blockers: [String]
    let inFlight: Bool
    let onAccept: (String) -> Void
    @State private var note = ""
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool

    private var trimmed: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !blockers.isEmpty {
                        HStack(alignment: .top, spacing: 12) {
                            Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 6) {
                                Text(blockers.count == 1 ? "1 check failed" : "\(blockers.count) checks failed")
                                    .font(.subheadline.weight(.semibold))
                                ForEach(Array(blockers.enumerated()), id: \.offset) { _, line in
                                    markdownText(line).font(.footnote)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .foregroundStyle(ToolrollTheme.dangerInk)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)
                        .background(ToolrollTheme.dangerSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }

                    VStack(spacing: 0) {
                        row("You're accepting", Text(title).font(.subheadline.weight(.medium)))
                        Divider().overlay(ToolrollTheme.hairline)
                        row("Result", Text("run \(pin.run) · \(String(pin.receipt.prefix(7)))").font(.footnote.weight(.medium)))
                    }
                    .card()

                    VStack(alignment: .leading, spacing: 8) {
                        Text("Why is it OK to accept?")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.ink)
                        TextField(
                            "For example: the e2e failure is the known flaky login test; tracked in #212.",
                            text: $note, axis: .vertical
                        )
                        .lineLimit(4...8)
                        .focused($focused)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
                        .accessibilityLabel("Why is it OK to accept?")
                        Text("Your note is saved with the approval and shown to your team.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 8)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 8) {
                    Button {
                        onAccept(trimmed)
                    } label: {
                        Label("Accept with passkey", systemImage: "faceid")
                    }
                    .buttonStyle(DeliberateButtonStyle(busy: inFlight))
                    .disabled(trimmed.isEmpty || inFlight)
                    Text(trimmed.isEmpty
                         ? "Write why it's OK to accept first. Always asks for your passkey."
                         : "Always asks for your passkey · exception. If the result changes, this sheet closes.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .multilineTextAlignment(.center)
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 12)
                .background(ToolrollTheme.paper)
            }
            .navigationTitle("Accept with exception")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .themedSheetBackground()
        .presentationDetents([.large])
    }

    private func row(_ label: String, _ value: Text) -> some View {
        HStack {
            Text(label).font(.subheadline).foregroundStyle(ToolrollTheme.muted)
            Spacer(minLength: 12)
            value.foregroundStyle(ToolrollTheme.ink).lineLimit(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }
}

private struct FileRow: View, Equatable {
    let entry: ResultDiffEntry
    var isProtected: Bool = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.entry == rhs.entry && lhs.isProtected == rhs.isProtected
    }

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text((entry.path as NSString).lastPathComponent)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                let folder = (entry.path as NSString).deletingLastPathComponent
                if !folder.isEmpty || isProtected {
                    Text(folder + (isProtected ? (folder.isEmpty ? "protected" : " · protected") : ""))
                        .font(.caption.monospaced())
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
            }
            Spacer(minLength: 8)
            if entry.binary {
                Text("binary").font(.caption).foregroundStyle(ToolrollTheme.muted)
            } else {
                HStack(spacing: 5) {
                    Text("+\(entry.additions)").foregroundStyle(ToolrollTheme.success)
                    Text("−\(entry.deletions)").foregroundStyle(ToolrollTheme.danger)
                }
                .font(.footnote.weight(.medium))
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(minHeight: 48)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(entry.path)\(isProtected ? ", protected" : ""), \(entry.additions) added, \(entry.deletions) removed")
    }
}

extension String {
    var trimmingTrailingPeriod: String {
        if hasSuffix(".") && !hasSuffix("..") {
            return String(dropLast())
        }
        return self
    }
}

// MARK: - Result evidence (work.result.v1)

/// What the web's result shows besides the change: its proof screenshots and its check's output. Shown only when the
/// Mac sends them; nothing at all when it doesn't (an older Mac) or the result saved neither.
struct ResultEvidenceSection: View {
    let appState: CompanionAppState
    let task: String
    /// The result run under review; nil: the task's current result, as the Mac picks it.
    let run: Int?
    /// The task's latest result run: a retry that ends in another result reads that one's evidence.
    let latestRun: Int?
    /// The review's "All 42 checks passed": said here, as the check's openable row once its output arrives.
    var passedSummary: String?
    /// The failure is already said above: the output's row then only names what it opens.
    var failureSaid = false
    var onDemand = false
    var loaded: ((TaskResultEvidence?) -> Void)?

    @State private var evidence: CachedTaskEvidence?
    @State private var viewing: ResultScreenshot?
    @State private var previews: [Int: Bool] = [:]
    @State private var expanded = false
    @State private var failed = false
    @State private var retry = 0

    private var scope: String? { appState.chatScope }

    private var evidenceLoadKey: String {
        ResultEvidenceDisplay.loadKey(scope: scope, task: task, run: run, latestRun: latestRun, supported: appState.supportsResultEvidence)
    }

    private var displayedEvidence: TaskResultEvidence? {
        if let evidence, evidence.key == evidenceLoadKey { return evidence.evidence }
        let cached = appState.taskBox(task).cachedEvidence
        return cached?.key == evidenceLoadKey ? cached?.evidence : nil
    }

    var body: some View {
        if onDemand && appState.supportsResultEvidence {
            DisclosureGroup("Checks and screenshots", isExpanded: $expanded) {
                if expanded { content }
            }
        } else if !onDemand { content }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 0) {
            let current = displayedEvidence
            let shots = current?.otherScreenshots ?? []
            if failed && current != nil {
                HStack(spacing: 8) {
                    Text("Couldn’t refresh checks and screenshots.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                    Spacer(minLength: 8)
                    Button("Retry") { retry += 1 }
                        .font(.footnote.weight(.medium))
                        .buttonStyle(.borderless)
                        .frame(minHeight: 44)
                }
                .padding(.bottom, 6)
            }
            if onDemand && current == nil && !failed {
                ProgressView()
            } else if failed && current == nil {
                Button("Couldn’t load evidence. Retry") { retry += 1 }
            } else if let evidence = current, let rows = evidence.proof, let shown = evidence.run {
                let details = VStack(alignment: .leading, spacing: 8) {
                    Text("Build #\(shown)" + (evidence.revision.map { " · " + String($0.prefix(8)) } ?? "")).font(.footnote)
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        let line = row.label + " — " + row.result
                        if let artifact = row.artifact, let checks = artifact == evidence.outputArtifact ? evidence.checks : evidence.otherOutputs?[String(artifact)] {
                            ResultCheckDisclosure(checks: checks, title: line, quiet: true)
                        } else { Text(verbatim: line) }
                    }
                    if !shots.isEmpty { screenshots(shots) }
                    if let count = evidence.unavailableScreens { Text("Screenshots unavailable (\(count))") }
                    else if evidence.screenshots.isEmpty { Text("No screenshots saved") }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 14) {
                    beforeAfter(evidence)
                    if onDemand { details } else { DisclosureGroup("Checks and screenshots") { details } }
                }
            } else if let evidence = current, !evidence.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    // What it looks like before how it was checked.
                    beforeAfter(evidence)
                    if !shots.isEmpty {
                        screenshots(shots)
                    }
                    if let count = evidence.unavailableScreens { Text("Screenshots unavailable (\(count))") }
                    if let checks = evidence.checks {
                        ResultCheckDisclosure(checks: checks, title: failureSaid ? "Check output" : ResultEvidenceDisplay.checksTitle(checks, passedSummary: passedSummary), quiet: failureSaid)
                    }
                }
            } else if onDemand { Text("No evidence saved") }
        }
        .id(evidenceLoadKey)
        .task(id: evidenceLoadKey + "#\(retry)") {
            let key = evidenceLoadKey
            if evidence?.key != key {
                viewing = nil
                previews.removeAll()
            }
            let cached = appState.taskBox(task).cachedEvidence
            if let cached, cached.key == key {
                evidence = cached
                loaded?(cached.evidence)
            } else if evidence?.key != key {
                // Another result or scope: nothing of the last one stays on screen while this one loads.
                evidence = nil
                loaded?(nil)
            }
            failed = false
            guard appState.supportsResultEvidence else { return }
            let read = try? await appState.resultEvidence(task: task, run: run, scope: scope)
            guard !Task.isCancelled, key == evidenceLoadKey else { return }
            guard let read, run == nil || read.run == run else {
                failed = true
                return
            }
            let next = CachedTaskEvidence(key: key, evidence: read)
            if evidence != next { evidence = next }
            _ = appState.taskBox(task).setCachedEvidence(next)
            loaded?(read)
        }
        .cancelAlertOnPresentation(viewing != nil)
        .fullScreenCover(item: $viewing) { shot in
            if let shown = displayedEvidence?.run {
                ResultScreenshotViewer(appState: appState, task: task, run: shown, scope: scope, shots: displayedEvidence?.screenshots ?? [shot], start: shot)
            }
        }
    }

    @ViewBuilder
    private func beforeAfter(_ evidence: TaskResultEvidence) -> some View {
        if let comparisons = evidence.beforeAfter, !comparisons.isEmpty {
            BeforeAfterProofView(appState: appState, task: task, scope: scope, comparisons: comparisons)
        }
    }

    private func screenshots(_ shots: [ResultScreenshot]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel("Screenshots")
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 10) {
                    ForEach(shots) { shot in
                        let state = previews[shot.artifact]
                        Button { viewing = shot } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                ResultShotImage(appState: appState, task: task, run: displayedEvidence?.run ?? run ?? 0, scope: scope,
                                                shot: shot, fit: .fill, onLoad: { previews[shot.artifact] = $0 })
                                    .frame(width: 132, height: 200, alignment: .top)
                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                Text(verbatim: shot.title)
                                    .font(.caption)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                                    .frame(width: 132, alignment: .leading)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("Screenshot: \(shot.title)")
                        .accessibilityValue(state == false ? "Unavailable" : state == true ? "Loaded" : "Loading")
                        .accessibilityHint("Opens it full screen")
                        .accessibilityAddTraits(.isImage)
                    }
                }
            }
            .scrollClipDisabled()
        }
    }
}

/// One screenshot, read once and kept for the session; a spinner while it loads, and a retry when it can't be read.
struct ResultShotImage: View {
    let appState: CompanionAppState
    let task: String
    let run: Int
    let scope: String?
    let shot: ResultScreenshot
    var fit: ContentMode = .fit
    var onLoad: ((Bool) -> Void)?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var image: ProofImage?
    @State private var failed = false
    @State private var attempt = 0

    /// The row's are small; full screen they can be zoomed.
    @State private var visible = false
    private var detail: ProofDetail { fit == .fill ? .row : .full }
    private var key: String { ResultImages.key(scope: scope, task: task, run: run, artifact: shot.artifact) }

    var body: some View {
        ZStack {
            ToolrollTheme.raised
            if let image = (image ?? ResultImages.shared.picture(key, detail)).map({ Image(decorative: $0.image, scale: 1) }) {
                // Filled, it shows the top of the screen, where a screen says what it is.
                if fit == .fill {
                    // Its overflow is clipped but would still take taps meant for the row below.
                    Color.clear.overlay(alignment: .top) { image.resizable().aspectRatio(contentMode: .fill).allowsHitTesting(false) }
                } else {
                    image.resizable().aspectRatio(contentMode: fit)
                        .accessibilityElement().accessibilityLabel("Full screenshot").accessibilityIdentifier("picture.full")
                }
            } else if failed {
                if fit == .fill {
                    Label("Open full image", systemImage: "photo").font(.caption)
                } else {
                    Button { failed = false; attempt += 1 } label: { Label("Try again", systemImage: "arrow.clockwise").font(.caption) }
                        .accessibilityLabel("Couldn't load this screenshot. Try again")
                }
            } else {
                if fit == .fit, let preview = ResultImages.shared.picture(key, .row) {
                    Image(decorative: preview.image, scale: 1).resizable().scaledToFit()
                }
                ProgressView()
            }
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.16), value: image != nil)
        .onChange(of: appState.pictureReachable) {
            if failed { failed = false; attempt += 1 }
        }
        .onChange(of: image != nil) { _, ready in if ready { onLoad?(true) } }
        .onGeometryChange(for: Bool.self) { proxy in
            let frame = CGRect(origin: .zero, size: proxy.size)
            let across = proxy.bounds(of: .scrollView(axis: .horizontal)) ?? frame
            let down = proxy.bounds(of: .scrollView(axis: .vertical)) ?? frame
            return across.maxX > 0 && across.minX < frame.maxX && down.maxY > 0 && down.minY < frame.maxY
        } action: { visible = $0 }
        .task(id: "\(key)#\(attempt)#\(visible || fit == .fit)") {
            guard !failed, fit == .fit || visible else { return }
            image = ResultImages.shared.picture(key, detail)
            guard image == nil else { return }
            failed = false
            do {
                image = try await ResultImages.shared.load(shot, detail, run: run, appState: appState, task: task, scope: scope)
            } catch {
                if !Task.isCancelled { failed = true; onLoad?(false) }
            }
        }
    }
}

/// A result's screenshots full screen: swipe between them, pinch or double-tap to zoom.
struct ResultScreenshotViewer: View {
    let appState: CompanionAppState
    let task: String
    let run: Int
    let scope: String?
    let shots: [ResultScreenshot]
    let start: ResultScreenshot

    @State private var current: Int = 0
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            TabView(selection: $current) {
                ForEach(shots) { shot in
                    VStack(spacing: 12) {
                        ZoomableShot {
                            if current == shot.artifact {
                                ResultShotImage(appState: appState, task: task, run: run, scope: scope, shot: shot)
                            } else { ToolrollTheme.raised }
                        }
                        Text(verbatim: shot.title)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 20)
                            .padding(.bottom, 28)
                    }
                    .tag(shot.artifact)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: shots.count > 1 ? .automatic : .never))
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .onAppear { current = start.artifact }
    }
}

/// Pinch to zoom (1×–4×), drag while zoomed, double-tap to zoom in or back.
private struct ZoomableShot<Content: View>: View {
    @ViewBuilder let content: () -> Content
    @State private var scale: CGFloat = 1
    @State private var settled: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var dragged: CGSize = .zero
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        content()
            .scaleEffect(scale)
            .offset(offset)
            .gesture(
                MagnifyGesture()
                    .onChanged { value in scale = min(4, max(1, settled * value.magnification)) }
                    .onEnded { _ in
                        settled = scale
                        if scale == 1 { offset = .zero; dragged = .zero }
                    }
                    .simultaneously(with: DragGesture()
                        .onChanged { value in
                            guard scale > 1 else { return }
                            offset = CGSize(width: dragged.width + value.translation.width, height: dragged.height + value.translation.height)
                        }
                        .onEnded { _ in dragged = offset })
            )
            .onTapGesture(count: 2) {
                withAnimation(reduceMotion ? nil : .spring()) {
                    let zoomed = scale > 1
                    scale = zoomed ? 1 : 2
                    settled = scale
                    if zoomed { offset = .zero; dragged = .zero }
                }
            }
            .padding(.horizontal, 12)
            .accessibilityAddTraits(.isImage)
    }
}

/// "All 42 checks passed", from the Checks step, when the Mac sent no check output to open.
struct PassedChecksLabel: View {
    let text: String

    var body: some View {
        Label(text, systemImage: "checkmark.circle.fill")
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ToolrollTheme.success)
    }
}

/// A result's summary, kept to a few lines until it is opened, so the screenshots stay in view.
private struct ResultSummaryText: View {
    let text: String
    @State private var open = false
    @State private var full: CGFloat = 0
    @State private var shown: CGFloat = 0

    private var words: some View {
        markdownText(text).font(.subheadline).lineSpacing(3)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            words
                .foregroundStyle(ToolrollTheme.ink)
                .lineLimit(open ? nil : 4)
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { shown = $0 }
                .background(alignment: .top) {
                    words.fixedSize(horizontal: false, vertical: true).hidden().accessibilityHidden(true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { full = $0 }
                }
            if open || full > shown + 1 {
                Button(open ? "Less" : "More") { open.toggle() }
                    .font(.subheadline.weight(.medium))
                    .buttonStyle(.borderless)
                    .frame(minHeight: 32)
                    .accessibilityHint(open ? "Shortens the summary" : "Shows the whole summary")
            }
        }
    }
}

/// Why the checks failed, in plain words, where the decision starts. Until the Mac sends the output it says what is known.
private struct ResultFailureCard: View {
    let failure: ResultFailure?
    /// What else refuses it (a high-severity finding), in the Mac's own words.
    let others: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(failure?.headline ?? "The checks didn't pass")
                .font(.headline)
                .foregroundStyle(ToolrollTheme.dangerInk)
            if let test = failure?.test {
                Text(verbatim: test).font(.subheadline)
            }
            if let reason = failure?.reason {
                Text(verbatim: reason).font(.subheadline).foregroundStyle(ToolrollTheme.body)
            }
            if failure?.timedOut == true {
                Text("A busy Mac can cause a timeout. Ask the lead to run the checks again.")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.body)
                    .padding(.top, 2)
            }
            ForEach(Array(others.enumerated()), id: \.offset) { _, line in
                Text(verbatim: line).font(.footnote).foregroundStyle(ToolrollTheme.body)
            }
        }
        .foregroundStyle(ToolrollTheme.ink)
        .fixedSize(horizontal: false, vertical: true)
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.dangerSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("result.failure")
    }
}

/// The check's output, collapsed to one line that says how it went; open, its command and the lines up to the one it
/// failed on (the whole log is on the Mac).
struct ResultCheckDisclosure: View {
    let checks: ResultCheckOutput
    /// Its one line ("Check failed · exit 1", or the review's "All 42 checks passed").
    var title: String?
    /// Plain ink and no mark: the result's failure is said above.
    var quiet = false
    @State private var open = false

    var body: some View {
        if quiet { disclosure } else { disclosure.card() }
    }

    private var disclosure: some View {
        DisclosureGroup(isExpanded: $open) {
            VStack(alignment: .leading, spacing: 10) {
                if let command = checks.command {
                    Text(verbatim: "$ \(command)")
                        .font(.footnote.monospaced())
                        .foregroundStyle(ToolrollTheme.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let exit = checks.exitLine {
                    Text(verbatim: exit)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
                if !checks.lines.isEmpty {
                    ScrollView(.horizontal) {
                        VStack(alignment: .leading, spacing: 2) {
                            if checks.cut {
                                Text("Earlier lines are on your Mac.")
                                    .font(.caption)
                                    .foregroundStyle(ToolrollTheme.subtle)
                                    .padding(.bottom, 4)
                            }
                            ForEach(checks.lines, id: \.line) { line in
                                let failing = line.line == checks.failingLine
                                HStack(alignment: .firstTextBaseline, spacing: 10) {
                                    Text(verbatim: "\(line.line)")
                                        .foregroundStyle(ToolrollTheme.subtle)
                                        .frame(minWidth: 30, alignment: .trailing)
                                        .accessibilityHidden(true)
                                    Text(verbatim: line.plain.isEmpty ? " " : line.plain)
                                        .foregroundStyle(failing ? ToolrollTheme.dangerInk : ToolrollTheme.body)
                                        .fontWeight(failing ? .semibold : .regular)
                                        .fixedSize()
                                }
                                .font(.caption.monospaced())
                            }
                        }
                        .padding(10)
                        .textSelection(.enabled)
                    }
                    .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(checks.lines.map(\.plain).joined(separator: "\n"))
                }
            }
            .padding(.top, 10)
        } label: {
            Label(title ?? checks.label, systemImage: quiet ? "text.alignleft" : checks.failed ? "xmark.circle.fill" : checks.status == "passed" ? "checkmark.circle.fill" : "minus.circle")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(quiet ? ToolrollTheme.ink : checks.failed ? ToolrollTheme.dangerInk : checks.status == "passed" ? ToolrollTheme.success : ToolrollTheme.ink)
        }
        .tint(ToolrollTheme.muted)
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityHint("Shows the check's output")
    }
}

/// A short confirmation that something you decided went through: a check that draws in, on glass.
struct DoneToast: View {
    let text: String
    @State private var drawn = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 8) {
            Group {
                if #available(iOS 26.0, *), !reduceMotion {
                    Image(systemName: "checkmark.circle.fill").symbolEffect(.drawOn, isActive: !drawn)
                } else {
                    Image(systemName: "checkmark.circle.fill")
                }
            }
            .font(.title3)
            .foregroundStyle(ToolrollTheme.success)
            Text(text).font(.subheadline.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .modifier(DoneToastGlass())
        .onAppear { withAnimation(.smooth(duration: 0.45)) { drawn = true } }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isStaticText)
    }
}

private struct DoneToastGlass: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular, in: Capsule())
        } else {
            content.background(.regularMaterial, in: Capsule()).shadow(color: .black.opacity(0.12), radius: 10, y: 3)
        }
    }
}

extension LiveFleetTile {
    /// The agent's plan as the shared view draws it; nil until the agent has one.
    var planSteps: [PlanProgress.Step]? {
        if let items = plan?.items, !items.isEmpty {
            return items.map { PlanProgress.Step(text: $0.text, status: $0.status) }
        }
        guard let stepStates, !stepStates.isEmpty else { return nil }
        return stepStates.enumerated().map { index, state in
            let status = state == "completed" ? "done" : state == "in_progress" ? "active" : state
            return PlanProgress.Step(text: "Step \(index + 1)", status: status)
        }
    }
}

/// A folding row whose arrow matches the rows that open a page, so the list reads as one set.
private struct QuietDisclosure: DisclosureGroupStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy) { configuration.isExpanded.toggle() }
            } label: {
                HStack {
                    configuration.label
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.subtle)
                        .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(configuration.isExpanded ? "Expanded" : "Collapsed")
            if configuration.isExpanded { configuration.content }
        }
    }
}
