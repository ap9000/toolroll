import AppKit
import SwiftUI
import ToolrollCore
import UniformTypeIdentifiers

struct FlowChipStrip: View {
    let tools: [LiveLeadToolCall]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(tools) { tool in
                    HStack(spacing: 4) {
                        Circle()
                            .fill(dotColor(for: tool.state))
                            .frame(width: 5, height: 5)
                        Text(tool.label)
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.ink)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.ground, in: Capsule())
                    .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
                }
            }
        }
    }

    private func dotColor(for state: String) -> Color {
        switch state {
        case "running": return ToolrollPalette.signal
        case "succeeded": return ToolrollPalette.live
        case "failed": return ToolrollPalette.danger
        default: return ToolrollPalette.muted
        }
    }
}

private struct OverlayIrreversibleConfirmation: Identifiable {
    let id = UUID()
    let rowId: String
    let questionId: Int
    let option: QuestionOption
}

private struct OverlayStepUpPrompt: Identifiable {
    enum Kind {
        case approveTask(WorkRow)
        case acceptResult(WorkRow)
        case agentRequest(AgentRequest)
    }
    let id = UUID()
    let kind: Kind
    let title: String
    let message: String
    let confirmLabel: String
}

struct CardOverlayView: View {
    @Bindable var store: WorkbenchStore
    @Bindable var controller: CardOverlayController

