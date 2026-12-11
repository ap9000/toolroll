import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

struct TaskDetailView: View {
    let appState: CompanionAppState
    let taskId: String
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
    @State private var selectedOptionId: String?
    @State private var answerNote = ""
    @State private var decisionNote = ""
    @State private var confirmIrreversibleOption: StepQuestion.Option?
    @State private var showRetryNoteSheet = false
    @State private var showReleaseChanges = false
    /// The result a Send back was opened for (its run and revision source, pinned at the tap).
    @State private var sendBackTarget: SendBackTarget?
    @State private var showHandoff = false
    @State private var showFullReport = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.dismiss) private var dismiss
    @Environment(\.replaceTaskRoute) private var replaceTaskRoute

    static let handoffActivity = "dev.toolroll.ios.task"

    struct LiveSheet: Identifiable {
        let run: Int
        var id: Int { run }
    }

    /// The result a Send back names: the run and the revision source the review read, never whatever is current later.
    struct SendBackTarget: Identifiable {
        let run: Int
        let source: String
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
    private var next: NextStep { NextStep(row: row, steps: steps.value, diff: diff.value, supportsWorkV2: appState.supportsWorkV2) }
    private var notice: TaskNotice? { appState.notice(for: taskId) }
    private var isDemoDone: Bool { appState.demoDoneTasks.contains(taskId) }
    /// The open question from `task.steps` (preferred, carries `reversible`), or fallback from Work row.
    private var activeQuestion: StepQuestion? {
        if let q = steps.value?.question { return q }
        if let q = row?.need?.question {
            return StepQuestion(
                id: q.id,
                text: q.text,
                recap: q.recap,
                options: q.options.map { StepQuestion.Option(id: $0.id, label: $0.label, consequence: $0.consequence, recommended: $0.recommended, reversible: true) }
            )
        }
        return nil
    }
    /// Open pull request, Merge or Land: the console's next step once a result is ready or accepted (FinishViews.swift).
    private var finishOffer: FinishOffer? {
        guard steps.value?.movedToRoadmap == nil && row?.movedToRoadmap == nil else { return nil }
        return FinishOffer.from(steps.value?.finish, task: taskId, review: steps.value?.review)
    }
    private var hasDecisionCard: Bool { !isRelease && steps.value?.waitingTerms?.decision != nil }
    /// A release waiting for its person: shown as the Mac's release card (`release.card`), never the plan's Approve.
    private var isRelease: Bool { steps.value?.waitingTerms != nil && steps.value?.approveAlwaysAsks == .release }
    private var releaseCard: ReleaseCard? { appState.releaseCards[taskId] }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !hasDecisionCard {
                        statusLine
                        Text(isRelease ? (releaseCard?.title ?? title) : title)
                            .font(.system(size: 26, weight: .semibold))
                            .tracking(-0.5)
                            .foregroundStyle(ToolrollTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityAddTraits(.isHeader)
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

                    bodyContent
                }
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .environment(\.showsStaleData, appState.isOffline)
            .refreshable {
                await appState.loadTask(taskId)
                if steps.phase == .loaded { refreshed += 1 }
            }
            .sensoryFeedback(.success, trigger: refreshed)
            .sensoryFeedback(.success, trigger: actionSuccessCount)
            .safeAreaInset(edge: .bottom) {
                dock(proxy: proxy)
            }
        }
        .overlay(alignment: .top) { SigningBanner(wording: appState.signingWording) }
        .discardingLinks()
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text(headerMeta)
                    .font(.subheadline.monospaced().weight(.medium))
                    .foregroundStyle(ToolrollTheme.muted)
                    .lineLimit(1)
            }
            if handoffURL != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showOpenOnMac = true } label: { Image(systemName: "laptopcomputer") }
                        .accessibilityLabel("Open on Mac")
                }
            }
            ToolbarItem(placement: .topBarTrailing) { AskLeadButton(appState: appState, taskId: taskId, title: title) }
        }
        .task(id: "\(taskId)#\(appState.refreshTick)") {
            await appState.loadTask(taskId)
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
        .onChange(of: appState.liveTaskTicks[taskId]) { _, _ in
            guard appState.canAutoRefresh else { return }
            Task { await appState.loadTask(taskId, quiet: true) }
        }
        .onDisappear { appState.unfocusLiveTask(taskId) }
        .onChange(of: taskId) { _, _ in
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
        .sheet(item: $liveSheet) { sheet in
            LiveWatchView(appState: appState, taskId: taskId, run: sheet.run, title: title, steer: steps.value?.steer)
        }
        .sheet(item: $sendBackTarget) { target in
            SendBackSheet(review: DiffReviews.shared.review(task: taskId, run: target.run, app: appState)) { await sendBack(target) }
        }
        .sheet(isPresented: $showRetryNoteSheet) {
            RetryWithNoteSheet(
                title: title,
                suggestion: steps.value?.failure?.suggestion,
                inFlight: appState.actionInFlight
            ) { note in
                showRetryNoteSheet = false
                Task {
                    let retry = steps.value?.retry
                    if await appState.requeueTask(taskId: taskId, run: retry?.run, digest: retry?.digest, note: note) {
                        actionSuccessCount += 1
                    }
                }
            }
        }
        .confirmationDialog(
            confirmIrreversibleOption.map { "“\($0.label)” can't be undone" } ?? "Confirm answer",
            isPresented: Binding(get: { confirmIrreversibleOption != nil }, set: { if !$0 { confirmIrreversibleOption = nil } }),
            titleVisibility: .visible
        ) {
            if let opt = confirmIrreversibleOption, let q = activeQuestion {
                Button("Confirm and send", role: .destructive) {
                    confirmIrreversibleOption = nil
                    Task {
                        if await appState.answerDecision(taskId: taskId, decisionId: q.id, choice: opt.id, label: opt.label, note: answerNote, confirm: true) {
                            answerNote = ""
                            selectedOptionId = nil
                            actionSuccessCount += 1
                        }
                    }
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
        } else if isRelease {
            releaseContent
        } else if let cards = steps.value, let terms = cards.waitingTerms {
            decideContent(terms: terms, cards: cards)
        } else if let question = activeQuestion, next == .answerQuestion {
            questionContent(question)
            if let cards = steps.value { historySection(cards) }
        } else if let cards = steps.value, next == .reviewChanges {
            reviewContent(cards)
            resultSection
            findingsSection(cards)
            changesSection.id("changes")
            historySection(cards)
        } else if let cards = steps.value {
            subtitleLine
            nowSection(cards)
            if case .watchLive = next { stepsCard(cards) }
            // A finished result that isn't ready (its check failed) still shows what it saved.
            if cards.liveRun == nil, cards.latestRun != nil {
                ResultEvidenceSection(appState: appState, task: taskId, run: nil, latestRun: cards.latestRun)
            }
            resultSection
            findingsSection(cards)
            changesSection.id("changes")
            historySection(cards)
        }
    }

    private var handoffURL: URL? { appState.handoffURL(task: taskId) }

    private var title: String {
        row?.title ?? steps.value?.task.title ?? "Task"
    }

    /// "api-gateway · #36": the project and the latest run.
    private var headerMeta: String {
        var parts: [String] = []
        if let project = row?.project ?? steps.value?.task.project.map(projectName), !project.isEmpty { parts.append(project) }
        if let run = steps.value?.latestRun { parts.append("#\(run)") }
        return parts.isEmpty ? "Task" : parts.joined(separator: " · ")
    }

    // MARK: Status line

    @ViewBuilder
    private var statusLine: some View {
        HStack(spacing: 8) {
            if let moved = steps.value?.movedToRoadmap {
                StatusDotLabel(word: "Moved to Roadmap → \(moved.itemId)", tone: .neutral, size: .footnote)
            } else if let cards = steps.value, case .watchLive = next {
                LiveDot()
                Text(PlanSteps.progress(cards)?.label ?? "Running")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.info)
            } else if next == .approvePlan, steps.value?.waitingTerms != nil {
                InkChip(text: "Needs your approval")
                ageText(prefix: notice?.kind == .changed ? "Plan updated" : "Planned")
            } else if next == .reviewChanges {
                InkChip(text: "Ready for your review")
                ageText(prefix: "Finished")
            } else if let row {
                if let chip = row.kind.chip(for: row) { InkChip(text: chip) } else {
                    StatusDotLabel(word: row.kind.word(for: row), tone: row.kind.tone, size: .footnote)
                }
                ageText(prefix: nil)
            } else if let chip = next.chip {
                StatusDotLabel(word: chip.word, tone: chip.tone, size: .footnote)
            }
            Spacer(minLength: 0)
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
            .buttonStyle(.bordered)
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
                .foregroundStyle(ToolrollTheme.muted)
                .lineLimit(1)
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
        let until = unlockedUntil(alwaysAsks: alwaysAsks)
        let bullets = decision.summaryBullets

        // Work that always asks (protected paths): the same banner as the full view, above everything on the card.
        if let reason = alwaysAsks {
            RiskBanner(reason: reason, paths: cards.passkey?.protectedPaths ?? [], verb: "Approving")
        }

        if let waitingLine = decision.waitingLine ?? appState.waitingPositionLine(for: taskId) {
            Text(verbatim: waitingLine)
                .font(.footnote.monospaced().weight(.medium))
                .foregroundStyle(ToolrollTheme.muted)
                .padding(.horizontal, 2)
                .accessibilityLabel(waitingLine)
        }

        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .center, spacing: 8) {
                InkChip(text: "DECISION")
                if let fromLine = decision.fromLine {
                    Text(verbatim: fromLine)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                }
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
                .padding(.trailing, -5)
                .padding(.vertical, -5)
                .accessibilityLabel("Put aside")
                .accessibilityHint("Moves to the next waiting task without answering")
            }

            Text(verbatim: decision.question)
                .font(.system(size: 22, weight: .semibold))
                .tracking(-0.4)
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)

            if bullets.isEmpty {
                DecisionRiskChart(risk: decision.risk)
            } else if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 12) {
                    decisionSummaryBullets(bullets)
                    DecisionRiskChart(risk: decision.risk)
                }
            } else {
                HStack(alignment: .top, spacing: 14) {
                    decisionSummaryBullets(bullets)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    DecisionRiskChart(risk: decision.risk)
                }
            }

            if let executionLine = decision.executionLine {
                Text(verbatim: executionLine)
                    .font(.footnote.monospaced().weight(.medium))
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            let consent = terms.consentSurface(decision: decision)
            let changed = changedLabels(terms)

            if let reason = cards.approveAlwaysAsks {
                RiskBanner(reason: reason, paths: cards.passkey?.protectedPaths ?? [], verb: "Approving")
            }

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
                        let valueText: String = matches(row.label, ["may cost", "budget", "cost"])
                            ? compactCost(row.words)
                            : sentenceCased(row.words)
                        VStack(alignment: .leading, spacing: 4) {
                            compactDetailRow(
                                matches(row.label, ["may cost", "budget", "cost"]) ? "Budget" : row.label,
                                valueText,
                                changed: changed.contains(row.label.lowercased())
                            )
                            if !row.lines.isEmpty {
                                ForEach(Array(row.lines.enumerated()), id: \.offset) { _, extra in
                                    Text(verbatim: extra)
                                        .font(.caption)
                                        .foregroundStyle(ToolrollTheme.muted)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(ToolrollTheme.hairline, lineWidth: 1)
                )
            }

            if let notice {
                NoticeView(notice: notice, verb: .approve)
            }

            if !isDemoDone {
                TextField("Anything to add?", text: $decisionNote, axis: .vertical)
                    .lineLimit(1...4)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.ink)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 11)
                    .frame(minHeight: 44)
                    .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(ToolrollTheme.controlLine, lineWidth: 1)
                    )
                    .disabled(appState.actionInFlight || !appState.canRunActions)
                    .accessibilityLabel("Anything to add?")
                    .accessibilityHint("Optional note sent with the button you press")

                if appState.isOffline {
                    pausedBar
                } else if needsPasskeySetup {
                    ApprovalsNeedPasskeyCard(appState: appState)
                } else {
                    if let until {
                        UnlockedLine(until: until, appState: appState)
                    }

                    VStack(spacing: 8) {
                        Button {
                            let note = decisionNote
                            Task {
                                if await appState.approveAndBuild(taskId: taskId, terms: terms, note: note) {
                                    decisionNote = ""
                                    actionSuccessCount += 1
                                    await advanceAfterAnswer()
                                }
                            }
                        } label: {
                            approveAndBuildLabel(
                                recommended: decision.recommended == .approve,
                                glyph: until == nil,
                                deliberate: alwaysAsks != nil
                            )
                        }
                        .modifier(PrimaryStyle(deliberate: alwaysAsks != nil))
                        .disabled(appState.actionInFlight || !appState.canRunActions)
                        .accessibilityLabel(decision.recommended == .approve ? "Approve and build, Recommended" : "Approve and build")
                        .accessibilityHint(approveCaption(alwaysAsks: alwaysAsks, unlocked: until != nil))

                        Button {
                            let note = decisionNote
                            Task {
                                if await appState.planDifferently(taskId: taskId, cards: cards, note: note) {
                                    decisionNote = ""
                                    actionSuccessCount += 1
                                    await advanceAfterAnswer()
                                }
                            }
                        } label: {
                            Text("Plan it differently")
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                        }
                        .buttonStyle(OutlineButtonStyle(compact: true))
                        .disabled(appState.actionInFlight || !appState.canRunActions)
                        .accessibilityLabel("Plan it differently")
                        .accessibilityHint("Sends the plan back to the planner with your note")

                        Button {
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
                                    await advanceAfterAnswer()
                                }
                            }
                        } label: {
                            Text("Decline")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(ToolrollTheme.muted)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(appState.actionInFlight || !appState.canRunActions)
                        .accessibilityLabel("Decline")
                        .accessibilityHint("Declines or stops this task")
                    }
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()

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
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(ToolrollTheme.ink)
                Spacer(minLength: 8)
                if let scopeMeta = decision.planScopeLine {
                    Text(verbatim: scopeMeta)
                        .font(.footnote.monospaced())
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

        let finished = (cards.cards ?? []).filter { $0.inChain && ($0.state == .done || $0.state == .skipped) }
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
                        .font(.system(size: 14.5))
                        .lineSpacing(2)
                        .foregroundStyle(ToolrollTheme.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    @ViewBuilder
    private func approveAndBuildLabel(recommended: Bool, glyph: Bool, deliberate: Bool) -> some View {
        if appState.actionInFlight {
            ProgressView().tint(ToolrollTheme.muted)
        } else {
            let pillForeground = deliberate ? appearance.signalText : appearance.onSignal
            let pillFill = deliberate ? appearance.signal.opacity(0.12) : appearance.onSignal.opacity(0.16)
            HStack(spacing: 8) {
                if glyph {
                    Image(systemName: "faceid")
                        .accessibilityHidden(true)
                }
                Text("Approve and build")
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                if recommended {
                    Text("Recommended")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(pillForeground)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(pillFill, in: Capsule())
                }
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
                        .font(.caption.monospaced().weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                        .frame(width: 20, height: 20)
                        .overlay(Circle().strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(step.title)
                            .font(.system(size: 14.5, weight: .medium))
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
                    .font(.system(size: 15))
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
                            .font(.caption.monospaced().weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                            .frame(width: 20, height: 20)
                            .overlay(Circle().strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(step.title)
                                .font(.system(size: 15, weight: .medium))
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
                    Text(verbatim: compactCost(costRow.words))
                        .font(.subheadline.monospaced())
                }
            }
            if let filesRow {
                if costRow != nil { rowDivider }
                DisclosureGroup(isExpanded: $showFiles) {
                    filesList(filesRow)
                } label: {
                    HStack {
                        Text("Files").font(.system(size: 15)).foregroundStyle(ToolrollTheme.muted)
                        Spacer(minLength: 8)
                        Text(filesCountLabel(filesRow))
                            .font(.system(size: 15))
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
                        .font(.system(size: 15))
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
                    Text("Details").font(.system(size: 15)).foregroundStyle(ToolrollTheme.muted)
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
            Text(label).font(.system(size: 15)).foregroundStyle(ToolrollTheme.muted)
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

    private func compactCost(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // "Up to $2.00 · stops after 20 min without progress" reads as "≤ $2.00 · 20m".
        if let dollarRange = trimmed.range(of: #"\$[0-9]+(?:\.[0-9]+)?"#, options: .regularExpression) {
            let price = String(trimmed[dollarRange])
            if let minMatch = trimmed.range(of: #"([0-9]+)\s*min"#, options: .regularExpression) {
                let digits = trimmed[minMatch].filter(\.isNumber)
                if !digits.isEmpty { return "≤ \(price) · \(digits)m" }
            }
            return "≤ \(price)"
        }
        return trimmed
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
        let blockers = cards.review?.accept?.blockers ?? []
        // "All 42 checks passed": with a result run, the evidence section says it (openable once the check's output
        // arrives), so it shows once.
        let passed = blockers.isEmpty ? checksLine(cards) : nil
        if !blockers.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Label(blockers.count == 1 ? "1 problem to know about" : "\(blockers.count) problems to know about", systemImage: "exclamationmark.circle")
                    .font(.subheadline.weight(.semibold))
                ForEach(Array(blockers.enumerated()), id: \.offset) { _, line in
                    markdownText(line).font(.footnote.monospaced())
                }
            }
            .foregroundStyle(ToolrollTheme.dangerInk)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollTheme.dangerSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        } else if let passed, cards.review?.run == nil {
            PassedChecksLabel(text: passed)
        }
        if let changed = whatChanged(cards) {
            VStack(alignment: .leading, spacing: 6) {
                SectionLabel("What changed")
                markdownText(changed.trimmingTrailingPeriod + ".")
                    .font(.system(size: 15))
                    .lineSpacing(3)
                    .foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        }
        if let run = cards.review?.run {
            ResultEvidenceSection(appState: appState, task: taskId, run: run, latestRun: cards.latestRun, passedSummary: passed)
        }
    }

    // MARK: Result and findings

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
                        Text(verbatim: summary).font(.system(size: 15)).lineSpacing(3).foregroundStyle(ToolrollTheme.ink).fixedSize(horizontal: false, vertical: true)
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
            ReplyText(text: showFullReport || !preview.clipped ? body : preview.text, font: .system(size: 15))
            if preview.clipped {
                Button(showFullReport ? "Show less" : "Show full report") {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { showFullReport.toggle() }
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
        Text(verbatim: text).font(.system(size: 15)).lineSpacing(3).foregroundStyle(ToolrollTheme.ink)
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

    /// The findings sent to this task (`task.steps` findings, newest first): severity, where, what, and where it stands.
    @ViewBuilder
    private func findingsSection(_ cards: StepCards) -> some View {
        if let findings = cards.findings, !findings.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                SectionLabel(findings.count == 1 ? "1 finding" : "\(findings.count) findings")
                ForEach(findings, id: \.id) { finding in
                    HStack(alignment: .top, spacing: 10) {
                        if let severity = finding.severity { InkChip(text: severity, outlined: severity != "HIGH") }
                        VStack(alignment: .leading, spacing: 3) {
                            if let file = finding.file {
                                Text(verbatim: finding.line.map { "\(file):\($0)" } ?? file)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .lineLimit(1)
                                    .truncationMode(.head)
                            }
                            Text(verbatim: finding.summary).font(.subheadline).foregroundStyle(ToolrollTheme.ink).fixedSize(horizontal: false, vertical: true)
                            Text(findingStateWord(finding.state)).font(.caption).foregroundStyle(ToolrollTheme.muted)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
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

    /// "All 42 checks passed", from the Checks step the Mac sent.
    private func checksLine(_ cards: StepCards) -> String? {
        let sentence = cards.cards?.first(where: { $0.key == .checks && $0.state == .done })?.sentence
        guard let sentence, sentence.localizedCaseInsensitiveContains("passed") else { return nil }
        return sentence.trimmingTrailingPeriod
    }

    /// The build step's own summary of the result, when it wrote one.
    private func whatChanged(_ cards: StepCards) -> String? {
        guard let build = cards.cards?.last(where: { $0.key == .build && $0.state == .done }), !build.sentence.isEmpty,
              !build.sentence.localizedCaseInsensitiveContains("build finished") else { return nil }
        return build.sentence
    }

    private var subtitleLine: some View {
        Group {
            if let line = headerLine {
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
        if let held = cards.held { notes.append("On hold: \(held.reason)") }
        if let waiting = cards.waiting, let last = waiting.lastFailure { notes.append("Trying again. Last try: \(last)") }
        return notes
    }

    /// The steps after the approval with where each stands (running tasks).
    @ViewBuilder
    private func stepsCard(_ cards: StepCards) -> some View {
        let plan = PlanSteps.after(approvalIn: cards)
        if !plan.isEmpty {
            VStack(spacing: 0) {
                ForEach(Array(plan.enumerated()), id: \.offset) { index, step in
                    let live = step.state == .current || step.mark == .live
                    let done = step.state == .done
                    HStack(spacing: 12) {
                        Group {
                            if live {
                                Circle().fill(ToolrollTheme.info)
                            } else if done {
                                Image(systemName: "checkmark.circle.fill").resizable().foregroundStyle(ToolrollTheme.success)
                            } else {
                                Circle().strokeBorder(ToolrollTheme.controlLine, lineWidth: 1)
                            }
                        }
                        .frame(width: 20, height: 20)
                        .accessibilityHidden(true)
                        Text(step.title)
                            .font(.system(size: 15, weight: live ? .medium : .regular))
                            .foregroundStyle(live || done ? ToolrollTheme.ink : ToolrollTheme.muted)
                        Spacer(minLength: 8)
                        if live {
                            Text("Running").font(.footnote).foregroundStyle(ToolrollTheme.info)
                        } else if !done, index == (plan.firstIndex { $0.state == .current || $0.mark == .live } ?? -2) + 1 {
                            Text("Next").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .accessibilityElement(children: .combine)
                    if index < plan.count - 1 { rowDivider }
                }
            }
            .card()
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
                        .font(.footnote.monospaced())
                        .foregroundStyle(ToolrollTheme.muted)
                }
                .padding(.horizontal, 2)

                VStack(spacing: 0) {
                    ForEach(Array(value.files.enumerated()), id: \.element.file) { index, entry in
                        NavigationLink(value: Route.diff(DiffRoute(
                            task: taskId, run: run, file: entry.file, path: entry.path,
                            additions: entry.additions, deletions: entry.deletions
                        ))) {
                            FileRow(entry: entry, protectedPaths: steps.value?.passkey?.protectedPaths ?? [])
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
        let finished = (cards.cards ?? []).filter { $0.inChain && ($0.state == .done || $0.state == .skipped) }
        DisclosureGroup(isExpanded: $showHistory) {
            VStack(alignment: .leading, spacing: 0) {
                Divider().overlay(ToolrollTheme.hairline).padding(.bottom, 12)
                ForEach(Array(finished.enumerated()), id: \.offset) { index, card in
                    historyRow(card, isLast: index == finished.count - 1)
                }
                detailsBlock(cards)
            }
            .padding(.top, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            Text(finished.isEmpty ? "Details" : "History · \(finished.count) finished")
                .font(.footnote.weight(.medium))
                .foregroundStyle(ToolrollTheme.ink)
        }
        .tint(ToolrollTheme.muted)
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
        .card()
    }

    private func historyRow(_ card: StepCard, isLast: Bool) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(spacing: 0) {
                Circle()
                    .fill(tone(card.mark).hue)
                    .frame(width: 7, height: 7)
                    .padding(.top, 4)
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
                                .font(.caption2.monospaced())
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
                        .font(.caption2.monospaced())
                        .foregroundStyle(ToolrollTheme.subtle)
                }
            }
            .padding(.bottom, isLast ? 4 : 12)
        }
        .accessibilityElement(children: .combine)
    }

    private func stepFacts(_ card: StepCard) -> String {
        var parts: [String] = []
        if let agent = card.agent { parts.append(ModelName.display(provider: agent.provider, model: agent.model)) }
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

    private func fact(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).font(.caption).foregroundStyle(ToolrollTheme.muted)
            Spacer()
            Text(value)
                .font(.caption.monospaced())
                .foregroundStyle(ToolrollTheme.ink)
                .textSelection(.enabled)
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: Dock

    @ViewBuilder
    private func dock(proxy: ScrollViewProxy) -> some View {
        if hasDecisionCard, next == .approvePlan {
            EmptyView()
        } else if next != .none || notice != nil || finishOffer != nil {
            VStack(spacing: 10) {
                if let notice { NoticeView(notice: notice, verb: next == .reviewChanges ? .accept : .approve) }
                switch next {
                case .approvePlan:
                    if isRelease { releaseDock } else { approveDock }
                case .answerQuestion:
                    if let question = activeQuestion {
                        questionDock(question)
                    } else {
                        handoffBar("Answer on your Mac")
                    }
                case .answerOnMac:
                    handoffBar("Answer on your Mac")
                case .unblockTask:
                    if let cards = steps.value {
                        unblockDock(cards)
                    } else {
                        handoffBar("Unblock on your Mac")
                    }
                case .unblockOnMac:
                    handoffBar("Unblock on your Mac")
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
                        HStack(spacing: 10) {
                            LivePulseBars(color: ToolrollTheme.info, height: 11)
                            Text("Watch live output")
                        }
                    }
                    .buttonStyle(OutlineButtonStyle())
                case .none:
                    if let finishOffer { finishDock(finishOffer) }
                }
            }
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

    /// Unlocked, eligible, and not overridden by "Always ask": the tap won't prompt.
    private func unlockedUntil(alwaysAsks: AlwaysAsksReason?) -> Date? {
        guard alwaysAsks == nil, !appState.isOffline else { return nil }
        return appState.approvalsUnlockedUntil(now: Date())
    }

    // MARK: Question & Unblock (Wave 2)

    @ViewBuilder
    private func questionContent(_ question: StepQuestion) -> some View {
        let currentSelection = selectedOptionId ?? question.options.first(where: \.recommended)?.id ?? question.options.first?.id

        if !question.recap.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                SectionLabel("Context")
                markdownText(question.recap)
                    .font(.system(size: 14.5))
                    .lineSpacing(3)
                    .foregroundStyle(ToolrollTheme.body)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        }

        VStack(alignment: .leading, spacing: 10) {
            SectionLabel("Question")
            Text(verbatim: question.text)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)

            VStack(spacing: 8) {
                ForEach(question.options, id: \.id) { (option: StepQuestion.Option) in
                    let isSelected = currentSelection == option.id
                    Button {
                        selectedOptionId = option.id
                    } label: {
                        HStack(alignment: .top, spacing: 12) {
                            Image(systemName: isSelected ? "largecircle.fill.circle" : "circle")
                                .font(.system(size: 18))
                                .foregroundStyle(isSelected ? ToolrollTheme.ink : ToolrollTheme.muted)
                                .padding(.top, 1)
                                .accessibilityHidden(true)

                            VStack(alignment: .leading, spacing: 4) {
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text(verbatim: option.label)
                                        .font(.system(size: 15, weight: .semibold))
                                        .foregroundStyle(ToolrollTheme.ink)
                                        .multilineTextAlignment(.leading)
                                    if option.recommended {
                                        Text("Recommended")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(ToolrollTheme.ink)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(ToolrollTheme.ink.opacity(0.09), in: Capsule())
                                    }
                                }
                                if !option.consequence.isEmpty {
                                    Text(verbatim: option.consequence)
                                        .font(.footnote)
                                        .foregroundStyle(ToolrollTheme.muted)
                                        .multilineTextAlignment(.leading)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                if !option.reversible {
                                    Label("Can't be undone", systemImage: "exclamationmark.circle")
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(ToolrollTheme.dangerInk)
                                        .padding(.top, 2)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(isSelected ? ToolrollTheme.ink : ToolrollTheme.hairline, lineWidth: isSelected ? 1.5 : 1)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                SectionLabel("Optional note")
                TextField("Add context for the agent…", text: $answerNote, axis: .vertical)
                    .lineLimit(2...5)
                    .font(.subheadline)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
            }
            .padding(.top, 4)
        }
    }

    @ViewBuilder
    private func questionDock(_ question: StepQuestion) -> some View {
        let chosenId = selectedOptionId ?? question.options.first(where: \.recommended)?.id ?? question.options.first?.id
        let chosen = question.options.first(where: { $0.id == chosenId })
        if isDemoDone {
            EmptyView()
        } else if appState.isOffline {
            pausedBar
        } else if let chosen {
            Button {
                if !chosen.reversible {
                    confirmIrreversibleOption = chosen
                } else {
                    Task {
                        if await appState.answerDecision(taskId: taskId, decisionId: question.id, choice: chosen.id, label: chosen.label, note: answerNote, confirm: false) {
                            answerNote = ""
                            selectedOptionId = nil
                            actionSuccessCount += 1
                        }
                    }
                }
            } label: {
                if appState.actionInFlight {
                    ProgressView().tint(ToolrollTheme.muted)
                } else {
                    Text(chosen.reversible ? "Send answer" : "Confirm irreversible answer")
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
            }
            .modifier(PrimaryStyle(deliberate: !chosen.reversible))
            .disabled(appState.actionInFlight || !appState.canRunActions)
            caption(chosen.reversible ? "The agent resumes with your choice." : "Can't be undone · asks you to confirm before sending.")
        }
    }

    /// After an answer went through, on to the next task waiting on the person (as putting one aside does), or back to
    /// Work when none waits. A failure never gets here: the card stays, with its note.
    private func advanceAfterAnswer() async {
        let nextId = await appState.nextWaiting(after: taskId)
        var transaction = Transaction(animation: reduceMotion ? nil : .easeOut(duration: 0.2))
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
        } else if let stopped = cards.stopped {
            // A stopped attempt: Resume lifts exactly that stop (Gate 2 `task.resume`), with the passkey or inside the
            // unlocked approvals window (ApprovalIntent.resume.alwaysLive is false).
            if needsPasskeySetup {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                let until = unlockedUntil(alwaysAsks: nil)
                if let until { UnlockedLine(until: until, appState: appState) }
                Button {
                    Task {
                        if await appState.perform(.resume(task: taskId, runId: stopped.run)) { actionSuccessCount += 1 }
                    }
                } label: {
                    actionLabel(until == nil ? "Resume with passkey" : "Resume", glyph: until == nil)
                }
                .modifier(PrimaryStyle(deliberate: false))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                caption("Picks up where the stopped attempt left off.")
            }
        } else if let held = cards.held {
            Button {
                Task {
                    if await appState.unholdTask(taskId: taskId, holdId: held.id) { actionSuccessCount += 1 }
                }
            } label: {
                if appState.actionInFlight { ProgressView().tint(ToolrollTheme.muted) }
                else { Text("Release hold") }
            }
            .buttonStyle(SignalButtonStyle())
            .disabled(appState.actionInFlight || !appState.canRunActions)
            caption("Lifts the hold so this task can return to the queue.")
        } else if let stopped = cards.planStopped {
            Button {
                Task {
                    if await appState.planTaskAgain(taskId: taskId, incident: stopped.incident) { actionSuccessCount += 1 }
                }
            } label: {
                if appState.actionInFlight { ProgressView().tint(ToolrollTheme.muted) }
                else { Text("Plan again") }
            }
            .buttonStyle(SignalButtonStyle())
            .disabled(appState.actionInFlight || !appState.canRunActions)
            caption("Clears the planner stop and tries planning again.")
        } else if cards.retry != nil || cards.failure != nil {
            HStack(spacing: 10) {
                Button("With note") { showRetryNoteSheet = true }
                    .buttonStyle(OutlineButtonStyle())
                    .frame(maxWidth: 132)
                    .disabled(appState.actionInFlight || !appState.canRunActions)
                Button {
                    Task {
                        if await appState.requeueTask(taskId: taskId, run: cards.retry?.run, digest: cards.retry?.digest, note: nil) {
                            actionSuccessCount += 1
                        }
                    }
                } label: {
                    if appState.actionInFlight { ProgressView().tint(ToolrollTheme.muted) }
                    else { Text("Retry build") }
                }
                .buttonStyle(SignalButtonStyle())
                .disabled(appState.actionInFlight || !appState.canRunActions)
            }
            .fixedSize(horizontal: false, vertical: true)
            caption("Queues another attempt under the same approved plan.")
        } else {
            handoffBar("Unblock on your Mac")
        }
    }

    // MARK: Release

    /// The release card as the Mac's sheet shows it: commit, pull request, CI, what approving does (visible before the
    /// passkey), and the changes on demand. Without `release.v1` the dock says to approve it on the Mac.
    @ViewBuilder
    private var releaseContent: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let card = releaseCard {
                VStack(alignment: .leading, spacing: 12) {
                    Text(verbatim: "Commit \(card.shortCommit) · PR #\(card.pr)")
                        .font(.footnote.monospaced().weight(.medium))
                        .foregroundStyle(ToolrollTheme.muted)
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: card.ci.state == "passed" ? "checkmark.circle" : card.ci.state == "failed" ? "xmark.circle" : "clock")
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
                            .font(.system(size: 14.5))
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
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(ToolrollTheme.ink)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .tint(ToolrollTheme.muted)
                .padding(.horizontal, 16)
                .padding(.vertical, 4)
                .card()
            } else if appState.supportsReleaseApproval, !appState.releaseCardsUnavailable.contains(taskId) {
                HStack { Spacer(); ProgressView(); Spacer() }
                    .padding(.vertical, 24)
            }
        }
        .task(id: "\(taskId)#\(appState.refreshTick)#release") { await appState.loadReleaseCard(taskId) }
    }

    @ViewBuilder
    private var releaseDock: some View {
        if let card = releaseCard, appState.supportsReleaseApproval, card.canApprove {
            if appState.isOffline {
                pausedBar
            } else if needsPasskeySetup {
                ApprovalsNeedPasskeyCard(appState: appState)
            } else {
                Button {
                    Task { if await appState.approveRelease(card) { actionSuccessCount += 1 } }
                } label: {
                    actionLabel(ReleaseApprovalCopy.action, glyph: true)
                }
                .modifier(PrimaryStyle(deliberate: true))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                caption(AlwaysAsksReason.release.caption)
            }
        } else if !appState.supportsReleaseApproval || (releaseCard == nil && appState.releaseCardsUnavailable.contains(taskId)) {
            handoffBar(ReleaseApprovalCopy.onMac)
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
                if let until { UnlockedLine(until: until, appState: appState) }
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
                .modifier(PrimaryStyle(deliberate: alwaysAsks != nil))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                if notice?.kind != .changed {
                    caption(approveCaption(alwaysAsks: alwaysAsks, unlocked: until != nil))
                }
            }
        } else {
            handoffBar("Approve on your Mac")
        }
    }

    private func approveCaption(alwaysAsks: AlwaysAsksReason?, unlocked: Bool) -> String {
        if let alwaysAsks { return alwaysAsks.caption }
        if unlocked { return "No passkey prompt while approvals are unlocked." }
        if case .viewingOnly(let reason) = appState.approvalsAccess, reason == .macAsksEveryTime || reason == .alwaysAsk {
            return AppLockPolicy.viewingOnlyMessage(reason)
        }
        return "\(DeviceUnlockName.current) confirms it's you. The build starts right after."
    }

    @ViewBuilder
    private func reviewDock(proxy: ScrollViewProxy) -> some View {
        let alwaysAsks = steps.value?.acceptAlwaysAsks
        let until = unlockedUntil(alwaysAsks: alwaysAsks)
        if !isDemoDone, steps.value?.review != nil, !appState.isOffline, !needsPasskeySetup, let until {
            UnlockedLine(until: until, appState: appState)
        }
        // No passkey yet: say how to finish instead of an Accept that would fail.
        let setupFirst = !isDemoDone && steps.value?.review != nil && !appState.isOffline && needsPasskeySetup
        if setupFirst { ApprovalsNeedPasskeyCard(appState: appState) }
        HStack(spacing: 10) {
            Group {
                if let first = firstFileRoute {
                    NavigationLink(value: Route.diff(first)) { Text("Review diff") }
                        .buttonStyle(OutlineButtonStyle())
                } else {
                    Button("Review diff") { jumpToChanges(proxy) }
                        .buttonStyle(OutlineButtonStyle())
                        .disabled(diff.value?.files.isEmpty ?? true)
                }
            }
            .frame(maxWidth: isDemoDone || steps.value?.review == nil || setupFirst ? .infinity : 150)
            if isDemoDone || setupFirst {
                EmptyView()
            } else if let review = steps.value?.review {
                if appState.isOffline {
                    pausedBar
                } else {
                    Button {
                        if alwaysAsks == .exception {
                            exceptionTarget = ExceptionTarget(pin: PinnedResult(review))
                        } else {
                            Task {
                                let intent = ApprovalIntent.accept(task: taskId, runId: review.run, receiptDigest: review.receipt, note: nil, publish: false)
                                if await appState.perform(intent) { actionSuccessCount += 1 }
                            }
                        }
                    } label: {
                        actionLabel(alwaysAsks != nil ? "Accept with passkey" : "Accept result", glyph: until == nil)
                    }
                    .modifier(PrimaryStyle(deliberate: alwaysAsks != nil))
                    .disabled(appState.actionInFlight || !appState.canRunActions)
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        // Send back is always one tap away while a result waits, even when its diff has no files (a note alone goes).
        if canSendBack, let review = steps.value?.review {
            Button {
                sendBackTarget = SendBackTarget(run: review.run, source: review.source)
            } label: {
                Text("Send back").lineLimit(1)
            }
            .buttonStyle(OutlineButtonStyle(compact: true))
            .disabled(appState.actionInFlight || !appState.canRunActions)
            .accessibilityHint("Sends this result back with your note, as one revision")
        }
        if !isDemoDone, !appState.isOffline, !setupFirst, case .act(let label, let request, _, _)? = finishOffer, case .openPullRequest = request {
            Button { finishItem = FinishSheetItem(request: request) } label: { Text(label).lineLimit(1).minimumScaleFactor(0.85) }
                .buttonStyle(OutlineButtonStyle(compact: true))
                .disabled(appState.actionInFlight || !appState.canRunActions)
        }
        if !isDemoDone, steps.value?.review != nil, !appState.isOffline, !setupFirst {
            caption(alwaysAsks?.caption ?? "Marks the task Complete. Nothing is published or deployed.")
        }
    }

    /// Send back goes to a Mac that takes it (work.v1), never offline; the demo refuses it in plain words when sent.
    private var canSendBack: Bool {
        !isDemoDone && !appState.isOffline && (appState.isDemoMode || appState.macFeatures?.contains(WorkFeature.flag) == true)
    }

    /// Sends the review's comments and note back for the result pinned at the tap (the same `task.revise` the diff
    /// screen sends), then opens the revision.
    private func sendBack(_ target: SendBackTarget) async {
        let review = DiffReviews.shared.review(task: taskId, run: target.run, app: appState)
        guard let result = await review.sendBack(source: target.source, app: appState) else { return }
        sendBackTarget = nil
        actionSuccessCount += 1
        await appState.loadTask(taskId, quiet: true)
        if result.task != taskId { replaceTaskRoute(result.task) }
    }

    /// The finishing step: its act opens the confirmation sheet (always a live passkey); offline it pauses.
    @ViewBuilder
    private func finishDock(_ offer: FinishOffer) -> some View {
        if offer.isAct, appState.isOffline {
            pausedBar
        } else if offer.isAct, needsPasskeySetup {
            ApprovalsNeedPasskeyCard(appState: appState)
        } else {
            FinishDock(offer: offer, enabled: !appState.actionInFlight && appState.canRunActions, hasHandoff: handoffURL != nil,
                       onAct: { finishItem = FinishSheetItem(request: $0) }, onOpenOnMac: { showOpenOnMac = true })
        }
    }

    private var needsPasskeySetup: Bool {
        !appState.isDemoMode && appState.passkeyStatus?.registered == false
    }

    @ViewBuilder
    private func actionLabel(_ text: String, glyph: Bool) -> some View {
        if appState.actionInFlight {
            ProgressView().tint(ToolrollTheme.muted)
        } else if glyph {
            Label(text, systemImage: "faceid").lineLimit(1).minimumScaleFactor(0.85)
        } else {
            Text(text).lineLimit(1).minimumScaleFactor(0.85)
        }
    }

    private func caption(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 12.5))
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

    private func handoffBar(_ label: String) -> some View {
        Group {
            if handoffURL != nil {
                Button { showOpenOnMac = true } label: { Label(label, systemImage: "arrow.up.right") }
                    .buttonStyle(SignalButtonStyle())
            } else {
                HStack(spacing: 8) {
                    Image(systemName: "laptopcomputer").font(.footnote).accessibilityHidden(true)
                    Text(label).font(.subheadline.weight(.semibold))
                }
                .foregroundStyle(ToolrollTheme.ink)
                .frame(maxWidth: .infinity, minHeight: 52)
                .card(radius: 12)
                .accessibilityElement(children: .combine)
            }
        }
    }

    private var firstFileRoute: DiffRoute? {
        guard let value = diff.value, let run = value.run,
              let entry = value.files.first(where: { !$0.binary }) else { return nil }
        return DiffRoute(task: taskId, run: run, file: entry.file, path: entry.path,
                         additions: entry.additions, deletions: entry.deletions)
    }

    private func jumpToChanges(_ proxy: ScrollViewProxy) {
        withAnimation(.snappy) { proxy.scrollTo("changes", anchor: .top) }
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

    private func tone(_ mark: StepMark) -> StateTone {
        switch mark {
        case .done: return .done
        case .needs: return .needs
        case .live: return .live
        case .stuck: return .failed
        default: return .neutral
        }
    }

    private func projectName(_ path: String) -> String {
        (path as NSString).lastPathComponent
    }
}

/// Ink fill for routine acts; an ink outline for acts that always ask for the passkey.
private struct PrimaryStyle: ViewModifier {
    let deliberate: Bool

    func body(content: Content) -> some View {
        if deliberate {
            content.buttonStyle(DeliberateButtonStyle())
        } else {
            content.buttonStyle(SignalButtonStyle())
        }
    }
}

/// "Approvals unlocked until 10:58 · Lock now", right where the tap happens.
private struct UnlockedLine: View {
    let until: Date
    let appState: CompanionAppState

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "lock.open").font(.footnote).accessibilityHidden(true)
            (Text("Approvals unlocked until ") + Text(until.formatted(date: .omitted, time: .shortened)).font(.footnote.monospaced()))
                .font(.footnote)
            Spacer(minLength: 8)
            Button("Lock now") { Task { await appState.lockPasskeyApprovals() } }
                .buttonStyle(PillButtonStyle())
                .disabled(appState.actionInFlight)
        }
        .foregroundStyle(ToolrollTheme.body)
        .padding(.horizontal, 2)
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
                    .font(.system(size: 15, weight: .semibold))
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
        var list = AttributedString(paths.prefix(3).joined(separator: ", "))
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

    var body: some View {
        switch notice.kind {
        case .confirmed:
            HStack(spacing: 10) {
                Image(systemName: "checkmark.circle").accessibilityHidden(true)
                Text(notice.text).font(.subheadline.weight(.medium))
                Spacer(minLength: 8)
                if let at = notice.at {
                    Text(at.formatted(date: .omitted, time: .shortened)).font(.caption.monospaced()).opacity(0.85)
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
        case .failed: return verb == .approve ? "Not approved" : "Not accepted"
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
                    .font(.caption.monospaced())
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
                                    .font(.system(size: 15, weight: .semibold))
                                ForEach(Array(blockers.enumerated()), id: \.offset) { _, line in
                                    markdownText(line).font(.footnote.monospaced())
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
                        row("Result", Text("run \(pin.run) · \(String(pin.receipt.prefix(7)))").font(.footnote.monospaced().weight(.medium)))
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
                            .font(.system(size: 12.5))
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
                    .buttonStyle(DeliberateButtonStyle())
                    .disabled(trimmed.isEmpty || inFlight)
                    Text(trimmed.isEmpty
                         ? "Write why it's OK to accept first. Always asks for your passkey."
                         : "Always asks for your passkey · exception. If the result changes, this sheet closes.")
                        .font(.system(size: 12.5))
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

private struct RetryWithNoteSheet: View {
    let title: String
    let suggestion: String?
    let inFlight: Bool
    let onSubmit: (String) -> Void
    @State private var note = ""
    @Environment(\.dismiss) private var dismiss

    private var trimmed: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let suggestion, !suggestion.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            SectionLabel("Suggestion")
                            Text(verbatim: suggestion)
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.body)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .card()
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Note for the next attempt")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.ink)
                        TextField("For example: run npm ci first, or skip the flaky webkit check.", text: $note, axis: .vertical)
                            .lineLimit(4...8)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
                        Text("Queued with the retry as steering guidance for the builder.")
                            .font(.caption)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 12)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .safeAreaInset(edge: .bottom) {
                Button("Retry with note") { onSubmit(trimmed) }
                    .buttonStyle(SignalButtonStyle())
                    .disabled(trimmed.isEmpty || inFlight)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 12)
                    .background(ToolrollTheme.paper)
            }
            .navigationTitle("Retry build")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct FileRow: View {
    let entry: ResultDiffEntry
    var protectedPaths: [String] = []
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text((entry.path as NSString).lastPathComponent)
                    .font(.system(size: 15, weight: .medium))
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
                Text("binary").font(.caption.monospaced()).foregroundStyle(ToolrollTheme.muted)
            } else {
                HStack(spacing: 5) {
                    Text("+\(entry.additions)").foregroundStyle(ToolrollTheme.success)
                    Text("−\(entry.deletions)").foregroundStyle(ToolrollTheme.danger)
                }
                .font(.footnote.monospaced().weight(.medium))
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

    private var isProtected: Bool { protectedPaths.contains(entry.path) }
}

/// 4-row compact risk chart (Reach, Undo, Checks, Secrets). Low, medium and high differ in both bar length and lightness.
private struct DecisionRiskChart: View {
    let risk: ApprovalDecision.Risk

    private static let trackWidth: CGFloat = 38
    private static let barHeight: CGFloat = 6

    private var rows: [(title: String, level: DecisionRiskLevel)] {
        [
            ("Reach", risk.reach),
            ("Undo", risk.undo),
            ("Checks", risk.proof),
            ("Secrets", risk.secrets),
        ]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(rows, id: \.title) { row in
                HStack(spacing: 8) {
                    Text(row.title)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(ToolrollTheme.riskTrack)
                            .frame(width: Self.trackWidth, height: Self.barHeight)
                        Capsule()
                            .fill(fillColor(for: row.level))
                            .frame(width: max(6, Self.trackWidth * CGFloat(row.level.barFraction)), height: Self.barHeight)
                    }
                    .accessibilityHidden(true)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(row.title) risk: \(row.level.spokenWord)")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(minWidth: 108)
        .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(ToolrollTheme.hairline, lineWidth: 1)
        )
    }

    private func fillColor(for level: DecisionRiskLevel) -> Color {
        switch level {
        case .low: return ToolrollTheme.riskLow
        case .medium, .other: return ToolrollTheme.riskMedium
        case .high: return ToolrollTheme.riskHigh
        }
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

/// Screenshots read in this app session, by pairing, result and screenshot (a few at a time; cleared with the Mac).
@MainActor
final class ResultImages {
    static let shared = ResultImages()
    private var images: [String: UIImage] = [:]
    private var order: [String] = []

    static func key(scope: String?, task: String, run: Int, artifact: Int) -> String { "\(scope ?? "-")\u{0}\(task)#\(run)#\(artifact)" }

    func image(_ key: String) -> UIImage? { images[key] }

    func keep(_ image: UIImage, for key: String) {
        if images[key] == nil { order.append(key) }
        images[key] = image
        while order.count > 16 { images[order.removeFirst()] = nil }
    }

    func clear() {
        images.removeAll()
        order.removeAll()
    }
}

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

    @State private var evidence: TaskResultEvidence?
    @State private var viewing: ResultScreenshot?

    private var scope: String? { appState.chatScope }

    var body: some View {
        Group {
            let shots = evidence?.screenshots ?? []
            if ResultEvidenceDisplay.showsChecks(evidence) || passedSummary != nil || !shots.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    if let checks = evidence?.checks {
                        ResultCheckDisclosure(checks: checks, title: ResultEvidenceDisplay.checksTitle(checks, passedSummary: passedSummary))
                    } else if let passedSummary {
                        PassedChecksLabel(text: passedSummary)
                    }
                    if !shots.isEmpty {
                        screenshots(shots)
                    }
                }
            }
        }
        .task(id: ResultEvidenceDisplay.loadKey(scope: scope, task: task, run: run, latestRun: latestRun, supported: appState.supportsResultEvidence)) {
            // Another result: nothing of the last one's stays on screen while this one loads.
            evidence = nil
            viewing = nil
            guard appState.supportsResultEvidence else { return }
            // A failed read shows nothing extra: the result's own review stays as it is.
            evidence = try? await appState.resultEvidence(task: task, run: run, scope: scope)
        }
        .fullScreenCover(item: $viewing) { shot in
            if let shown = evidence?.run {
                ResultScreenshotViewer(appState: appState, task: task, run: shown, scope: scope, shots: evidence?.screenshots ?? [shot], start: shot)
            }
        }
    }

    private func screenshots(_ shots: [ResultScreenshot]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel("Screenshots")
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 10) {
                    ForEach(shots) { shot in
                        Button { viewing = shot } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                ResultShotImage(appState: appState, task: task, run: evidence?.run ?? run ?? 0, scope: scope, shot: shot, fit: .fill)
                                    .frame(width: 132, height: 200)
                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.hairline, lineWidth: 1))
                                Text(verbatim: shot.caption)
                                    .font(.caption)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                                    .frame(width: 132, alignment: .leading)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("Screenshot: \(shot.caption)")
                        .accessibilityHint("Opens it full screen")
                        .accessibilityAddTraits(.isImage)
                    }
                }
            }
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

    @State private var image: UIImage?
    @State private var failed = false
    @State private var attempt = 0

    private var key: String { ResultImages.key(scope: scope, task: task, run: run, artifact: shot.artifact) }

    var body: some View {
        ZStack {
            ToolrollTheme.raised
            if let image = image ?? ResultImages.shared.image(key) {
                Image(uiImage: image).resizable().aspectRatio(contentMode: fit)
            } else if failed {
                Button { failed = false; attempt += 1 } label: {
                    Label("Try again", systemImage: "arrow.clockwise").font(.caption)
                }
                .foregroundStyle(ToolrollTheme.muted)
                .accessibilityLabel("Couldn't load this screenshot. Try again")
            } else {
                ProgressView()
            }
        }
        .task(id: "\(key)#\(attempt)") {
            guard image == nil else { return }
            if let kept = ResultImages.shared.image(key) { image = kept; return }
            do {
                let data = try await appState.resultImage(task: task, run: run, artifact: shot.artifact, scope: scope)
                guard let decoded = UIImage(data: data) else { failed = true; return }
                ResultImages.shared.keep(decoded, for: key)
                image = decoded
            } catch {
                if !(error is CancellationError) { failed = true }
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
                            ResultShotImage(appState: appState, task: task, run: run, scope: scope, shot: shot)
                        }
                        Text(verbatim: shot.caption)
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
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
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
        Label(text, systemImage: "checkmark.circle")
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(ToolrollTheme.success)
    }
}

/// The check's output, collapsed to one line that says how it went; open, its command and the lines up to the one it
/// failed on (the whole log is on the Mac).
struct ResultCheckDisclosure: View {
    let checks: ResultCheckOutput
    /// Its one line ("Check failed · exit 1", or the review's "All 42 checks passed").
    var title: String?
    @State private var open = false

    var body: some View {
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
                        .font(.footnote.monospaced())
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
                                    Text(verbatim: line.text.isEmpty ? " " : line.text)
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
                    .accessibilityLabel(checks.lines.map(\.text).joined(separator: "\n"))
                }
            }
            .padding(.top, 10)
        } label: {
            Label(title ?? checks.label, systemImage: checks.failed ? "xmark.circle" : checks.status == "passed" ? "checkmark.circle" : "circle.dashed")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(checks.failed ? ToolrollTheme.dangerInk : checks.status == "passed" ? ToolrollTheme.success : ToolrollTheme.ink)
        }
        .tint(ToolrollTheme.muted)
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
        .accessibilityHint("Shows the check's output")
    }
}
