import AppKit
import struct ToolrollShared.HomePriority
import struct ToolrollShared.LiveShelfModel
import struct ToolrollShared.StepFinish
import SwiftUI
import ToolrollCore
import struct ToolrollRoadmapUI.ResultProofLine
import enum ToolrollShared.ChatReplyWords
import enum ToolrollShared.SendSetup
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
    @State private var showingPages = false
    @State private var isComposerDropTargeted = false
    @FocusState private var quickPromptFocused: Bool
    @State private var deck: [DecideCard] = []
    @State private var deckClient: ObjectIdentifier?
    @State private var demoDeck = false
    @State private var interacting = false
    @State private var editing = false
    @State private var workflows = TaskWorkflowSelection()
    @State private var receipt: String?
    @State private var crew = CrewChatModel()
    @State private var composerDockHeight: CGFloat = 120
    @State private var homeSlashIndex: Int = 0
    @State private var homeSlashDismissed: String? = nil
    @State private var swarmRoster = SwarmRoster()
    @State private var showingModePopover = false
    @State private var showingProjectPopover = false
    private var workflowProject: String? { store.resolvedProjectPath(for: activeProject) ?? activeProject }
    @State private var workingVisible = false
    private func repeatsWorking(_ lanes: [LiveShelfModel.Lane]) -> Bool {
        guard workingVisible, !lanes.isEmpty else { return false }
        let tasks = Set((running + queued).map(\.id))
        let chats = Set(activeChats.map(\.id))
        return lanes.allSatisfy { lane in
            switch lane.thread {
            case .task(let id): tasks.contains(id)
            case .direct(let id): chats.contains(id)
            }
        }
    }

    private var agents: [LiveShelfModel.Lane] { MacLiveShelf(store: store).model.agents }
    @State private var reviews: [String: (key: [String], steps: StepCardsResponse, diff: ResultDiffResponse?, figure: HomeFigure?)] = [:]

    private enum ComposerGear: String {
        case lead
        case crew
        case chat
        case task, workflow
    }

    private var currentGear: ComposerGear {
        switch store.preferredOrchestrationMode {
        case "swarm", "crew": return .crew
        case "chat": return .chat
        case "task": return .task
        case "workflow": return .workflow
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
    private var needsTotal: Int { store.forYou == nil ? waiting.count + asks.count : store.needsCount }
    private enum NeedItem: Identifiable, Equatable {
        case task(WorkRow), ask(NeedRow)
        var id: String { switch self { case .task(let row): "task:\(row.id)"; case .ask(let need): "ask:\(need.id)" } }
        var at: String? { switch self { case .task(let row): row.need?.at; case .ask(let need): need.at } }
    }
    private var needItems: [NeedItem] { store.needsOrder.sorted(store.needsRows.map(NeedItem.task) + asks.map(NeedItem.ask)) { $0.at } }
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
        .background(ToolrollPalette.isThemed ? ToolrollPalette.ground : ToolrollPalette.ground.opacity(0.45))
        .shelfPane(store, store.primaryShelf, focused: quickPromptFocused)
        .onAppear {
            if let pending = store.pendingComposerDraft, !pending.isEmpty {
                store.workDraftText = store.workDraftText.isEmpty ? pending : "\(store.workDraftText)\n\(pending)"
                store.pendingComposerDraft = nil
            }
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
                Spacer(minLength: DesignTokens.spaceSm)
                Text(store.leadChat.leadName).font(DesignTokens.typeHeadline).lineLimit(1).accessibilityAddTraits(.isHeader)
                Spacer(minLength: DesignTokens.spaceSm)
            }
            .pageColumn()
            .padding(.vertical, DesignTokens.spaceXs)

            ZStack(alignment: .bottom) {
                LeadTranscript(store: store, crew: crew, wide: true, bottomInset: composerDockHeight + 16)

                composerDock
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerDockHeight = max(84, $0) }
                    .padding(.bottom, 10)
            }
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
            if store.showLeadConversation {
                MacShelfRow(store: store, lead: currentGear == .lead && crewBox?.agent == nil) {
                    projectSelectorMenu
                }
            }
            else {
                let lanes = agents
                HomeAgents(lanes, compact: repeatsWorking(lanes), open: { lane in
                    switch lane.thread {
                    case .direct(let id):
                        store.splitPane(axis: .horizontal, content: .agentChat(threadId: id))
                    case .task(let id):
                        Task { await store.selectTask(id) }
                    }
                }, send: agentAction)
                    .id(store.accountMark)
                    .onAppear { store.mountedShelves += 1 }
                    .onDisappear { store.mountedShelves = max(0, store.mountedShelves - 1) }
                if let receipt {
                    let filed = receipt.hasPrefix(WorkbenchStore.leadReceipt)
                    Button(receipt.isEmpty || filed ? "Sent · Open Lead" : "Started · Open thread") {
                        if receipt.isEmpty { store.openLeadCanvas() }
                        else if filed { store.openFiledLead(receipt) }
                        else if flowCardRef(href: receipt) != nil { Task { await store.openFlowDecision(href: receipt) } }
                        else { Task { await store.selectTask(receipt) } }
                    }.buttonStyle(.link).accessibilityIdentifier("home.receipt")
                }
            }
            unifiedComposer
        }
        .padding(.vertical, 12)
        .pageColumn()
    }

    private var homeCanvas: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                HStack(spacing: DesignTokens.spaceSm) {
                    Text("For you").font(DesignTokens.typeLargeTitle).fixedSize().accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                    projectSelectorMenu.frame(maxWidth: 160)
                    HomeCrewTitleSlot { store.openLeadCanvas() }
                    Button {
                        if store.resolvedProjectPath(for: activeProject) != nil { showingPages = true }
                        else { store.openCanvas(for: activeProject) }
                    } label: {
                        Image(systemName: "doc.on.doc").frame(width: DesignTokens.targetDesktop, height: DesignTokens.targetDesktop)
                    }
                    .accessibilityLabel("Pages").help("Pages")
                    .sheet(isPresented: $showingPages) {
                        if let repo = store.resolvedProjectPath(for: activeProject) {
                            CanvasPageLibrary(store: store, repo: repo).id(repo)
                        }
                    }
                    Menu {
                        if needsTotal > 1 { NeedsOrderMenu(order: $store.needsOrder) }
                        if needsTotal > 0, store.decideController.isEnabled {
                            Button("Open Decide deck") { store.openDecideDeck() }
                        }
                        Button("Lead conversation") { store.openLeadCanvas() }
                        Button("New task") {
                            store.chats.newTask.prefill = \.home
                            store.isNewTaskSheetOpen = true
                        }
                        composerMenuItems
                    } label: {
                        Image(systemName: "ellipsis").frame(width: DesignTokens.targetDesktop, height: DesignTokens.targetDesktop)
                    }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                    .accessibilityLabel("More").help("More")
                }
                .buttonStyle(.plain)
                if store.client != nil || store.activeProfile.isDemo || !needItems.isEmpty { needsAttentionSection }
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
                if store.allProjects.isEmpty && !store.unconnectedGitRepos.isEmpty {
                    discoveredReposHomeCard
                }
                if hasActiveWork {
                    activeRunsSection
                        .onGeometryChange(for: Bool.self) { geometry in
                            guard let viewport = geometry.bounds(of: .scrollView) else { return false }
                            return viewport.minY <= 0 && viewport.maxY >= geometry.size.height
                        } action: { workingVisible = $0 }
                        .onDisappear { workingVisible = false }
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
                if !store.settledRows.isEmpty {
                    DisclosureGroup("Done", isExpanded: $store.isSettledExpanded) {
                        ForEach(store.settledRows) { row in taskRow(row) }
                    }
                }
                ScrollView(.horizontal) {
                    compactQuotaBar
                }
                .scrollBounceBehavior(.basedOnSize)
            }
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.top, 26)
            .padding(.bottom, composerDockHeight + 30)
            .pageColumn()
        }
        .background(ToolrollPalette.isThemed ? ToolrollPalette.ground : DesignTokens.surfaceField)
        .homeTracking($interacting)
        .onReceive(NotificationCenter.default.publisher(for: NSText.didBeginEditingNotification)) { _ in editing = true }
        .onReceive(NotificationCenter.default.publisher(for: NSText.didEndEditingNotification)) { _ in editing = false }
        .onChange(of: store.accountMark) { receipt = nil; workflows = TaskWorkflowSelection() }
        .overlay(alignment: .bottom) {
            composerDock
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerDockHeight = max(84, $0) }
                .padding(.bottom, 10)
        }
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
        WorkbenchNoticeBanner(store: store, notice: notice)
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

    private var homeSlashMatches: [SlashCommandItem] {
        guard homeSlashDismissed != store.workDraftText,
              let q = SlashCommandItem.query(in: store.workDraftText) else { return [] }
        return SlashCommandItem.filter(SlashCommandItem.homeCommands(includeWorkspace: true), query: q)
    }

    private func applyHomeSlashCommand(_ item: SlashCommandItem) {
        homeSlashDismissed = nil
        homeSlashIndex = 0
        switch item.name {
        case "terminal":
            store.workDraftText = ""
            if !store.isBottomTerminalOpen { store.toggleBottomTerminal() }
        case "canvas":
            store.workDraftText = ""
            store.openCanvas(for: activeProject)
        case "agents":
            store.workDraftText = ""
            store.openLiveFleet()
        case "settings":
            store.workDraftText = ""
            ToolrollWindowCoordinator.shared.openSettingsWindow?()
        case "new":
            store.workDraftText = ""
            store.isNewTaskSheetOpen = true
        case "swarm":
            store.preferredOrchestrationMode = "swarm"
            store.workDraftText = ""
            quickPromptFocused = true
        case "goal":
            store.preferredOrchestrationMode = "task"
            store.workDraftPlanFirst = true
            store.workDraftText = ""
            quickPromptFocused = true
        case "workflow":
            store.preferredOrchestrationMode = "workflow"
            store.workDraftText = ""
            quickPromptFocused = true
        case "task":
            store.preferredOrchestrationMode = "task"
            store.workDraftText = ""
            quickPromptFocused = true
        case "chat":
            store.preferredOrchestrationMode = "chat"
            store.workDraftText = ""
            quickPromptFocused = true
        default:
            store.workDraftText = "/\(item.name) "
            quickPromptFocused = true
        }
    }

    private var unifiedComposer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !homeSlashMatches.isEmpty {
                SlashCommandMenu(
                    items: homeSlashMatches,
                    selectedIndex: homeSlashIndex,
                    onSelect: { applyHomeSlashCommand($0) },
                    onDismiss: { homeSlashDismissed = store.workDraftText }
                )
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            unifiedComposerCard
        }
    }

    private var unifiedComposerCard: some View {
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

            VoiceListeningPill(controller: VoiceDictationController.shared)
            if currentGear == .workflow, let project = workflowProject {
                TaskWorkflowField(workflows, project: project, source: store.taskSource, customize: nil)
                    .task(id: project) { await workflows.load(store.taskSource, project: project) }
            }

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

            if let crewBox { CrewRecipientLine(crew: crew, box: crewBox) }

            if store.showLeadConversation {
                messageLine
            } else {
                homePromptField
                homeToolbarRow
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background {
            ZStack {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(.ultraThinMaterial)
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill((store.showLeadConversation ? ToolrollPalette.field : ToolrollPalette.paper).opacity(0.72))
            }
        }
        .overlay {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(
                    isComposerDropTargeted ? ToolrollPalette.live : Color.primary.opacity(0.12),
                    lineWidth: isComposerDropTargeted ? 1.5 : 0.75
                )
        }
        .shadow(color: Color.black.opacity(0.22), radius: 18, x: 0, y: 6)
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

    private var homePromptField: some View {
        TextField(
            currentGear == .lead ? crewBox?.placeholder ?? "Message Lead"
                : currentGear == .crew ? "Describe the work for a multi-agent swarm…"
                : currentGear == .chat ? "Message \(store.defaultChatProvider.displayName)…"
                : "Describe the task…",
            text: $store.workDraftText,
            axis: .vertical
        )
        .textFieldStyle(.plain)
        .font(.system(size: 14))
        .foregroundStyle(ToolrollPalette.ink)
        .lineLimit(1...6)
        .focused($quickPromptFocused)
        .accessibilityIdentifier("work.prompt")
        .draftHistory(store: store, thread: "home", focused: quickPromptFocused, draft: $store.workDraft)
        .onChange(of: store.workDraftText) { _, next in
            homeSlashIndex = 0
            if next != homeSlashDismissed { homeSlashDismissed = nil }
        }
        .onKeyPress(.downArrow) {
            guard !homeSlashMatches.isEmpty else { return .ignored }
            homeSlashIndex = (homeSlashIndex + 1) % homeSlashMatches.count
            return .handled
        }
        .onKeyPress(.upArrow) {
            guard !homeSlashMatches.isEmpty else { return .ignored }
            homeSlashIndex = (homeSlashIndex - 1 + homeSlashMatches.count) % homeSlashMatches.count
            return .handled
        }
        .onKeyPress(.tab) {
            guard !homeSlashMatches.isEmpty else { return .ignored }
            let safe = max(0, min(homeSlashIndex, homeSlashMatches.count - 1))
            applyHomeSlashCommand(homeSlashMatches[safe])
            return .handled
        }
        .onKeyPress(.escape) {
            guard !homeSlashMatches.isEmpty else { return .ignored }
            homeSlashDismissed = store.workDraftText
            return .handled
        }
        .onSubmit {
            if !homeSlashMatches.isEmpty {
                let safe = max(0, min(homeSlashIndex, homeSlashMatches.count - 1))
                applyHomeSlashCommand(homeSlashMatches[safe])
            } else {
                submitQuickPrompt()
            }
        }
        .modifier(CrewDraftFollow(crew: crew, text: $store.workDraftText) { quickPromptFocused = true })
        .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
        .padding(.horizontal, 2)
        .padding(.top, 2)
    }

    private var homeToolbarRow: some View {
        HStack(alignment: .center, spacing: 8) {
            ComposerAttachMenuButton(demoMode: store.activeProfile.isDemo, compact: true) { incoming in
                appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
            }

            HomeModes($store.preferredOrchestrationMode)
            if currentGear == .task { planFirstToggle }
            if currentGear == .chat { ChatModelMenu(store: store); chatEffortMenu }

            Spacer(minLength: 8)

            if currentGear == .crew {
                MacSwarmRosterChip(store: store, roster: $swarmRoster)
            } else if currentGear == .lead, store.modelsRead.canChange {
                let scope = store.activeProfile.isDemo ? "installation" : (store.resolvedProjectPath(for: store.selectedProject) ?? "installation")
                MacLeadModel(store: store, scope: scope, onDemand: true).equatable().id(scope).id(store.accountMark)
            }

            if store.workDraft.isSending { working }

            VoiceMicButton(controller: VoiceDictationController.shared, compact: true)

            let sendDisabled = (currentGear == .workflow && (!workflows.ready(workflowProject) || workflows.preset == nil))
                || store.workDraft.isEmpty || store.workDraft.isSending
                || (currentGear == .lead && !store.leadChat.canSend && !store.activeProfile.isDemo) || crewBox?.sends == false
            Button { submitQuickPrompt() } label: {
                Image(systemName: "arrow.up").font(.system(size: 13, weight: .bold))
                    .frame(width: 30, height: 30)
                    .foregroundStyle(sendDisabled ? ToolrollPalette.muted : ToolrollPalette.onTint)
                    .background(sendDisabled ? ToolrollPalette.raised : ToolrollPalette.tint, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("home.send")
            .accessibilityLabel(submitLabel)
            .help(submitLabel)
            .sendSetupMenu(currentGear == .chat || crewBox?.agent != nil || crewBox?.crew != nil ? nil : { submitQuickPrompt(setup: $0) })
            .disabled(sendDisabled)
        }
    }

    private var messageLine: some View {
        HStack(alignment: .bottom, spacing: 8) {
            ComposerAttachMenuButton(demoMode: store.activeProfile.isDemo, compact: true) { incoming in
                appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
            }
            .composerLine()

            TextField(
                currentGear == .lead ? crewBox?.placeholder ?? "Message Lead" : "Describe the task…",
                text: $store.workDraftText,
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .font(.system(size: 13.5))
            .foregroundStyle(ToolrollPalette.ink)
            .lineLimit(1...4)
            .focused($quickPromptFocused)
            .accessibilityIdentifier("work.prompt")
            .draftHistory(store: store, thread: "home", focused: quickPromptFocused, draft: $store.workDraft)
            .onChange(of: store.workDraftText) { _, next in
                homeSlashIndex = 0
                if next != homeSlashDismissed { homeSlashDismissed = nil }
            }
            .onKeyPress(.downArrow) {
                guard !homeSlashMatches.isEmpty else { return .ignored }
                homeSlashIndex = (homeSlashIndex + 1) % homeSlashMatches.count
                return .handled
            }
            .onKeyPress(.upArrow) {
                guard !homeSlashMatches.isEmpty else { return .ignored }
                homeSlashIndex = (homeSlashIndex - 1 + homeSlashMatches.count) % homeSlashMatches.count
                return .handled
            }
            .onKeyPress(.tab) {
                guard !homeSlashMatches.isEmpty else { return .ignored }
                let safe = max(0, min(homeSlashIndex, homeSlashMatches.count - 1))
                applyHomeSlashCommand(homeSlashMatches[safe])
                return .handled
            }
            .onKeyPress(.escape) {
                guard !homeSlashMatches.isEmpty else { return .ignored }
                homeSlashDismissed = store.workDraftText
                return .handled
            }
            .onSubmit {
                if !homeSlashMatches.isEmpty {
                    let safe = max(0, min(homeSlashIndex, homeSlashMatches.count - 1))
                    applyHomeSlashCommand(homeSlashMatches[safe])
                } else {
                    submitQuickPrompt()
                }
            }
            .modifier(CrewDraftFollow(crew: crew, text: $store.workDraftText) { quickPromptFocused = true })
            .frame(minWidth: 120)
            .composerLine()

            if store.showLeadConversation { composerSettings.composerLine() }
            if store.workDraft.isSending { working.composerLine() }

            VoiceMicButton(controller: VoiceDictationController.shared, compact: true).composerLine()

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
                .composerLine()
            }

            let sendDisabled = (currentGear == .workflow && (!workflows.ready(workflowProject) || workflows.preset == nil))
                || store.workDraft.isEmpty || store.workDraft.isSending
                || (currentGear == .lead && !store.leadChat.canSend && !store.activeProfile.isDemo) || crewBox?.sends == false
            Button { submitQuickPrompt() } label: {
                Image(systemName: "arrow.up").font(.system(size: 12.5, weight: .bold))
                    .frame(width: 28, height: 28)
                    .foregroundStyle(sendDisabled ? ToolrollPalette.muted : ToolrollPalette.onTint)
                    .background(sendDisabled ? ToolrollPalette.raised : ToolrollPalette.tint, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("home.send")
            .accessibilityLabel(submitLabel)
            .help(submitLabel)
            .sendSetupMenu(currentGear == .chat || crewBox?.agent != nil || crewBox?.crew != nil ? nil : { submitQuickPrompt(setup: $0) })
            .disabled(sendDisabled)
            .composerLine()
        }
    }

    private var composerSettings: some View {
        HStack(spacing: 6) {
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
            if let box = crewBox {
                if box.crew != nil { return "Everyone" }
                if box.agent != nil { return box.placeholder ?? "Message agent" }
                if !box.sends { return "Choose recipient" }
            }
            return "Ask \(store.leadChat.leadName)"
        case .crew:
            return "Start swarm"
        case .chat:
            return "Chat"
        case .workflow: return "Start workflow"
        case .task:
            return store.workDraftPlanFirst ? "Plan" : "Build"
        }
    }

    @ViewBuilder private var composerMenuItems: some View {
        if store.showLeadConversation {
            Button("Ask the lead", systemImage: "sparkles") {
                store.preferredOrchestrationMode = "lead"
                if crew.active || crew.choice != nil { crew.choose(.lead) }
            }
        }
        Button("Direct chat", systemImage: "bubble.left.and.bubble.right") { store.preferredOrchestrationMode = "chat" }
        if store.showLeadConversation { Button("New task", systemImage: "hammer") { store.preferredOrchestrationMode = "task" } }
        Divider()
        Button("Manage workflows…", systemImage: "flowchart") { store.isWorkflowListOpen = true }
        Button("New terminal", systemImage: "terminal") { store.openNewTerminal(project: activeProject) }
            .disabled(!store.supportsProjectTerminals)
        Divider()
        Menu("Lead prompts", systemImage: "text.quote") {
            ForEach(["Catch me up on my tasks and chats", "What needs my attention?",
                     "Check my subscription usage and agents"], id: \.self) { prompt in
                Button(prompt) { store.prepareLeadPrompt(prompt) }
            }
        }
        .disabled(!store.workDraft.isEmpty || store.workDraft.isSending)
    }

    private var gearSwitch: some View {
        Button {
            showingModePopover.toggle()
        } label: {
            HStack(spacing: 4) {
                Text(crewBox?.agent == nil ? submitLabel : "Agent")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(ToolrollPalette.tint)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.tint.opacity(0.85))
            }
            .padding(.horizontal, 9)
            .frame(height: 26)
            .background(
                showingModePopover ? ToolrollPalette.raised : Color.clear,
                in: Capsule()
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityLabel("Send to")
        .accessibilityValue(submitLabel)
        .popover(isPresented: $showingModePopover, arrowEdge: .top) {
            ComposerModePopover(
                showLeadConversation: store.showLeadConversation,
                currentGear: store.preferredOrchestrationMode,
                supportsTerminals: store.supportsProjectTerminals,
                promptsDisabled: !store.workDraft.isEmpty || store.workDraft.isSending,
                onSelectLead: {
                    store.preferredOrchestrationMode = "lead"
                    if crew.active || crew.choice != nil { crew.choose(.lead) }
                    showingModePopover = false
                },
                onSelectChat: {
                    store.preferredOrchestrationMode = "chat"
                    showingModePopover = false
                },
                onSelectTask: {
                    store.preferredOrchestrationMode = "task"
                    showingModePopover = false
                },
                onManageWorkflows: {
                    showingModePopover = false
                    store.isWorkflowListOpen = true
                },
                onNewTerminal: {
                    showingModePopover = false
                    store.openNewTerminal(project: activeProject)
                },
                onSelectPrompt: { prompt in
                    showingModePopover = false
                    store.prepareLeadPrompt(prompt)
                }
            )
        }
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
        Button {
            showingProjectPopover.toggle()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "folder")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                Text(activeProject ?? "Workspace")
                    .font(.system(size: 12, weight: .medium))
                    .tracking(-0.1)
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 11)
            .frame(height: 30)
            .frame(maxWidth: 200)
            .shelfPillSurface()
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityIdentifier("composer.project")
        .accessibilityLabel("Project")
        .accessibilityValue(activeProject ?? "Workspace")
        .popover(isPresented: $showingProjectPopover, arrowEdge: .top) {
            ComposerProjectPopover(
                projects: store.allProjects,
                activeProject: activeProject,
                unconnectedRepos: Array(store.unconnectedGitRepos.prefix(20)),
                onSelectProject: { project in
                    store.activeProject = project
                    showingProjectPopover = false
                },
                onAddRepo: { path in
                    showingProjectPopover = false
                    Task { [sender = store.sender] in await store.addLocalProject(path: path, from: sender) }
                },
                onAddLocal: {
                    showingProjectPopover = false
                    store.isAddProjectSheetOpen = true
                }
            )
        }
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

                if let gemini, !perProvider.contains(where: { $0.provider == "gemini" || $0.provider == "antigravity" }) {
                    Button {
                        store.showSettings(.agents)
                    } label: {
                        HStack(spacing: 5) {
                            ProviderBrandGlyph(provider: "antigravity", size: 20)
                            Text("Antigravity")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                            StatusGlyph(tone: gemini.connected ? .finished : .unknown)
                            Text(gemini.connected ? (gemini.topModel ?? "Connected") : "Settings")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(gemini.connected ? ToolrollPalette.ink : ToolrollPalette.muted)
                                .lineLimit(1)
                        }
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .help(gemini.connected ? (gemini.topModel ?? "Gemini connected") : "Manage Antigravity in Settings")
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
        .fixedSize(horizontal: true, vertical: false)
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

    private func priority(_ item: NeedItem) -> HomePriority {
        switch item {
        case .task(let row):
            let group = store.forYou?.groups.first { $0.id == row.id }
            return HomePriority(item.id, ask: row.need?.ask ?? group?.kind.rawValue, at: item.at ?? group?.at,
                                question: row.need?.question != nil, blocked: row.status == .failed || row.check == .failed || row.problem != nil ||
                                row.group == "unblock" || group?.kind == .failed, review: isReview(row))
        case .ask(let need):
            return HomePriority(item.id, ask: need.ask, at: need.at, question: need.question != nil)
        }
    }

    private var needsAttentionSection: some View {
        let items = needItems
        return HomeStack(items, lanes: agents, paused: interacting || editing || (quickPromptFocused && !store.workDraft.isEmpty),
                         priority: priority) { item, first in
            switch item {
            case .task(let row):
                decisionCard(row, detailsKey: reviewKey(row), visible: first)
                if let group = store.forYou?.groups.first(where: { $0.id == row.id }) {
                    ForEach(store.forYouFolds.items(group).dropFirst(), id: \.id) { child in
                        ForYouItemView(child, of: group, lead: false, folds: $store.forYouFolds,
                                       act: { store.open(.task(group.id)) }, open: store.open)
                    }
                }
            case .ask(let need):
                if let id = need.turboThreadId {
                    Button { store.openTurboChat(id) } label: {
                        HomeDecisionLabel(title: "Allow this step?", decision: HomeDecision(kind: .decision, summary: store.turboTitle(need)),
                                          action: "Open chat", lead: first, metadata: WorkMetadata(nil, project: need.project, age: need.age),
                                          tone: .needs, ink: ToolrollPalette.ink, muted: ToolrollPalette.muted, paper: ToolrollPalette.paper)
                    }.buttonStyle(.plain)
                } else if need.id.hasPrefix("harness-problem:") || flowCardRef(href: need.action?.href) != nil {
                    askRow(need)
                } else {
                    Button {
                        if store.opensHere(need) { store.openAsk(need) }
                        else { store.openInBrowser(path: need.action?.href ?? need.href ?? "/") }
                    } label: { askLabel(need, action: need.action?.label ?? "Open", lead: first) }
                    .buttonStyle(.plain).accessibilityIdentifier("home.ask.open")
                }
            }
        }
        .id(store.accountMark)
        .onChange(of: store.forYou?.groups, initial: true) { _, groups in store.forYouFolds.keep(groups ?? []) }
        .task(id: deckKey) {
            let keep = Set(items.map(\.id))
            reviews = reviews.filter { keep.contains("task:" + $0.key) }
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

    private func loadEvidence(_ row: WorkRow, key: [String], hero: Bool) async {
            guard isReview(row), let client = store.client,
                  let steps = try? await client.fetchSteps(taskId: row.id),
                  steps.task.id == row.id, steps.task.title == row.title,
                  !Task.isCancelled, client === store.client else { return }
            guard row.need?.action?.homeRun == nil || row.need?.action?.homeRun == steps.review?.run else { return }
            reviews[row.id] = (key, steps, nil, nil)
            guard hero, let run = steps.review?.run else { return }
            async let resultRead = client.fetchTaskResult(taskId: row.id, runId: run)
            let diff = try? await client.fetchDiff(taskId: row.id, runId: run)
            guard !Task.isCancelled, client === store.client else { return }
            reviews[row.id] = (key, steps, diff, nil)
            guard diff?.current != false, let result = try? await resultRead,
                  let shot = result.homeScreenshot(task: row.id, run: run),
                  !Task.isCancelled, client === store.client,
                  let data = try? await client.fetchAuthenticatedBytes(path: shot.url),
                  !Task.isCancelled, client === store.client else { return }
            reviews[row.id] = (key, steps, diff, HomeFigure(data: data, caption: shot.caption))
    }

    private func reviewKey(_ row: WorkRow) -> [String] {
        [store.pageSessionID.uuidString, row.id, row.title, row.need?.at ?? "", row.need?.action?.href ?? "",
         row.group, row.check?.rawValue ?? "", row.problem ?? ""]
    }

    private var deckKey: [String] {
        let client = store.client.map { String(describing: ObjectIdentifier($0)) } ?? ""
        return [client, String(store.activeProfile.isDemo)] + waiting.flatMap { row in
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
        let reviewDetails = reviews[row.id]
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
            ?? (failed || issue != nil ? message : row.need?.ask == "approve" && store.isLocalSession ? nil : row.homeSummary(preview: preview?.summary ?? build))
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
        let snapshot = steps.flatMap { MergeConfirmation(steps: $0, session: store.terminalStore.sessionGeneration, row: row, diff: details?.diff) }
        let merge = store.isLocalSession && snapshot != nil
        let inline = store.isLocalSession && store.client != nil && (row.need?.ask == "approve" || row.need?.ask == "answer")
        let ready = merge && steps?.finish?.anyway == nil && !failed && row.status != .failed && problem == nil
        let prefix = ready ? "Ready to merge · " : inline && row.need?.ask == "approve" ? "Plan ready · " : ""
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                Task { await store.selectTask(row.id) }
            } label: {
                HomeDecisionLabel(title: prefix + row.title, decision: decision, action: inline || merge ? nil : action, lead: visible,
                                  metadata: WorkMetadata(changes, project: row.project, age: row.age, pr: decision.pr),
                                  tone: failed || row.status == .failed ? .failed : .needs, ready: ready,
                                  compactPlan: inline && row.need?.ask == "approve" && summary == nil && preview?.caveats.isEmpty != false,
                                  ink: ToolrollPalette.ink, muted: ToolrollPalette.muted,
                                  paper: .clear)
            }
            .buttonStyle(.plain)
            .contextMenu { TaskRowMenuItems(store: store, row: row) }
            if merge, let snapshot, let client = store.client {
                HomeMerge(store: store, client: client, title: row.title, snapshot: snapshot, ready: ready)
                    .id(detailsKey)
                    .padding([.horizontal, .bottom], DesignTokens.spaceLg)
            }
            if inline, let client = store.client {
                HomeTaskActions(store: store, client: client, row: row, visible: true, lead: visible, preload: true)
                    .id([String(describing: ObjectIdentifier(client)), row.id, row.need?.ask ?? ""])
            }
            if review, let run, let client = store.client {
                ResultProofLine(client: client, task: row.id, run: run, figure: details?.figure)
                    .padding(.horizontal, DesignTokens.spaceLg).padding(.bottom, DesignTokens.spaceXs)
            }
        }
        .background(!visible && row.need?.question != nil ? DesignTokens.surfaceQuestion : ToolrollPalette.paper,
                    in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card))
        .task(id: detailsKey + [String(visible)]) { if review { await loadEvidence(row, key: detailsKey, hero: visible) } }
    }

    private var activeRunsSection: some View {
        let active = running + queued
        let chats = activeChats
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Working").font(DesignTokens.typeHeadline)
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

    private func askLabel(_ need: NeedRow, action: String? = nil, lead: Bool = true) -> some View {
        let heading = need.title?.isEmpty == false
            ? need.title!
            : (need.line ?? need.ask ?? need.reason ?? "Waiting on you")
        let decision = HomeDecision(kind: need.id.hasPrefix("harness-problem:") || need.ask == "wrong" ? .attention : .note,
                                    summary: need.line ?? need.reason)
        return HomeDecisionLabel(title: heading, decision: decision, action: action, lead: lead,
                                 metadata: WorkMetadata(nil, project: need.project, age: need.age),
                                 tone: need.ask == "wrong" ? .failed : .needs,
                                 ink: ToolrollPalette.ink, muted: ToolrollPalette.muted, paper: ToolrollPalette.paper)
    }

    private func askRow(_ need: NeedRow) -> some View {
        let canDismiss = need.id.hasPrefix("harness-problem:")
        return VStack(alignment: .leading, spacing: 6) {
            askLabel(need)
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

    private func agentAction(_ lane: LiveShelfModel.Lane, note: String?) async throws -> String {
        guard agents.contains(where: { $0.id == lane.id && $0.thread == lane.thread && $0.task == lane.task }) else {
            throw ToolrollClientError.refused("The agent changed. Choose it again.")
        }
        switch lane.thread {
        case .task(let root):
            let task = lane.task ?? root
            guard let client = store.client, store.isLocalSession, let run = lane.run else {
                throw ToolrollClientError.refused("Open this task to check the current run.")
            }
            if let note {
                return try await client.steerTask(taskId: task, note: note, liveRun: run)
            }
            let words = try await client.stopTask(taskId: task, runId: run)
            if store.client === client { await store.refreshAll() }
            return words
        case .direct(let id):
            return try await store.actOnDirectChat(id, note: note)
        }
    }

    private var crewBox: CrewBox? {
        guard store.showLeadConversation, currentGear == .lead else { return nil }
        return crew.box(store.workDraftText, files: !store.workDraftAttachments.isEmpty)
    }

    private func submitQuickPrompt(setup: SendSetup? = nil) {
        let project = activeProject
        receipt = nil
        let raw = store.workDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.hasPrefix("/") {
            let parts = raw.dropFirst().split(maxSplits: 1, whereSeparator: \.isWhitespace)
            let cmd = parts.first.map { String($0).lowercased() } ?? ""
            let rest = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
            switch cmd {
            case "terminal", "canvas", "agents", "settings", "new":
                applyHomeSlashCommand(SlashCommandItem(name: cmd, description: "", kind: .workspace))
                return
            case "swarm":
                store.preferredOrchestrationMode = "swarm"
                if rest.isEmpty { store.workDraftText = ""; quickPromptFocused = true; return }
                store.workDraftText = rest
                store.submitLeadDraft(store.homeDraft, project: project, setup: setup ?? .both, onSent: { receipt = "" })
                return
            case "goal":
                store.preferredOrchestrationMode = "task"
                store.workDraftPlanFirst = true
                if rest.isEmpty { store.workDraftText = ""; quickPromptFocused = true; return }
                store.workDraftText = rest
                store.submitTaskDraft(store.homeDraft, project: project, planFirst: true, preset: nil, setup: setup, onFiled: { receipt = $0 })
                return
            case "task":
                store.preferredOrchestrationMode = "task"
                if rest.isEmpty { store.workDraftText = ""; quickPromptFocused = true; return }
                store.workDraftText = rest
                store.submitTaskDraft(store.homeDraft, project: project, planFirst: store.workDraftPlanFirst, preset: nil, setup: setup, onFiled: { receipt = $0 })
                return
            case "workflow":
                store.preferredOrchestrationMode = "workflow"
                store.workDraftText = rest
                quickPromptFocused = true
                return
            case "chat":
                store.preferredOrchestrationMode = "chat"
                if rest.isEmpty { store.workDraftText = ""; quickPromptFocused = true; return }
                store.workDraftText = rest
                let sender = store.sender, chats = sender.chats
                guard let sent = chats.home.begin(destination: store.chatDestination(project)) else { return }
                Task {
                    let outcome = await store.startChatThread(prompt: sent.text, project: project, attachments: sent.attachments, requestID: sent.key, fromHome: true, from: sender)
                    chats.home.finish(sent, outcome)
                }
                return
            default:
                break
            }
        }
        switch currentGear {
        case .lead:
            guard let box = crewBox else {
                store.submitLeadDraft(store.homeDraft, project: project, setup: setup, onSent: { receipt = "" })
                return
            }
            crew.send(box, setup: setup, draft: store.homeDraft, store: store, project: project) { receipt = "" }
        case .crew:
            if let directive = swarmRoster.promptDirective(), !store.workDraftText.contains(directive) {
                store.workDraftText = "\(directive)\n\n\(store.workDraftText)"
            }
            store.submitLeadDraft(store.homeDraft, project: project, setup: setup ?? .both, onSent: { receipt = "" })
        case .task, .workflow:
            let workflow = currentGear == .workflow
            guard !workflow || (workflows.ready(workflowProject) && workflows.preset != nil) else { return }
            store.submitTaskDraft(store.homeDraft, project: workflow ? workflowProject : project,
                                  planFirst: !workflow && store.workDraftPlanFirst,
                                  preset: workflow ? workflows.preset : nil, setup: setup, onFiled: { receipt = $0 })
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
        if flowCardRef(href: href) != nil { Task { await store.openFlowDecision(href: href) } }
        else { store.openInBrowser(path: href) }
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

private extension View {
    func composerLine() -> some View {
        frame(minHeight: DesignTokens.targetDesktop).padding(.vertical, 3)
    }
}

private struct ComposerPopoverRow: View {
    let title: String
    let icon: String
    var subtitle: String? = nil
    var selected: Bool = false
    var trailingChevron: String? = nil
    var disabled: Bool = false
    let action: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(selected ? ToolrollPalette.tint : ToolrollPalette.muted)
                    .frame(width: 18, alignment: .center)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: title)
                        .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                        .foregroundStyle(disabled ? ToolrollPalette.muted : ToolrollPalette.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if let subtitle, !subtitle.isEmpty {
                        Text(verbatim: subtitle)
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.tint)
                } else if let trailingChevron {
                    Image(systemName: trailingChevron)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }
            .padding(.horizontal, 8)
            .frame(minHeight: 28)
            .background(
                selected ? ToolrollPalette.raised : (hovered && !disabled ? Color.primary.opacity(0.06) : Color.clear),
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .onHover { hovered = $0 }
    }
}

private struct ComposerModePopover: View {
    let showLeadConversation: Bool
    let currentGear: String
    let supportsTerminals: Bool
    let promptsDisabled: Bool
    let onSelectLead: () -> Void
    let onSelectChat: () -> Void
    let onSelectTask: () -> Void
    let onManageWorkflows: () -> Void
    let onNewTerminal: () -> Void
    let onSelectPrompt: (String) -> Void
    @State private var showPrompts = false

    private let leadPrompts = [
        "Catch me up on my tasks and chats",
        "What needs my attention?",
        "Check my subscription usage and agents",
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if showLeadConversation {
                ComposerPopoverRow(
                    title: "Ask the lead",
                    icon: "sparkles",
                    selected: currentGear == "lead" || currentGear.isEmpty,
                    action: onSelectLead
                )
            }
            ComposerPopoverRow(
                title: "Direct chat",
                icon: "bubble.left.and.bubble.right",
                selected: currentGear == "chat",
                action: onSelectChat
            )
            if showLeadConversation {
                ComposerPopoverRow(
                    title: "New task",
                    icon: "hammer",
                    selected: currentGear == "task",
                    action: onSelectTask
                )
            }

            Divider()
                .opacity(0.45)
                .padding(.vertical, 4)

            ComposerPopoverRow(
                title: "Manage workflows…",
                icon: "flowchart",
                action: onManageWorkflows
            )
            ComposerPopoverRow(
                title: "New terminal",
                icon: "terminal",
                disabled: !supportsTerminals,
                action: onNewTerminal
            )

            Divider()
                .opacity(0.45)
                .padding(.vertical, 4)

            ComposerPopoverRow(
                title: "Lead prompts",
                icon: "text.quote",
                trailingChevron: showPrompts ? "chevron.down" : "chevron.right",
                disabled: promptsDisabled,
                action: { showPrompts.toggle() }
            )

            if showPrompts && !promptsDisabled {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(leadPrompts, id: \.self) { prompt in
                        ComposerPopoverRow(
                            title: prompt,
                            icon: "arrow.turn.down.right",
                            action: { onSelectPrompt(prompt) }
                        )
                    }
                }
                .padding(.leading, 8)
                .padding(.top, 2)
            }
        }
        .padding(8)
        .frame(width: 248)
    }
}

private struct ComposerProjectPopover: View {
    let projects: [String]
    let activeProject: String?
    let unconnectedRepos: [DiscoveredGitRepo]
    let onSelectProject: (String) -> Void
    let onAddRepo: (String) -> Void
    let onAddLocal: () -> Void
    @State private var showFound = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Project")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.muted)
                .padding(.horizontal, 8)
                .padding(.bottom, 4)

            if !projects.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(projects, id: \.self) { project in
                            ComposerPopoverRow(
                                title: project,
                                icon: project == activeProject ? "folder.fill" : "folder",
                                selected: project == activeProject,
                                action: { onSelectProject(project) }
                            )
                        }
                    }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: min(CGFloat(projects.count) * 30, 240))
            }

            if !unconnectedRepos.isEmpty {
                if !projects.isEmpty {
                    Divider()
                        .opacity(0.45)
                        .padding(.vertical, 4)
                }
                ComposerPopoverRow(
                    title: "Found on this Mac (\(unconnectedRepos.count))",
                    icon: "macbook",
                    trailingChevron: showFound ? "chevron.down" : "chevron.right",
                    action: { showFound.toggle() }
                )
                if showFound {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(unconnectedRepos) { repo in
                                ComposerPopoverRow(
                                    title: repo.name,
                                    icon: "plus.circle",
                                    subtitle: repo.branch,
                                    action: { onAddRepo(repo.path) }
                                )
                            }
                        }
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(maxHeight: min(CGFloat(unconnectedRepos.count) * 34, 170))
                    .padding(.leading, 8)
                }
            }

            if !projects.isEmpty || !unconnectedRepos.isEmpty {
                Divider()
                    .opacity(0.45)
                    .padding(.vertical, 4)
            }

            ComposerPopoverRow(
                title: "Add Local Project…",
                icon: "folder.badge.plus",
                action: onAddLocal
            )
        }
        .padding(8)
        .frame(width: 264)
    }
}