    @FocusState private var composerFocused: Bool
    @State private var isDropTargeted: Bool = false
    @State private var showSendBackField: Bool = false
    @State private var sendBackNote: String = ""
    @State private var actionStatus: String? = nil
    @State private var actionBusy: Bool = false
    @State private var sentMessageBaselineId: Int = 0
    @State private var sentInThisOpening: Bool = false
    @State private var deferredIds: [String] = []
    @State private var explicitProject: String? = nil
    @State private var attachCardContext: Bool = true
    @State private var dragOffsetX: CGFloat = 0
    @State private var transitionForward: Bool = true
    @State private var showRequestDetails: Bool = false
    @State private var confirmIrreversible: OverlayIrreversibleConfirmation? = nil
    @State private var stepUpPrompt: OverlayStepUpPrompt? = nil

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
        return Array(store.leadChat.messages.filter { $0.id > sentMessageBaselineId }.suffix(2))
    }

    private var cardTransition: AnyTransition {
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            return .opacity
        }
        return .asymmetric(
            insertion: .opacity.combined(with: .move(edge: transitionForward ? .trailing : .leading)),
            removal: .opacity.combined(with: .move(edge: transitionForward ? .leading : .trailing))
        )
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
            controller.onQuickOption = { optIndex in
                triggerQuickOption(index: optIndex)
            }
        }
        .onChange(of: controller.openSessionId) { _, _ in
            syncOpeningState()
        }
        .onChange(of: stack.map(\.id)) { _, ids in
            if let current = controller.currentItemId, !ids.contains(current) {
                transitionForward = true
                withAnimation(deckAnimation) {
                    controller.currentItemId = ids.first
                }
                showSendBackField = false
                sendBackNote = ""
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
                    return await performStepUp(prompt.kind, password: pw)
                } : nil,
                onSubmitPassword: { pw in
                    await performStepUp(prompt.kind, password: pw)
                }
            )
            .dismissSheetOnOutsideClick()
        }
    }

    private var deckAnimation: Animation {
        NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            ? .linear(duration: 0.01)
            : .spring(response: 0.26, dampingFraction: 0.86)
    }

    private func syncOpeningState() {
        sentMessageBaselineId = store.leadChat.messages.last?.id ?? 0
        sentInThisOpening = false
        showSendBackField = false
        sendBackNote = ""
        actionStatus = nil
        deferredIds = []
        attachCardContext = true
        dragOffsetX = 0
        controller.currentItemId = stack.first?.id
        if stack.isEmpty {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                composerFocused = true
            }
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
        sendBackNote = ""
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
        sendBackNote = ""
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
        sendBackNote = ""
        actionStatus = nil
        attachCardContext = true
    }

    private func triggerQuickOption(index: Int) {
        guard !actionBusy, let item = activeItem else { return }
        if case .waitingTask(let row) = item.kind,
           let question = resolvedQuestion(for: row),
           index >= 0,
           index < question.options.count {
            let opt = question.options[index]
            if !opt.reversible {
                confirmIrreversible = OverlayIrreversibleConfirmation(rowId: row.id, questionId: question.id, option: opt)
            } else {
                submitQuestionAnswer(rowId: row.id, questionId: question.id, optionId: opt.id)
            }
        }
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
        Task {
            await store.selectTask(rowId, recordHistory: false)
            await store.answerQuestion(questionId: questionId, optionId: optionId)
            actionBusy = false
            actionStatus = nil
        }
    }

    private func performStepUp(_ kind: OverlayStepUpPrompt.Kind, password: String) async -> String? {
        switch kind {
        case .approveTask(let row):
            await store.selectTask(row.id, recordHistory: false)
            await store.approveSelectedTask(password: password)
            return store.approvalPasswordPrompt
        case .acceptResult(let row):
            await store.selectTask(row.id, recordHistory: false)
            await store.acceptSelectedResult()
            return nil
        case .agentRequest(let req):
            let terms = await store.networkRequestTerms(for: req)
            let res = await store.approveAgentRequest(req, terms: terms, typedPassword: password)
            return res.ok ? nil : res.message
        }
    }

    private func cardDeck(for item: CardOverlayItem) -> some View {
        let peekCount = min(2, max(0, stack.count - 1))

        return ZStack(alignment: .bottom) {
            if peekCount >= 2 {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(ToolrollPalette.raised.opacity(0.84))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(ToolrollPalette.line, lineWidth: 1)
                    )
                    .frame(height: 28)
                    .scaleEffect(x: 0.92, y: 1)
                    .offset(y: 12)
                    .onTapGesture { cycleCard(by: 1) }
            }

            if peekCount >= 1 {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(ToolrollPalette.raised.opacity(0.94))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(ToolrollPalette.line, lineWidth: 1)
                    )
                    .frame(height: 28)
                    .scaleEffect(x: 0.96, y: 1)
                    .offset(y: 6)
                    .onTapGesture { cycleCard(by: 1) }
            }

            cardSurface(for: item)
                .id(item.id)
                .offset(x: dragOffsetX)
                .rotationEffect(.degrees(Double(dragOffsetX) * 0.012))
                .transition(cardTransition)
                .gesture(
                    DragGesture(minimumDistance: 24)
                        .onChanged { value in
                            guard stack.count > 1, abs(value.translation.width) > abs(value.translation.height) else { return }
                            dragOffsetX = value.translation.width * 0.45
                        }
                        .onEnded { value in
                            let dx = value.translation.width
                            withAnimation(deckAnimation) {
                                dragOffsetX = 0
                            }
                            if stack.count > 1, abs(dx) > 52 {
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
                Circle()
                    .fill(stack.isEmpty ? ToolrollPalette.live : ToolrollPalette.signal)
                    .frame(width: 6, height: 6)
                Text(stack.isEmpty ? "\(store.leadChat.leadName)" : "Decisions · \(stack.count)")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                if let project = activeItem?.project ?? explicitProject ?? store.selectedProject {
                    Text(project)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(ToolrollPalette.ground.opacity(0.96), in: Capsule())
            .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
            .shadow(color: .black.opacity(0.22), radius: 10, y: 4)

            Spacer(minLength: 4)

            Button {
                controller.openMainWindow(selectingTaskId: activeItem?.taskId)
            } label: {
                HStack(spacing: 4) {
                    Text("Open")
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 9.5, weight: .bold))
                }
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(ToolrollPalette.ground.opacity(0.96), in: Capsule())
                .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
                .shadow(color: .black.opacity(0.22), radius: 10, y: 4)
            }
            .buttonStyle(.plain)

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
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(ToolrollPalette.ground.opacity(0.96), in: Capsule())
                .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
                .shadow(color: .black.opacity(0.22), radius: 10, y: 4)
            }
            .buttonStyle(.plain)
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
        .background(ToolrollPalette.ground.opacity(0.98), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.32), radius: 22, y: 10)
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
                Circle()
                    .fill(ToolrollPalette.signal)
                    .frame(width: 6, height: 6)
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
                    .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
                    if store.requireApprovalConfirmation && !store.isTouchIDEnabled {
                        stepUpPrompt = OverlayStepUpPrompt(
                            kind: .agentRequest(req),
                            title: plainRequestTitle(req),
                            message: "Enter your password to allow this change.",
                            confirmLabel: "Allow"
                        )
                        return
                    }
                    actionBusy = true
                    actionStatus = "Allowing…"
                    Task {
                        let terms = await store.networkRequestTerms(for: req)
                        let result = await store.approveAgentRequest(req, terms: terms)
                        actionBusy = false
                        if !result.ok && WorkbenchStore.isStepUpRefusalMessage(result.message) {
                            actionStatus = nil
                            stepUpPrompt = OverlayStepUpPrompt(
                                kind: .agentRequest(req),
                                title: plainRequestTitle(req),
                                message: result.message,
                                confirmLabel: "Allow"
                            )
                        } else {
                            actionStatus = result.ok ? nil : result.message
                        }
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
        let isResult = row.need?.state == "review" || row.word.lowercased().contains("ready") || row.word.lowercased().contains("review")
        let question = resolvedQuestion(for: row)
        let stateLabel = question != nil ? "Question" : (isResult ? "Ready to review" : "Needs approval")
        let cleanAsk = (row.need?.ask ?? row.ask ?? row.detail).map { ApprovalPlanDigest.cleanFaceText($0) }

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Circle()
                    .fill(ToolrollPalette.signal)
                    .frame(width: 6, height: 6)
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
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }

            Text(row.title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let ask = cleanAsk, !ask.isEmpty, question == nil {
                Text(ask)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if isResult {
                let shots = store.selectedTaskId == row.id ? (store.taskResult?.screenshots ?? []) : []
                TaskBeforeAfterProofLoader(
                    store: store,
                    row: row,
                    screenshots: shots,
                    compact: true,
                    onPinNote: nil
                )
            }

            if let question {
                questionOptionsSection(row: row, question: question)
            } else {
                waitingActionButtons(row: row, isResult: isResult)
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

            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(question.options.enumerated()), id: \.element.id) { idx, opt in
                    Button {
                        guard !actionBusy else { return }
                        if !opt.reversible {
                            confirmIrreversible = OverlayIrreversibleConfirmation(rowId: row.id, questionId: question.id, option: opt)
                        } else {
                            submitQuestionAnswer(rowId: row.id, questionId: question.id, optionId: opt.id)
                        }
                    } label: {
                        HStack(spacing: 8) {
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
                                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                                            .foregroundStyle(ToolrollPalette.signal)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1.5)
                                            .background(ToolrollPalette.signalSoft, in: Capsule())
                                    }
                                    if !opt.reversible {
                                        Text("Can't be undone")
                                            .font(.system(size: 9.5, weight: .semibold))
                                            .foregroundStyle(ToolrollPalette.danger)
                                    }
                                }
                                if !opt.consequence.isEmpty {
                                    Text(opt.consequence)
                                        .font(.system(size: 11))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .lineLimit(2)
                                }
                            }
                            Spacer()
                            Image(systemName: "arrow.right")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .strokeBorder(opt.recommended ? ToolrollPalette.signal.opacity(0.6) : ToolrollPalette.line, lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(actionBusy)
                }
            }
        }
        .padding(.top, 2)
    }

    private func waitingActionButtons(row: WorkRow, isResult: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Button {
                    guard !actionBusy else { return }
                    if store.requireApprovalConfirmation && !store.isTouchIDEnabled {
                        stepUpPrompt = OverlayStepUpPrompt(
                            kind: isResult ? .acceptResult(row) : .approveTask(row),
                            title: isResult ? "Confirm accept" : "Confirm approval",
                            message: "Enter your password to continue.",
                            confirmLabel: isResult ? "Accept changes" : "Approve & build"
                        )
                        return
                    }
                    actionBusy = true
                    actionStatus = isResult ? "Accepting changes…" : "Approving…"
                    Task {
                        await store.selectTask(row.id, recordHistory: false)
                        if isResult {
                            await store.acceptSelectedResultFromCard()
                        } else {
                            await store.requestApprovalFromCard()
                        }
                        actionBusy = false
                        if let prompt = store.approvalPasswordPrompt {
                            actionStatus = nil
                            stepUpPrompt = OverlayStepUpPrompt(
                                kind: isResult ? .acceptResult(row) : .approveTask(row),
                                title: isResult ? "Confirm accept" : "Confirm approval",
                                message: prompt,
                                confirmLabel: isResult ? "Accept changes" : "Approve & build"
                            )
                        } else {
                            actionStatus = nil
                        }
                    }
                } label: {
                    Text(isResult ? "Accept changes" : "Approve & build")
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .disabled(actionBusy)

                if isResult {
                    Button(showSendBackField ? "Cancel" : "Send back") {
                        showSendBackField.toggle()
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .disabled(actionBusy)
                }

                Spacer()

                Button("Open") {
                    controller.openMainWindow(selectingTaskId: row.id)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }

            if showSendBackField {
                HStack(spacing: 6) {
                    TextField("Tell the builder what to change…", text: $sendBackNote)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12.5))
                        .foregroundStyle(ToolrollPalette.ink)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                        .onSubmit { submitSendBack(for: row) }

                    Button("Send") {
                        submitSendBack(for: row)
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(sendBackNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || actionBusy)
                }
            }
        }
    }

    private func submitSendBack(for row: WorkRow) {
        let note = sendBackNote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !note.isEmpty, !actionBusy else { return }
        actionBusy = true
        actionStatus = "Sending back…"
        Task {
            await store.selectTask(row.id, recordHistory: false)
            await store.sendBackSelectedResult(note: note)
            sendBackNote = ""
            showSendBackField = false
            actionBusy = false
            actionStatus = nil
        }
    }

    private func finishedTaskBody(_ row: WorkRow) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text("FINISHED")
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.live)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.raised, in: Capsule())
                if let project = row.project, !project.isEmpty {
                    Text(project)
                        .font(.system(size: 11, design: .monospaced))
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
                Button("Open Result") {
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
                .help("Previous card (← or ⌘[)")

                if stack.count <= 8 {
                    HStack(spacing: 5) {
                        ForEach(Array(stack.enumerated()), id: \.element.id) { idx, entry in
                            let selected = idx == currentIndex
                            Button {
                                jumpToCard(id: entry.id)
                            } label: {
                                Capsule()
                                    .fill(selected ? ToolrollPalette.signal : (entry.isDecision ? ToolrollPalette.muted.opacity(0.55) : ToolrollPalette.live.opacity(0.55)))
                                    .frame(width: selected ? 16 : 6, height: 6)
                            }
                            .buttonStyle(.plain)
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
                .help("Next card (→ or ⌘])")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(ToolrollPalette.ground.opacity(0.96), in: Capsule())
            .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
            .shadow(color: .black.opacity(0.22), radius: 10, y: 4)

            Button {
                deferActiveCard()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.uturn.right")
                        .font(.system(size: 9.5, weight: .semibold))
                    Text("Later")
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(ToolrollPalette.muted)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(ToolrollPalette.ground.opacity(0.96), in: Capsule())
                .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
                .shadow(color: .black.opacity(0.22), radius: 10, y: 4)
            }
            .buttonStyle(.plain)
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
                    .foregroundStyle(explicitProject == nil ? ToolrollPalette.muted : ToolrollPalette.signal)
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
            .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
    }

    private var leadComposerSurface: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !recentRoundMessages.isEmpty || store.leadChat.busy || store.liveLeadTurn != nil {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(recentRoundMessages) { msg in
                        HStack(alignment: .top, spacing: 6) {
                            Text(msg.role == "user" ? "You" : store.leadChat.leadName)
                                .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                .foregroundStyle(msg.role == "user" ? ToolrollPalette.muted : ToolrollPalette.signal)
                                .frame(width: 44, alignment: .leading)
                            Text(msg.text)
                                .font(.system(size: 12.5))
                                .foregroundStyle(ToolrollPalette.ink)
                                .lineLimit(6)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }

                    if store.leadChat.busy || store.liveLeadTurn != nil {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                ProgressView()
                                    .controlSize(.mini)
                                TimelineView(.periodic(from: .now, by: 1)) { context in
                                    let base = store.liveLeadTurn?.status.isEmpty == false ? store.liveLeadTurn!.status : "\(store.leadChat.leadName) is working…"
                                    let elapsed = store.leadTurnStartedAt.map { max(0, Int(context.date.timeIntervalSince($0))) } ?? 0
                                    Text(elapsed >= 3 ? "\(base) · \(elapsed)s" : base)
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .monospacedDigit()
                                }
                                Spacer()
                                Button {
                                    Task { await store.stopLeadTurn() }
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
                                    .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
                                }
                                .buttonStyle(.plain)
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
                    }
                }
                .padding(.bottom, 4)

                HairlineDivider()
            }

            if let card = activeItem, attachCardContext {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.turn.down.right")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.signal)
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
                        Task { await store.confirmDroppedProjectFolder(droppedFolder) }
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

            if let problem = store.workDraft.problem {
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
            .textFieldStyle(.plain)
            .font(.system(size: 13.5))
            .foregroundStyle(ToolrollPalette.ink)
            .lineLimit(1...5)
            .focused($composerFocused)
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
                    }
                    .font(.system(size: 11.5, weight: .semibold))
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .disabled(
                    store.workDraft.isEmpty || store.workDraft.isSending
                        || (!store.leadChat.canSend && !store.activeProfile.isDemo)
                )
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollPalette.ground.opacity(0.98), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(
                    isDropTargeted ? ToolrollPalette.signal : (composerFocused ? ToolrollPalette.inputLine : ToolrollPalette.line),
                    lineWidth: 1
                )
        )
        .shadow(color: .black.opacity(0.32), radius: 22, y: 10)
        .onComposerPaste(isActive: composerFocused) { incoming in
            appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
        }
        .onDrop(of: ComposerDropHelper.acceptedTypes, isTargeted: $isDropTargeted) { providers in
            ComposerDropHelper.handleDrop(
                providers: providers,
                onFolderDropped: { folderURL in
                    store.pendingDroppedFolderURL = folderURL
                },
                onAttachments: { incoming in
                    appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
                }
            )
        }
    }

    @discardableResult
    func sendOverlayMessage() -> Task<Void, Never>? {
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
        let send = store.submitLeadDraft($store.workDraft, text: contextualText, project: targetProject)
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
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("FLOATING CARD & LEAD OVERLAY")
                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
                Toggle("", isOn: Binding(
                    get: { controller.settings.enabled },
                    set: { controller.setEnabled($0) }
                ))
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.small)
            }

            Text("Press your global shortcut from any app or full-screen Space to answer waiting cards or message Lead without switching windows.")
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.muted)

            HStack(spacing: 8) {
                Button {
                    toggleRecording()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: isRecording ? "record.circle" : "keyboard")
                            .font(.system(size: 11))
                            .foregroundStyle(isRecording ? ToolrollPalette.signal : ToolrollPalette.muted)
                        Text(isRecording ? "Press shortcut (Esc to cancel)…" : controller.settings.shortcut.displayLabel)
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.ink)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(isRecording ? ToolrollPalette.signal : ToolrollPalette.line, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)

                if controller.settings.shortcut != .defaultShortcut {
                    Button("Reset to ⌃⇧O") {
                        stopRecording()
                        _ = controller.resetShortcutToDefault()
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }

                Spacer()

                Button("Preview Now") {
                    stopRecording()
                    controller.show()
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }

            if let error = controller.registrationError {
                Text(error)
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.danger)
            }
        }
        .padding(12)
        .background(ToolrollPalette.raised.opacity(0.6), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
