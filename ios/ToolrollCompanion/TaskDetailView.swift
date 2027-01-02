import Observation
import SwiftUI
import enum ToolrollShared.EngineLink
import ToolrollCompanionCore
import ToolrollSharedUI
import struct ToolrollShared.FeedbackNote

/// Evaluates a section in its own SwiftUI frame so large conditional branches never stack on Thread 0.
private struct DeferredTaskSection: View {
    let build: () -> AnyView
    var body: some View { build() }
}

/// Isolated draft notes so typing in question, plan-decision, or retry fields never redraws `TaskDetailView`.
@MainActor
@Observable
final class TaskDetailDrafts {
    var visible = true
    var answerNote = ""
    var decisionNote = ""
    var retryNote = ""
    private var questionID: Int?

    func showQuestion(_ id: Int) {
        if let questionID, questionID != id { answerNote = "" }
        questionID = id
    }
}

struct TaskDetailView: View {
    let appState: CompanionAppState
    let taskId: String
    var linkedRun: Int?
    @State private var resultSelection = LinkedResultSelection.loading
    @State private var loadedTask: String?
    @State private var pageTitleShown = true
    @State private var barBottom: CGFloat = 0
    @State private var lastPlan: ApprovalTerms?
    private var visibleOpening: String? {
        guard loadedTask == taskId, steps.phase == .loaded, steps.failure == nil, liveSheet == nil, finishItem == nil, exceptionTarget == nil,
              let cards = steps.value, cards.task.id == taskId || cards.task.root == taskId else { return nil }
        return cards.opening
    }

    @State private var liveSheet: LiveSheet?
    @State private var subagentsTarget: SubagentsTarget?
    @State private var proposals: [PhoneChatCard] = []
    @State private var proposalReads = 0
    @State private var showHistory = false
    @State private var chat = TaskChatModel()
    @State private var refreshed = 0
    @State private var actionSuccessCount = 0
    @State private var exceptionTarget: ExceptionTarget?
    @State private var finishItem: FinishSheetItem?
    @State private var showingRules = false
    @State private var drafts = TaskDetailDrafts()
    @State private var recoverySettings: SettingsPage?
    @State private var acceptedAnswer: AcceptedAnswer?
    @State private var sendingQuestion: Int?
    @State private var selectedTaskOption: String?
    @State private var showSteps = false
    @State private var changingPlan = false
    @State private var approvedFlash = false
    @State private var doneToast = "Approved"
    @State private var confirmIrreversibleOption: StepQuestion.Option?
    @State private var writingRetry = false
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
    @State private var settledBefore: String?
    private var steps: Loadable<StepCards> { appState.steps(taskId) }
    private var diff: Loadable<ResultDiff> { appState.diff(taskId) }
    private var next: NextStep {
        if awaitsMac { return .none }
        // The Needs you refresh drops the answered row from the list but may leave it in the task cache.
        if let acceptedAnswer, steps.value?.question?.id == acceptedAnswer.id { return .none }
        let stale = acceptedAnswer != nil && row?.need?.ask == .answer
            && (row?.need?.question == nil || row?.need?.question?.id == acceptedAnswer?.id)
        return NextStep(row: stale ? nil : row, steps: steps.value, diff: diff.value, supportsWorkV2: appState.supportsWorkV2,
                        stepsCurrent: steps.failure == nil)
    }

    /// True from the list row alone, so the shelf doesn't open and then close while the steps load.
    private var asksSomething: Bool {
        guard !awaitsMac else { return false }
        return switch next {
        case .approvePlan, .answerQuestion, .reviewChanges, .unblockTask: true
        case .watchLive, .viewChanges: false
        case .none: steps.value == nil && row?.need != nil
        }
    }

    /// The approval page needs the original request without the rest of the conversation.
    private var planRequest: TaskChatWordsRow? {
        guard reviewingPlan, let conversation = chat.currentConversation(for: taskId, app: appState),
              case .request(_, _, let text, let cut, let by, let mine, let from) = conversation.items.first else { return nil }
        return TaskChatWordsRow(text: text, cut: cut == true, by: by, mine: mine, from: from, request: true)
    }

    private var requestPage: String? {
        guard reviewingPlan, !appState.isOffline, planRequest == nil else { return nil }
        return chat.currentConversation(for: taskId, app: appState)?.older
    }

    private var showsChat: Bool {
        !chat.failed && !reviewingPlan && (appState.readsConversations || (appState.awaitsMac && chat.loaded))
    }

    /// The chat is what this phone kept, and the Mac hasn't said yet what is true now: nothing is asked, and nothing decided.
    private var awaitsMac: Bool {
        guard chat.loaded, chat.fromCopy, !chat.failed, appState.readsConversations || appState.awaitsMac else { return false }
        return appState.taskBox(taskId).stepsAreSaved || (steps.value == nil && chat.chat.isCopy)
    }

    /// The page has what someone came for, so it can go there.
    private var arrived: TaskArrival? {
        guard let arrival = appState.taskArrival, arrival.task == taskId, loadedTask == taskId, !awaitsMac, steps.value != nil,
              !showsChat || (chat.loaded && chat.placed) else { return nil }
        return arrival
    }

    private func arrive(_ arrival: TaskArrival) {
        appState.taskArrival = nil
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        settledBefore = arrival.settled
        if let words = arrival.settled { AccessibilityNotification.Announcement(words).post() }
        guard showsChat else { return }
        if arrival.settled == nil, let row = questionRow(arrival.about) {
            chat.scroll.open(asks: false, at: row)
        } else if asksSomething || arrival.settled != nil {
            chat.scroll.toAsk()
        }
    }

    private func questionRow(_ about: TaskArrival.About) -> TaskChatPlace.Row? {
        let ask: String
        let key: String
        switch about {
        case .question(let id): ask = "decision"; key = id
        case .note(let id): ask = "reply"; key = id
        case .plan: return nil
        }
        guard let id = Int(key), !chat.chat.isCopy else { return nil }
        return TaskChatPlace.question(id, ask: ask, in: chat.chat.rows(elsewhere: belowChat))
    }

    /// What this page shows in full below the chat.
    private var belowChat: TaskChat.Elsewhere {
        var below = TaskChat.Elsewhere()
        if waitingForAnswer {
            below.ask = activeQuestion == nil ? "reply" : "decision"
            below.question = activeQuestion?.id ?? liveAsk?.id
        }
        guard let cards = steps.value, cards.liveRun == nil else { return below }
        let result = appState.result(taskId).value.flatMap { $0.report != nil || $0.hasWrittenResult ? $0.run : nil }
        below.leave(result: result, files: diff.value.flatMap { $0.files.isEmpty ? nil : $0.run }, to: bodyPage(cards), waiting: cards.waiting != nil)
        return below
    }

