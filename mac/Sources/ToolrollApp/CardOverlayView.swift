import enum ToolrollShared.SendSetup
import AppKit
import SwiftUI
import ToolrollCore
import enum ToolrollShared.ChatReplyWords
import struct ToolrollShared.FeedbackNote
import ToolrollSharedUI
import UniformTypeIdentifiers

struct FlowChipStrip: View {
    let tools: [LiveLeadToolCall]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(tools) { tool in
                    StatusChip(tone: tone(for: tool.state), label: tool.label)
                }
            }
        }
    }

    private func tone(for state: String) -> TaskStatusTone {
        switch state {
        case "running": .running
        case "succeeded": .finished
        case "failed": .failed
        default: .unknown
        }
    }
}

private struct OverlayIrreversibleConfirmation: Identifiable {
    let id = UUID()
    let rowId: String
    let questionId: Int
    let option: QuestionOption
}

struct CardOverlayView: View {
    private enum OverlayFocus {
        case card
        case composer
    }

    @Bindable var store: WorkbenchStore
    @Bindable var controller: CardOverlayController
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    @FocusState private var focusedArea: OverlayFocus?
    @State private var isDropTargeted: Bool = false
    @State private var showSendBackField: Bool = false
    @State private var notes: [String: String] = [:]
    @State private var editingReview: TaskReview?
    @State private var actionStatus: String? = nil
    @State private var actionBusy: Bool = false
    @State private var leadMemory = LeadThreadMemory()
    @State private var sentMessageBaselineId: Int = 0
    @State private var sentInThisOpening: Bool = false
    @State private var deferredIds: [String] = []
    @State private var explicitProject: String? = nil
    @State private var attachCardContext: Bool = true
    @GestureState private var dragOffsetX: CGFloat = 0
    @State private var transitionForward: Bool = true
    @State private var showRequestDetails: Bool = false
    @State private var confirmIrreversible: OverlayIrreversibleConfirmation? = nil
    @State private var stepUpPrompt: PasswordRequest<AgentRequest>? = nil

    private var stack: [CardOverlayItem] {
        CardOverlayTargetPicker.buildStack(
            agentRequests: store.pendingAgentRequests,
            rows: store.workRowsResponse.rows,
            lastNotifiedTaskId: store.lastNotifiedTaskId,
            deferredIds: deferredIds,
            projectFilter: nil
        )
    }

    private var currentIndex: Int {
        CardOverlayTargetPicker.resolvedIndex(currentId: controller.currentItemId, in: stack)
    }

    private var activeItem: CardOverlayItem? {
        guard !stack.isEmpty, currentIndex < stack.count else { return nil }
        return stack[currentIndex]
    }

    private var recentRoundMessages: [LeadMessage] {
        guard sentInThisOpening else { return [] }
        let joined = LeadTranscriptLayout.joinedMessageIDs(messages: store.leadChat.messages, live: store.liveLeadTurn)
        return Array(store.leadChat.messages.filter {
            $0.id > sentMessageBaselineId && !($0.isOperator && joined.contains($0.id))
        }.suffix(2))
    }

    private var cardTransition: AnyTransition {
        if deckAnimation == nil { return .identity }
        return .asymmetric(
            insertion: .opacity.combined(with: .move(edge: transitionForward ? .trailing : .leading)),
            removal: .opacity.combined(with: .move(edge: transitionForward ? .leading : .trailing))
        )
    }

