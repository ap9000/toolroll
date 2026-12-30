import AppKit
import SwiftUI
import ToolrollCore
import struct ToolrollRoadmapUI.ResultProofLine
import enum ToolrollShared.ChatReplyWords
import ToolrollSharedUI
import struct ToolrollShared.ForYou
import struct ToolrollShared.HomeDecision
import struct ToolrollShared.WorkflowEdit

@MainActor
func canStopFromKeyboard() -> Bool {
    guard let event = NSApp.currentEvent, event.type == .keyDown else { return true }
    guard !event.isARepeat, NSApp.keyWindow?.attachedSheet == nil else { return false }
    let responder = NSApp.keyWindow?.firstResponder
    return TerminalContainerNSView.enclosing(responder) == nil && (responder as? NSTextInputClient)?.hasMarkedText() != true
}

struct LocalSignInStrip: View {
    let method: String?
    let authenticate: () -> Void
    let enterPassword: () -> Void

    private var status: some View {
        HStack {
            StatusGlyph(tone: .needs)
            Text("Toolroll is running. Sign in to continue.").font(.callout)
        }
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { status.fixedSize(); Spacer(); passwordLink; signIn }
            VStack(alignment: .leading, spacing: 8) { status; signIn; passwordLink }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(ToolrollPalette.paper)
    }

    private var signIn: some View {
        Button(method.map { "Sign in with \($0)" } ?? "Sign in", action: method == nil ? enterPassword : authenticate)
            .buttonStyle(.borderedProminent).fixedSize()
    }

    @ViewBuilder private var passwordLink: some View {
        if method != nil { Button("Use Toolroll password", action: enterPassword).buttonStyle(.link).fixedSize() }
    }
}

