import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct WorkHomeView: View {
    @Bindable var store: WorkbenchStore
    @State private var isComposerDropTargeted = false
    @FocusState private var quickPromptFocused: Bool
    @State private var deck: [DecideCard] = []
    @State private var deckClient: ObjectIdentifier?
    @State private var demoDeck = false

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

    var waiting: [WorkRow] { store.filteredRows.filter { $0.rank == 0 || $0.status == .needs || $0.need != nil } }
    var running: [WorkRow] { store.runningRows.filter { $0.rank != 0 && $0.need == nil } }
    private var queued: [WorkRow] { store.queuedRows.filter { $0.rank != 0 && $0.need == nil } }
    private var activeChats: [AgentChatThread] { store.filteredChatThreads.filter { store.runningChatThreadIds.contains($0.id) } }
    private var hasActiveWork: Bool { !running.isEmpty || !queued.isEmpty || !activeChats.isEmpty }
    private var asks: [NeedRow] { store.workRowsResponse.needs.flatMap(\.rows) }
    private var needsTotal: Int { waiting.count + asks.count }
    private enum NeedItem: Identifiable {
        case task(WorkRow), ask(NeedRow)
        var id: String { switch self { case .task(let row): "task:\(row.id)"; case .ask(let need): "ask:\(need.id)" } }
        var at: String? { switch self { case .task(let row): row.need?.at; case .ask(let need): need.at } }
    }
    private var needItems: [NeedItem] { store.needsOrder.sorted(waiting.map(NeedItem.task) + asks.map(NeedItem.ask)) { $0.at } }
    private var activeProject: String? {
        store.activeProject ?? store.selectedProject ?? store.allProjects.first
    }

    var body: some View {
        VStack(spacing: 0) {
            if let notice = store.notice {
                noticeBar(notice)
                HairlineDivider()
            } else if !store.activeProfile.isDemo && store.client == nil {
                HStack(spacing: 10) {
                    if store.isAutoConnectingLocal || store.busyLabel != nil {
                        ProgressView()
                            .controlSize(.mini)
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
                                .foregroundStyle(ToolrollPalette.onSignal)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 5)
                                .background(
                                    RoundedRectangle(cornerRadius: NativeTokens.Radius.md).fill(ToolrollPalette.signal)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(ToolrollPalette.paper)
                HairlineDivider()
            }

            if store.showLeadConversation {
                activeLeadCanvas
            } else {
                homeCanvas
            }
        }
        .background(ToolrollPalette.ground)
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
                Button { store.openWorkHome() } label: { Label("Home", systemImage: "chevron.left") }
                    .buttonStyle(.plain)
                Spacer()
                Text(store.leadChat.leadName).font(.headline)
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 10)

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        ForEach(store.leadChat.messages) { msg in
                            if msg.id == store.newestOperatorLeadMessageId {
                                TimelineView(.periodic(from: .now, by: 1.0)) { context in
                                    let secondsLeft = msg.takeBackRemainingSeconds(now: context.date)
                                    LeadMessageRow(
                                        message: msg,
                                        account: store.activeProfile.account,
                                        leadName: store.leadChat.leadName,
                                        wide: true,
                                        canTakeBack: secondsLeft > 0,
                                        takeBackSecondsLeft: secondsLeft,
                                        isTakingBack: store.isTakingBackLeadMessage,
                                        onTakeBack: {
                                            Task { _ = await store.takeBackLeadMessage(messageId: msg.id) }
                                        },
                                        onSelectAskOption: { option in
                                            Task { _ = await store.sendLeadMessage(option) }
                                        },
                                        onConfirmProposal: { card in
                                            Task { await store.confirmLeadProposal(card) }
                                        },
                                        onDismissProposal: { card in
                                            Task { await store.dismissLeadProposal(card) }
                                        },
                                        onOpenLink: { link in
                                            Task { await store.openLeadLink(link) }
                                        }
                                    )
                                }
                                .id(msg.id)
                            } else {
                                LeadMessageRow(
                                    message: msg,
                                    account: store.activeProfile.account,
                                    leadName: store.leadChat.leadName,
                                    wide: true,
                                    onSelectAskOption: { option in
                                        Task { _ = await store.sendLeadMessage(option) }
                                    },
                                    onConfirmProposal: { card in
                                        Task { await store.confirmLeadProposal(card) }
                                    },
                                    onDismissProposal: { card in
                                        Task { await store.dismissLeadProposal(card) }
                                    },
                                    onOpenLink: { link in
                                        Task { await store.openLeadLink(link) }
                                    }
                                )
                                .id(msg.id)
                            }
                        }

                        if store.leadChat.busy || store.liveLeadTurn != nil {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 8) {
                                    KineticThinkingRow(
                                        provider: "lead",
                                        label: (store.liveLeadTurn?.status.isEmpty == false ? store.liveLeadTurn!.status : "\(store.leadChat.leadName) is thinking…")
                                    )
                                    Spacer(minLength: 6)
                                    if store.liveLeadTurn?.turnId != nil {
                                        Button {
                                            Task { await store.stopLeadTurn() }
                                        } label: {
                                            HStack(spacing: 4) {
                                                Image(systemName: "stop.fill")
                                                    .font(.system(size: 9))
                                                Text("Stop")
                                                    .font(.system(size: 11, weight: .semibold))
                                            }
                                            .foregroundStyle(ToolrollPalette.ink)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 4)
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }

                                if let tools = store.liveLeadTurn?.tools, !tools.isEmpty {
                                    FlowChipStrip(tools: tools)
                                }

                                if let partial = store.liveLeadTurn?.text, !partial.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    Text(partial)
                                        .font(.system(size: 13.5))
                                        .foregroundStyle(ToolrollPalette.ink)
                                        .textSelection(.enabled)
                                        .padding(10)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.card, style: .continuous))
                                        .overlay(RoundedRectangle(cornerRadius: NativeTokens.Radius.card, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                                }
                            }
                            .padding(.horizontal, 2)
                            .id(LeadMessageRow.thinkingId)
                        }

                        Color.clear
                            .frame(height: 1)
                            .id("lead-bottom-anchor")
                    }
                    .padding(.horizontal, 28)
                    .padding(.top, 20)
                    .padding(.bottom, 18)
                    .frame(maxWidth: 800, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                .onAppear {
                    scrollLeadToBottom(proxy, animated: false)
                }
                .onChange(of: store.leadChat.messages.count) { _, _ in
                    scrollLeadToBottom(proxy, animated: true)
                }
                .onChange(of: store.leadChat.busy) { _, _ in
                    scrollLeadToBottom(proxy, animated: true)
                }
            }

            composerDock
        }
    }

    private var composerDock: some View {
        VStack(alignment: .leading, spacing: 8) {
            if currentGear == .lead, let problem = store.leadChat.problem, !problem.isEmpty,
               problem != store.workDraft.problem {
                Text(verbatim: problem).font(.callout).foregroundStyle(ToolrollPalette.danger)
            }
            unifiedComposer
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 12)
        .frame(maxWidth: 848)
        .frame(maxWidth: .infinity)
    }

    private func scrollLeadToBottom(_ proxy: ScrollViewProxy, animated: Bool) {
        if animated && !WorkspaceThemeEngine.shared.config.reducedMotion {
            withAnimation(.easeOut(duration: 0.18)) {
                proxy.scrollTo("lead-bottom-anchor", anchor: .bottom)
            }
        } else {
            proxy.scrollTo("lead-bottom-anchor", anchor: .bottom)
        }
    }

    private var homeCanvas: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 22) {
                HStack(spacing: 12) {
                    HomeGreeting().foregroundStyle(ToolrollPalette.ink)
                    Spacer(minLength: 0)
                    Button { store.openLeadCanvas() } label: {
                        Image(systemName: "bubble.left.and.bubble.right").frame(width: 32, height: 32)
                    }
                    .homeIconButton()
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
                if needsTotal > 0 { needsAttentionSection }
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
                        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.sheet))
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
        WorkingLabel(animate: !WorkspaceThemeEngine.shared.config.reducedMotion)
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
            .toolrollHoverSurface(cornerRadius: NativeTokens.Radius.md, isSelected: false)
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
        .background(ToolrollPalette.raised)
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
                        Task { await store.addLocalProject(path: repo.path) }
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
                        .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.md, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: NativeTokens.Radius.md, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
                        .contentShape(RoundedRectangle(cornerRadius: NativeTokens.Radius.md, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(14)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.sheet, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: NativeTokens.Radius.sheet, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
    }

    private var unifiedComposer: some View {
        VStack(alignment: .leading, spacing: 10) {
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
                "Plan, ask, build…",
                text: $store.workDraftText,
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .font(.system(size: 14.5))
            .foregroundStyle(ToolrollPalette.ink)
            .lineLimit(1...6)
            .focused($quickPromptFocused)
            .onSubmit { submitQuickPrompt() }
            .padding(.horizontal, 2)
            .padding(.top, 2)

            HStack(spacing: 8) {
                ComposerAttachMenuButton(demoMode: store.activeProfile.isDemo, compact: true) { incoming in
                    appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
                }

                ViewThatFits(in: .horizontal) {
                    composerSettings
                    ScrollView(.horizontal) { composerSettings }
                        .scrollIndicators(.hidden)
                }

                Spacer(minLength: 0)
                if store.workDraft.isSending { working }

                VoiceMicButton(controller: VoiceDictationController.shared, compact: true)

                Button { submitQuickPrompt() } label: {
                    Image(systemName: "arrow.up").font(.body.bold())
                        .frame(width: 32, height: 32)
                        .foregroundStyle(ToolrollPalette.inverseInk)
                        .background(ToolrollPalette.ink, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(submitLabel)
                .help(submitLabel)
                .disabled(
                    store.workDraft.isEmpty || store.workDraft.isSending
                        || (currentGear == .lead && !store.leadChat.canSend && !store.activeProfile.isDemo)
                )
            }
        }
        .padding(13)
        .homeGlass()
        .overlay {
            if isComposerDropTargeted || quickPromptFocused {
                RoundedRectangle(cornerRadius: NativeTokens.Radius.sheet)
                    .strokeBorder(isComposerDropTargeted ? ToolrollPalette.live : ToolrollPalette.inputLine)
            }
        }
        .onComposerPaste(isActive: !store.activeProfile.isDemo && quickPromptFocused) { incoming in
            appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
        }
        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isComposerDropTargeted) { providers in
            ComposerDropHelper.handleDrop(
                providers: providers,
                onFolderDropped: { folderURL in
                    guard !store.activeProfile.isDemo else { return }
                    store.pendingDroppedFolderURL = folderURL
                },
                onAttachments: { incoming in
                    appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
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
                            Task { await store.addLocalProject(path: repo.path) }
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
        let spend = store.workRowsResponse.spend
        let showSpend = (spend?.todayUsd ?? 0) > 0.004
        let gemini = store.geminiSubscription
        let hasAny = !perProvider.isEmpty || gemini != nil || showSpend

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

                if showSpend, let spend {
                    HStack(spacing: 4) {
                        Text("Today")
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted)
                        Text(spend.todayUsd, format: .currency(code: "USD"))
                            .font(.system(size: 11, weight: .semibold).monospacedDigit())
                            .foregroundStyle(ToolrollPalette.ink)
                    }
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
            .background(ToolrollPalette.raised.opacity(0.55), in: RoundedRectangle(cornerRadius: NativeTokens.Radius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: NativeTokens.Radius.card, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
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

    private var needsAttentionSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(needsTotal == 1 ? "1 thing needs you" : "\(needsTotal) things need you")
                    .font(.headline)
                Spacer()
                if needsTotal > 1 { NeedsOrderMenu(order: $store.needsOrder) }
                if store.decideController.isEnabled {
                    Button { store.openDecideDeck() } label: {
                        Image(systemName: "rectangle.stack").frame(width: 32, height: 32)
                    }
                    .homeIconButton().accessibilityLabel("Open Decide deck").help("Open Decide deck")
                }
            }
            LazyVGrid(columns: [GridItem(needsTotal == 1 ? .flexible() : .adaptive(minimum: 300), spacing: 14, alignment: .topLeading)], spacing: 14) {
                ForEach(needItems) { item in
                    switch item {
                    case .task(let row): decisionCard(row)
                    case .ask(let need):
                        askRow(need)
                            .padding(6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.sheet))
                    }
                }
            }
            .task(id: deckKey) {
                deck = []
                let client = store.client
                let demo = store.activeProfile.isDemo
                guard !waiting.isEmpty else { return }
                let response = demo ? DemoFixtures.decideDeck : (try? await client?.fetchDecideDeck())
                guard !Task.isCancelled, store.client === client, demo == store.activeProfile.isDemo else { return }
                deckClient = client.map(ObjectIdentifier.init)
                demoDeck = demo
                deck = response?.cards ?? []
            }
        }
    }

    private var deckKey: [String] {
        let client = store.client.map { String(describing: ObjectIdentifier($0)) } ?? ""
        return [client, String(store.activeProfile.isDemo)] + waiting.map { "\($0.id):\($0.need?.at ?? ""):\($0.group)" }
    }

    private func decisionCard(_ row: WorkRow) -> some View {
        let question = row.need?.question?.text
        let review = row.group == "review" || row.need?.ask == "review"
        let action = question != nil ? "Answer" : review ? "Open result" :
            row.need?.ask == "approve" || row.chip == "Plan ready" ? "Review plan" : "Open task"
        let issue = row.check != nil ? row.checkSummary(steps: nil).label : row.status == .failed ? row.word : row.problem
        let sameWorkspace = deckClient == store.client.map(ObjectIdentifier.init) && demoDeck == store.activeProfile.isDemo
        let card = sameWorkspace ? deck.first { $0.taskId == row.id } : nil
        let preview = card?.homePreview(task: row.id, title: row.title, at: row.need?.at, result: review)
        let summary = row.homeSummary(preview: preview?.summary)
        let evidence = issue ?? preview?.evidence ?? (row.detail == summary ? row.chip : row.detail)
        return Button {
            Task { await store.selectTask(row.id) }
        } label: {
            HomeDecisionLabel(title: row.title, decision: summary, evidence: evidence,
                              action: action, metadata: metadata(row), tone: row.displayTone.workTone,
                              ink: ToolrollPalette.ink, muted: ToolrollPalette.muted,
                              paper: ToolrollPalette.paper, onInk: ToolrollPalette.inverseInk)
        }
        .buttonStyle(.plain)
        .contextMenu { TaskRowMenuItems(store: store, row: row) }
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
                .homeIconButton().accessibilityLabel("Live fleet").help("Live fleet")
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(active) { row in
                    if row.id != active.first?.id { HairlineDivider() }
                    taskRow(row)
                }
                ForEach(chats) { thread in
                    if !active.isEmpty || thread.id != chats.first?.id { HairlineDivider() }
                    runningChatRow(thread)
                }
            }
            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.sheet))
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
                working
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .toolrollHoverSurface(cornerRadius: NativeTokens.Radius.md, isSelected: false)
        }
        .buttonStyle(.plain)
    }

    private func taskRow(_ row: WorkRow) -> some View {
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
                }
                Spacer(minLength: 10)
                if row.check != nil {
                    Text(row.checkSummary(steps: nil).label).foregroundStyle(ToolrollPalette.muted)
                } else if row.status == .running && store.liveTile(forTaskId: row.id)?.isPaused != true {
                    working
                } else {
                    Text(row.status == .running ? "Paused" : row.word).foregroundStyle(ToolrollPalette.muted)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
            .toolrollHoverSurface(cornerRadius: NativeTokens.Radius.md, isSelected: false)
        }
        .buttonStyle(.plain)
        .contextMenu { TaskRowMenuItems(store: store, row: row) }
    }

    private func askRow(_ need: NeedRow) -> some View {
        let heading = need.title?.isEmpty == false
            ? need.title!
            : (need.line ?? need.ask ?? need.reason ?? "Waiting on you")
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                StatusGlyph(tone: .needs)
                Text(verbatim: heading)
                    .font(.system(size: 13, weight: need.agentQuote != nil ? .medium : .regular))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(2)
                Spacer()
                if need.id.hasPrefix("harness-problem:") {
                    Button("Dismiss") {
                        Task { await store.dismissHarnessProblem(needId: need.id) }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }
            if let quote = need.agentQuote {
                let byLine = (quote.count ?? 1) > 1
                    ? "\(quote.attribution) (\(quote.count ?? 1) reports)"
                    : quote.attribution
                HStack(alignment: .top, spacing: 8) {
                    Rectangle()
                        .fill(ToolrollPalette.line)
                        .frame(width: 2)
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
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.sm, style: .continuous))
                .padding(.leading, 16)
            }
            if let line = need.line ?? need.reason, line != heading, !line.isEmpty {
                Text(verbatim: line)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 16)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, need.agentQuote != nil ? 10 : 8)
        .frame(minHeight: 42)
    }

    private func metadata(_ row: WorkRow) -> WorkMetadata {
        WorkMetadata(store.liveTile(forTaskId: row.id)?.homeChanges(for: row), project: row.project, age: row.age)
    }

    private func submitQuickPrompt() {
        let project = activeProject
        switch currentGear {
        case .lead:
            if store.submitLeadDraft($store.workDraft, project: project) != nil { store.openLeadCanvas() }
        case .task:
            store.submitTaskDraft($store.workDraft, project: project, planFirst: store.workDraftPlanFirst)
        case .chat:
            let target = ["chat", project, store.defaultChatProvider.rawValue, store.defaultChatModelId, store.defaultChatEffort]
            guard let sent = store.workDraft.begin(destination: target) else { return }
            Task {
                let problem = await store.startChatThread(prompt: sent.text, project: project, attachments: sent.attachments, homeRequestID: sent.key)
                store.workDraft.finish(sent, error: problem)
            }
        }
    }
}
