import SwiftUI
import ToolrollCore
import ToolrollRoadmapUI
import ToolrollSharedUI

public struct MainWorkbenchView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var setupWasOpen = false
    @AppStorage("toolroll.bottomTerminalHeight") private var bottomTerminalHeight: Double = 260
    @State private var dragStartTerminalHeight: Double? = nil
    @Bindable var store: WorkbenchStore

    public init(store: WorkbenchStore) {
        self.store = store
    }

    public var body: some View {
        ZStack {
            if store.isSetupOpen {
                SetupWorkbenchView(store: store)
            } else if WorkspaceThemeEngine.shared.config.isSidebarOnRight {
                HSplitView {
                    workspace
                    if store.isSidebarVisible {
                        InboxSidebarView(store: store)
                            .frame(minWidth: 244, idealWidth: 280, maxWidth: 360)
                    }
                }
            } else {
                NavigationSplitView(columnVisibility: sidebarVisibility) {
                    InboxSidebarView(store: store, showsInsetCard: Self.sidebarNeedsInsetCard)
                        .navigationSplitViewColumnWidth(min: 244, ideal: 280, max: 360)
                        .toolbar(removing: .sidebarToggle)
                } detail: {
                    workspace
                }
                .navigationSplitViewStyle(.balanced)
            }

            ZStack {
                if store.isCommandPaletteOpen {
                    CommandPaletteView(store: store)
                        .transition(.asymmetric(insertion: .opacity, removal: .identity))
                }
            }
            .animation(reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion
                       ? nil : .spring(response: DesignTokens.motionArrive, dampingFraction: 1),
                       value: store.isCommandPaletteOpen)
        }

        .sheet(isPresented: $store.isQueueOpen) { QueuedTasksSheet(store: store).id(store.accountMark).dismissSheetOnOutsideClick() }
        .sheet(isPresented: $store.isNewTaskSheetOpen) {
            NewTaskSheet(store: store)
                .id(store.accountMark)
        }
        .sheet(isPresented: $store.isWorkflowListOpen) {
            MacWorkflowSheet(store: store, project: store.activeProject ?? store.selectedProject ?? store.allProjects.first)
        }
        .sheet(isPresented: $store.isNewLeadSheetOpen) {
            NewLeadSheet(store: store)
        }
        .sheet(isPresented: $store.isAddProjectSheetOpen) {
            if store.activeProfile.isDemo {
                VStack(spacing: 16) {
                    Text("Connect a workspace to add projects.").font(.headline)
                    Button("Done") { store.isAddProjectSheetOpen = false }.keyboardShortcut(.defaultAction)
                }
                .padding(24)
                .workspaceBackground()
            } else {
                AddProjectSheet(store: store)
                    .id(store.accountMark)
            }
        }
        .inspector(isPresented: Binding(get: { store.flowDecision?.card.progress != nil }, set: {
            if !$0, store.flowDecision?.card.progress != nil { store.flowDecision = nil }
        })) {
            if let session = store.flowDecision, session.card.progress != nil {
                FlowDecisionSheet(store: store, session: session)
                    .id(session.id).inspectorColumnWidth(min: 320, ideal: 420, max: 460)
            }
        }
        .sheet(item: Binding(get: { store.flowDecision?.card.progress == nil ? store.flowDecision : nil }, set: {
            if store.flowDecision?.card.progress == nil { store.flowDecision = $0 }
        })) { session in
            FlowDecisionSheet(store: store, session: session)
                .dismissSheetOnOutsideClick()
        }
        .sheet(isPresented: $store.isForkSheetOpen) {
            ForkTaskSheet(store: store)
                .id(store.accountMark)
        }
        .sheet(isPresented: $store.isProjectSettingsOpen) {
            ProjectSettingsSheet(store: store)
                .dismissSheetOnOutsideClick()
        }
        .sheet(isPresented: $store.isSetPasswordOpen) {
            SetPasswordSheet(store: store)
                .id(store.accountMark)
        }
        .sheet(isPresented: $store.isSignInSheetOpen) {
            SignInPasswordSheet(store: store)
                .id(store.accountMark)
        }
        .sheet(isPresented: $store.isChatShipSheetOpen) {
            DirectChatShipSheet(store: store)
                .dismissSheetOnOutsideClick()
        }
        .alert("End terminal?", isPresented: Binding(
            get: { store.pendingEndTerminalId != nil },
            set: { if !$0 { store.pendingEndTerminalId = nil } }
        ), presenting: store.pendingEndTerminalId) { id in
            Button("End terminal", role: .destructive) {
                store.confirmEndTerminal(id)
            }
            Button("Cancel", role: .cancel) {}
        } message: { id in
            Text("This stops the process for everyone using this terminal (\(id.prefix(8))).")
        }
        .sheet(item: $store.pendingTerminalStart) { pending in
            StepUpConfirmationSheet(
                store: store,
                pressed: pending.pressed,
                title: pending.directChatThreadId != nil
                    ? "Open Claude Code terminal"
                    : (pending.agentSetupKind == nil
                        ? "Start \(pending.program) terminal"
                        : (pending.agentSetupKind == "install"
                            ? "Install \(pending.agentName ?? pending.program)"
                            : "Sign in to \(pending.agentName ?? pending.program)")),
                message: pending.message,
                confirmLabel: pending.directChatThreadId != nil
                    ? "Open terminal"
                    : (pending.agentSetupKind == "install"
                        ? "Install"
                        : (pending.agentSetupKind == "sign-in" ? "Sign in" : "Start terminal")),
                onTouchID: nil,
                onSubmitPassword: { pw in
                    await store.submitPendingTerminalStart(password: pw, request: pending.id)
                }
            )
            .dismissSheetOnOutsideClick()
        }
        .sheet(isPresented: $store.isSharedBrowserSheetOpen) {
            SharedBrowserSheet(store: store)
                .dismissSheetOnOutsideClick()
        }
        .confirmationDialog(
            "Unmerged changes in \(store.chatDeleteConfirmationThread?.title ?? "this chat")",
            isPresented: Binding(
                get: { store.chatDeleteConfirmationThread != nil },
                set: { if !$0 { store.chatDeleteConfirmationThread = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = store.chatDeleteConfirmationThread {
                Button("Keep Branch & Archive") {
                    store.deleteChatThread(id: target.id, discardChanges: false, keepBranch: true)
                }
                Button("Discard Changes & Delete", role: .destructive) {
                    store.deleteChatThread(id: target.id, discardChanges: true, keepBranch: false)
                }
            }
            Button("Cancel", role: .cancel) {
                store.chatDeleteConfirmationThread = nil
            }
        } message: {
            Text("This chat has unmerged edits. Archive while keeping its local branch, or discard the edits permanently.")
        }
        .modifier(CancelConfirmation(store: store))
        .modifier(ModelPickConfirmation(store: store))
        .sheet(isPresented: Binding(get: { store.modelPickerTaskId != nil }, set: { if !$0 { store.modelPickerTaskId = nil } })) {
            if let taskId = store.modelPickerTaskId {
                ModelPickerPopover(store: store, initialRoleKey: "all", taskId: taskId, onDismiss: { store.modelPickerTaskId = nil })
                    .dismissSheetOnOutsideClick()
            }
        }
        .preferredColorScheme(WorkspaceThemeEngine.shared.preferredColorScheme)
        .environment(\.toolrollInterface, WorkspaceThemeEngine.shared.appearance.value.style(reduced: reduceTransparency))
        .tint(ToolrollPalette.tint)
        .sheet(isPresented: Binding(get: { WorkspaceThemeEngine.shared.appearance.customizing }, set: { _ in })) {
            CustomizeLook(WorkspaceThemeEngine.shared.appearance)
        }
        .workspaceTheme()
        .task(id: store.client.map(ObjectIdentifier.init)) {
            if store.isSetupOpen { setupWasOpen = true }
            else if let client = store.client {
                await WorkspaceThemeEngine.shared.synchronize(client, firstRun: setupWasOpen)
                setupWasOpen = false
            }
        }
        .onChange(of: store.isSetupOpen) { wasOpen, open in
            if open { setupWasOpen = true }
            if wasOpen && !open, let client = store.client {
                Task {
                    await WorkspaceThemeEngine.shared.synchronize(client, firstRun: true)
                    setupWasOpen = false
                }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await store.promptForLocalSignIn() } }
            if phase == .active && !store.isSetupOpen {
                Task { await WorkspaceThemeEngine.shared.synchronize(store.client, firstRun: false) }
            }
        }
        .task {
            await store.startAtLaunch().value
            guard !Task.isCancelled else { return }
            #if DEBUG
            DebugTerminalJourney.runIfRequested(store: store)
            if store.activeProfile.isDemo, let requested = store.demoScreen, !store.isSetupOpen {
                DispatchQueue.main.async {
                    guard let window = NSApp.windows.first(where: { $0.canBecomeMain && !($0 is NSPanel) }) else { return }
                    let route = store.selectedChatThread != nil ? "chat" : (store.selectedTaskId.map { "task:\($0)" } ?? "home")
                    guard route == requested else { return }
                    window.makeKeyAndOrderFront(nil)
                    window.layoutIfNeeded()
                    window.displayIfNeeded()
                    let ready = "canvas-window \(window.windowNumber) \(route)\n"
                    FileHandle.standardOutput.write(Data(ready.utf8))
                }
            }
            #endif
        }
    }

    private var sidebarVisibility: Binding<NavigationSplitViewVisibility> {
        Binding(get: { store.isSidebarVisible ? .all : .detailOnly },
                set: { store.isSidebarVisible = $0 != .detailOnly })
    }

    private var usesSplitPaneCards: Bool {
        store.workspaceMode == .workbench && (store.paneWorkspace.isSplit || store.selectedChatThread != nil || store.showingStandaloneTerminal || store.selectedCliThread != nil)
    }

    private var workspace: some View {
        let isRightSidebar = WorkspaceThemeEngine.shared.config.isSidebarOnRight
        let leadingInset: CGFloat = store.isSidebarVisible && !isRightSidebar ? 4 : 10
        let trailingInset: CGFloat = store.isInspectorVisible ? 4 : (store.isSidebarVisible && isRightSidebar ? 4 : 10)
        return VStack(spacing: 0) {
            if store.showPasswordNudge { SetPasswordBanner(store: store) }
            AgentRequestsBannerView(store: store)
            Group {
                if store.workspaceMode == .roadmap {
                    RoadmapWorkspaceView(
                        controller: store.roadmapController,
                        onSelectItem: { _ in
                            store.isInspectorVisible = true
                        },
                        onToggleInspector: {
                            store.isInspectorVisible.toggle()
                        },
                        onOpenCommandPalette: {
                            store.isCommandPaletteOpen.toggle()
                        },
                        onOpenTask: { taskId in
                            store.workspaceMode = .workbench
                            Task { await store.selectTask(taskId) }
                        }
                    )
                    .id(store.accountMark)
                } else if store.workspaceMode == .decide {
                    DecideDeckMacView(
                        controller: store.decideController, proofClient: store.client, still: WorkspaceThemeEngine.shared.config.reducedMotion,
                        onOpenCard: { card in
                            if let itemId = card.roadmapItemId {
                                store.openRoadmap(itemId: itemId)
                            } else if let taskId = card.taskId {
                                store.workspaceMode = .workbench
                                Task { await store.selectTask(taskId) }
                            }
                        }
                    )
                    .id(store.accountMark)
                } else if store.workspaceMode == .fleet {
                    LiveFleetView(store: store)
                } else if store.workspaceMode == .canvas {
                    CanvasWorkspaceView(store: store)
                        .id(store.accountMark)
                } else if store.workspaceMode == .automations {
                    AutomationsView(store: store)
                        .id(store.accountMark)
                } else if store.workspaceMode == .archive {
                    ArchiveView(store: store)
                } else if usesSplitPaneCards {
                    PaneSplitCanvasView(store: store) {
                        if let chatThread = store.selectedChatThread {
                            AgentChatView(store: store, thread: chatThread, paneFocused: store.paneWorkspace.isSplit ? store.paneWorkspace.isPrimaryWorkFocused : nil)
                                .id(chatThread.id)
                                .id(store.accountMark)
                        } else if store.showingStandaloneTerminal {
                            StandaloneTerminalThreadView(store: store, terminalId: store.selectedTerminalId)
                                .id(store.selectedTerminalId)
                        } else if let history = store.selectedCliThread {
                            LocalCliThreadView(store: store, thread: history, isFocused: store.paneWorkspace.isPrimaryWorkFocused, embeddedInCard: true)
                                .id(history.id)
                        } else if store.isComposingNewWork {
                            NewWorkCanvasView(store: store)
                        } else if store.selectedRow == nil {
                            homeOrOpening
                        } else {
                            TaskCockpitView(store: store)
                                .id(store.accountMark)
                        }
                    }
                } else if store.isComposingNewWork {
                    TerminalDropTarget(store: store, target: store.paneWorkspace.focusedPaneId) {
                        NewWorkCanvasView(store: store)
                    }
                } else if store.selectedRow == nil {
                    TerminalDropTarget(store: store, target: store.paneWorkspace.focusedPaneId) {
                        homeOrOpening
                    }
                } else {
                    TerminalDropTarget(store: store, target: store.paneWorkspace.focusedPaneId) {
                        TaskCockpitView(store: store)
                            .id(store.accountMark)
                    }
                }
            }
            .frame(minWidth: MainWorkbenchView.mainPanelMinWidth, maxWidth: .infinity, maxHeight: .infinity)
            .modifier(FloatingWorkspaceCardWrapper(wrap: !usesSplitPaneCards, leading: leadingInset, trailing: trailingInset))

            if store.isBottomTerminalOpen {
                bottomTerminalDrawer
            }
        }
        .background(ToolrollPalette.ground.ignoresSafeArea())
        .onChange(of: store.selectedTaskId) { _, _ in
            if store.isBottomTerminalOpen {
                Task { await store.ensureBottomTerminalForCurrentContext() }
            }
        }
        .onChange(of: store.activeProject) { _, _ in
            if store.isBottomTerminalOpen {
                Task { await store.ensureBottomTerminalForCurrentContext() }
            }
        }
        .onChange(of: store.selectedProject) { _, _ in
            if store.isBottomTerminalOpen {
                Task { await store.ensureBottomTerminalForCurrentContext() }
            }
        }
        .onChange(of: store.workspaceMode) { _, _ in
            if store.isBottomTerminalOpen {
                Task { await store.ensureBottomTerminalForCurrentContext() }
            }
        }
        .inspector(isPresented: $store.isInspectorVisible) {
            InspectorView(store: store)
                .id(store.accountMark)
                .modifier(FloatingWorkspaceCardWrapper(wrap: true, leading: 4, trailing: 10))
                .background(ToolrollPalette.ground.ignoresSafeArea())
                .inspectorColumnWidth(min: 320, ideal: 460, max: 860)
        }
        .navigationTitle(breadcrumbTitle)
        .navigationSubtitle(breadcrumbProject ?? (store.activeProfile.isDemo ? "Demo workspace" : ""))
        .toolbar {
            ToolbarItemGroup(placement: .navigation) {
                let isRight = WorkspaceThemeEngine.shared.config.isSidebarOnRight
                Button {
                    store.isSidebarVisible.toggle()
                } label: {
                    Image(systemName: isRight ? "sidebar.right" : "sidebar.left")
                        .toolrollTooltip("Toggle Sidebar", shortcut: store.shortcutDisplay(.sidebar))
                }
                .accessibilityLabel("Toggle Sidebar")

                Button {
                    Task { await store.goBack() }
                } label: {
                    Image(systemName: "chevron.left")
                        .toolrollTooltip("Back", shortcut: store.shortcutDisplay(.back))
                }
                .disabled(!store.canGoBack)
                .accessibilityLabel("Back")

                Button {
                    Task { await store.goForward() }
                } label: {
                    Image(systemName: "chevron.right")
                        .toolrollTooltip("Forward", shortcut: store.shortcutDisplay(.forward))
                }
                .disabled(!store.canGoForward)
                .accessibilityLabel("Forward")
            }
            ToolbarItemGroup {
                if store.workspaceMode == .workbench, store.isShowingWorkHome, store.showLeadConversation {
                    LeadConversationMenu(store: store)
                }
                if store.workspaceMode == .workbench, let chat = store.selectedChatThread {
                    chatTopBarLeading(chat)
                    chatTopBarTrailing(chat)
                }
                Button {
                    if store.isInspectorVisible && store.inspectorTab == .browser {
                        store.isInspectorVisible = false
                    } else {
                        store.openDockedBrowser()
                    }
                } label: {
                    Image(systemName: "globe")
                        .toolrollTooltip("Shared Browser", shortcut: "⇧⌘B")
                }
                .accessibilityLabel("Shared Browser")

                Button {
                    store.isActivityOpen.toggle()
                } label: {
                    Image(systemName: "waveform.path.ecg")
                        .toolrollTooltip("Activity", shortcut: "⌘.")
                }
                .accessibilityLabel("Activity")
                .popover(isPresented: $store.isActivityOpen, arrowEdge: .bottom) {
                    ActivityPopover(store: store)
                }

                Button {
                    store.isNotificationBellOpen.toggle()
                } label: {
                    Image(systemName: store.notificationBellBadgeCount > 0 ? "bell.badge" : "bell")
                        .toolrollTooltip("Notifications")
                }
                .accessibilityLabel("Notifications")
                .accessibilityValue("\(store.notificationBellBadgeCount)")
                .popover(isPresented: $store.isNotificationBellOpen, arrowEdge: .bottom) {
                    NotificationBellPopover(store: store)
                }

                Button {
                    store.isCommandPaletteOpen.toggle()
                } label: {
                    Image(systemName: "magnifyingglass")
                        .toolrollTooltip("Command Palette", shortcut: "⌘K")
                }
                .accessibilityLabel("Command Palette")

                Button {
                    store.toggleBottomTerminal()
                } label: {
                    Image(systemName: "rectangle.bottomthird.inset.filled")
                        .toolrollTooltip("Toggle Terminal", shortcut: store.shortcutDisplay(.drawer))
                }
                .accessibilityLabel(store.isBottomTerminalOpen ? "Hide Terminal" : "Show Terminal")
                .accessibilityValue(store.isBottomTerminalOpen ? "Showing" : "Hidden")

                Button {
                    store.isInspectorVisible.toggle()
                } label: {
                    Image(systemName: "sidebar.right")
                        .toolrollTooltip(diffBadge.map { "Changes (\($0))" } ?? "Toggle Inspector", shortcut: store.shortcutDisplay(.inspector))
                }
                .accessibilityLabel("Toggle Inspector")
                .accessibilityValue(store.isInspectorVisible ? "Showing" : "Hidden")
            }
        }
    }

    private var bottomTerminalDrawer: some View {
        VStack(spacing: 0) {
            ZStack {
                HairlineDivider()
                Capsule()
                    .fill(Color.primary.opacity(0.18))
                    .frame(width: 34, height: 3)
            }
            .frame(height: 8)
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
            .onHover { inside in
                if inside { NSCursor.resizeUpDown.push() } else { NSCursor.pop() }
            }
            .gesture(
                DragGesture(coordinateSpace: .global)
                    .onChanged { value in
                        let start = dragStartTerminalHeight ?? bottomTerminalHeight
                        if dragStartTerminalHeight == nil { dragStartTerminalHeight = start }
                        bottomTerminalHeight = min(560, max(160, start - value.translation.height))
                    }
                    .onEnded { _ in
                        dragStartTerminalHeight = nil
                    }
            )

            LiveTerminalPaneView(
                store: store,
                session: store.drawerSessionId.flatMap { store.terminalStore.session(for: $0) },
                summary: store.terminalSummary(forId: store.drawerSessionId),
                projectOverride: store.drawerTaskId == nil
                    ? (store.currentTerminalContextProjectPath ?? store.currentTerminalContextProjectName)
                    : store.selectedRow?.project,
                threadKey: store.drawerTaskId.map(TerminalSessionStore.taskThreadKey) ?? "drawer",
                onCloseDrawer: { store.closeBottomTerminal() }
            )
            .id(store.drawerTaskId ?? store.currentTerminalContextProjectPath ?? "bottom-drawer")
        }
        .frame(height: bottomTerminalHeight)
        .frame(maxWidth: .infinity)
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }

    @ViewBuilder private var homeOrOpening: some View {
        if store.isOpeningTask {
            ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            WorkHomeView(store: store)
        }
    }

    private var breadcrumbProject: String? {
        if store.workspaceMode == .workbench, let chatThread = store.selectedChatThread {
            return "\(chatThread.agentName) · \(chatThread.projectName)"
        }
        if store.workspaceMode == .workbench, let terminalId = store.selectedTerminalId {
            let summary = store.terminalSummary(forId: terminalId)
            let session = store.terminalStore.session(for: terminalId)
            let project = (summary?.project.isEmpty == false ? summary?.project : session?.project)
            if let project, !project.isEmpty {
                return project
            }
            return nil
        }
        guard store.workspaceMode == .workbench else { return nil }
        if store.isComposingNewWork { return store.activeProject ?? store.selectedProject }
        return store.selectedRow?.project
    }

    private var breadcrumbTitle: String {
        if store.workspaceMode == .workbench {
            if store.terminalDraftProject != nil { return "New terminal" }
            if let history = store.selectedCliThread { return history.title }
            if let chat = store.selectedChatThread { return chat.title }
        }
        if store.workspaceMode == .workbench, let terminalId = store.selectedTerminalId {
            let summary = store.terminalSummary(forId: terminalId)
            let session = store.terminalStore.session(for: terminalId)
            let program = summary?.program ?? session?.program ?? "shell"
            let branch = (session?.branch.isEmpty == false ? session?.branch : summary?.branch) ?? ""
            let name = LiveTerminalPaneView.programDisplayName(program)
            return branch.isEmpty ? name : "\(name) · \(branch)"
        }
        switch store.workspaceMode {
        case .roadmap: return store.roadmapController.board?.board.name ?? "Roadmap"
        case .decide: return "Swipe to decide"
        case .fleet: return "Agents"
        case .canvas: return "Canvas"
        case .automations: return "Automations"
        case .archive: return "Archive"
        case .workbench: break
        }
        if store.isShowingWorkHome {
            if store.showLeadConversation, let past = store.pastLeadChat { return past.past?.title ?? "Earlier conversation" }
            return store.showLeadConversation ? store.leadChat.leadName : "Toolroll"
        }
        if store.isComposingNewWork { return "New task" }
        return store.selectedRow?.title ?? "Work"
    }

    private static var sidebarNeedsInsetCard: Bool {
        if #available(macOS 26.0, *) {
            return false
        }
        return true
    }

    static let mainPanelMinWidth: CGFloat = 440

    @ViewBuilder
    private func chatTopBarLeading(_ thread: AgentChatThread) -> some View {
        let isRunning = store.runningChatThreadIds.contains(thread.id)
        HStack(spacing: 8) {
            ChatModelMenu(store: store, thread: thread)
                .disabled(isRunning)

            let efforts = store.directChatAvailableEfforts(provider: thread.pickerChoice, modelId: thread.modelId)
            let activeEffort = thread.effort ?? (efforts.contains(store.defaultChatEffort) ? store.defaultChatEffort : (efforts.first ?? "high"))
            Menu {
                Section("Reasoning Effort") {
                    ForEach(efforts, id: \.self) { level in
                        Button {
                            store.updateChatThreadModel(threadId: thread.id, provider: thread.pickerChoice, modelId: thread.modelId, effort: level)
                        } label: {
                            HStack {
                                Text(DirectChatEffortDisplay.label(for: level))
                                if activeEffort == level {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                }
            } label: {
                Text(DirectChatEffortDisplay.label(for: activeEffort))
            }
            .disabled(isRunning)
            .help("Reasoning effort for the next turn")
        }
        .padding(.leading, 4)
    }

    @ViewBuilder
    private func chatTopBarTrailing(_ thread: AgentChatThread) -> some View {
        let diff = store.chatThreadDiffs[thread.id] ?? AgentChatGitDiff()
        HStack(spacing: 6) {
            if !diff.isEmpty {
                Button {
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                        store.isChatDiffDrawerOpen.toggle()
                    }
                } label: {
                    Label("\(diff.changedFiles.count) changed", systemImage: "doc.text.magnifyingglass")
                }
                .toolrollTooltip("Inspect Changes", shortcut: "⌥⌘D")
            }

            Button {
                Task { await store.openChatShipSheet(threadId: thread.id) }
            } label: {
                Label("Ship", systemImage: "arrow.up.right.square")
            }
            .keyboardShortcut(.return, modifiers: [.command])
            .disabled(thread.id.hasPrefix("pending-") || store.runningChatThreadIds.contains(thread.id) || thread.running)
            .toolrollTooltip("Ship Changes", shortcut: "⌘⏎")

            Menu {
                if let rules = thread.guardrails, rules.governed, rules.canPause {
                    Button("Pause Turbo mode") {
                        Task { await store.changeTurbo(thread.id, action: .pause) }
                    }
                    .disabled(store.turboSending.contains(thread.id))
                }
                Button("Open Terminal") { store.setChatThreadViewMode(.terminal) }
                Button("Open Canvas for \(thread.projectName)") {
                    store.activeProject = thread.projectName
                    store.workspaceMode = .canvas
                }
                Button("Refresh Diff") {
                    Task { await store.refreshChatDiff(threadId: thread.id) }
                }
                Button("Repair Git Workspace") {
                    Task { [sender = store.sender] in await store.repairChatGitBinding(threadId: thread.id, from: sender) }
                }
                Divider()
                Button("Delete Chat", role: .destructive) {
                    store.deleteChatThread(id: thread.id)
                }
            } label: {
                Label("Chat actions", systemImage: "ellipsis")
            }
        }
    }

    private var diffBadge: String? {
        guard !store.isInspectorVisible else { return nil }
        if let added = store.effectiveDiffResponse?.totals?.added, added > 0 {
            return "+\(added)"
        }
        if let count = store.effectiveDiffResponse?.files.count, count > 0 {
            return "\(count)"
        }
        return nil
    }
}

struct FloatingWorkspaceCardWrapper: ViewModifier {
    let wrap: Bool
    let leading: CGFloat
    let trailing: CGFloat

    func body(content: Content) -> some View {
        if wrap {
            content
                .toolrollFloatingInsetSurface(kind: .pane)
                .padding(.top, 6)
                .padding(.bottom, 10)
                .padding(.leading, leading)
                .padding(.trailing, trailing)
        } else {
            content
        }
    }
}

struct ActivityPopover: View {
    let store: WorkbenchStore

    var body: some View {
        VStack(alignment: .leading) {
            Text("Activity").font(.headline).padding([.horizontal, .top])
            WorkActivityList(store.activityRows) { id in
                store.isActivityOpen = false
                Task { await store.selectTask(id) }
            }
        }
        .frame(width: 340, height: 400)
        .workspaceList()
    }
}