    /// The branch `bodyContent` takes, by what it shows of a result.
    private func bodyPage(_ cards: StepCards) -> TaskChat.Elsewhere.Page {
        if cards.movedToRoadmap != nil { return .moved }
        if liveAsk != nil || next == .approvePlan || (next == .answerQuestion && activeQuestion != nil) || (next == .unblockTask && cards.recovery != nil) { return .decision }
        return next == .reviewChanges ? .review : .other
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

    private var hasPageTitle: Bool { !reviewingPlan && (!showsChat || isRelease) }

    private var headerProvider: String? {
        let cards = steps.value
        let build = cards?.models?.first { $0.phase == "build" || $0.phase == "builder" }
        if reviewingPlan, let build { return build.provider }
        if let provider = tile?.provider ?? chat.chat.agent?.provider { return provider }
        if let agent { return agent.lowercased() }
        return build?.provider ?? cards?.models?.first?.provider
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
        guard activeQuestion == nil, !isDemoDone,
              steps.value?.review != nil || (row?.kind != .done && steps.value?.task.state != "done"),
              let ask = steps.value?.agentQuestion, ask.closed != nil, ask.closed != "Someone answered this question.",
              steps.value?.review.map({ $0.run == ask.run }) ?? true else { return nil }
        return ask
    }
    private var replacesSendBack: Bool {
        guard let review = steps.value?.review else { return false }
        return canSendBack && closedAsk?.run == review.run && next == .reviewChanges
    }

    private var draftID: AnswerDraftID? {
        guard let cards = steps.value else { return nil }
        if let question = activeQuestion {
            return AnswerDraftID(task: cards.task.id, run: cards.decisionRun ?? cards.latestRun ?? 0, kind: .decision, id: question.id)
        }
        if let ask = liveAsk {
            return AnswerDraftID(task: cards.task.id, run: ask.run, kind: .live, id: ask.id, digest: ask.digest)
        }
        return nil
    }

    private var answerDraft: Binding<String> {
        let scope = appState.chatScope, key = draftID
        return Binding(get: {
            guard let key, scope == appState.chatScope else { return "" }
            return appState.answerDrafts[key] ?? ""
        }, set: { text in
            if let key { appState.saveAnswer(text, for: key, scope: scope, page: taskId) }
        })
    }

    /// Open pull request, Merge or Land: the console's next step once a result is ready or accepted (FinishViews.swift).
    private var finishOffer: FinishOffer? {
        guard steps.value?.movedToRoadmap == nil && row?.movedToRoadmap == nil else { return nil }
        return FinishOffer.from(steps.value?.finish, task: taskId, review: steps.value?.review, behind: steps.value?.behindMain, phoneMerge: appState.supportsChangeSessions)
    }
    private var reviewingPlan: Bool { next == .approvePlan && !isRelease && steps.value?.waitingTerms != nil }
    private var hasDecisionCard: Bool { reviewingPlan && steps.value?.waitingTerms?.decision != nil }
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
                    ResultEvidenceSection(appState: appState, task: taskId, run: run, latestRun: nil, showEmpty: true)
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

    /// What the task asks for or has made, below its chat.
    @ViewBuilder
    private func afterChat(_ proxy: ScrollViewProxy) -> some View {
        if let settledBefore { TaskArrivalReceipt(words: settledBefore) }
        if let receipt = steps.value?.setup?.receipt {
            Text(receipt).font(.callout).foregroundStyle(DesignTokens.textSecondaryOpaque)
        }
        ForEach(proposals) { card in
            PhoneWorkflowProposal(app: appState, card: card, openWorkflowSteps: { href in
                Task { if let error = await appState.openFlowDecision(href: href) { appState.notice = error } }
            }, refresh: { proposalReads += 1 })
        }
        if !reviewingPlan, showsProgress, let cards = steps.value {
            if !showsChat { stages(cards) }
            if case .watchLive(let run) = next { liveCard(cards, run: run) }
        } else if !reviewingPlan, let waiting = steps.value?.cards?.first(where: { $0.key == .review && $0.mark == .wait }) {
            Text(verbatim: waiting.sentence).fixedSize(horizontal: false, vertical: true)
        }
        if !reviewingPlan, !asksSomething { pageCards }
        if next == .approvePlan, steps.value?.ruleProject != nil, appState.supportsModels {
            Button("Review build rules") { showingRules = true }.buttonStyle(ThemeButtonStyle(.secondary))
        }
        if let acceptedAnswer, !waitingForAnswer { answerReceipt(acceptedAnswer) }
        if !showsChat, !reviewingPlan, !waitingForAnswer, closedAsk == nil, let messages = steps.value?.messages {
            TaskMessages(messages: messages.filter { !$0.answer || acceptedAnswer == nil })
        }
        leadAnswers
        DeferredTaskSection { bodyContentView() }
        if let cards = steps.value, next != .reviewChanges { unsentAnswers(cards) }
        if showsChat, chat.loaded, let cards = steps.value, cards.liveRun == nil, next == .none || next == .viewChanges {
            TaskChatAfter(change: changeAfter(cards), askLead: { appState.leadChat.open(.task(taskId), title: title) })
        }
        if !pinTaskActions && sendBackTarget == nil && !writingRetry { dock(proxy: proxy) }
        // What the page asks for comes first. A plan places the cards itself, under its terms.
        if !reviewingPlan, asksSomething { pageCards }
    }

    private var resultPrompt: String? {
        guard !awaitsMac, let cards = steps.value, let ask = cards.resultAsk,
              ask.act != "task" || cards.retry != nil else { return nil }
        if next == .reviewChanges, ask.act == "accept", ask.sentence == "Review this result before accepting it as complete.",
           cards.review?.cannotAccept == false, cards.acceptAlwaysAsks == nil, !needsPasskeySetup,
           !appState.isOffline, steps.failure == nil, !isDemoDone, sendBackTarget == nil, !writingRetry {
            return nil
        }
        return ask.sentence
    }

    @ViewBuilder private var taskIntroduction: some View {
        if reviewingPlan {
            planRequest
        } else if !waitingForAnswer {
            if let sentence = resultPrompt {
                Text(verbatim: sentence).font(DesignTokens.typeHeadline)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("result.ask")
            } else if showsChat, case .watchLive(let run) = next, let cards = steps.value, chatNotice(cards) == nil {
                HStack {
                    Text(appState.isOffline ? "Offline · Last known progress" : "Working")
                        .font(.callout).foregroundStyle(.secondary)
                    Spacer()
                    Button { liveSheet = LiveSheet(run: run) } label: {
                        Label("Live output", systemImage: "waveform")
                            .frame(minHeight: DesignTokens.targetTouch).contentShape(Rectangle())
                    }
                    .fixedSize()
                }
            } else if !showsChat || steps.value?.movedToRoadmap != nil {
                statusLine
            }
        }
        if hasPageTitle {
            Text(isRelease ? (releaseCard?.title ?? title) : title)
                .font(waitingForAnswer ? DesignTokens.typeCallout : DesignTokens.typeTitle2.bold())
                .foregroundStyle(waitingForAnswer ? DesignTokens.textSecondaryOpaque : ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("task.title")
                .modifier(PageTitleWatch(barBottom: barBottom, shown: $pageTitleShown))
        }

        if let overlap = tile?.fileOverlap ?? steps.value?.fileOverlap {
            Text(verbatim: overlap).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        if let failure = steps.failure, steps.value == nil {
            loadFailure(failure)
        } else if steps.value == nil, !awaitsMac {
            ConversationSkeleton()
                .transition(.opacity)
        }
        if appState.isOffline, steps.value != nil, !showsChat {
            StaleDataBanner(lastUpdated: appState.lastUpdated)
        }
    }

    private func taskDock(_ proxy: ScrollViewProxy) -> some View {
        VStack(spacing: 6) {
            // Above the chat it would push down what is being read.
            if appState.isOffline, steps.value != nil || awaitsMac, showsChat {
                StaleDataBanner(lastUpdated: appState.lastUpdated).frame(maxWidth: 680).pageGutter()
            }
            PhoneLiveShelf(app: appState, decision: pinDecisionActions && (waitingForAnswer || next == .approvePlan),
                           folded: asksSomething).equatable()
                .frame(maxWidth: 680)
                .pageGutter()
            if let target = sendBackTarget {
                SendBackComposer(app: appState, review: DiffReviews.shared.review(task: taskId, run: target.run, app: appState),
                                 current: isCurrent(target), cancel: { sendBackTarget = nil }) { await sendBack(target) }
            } else if writingRetry {
                retryComposer
            } else {
                if pinTaskActions, !awaitsMac { dock(proxy: proxy) }
                if showsChat, chat.loaded, !awaitsMac, !waitingForAnswer, let cards = steps.value, appState.supportsWorkV2 {
                    let run = cards.steer?.canSteer == true ? cards.liveRun : nil
                    if (run != nil && chat.chat.attempt != nil) || !chat.draft.text.isEmpty { TaskChatComposer(app: appState, model: chat, run: run) }
                }
            }
        }
    }

    private var currentTask: some View {
        ScrollViewReader { proxy in
            ShelfThreadScroll(proxy) {
                VStack(alignment: .leading, spacing: 14) {
                    taskIntroduction
                    if showsChat {
                        TaskChatView(app: appState, model: chat, elsewhere: belowChat, openChanges: { run in
                            diff.value?.run == run ? { jumpToChanges(proxy) } : nil
                        })
                    }
                    if awaitsMac {
                        if !appState.isOffline {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text("Waiting for your Mac").font(.subheadline).foregroundStyle(ToolrollTheme.muted)
                            }
                            .accessibilityElement(children: .combine)
                        }
                    } else {
                        DeferredTaskSection { afterChatView(proxy) }
                    }
                    if showsChat {
                        Color.clear.frame(height: 1).id(TaskChatScroll.end).accessibilityHidden(true)
                            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .scrollView).maxY } action: { chat.scroll.pageEnd(at: $0) }
                    }
                }
                // A short page (a title and nothing loaded yet) still fills the screen's width.
                .frame(maxWidth: .infinity, alignment: .leading)
                .pageGutter()
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { barBottom = $0 }
            .background { TaskChatReader(app: appState, task: taskId, chat: chat) }
            // A planner's log can put the original request on an earlier page.
            .task(id: requestPage) {
                if requestPage != nil { await chat.readOlder(appState) }
            }
            // A chat opens at what it asks, where it was being read, or at its end. New words move it only at its end.
            .onChange(of: showsChat && chat.loaded) { _, shown in
                guard shown else { return }
                chat.scroll.connect(go: { id, anchor in
                    var still = Transaction(animation: nil)
                    still.disablesAnimations = true
                    withTransaction(still) { proxy.scrollTo(id, anchor: anchor) }
                })
                chat.position(asks: asksSomething)
            }
            .onChange(of: chat.chat.end) { if showsChat, chat.scroll.following { chat.scroll.apply() } }
            .onChange(of: asksSomething) { _, asks in if showsChat { chat.scroll.asks(asks) } }
            .onChange(of: arrived, initial: true) { _, arrival in if let arrival { arrive(arrival) } }
            .onChange(of: chat.scroll.pastChat) { _, past in if past { chat.seen() } }
            .modifier(ScrollPhases(scroll: chat.scroll))
            .overlay(alignment: .bottom) { if showsChat { TaskChatJump(app: appState, model: chat) } }
            .background { TaskProposalReader(app: appState, task: taskId, reads: proposalReads, cards: $proposals) }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .environment(\.showsStaleData, appState.isOffline)
            .refreshable {
                await appState.loadTask(taskId)
                if isRelease { await appState.loadReleaseCard(taskId, again: true) }
                if steps.phase == .loaded { refreshed += 1 }
            }
            .onChange(of: notice?.id) {
                if reviewingPlan, notice != nil { proxy.scrollTo("plan-notice", anchor: .top) }
            }
            .sensoryFeedback(.success, trigger: refreshed)
            .overlay(alignment: .bottom) {
                Group {
                    if approvedFlash {
                        DoneToast(text: doneToast)
                            .padding(.bottom, 28)
                            .transition(.opacity)
                    }
                }
                .animation(ToolrollMotion.fast(reduceMotion: reduceMotion || appState.scrollGate.isScrolling), value: approvedFlash)
            }
            .sensoryFeedback(.success, trigger: actionSuccessCount)
            .scrollDismissesKeyboard(.interactively)
            .scrollPauseGate(appState.scrollGate, surface: "task:\(taskId)")
            .composerBar(softEdge: true) {
                taskDock(proxy)
            }
        }
        .leadAnswers(key: "\(appState.chatScope ?? "")-\(taskId)", allowed: appState.canRunActions, answerActs)
        .onChange(of: answerToSendBack, initial: true) { _, answer in sendBackWith(answer) }
        .overlay(alignment: .top) { SigningBanner(wording: appState.signingWording) }
        .discardingLinks()
        .navigationTitle(Text(verbatim: (pageTitleShown && hasPageTitle) ? (headerProject ?? title) : title))
        .navigationBarTitleDisplayMode(.inline)
        .modifier(TaskNavBarChrome(
            title: title,
            project: headerProject,
            run: steps.value?.latestRun.map { "#\($0)" },
            repeats: pageTitleShown && hasPageTitle,
            provider: headerProvider
        ))
        // By where this page lives, not the tab on show: a task left open in Threads would hide the dock everywhere.
        .toolbar(inThreadsTab ? .visible : .hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { AskLeadButton(appState: appState, taskId: taskId, title: title) }
        }
        .background(VisibleThread(app: appState, opening: visibleOpening))
        .onAppear { drafts.visible = true }
        .onDisappear {
            drafts.visible = false
            if appState.taskArrival?.task == taskId { appState.taskArrival = nil }
            loadedTask = nil
        }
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
        .cancelAlertOnPresentation(deciding != nil || sendBackTarget != nil || showingRules || recoverySettings != nil || writingRetry || liveSheet != nil || finishItem != nil || exceptionTarget != nil)
        .sheet(isPresented: Binding(get: { recoverySettings != nil }, set: { if !$0 { recoverySettings = nil } }), onDismiss: {
            Task { await appState.loadTask(taskId, quiet: true) }
        }) {
            SettingsView(appState: appState, initialPage: recoverySettings)
        }
        .sheet(isPresented: $showingRules) {
            NavigationStack {
                RoutingSettings(appState: appState, initialProject: steps.value?.ruleProject)
                    .toolbar { Button("Done") { showingRules = false } }
            }
            .onChange(of: appState.chatScope) { _, _ in showingRules = false }
        }
        .onChange(of: activeQuestion?.id, initial: true) { _, id in
            if let id, id != acceptedAnswer?.id {
                drafts.showQuestion(id)
                acceptedAnswer = nil
            }
            showSteps = false
            confirmIrreversibleOption = nil
        }
        .onChange(of: appState.chatScope, initial: true) { _, _ in
            appState.loadAnswers()
            lastPlan = nil
            deciding = nil
            decisionReason = ""
            exceptionTarget = nil
            acceptedAnswer = nil
            sendingQuestion = nil
            drafts = TaskDetailDrafts()
            writingRetry = false
            retryTarget = nil
            approvedFlash = false
            changingPlan = false
            recoverySettings = nil
            sendBackTarget = nil
            resultEvidence = nil
            liveSheet = nil
            finishItem = nil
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
            lastPlan = nil
            liveSheet = nil
            finishItem = nil
            showingRules = false
            decisionReason = ""
            exceptionTarget = nil
            acceptedAnswer = nil
            sendingQuestion = nil
            recoverySettings = nil
            confirmIrreversibleOption = nil
            showSteps = false
            writingRetry = false
            drafts = TaskDetailDrafts()
            approvedFlash = false
            changingPlan = false
            retryTarget = nil
            sendBackTarget = nil
            resultEvidence = nil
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
        .onChange(of: steps.value?.waitingTerms) { old, new in
            guard let old, let new else { lastPlan = nil; return }
            if old.key != new.key || old.reading?.documentHash != new.reading?.documentHash {
                lastPlan = old
                if notice?.kind != .changed { appState.clearNotice(for: taskId) }
            }
        }
        .onDisappear {
            if notice?.kind == .confirmed { appState.clearNotice(for: taskId) }
        }
        .fullScreenCover(item: $liveSheet) { sheet in
            LiveWatchView(appState: appState, taskId: taskId, run: sheet.run, title: title)
        }
        .sheet(item: $subagentsTarget) { target in
            SubagentsInspectorSheet(
                appState: appState,
                target: target,
                onWatchFullRun: { runId, _, _ in
                    liveSheet = LiveSheet(run: runId)
                }
            )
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
            FinishSheet(appState: appState, request: item.request)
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
                let owner = drafts
                let scope = appState.chatScope
                Task {
                    guard owner === drafts, scope == appState.chatScope, target.pin.isCurrent(steps.value?.review),
                          steps.failure == nil, steps.value?.acceptAlwaysAsks == .exception else { return }
                    let intent = ApprovalIntent.accept(task: taskId, runId: target.pin.run, receiptDigest: target.pin.receipt, note: note, publish: false)
                    if await appState.perform(intent), owner === drafts, scope == appState.chatScope { actionSuccessCount += 1 }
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
    }

    @inline(never)
    private func afterChatView(_ proxy: ScrollViewProxy) -> AnyView {
        AnyView(afterChat(proxy))
    }

    @inline(never)
    private func bodyContentView() -> AnyView {
        if let moved = steps.value?.movedToRoadmap {
            return movedBodyView(moved)
        } else if let ask = liveAsk, let cards = steps.value {
            return liveAskBodyView(ask, cards)
        } else if let request = steps.value?.recovery, next == .unblockTask {
            return recoveryBodyView(request)
        } else if next == .approvePlan, isRelease {
            return releaseBodyView()
        } else if next == .approvePlan, let cards = steps.value, let terms = cards.waitingTerms {
            return decideBodyView(terms: terms, cards: cards)
        } else if let question = activeQuestion, next == .answerQuestion {
            return questionBodyView(question)
        } else if let cards = steps.value, next == .reviewChanges {
            return reviewBodyView(cards)
        } else if let cards = steps.value {
            return defaultBodyView(cards)
        }
        return AnyView(EmptyView())
    }

    @inline(never)
    private func movedBodyView(_ moved: StepMovedToRoadmap) -> AnyView {
        AnyView(Group {
            movedToRoadmapCard(moved)
            if let cards = steps.value { DeferredTaskSection { historySectionView(cards) } }
        })
    }

    @inline(never)
    private func liveAskBodyView(_ ask: AgentQuestion, _ cards: StepCards) -> AnyView {
        AnyView(Group {
            liveQuestion(ask, cards)
            DeferredTaskSection { historySectionView(cards) }
        })
    }

    @inline(never)
    private func recoveryBodyView(_ request: StepRecovery) -> AnyView {
        AnyView(Group {
            Text(request.summary).fixedSize(horizontal: false, vertical: true)
            if let cards = steps.value, request.kind != "archive" { DeferredTaskSection { historySectionView(cards) } }
        })
    }

    @inline(never)
    private func releaseBodyView() -> AnyView {
        AnyView(releaseContent)
    }

    @inline(never)
    private func decideBodyView(terms: ApprovalTerms, cards: StepCards) -> AnyView {
        AnyView(decideContent(terms: terms, cards: cards))
    }

    @inline(never)
    private func questionBodyView(_ question: StepQuestion) -> AnyView {
        AnyView(Group {
            questionContent(question)
            if let cards = steps.value { DeferredTaskSection { historySectionView(cards) } }
        })
    }

    @inline(never)
    private func reviewBodyView(_ cards: StepCards) -> AnyView {
        AnyView(Group {
            closedQuestion(cards)
            unsentAnswers(cards)
            reviewContent(cards)
            reviewHandoff(cards)
            findingsSection(cards)
            taskTerminalRow(cards)
            DeferredTaskSection { changesSectionView() }.id("changes")
            DeferredTaskSection { historySectionView(cards) }
        })
    }

    @inline(never)
    private func defaultBodyView(_ cards: StepCards) -> AnyView {
        AnyView(Group {
            if showsProgress {
                if cards.cards?.contains(where: { $0.key == .review && $0.state == .current }) != true, let tile, let items = tile.planSteps {
                    PlanProgress(items, agent: agent, asking: tile.state == "needs-you" && acceptedAnswer == nil,
                                 paused: waitingToContinue || appState.isOffline || tile.isQuietOrOffline || tile.state != "working")
                        .padding(.horizontal, 16).padding(.vertical, 8).card(radius: 16)
                }
                inlineSubagentsSection(cards)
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
                DeferredTaskSection { historySectionView(cards) }
                DeferredTaskSection { changesSectionView() }.id("changes")
            } else {
                inlineSubagentsSection(cards)
                taskTerminalRow(cards)
                DeferredTaskSection { changesSectionView() }.id("changes")
                DeferredTaskSection { historySectionView(cards) }
            }
        })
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
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 8) { statusWords }
            VStack(alignment: .leading, spacing: 4) { statusWords }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private var statusWords: some View {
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
                if let project = headerProject {
                    Text(verbatim: project + (steps.value?.latestRun.map { " #\($0)" } ?? ""))
                        .font(.subheadline).foregroundStyle(.secondary)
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
            Text("Plan updated just now").font(.subheadline).foregroundStyle(ToolrollTheme.muted)
        } else if let age = row?.age, !age.isEmpty {
            Text(prefix.map { "\($0) \(age)" } ?? age)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
    }

    // MARK: Decide

    @ViewBuilder
    private func decideContent(terms: ApprovalTerms, cards: StepCards) -> some View {
        if let notice { NoticeView(notice: notice, verb: .approve).id("plan-notice") }
        else if lastPlan != nil { Text("Plan updated").font(.subheadline.weight(.semibold)) }
        TaskPlanView(terms: terms, cards: cards, changed: changedLabels(terms),
                     age: row?.age, request: planRequest?.text)
        planRecommendationBanner(terms: terms, cards: cards)
        if let decision = terms.decision, !pinDecisionActions {
            decisionActions(decision: decision, terms: terms, cards: cards)
        }
        pageCards
        if let messages = cards.messages { TaskMessages(messages: messages.filter { !$0.answer || acceptedAnswer == nil }) }
        let finished = (cards.cards ?? []).filter {
            $0.inChain && ($0.state == .done || $0.state == .skipped) && !($0.key == .checks && checkIssue != nil)
        }
        if !finished.isEmpty {
            historySection(cards)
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
        let scope = appState.chatScope
        let alwaysAsks = cards.approveAlwaysAsks
        let until = unlockedUntil(alwaysAsks: alwaysAsks)
        if !isDemoDone {
            DecisionNoteField(drafts: drafts, disabled: appState.actionInFlight || !appState.canRunActions) { feedback in
                let decline = cards.liveRun == nil ? "Decline (up to \(FeedbackNote.declineLimit) characters)" : "Decline"
                let more = CardMenu(label: "More choices") {
                    Button("Put aside", systemImage: "minus") {
                        let owner = drafts
                        Task {
                            guard let scope, scope == appState.chatScope, drafts === owner else { return }
                            let nextId = await appState.putAside(from: taskId)
                            guard scope == appState.chatScope, drafts === owner, owner.visible, loadedTask == taskId else { return }
                            if let nextId { replaceTaskRoute(nextId) }
                            else { dismiss() }
                        }
                    }
                    Button(decline, systemImage: "xmark", role: .destructive) {
                        let owner = drafts
                        let note = owner.decisionNote
                        Task {
                            guard let scope, drafts === owner, scope == appState.chatScope else { return }
                            if await appState.declineDecision(
                                taskId: taskId,
                                cards: cards,
                                note: note
                            ) {
                                guard drafts === owner, scope == appState.chatScope, owner.decisionNote.utf8.elementsEqual(note.utf8) else { return }
                                owner.decisionNote = ""
                                actionSuccessCount += 1
                                await advanceAfterPlanDecision(scope: scope)
                            }
                        }
                    }
                    .disabled(cards.liveRun == nil && !feedback.fitsDecline)
                    .accessibilityHint("Declines or stops this task")
                }
                .disabled(appState.actionInFlight || !appState.canRunActions)

                if appState.isOffline {
                    pausedBar
                } else if needsPasskeySetup {
                    ApprovalsNeedPasskeyCard(appState: appState)
                } else {
                    let approvalTitle = cards.task.state == "done" ? "Approve plan" : "Approve and build"
                    let approve = Button {
                        // Linked plans advance together. Capture the group before approval refreshes For you.
                        let inbox = appState.latestInbox(.needsYou).value ?? appState.latestInbox(.all).value
                        let linked = inbox?.groups?.groups.contains { $0.id == taskId } == true
                        let stayInChat = appState.readsConversations && !linked
                        let owner = drafts
                        let note = owner.decisionNote
                        Task {
                            guard let scope, drafts === owner, scope == appState.chatScope else { return }
                            if await appState.approveAndBuild(taskId: taskId, terms: terms, note: note) {
                                guard drafts === owner, scope == appState.chatScope, owner.decisionNote.utf8.elementsEqual(note.utf8) else { return }
                                owner.decisionNote = ""
                                actionSuccessCount += 1
                                doneToast = "Approved"
                                approvedFlash = true
                                try? await Task.sleep(for: .milliseconds(reduceMotion ? 250 : 650))
                                if !stayInChat, drafts === owner, scope == appState.chatScope, owner.decisionNote.isEmpty {
                                    await advanceAfterPlanDecision(scope: scope)
                                }
                                if drafts === owner { approvedFlash = false }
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
                        let owner = drafts
                        let note = owner.decisionNote
                        Task {
                            guard let scope, drafts === owner, scope == appState.chatScope else { return }
                            changingPlan = true
                            defer { if drafts === owner { changingPlan = false } }
                            if await appState.planDifferently(taskId: taskId, cards: cards, note: note) {
                                guard drafts === owner, scope == appState.chatScope, owner.decisionNote.utf8.elementsEqual(note.utf8) else { return }
                                owner.decisionNote = ""
                                actionSuccessCount += 1
                                await advanceAfterPlanDecision(scope: scope)
                            }
                        }
                    }
                    .buttonStyle(ThemeButtonStyle(.secondary, busy: changingPlan))
                    .disabled(appState.actionInFlight || !appState.canRunActions)
                    .accessibilityHint("Sends the plan back to the planner with your note")

                    CardActionRow {
                        if !terms.key.isEmpty { approve }
                        replan
                        more
                    }
                    .disabled(feedback.tooLong)
                }
            }
        }
    }

    /// The rows that changed since the plan the person was reading (after a stale-plan refusal).
    private func changedLabels(_ terms: ApprovalTerms) -> Set<String> {
        guard let shown = notice?.shownTerms ?? lastPlan, shown != terms else { return [] }
        return ApprovalTermsChange.changedLabels(old: shown, new: terms)
    }

    private var rowDivider: some View {
        Divider().overlay(ToolrollTheme.hairline)
    }

    // MARK: Review

    @ViewBuilder
    private func reviewContent(_ cards: StepCards) -> some View {
        if let reason = cards.acceptAlwaysAsks, reason == .protectedWork {
            RiskBanner(reason: reason, paths: cards.passkey?.protectedPaths ?? [], verb: "Accepting")
        }
        let allBlockers = cards.review?.accept?.blockers ?? []
        let blockers = allBlockers.filter { $0 != cards.resultAsk?.sentence }
        let passed = cards.passedChecks
        if cards.review?.checksFailed == true {
            ResultFailureCard(failure: ResultFailure(resultEvidence?.checks),
                              command: cards.cards?.first { $0.key == .checks && $0.state == .stuck && $0.sentence.contains(" failed · ") }?.sentence,
                              others: blockers.filter { !$0.hasPrefix("Checks failed") })
        } else if blockers.count > 1 {
            VStack(alignment: .leading, spacing: 6) {
                Label("More to know about", systemImage: "exclamationmark.circle")
                    .font(.subheadline.weight(.semibold))
                ForEach(Array(blockers.dropFirst().enumerated()), id: \.offset) { _, line in
                    markdownText(line).font(.footnote)
                }
            }
            .foregroundStyle(ToolrollTheme.dangerInk)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollTheme.dangerSoft, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field, style: .continuous))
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
            .accessibilityElement(children: .contain).accessibilityIdentifier("result.changed")
        }
        resultRecommendationBanner(cards)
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
    /// sent one. Only a failed read needs an explanation.
    @ViewBuilder
    private var resultSection: some View {
        let loaded = appState.result(taskId)
        let missingScreenshots = loaded.value.map {
            $0.reportShotCount > $0.screenshots.count || (!appState.supportsResultEvidence && $0.screenshotCount > 0)
        } ?? false
        if let result = loaded.value, result.run != nil, result.report != nil || result.hasWrittenResult || missingScreenshots {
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
                            Text(PhoneTaskResult.handoffDisclosureTitle(for: more))
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.ink)
                        }
                        .tint(ToolrollTheme.muted)
                    }
                }
                if missingScreenshots {
                    if let run = result.run, let url = appState.phoneURL("/r/\(run)") {
                        Link("View screenshots in the full report", destination: url).frame(minHeight: DesignTokens.targetTouch)
                    } else { resultLine("Some screenshots are unavailable.") }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        } else if loaded.value == nil, loaded.failure != nil {
            resultLine("Couldn't load this result. Pull to try again.")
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
                    withAnimation(ToolrollMotion.quick(reduceMotion: reduceMotion)) { showFullReport.toggle() }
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

    private func reviewIssueButton(_ request: StepRecovery) -> some View {
        Button("Review issue") {
            answered = 0
            decisionReason = steps.value?.resultAsk?.changed ?? ""
            deciding = request
        }
        .buttonStyle(ThemeButtonStyle())
        .disabled(appState.actionInFlight || !appState.canRunActions || steps.failure != nil)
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
                        draft.fillIn("Fix finding #\(one.id): \(one.summary)")
                        deciding = nil
                        sendBackTarget = SendBackTarget(run: review.run, source: review.source, decision: request)
                    }
                    .buttonStyle(ThemeButtonStyle(.secondary))
                    .accessibilityHint("Opens a draft with this finding.")
                }
                TextField("Reason for closing", text: $decisionReason, axis: .vertical)
                    .accessibilityIdentifier("finding.reason")
                Button(changed == nil ? "Waive issue" : "Close as outdated") {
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
                Text("This resolves the issue without changing the build or completing the task.")
            }
            .disabled(appState.actionInFlight || !appState.canRunActions || steps.failure != nil)
        }
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(count > 1 ? "Decision \(answered + 1) of \(count)" : "Does this need a fix?")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Keep open") { deciding = nil } } }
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
        if let check = cards.recheck { return ["Toolroll is checking whether build #\(check.run) stopped."] }
        if cards.holdReason == "deleting" { return ["Project removal is in progress. This task stays paused until it finishes."] }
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

    private func chatNotice(_ cards: StepCards) -> String? {
        if tile?.isPaused == true { return "Paused" }
        if let reason = TaskChatWords.liveNotice(cards.liveProgress?.detail) { return reason }
        if let tile {
            if tile.isQuietOrOffline || tile.state == "blocked" || tile.state == "stuck" {
                return tile.watchLine ?? "No recent updates"
            }
            if tile.state == "needs-you" { return "Waiting for you" }
            return TaskChatWords.liveNotice(tile.watchLine)
        }
        return nil
    }

    @ViewBuilder
    private func liveCard(_ cards: StepCards, run: Int) -> some View {
        let progress = cards.liveProgress
        let reason = chatNotice(cards)
        if !showsChat || reason != nil {
            Button { liveSheet = LiveSheet(run: run) } label: {
                HStack {
                    VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                        if showsChat, let reason {
                            Text(verbatim: reason).font(DesignTokens.typeCallout.weight(.medium))
                        } else {
                            Text(verbatim: progress?.title ?? tile?.watchLine ?? cards.headline ?? "Working")
                                .font(.headline)
                            if let detail = progress?.detail, !detail.isEmpty {
                                Text(verbatim: detail).font(.body)
                            }
                        }
                        if let start = RelativeTime.date(progress?.startedAt ?? tile?.startedAt), !appState.isOffline, tile?.isPaused != true {
                            Text("Started \(start, style: .relative) ago").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Image(systemName: "chevron.right").foregroundStyle(.secondary).accessibilityHidden(true)
                }
                .padding(DesignTokens.spaceLg).card(radius: 16)
            }
            .buttonStyle(.plain)
            .multilineTextAlignment(.leading)
            .accessibilityElement(children: .combine)
            .accessibilityHint("Opens Live output")
        }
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

    @inline(never)
    private func changesSectionView() -> AnyView {
        AnyView(changesSection)
    }

    @ViewBuilder
    private var changesSection: some View {
        if let value = diff.value, let run = value.run,
           !value.files.isEmpty || value.patchTruncated || value.totals?.filesTruncated == true {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline) {
                    SectionLabel("Files")
                    Spacer()
                    filesSummary(value)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }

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
                    FullDiffButton(app: appState, task: taskId, run: run, file: nil)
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

    @inline(never)
    private func historySectionView(_ cards: StepCards) -> AnyView {
        AnyView(historySection(cards))
    }

    @ViewBuilder
    private func historySection(_ cards: StepCards) -> some View {
        // The chat already says what happened. Who approved it, and the ids behind it, stay under Details.
        let finished = showsChat ? [] : (cards.cards ?? []).filter {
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
            if showHistory {
                VStack(alignment: .leading, spacing: 0) {
                    Divider().overlay(ToolrollTheme.hairline).padding(.bottom, 12)
                    ForEach(Array(finished.enumerated()), id: \.offset) { index, card in
                        historyRow(card, isLast: index == finished.count - 1)
                    }
                    if let tile, let start = RelativeTime.date(tile.startedAt) {
                        Text("Started \(start, style: .relative) ago").font(.footnote).foregroundStyle(.secondary)
                    }
                    if !showsChat, let messages = cards.messages {
                        TaskMessages(messages: messages.filter { waitingForAnswer || ($0.answer && acceptedAnswer != nil) })
                    }
                    detailsBlock(cards)
                }
                .padding(.top, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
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

    @ViewBuilder
    private func inlineSubagentsSection(_ cards: StepCards) -> some View {
        let activeRun = cards.liveRun ?? cards.latestRun ?? tile?.runId
        let children = appState.liveFleetTiles.filter { candidate in
            candidate.runId != activeRun && (
                (activeRun != nil && candidate.parentRun == activeRun) ||
                (candidate.rootId == taskId && candidate.taskId != taskId)
            )
        }
        let subCount = max(tile?.subagentCount ?? 0, children.count)
        if !appState.isOffline, let run = activeRun, run > 0, subCount > 0 {
            InlineSubagentsCard(
                subagentCount: subCount,
                childTiles: children,
                isLive: cards.liveRun != nil
            ) {
                subagentsTarget = SubagentsTarget(
                    taskId: taskId,
                    run: run,
                    title: title,
                    provider: headerProvider,
                    startedAt: RelativeTime.date(tile?.startedAt)
                )
            }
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
    private func planRecommendationBanner(terms: ApprovalTerms, cards: StepCards) -> some View {
        let rec = TaskPlanView.planRecommendation(terms: terms, cards: cards)
        if rec.tone != .positive || !rec.rationale.isEmpty {
            DecisionRecommendationBanner(rec, compact: true)
        }
    }

    @ViewBuilder
    private func resultRecommendationBanner(_ cards: StepCards) -> some View {
        if cards.review != nil || cards.resultAsk != nil {
            let handoff = appState.result(taskId).value?.handoff
            let check = cards.cards?.first { $0.key == .checks }
            let run = cards.review?.run ?? cards.resultAsk?.run
            let failed = run != nil && resultEvidence?.task == taskId && resultEvidence?.run == run
                && resultEvidence?.checks?.failed == true
            let rec = DecisionRecommendation.forResultReview(
                blockers: cards.review?.accept?.blockers ?? [],
                checkStatus: failed ? .failed : .init(row: row?.check, steps: cards.check, state: check?.state.rawValue,
                                                      mark: check?.mark.rawValue, sentence: check?.sentence),
                risks: handoff?.risks ?? [],
                notDone: handoff?.notDone ?? [],
                canSendBack: revisionTarget(cards) != nil
            )
            DecisionRecommendationBanner(rec, compact: true)
        }
    }

    @ViewBuilder
    private func dock(proxy: ScrollViewProxy) -> some View {
        if hasDecisionCard, next == .approvePlan {
            if pinDecisionActions, !isDemoDone, let cards = steps.value,
               let terms = cards.waitingTerms, let decision = terms.decision {
                decisionActions(decision: decision, terms: terms, cards: cards)
                    .pageGutter()
                    .padding(.vertical, 8)
            }
        } else if waitingForAnswer && !appState.isOffline && (notice == nil || sendingAnswer) {
            if pinLiveAnswer, let ask = liveAsk, let cards = steps.value {
                AnswerDraftContent { liveAnswerButton(ask, cards) }
                    .padding(.horizontal, DesignTokens.phoneGutter)
                    .padding(.vertical, DesignTokens.spaceSm)
            }
        } else if notice != nil || (next != .none && !dockIsEmpty) || finishOffer != nil {
            VStack(spacing: 10) {
                if !reviewingPlan, let notice, !(sendingAnswer && notice.kind == .confirmed) {
                    NoticeView(notice: notice, verb: next == .reviewChanges ? .accept : .approve, answering: waitingForAnswer, recovering: next == .unblockTask)
                }
                switch next {
                case .approvePlan:
                    if isRelease { releaseDock } else { approveDock }
                case .answerQuestion:
                    if appState.isOffline { pausedBar }
                    else if !waitingForAnswer { recoveryAction }
                case .unblockTask:
                    if let cards = steps.value { unblockDock(cards) }
                    else if recoveryLink != nil { recoveryAction }
                case .reviewChanges:
                    reviewDock(proxy: proxy)
                case .viewChanges:
                    if let finishOffer { finishDock(finishOffer) }
                    if !finishOffer.isAct {
                        Button("View changes") { jumpToChanges(proxy) }
                            .buttonStyle(OutlineButtonStyle())
                    }
                case .watchLive: EmptyView()
                case .none:
                    if let finishOffer { finishDock(finishOffer) }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, pinTaskActions ? DesignTokens.phoneGutter : 0)
            .padding(.vertical, DesignTokens.spaceSm)
        }
    }

    /// The next step has nothing to say or press yet (still loading), or any more (settled): no bar, not an empty one.
    private var dockIsEmpty: Bool {
        switch next {
        case .watchLive: return true
        case .approvePlan where isRelease: return releaseOffer == .loading || releaseOffer == .settled
        case .approvePlan: return isDemoDone || (steps.value?.waitingTerms == nil && !appState.isOffline && stepsOnTheWay)
        case .answerQuestion, .unblockTask: return steps.value == nil && recoveryLink == nil
        default: return false
        }
    }

    private var stepsOnTheWay: Bool { steps.value == nil || steps.isLoading }
    /// Unlocked, eligible, and not overridden by "Always ask": the tap won't prompt.
    private func unlockedUntil(alwaysAsks: AlwaysAsksReason?) -> Date? {
        if appState.isLoginOnlyPasskeys { return appState.isOffline ? nil : .distantFuture }
        guard alwaysAsks == nil, !appState.isOffline else { return nil }
        return appState.approvalsUnlockedUntil(now: Date())
    }

    // MARK: Question & Unblock (Wave 2)

    /// The agent that asked this question: the console's own word on the row, else the agent on the task now.
    private func asker(_ question: StepQuestion) -> String? {
        question.agent ?? (row?.need?.question?.id == question.id ? row?.need?.question?.agent : nil) ?? agent
    }

    // The keyboard keeps the field in sight, but the shelf can cover the button immediately below it.
    private var pinLiveAnswer: Bool {
        pinDecisionActions && waitingForAnswer && steps.value?.movedToRoadmap == nil
            && !appState.isOffline && appState.shelfKeyboardUp
    }

    private func liveQuestion(_ ask: AgentQuestion, _ cards: StepCards) -> some View {
        AnswerDraftContent { liveQuestionForm(ask, cards) }
    }

    private func liveQuestionForm(_ ask: AgentQuestion, _ cards: StepCards) -> some View {
        let draft = answerDraft
        let answer = draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            HStack {
                AgentFace(agent: ask.agent ?? "Agent", status: .asking, size: 44)
                Text("\(ask.agent ?? "The agent") needs your answer").font(DesignTokens.typeHeadline)
            }
            Text(verbatim: ask.text).font(DesignTokens.typeTitle2).accessibilityAddTraits(.isHeader)
            TextField("Your answer", text: draft, axis: .vertical)
                .lineLimit(2...6).textFieldStyle(.plain)
                .accessibilityIdentifier("question.answer")
                .padding(.horizontal, 14).padding(.vertical, 12)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .disabled(sendingAnswer)
            if answer.utf16.count > 1500 {
                Text("Shorten your answer to 1,500 characters.").foregroundStyle(ToolrollTheme.dangerInk)
            }
            if needsPasskeySetup {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else if !pinLiveAnswer {
                liveAnswerButton(ask, cards)
            }
        }
        .padding(DesignTokens.spaceLg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: DesignTokens.radiusComposerPhone))
    }

    private func liveAnswerButton(_ ask: AgentQuestion, _ cards: StepCards) -> some View {
        let draft = answerDraft
        let original = draft.wrappedValue
        let answer = original.trimmingCharacters(in: .whitespacesAndNewlines)
        return Button {
            guard liveAsk == ask, !sendingAnswer else { return }
            let owner = drafts
            let scope = appState.chatScope
            sendingQuestion = ask.id
            dismissKeyboard()
            Task {
                defer { if owner === drafts, sendingQuestion == ask.id { sendingQuestion = nil } }
                guard owner === drafts, scope == appState.chatScope, liveAsk == ask,
                      steps.value?.task.id == cards.task.id else { return }
                if await appState.respond(TaskResponse(task: cards.task.id, question: ask, answer: answer, typed: appState.readsConversations), on: taskId),
                   scope == appState.chatScope {
                    if draft.wrappedValue.utf8.elementsEqual(original.utf8) { draft.wrappedValue = "" }
                    if owner === drafts { actionSuccessCount += 1 }
                }
            }
        } label: { Label("Send answer", systemImage: "person.badge.key") }
        .keyboardShortcut(.return, modifiers: .command)
        .buttonStyle(ThemeButtonStyle(busy: sendingAnswer))
        .disabled(answer.isEmpty || answer.utf16.count > 1500 || sendingAnswer || appState.actionInFlight || !appState.canRunActions)
        .accessibilityIdentifier("question.submit")
    }

    @ViewBuilder
    private func closedQuestion(_ cards: StepCards) -> some View {
        if let ask = closedAsk, let outcome = ask.closed {
            VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                Text("Question closed").font(DesignTokens.typeHeadline)
                Text(verbatim: ask.text)
                Text(verbatim: outcome).font(DesignTokens.typeCallout)
                if let review = cards.review, replacesSendBack,
                   !appState.answerDrafts.keys.contains(where: { $0.kind != .message && $0.task == cards.task.id && $0.run == review.run }) {
                    Button("Send back with an answer") {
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

    private func unsentAnswers(_ cards: StepCards) -> some View {
        AnswerDraftContent { savedAnswers(cards) }
    }

    @ViewBuilder
    private func savedAnswers(_ cards: StepCards) -> some View {
        let scope = appState.chatScope
        let saved = appState.answerDrafts
        let current = draftID
        let keys = saved.keys.filter { $0.kind != .message && ($0.task == cards.task.id || $0.task == taskId) && $0 != current }
            .sorted { ($0.run, $0.kind.rawValue, $0.id, $0.digest) > ($1.run, $1.kind.rawValue, $1.id, $1.digest) }
        ForEach(keys, id: \.self) { key in
            if let text = saved[key] {
                VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                    Text("Unsent answer").font(DesignTokens.typeHeadline)
                    Text("Build #\(key.run) · \(key.kind == .live ? "Question" : "Decision") #\(key.id)")
                        .font(DesignTokens.typeCallout).foregroundStyle(ToolrollTheme.muted)
                    Text(verbatim: text).textSelection(.enabled)
                    VStack(spacing: DesignTokens.spaceSm) {
                        CardActionRow {
                            Button("Copy") { UIPasteboard.general.string = text }
                                .buttonStyle(ThemeButtonStyle(.secondary))
                            Button("Dismiss") {
                                if appState.answerDrafts[key] == text {
                                    appState.saveAnswer("", for: key, scope: scope, page: taskId)
                                }
                            }
                            .buttonStyle(ThemeButtonStyle(.secondary))
                        }
                        if let review = cards.review, review.run == key.run, key.task == cards.task.id, canSendBack {
                            Button("Use in send back") {
                                let draft = DiffReviews.shared.review(task: taskId, run: review.run, app: appState)
                                if draft.overallNote != text && !draft.overallNote.hasSuffix("\n\n" + text) {
                                    draft.addTyped(text)
                                }
                                sendBackTarget = SendBackTarget(run: review.run, source: review.source)
                            }
                            .buttonStyle(ThemeButtonStyle(.secondary))
                            .disabled(appState.actionInFlight || !appState.canRunActions)
                        }
                    }
                }
                .padding(DesignTokens.spaceLg)
                .frame(maxWidth: .infinity, alignment: .leading).card()
            }
        }
    }

    private func questionContent(_ question: StepQuestion) -> some View {
        let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading))
            : AnyLayout(HStackLayout(spacing: 12))
        let muted = DesignTokens.textSecondary
        let disabled = isDemoDone || sendingAnswer || appState.isOffline || appState.actionInFlight || !appState.canRunActions
        let defaultID = question.options.first(where: \.recommended)?.id ?? question.options.first?.id
        let activeID = question.options.contains(where: { $0.id == selectedTaskOption }) ? selectedTaskOption : defaultID
        let activeOption = question.options.first(where: { $0.id == activeID })
        return VStack(alignment: .leading, spacing: 12) {
            layout {
                AgentFace(agent: asker(question) ?? "Agent", status: .asking, size: 42)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(asker(question) ?? "The agent") needs your answer").font(.headline)
                    if let need = row?.need, need.ask == .answer,
                       need.question?.id == question.id || (need.question == nil && need.line == question.text) {
                        if let at = RelativeTime.date(need.at) {
                            Text("Paused for \(at, style: .relative)").font(.footnote).foregroundStyle(muted)
                        } else if !need.age.isEmpty {
                            Text("Paused \(need.age)").font(.footnote).foregroundStyle(muted)
                        }
                    }
                }
            }
            VStack(alignment: .leading, spacing: 5) {
                Text(verbatim: question.text).font(.title3.bold()).accessibilityAddTraits(.isHeader)
                if !question.recap.isEmpty && question.recap != question.text {
                    markdownText(question.recap).font(.subheadline).foregroundStyle(muted)
                }
            }
            if !appState.supportsWorkV2 || question.options.isEmpty {
                recoveryAction
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(question.options.indices), id: \.self) { index in
                        let option = question.options[index]
                        let isSelected = activeID == option.id
                        Button {
                            guard !disabled else { return }
                            selectedTaskOption = option.id
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                ZStack {
                                    if isSelected {
                                        Circle()
                                            .fill(DesignTokens.tintAction)
                                            .frame(width: 19, height: 19)
                                        Circle()
                                            .fill(DesignTokens.statusOnFill)
                                            .frame(width: 7, height: 7)
                                    } else {
                                        Circle()
                                            .strokeBorder(
                                                option.recommended ? DesignTokens.tintAction : DesignTokens.textTertiary,
                                                lineWidth: option.recommended ? 1.5 : 1.25
                                            )
                                            .frame(width: 19, height: 19)
                                    }
                                }
                                .padding(.top, 2)
                                .accessibilityHidden(true)

                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                                        Text(verbatim: option.label)
                                            .font(.subheadline.weight(isSelected || option.recommended ? .semibold : .medium))
                                            .foregroundStyle(DesignTokens.textPrimary)
                                            .multilineTextAlignment(.leading)
                                            .fixedSize(horizontal: false, vertical: true)
                                        if option.recommended {
                                            Text("Recommended")
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(DesignTokens.tintAction)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(DesignTokens.tintAction.opacity(0.14), in: Capsule())
                                        }
                                    }
                                    if !option.consequence.isEmpty {
                                        Text(verbatim: option.consequence)
                                            .font(DesignTokens.typeCaption)
                                            .foregroundStyle(DesignTokens.textSecondary)
                                            .multilineTextAlignment(.leading)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                    if !option.reversible {
                                        Text("Cannot be undone")
                                            .font(DesignTokens.typeCaption.weight(.medium))
                                            .foregroundStyle(DesignTokens.textFailed)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)

                                if !dynamicTypeSize.isAccessibilitySize {
                                    Text("\(index + 1)")
                                        .font(.system(.caption2, design: .monospaced).weight(.semibold))
                                        .foregroundStyle(isSelected ? DesignTokens.tintAction : DesignTokens.textSecondary)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 3)
                                        .background(
                                            isSelected ? DesignTokens.tintAction.opacity(0.12) : ToolrollTheme.raised,
                                            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        )
                                        .padding(.top, 1)
                                        .accessibilityHidden(true)
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .frame(minHeight: 44, alignment: .leading)
                            .background(isSelected ? DesignTokens.tintAction.opacity(0.08) : .clear)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(disabled)
                        .accessibilityIdentifier("question.option.\(option.id)")
                        if index + 1 < question.options.count {
                            Rectangle()
                                .fill(ToolrollTheme.border)
                                .frame(height: 0.5)
                                .padding(.leading, 40)
                        }
                    }
                }
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: DesignTokens.Radius.field, style: .continuous)
                        .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
                )

                HStack(spacing: 8) {
                    TextField(
                        "Add a note (optional)",
                        text: answerDraft,
                        prompt: Text("Add a note (optional)").foregroundStyle(ToolrollTheme.muted),
                        axis: .vertical
                    )
                    .textFieldStyle(.plain)
                    .font(.subheadline)
                    .lineLimit(1...4)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .frame(minHeight: 40)
                    .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: DesignTokens.Radius.field, style: .continuous)
                            .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
                    )
                    .accessibilityIdentifier("question.note")
                    .disabled(disabled)

                    Button {
                        guard let option = activeOption else { return }
                        dismissKeyboard()
                        if option.reversible { sendAnswer(question, option: option, confirm: false) }
                        else { confirmIrreversibleOption = option }
                    } label: {
                        Group {
                            if sendingAnswer {
                                ProgressView().controlSize(.small).tint(DesignTokens.statusOnFill)
                            } else {
                                Text(activeOption?.reversible == false ? "Review" : "Confirm")
                                    .font(.subheadline.weight(.semibold))
                            }
                        }
                        .foregroundStyle(DesignTokens.statusOnFill)
                        .padding(.horizontal, 16)
                        .frame(minHeight: 40)
                        .background(DesignTokens.tintAction, in: Capsule())
                        .frame(minHeight: DesignTokens.targetTouch)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(disabled || activeOption == nil)
                    .opacity(disabled || activeOption == nil ? 0.45 : 1)
                    .accessibilityIdentifier("question.submit")
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(radius: DesignTokens.radiusCard)
        .onChange(of: question.id, initial: true) { _, _ in
            selectedTaskOption = question.options.first(where: \.recommended)?.id ?? question.options.first?.id
        }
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
        let owner = drafts
        let draft = answerDraft
        let note = draft.wrappedValue
        let scope = appState.chatScope
        let name = asker(question) ?? "The agent"
        sendingQuestion = question.id
        Task {
            defer { if owner === drafts, sendingQuestion == question.id { sendingQuestion = nil } }
            guard owner === drafts, scope == appState.chatScope, activeQuestion == question,
                  sendingQuestion == question.id else { return }
            guard await appState.answerDecision(taskId: taskId, decisionId: question.id, choice: option.id,
                                               label: option.label, note: note, confirm: confirm),
                  scope == appState.chatScope else { return }
            if draft.wrappedValue.utf8.elementsEqual(note.utf8) { draft.wrappedValue = "" }
            guard owner === drafts, sendingQuestion == question.id else { return }
            if notice?.kind == .confirmed { appState.clearNotice(for: taskId) }
            guard activeQuestion == nil || activeQuestion?.id == question.id else { return }
            actionSuccessCount += 1
            acceptedAnswer = AcceptedAnswer(id: question.id, agent: name, label: option.label)
            let nextId = await appState.nextWaiting(after: taskId)
            guard owner === drafts, scope == appState.chatScope else { return }
            if acceptedAnswer?.id == question.id { acceptedAnswer?.nextTask = nextId }
            await appState.loadLiveFleet()
        }
    }

    /// Only plan decisions advance automatically. A question leaves its receipt on this task.
    private func advanceAfterPlanDecision(scope: String) async {
        guard drafts.visible, scope == appState.chatScope, loadedTask == taskId else { return }
        let owner = drafts
        guard appState.steps(taskId).value?.retry == nil else { return }
        let nextId = await appState.nextWaiting(after: taskId)
        guard owner === drafts, owner.visible, scope == appState.chatScope, loadedTask == taskId, owner.decisionNote.isEmpty,
              appState.steps(taskId).value?.retry == nil else { return }
        var transaction = Transaction(animation: ToolrollMotion.page(reduceMotion: reduceMotion || appState.scrollGate.isScrolling))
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
        } else if let check = cards.recheck {
            if needsPasskeySetup {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                Button("Check again") {
                    Task {
                        if await appState.respond(TaskResponse(task: cards.task.id, recheck: check), on: taskId) {
                            actionSuccessCount += 1
                        }
                    }
                }
                .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
                .disabled(!appState.canRunActions || appState.actionInFlight)
            }
        } else if cards.holdReason == "deleting" {
            Button("Check progress") { Task { await appState.loadTask(taskId) } }
                .buttonStyle(ThemeButtonStyle(busy: steps.isLoading))
        } else if let request = cards.recovery, request.choices?.isEmpty == true {
            Button(request.kind == "route" ? "Set up agents" : "Open projects") {
                recoverySettings = request.kind == "route" ? .agents : .projects
            }.buttonStyle(ThemeButtonStyle())
        } else if let request = cards.recovery, request.kind != "plan" && needsPasskeySetup {
            ApprovalsNeedPasskeyCard(appState: appState)
        } else if let request = cards.recovery, request.kind == "finding",
                  cards.resultAsk?.act == "decide", FindingPin(request) != nil,
                  cards.decisions.contains(where: { $0.id == request.finding }) {
            reviewIssueButton(request)
        } else if let request = cards.recovery {
            if let prompt = request.fixPrompt {
                Button("Ask for a fix") {
                    guard steps.value?.recovery == request, steps.failure == nil else { return }
                    let lead = appState.leadChat
                    lead.open(.task(taskId), title: title)
                    if !lead.draft.contains(prompt) {
                        lead.draft = [lead.draft, prompt].filter { !$0.isEmpty }.joined(separator: "\n\n")
                    }
                }
                .buttonStyle(ThemeButtonStyle(.secondary))
                .accessibilityHint("Opens an editable message in the task’s Lead chat.")
                .disabled(appState.actionInFlight || !appState.canRunActions || steps.failure != nil)
            }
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
                        if await appState.perform(.resume(task: cards.task.id, runId: stopped.run), on: taskId) { actionSuccessCount += 1 }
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
        } else if cards.phoneHold != nil && cards.scopedHolds != true {
            recoveryAction
        } else if cards.scopedRelease != nil && needsPasskeySetup {
            ApprovalsNeedPasskeyCard(appState: appState)
        } else if let held = cards.scopedRelease {
            DecisionRecommendationBanner(
                DecisionRecommendation.forHold(reason: held.reason),
                compact: true
            )
            Button {
                Task {
                    if await appState.respond(TaskResponse(task: cards.task.id, hold: held.id, digest: held.digest), on: taskId) {
                        actionSuccessCount += 1
                    }
                }
            } label: {
                Text("Release hold")
            }
            .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
            .disabled(appState.actionInFlight || !appState.canRunActions)
            .accessibilityIdentifier("task.unhold")

        } else if cards.holdReason == "quota" || cards.holdReason == "rule" {
            recoveryAction
        } else if let stopped = cards.planStopped {
            DecisionRecommendationBanner(
                DecisionRecommendation.forFailure(failedInARow: 1, canRetry: true),
                compact: true
            )
            Button {
                Task {
                    if await appState.planTaskAgain(taskId: cards.task.id, incident: stopped.incident, on: taskId) { actionSuccessCount += 1 }
                }
            } label: {
                Text("Plan again")
            }
            .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
            .disabled(appState.actionInFlight || !appState.canRunActions)
            .accessibilityIdentifier("task.plan")

        } else if let retry = cards.retry {
            DecisionRecommendationBanner(
                DecisionRecommendation.forFailure(
                    failedInARow: cards.failure?.failedInARow ?? 1,
                    canRetry: true,
                    suggestion: cards.failure?.suggestion
                ),
                compact: true
            )
            CardActionRow {
                Button("With note") {
                    retryTarget = cards.retry
                    writingRetry = true
                }
                .buttonStyle(ThemeButtonStyle(.secondary))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                Button {
                    Task {
                        if await appState.requeueTask(taskId: cards.task.id, run: retry.run, digest: retry.digest, note: nil, on: taskId) {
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
        } else if let terms = steps.value?.waitingTerms, !terms.key.isEmpty {
            let alwaysAsks = steps.value?.approveAlwaysAsks
            let until = unlockedUntil(alwaysAsks: alwaysAsks)
            if appState.isOffline {
                pausedBar
            } else if needsPasskeySetup {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                let scope = appState.chatScope
                Button {
                    Task {
                        guard let scope, scope == appState.chatScope else { return }
                        if await appState.perform(.approve(task: taskId, digest: terms.key), shownTerms: terms), scope == appState.chatScope {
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
        if appState.isLoginOnlyPasskeys {
            return steps.value?.task.state == "done" ? "After approval, choose Retry build to start." : "The build starts right after."
        }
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
        let hasBlockers = !(review?.accept?.blockers.isEmpty ?? true)
        let act = ask?.act ?? ((review?.checksFailed == true || hasBlockers) ? "fix" : review?.cannotAccept == true ? "wait" : "accept")
        let revision = steps.value.flatMap { revisionTarget($0) }
        if !isDemoDone, let cards = steps.value {
            if appState.isOffline { pausedBar }
            else if steps.failure != nil { recoveryAction }
            else if needsPasskeySetup && ResultAsk.requiresPasskeySetup(act) {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                if act == "accept", let review, !review.cannotAccept {
                    caption(appState.isLoginOnlyPasskeys ? "Marks the task complete without publishing." : (alwaysAsks?.caption ?? "Marks the task complete without publishing."))
                        .accessibilityIdentifier("review.effect")
                }
                CardActionRow {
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
                                    let owner = drafts
                                    let scope = appState.chatScope
                                    Task {
                                        guard owner === drafts, scope == appState.chatScope, steps.value?.review == review,
                                              steps.value?.resultAsk == ask, steps.failure == nil else { return }
                                        let intent = ApprovalIntent.accept(task: taskId, runId: review.run, receiptDigest: review.receipt, note: nil, publish: false)
                                        if await appState.perform(intent), owner === drafts, scope == appState.chatScope {
                                            actionSuccessCount += 1
                                            doneToast = "Accepted"
                                            approvedFlash = true
                                            try? await Task.sleep(for: .milliseconds(reduceMotion ? 300 : 900))
                                            if owner === drafts { approvedFlash = false }
                                        }
                                    }
                                }
                            } label: {
                                actionLabel(ask?.label ?? (!appState.isLoginOnlyPasskeys && alwaysAsks != nil ? "Accept with passkey" : "Accept result"), glyph: until == nil)
                            }
                            .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
                            .accessibilityIdentifier("task.complete")
                            .disabled(appState.actionInFlight || !appState.canRunActions)
                        } else if act == "wait" {
                            Spacer()
                            if let run = cards.liveRun { Button("Watch live output") { liveSheet = LiveSheet(run: run) } }
                        } else if act == "fix", !replacesSendBack, let review = revision {
                            Button("Request changes") { sendBackTarget = SendBackTarget(run: review.run, source: review.source) }
                                .accessibilityIdentifier("Send back to fix")
                                .buttonStyle(ThemeButtonStyle())
                        } else if act == "decide", let request = cards.recovery {
                            reviewIssueButton(request)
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
                        if act == "accept", !replacesSendBack, revision != nil,
                           case .act(let label, let request, _, _)? = finishOffer, case .openPullRequest = request {
                            CardMenu(label: "More choices") {
                                Button(label, systemImage: "arrow.triangle.pull") { finishItem = FinishSheetItem(request: request) }
                            }
                        }
                    }
                    if act != "fix", !replacesSendBack, let review = revision {
                        Button("Request changes") { sendBackTarget = SendBackTarget(run: review.run, source: review.source) }
                            .buttonStyle(ThemeButtonStyle(.secondary))
                    }
                }
                .disabled(appState.actionInFlight || !appState.canRunActions)
            }
        }
    }

    /// Questions this task's agent asked that the Lead answered from what the person had settled.
    @ViewBuilder private var leadAnswers: some View {
        if let answered = steps.value?.leadAnswers, !answered.isEmpty {
            LeadSentList(answered.map { LeadSentCard(id: $0.card, sent: $0.sent) }, open: nil)
                .modifier(CrewMarks())
        }
    }

    private var answerActs: LeadAnswerActs {
        let scope = appState.chatScope
        return LeadAnswerActs(send: appState.changesAnswers(), back: { task, note in
            guard scope == appState.chatScope else { return }
            appState.answerToSendBack = AnswerToSendBack(scope: scope, task: task, note: note)
        }, changed: { await appState.loadTask(taskId, quiet: true) })
    }

    /// A new answer the person gave after the agent had finished, once this page has loaded its task.
    private var answerToSendBack: AnswerToSendBack? {
        guard let answer = appState.answerToSendBack, let cards = steps.value, answer.matches(scope: appState.chatScope, task: cards.task.id) else { return nil }
        return answer
    }

    /// Opens Send back with the answer in its note. A result that was taken or changed meanwhile has nothing to send back.
    private func sendBackWith(_ answer: AnswerToSendBack?) {
        guard let answer else { return }
        appState.answerToSendBack = nil
        guard canSendBack, let review = steps.value?.review else { return }
        let draft = DiffReviews.shared.review(task: taskId, run: review.run, app: appState)
        draft.fillIn(answer.note)
        sendBackTarget = SendBackTarget(run: review.run, source: review.source)
    }

    /// Change, once a run has ended: the same send back as a review, on the exact result shown.
    private func changeAfter(_ cards: StepCards) -> (() -> Void)? {
        guard canSendBack, let review = cards.review else { return nil }
        return { sendBackTarget = SendBackTarget(run: review.run, source: review.source) }
    }

    /// Send back goes to a Mac that takes it (work.v1), never offline; the demo refuses it in plain words when sent.
    private var canSendBack: Bool {
        !isDemoDone && !appState.isOffline && (appState.usesDemoData || appState.macFeatures?.contains(WorkFeature.flag) == true)
    }

    private var retryComposer: some View {
        let current = steps.value?.retry == retryTarget && retryTarget != nil
        return TaskRetryComposerView(
            drafts: drafts,
            current: current,
            notice: notice,
            suggestion: steps.value?.failure?.suggestion,
            busy: appState.actionInFlight,
            canRunActions: appState.canRunActions,
            onCancel: { writingRetry = false },
            onSubmit: { note in
                guard let cards = steps.value, let target = retryTarget, cards.retry == target else { return }
                let owner = drafts
                let original = owner.retryNote
                let scope = appState.chatScope
                Task {
                    guard owner === drafts, scope == appState.chatScope, retryTarget == target,
                          steps.value?.task.id == cards.task.id, steps.value?.retry == target else { return }
                    if await appState.requeueTask(taskId: cards.task.id, run: target.run, digest: target.digest, note: note, on: taskId) {
                        guard owner === drafts, scope == appState.chatScope,
                              owner.retryNote.utf8.elementsEqual(original.utf8), retryTarget == target else { return }
                        writingRetry = false
                        owner.retryNote = ""
                        actionSuccessCount += 1
                    }
                }
            }
        )
    }

    private func isCurrent(_ target: SendBackTarget) -> Bool {
        guard let cards = steps.value, let review = revisionTarget(cards) else { return false }
        if let pin = target.decision, cards.resultAsk?.act != "decide" || cards.recovery != pin || FindingPin(pin) == nil { return false }
        return review.run == target.run && review.source == target.source
    }

    private func sendBack(_ target: SendBackTarget) async {
        guard isCurrent(target) else { return }
        let owner = drafts
        let scope = appState.chatScope
        let review = DiffReviews.shared.review(task: taskId, run: target.run, app: appState)
        guard let result = await review.sendBack(source: target.source, app: appState, decision: target.decision.flatMap { FindingPin($0) }),
              owner === drafts, scope == appState.chatScope else { return }
        sendBackTarget = nil
        actionSuccessCount += 1
        await appState.loadTask(taskId, quiet: true)
        if owner === drafts, scope == appState.chatScope, result.task != taskId { replaceTaskRoute(result.task) }
    }

    /// Update and check again: the same send back, with the Mac's own note about the branch, on the exact result shown.
    private func bringUpToDate(_ behind: BehindMain) async {
        guard steps.value?.behindMain == behind else { return }
        let owner = drafts
        let scope = appState.chatScope
        let review = DiffReviews.shared.review(task: taskId, run: behind.run, app: appState)
        review.fillIn(behind.note)
        guard review.canSend else {
            sendBackTarget = SendBackTarget(run: behind.run, source: behind.source)
            return
        }
        let sent = await review.sendBack(source: behind.source, app: appState)
        guard owner === drafts, scope == appState.chatScope else { return }
        guard let result = sent else {
            updateProblem = review.sendProblem
            return
        }
        updateProblem = nil
        actionSuccessCount += 1
        await appState.loadTask(taskId, quiet: true)
        if owner === drafts, scope == appState.chatScope, result.task != taskId { replaceTaskRoute(result.task) }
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
            FinishDock(offer: offer, enabled: !appState.actionInFlight && appState.canRunActions, onAct: { dismissKeyboard(); finishItem = FinishSheetItem(request: $0) })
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

    private enum RecoveryLink { case agents, projects, rules, updates, task(String) }

    private var recoveryLink: RecoveryLink? {
        let href = row?.need?.action?.href ?? ""
        if href.hasPrefix("/settings/agents") || href.hasPrefix("/settings/computers") { return .agents }
        if href.hasPrefix("/settings/projects") || href.hasPrefix("/projects") { return .projects }
        if case .task(let earlier) = EngineLink(href), earlier != taskId, earlier != steps.value?.task.id { return .task(earlier) }
        if steps.value?.holdReason == "rule" || href.hasPrefix("/settings/models") && href.contains("models-suggested") {
            return appState.supportsModels ? .rules : .updates
        }
        if steps.value?.holdReason == "quota" || href.hasPrefix("/settings/models") { return .agents }
        return nil
    }

    @ViewBuilder
    private var recoveryAction: some View {
        if let recoveryLink {
            switch recoveryLink {
            case .agents:
                Button("Check agents") { recoverySettings = .agents }.buttonStyle(ThemeButtonStyle())
            case .projects:
                Button("Review projects") { recoverySettings = .projects }.buttonStyle(ThemeButtonStyle())
            case .updates:
                Button("Check for updates") { appState.openUpdateRoute(.updates) }.buttonStyle(ThemeButtonStyle())
            case .rules:
                Button("Review build rules") { showingRules = true }.buttonStyle(ThemeButtonStyle())
            case .task(let earlier):
                Button("Open required task") { SystemRouter.shared.route(.task(earlier)) }.buttonStyle(ThemeButtonStyle())
            }
        } else if let failure = steps.failure {
            tryAgain(failure)
        } else if let cards = steps.value, !appState.supportsWorkV2 || cards.taskReplies != true || (next == .unblockTask && cards.scopedHolds != true) {
            Button("Check for updates") { appState.openUpdateRoute(.updates) }
                .buttonStyle(ThemeButtonStyle())
        } else if steps.value?.holdReason == "storage" {
            caption("Toolroll will retry the storage check automatically.")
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
        chat.scroll.release()
        withAnimation(ToolrollMotion.page(reduceMotion: reduceMotion || appState.scrollGate.isScrolling)) { proxy.scrollTo("changes", anchor: .top) }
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
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var expanded = false

    var body: some View {
        if expanded {
            Button("Hide stages") { expanded = false }
                .frame(minHeight: DesignTokens.targetTouch)
            notes
        } else if typeSize.isAccessibilitySize {
            strip
        } else {
            ScrollViewReader { proxy in
                ScrollView(.horizontal) { strip }
                    .scrollBounceBehavior(.basedOnSize)
                    .onChange(of: chain.first { $0.state == .current || $0.state == .stuck }?.id, initial: true) { _, stage in
                        if let stage { proxy.scrollTo(stage, anchor: .center) }
                    }
            }
        }
    }

    private var strip: some View {
        Button { expanded = true } label: {
            Group {
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(chain) { card in stageLabel(card) }
                    }
                } else {
                    HStack(spacing: 6) {
                        ForEach(Array(chain.enumerated()), id: \.offset) { index, card in
                            if index > 0 {
                                Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                                    .accessibilityHidden(true)
                            }
                            stageLabel(card).id(card.id)
                        }
                    }
                    .fixedSize()
                }
            }
            .font(.footnote)
            .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .multilineTextAlignment(.leading)
        .accessibilityHint("Shows stage notes")
        .accessibilityIdentifier("task.stages")
    }

    private var notes: some View {
        Group {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(chain) { card in
                    VStack(alignment: .leading, spacing: 4) {
                        stageLabel(card)
                        let superseded = card.key == .checks && check != nil && !(check == .failed && card.state == .stuck)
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
    var recovering = false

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
        case .failed where recovering: return "Couldn’t resume this task"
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
            .shadow(color: DesignTokens.separator.opacity(0.2), radius: 12, y: 4)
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
                        .background(DesignTokens.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous))
                        .accessibilityLabel("Why is it OK to accept?")
                        Text("Your note is saved with the approval and shown to your team.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
                .pageGutter()
                .padding(.top, 8)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 8) {
                    Button {
                        onAccept(trimmed)
                    } label: {
                        Text("Accept")
                    }
                    .buttonStyle(DeliberateButtonStyle(busy: inFlight))
                    .disabled(trimmed.isEmpty || inFlight)
                    Text(trimmed.isEmpty
                         ? "Write why it's OK to accept first."
                         : "Exception. If the result changes, this sheet closes.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .multilineTextAlignment(.center)
                }
                .pageGutter()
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
    var showEmpty = false
    var figure: HomeFigure?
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

    @ViewBuilder
    private func checkOutput(_ checks: ResultCheckOutput, title: String, quiet: Bool, run: Int?, artifact: Int?) -> some View {
        if let run, let artifact {
            ResultCheckDisclosure(checks: checks, title: title, quiet: quiet) { [scope, task] before in
                try await appState.chatFetch(scope: scope) {
                    try await $0.earlierOutput(task: task, run: run, artifact: artifact, before: before)
                }
            }
        } else {
            ResultCheckDisclosure(checks: checks, title: title, quiet: quiet,
                                  fullOutput: run.flatMap { appState.phoneURL("/r/\($0)?tab=checks") })
        }
    }

    private var displayedEvidence: TaskResultEvidence? {
        if let evidence, evidence.key == evidenceLoadKey { return evidence.evidence }
        let cached = appState.taskBox(task).cachedEvidence
        return cached?.key == evidenceLoadKey ? cached?.evidence : nil
    }

    var body: some View {
        if onDemand && appState.supportsResultEvidence {
            VStack(alignment: .leading, spacing: 0) {
                ResultEvidenceToggle($expanded, figure: figure)
                if expanded { content.padding(.bottom, DesignTokens.spaceMd) }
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
            if showEmpty && !appState.supportsResultEvidence {
                Text("No evidence available for this build.")
            } else if (onDemand || showEmpty) && current == nil && !failed {
                ProgressView()
            } else if failed && current == nil {
                Button("Couldn’t load evidence. Retry") { retry += 1 }
            } else if let evidence = current, let rows = evidence.proof, let shown = evidence.run {
                let details = VStack(alignment: .leading, spacing: 8) {
                    Text("Build #\(shown)" + (evidence.revision.map { " · " + String($0.prefix(8)) } ?? "")).font(.footnote)
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        let line = row.label + " — " + row.result
                        if let artifact = row.artifact, let checks = artifact == evidence.outputArtifact ? evidence.checks : evidence.otherOutputs?[String(artifact)] {
                            checkOutput(checks, title: line, quiet: true, run: shown, artifact: artifact).id(artifact)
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
                        checkOutput(checks, title: failureSaid ? "Check output" : ResultEvidenceDisplay.checksTitle(checks, passedSummary: passedSummary),
                                    quiet: failureSaid, run: evidence.run, artifact: evidence.outputArtifact)
                    }
                }
            } else if onDemand || showEmpty { Text("No evidence saved") }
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
                        .accessibilityLabel("Screenshot: \(shot.title)")
                        .accessibilityValue(state == false ? "Unavailable" : state == true ? "Loaded" : "Loading")
                        .accessibilityHint("Opens it full screen")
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

    // Set before the pages exist: a page drawn first with no picture chosen stayed blank.
    @State private var current: Int
    @Environment(\.dismiss) private var dismiss

    init(appState: CompanionAppState, task: String, run: Int, scope: String?, shots: [ResultScreenshot], start: ResultScreenshot) {
        self.appState = appState
        self.task = task
        self.run = run
        self.scope = scope
        self.shots = shots
        _current = State(initialValue: start.artifact)
    }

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
    }
}

/// Pinch to zoom (1×–4×), drag while zoomed, double-tap to zoom in or back.
private struct ZoomableShot<Content: View>: View {
    @ViewBuilder let content: () -> Content
    @State private var scale: CGFloat = 1
    @State private var settled: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var dragged: CGSize = .zero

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
                let zoomed = scale > 1
                scale = zoomed ? 1 : 2
                settled = scale
                if zoomed { offset = .zero; dragged = .zero }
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
                Button { open.toggle() } label: {
                    Text(open ? "Less" : "More")
                        .font(.subheadline.weight(.medium))
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                    .buttonStyle(.borderless)
                    .accessibilityHint(open ? "Shortens the summary" : "Shows the whole summary")
            }
        }
    }
}

/// Why the checks failed, in plain words, where the decision starts. Until the Mac sends the output it says what is known.
private struct ResultFailureCard: View {
    let failure: ResultFailure?
    let command: String?
    /// What else refuses it (a high-severity finding), in the Mac's own words.
    let others: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(failure?.headline ?? "The checks didn't pass")
                .font(.headline)
                .foregroundStyle(ToolrollTheme.dangerInk)
            if let command { Text(verbatim: command).font(.subheadline) }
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
    var fullOutput: URL?
    var earlier: ((Int) async throws -> [ResultCheckOutput.Line])?
    @State private var previous: [ResultCheckOutput.Line] = []
    @State private var loading = false
    @State private var failed = false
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
                    let lines = previous + checks.lines
                    if checks.cut, let first = lines.first, first.line > 1 {
                        if let earlier {
                            Button(failed ? "Couldn’t load lines. Try again" : "Earlier lines") {
                                loading = true
                                Task {
                                    defer { loading = false }
                                    do {
                                        previous.insert(contentsOf: try await earlier(first.line), at: 0)
                                        failed = false
                                    } catch { failed = true }
                                }
                            }
                            .disabled(loading).frame(minHeight: DesignTokens.targetTouch)
                        } else if let fullOutput {
                            Link("View full check output", destination: fullOutput)
                        } else {
                            Text("This log is shortened. Earlier lines are unavailable.").font(DesignTokens.typeCaption).foregroundStyle(.secondary)
                        }
                    }
                    ScrollView(.horizontal) {
                        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                            ForEach(lines, id: \.line) { line in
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
                    .accessibilityLabel(lines.map(\.plain).joined(separator: "\n"))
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

struct DoneToast: View {
    let text: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark.circle.fill")
                .font(.title3)
                .foregroundStyle(ToolrollTheme.success)
            Text(text).font(.subheadline.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .modifier(DoneToastGlass())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isStaticText)
    }
}

private struct DoneToastGlass: ViewModifier {
    @Environment(\.toolrollInterface) private var style
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous)
        if style == .classic || reduceTransparency {
            content.background(ToolrollTheme.paper, in: shape)
        } else if #available(iOS 26.0, *) {
            content.glassEffect(.regular, in: shape)
        } else {
            content.background(.regularMaterial, in: shape).shadow(color: DesignTokens.separator.opacity(0.25), radius: 10, y: 3)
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
                withAnimation(ToolrollMotion.quick(reduceMotion: reduceMotion)) { configuration.isExpanded.toggle() }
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

private struct DecisionNoteField<Actions: View>: View {
    @Bindable var drafts: TaskDetailDrafts
    let disabled: Bool
    @ViewBuilder let actions: (FeedbackNote) -> Actions

    var body: some View {
        HStack(alignment: .bottom, spacing: 6) {
            TextField("Anything to add?", text: $drafts.decisionNote, axis: .vertical)
                .lineLimit(1...4)
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.ink)
                .accessibilityIdentifier("decision.note")
                .accessibilityLabel("Anything to add?")
                .accessibilityHint("Optional note sent with the button you press")
                .padding(.horizontal, 12)
                .padding(.vertical, 11)
                .frame(minHeight: 44)
                .composerFill()
                .disabled(disabled)
        }
        let feedback = FeedbackNote(drafts.decisionNote)
        FeedbackCount(feedback)
        actions(feedback)
    }
}

/// Whether the page's own title is still on screen under the bar, so the bar doesn't say it a second time.
private struct PageTitleWatch: ViewModifier {
    let barBottom: CGFloat
    @Binding var shown: Bool

    func body(content: Content) -> some View {
        content.onGeometryChange(for: Bool.self) { $0.frame(in: .global).maxY > barBottom } action: { shown = $0 }
    }
}

private struct AnswerDraftContent<Content: View>: View {
    let content: () -> Content
    var body: some View { content() }
}

private struct TaskNavBarChrome: ViewModifier {
    let title: String
    let project: String?
    let run: String?
    let repeats: Bool
    let provider: String?

    @Environment(\.toolrollInterface) private var style
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        let subtitle = (repeats ? [run] : [project, run]).compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        if #available(iOS 26.0, *) {
            let bar = content
                .navigationSubtitle(Text(verbatim: subtitle))
                .safeAreaInset(edge: .top, spacing: 0) {
                    SessionIndicatorBar()
                }
            if style == .glass && !reduceTransparency {
                bar.toolbarBackground(.automatic, for: .navigationBar)
            } else {
                bar.toolbarBackground(ToolrollTheme.paper, for: .navigationBar)
                    .toolbarBackground(.visible, for: .navigationBar)
            }
        } else {
            content
                .toolbarBackground(ToolrollTheme.paper, for: .navigationBar)
                .toolbarBackground(.visible, for: .navigationBar)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        SessionTitle { unlocked in
                            if unlocked {
                                Text(repeats ? project ?? title : title).font(.headline).lineLimit(1)
                            } else {
                                ThreadBarTitle(mark: provider, title: repeats ? project ?? "" : title,
                                               details: repeats ? [run] : [project, run])
                            }
                        }
                    }
                }
        }
    }
}

private struct QuestionAnswersBox: View {
    let options: [QuestionAnswers.Option]
    @Binding var note: String
    let busy: Bool
    let onChoose: (String) -> Void

    var body: some View {
        QuestionAnswers(options, note: $note, busy: busy, direct: true, save: onChoose)
    }
}

private struct TaskRetryComposerView: View {
    @Bindable var drafts: TaskDetailDrafts
    let current: Bool
    let notice: TaskNotice?
    let suggestion: String?
    let busy: Bool
    let canRunActions: Bool
    let onCancel: () -> Void
    let onSubmit: (String) -> Void

    var body: some View {
        let note = drafts.retryNote.trimmingCharacters(in: .whitespacesAndNewlines)
        VStack(alignment: .leading, spacing: 6) {
            if !current {
                Text("This attempt changed. Close the note and review the task.")
                    .font(.footnote).foregroundStyle(ToolrollTheme.danger)
            } else if let notice {
                NoticeView(notice: notice, verb: .approve)
            } else if let suggestion, !suggestion.isEmpty {
                ScrollView { Text(verbatim: suggestion).frame(maxWidth: .infinity, alignment: .leading) }
                    .font(.footnote).foregroundStyle(.secondary)
                    .frame(maxHeight: 72).scrollBounceBehavior(.basedOnSize)
            }
            InlineComposer(text: $drafts.retryNote, prompt: "Note for the next attempt", action: "Retry",
                           busy: busy, enabled: current && !note.isEmpty && canRunActions,
                           cancel: onCancel) {
                onSubmit(note)
            }
        }
        .composerDock()
    }
}

/// Reads the drafts waiting on this task without taking any room on the page.
private struct TaskProposalReader: View {
    let app: CompanionAppState
    let task: String
    let reads: Int
    @Binding var cards: [PhoneChatCard]

    var body: some View {
        Color.clear
            .onChange(of: task) { cards = [] }
            .onChange(of: app.chatScope) { cards = [] }
            .task(id: [task, "\(reads)", "\(app.refreshTick)", "\(app.isOffline)"]) {
                guard !app.isOffline,
                      let chat = try? await app.chatFetch(scope: app.chatScope, { try await $0.chatRead(thread: .task(task)) }),
                      !Task.isCancelled else { return }
                cards = chat.messages.flatMap(\.cards).filter { $0.workflow && $0.workflowDraft != nil }
            }
    }
}