    private var floatingShadowColor: Color {
        Color.black.opacity(colorScheme == .dark ? 0.40 : 0.12)
    }

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 0)

            VStack(alignment: .trailing, spacing: 10) {
                topBar

                if let item = activeItem {
                    cardDeck(for: item)

                    if stack.count > 1 {
                        pagerBar
                    }
                }

                leadComposerSurface
            }
            .frame(maxWidth: .infinity, alignment: .trailing)

            Spacer(minLength: 0)
        }
        .padding(.vertical, 12)
        .padding(.horizontal, 6)
        .background(Color.clear)
        .onAppear {
            syncOpeningState()
            controller.onCycleCard = { delta in
                cycleCard(by: delta)
            }
            controller.onDeferCard = {
                deferActiveCard()
            }
        }
        .onChange(of: controller.openSessionId) { _, _ in
            syncOpeningState()
        }
        .onChange(of: store.accountMark) {
            syncOpeningState()
            notes.removeAll()
            editingReview = nil
            explicitProject = nil
            actionBusy = false
            confirmIrreversible = nil
            stepUpPrompt = nil
        }
        .onChange(of: stack.map(\.id)) { _, ids in
            if let current = controller.currentItemId, !ids.contains(current) {
                transitionForward = true
                controller.currentItemId = ids.first
                showSendBackField = false
                attachCardContext = true
                showRequestDetails = false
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
                    submitQuestionAnswer(rowId: pending.rowId, questionId: pending.questionId, optionId: pending.option.id)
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
        .sheet(item: store.whileCurrent($stepUpPrompt)) { prompt in
            StepUpConfirmationSheet(
                store: store,
                pressed: prompt.pressed,
                title: plainRequestTitle(prompt.subject),
                message: prompt.message,
                confirmLabel: "Allow",
                onTouchID: store.isTouchIDEnabled ? {
                    guard let pw = await store.unlockPasswordWithTouchID(reason: plainRequestTitle(prompt.subject)) else {
                        return "Cancelled."
                    }
                    return await store.readAndApproveAgentRequest(prompt.subject, typedPassword: pw, on: prompt.pressed).problem
                } : nil,
                onSubmitPassword: { pw in
                    await store.readAndApproveAgentRequest(prompt.subject, typedPassword: pw, on: prompt.pressed).problem
                }
            )
        }
    }

    private var deckAnimation: Animation? {
        reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion
            ? nil : .spring(response: DesignTokens.motionPage, dampingFraction: 1)
    }

    private func syncOpeningState() {
        sentMessageBaselineId = store.leadChat.messages.last?.id ?? 0
        sentInThisOpening = false
        showSendBackField = false
        actionStatus = nil
        deferredIds = []
        attachCardContext = true
        controller.currentItemId = stack.first?.id
        let target: OverlayFocus = stack.isEmpty ? .composer : .card
        Task { @MainActor in
            focusedArea = target
        }
    }

    private func cycleCard(by delta: Int) {
        guard stack.count > 1 else { return }
        transitionForward = delta >= 0
        let next = (currentIndex + delta + stack.count) % stack.count
        withAnimation(deckAnimation) {
            controller.currentItemId = stack[next].id
        }
        showSendBackField = false
        actionStatus = nil
        attachCardContext = true
    }

    private func jumpToCard(id: String) {
        guard let targetIdx = stack.firstIndex(where: { $0.id == id }), targetIdx != currentIndex else { return }
        transitionForward = targetIdx > currentIndex
        withAnimation(deckAnimation) {
            controller.currentItemId = id
        }
        showSendBackField = false
        actionStatus = nil
        attachCardContext = true
    }

    private func deferActiveCard() {
        guard stack.count > 1, let item = activeItem else { return }
        transitionForward = true
        var nextDeferred = deferredIds.filter { $0 != item.id }
        nextDeferred.append(item.id)
        let nextStack = CardOverlayTargetPicker.buildStack(
            agentRequests: store.pendingAgentRequests,
            rows: store.workRowsResponse.rows,
            lastNotifiedTaskId: store.lastNotifiedTaskId,
            deferredIds: nextDeferred,
            projectFilter: nil
        )
        withAnimation(deckAnimation) {
            deferredIds = nextDeferred
            controller.currentItemId = nextStack.first?.id
        }
        showSendBackField = false
        actionStatus = nil
        attachCardContext = true
    }

    private func resolvedQuestion(for row: WorkRow) -> TaskQuestion? {
        if store.selectedTaskId == row.id, let stepQ = store.stepCards?.question {
            return stepQ
        }
        return row.need?.question
    }

    private func submitQuestionAnswer(rowId: String, questionId: Int, optionId: String) {
        guard !actionBusy else { return }
        actionBusy = true
        actionStatus = "Sending answer…"
        let answering = store.answerFromCard(rowId, questionId: questionId, optionId: optionId)
        Task {
            await answering.value
            actionBusy = false
            actionStatus = nil
        }
    }

    private func cardDeck(for item: CardOverlayItem) -> some View {
        let peekCount = min(2, max(0, stack.count - 1))

        return ZStack(alignment: .bottom) {
            if peekCount >= 2 {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(ToolrollPalette.raised.opacity(0.84))
                    .frame(height: 28)
                    .scaleEffect(x: 0.92, y: 1)
                    .offset(y: 12)
                    .onTapGesture { cycleCard(by: 1) }
                    .accessibilityHidden(true)
            }

            if peekCount >= 1 {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(ToolrollPalette.raised.opacity(0.94))
                    .frame(height: 28)
                    .scaleEffect(x: 0.96, y: 1)
                    .offset(y: 6)
                    .onTapGesture { cycleCard(by: 1) }
                    .accessibilityHidden(true)
            }

            cardSurface(for: item)
                .id(item.id)
                .focusable()
                .focused($focusedArea, equals: .card)
                .offset(x: deckAnimation == nil ? 0 : dragOffsetX)
                .transition(cardTransition)
                .gesture(
                    DragGesture(minimumDistance: 24)
                        .updating($dragOffsetX) { value, offset, _ in
                            guard deckAnimation != nil, stack.count > 1, abs(value.translation.width) > abs(value.translation.height) else { return }
                            offset = value.translation.width * 0.45
                        }
                        .onEnded { value in
                            let dx = value.translation.width
                            if activeItem?.id == item.id, stack.count > 1, abs(dx) > 52, abs(dx) > abs(value.translation.height) {
                                cycleCard(by: dx < 0 ? 1 : -1)
                            }
                        }
                )
        }
        .padding(.bottom, peekCount > 0 ? CGFloat(peekCount * 6) : 0)
    }

    private var topBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                if !stack.isEmpty { StatusGlyph(tone: .needs) }
                Text(stack.isEmpty ? "\(store.leadChat.leadName)" : "Decisions · \(stack.count)")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                if let project = activeItem?.project ?? explicitProject ?? store.selectedProject {
                    Text(project)
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .toolrollGlassCapsule(interactive: false)
            .shadow(color: floatingShadowColor, radius: 24, y: 8)

            Spacer(minLength: 4)

            Button {
                controller.openMainWindow(selectingTaskId: activeItem?.taskId)
            } label: {
                HStack(spacing: 4) {
                    Text("Open")
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 9.5, weight: .bold))
                        .accessibilityHidden(true)
                }
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .toolrollGlassCapsule(interactive: true)
                .shadow(color: floatingShadowColor, radius: 24, y: 8)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open in Toolroll")

            Button {
                controller.hide(restoreFocus: true)
            } label: {
                HStack(spacing: 4) {
                    Text(controller.settings.shortcut.displayLabel)
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .toolrollGlassCapsule(interactive: true)
                .shadow(color: floatingShadowColor, radius: 24, y: 8)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close overlay")
        }
    }

    @ViewBuilder
    private func cardSurface(for item: CardOverlayItem) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            switch item.kind {
            case .agentRequest(let req):
                agentRequestBody(req)
            case .waitingTask(let row):
                waitingTaskBody(row)
            case .finishedTask(let row):
                finishedTaskBody(row)
            }

            if let actionStatus, !actionStatus.isEmpty {
                Text(actionStatus)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.top, 2)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .toolrollGlassPanel(cornerRadius: 16, interactive: false)
        .shadow(color: floatingShadowColor, radius: 24, y: 8)
    }

    private func plainRequestTitle(_ req: AgentRequest) -> String {
        switch req.kind {
        case .network:
            let hosts = req.params.hosts ?? []
            if hosts.count == 1, let first = hosts.first {
                return "Allow \(first) for \(req.projectName)?"
            }
            return "Allow network access for \(req.projectName)?"
        case .worktreeSetup:
            return "Install packages before builds start?"
        case .liveView:
            return (req.params.showCommands ?? true)
                ? "Show live commands for \(req.projectName)?"
                : "Hide live commands for \(req.projectName)?"
        }
    }

    private func agentRequestBody(_ req: AgentRequest) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                StatusGlyph(tone: .needs)
                Text("Permission")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Text("·")
                    .foregroundStyle(ToolrollPalette.muted)
                Text(req.projectName)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
            }

            Text(plainRequestTitle(req))
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if !req.why.isEmpty {
                Text(req.why)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if req.kind == .worktreeSetup, let cmd = req.params.command, !cmd.isEmpty {
                Text(cmd)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }

            if showRequestDetails {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Requested by \(req.requester)")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                    if let applied = req.appliedWords {
                        Text(applied)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }

            HStack(spacing: 8) {
                Button {
                    showRequestDetails.toggle()
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: showRequestDetails ? "chevron.down" : "chevron.right")
                            .font(.system(size: 8.5, weight: .semibold))
                        Text("Details")
                            .font(.system(size: 11))
                    }
                    .foregroundStyle(ToolrollPalette.muted)
                }
                .buttonStyle(.plain)

                Spacer()

                Button("Not now") {
                    store.declineAgentRequest(req)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .disabled(actionBusy)

                Button {
                    guard !actionBusy else { return }
                    let pressed = store.pressed
                    if store.requireApprovalConfirmation && !store.isTouchIDEnabled {
                        stepUpPrompt = PasswordRequest(subject: req, message: "Enter your password to allow this change.", pressed: pressed)
                        return
                    }
                    actionBusy = true
                    actionStatus = "Allowing…"
                    Task {
                        let reply = await store.readAndApproveAgentRequest(req, on: pressed)
                        actionBusy = false
                        stepUpPrompt = store.passwordRequest(req, after: reply, on: pressed)
                        actionStatus = stepUpPrompt == nil ? reply.problem : nil
                    }
                } label: {
                    Text("Allow")
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .disabled(actionBusy)
            }
        }
    }

    private func waitingTaskBody(_ row: WorkRow) -> some View {
        let action = store.overlayAction(for: row)
        let isResult = action != .reviewPlan
        let question = resolvedQuestion(for: row)
        let stateLabel = question != nil ? "Question" : (isResult ? "Ready to review" : "Needs approval")
        let cleanAsk = (row.need?.ask ?? row.ask ?? row.detail).map { ApprovalPlanDigest.cleanFaceText($0) }

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                StatusGlyph(tone: .needs)
                Text(stateLabel)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)

                if let project = row.project, !project.isEmpty {
                    Text("·")
                        .foregroundStyle(ToolrollPalette.muted)
                    Text(project)
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
                if !row.age.isEmpty {
                    Text(row.age)
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }

            Text(row.title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let ask = action.summary ?? cleanAsk, !ask.isEmpty, question == nil {
                Text(ask)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if case .accept(let shown) = action {
                let shots = store.taskResult?.screenshots ?? []
                TaskBeforeAfterProofLoader(
                    store: store,
                    row: row,
                    screenshots: shots,
                    compact: true,
                    onPinNote: nil
                )
                .id(shown.receipt)
            }

            if let question {
                questionOptionsSection(row: row, question: question)
            } else {
                waitingActionButtons(row: row, action: action)
            }
        }
    }

    private func questionOptionsSection(row: WorkRow, question: TaskQuestion) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(question.text)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if !question.recap.isEmpty {
                Text(question.recap)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(3)
            }

            QuestionAnswers(question.options.map {
                .init($0.id, $0.label, $0.consequence, recommended: $0.recommended, irreversible: !$0.reversible)
            }) { id in
                guard let opt = question.options.first(where: { $0.id == id }) else { return }
                if !opt.reversible {
                    confirmIrreversible = OverlayIrreversibleConfirmation(rowId: row.id, questionId: question.id, option: opt)
                } else {
                    submitQuestionAnswer(rowId: row.id, questionId: question.id, optionId: opt.id)
                }
            }
            .disabled(actionBusy || store.busyLabel != nil)
            .id(question.id)
        }
        .padding(.top, 2)
    }

    private func waitingActionButtons(row: WorkRow, action: OverlayTaskAction) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if case .accept(let shown) = action {
                    ResultAcceptanceButton(store: store, shown: shown, label: "Accept result") { error in
                        actionStatus = error
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(actionBusy)
                } else if action == .reviewResult, store.selectedTaskId == row.id, store.shownResult(for: row.id) == nil {
                    ReloadResultButton(store: store, task: row.id)
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                        .disabled(actionBusy)
                } else {
                    Button(action == .reviewPlan ? "Review plan" : "Review result") {
                        controller.openMainWindow()
                        Task { await store.reviewFromCard(row.id) }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(actionBusy)
                }

                if action != .reviewPlan {
                    Button(showSendBackField ? "Cancel" : "Send back") {
                        if showSendBackField {
                            showSendBackField = false
                        } else {
                            beginSendBack(row)
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .disabled(actionBusy)
                }
            }

            if showSendBackField, let review = editingReview {
                let draft = Binding(get: { notes[row.id] ?? "" }, set: { notes[row.id] = $0 })
                let feedback = FeedbackNote(draft.wrappedValue)
                HStack(spacing: 6) {
                    TextField("Tell the builder what to change…", text: draft, axis: .vertical)
                        .lineLimit(1...4)
                        .disabled(actionBusy)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12.5))
                        .foregroundStyle(ToolrollPalette.ink)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .onSubmit { submitSendBack(for: row, review: review) }

                    Button("Send") {
                        submitSendBack(for: row, review: review)
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(!feedback.canSend)
                }
                .disabled(actionBusy)
                FeedbackCount(feedback)
            }
        }
    }

    private func beginSendBack(_ row: WorkRow) {
        actionBusy = true
        actionStatus = nil
        Task { [pressed = store.pressed, card = activeItem?.id] in
            defer { actionBusy = false }
            guard store.isCurrent(pressed) else { return }
            if store.selectedTaskId != row.id || store.stepCards?.review == nil {
                await store.reviewFromCard(row.id)
            }
            guard store.isCurrent(pressed), activeItem?.id == card else { return }
            guard store.selectedTaskId == row.id, let steps = store.stepCards,
                  steps.task.id == row.id || steps.task.root == row.id, let review = steps.review else {
                actionStatus = "Couldn’t load this result. Open the task to try again."
                return
            }
            editingReview = review
            showSendBackField = true
        }
    }

    private func submitSendBack(for row: WorkRow, review: TaskReview) {
        let note = notes[row.id] ?? ""
        guard FeedbackNote(note).canSend, !actionBusy else { return }
        guard store.selectedTaskId == row.id, store.stepCards?.review == review else {
            showSendBackField = false
            actionStatus = "The result changed. Review it before sending your note."
            return
        }
        let card = activeItem?.id
        actionBusy = true
        actionStatus = "Sending back…"
        let sending = store.sendBackFromCard(row.id, review: review, note: note) {
            if notes[row.id] == note { notes[row.id] = nil }
            if activeItem?.id == card { showSendBackField = false }
        }
        Task { [account = store.accountMark] in
            await sending.value
            guard store.accountMark == account else { return }
            actionBusy = false
            guard activeItem?.id == card else { return }
            actionStatus = notes[row.id] == nil ? nil : "Couldn’t send your note. Review the result and try again."
        }
    }

    private func finishedTaskBody(_ row: WorkRow) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                StatusChip(tone: row.displayTone, label: row.check == nil ? "Finished" : row.checkSummary(steps: nil).label)
                if let project = row.project, !project.isEmpty {
                    Text(project)
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
            }

            Text(row.title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)

            if let detail = row.detail, !detail.isEmpty {
                Text(detail)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(4)
            }

            HStack {
                Button("Open result") {
                    controller.openMainWindow(selectingTaskId: row.id)
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                Spacer()
            }
        }
    }

    private var pagerBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 8) {
                Button {
                    cycleCard(by: -1)
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Previous card")
                .help("Previous card (← or ⌘[)")

                if stack.count <= 8 {
                    HStack(spacing: 5) {
                        ForEach(Array(stack.enumerated()), id: \.element.id) { idx, entry in
                            let selected = idx == currentIndex
                            Button {
                                jumpToCard(id: entry.id)
                            } label: {
                                Capsule()
                                    .fill(selected ? ToolrollPalette.tint : (entry.isDecision ? ToolrollPalette.muted.opacity(0.55) : ToolrollPalette.live.opacity(0.55)))
                                    .frame(width: selected ? 16 : 6, height: 6)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Card \(idx + 1) of \(stack.count): \(entry.title)")
                            .accessibilityAddTraits(selected ? .isSelected : [])
                            .help(entry.title)
                        }
                    }
                } else {
                    Text("\(currentIndex + 1) / \(stack.count)")
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                }

                Button {
                    cycleCard(by: 1)
                } label: {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Next card")
                .help("Next card (→ or ⌘])")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .toolrollGlassCapsule(interactive: true)
            .shadow(color: floatingShadowColor, radius: 24, y: 8)

            Button {
                deferActiveCard()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.uturn.right")
                        .font(.system(size: 9.5, weight: .semibold))
                        .accessibilityHidden(true)
                    Text("Later")
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(ToolrollPalette.muted)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .toolrollGlassCapsule(interactive: true)
                .shadow(color: floatingShadowColor, radius: 24, y: 8)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Move card to back of deck")
            .help("Move this card to the back of the deck (⌘L)")
        }
        .frame(maxWidth: .infinity, alignment: .center)
    }

    private var projectMenuPill: some View {
        Menu {
            Button {
                explicitProject = nil
            } label: {
                HStack {
                    Text("Auto (Lead decides)")
                    if explicitProject == nil {
                        Image(systemName: "checkmark")
                    }
                }
            }
            if !store.allProjects.isEmpty {
                Divider()
                ForEach(store.allProjects, id: \.self) { proj in
                    Button {
                        explicitProject = proj
                    } label: {
                        HStack {
                            Text(proj)
                            if explicitProject == proj {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: explicitProject == nil ? "sparkles" : "folder")
                    .font(.system(size: 9.5))
                    .foregroundStyle(explicitProject == nil ? ToolrollPalette.muted : ToolrollPalette.tint)
                Text(explicitProject ?? "Auto")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 8.5))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(ToolrollPalette.raised, in: Capsule())
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
    }

    private var stopLead: some View {
        Button {
            Task { [sender = store.sender] in await store.stopLeadTurn(from: sender) }
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "stop.fill")
                    .font(.system(size: 8.5))
                Text("Stop")
                    .font(.system(size: 10.5, weight: .semibold))
            }
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(ToolrollPalette.raised, in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(!store.leadCanStop)
    }

    private var leadComposerSurface: some View {
        VStack(alignment: .leading, spacing: 10) {
            if controller.isVisible && (!recentRoundMessages.isEmpty || store.leadIsWorking) {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(recentRoundMessages) { msg in
                        let person = msg.role == "user" || msg.role == "operator"
                        let author: String = person ? "You" : store.leadChat.leadName
                        let sender: String = msg.automatic == true ? "Automatic update" : author
                        HStack(alignment: .top, spacing: 6) {
                            Text(sender)
                                .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                .foregroundStyle(person ? ToolrollPalette.muted : ToolrollPalette.tint)
                                .frame(width: msg.automatic == true ? 110 : 44, alignment: .leading)
                            Text(msg.text)
                                .font(.system(size: 12.5))
                                .foregroundStyle(ToolrollPalette.ink)
                                .lineLimit(6)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }

                    if controller.isVisible && store.leadIsWorking {
                        if let turn = store.liveLeadTurn, turn.work == nil {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 6) {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .accessibilityLabel("\(store.leadChat.leadName) is working")
                                    TimelineView(.periodic(from: .now, by: 1)) { context in
                                        let base = store.liveLeadTurn?.status.isEmpty == false ? store.liveLeadTurn!.status : "\(store.leadChat.leadName) is working…"
                                        let start = store.liveLeadTurn?.stepStartedAt ?? store.leadTurnStartedAt.map { $0.timeIntervalSince1970 * 1000 }
                                        Text(ChatReplyWords.timedStatus(base, started: start, now: context.date))
                                            .font(.system(size: 11.5, weight: .medium))
                                            .foregroundStyle(ToolrollPalette.muted)
                                            .monospacedDigit()
                                    }
                                    Spacer()
                                    stopLead
                                }

                                if let tools = store.liveLeadTurn?.tools, !tools.isEmpty {
                                    FlowChipStrip(tools: tools)
                                }

                                if let partial = store.liveLeadTurn?.text, !partial.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    Text(partial)
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(ToolrollPalette.ink)
                                        .lineLimit(8)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        } else {
                            HStack(alignment: .bottom, spacing: 6) {
                                LeadLiveAnswer(turn: store.liveLeadTurn, sentAt: store.leadTurnStartedAt, answer: "overlay", memory: leadMemory)
                                    .lineLimit(8)
                                stopLead.padding(.bottom, 4)
                            }
                        }
                    }
                }
                .padding(.bottom, 4)

                HairlineDivider()
            }

            if let card = activeItem, attachCardContext {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.turn.down.right")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.tint)
                    Text("About: \(card.title)")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Button {
                        attachCardContext = false
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 8.5, weight: .bold))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Detach card context")
                    .help("Send without linking to this card")
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }

            if let droppedFolder = store.pendingDroppedFolderURL {
                DroppedFolderProjectBar(
                    folderURL: droppedFolder,
                    existingProjectName: store.registeredProjectName(forFolderURL: droppedFolder),
                    onConfirm: {
                        Task { [sender = store.sender] in await store.confirmDroppedProjectFolder(droppedFolder, from: sender) }
                    },
                    onAttachAsContext: {
                        store.attachDroppedFolderAsContext(droppedFolder)
                    },
                    onDismiss: {
                        store.dismissDroppedProjectFolder()
                    }
                )
            }

            VoiceListeningPill(controller: VoiceDictationController.shared)

            LeadComposerControls(store: store)
            LeadSendRecovery(store: store)
            if store.leadChat.canSend || store.activeProfile.isDemo, let problem = store.workDraft.problem {
                Text(verbatim: problem)
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            if !store.workDraftAttachments.isEmpty {
                ComposerAttachmentStrip(attachments: store.workDraftAttachments) { removedId in
                    store.workDraftAttachments.removeAll { $0.id == removedId }
                }
            }

            TextField(
                "Message \(store.leadChat.leadName)…",
                text: $store.workDraftText,
                axis: .vertical
            )
            .accessibilityLabel("Message \(store.leadChat.leadName)")
            .textFieldStyle(.plain)
            .font(.system(size: 13.5))
            .foregroundStyle(ToolrollPalette.ink)
            .lineLimit(1...5)
            .focused($focusedArea, equals: .composer)
            .draftHistory(store: store, thread: "home", focused: focusedArea == .composer, draft: $store.workDraft)
            .onSubmit { sendOverlayMessage() }

            HStack(spacing: 8) {
                projectMenuPill

                Spacer()

                VoiceMicButton(controller: VoiceDictationController.shared, compact: true)

                Button {
                    sendOverlayMessage()
                } label: {
                    HStack(spacing: 4) {
                        Text(store.workDraft.isSending ? "Sending…" : store.workDraft.problem == nil ? "Send" : "Retry")
                        Image(systemName: "arrow.up")
                            .font(.system(size: 10, weight: .bold))
                            .accessibilityHidden(true)
                    }
                    .font(.system(size: 11.5, weight: .semibold))
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .sendSetupMenu { _ = sendOverlayMessage(setup: $0) }
                .disabled(
                    store.workDraft.isEmpty || store.workDraft.isSending
                        || (!store.leadChat.canSend && !store.activeProfile.isDemo)
                )
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .toolrollGlassPanel(cornerRadius: 16, interactive: false)
        .overlay {
            if isDropTargeted {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(ToolrollPalette.tint, lineWidth: 2)
            }
        }
        .shadow(color: floatingShadowColor, radius: 24, y: 8)
        .onComposerPaste(isActive: controller.isVisible && !store.activeProfile.isDemo && focusedArea == .composer) { incoming in
            appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
        }
        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isDropTargeted) { providers in
            let box = store.homeDraft, sender = store.sender
            return ComposerDropHelper.handleDrop(
                providers: providers,
                onFolderDropped: { folderURL in
                    guard store.still(sender) != nil, !store.activeProfile.isDemo else { return }
                    store.pendingDroppedFolderURL = folderURL
                },
                onAttachments: { incoming in
                    appendUniqueAttachments(incoming, to: &box.wrappedValue.attachments)
                }
            )
        }
    }

    @discardableResult
    func sendOverlayMessage(setup: SendSetup? = nil) -> Task<Void, Never>? {
        let trimmed = store.workDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetProject = CardOverlayContextComposer.targetProject(
            explicitProject: explicitProject,
            activeCard: activeItem,
            attachCardContext: attachCardContext
        )
        let contextualText = CardOverlayContextComposer.messageBody(
            text: trimmed,
            activeCard: activeItem,
            attachCardContext: attachCardContext
        )
        let send = store.submitLeadDraft(store.homeDraft, text: contextualText, project: targetProject, setup: setup)
        if send != nil, !sentInThisOpening {
            sentMessageBaselineId = store.leadChat.messages.last?.id ?? 0
            sentInThisOpening = true
        }
        return send
    }
}

struct CardOverlaySettingsSection: View {
    @Bindable var controller: CardOverlayController
    @State private var isRecording: Bool = false
    @State private var keyMonitor: Any? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Toggle("Floating card and Lead overlay", isOn: Binding(
                get: { controller.settings.enabled },
                set: { controller.setEnabled($0) }
            ))
            Text("Answer cards or message Lead from any app.")
                .font(.callout).foregroundStyle(.secondary)
            HStack {
                Button(isRecording ? "Press shortcut… (Esc to cancel)" : controller.settings.shortcut.displayLabel) {
                    toggleRecording()
                }
                .accessibilityLabel(isRecording ? "Press shortcut, Escape to cancel" : "Change shortcut, \(controller.settings.shortcut.displayLabel)")
                if !isRecording && controller.settings.shortcut != .defaultShortcut {
                    Button("Reset to ⌃⇧O") { _ = controller.resetShortcutToDefault() }
                }
                Spacer()
                Button("Preview") {
                    stopRecording()
                    controller.show()
                }
            }
            if let error = controller.registrationError {
                Label(error, systemImage: "exclamationmark.circle")
                    .foregroundStyle(ToolrollPalette.danger)
            }
        }
        .onDisappear {
            stopRecording()
        }
    }

    private func toggleRecording() {
        if isRecording {
            stopRecording()
            return
        }
        isRecording = true
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            if event.keyCode == 53 {
                stopRecording()
                return nil
            }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            var carbonMods: UInt32 = 0
            if flags.contains(.control) { carbonMods |= CardOverlayShortcut.controlMask }
            if flags.contains(.option) { carbonMods |= CardOverlayShortcut.optionMask }
            if flags.contains(.shift) { carbonMods |= CardOverlayShortcut.shiftMask }
            if flags.contains(.command) { carbonMods |= CardOverlayShortcut.commandMask }
            let code = UInt32(event.keyCode)
            let label = CardOverlayShortcut.keyLabelForCode(code)
                ?? event.charactersIgnoringModifiers?.uppercased()
                ?? ""
            guard !label.isEmpty else { return nil }
            let candidate = CardOverlayShortcut(keyCode: code, carbonModifiers: carbonMods, keyLabel: label)
            _ = controller.updateShortcut(candidate)
            stopRecording()
            return nil
        }
    }

    private func stopRecording() {
        isRecording = false
        if let keyMonitor {
            NSEvent.removeMonitor(keyMonitor)
            self.keyMonitor = nil
        }
    }
}
