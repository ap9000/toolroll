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

    private var stack: [CardOverlayItem] {
        CardOverlayTargetPicker.buildStack(
            agentRequests: store.pendingAgentRequests,
            rows: store.workRowsResponse.rows,
            lastNotifiedTaskId: store.lastNotifiedTaskId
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

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 0)

            VStack(alignment: .trailing, spacing: 10) {
                topBar

                if let item = activeItem {
                    cardSurface(for: item)
                        .transition(.opacity.combined(with: .move(edge: .trailing)))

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
        }
        .onChange(of: controller.openSessionId) { _, _ in
            syncOpeningState()
        }
        .onChange(of: stack.map(\.id)) { _, ids in
            if let current = controller.currentItemId, !ids.contains(current) {
                controller.currentItemId = ids.first
                showSendBackField = false
                sendBackNote = ""
            }
        }
    }

    private func syncOpeningState() {
        sentMessageBaselineId = store.leadChat.messages.last?.id ?? 0
        sentInThisOpening = false
        showSendBackField = false
        sendBackNote = ""
        actionStatus = nil
        controller.currentItemId = stack.first?.id
        if stack.isEmpty {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                composerFocused = true
            }
        }
    }

    private func cycleCard(by delta: Int) {
        guard stack.count > 1 else { return }
        let next = (currentIndex + delta + stack.count) % stack.count
        controller.currentItemId = stack[next].id
        showSendBackField = false
        sendBackNote = ""
        actionStatus = nil
    }

    private var topBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Circle()
                    .fill(stack.isEmpty ? ToolrollPalette.live : ToolrollPalette.signal)
                    .frame(width: 6, height: 6)
                Text(stack.isEmpty ? "\(store.leadChat.leadName)" : "Waiting · \(stack.count)")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                if let project = activeItem?.project ?? store.selectedProject {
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

    private func agentRequestBody(_ req: AgentRequest) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text("AGENT REQUEST")
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.signal)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.signalSoft, in: Capsule())
                Text(req.projectName)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
                Text(req.requester)
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
            }

            Text(req.summary)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if !req.why.isEmpty {
                Text(req.why)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                Button {
                    guard !actionBusy else { return }
                    actionBusy = true
                    actionStatus = "Approving…"
                    Task {
                        let terms = await store.networkRequestTerms(for: req)
                        let result = await store.approveAgentRequest(req, terms: terms)
                        actionBusy = false
                        actionStatus = result.ok ? nil : result.message
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "checkmark")
                            .font(.system(size: 10.5, weight: .bold))
                        Text("Approve")
                    }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .disabled(actionBusy)

                Button("Decline") {
                    store.declineAgentRequest(req)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .disabled(actionBusy)

                Spacer()
            }
        }
    }

    private func waitingTaskBody(_ row: WorkRow) -> some View {
        let isResult = row.need?.state == "review" || row.word.lowercased().contains("ready") || row.word.lowercased().contains("review")

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text(row.word.uppercased())
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.signal)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.signalSoft, in: Capsule())

                if let project = row.project, !project.isEmpty {
                    Text(project)
                        .font(.system(size: 11, design: .monospaced))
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

            if let ask = row.need?.ask ?? row.ask ?? row.detail, !ask.isEmpty {
                Text(ask)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(5)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let question = row.need?.question {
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
                        ForEach(question.options) { opt in
                            Button {
                                guard !actionBusy else { return }
                                actionBusy = true
                                actionStatus = "Sending answer…"
                                Task {
                                    await store.selectTask(row.id, recordHistory: false)
                                    await store.answerQuestion(questionId: question.id, optionId: opt.id)
                                    actionBusy = false
                                    actionStatus = nil
                                }
                            } label: {
                                HStack(spacing: 8) {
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
            } else {
                HStack(spacing: 8) {
                    Button {
                        guard !actionBusy else { return }
                        actionBusy = true
                        actionStatus = isResult ? "Accepting result…" : "Approving…"
                        Task {
                            await store.selectTask(row.id, recordHistory: false)
                            if isResult {
                                await store.acceptSelectedResult()
                            } else {
                                await store.approveSelectedTaskWithTouchID()
                            }
                            actionBusy = false
                            actionStatus = nil
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: isResult ? "checkmark.circle.fill" : "checkmark.shield.fill")
                                .font(.system(size: 11))
                            Text(isResult ? "Accept Result" : "Approve")
                        }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(actionBusy)

                    if isResult {
                        Button(showSendBackField ? "Cancel" : "Send Back") {
                            showSendBackField.toggle()
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                        .disabled(actionBusy)
                    }

                    Spacer()

                    Button("Inspect") {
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
            Spacer()
            HStack(spacing: 10) {
                Button {
                    cycleCard(by: -1)
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)

                Text("\(currentIndex + 1) / \(stack.count)")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)

                Button {
                    cycleCard(by: 1)
                } label: {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(ToolrollPalette.ground.opacity(0.96), in: Capsule())
            .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
            .shadow(color: .black.opacity(0.22), radius: 10, y: 4)
            Spacer()
        }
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
                                Text(store.liveLeadTurn?.status.isEmpty == false ? store.liveLeadTurn!.status : "\(store.leadChat.leadName) is working…")
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(ToolrollPalette.muted)
                                Spacer()
                                if store.liveLeadTurn?.turnId != nil {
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
                Text("Drop or paste images")
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)

                Spacer()

                Button {
                    sendOverlayMessage()
                } label: {
                    HStack(spacing: 4) {
                        Text("Send")
                        Image(systemName: "arrow.up")
                            .font(.system(size: 10, weight: .bold))
                    }
                    .font(.system(size: 11.5, weight: .semibold))
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .disabled(
                    (store.workDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && store.workDraftAttachments.isEmpty)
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
            ComposerDropHelper.handleDrop(providers: providers) { incoming in
                appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
            }
        }
    }

    private func sendOverlayMessage() {
        let trimmed = store.workDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachments = store.workDraftAttachments
        guard !trimmed.isEmpty || !attachments.isEmpty else { return }
        if !sentInThisOpening {
            sentMessageBaselineId = store.leadChat.messages.last?.id ?? 0
            sentInThisOpening = true
        }
        let body = ComposerAttachmentStore.composeSubmission(text: trimmed, attachments: attachments).combinedMessage
        store.workDraftText = ""
        store.workDraftAttachments = []
        Task {
            _ = await store.sendLeadMessage(body, attachments: attachments)
        }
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