struct WorkHomeView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Bindable var store: WorkbenchStore
    @State private var isComposerDropTargeted = false
    @FocusState private var quickPromptFocused: Bool
    @State private var deck: [DecideCard] = []
    @State private var deckClient: ObjectIdentifier?
    @State private var demoDeck = false
    @State private var focusedCard: String?
    @State private var reviewDetails: (key: [String], steps: StepCardsResponse, diff: ResultDiffResponse?, figure: HomeFigure?)?

    private enum ComposerGear: String {
        case lead
        case chat
        case task
    }

    private var currentGear: ComposerGear {
        switch store.preferredOrchestrationMode {
        case "chat": return .chat
        case "task": return .task
        default: return .lead
        }
    }

    var waiting: [WorkRow] { store.waitingRows }
    var running: [WorkRow] { store.runningRows.filter { $0.rank != 0 && $0.need == nil } }
    private var queued: [WorkRow] { store.queuedRows.filter { $0.rank != 0 && $0.need == nil } }
    private var activeChats: [AgentChatThread] {
        let waiting = Set(store.turboNeeds.compactMap(\.turboThreadId))
        return store.filteredChatThreads.filter { store.runningChatThreadIds.contains($0.id) && !waiting.contains($0.id) }
    }
    private var hasActiveWork: Bool { !running.isEmpty || !queued.isEmpty || !activeChats.isEmpty }
    private var asks: [NeedRow] { store.otherAsks + store.turboNeeds }
    private var others: [WorkRow] { store.forYou == nil ? waiting : store.otherWaitingRows }
    private var needsTotal: Int { store.forYou == nil ? waiting.count + asks.count : store.needsCount }
    private enum NeedItem: Identifiable {
        case task(WorkRow), ask(NeedRow)
        var id: String { switch self { case .task(let row): "task:\(row.id)"; case .ask(let need): "ask:\(need.id)" } }
        var at: String? { switch self { case .task(let row): row.need?.at; case .ask(let need): need.at } }
    }
    private var needItems: [NeedItem] { store.needsOrder.sorted(others.map(NeedItem.task) + asks.map(NeedItem.ask)) { $0.at } }
    private var activeProject: String? {
        store.activeProject ?? store.selectedProject ?? store.allProjects.first
    }

    var body: some View {
        VStack(spacing: 0) {
            if store.pendingLocalConsole != nil && !store.isAutoConnectingLocal && store.busyLabel == nil {
                LocalSignInStrip(method: store.isTouchIDEnabled ? store.touchIDLabel : nil,
                    authenticate: { Task { await store.signInWithTouchID() } },
                    enterPassword: { store.isSignInSheetOpen = true })
                    .disabled(store.signInBusy)
            } else if let notice = store.notice {
                noticeBar(notice)
            } else if !store.activeProfile.isDemo && store.client == nil {
                HStack(spacing: 10) {
                    if store.isAutoConnectingLocal || store.busyLabel != nil {
                        Image(systemName: "bolt.horizontal.circle").foregroundStyle(.secondary).accessibilityHidden(true)
                        Text(store.busyLabel ?? "Starting Local Toolroll…")
                            .font(.system(size: 12))
                            .foregroundStyle(ToolrollPalette.muted)
                    } else {
                        StatusGlyph(tone: .unknown)
                        Text("Local Toolroll isn't running.")
                            .font(.system(size: 12))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    Spacer()
                    if !store.isAutoConnectingLocal && store.busyLabel == nil {
                        Button {
                            Task { await store.startLocalEngine(silent: false) }
                        } label: {
                            Text("Start Toolroll")
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.onTint)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 5)
                                .background(
                                    RoundedRectangle(cornerRadius: DesignTokens.radiusMd).fill(ToolrollPalette.tint)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .workspaceStrip(ToolrollPalette.paper)
            }

            if store.showLeadConversation, let past = store.pastLeadChat {
                PastLeadConversationView(store: store, chat: past)
            } else if store.showLeadConversation {
                activeLeadCanvas
            } else {
                homeCanvas
            }
        }
        .background(ToolrollPalette.ground.opacity(0.45))
        .shelfPane(store, store.primaryShelf, focused: quickPromptFocused)
        .onAppear {
            if let pending = store.pendingComposerDraft, !pending.isEmpty {
                store.workDraftText = store.workDraftText.isEmpty ? pending : "\(store.workDraftText)\n\(pending)"
                store.pendingComposerDraft = nil
            }
            quickPromptFocused = true
            Task { await store.refreshLeadChat() }
        }
        .onChange(of: store.pendingComposerDraft) { _, pending in
            if let pending, !pending.isEmpty {
                store.workDraftText = store.workDraftText.isEmpty ? pending : "\(store.workDraftText)\n\(pending)"
                store.pendingComposerDraft = nil
            }
        }
        .onChange(of: store.composerFocusTick) { _, _ in
            quickPromptFocused = true
        }
    }

    private var activeLeadCanvas: some View {
        VStack(spacing: 0) {
            HStack {
                Button { store.openWorkHome() } label: { Label("Work", systemImage: "chevron.left") }
                    .buttonStyle(.plain)
                Spacer()
            }
            .overlay { Text(store.leadChat.leadName).font(.headline).accessibilityAddTraits(.isHeader) }
            .padding(.horizontal, 24)
            .padding(.vertical, 10)

            LeadTranscript(store: store, wide: true)

            composerDock
        }
    }

    private var composerDock: some View {
        VStack(alignment: .leading, spacing: 8) {
            if currentGear == .lead {
                LeadSendRecovery(store: store)
                if store.leadChat.canSend, let problem = store.leadChat.problem, !problem.isEmpty, problem != store.workDraft.problem {
                    Text(verbatim: problem).font(.callout).foregroundStyle(ToolrollPalette.danger)
                }
                let joined = LeadTranscriptLayout.joinedMessageIDs(messages: store.leadChat.messages, live: store.liveLeadTurn)
                let waiting = store.leadChat.queued.filter { $0.status == "queued" && !joined.contains($0.id) }
                if waiting.count > 1 {
                    let ids = waiting.map(\.id)
                    DisclosureGroup("Queued (\(waiting.count))") {
                        ScrollView {
                            ForEach(Array(waiting.enumerated()), id: \.element.id) { index, message in
                                HStack {
                                    LeadWaitingMessage(message: message)
                                    Button("Earlier") { Task { [sender = store.sender] in await store.moveLeadMessage(message.id, to: index - 1, expected: ids, from: sender) } }
                                        .disabled(index == 0)
                                    Button("Later") { Task { [sender = store.sender] in await store.moveLeadMessage(message.id, to: index + 1, expected: ids, from: sender) } }
                                        .disabled(index + 1 == ids.count)
                                }
                                .contentShape(Rectangle())
                                .draggable("toolroll-queue-\(message.id)")
                                .dropDestination(for: String.self) { items, _ in
                                    guard let id = ids.first(where: { items == ["toolroll-queue-\($0)"] }) else { return false }
                                    Task { [sender = store.sender] in await store.moveLeadMessage(id, to: index, expected: ids, from: sender) }
                                    return true
                                }
                            }
                        }.frame(maxHeight: 144)
                    }
                }
            }
            if currentGear == .lead || store.showLeadConversation { MacLiveShelf(store: store).equatable() }
            unifiedComposer
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 12)
        .frame(maxWidth: 848)
        .frame(maxWidth: .infinity)
    }

    private var homeCanvas: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 22) {
                HStack(alignment: .top) {
                    if needsTotal > 0 {
                        HStack(spacing: 6) {
                            Text("Needs you")
                            Text("\(needsTotal)")
                                .monospacedDigit()
                                .foregroundStyle(.tertiary)
                        }
                        .font(.headline)
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(.isHeader)
                    }
                    Spacer()
                    if store.forYou == nil, needsTotal > 1 { NeedsOrderMenu(order: $store.needsOrder) }
                    if needsTotal > 0, store.decideController.isEnabled {
                        Button { store.openDecideDeck() } label: {
                            Image(systemName: "rectangle.stack").frame(width: 32, height: 32)
                        }
                        .buttonStyle(.plain)
                        .background(ToolrollPalette.paper, in: Circle())
                        .accessibilityLabel("Open Decide deck").help("Open Decide deck")
                    }
                    Button { store.openLeadCanvas() } label: {
                        Image(systemName: "bubble.left.and.bubble.right").frame(width: 32, height: 32)
                    }
                    .buttonStyle(.plain)
                    .background(ToolrollPalette.paper, in: Circle())
                    .help("Open lead conversation")
                    .accessibilityLabel("Lead conversation")
                }
                if store.leadChat.pendingProposals > 0 || store.leadChat.busy {
                    Button { store.openLeadCanvas() } label: {
                        HStack {
                            Text(store.leadChat.leadName).font(.headline)
                            if store.leadChat.busy { working }
                            if store.leadChat.pendingProposals > 0 {
                                Text(store.leadChat.pendingProposals == 1 ? "Review proposal" : "Review \(store.leadChat.pendingProposals) proposals")
                            }
                            Image(systemName: "chevron.right")
                        }
                    }
                    .buttonStyle(.plain)
                }
                if let forYou = store.forYou { upFirst(forYou) } else if needsTotal > 0 { needsAttentionSection }
                if store.allProjects.isEmpty && !store.unconnectedGitRepos.isEmpty {
                    discoveredReposHomeCard
                }
                if hasActiveWork {
                    activeRunsSection
                }
                if !recentContinuityChats.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Recent chats").font(.headline)
                        VStack(spacing: 0) {
                            ForEach(recentContinuityChats) { thread in continuityChatRow(thread) }
                        }
                        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSheet))
                    }
                }
                if needsTotal == 0 && !hasActiveWork
                    && store.leadChat.pendingProposals == 0 && store.notice == nil && (store.client != nil || store.activeProfile.isDemo) {
                    Text("Nothing waiting on you").foregroundStyle(ToolrollPalette.muted)
                }
                ScrollView(.horizontal) {
                    compactQuotaBar
                }
                .scrollBounceBehavior(.basedOnSize)
            }
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, 24)
            .padding(.vertical, 26)
            .frame(maxWidth: 848, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { composerDock }
    }

    private var working: some View {
        WorkingLabel(animate: !reduceMotion && !WorkspaceThemeEngine.shared.config.reducedMotion)
    }

    private var recentContinuityChats: [AgentChatThread] {
        Array(
            store.filteredChatThreads
                .filter { !$0.messages.isEmpty && !store.runningChatThreadIds.contains($0.id) }
                .prefix(3)
        )
    }

    private func continuityChatRow(_ thread: AgentChatThread) -> some View {
        let preview = thread.messages.last(where: { $0.role == .assistant })?.text.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let firstLine = preview.components(separatedBy: .newlines).first ?? ""
        return Button {
            store.selectChatThread(thread.id)
        } label: {
            HStack(spacing: 10) {
                ProviderBrandGlyph(provider: thread.provider.rawValue, size: 20)
                    .frame(width: 14, height: 14)
                VStack(alignment: .leading, spacing: 2) {
                    Text(thread.title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                    Text(firstLine.isEmpty ? "\(thread.projectName) · \(thread.provider.label(for: thread.modelId))" : firstLine)
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 10)
                Text(thread.relativeAge)
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusMd, isSelected: false)
        }
        .buttonStyle(.plain)
    }

    private func noticeBar(_ notice: WorkbenchNotice) -> some View {
        HStack(spacing: 8) {
            Image(systemName: notice.kind == .refusal ? "xmark.circle.fill" : "info.circle")
            Text(notice.message)
                .font(.system(size: 12))
                .foregroundStyle(notice.kind == .refusal ? ToolrollPalette.danger : ToolrollPalette.ink)
            NoticeActionButton(store: store, notice: notice)
            Spacer()
            Button {
                store.notice = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 8)
        .workspaceStrip(ToolrollPalette.raised)
    }

    private var discoveredReposHomeCard: some View {
        let candidates = Array(store.unconnectedGitRepos.prefix(4))
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "folder.badge.plus")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Text("Found repositories on this Mac")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Spacer(minLength: 8)
                Button("Add folder…") {
                    store.pickAndAddLocalFolder()
                }
                .buttonStyle(.plain)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(ToolrollPalette.muted)
            }

            LazyVGrid(columns: [GridItem(.adaptive(minimum: 165), spacing: 8)], alignment: .leading, spacing: 8) {
                ForEach(candidates) { repo in
                    Button {
                        Task { [sender = store.sender] in await store.addLocalProject(path: repo.path, from: sender) }
                    } label: {
                        HStack(spacing: 7) {
                            Image(systemName: "plus.circle.fill")
                                .font(.system(size: 11.5))
                                .foregroundStyle(ToolrollPalette.live)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(repo.name)
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(ToolrollPalette.ink)
                                    .lineLimit(1)
                                if let branch = repo.branch, !branch.isEmpty {
                                    Text(branch)
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .lineLimit(1)
                                }
                            }
                            Spacer(minLength: 4)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                        .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(14)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSheet, style: .continuous))
    }

    private var unifiedComposer: some View {
        VStack(alignment: .leading, spacing: 10) {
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

            if currentGear == .lead { LeadComposerControls(store: store) }
            VoiceListeningPill(controller: VoiceDictationController.shared)

            if currentGear != .lead || store.leadChat.canSend || store.activeProfile.isDemo, let problem = store.workDraft.problem {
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

            HStack(alignment: .bottom, spacing: 8) {
                ComposerAttachMenuButton(demoMode: store.activeProfile.isDemo, compact: true) { incoming in
                    appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
                }

                TextField(
                    "Plan, ask, build…",
                    text: $store.workDraftText,
                    axis: .vertical
                )
                .textFieldStyle(.plain)
                .font(.system(size: 13.5))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(1...4)
                .focused($quickPromptFocused)
                .draftHistory(store: store, thread: "home", focused: quickPromptFocused, draft: $store.workDraft)
                .onSubmit { submitQuickPrompt() }
                .frame(minWidth: 120, minHeight: 28)
                .padding(.vertical, 3)

                ViewThatFits(in: .horizontal) {
                    composerSettings
                    HStack(spacing: 6) {
                        projectSelectorMenu.frame(maxWidth: 110)
                        gearSwitch
                    }
                    gearSwitch
                }
                .fixedSize(horizontal: true, vertical: false)

                if store.workDraft.isSending { working }

                VoiceMicButton(controller: VoiceDictationController.shared, compact: true)

                if store.showLeadConversation, store.leadIsWorking {
                    Button {
                        guard canStopFromKeyboard() else { return }
                        Task { [sender = store.sender] in await store.stopLeadTurn(from: sender) }
                    } label: {
                        Image(systemName: "stop.fill").font(.callout)
                            .frame(width: 28, height: 28)
                            .foregroundStyle(ToolrollPalette.ink)
                            .background(ToolrollPalette.raised, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(store.ownsEscape(store.primaryShelf) && !store.primaryShelf.capturesEscape ? .cancelAction : nil)
                    .accessibilityLabel("Stop")
                    .help(store.primaryShelf.capturesEscape ? "Stop" : "Stop (⎋)")
                    .disabled(!store.leadCanStop)
                }

                let sendDisabled = store.workDraft.isEmpty || store.workDraft.isSending
                    || (currentGear == .lead && !store.leadChat.canSend && !store.activeProfile.isDemo)
                Button { submitQuickPrompt() } label: {
                    Image(systemName: "arrow.up").font(.system(size: 12.5, weight: .bold))
                        .frame(width: 28, height: 28)
                        .foregroundStyle(sendDisabled ? ToolrollPalette.muted : ToolrollPalette.onTint)
                        .background(sendDisabled ? ToolrollPalette.raised : ToolrollPalette.tint, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(submitLabel)
                .help(submitLabel)
                .disabled(sendDisabled)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: store.workDraftAttachments.isEmpty ? DesignTokens.radiusComposer : DesignTokens.radiusXl, style: .continuous))
        .overlay {
            if isComposerDropTargeted {
                RoundedRectangle(cornerRadius: DesignTokens.radiusComposer, style: .continuous)
                    .strokeBorder(ToolrollPalette.live)
            }
        }
        .onComposerPaste(isActive: !store.activeProfile.isDemo && quickPromptFocused) { incoming in
            appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
        }
        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isComposerDropTargeted) { providers in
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

    private var composerSettings: some View {
        HStack(spacing: 8) {
            projectSelectorMenu.frame(maxWidth: 160)
            gearSwitch
            if currentGear == .task {
                planFirstToggle
            } else if currentGear == .chat {
                ChatModelMenu(store: store)
                chatEffortMenu
            }
        }
    }

    private var submitLabel: String {
        switch currentGear {
        case .lead:
            return "Ask \(store.leadChat.leadName)"
        case .chat:
            return "Chat"
        case .task:
            return store.workDraftPlanFirst ? "Plan" : "Build"
        }
    }

    private var gearSwitch: some View {
        Menu {
            Button("Ask the lead") { store.preferredOrchestrationMode = "lead" }
            Button("Direct chat") { store.preferredOrchestrationMode = "chat" }
            Button("New task") { store.preferredOrchestrationMode = "task" }
            Button("Manage workflows…") { store.isWorkflowListOpen = true }
            Button("New terminal", systemImage: "terminal") { store.openNewTerminal(project: activeProject) }
                .disabled(!store.supportsProjectTerminals)
            Divider()
            Menu("Lead prompts") {
                ForEach(["Catch me up on my tasks and chats", "What needs my attention?",
                         "Check my subscription usage and agents"], id: \.self) { prompt in
                    Button(prompt) { store.prepareLeadPrompt(prompt) }
                }
            }
            .disabled(!store.workDraft.isEmpty || store.workDraft.isSending)
        } label: {
            Text(currentGear == .task ? "New task" : submitLabel).font(.callout.weight(.medium)).lineLimit(1)
        }
        .menuStyle(.borderlessButton)
        .frame(maxWidth: 128)
        .accessibilityLabel("Send to")
        .accessibilityValue(submitLabel)
    }

    private var chatEffortMenu: some View {
        let efforts = store.directChatAvailableEfforts(provider: store.defaultChatProvider, modelId: store.defaultChatModelId)
        let current = efforts.contains(store.defaultChatEffort) ? store.defaultChatEffort : (efforts.first ?? "high")
        return Menu {
            Section("Reasoning Effort") {
                ForEach(efforts, id: \.self) { level in
                    Button {
                        store.setDefaultChatEffort(level)
                    } label: {
                        HStack {
                            Text(DirectChatEffortDisplay.label(for: level))
                            if current == level {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "dial.medium")
                    .font(.system(size: 10))
                    .foregroundStyle(ToolrollPalette.muted)
                Text(DirectChatEffortDisplay.label(for: current))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 8, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 8)
            .frame(height: 26)
            .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Reasoning effort level for \(store.directChatModelLabel(provider: store.defaultChatProvider, modelId: store.defaultChatModelId))")
    }

    private var planFirstToggle: some View {
        Button {
            store.workDraftPlanFirst.toggle()
        } label: {
            HStack(spacing: 4) {
                Image(systemName: store.workDraftPlanFirst ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 10))
                Text("Plan first")
                    .font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(store.workDraftPlanFirst ? ToolrollPalette.ink : ToolrollPalette.muted)
            .padding(.horizontal, 9)
            .frame(height: 26)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contentShape(Rectangle())
        .help("Approve plan and checks before the agent edits files")
    }

    private var projectSelectorMenu: some View {
        Menu {
            ForEach(store.allProjects, id: \.self) { project in
                Button {
                    store.activeProject = project
                } label: {
                    HStack {
                        Text(project)
                        if project == activeProject {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }
            if !store.unconnectedGitRepos.isEmpty {
                Divider()
                Menu("Found on this Mac (\(store.unconnectedGitRepos.count))") {
                    ForEach(store.unconnectedGitRepos.prefix(20)) { repo in
                        Button(repo.branch.map { "\(repo.name) (\($0))" } ?? repo.name) {
                            Task { [sender = store.sender] in await store.addLocalProject(path: repo.path, from: sender) }
                        }
                    }
                }
            }
            if !store.allProjects.isEmpty || !store.unconnectedGitRepos.isEmpty {
                Divider()
            }
            Button("Add Local Project…") {
                store.isAddProjectSheetOpen = true
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "folder")
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
                Text(activeProject ?? "Workspace")
                    .font(.system(size: 11.5, weight: .medium))
                    .tracking(-0.1)
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 9)
            .frame(height: 26)
            .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
    }

    @ViewBuilder
    private var compactQuotaBar: some View {
        let perProvider = ProviderLimit.tightestPerProvider(store.workRowsResponse.limits ?? [])
        let spend = store.workRowsResponse.spend?.todayLabel
        let gemini = store.geminiSubscription
        let hasAny = !perProvider.isEmpty || gemini != nil || spend != nil

        if hasAny {
            HStack(spacing: 14) {
                ForEach(perProvider, id: \.provider) { limit in
                    compactLimitItem(limit)
                }

                if let gemini, !perProvider.contains(where: { $0.provider == "gemini" }) {
                    HStack(spacing: 5) {
                        ProviderBrandGlyph(provider: "gemini", size: 20)
                        Text("Gemini")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(ToolrollPalette.muted)
                        StatusGlyph(tone: gemini.connected ? .finished : .unknown)
                        Text(gemini.connected ? (gemini.topModel ?? "Connected") : "Off")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(gemini.connected ? ToolrollPalette.ink : ToolrollPalette.muted)
                            .lineLimit(1)
                    }
                }

                if let spend {
                    Text(spend)
                        .font(.system(size: 11, weight: .semibold).monospacedDigit())
                        .foregroundStyle(ToolrollPalette.ink)
                }

                Spacer(minLength: 4)

                Button {
                    Task { await store.refreshSubscriptionUsage(silent: false) }
                } label: {
                    Group {
                        if store.isRefreshingUsage {
                            ProgressView()
                                .controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                    }
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(store.isRefreshingUsage)
                .help(refreshTooltip)
                .accessibilityLabel("Refresh subscription usage")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(ToolrollPalette.raised.opacity(0.55), in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        }
    }

    private func compactLimitItem(_ limit: ProviderLimit) -> some View {
        let now = Date()
        let percent = Int(limit.usedPercent.rounded())
        let reachedNow = limit.isReachedNow(now: now)
        let state = limit.resetState(now: now)
        let stale: Bool = { if case .passed = state { return true }; return false }()

        return HStack(spacing: 6) {
            ProviderBrandGlyph(provider: limit.provider, size: 20)
            Text(limit.providerLabel)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ToolrollPalette.muted)
            Text(stale ? "—" : "\(percent)%")
                .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                .foregroundStyle(reachedNow ? ToolrollPalette.danger : ToolrollPalette.ink)
            if !stale {
                ZStack(alignment: .leading) {
                    Rectangle().fill(ToolrollPalette.inputLine)
                    Rectangle()
                        .fill(reachedNow ? ToolrollPalette.danger : ToolrollPalette.ink)
                        .frame(width: 28 * CGFloat(max(0, min(100, percent))) / 100)
                }
                .frame(width: 28, height: 3.5)
            }
        }
        .help("\(limit.providerLabel) \(limit.windowLabel): \(stale ? "Checking…" : "\(percent)% used")")
    }

    private var refreshTooltip: String {
        if store.isRefreshingUsage { return "Checking Claude, Codex, and Gemini…" }
        if let at = store.lastUsageRefreshAt {
            let mins = max(0, Int(Date().timeIntervalSince(at) / 60))
            return mins == 0 ? "Refresh usage (updated just now)" : "Refresh usage (updated \(mins)m ago)"
        }
        return "Refresh Claude, Codex, and Gemini usage"
    }

    @ViewBuilder private func upFirst(_ forYou: ForYou) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            sectionLabel(forYou.labels.first)
            ForEach(forYou.groups, id: \.id) { group in
                ForYouCard(group, lead: group.id == forYou.groups.first?.id, folds: $store.forYouFolds,
                           act: { store.open(.task(group.id)) }, open: store.open)
                    .contextMenu { if let row = store.workRowsResponse.rows.first(where: { $0.id == group.id }) { TaskRowMenuItems(store: store, row: row) } }
            }
        }
        .onChange(of: forYou.groups, initial: true) { store.forYouFolds.keep(forYou.groups) }
        let items = needItems
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    sectionLabel(forYou.labels.other, count: forYou.others(shown: items.count))
                    Spacer()
                    if items.count > 1 { NeedsOrderMenu(order: $store.needsOrder) }
                }
                needsAttentionSection
            }
        }
    }

    private func sectionLabel(_ words: String, count: Int? = nil) -> some View {
        HStack(spacing: 6) {
            Text(verbatim: words)
            if let count { Text("\(count)").monospacedDigit().foregroundStyle(.tertiary) }
        }
        .font(.headline)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private var needsAttentionSection: some View {
        let items = needItems
        let current = items.first { $0.id == focusedCard } ?? items.first
        let key: [String]
        if case .task(let row) = current {
            key = reviewKey(row)
        } else {
            key = []
        }
        return HomePager(items, selection: $focusedCard, animate: !reduceMotion && !WorkspaceThemeEngine.shared.config.reducedMotion) { item in
            switch item {
            case .task(let row): decisionCard(row, detailsKey: key, visible: item.id == current?.id)
            case .ask(let need):
                if let id = need.turboThreadId {
                    Button { store.openTurboChat(id) } label: {
                        HomeDecisionLabel(title: "Allow this step?", decision: HomeDecision(kind: .decision, summary: store.turboTitle(need)),
                                          action: "Open chat", lead: store.forYou == nil, metadata: WorkMetadata(nil, project: need.project, age: need.age),
                                          tone: .needs, ink: ToolrollPalette.ink, muted: ToolrollPalette.muted, paper: ToolrollPalette.paper)
                    }
                    .buttonStyle(.plain)
                } else {
                    askRow(need)
                }
            }
        }
        .task(id: key) {
            reviewDetails = nil
            guard case .task(let row) = current, isReview(row), let client = store.client,
                  let steps = try? await client.fetchSteps(taskId: row.id),
                  steps.task.id == row.id, steps.task.title == row.title, let run = steps.review?.run,
                  row.need?.action?.homeRun == nil || row.need?.action?.homeRun == run,
                  !Task.isCancelled, client === store.client else { return }
            reviewDetails = (key, steps, nil, nil)
            async let resultRead = client.fetchTaskResult(taskId: row.id, runId: run)
            let diff = try? await client.fetchDiff(taskId: row.id, runId: run)
            guard !Task.isCancelled, client === store.client else { return }
            reviewDetails = (key, steps, diff, nil)
            guard diff?.current != false,
                  let result = try? await resultRead,
                  let shot = result.homeScreenshot(task: row.id, run: run),
                  !Task.isCancelled, client === store.client,
                  let data = try? await client.fetchAuthenticatedBytes(path: shot.url),
                  !Task.isCancelled, client === store.client else { return }
            reviewDetails = (key, steps, diff, HomeFigure(data: data, caption: shot.caption))
        }
        .task(id: deckKey) {
            deck = []
            let client = store.client
            let demo = store.activeProfile.isDemo
            guard !others.isEmpty else { return }
            let response = demo ? DemoFixtures.decideDeck : (try? await client?.fetchDecideDeck())
            guard !Task.isCancelled, store.client === client, demo == store.activeProfile.isDemo else { return }
            deckClient = client.map(ObjectIdentifier.init)
            demoDeck = demo
            deck = response?.cards ?? []
        }
    }

    private func reviewKey(_ row: WorkRow) -> [String] {
        [store.pageSessionID.uuidString, row.id, row.title, row.need?.at ?? "", row.need?.action?.href ?? "",
         row.group, row.check?.rawValue ?? "", row.problem ?? ""]
    }

    private var deckKey: [String] {
        let client = store.client.map { String(describing: ObjectIdentifier($0)) } ?? ""
        return [client, String(store.activeProfile.isDemo)] + others.flatMap { row in
            [row.id, row.title, row.need?.at ?? "", row.need?.action?.href ?? "",
             row.group, row.check?.rawValue ?? "", row.problem ?? ""]
        }
    }

    private func isReview(_ row: WorkRow) -> Bool {
        row.group == "review" || row.need?.ask == "review"
    }

    private func decisionCard(_ row: WorkRow, detailsKey: [String], visible: Bool) -> some View {
        let review = isReview(row)
        let action = row.need?.question != nil ? "Answer" : review ? Vocabulary.Verbs.openResult :
            row.need?.ask == "approve" || row.chip == "Plan ready" ? Vocabulary.Verbs.reviewPlan : "Open task"
        let details = reviewDetails?.key == detailsKey && reviewDetails?.steps.task.id == row.id ? reviewDetails : nil
        let steps = details?.steps
        let run = steps?.review?.run
        let sameWorkspace = deckClient == store.client.map(ObjectIdentifier.init) && demoDeck == store.activeProfile.isDemo
        let card = sameWorkspace ? deck.first { $0.taskId == row.id } : nil
        let preview = card?.homePreview(task: row.id, title: row.title, at: row.need?.at, result: review, run: run ?? row.need?.action?.homeRun)
        let check = row.checkSummary(steps: steps)
        let failed = check.tone == .failed || preview?.facts.contains("Checks failed") == true
        let blockers = steps?.review?.accept.blockers ?? []
        let problem = row.problem ?? blockers.first
        let issue = row.check ?? steps?.check
        let build = steps?.cards.first { $0.key == "build" && $0.state == "done" }?.sentence
        let message = failed ? "Review the failed checks before continuing." : "Check the latest result."
        let summary = row.need?.question?.text ?? problem
            ?? (failed || issue != nil ? message : row.homeSummary(preview: preview?.summary ?? build))
        var facts = preview?.facts ?? []
        if let run { facts.append("Build #\(run)") }
        if let chip = row.chip, chip.hasPrefix("PR #") { facts.append(chip) }
        let failures = failed ? steps?.cards.filter { $0.key == "checks" && $0.state == "stuck" }.map(\.sentence) ?? [] : []
        let decision = HomeDecision(kind: row.status == .failed || row.group == "unblock" || problem != nil ? .attention : .decision,
                                    summary: summary, facts: facts,
                                    caveats: (preview?.caveats ?? []) + blockers.filter { $0 != summary },
                                    check: failed ? .failed : issue,
                                    passed: check.tone == .finished ? check.label : nil,
                                    pr: steps?.finish?.run == run ? steps?.finish?.pr : nil, failures: failures)
        let totals = run.flatMap { details?.diff?.homeChanges(task: row.id, run: $0) }
        let changes = review ? totals : store.liveTile(forTaskId: row.id)?.homeChanges(for: row)
        let inline = store.isLocalSession && store.client != nil && (row.need?.ask == "approve" || row.need?.ask == "answer")
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                Task { await store.selectTask(row.id) }
            } label: {
                HomeDecisionLabel(title: row.title, decision: decision, action: inline ? nil : action, lead: store.forYou == nil,
                                  metadata: WorkMetadata(changes, project: row.project, age: row.age, pr: decision.pr),
                                  tone: failed || row.status == .failed ? .failed : .needs, ready: review, figure: details?.figure,
                                  ink: ToolrollPalette.ink, muted: ToolrollPalette.muted,
                                  paper: .clear)
            }
            .buttonStyle(.plain)
            .contextMenu { TaskRowMenuItems(store: store, row: row) }
            if inline, let client = store.client {
                HomeTaskActions(store: store, client: client, row: row, visible: visible, lead: store.forYou == nil)
                    .id([String(describing: ObjectIdentifier(client)), row.id, row.need?.at ?? "", row.need?.action?.href ?? ""])
            }
            if review, let run, let client = store.client {
                ResultProofLine(client: client, task: row.id, run: run)
                    .padding([.horizontal, .bottom], 16)
            }
        }
        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSheet))
    }

    private var activeRunsSection: some View {
        let active = running + queued
        let chats = activeChats
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("In progress").font(.headline)
                Spacer()
                Button { store.openLiveFleet() } label: {
                    Image(systemName: "square.grid.2x2").frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .background(ToolrollPalette.paper, in: Circle())
                .accessibilityLabel("Agents").help(store.agentsHelp)
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(active) { row in
                    taskRow(row)
                }
                ForEach(chats) { thread in
                    runningChatRow(thread)
                }
            }
            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSheet))
        }
    }

    private func runningChatRow(_ thread: AgentChatThread) -> some View {
        Button {
            store.selectChatThread(thread.id)
        } label: {
            HStack(spacing: 10) {
                StatusGlyph(tone: .running)
                    .frame(width: 14, height: 14)
                VStack(alignment: .leading, spacing: 2) {
                    Text(thread.title)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                    Text("\(thread.projectName) · \(thread.provider.label(for: thread.modelId))")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 10)
                Text("Working").font(.footnote).foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusMd, isSelected: false)
        }
        .buttonStyle(.plain)
    }

    private func taskRow(_ row: WorkRow) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            taskRowButton(row)
            if let waits = row.waitsFor {
                WaitsForText(waits) { store.open(.task($0)) }
                    .font(.footnote).foregroundStyle(ToolrollPalette.muted)
                    .padding(.horizontal, 12).padding(.top, -6).padding(.bottom, 10)
            }
        }
        .toolrollHoverSurface(cornerRadius: DesignTokens.radiusMd, isSelected: false)
        .contextMenu { TaskRowMenuItems(store: store, row: row) }
    }

    private func taskRowButton(_ row: WorkRow) -> some View {
        Button {
            Task { await store.selectTask(row.id) }
        } label: {
            HStack(spacing: 10) {
                StatusGlyph(tone: row.displayTone)
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    metadata(row).foregroundStyle(ToolrollPalette.muted)
                    if let overlap = row.fileOverlap {
                        Text(verbatim: overlap).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 10)
                if row.check != nil {
                    Text(row.checkSummary(steps: nil).label).foregroundStyle(ToolrollPalette.muted)
                } else if row.status == .running && store.liveTile(forTaskId: row.id)?.isPaused != true {
                    let tile = store.liveTile(forTaskId: row.id)
                    let line = tile?.isActive == true ? tile?.activityText ?? tile?.statusLabel : nil
                    Text(verbatim: line ?? "Task running").font(.footnote).foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(2)
                } else if row.waitsFor == nil {
                    Text(row.status == .running ? "Paused" : row.word).foregroundStyle(ToolrollPalette.muted)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func askRow(_ need: NeedRow) -> some View {
        let heading = need.title?.isEmpty == false
            ? need.title!
            : (need.line ?? need.ask ?? need.reason ?? "Waiting on you")
        let canDismiss = need.id.hasPrefix("harness-problem:")
        let decision = HomeDecision(kind: canDismiss || need.ask == "wrong" ? .attention : .note,
                                    summary: need.line ?? need.reason)
        return VStack(alignment: .leading, spacing: 6) {
            HomeDecisionLabel(title: heading, decision: decision, action: nil,
                              metadata: WorkMetadata(nil, project: need.project, age: need.age),
                              tone: need.ask == "wrong" ? .failed : .needs,
                              ink: ToolrollPalette.ink, muted: ToolrollPalette.muted, paper: ToolrollPalette.paper)
            if let quote = need.agentQuote {
                let byLine = (quote.count ?? 1) > 1
                    ? "\(quote.attribution) (\(quote.count ?? 1) reports)"
                    : quote.attribution
                HStack(alignment: .top, spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(verbatim: byLine)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(ToolrollPalette.muted)
                        Text(verbatim: quote.text)
                            .font(.system(size: 12))
                            .foregroundStyle(ToolrollPalette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.vertical, 6)
                .padding(.horizontal, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                .padding([.horizontal, .bottom], 16)
            }
            if canDismiss {
                Button("Dismiss") {
                    Task { [sender = store.sender] in await store.dismissHarnessProblem(needId: need.id, from: sender) }
                }
                .buttonStyle(KitButtonStyle())
                .accessibilityIdentifier("harness.dismiss")
                .padding([.horizontal, .bottom], 16)
            } else if flowCardRef(href: need.action?.href) != nil {
                Button("Decide") {
                    Task { await store.openFlowDecision(href: need.action?.href) }
                }
                .buttonStyle(KitButtonStyle(.primary))
                .padding([.horizontal, .bottom], 16)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSheet))
    }

    private func metadata(_ row: WorkRow) -> WorkMetadata {
        WorkMetadata(store.liveTile(forTaskId: row.id)?.homeChanges(for: row), project: row.project, age: row.age)
    }

    private func submitQuickPrompt() {
        let project = activeProject
        switch currentGear {
        case .lead:
            if store.submitLeadDraft(store.homeDraft, project: project) != nil { store.openLeadCanvas() }
        case .task:
            store.submitTaskDraft(store.homeDraft, project: project, planFirst: store.workDraftPlanFirst)
        case .chat:
            let sender = store.sender, chats = sender.chats
            guard let sent = chats.home.begin(destination: store.chatDestination(project)) else { return }
            Task {
                let outcome = await store.startChatThread(prompt: sent.text, project: project, attachments: sent.attachments, requestID: sent.key, fromHome: true, from: sender)
                chats.home.finish(sent, outcome)
            }
        }
    }
}

struct LeadActivityLine: View {
    let turn: LiveLeadTurn?

    var body: some View {
        LiveShelfTime { now in
            let words = turn?.status.isEmpty == false ? turn!.status : "Thinking…"
            KineticThinkingRow(label: ChatReplyWords.timedStatus(words, started: turn?.stepStartedAt, now: now))
                .monospacedDigit()
        }
    }
}

struct LeadSendRecovery: View {
    let store: WorkbenchStore

    var body: some View {
        let chat = store.leadChat
        if !chat.canSend && !store.activeProfile.isDemo {
            VStack(alignment: .leading, spacing: 6) {
                Text(chat.problem ?? "Chat is unavailable.")
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
                if let recovery = chat.recovery {
                    ViewThatFits(in: .horizontal) {
                        HStack { actions(recovery) }
                        VStack(alignment: .leading) { actions(recovery) }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                } else if chat.problem == nil {
                    refresh
                }
            }
        }
    }

    private var refresh: some View {
        Button("Refresh") { Task { await store.refreshLeadChat() } }
    }

    @ViewBuilder private func actions(_ recovery: String) -> some View {
        switch recovery {
        case "projects": Button("Open projects") { store.openInBrowser(path: "/projects") }
        case "lead": Button("Lead settings") { store.showSettings(.agents) }
        case "people": Button("People") { store.openInBrowser(path: "/people") }
        case "demo": Button("Start Toolroll") { store.openInBrowser(path: "/chat") }
        default: Button("Open chat") { store.openInBrowser(path: "/chat") }
        }
        refresh
    }
}

struct MacWorkflowSheet: View {
    let store: WorkbenchStore
    var project: String? = nil
    var card: LeadChatCard? = nil
    var workflowID: String? = nil
    var templatesOnly = false
    @State private var editsWorkflows = false
    var close: (() -> Void)? = nil
    @State private var signedIn: Bool?
    @State private var client: ToolrollClient?
    @State private var say: WorkflowSay?
    @Environment(\.dismiss) private var dismiss

    private static func saying(_ client: ToolrollClient) -> WorkflowSay {
        WorkflowSay(ask: { try await client.workflowSay($0) }, read: { try await client.workflowSay($0) },
                    microphone: { AnyView(VoiceBoxButton(text: $0)) }, listening: { AnyView(VoiceListeningPill()) },
                    quiet: { VoiceDictationController.shared.stopListening() })
    }

    private func finish() {
        if let close { close() } else { dismiss() }
    }

    private func openRun(_ href: String) {
        if href.hasPrefix("/t/") {
            let taskId = String(href.dropFirst(3)).split(separator: "?").first.map(String.init) ?? ""
            if !taskId.isEmpty {
                Task { await store.selectTask(taskId) }
                return
            }
        }
        store.openInBrowser(path: href)
    }

    var body: some View {
        let demo = store.activeProfile.isDemo
        Group {
            if demo {
                WorkflowSheet(proposal: card?.id, load: { _, _ in .example }, preview: { .example($0) },
                              confirm: { input, _ in .example(input) },
                              openEdit: { _, id in try WorkflowEdit.example(id) }, save: { .example($0) },
                              workflowID: workflowID, templatesOnly: templatesOnly,
                              onOpenRun: { href in openRun(href) }, close: close)
            } else if signedIn == nil {
                ProgressView().padding().task {
                    client = store.client
                    say = client.map(Self.saying)
                    if card == nil {
                        if workflowID != nil || templatesOnly { editsWorkflows = true }
                        else { editsWorkflows = await client?.supportsWorkflowEditing() ?? false }
                    }
                    signedIn = await client?.canConfirmWorkflow ?? false
                }
            } else if let client, store.isLocalSession {
                WorkflowSheet(project: store.resolvedProjectPath(for: project), proposal: card?.id,
                              load: { try await client.workflowList(project: $0, offset: $1) },
                              preview: { input in
                                  do { return try await client.workflowReview(input) }
                                  catch ToolrollClientError.refused(let message) where message.contains("hidden characters") {
                                      throw WorkflowProblem.hiddenText
                                  }
                              },
                              confirm: { try await client.workflowConfirm($0, review: $1) },
                              openEdit: editsWorkflows ? {
                                  let edit = try await client.workflowOpen(project: $0, id: $1)
                                  say?.available = edit.says == true
                                  return edit
                              } : nil,
                              save: { input in
                                  let result = try await client.workflowSave(input)
                                  Task { await store.refreshAll() }
                                  return result
                              },
                              say: say, workflowID: workflowID, templatesOnly: templatesOnly,
                              signIn: signedIn == false ? { finished in
                                  let session = store.pageSessionID
                                  return AnyView(SignInPasswordSheet(store: store, finished: { success in
                                      guard store.pageSessionID == session else { return }
                                      finished(success)
                                  }))
                              } : nil,
                              dismissDraft: card.map { draft in { _ = Task { [sender = store.sender] in await store.dismissLeadProposal(draft, from: sender) } } },
                              onOpenRun: { href in openRun(href) }, close: close)
            } else {
                VStack {
                    Text("Sign in on the Mac running Toolroll to use workflows.")
                    Button("Done") { finish() }
                }.padding()
            }
        }.onChange(of: store.pageSessionID) { _, _ in finish() }
    }
}
