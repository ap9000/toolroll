import struct ToolrollShared.LeadPin
import SwiftUI
import ToolrollCore
import enum ToolrollShared.ContinuationText
import enum ToolrollShared.HostBadgePolicy
import enum ToolrollShared.RepoPill
import enum ToolrollShared.ThreadBucket
import ToolrollSharedUI
import struct ToolrollShared.ForYouGroup

public struct InboxSidebarView: View {
    @Bindable var store: WorkbenchStore
    public var showsInsetCard: Bool = true
    @State private var showAdvice = false
    @State private var isSearchOpen: Bool = false
    @State private var collapsedProjects: Set<String> = []
    @FocusState private var searchFocused: Bool
    @Environment(\.scenePhase) private var scenePhase

    public init(store: WorkbenchStore, showsInsetCard: Bool = true) {
        self.store = store
        self.showsInsetCard = showsInsetCard
    }

    private var hasActiveFilter: Bool {
        store.selectedProject != nil || store.teamFilter != .everyone
    }

    private var showSearchBar: Bool {
        isSearchOpen || !store.sidebarSearch.isEmpty
    }

    public var body: some View {
        let isRightSidebar = WorkspaceThemeEngine.shared.config.isSidebarOnRight
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                WorkspaceMenu(store: store)
                Button("New task", systemImage: "square.and.pencil") { store.isNewTaskSheetOpen = true }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.plain)
                    .frame(width: DesignTokens.targetDesktop, height: DesignTokens.targetDesktop)
                    .toolrollTooltip("New Task", shortcut: store.shortcutDisplay(.newTask))

                Button {
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                        if showSearchBar && store.sidebarSearch.isEmpty {
                            isSearchOpen = false
                            searchFocused = false
                        } else {
                            isSearchOpen = true
                            searchFocused = true
                        }
                    }
                } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(showSearchBar ? ToolrollPalette.ink : ToolrollPalette.muted)
                        .frame(width: 24, height: 24)
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .toolrollHoverSurface(cornerRadius: 6, isSelected: showSearchBar)
                .toolrollTooltip("Search Threads")

                filterMenuButton
            }
            .padding(.horizontal, 10)
            .padding(.top, 10)
            .padding(.bottom, 6)

            if showSearchBar {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)

                    TextField("Filter threads…", text: $store.sidebarSearch)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.ink)
                        .focused($searchFocused)
                        .onExitCommand {
                            store.sidebarSearch = ""
                            isSearchOpen = false
                        }

                    Button {
                        store.sidebarSearch = ""
                        isSearchOpen = false
                        searchFocused = false
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 9)
                .frame(height: 28)
                .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay {
                    if searchFocused {
                        RoundedRectangle(cornerRadius: 8).strokeBorder(DesignTokens.focus, lineWidth: 1.5)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 6)
            }

            if let proj = store.selectedProject {
                HStack(spacing: 6) {
                    Text(proj)
                        .font(.system(size: 11.5, weight: .medium))
                        .tracking(-0.1)
                        .lineLimit(1)
                    Spacer()
                    Button {
                        store.selectedProject = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 8.5, weight: .bold))
                    }
                    .buttonStyle(.plain)
                }
                .foregroundStyle(ToolrollPalette.ink)
                .padding(.horizontal, 9)
                .frame(height: 26)
                .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .padding(.horizontal, 10)
                .padding(.bottom, 6)
            }

            List {
                Section { navigationRows }
                    .sheet(isPresented: $showAdvice) {
                        if let client = store.client {
                            AdviceReview {
                                try await client.adviceInbox()
                            } decide: { id, send in
                                try await client.decideAdvice(id: id, send: send)
                            }.frame(minWidth: 420, minHeight: 460)
                        }
                    }
                if store.pinsUnavailable || !store.pinnedLeads.isEmpty {
                    Section {
                        if store.pinsUnavailable {
                            Button("Retry loading pinned Leads", systemImage: "arrow.clockwise") {
                                Task { await store.refreshLeadPins() }
                            }
                        } else {
                            ForEach(store.pinnedLeads) { pin in pinnedLeadRow(pin) }
                        }
                    } header: {
                        Text("Pinned Leads").foregroundStyle(DesignTokens.textSecondaryOpaque)
                    }
                }
                if store.isLocalSession && !store.activeProfile.isDemo {
                    Section("On this Mac") {
                        DisclosureGroup("CLI history", isExpanded: $store.isCliThreadsExpanded) {
                            ForEach(store.filteredCliThreads) { thread in
                                Button { store.selectCliThread(thread) } label: {
                                    SidebarInsetRow(
                                        title: thread.title,
                                        age: thread.relativeAge,
                                        project: thread.projectName,
                                        preview: "\(thread.provider.displayName) · CLI session",
                                        host: nil,
                                        tone: .unknown,
                                        provider: thread.provider.rawValue,
                                        isSelected: store.selectedCliThreadId == thread.id
                                    )
                                }
                                .buttonStyle(.plain)
                                .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
                                .help(thread.projectName)
                            }
                            if store.filteredCliThreads.isEmpty {
                                Text("No matching sessions").foregroundStyle(ToolrollPalette.muted)
                            }
                        }
                        .onChange(of: store.isCliThreadsExpanded) { _, open in
                            if open { store.loadCliHistory() }
                        }
                    }
                }
                let filteredChats = store.filteredChatThreads
                let needsChats = filteredChats.filter { (store.directChatSessionViews[$0.id] ?? $0.sessionView)?.needsAnswer == true }
                let filteredIDs = Set(filteredChats.map(\.id))
                let turbo = store.turboNeeds.filter { need in
                    store.forYou != nil || need.turboThreadId.map { filteredIDs.contains($0) } == true
                        || (store.selectedProject == nil && store.sidebarSearch.isEmpty)
                }
                let turboIDs = Set(turbo.compactMap(\.turboThreadId))
                let asks = store.forYou == nil ? [] : store.otherAsks
                let needsCount = (store.forYou?.count ?? store.needsRows.count + turbo.count) + needsChats.count
                if needsCount > 0 {
                    Section {
                        if store.isNeedsExpanded {
                            ForEach(turbo, id: \.id) { need in TurboNeedRow(store: store, need: need) }
                            ForEach(needsChats) { chat in chatThreadRow(chat) }
                            ForEach(store.needsRows) { row in
                                SidebarHoverPeekTaskRow(store: store, row: row, group: store.group(for: row.id))
                            }
                            ForEach(asks, id: \.id) { ask in
                                NeedAskRow(need: ask) { store.openAsk(ask) }
                            }
                        }
                    } header: {
                        HStack(spacing: 6) {
                            CollapsibleBucketHeader(
                                title: ThreadBucket.needsYou.rawValue,
                                count: needsCount,
                                isExpanded: $store.isNeedsExpanded
                            )
                            if store.isNeedsExpanded && (store.forYou == nil ? store.needsRows : store.otherWaitingRows).count > 1 {
                                NeedsOrderMenu(order: $store.needsOrder)
                            }
                        }
                    }
                }
                Group {
                    let activeTasks = store.runningRows + store.queuedRows
                    let remainingChats = filteredChats.filter {
                        (store.directChatSessionViews[$0.id] ?? $0.sessionView)?.needsAnswer != true && !turboIDs.contains($0.id)
                    }
                    let runningChats = remainingChats.filter {
                        store.runningChatThreadIds.contains($0.id) || $0.running || $0.lastStatus == "running"
                    }
                    let settledChats = remainingChats.filter {
                        !store.runningChatThreadIds.contains($0.id) && !$0.running && $0.lastStatus != "running"
                    }
                    let activeTerminals = store.standaloneTerminalRows
                    if store.sidebarGrouping == .project {
                        let taskGroups = Dictionary(grouping: activeTasks) { ($0.project?.isEmpty == false ? $0.project! : "Workspace") }
                        let chatGroups = Dictionary(grouping: remainingChats) { ($0.projectName.isEmpty ? "Workspace" : $0.projectName) }
                        let terminalGroups = Dictionary(grouping: activeTerminals) { ($0.project.isEmpty ? "Workspace" : $0.project) }
                        let keys = Set(taskGroups.keys).union(chatGroups.keys).union(terminalGroups.keys).sorted()
                        if keys.isEmpty && (!store.allProjects.isEmpty || store.activeProfile.isDemo) {
                            unifiedThreadsSection(
                                title: ThreadBucket.running.rawValue,
                                projectScope: store.selectedProject ?? store.activeProject ?? store.allProjects.first,
                                tasks: [],
                                chats: [],
                                terminals: [],
                                isExpanded: $store.isRunningExpanded
                            )
                        } else {
                            ForEach(keys, id: \.self) { projKey in
                                let projTasks = taskGroups[projKey] ?? []
                                let projChats = chatGroups[projKey] ?? []
                                let projTerminals = terminalGroups[projKey] ?? []
                                if !projTasks.isEmpty || !projChats.isEmpty || !projTerminals.isEmpty {
                                    unifiedThreadsSection(
                                        title: projKey,
                                        projectScope: projKey == "Workspace" ? nil : projKey,
                                        tasks: projTasks,
                                        chats: projChats,
                                        terminals: projTerminals,
                                        isExpanded: projectExpansionBinding(for: projKey)
                                    )
                                }
                            }
                        }
                    } else if !activeTasks.isEmpty || !runningChats.isEmpty || !activeTerminals.isEmpty || !store.allProjects.isEmpty || store.activeProfile.isDemo {
                        unifiedThreadsSection(
                            title: ThreadBucket.running.rawValue,
                            projectScope: store.selectedProject ?? store.activeProject ?? store.allProjects.first,
                            tasks: store.runningRows,
                            chats: runningChats,
                            terminals: activeTerminals,
                            isExpanded: $store.isRunningExpanded
                        )
                        if !store.queuedRows.isEmpty {
                            Section {
                                if store.isWaitingExpanded {
                                    ForEach(store.queuedRows) { row in activeRow(row) }
                                }
                            } header: {
                                CollapsibleBucketHeader(
                                    title: ThreadBucket.waiting.rawValue,
                                    count: store.queuedRows.count,
                                    isExpanded: $store.isWaitingExpanded
                                )
                            }
                        }
                    }

                    let settledCount = store.settledRows.count + (store.sidebarGrouping == .status ? settledChats.count : 0)
                    if settledCount > 0 {
                        settledSection(chats: store.sidebarGrouping == .status ? settledChats : [])
                    } else if activeTasks.isEmpty && remainingChats.isEmpty && activeTerminals.isEmpty && needsCount == 0 && !store.isLoading && !store.isAutoConnectingLocal {
                        let filtered = hasActiveFilter || !store.sidebarSearch.isEmpty
                        ContentUnavailableView {
                            Label(filtered ? "No matching threads" : "No threads yet",
                                  systemImage: filtered ? Vocabulary.Symbols.search : Vocabulary.Symbols.lead)
                        } actions: {
                            if filtered {
                                Button("Clear filters") {
                                    store.sidebarSearch = ""
                                    store.selectedProject = nil
                                    store.teamFilter = .everyone
                                }
                            }
                        }
                    }
                }
            }
            .task(id: store.client.map(ObjectIdentifier.init)) { await store.refreshLeadPins() }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await store.refreshLeadPins() } }
            }
            .listStyle(.sidebar)
            .scrollContentBackground(.hidden)

            HairlineDivider()
            sidebarUtilityFooter
        }
        .modifier(SidebarInsetCardWrapper(enabled: showsInsetCard, isRightSidebar: isRightSidebar))
        .onDrop(of: [.fileURL], isTargeted: nil) { providers in
            guard !store.activeProfile.isDemo else { return false }
            let sender = store.sender
            for provider in providers {
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    guard let url, url.hasDirectoryPath else { return }
                    Task { @MainActor in
                        await store.addLocalProject(path: url.path, from: sender)
                    }
                }
            }
            return true
        }
    }

    private func pinnedLeadRow(_ pin: LeadPin) -> some View {
        let current = pin.id == store.leadChat.leadId && store.pastLeadChat == nil
        let selected = current && store.showLeadConversation && store.isShowingWorkHome && store.workspaceMode == .workbench
        let paused = pin.status == "paused"
        let working = current && store.leadIsWorking
        let place = pin.scope.map { $0.kind == "project" ? ($0.key as NSString).lastPathComponent : $0.key }
        let title = place.map { "\(pin.name) · \($0)" } ?? pin.name
        return Button { store.openPinnedLead(pin) } label: {
            HStack(spacing: DesignTokens.spaceSm) {
                AgentFace(identity: .init(pin: pin), status: paused ? .waiting : working ? .working : .unknown, size: 26, badge: false)
                Text(verbatim: title).lineLimit(2).multilineTextAlignment(.leading)
                Spacer(minLength: 4)
                if paused || working {
                    Text(paused ? "Paused" : "Working").font(DesignTokens.typeCallout).fixedSize()
                } else if !current || pin.scope != nil || store.selectedProject != nil {
                    Image(systemName: "arrow.up.right").font(.caption).accessibilityLabel("Opens in browser")
                }
            }
            .foregroundStyle(ToolrollPalette.ink)
            .frame(minHeight: DesignTokens.targetDesktop)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(selected ? ToolrollPalette.tintSoft : Color.clear)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .help([title, pin.domain].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n"))
        .contextMenu {
            Button("Manage Leads in browser", systemImage: "arrow.up.right") { store.openInBrowser(path: "/chat?team=1") }
        }
    }

    private func projectExpansionBinding(for key: String) -> Binding<Bool> {
        Binding(
            get: { !collapsedProjects.contains(key) },
            set: { expanded in
                if expanded {
                    collapsedProjects.remove(key)
                } else {
                    collapsedProjects.insert(key)
                }
            }
        )
    }

    private var filterMenuButton: some View {
        Menu {
            Section("Group by") {
                ForEach(SidebarGrouping.allCases) { g in
                    Button {
                        store.sidebarGrouping = g
                    } label: {
                        HStack {
                            Text(g.rawValue)
                            if store.sidebarGrouping == g { Image(systemName: "checkmark") }
                        }
                    }
                }
            }
            Divider()
            Section("Project") {
                Button {
                    store.selectedProject = nil
                } label: {
                    HStack {
                        Text("All projects")
                        if store.selectedProject == nil { Image(systemName: "checkmark") }
                    }
                }
                ForEach(store.allProjects, id: \.self) { proj in
                    Button {
                        store.selectedProject = proj
                    } label: {
                        HStack {
                            Text(proj)
                            if store.selectedProject == proj { Image(systemName: "checkmark") }
                        }
                    }
                }
            }
            if !store.unconnectedGitRepos.isEmpty {
                Divider()
                Menu("Connect Git Repo (\(store.unconnectedGitRepos.count))") {
                    ForEach(store.unconnectedGitRepos.prefix(15)) { repo in
                        Button(repo.branch.map { "\(repo.name) (\($0))" } ?? repo.name) {
                            Task { [sender = store.sender] in await store.addLocalProject(path: repo.path, from: sender) }
                        }
                    }
                }
            }
            Divider()
            Button("Add Local Project…") {
                store.isAddProjectSheetOpen = true
            }
            if store.isTeamWorkspace {
                Divider()
                Section("Owner") {
                    ForEach(TeamFilter.allCases) { f in
                        Button {
                            store.teamFilter = f
                        } label: {
                            HStack {
                                Text(f.rawValue)
                                if store.teamFilter == f { Image(systemName: "checkmark") }
                            }
                        }
                    }
                }
            }
        } label: {
            Image(systemName: hasActiveFilter ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(hasActiveFilter ? ToolrollPalette.live : ToolrollPalette.muted)
                .frame(width: 24, height: 24)
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .toolrollHoverSurface(cornerRadius: 6, isSelected: hasActiveFilter)
        .help(store.selectedProject.map { "Filtered: \($0)" } ?? "Filter by project or grouping")
    }

    @ViewBuilder
    private var navigationRows: some View {
        let pending = store.leadChat.pendingProposals
        let active = max(store.liveFleetTiles.filter(\.isActive).count, store.runningRows.count)
        let waiting = store.automations?.automations.filter { $0.group == "needs" }.count ?? 0
        let inWorkHome = store.workspaceMode == .workbench && store.isShowingWorkHome

        let inMore = (inWorkHome && store.showLeadConversation) || store.workspaceMode == .decide || store.workspaceMode == .archive
        HStack(spacing: 4) {
            navigationRow("For you", icon: "tray.full", count: store.needsCount, selected: inWorkHome && !store.showLeadConversation) {
                store.openWorkHome()
                Task { await store.refreshLeadChat() }
            }
            .accessibilityLabel(store.needsCount > 0 ? "For you, \(store.needsCount) needing attention" : "For you")

            Menu {
                Button {
                    store.openLeadCanvas()
                } label: {
                    Label(pending > 0 ? "\(store.leadChat.leadName) (\(pending) pending)" : store.leadChat.leadName, systemImage: "sparkles")
                }
                if store.client != nil {
                    Button("Advice requests", systemImage: "person.2.wave.2") { showAdvice = true }
                        .accessibilityIdentifier("advice.requests")
                    Button("Manage Leads in browser", systemImage: "arrow.up.right") { store.openInBrowser(path: "/chat?team=1") }
                }
                if store.decideController.isEnabled {
                    Button("Swipe to decide (\(store.decideController.remainingCount))", systemImage: "rectangle.stack") {
                        if store.workspaceMode == .decide { store.workspaceMode = .workbench } else { store.openDecideDeck() }
                    }
                }
                Button("Archive (\(store.archivedRows.count))", systemImage: "archivebox") {
                    if store.workspaceMode == .archive { store.workspaceMode = .workbench } else { store.openArchive() }
                }
            } label: {
                HStack(spacing: 4) {
                    if pending > 0 { Text("\(pending)").monospacedDigit() }
                    Image(systemName: pending > 0 || store.leadIsWorking ? "sparkles" : "ellipsis")
                }
                .frame(minWidth: DesignTokens.targetDesktop, minHeight: DesignTokens.targetDesktop)
                .contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .toolrollHoverSurface(cornerRadius: 6, isSelected: inMore)
            .accessibilityLabel("More in For you")
            .accessibilityValue(pending > 0 ? "\(pending) pending proposals" : (store.leadIsWorking ? "Lead working" : ""))
            .help("Lead chat (\(store.shortcutDisplay(.chat))) and more")
        }

        navigationRow("Canvas", icon: "rectangle.on.rectangle", selected: store.workspaceMode == .canvas) {
            store.workspaceMode = store.workspaceMode == .canvas ? .workbench : .canvas
        }

        navigationRow("Agents", icon: "square.grid.2x2", count: active, selected: store.workspaceMode == .fleet) {
            store.toggleAgents()
        }
        .accessibilityLabel(active > 0 ? "Agents, \(active) active" : "Agents")
        .toolrollTooltip("Agents", shortcut: store.shortcutDisplay(.agents))

        navigationRow("Flows", icon: "clock.arrow.2.circlepath", count: waiting, selected: store.workspaceMode == .automations) {
            store.workspaceMode = store.workspaceMode == .automations ? .workbench : .automations
        }
        .accessibilityLabel(waiting > 0 ? "Flows, \(waiting) waiting" : "Flows")
    }

    private func navigationRow(_ title: String, icon: String, count: Int = 0, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Label(title, systemImage: icon)
                    .fontWeight(selected ? .semibold : .regular)
                    .foregroundStyle(ToolrollPalette.ink)
                Spacer()
                if count > 0 { Text("\(count)").foregroundStyle(ToolrollPalette.muted) }
            }
            .frame(minHeight: DesignTokens.targetDesktop)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(selected ? (ToolrollPalette.isThemed ? ToolrollPalette.tintSoft : Color.accentColor.opacity(0.14)) : Color.clear)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func settledSection(chats: [AgentChatThread]) -> some View {
        let count = store.settledRows.count + chats.count
        return Section {
            if store.isSettledExpanded {
                ForEach(chats) { thread in chatThreadRow(thread) }
                ForEach(store.settledRows.prefix(store.settledDisplayLimit)) { row in settledRow(row) }
                if store.settledRows.count > store.settledDisplayLimit {
                    Button("Show \(store.settledRows.count - store.settledDisplayLimit) more") { store.settledDisplayLimit += 15 }
                }
            }
        } header: {
            CollapsibleBucketHeader(
                title: ThreadBucket.settled.rawValue,
                count: count,
                isExpanded: $store.isSettledExpanded
            )
        }
    }

    private struct TerminalGroup: Hashable {
        let project: String
        let program: String

        init(_ terminal: TerminalSummary) {
            project = terminal.project
            program = terminal.program
        }
    }

    private func unifiedThreadsSection(
        title: String,
        projectScope: String?,
        tasks: [WorkRow],
        chats: [AgentChatThread],
        terminals: [TerminalSummary],
        isExpanded: Binding<Bool>
    ) -> some View {
        let targetProject = projectScope ?? store.selectedProject ?? store.activeProject ?? store.allProjects.first
        return Section {
            if isExpanded.wrappedValue {
                ForEach(tasks) { row in activeRow(row) }
                ForEach(chats) { thread in chatThreadRow(thread) }
                let groups = Dictionary(grouping: terminals, by: TerminalGroup.init)
                ForEach(terminals) { summary in
                    terminalThreadRow(summary, peers: groups[TerminalGroup(summary)]?.count ?? 0)
                }
            }
        } header: {
            HStack(spacing: 6) {
                CollapsibleBucketHeader(
                    title: title,
                    count: tasks.count + chats.count + terminals.count,
                    isExpanded: isExpanded
                )
                if targetProject != nil || store.activeProfile.isDemo {
                    newTerminalButton(project: targetProject)
                }
            }
        }
    }

    private func newTerminalButton(project: String?) -> some View {
        Button {
            store.openNewTerminal(project: project)
        } label: {
            Label("New terminal", systemImage: "terminal").labelStyle(.iconOnly)
        }
        .buttonStyle(.borderless)
        .disabled(!store.supportsProjectTerminals)
        .help("New terminal")
    }

    private func terminalThreadRow(_ summary: TerminalSummary, peers: Int) -> some View {
        let state = store.terminalStore.terminalState(forTerminalId: summary.id)
        let isSelected = store.selectedTerminalId == summary.id
        let isSplit = store.isTerminalSplitOpen && store.terminalStore.splitTerminalId == summary.id
        let isRunning = summary.endedAt == nil && store.terminalStore.session(for: summary.id)?.isExited != true
        let isAttached = state?.phase == .liveAttached
        let statusLabel = isSplit ? "Split" : (state?.shortLabel ?? (summary.endedAt == nil ? "Running" : "Ended"))
        let detail = peers > 1 ? String(summary.id.prefix(8)) : summary.branch
        let preview = [statusLabel, detail].filter { !$0.isEmpty }.joined(separator: " · ")

        return Button {
            Task { await store.selectTerminalThread(summary.id) }
        } label: {
            SidebarInsetRow(
                title: LiveTerminalPaneView.programDisplayName(summary.program),
                age: isRunning ? "live" : "",
                project: summary.project,
                preview: preview,
                host: nil,
                tone: isRunning ? .running : .finished,
                isSelected: isSelected || isSplit
            )
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
        .listRowBackground(Color.clear)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityLabel("\(LiveTerminalPaneView.programDisplayName(summary.program)) terminal in \(summary.project), \(statusLabel)")
        .draggable(TerminalDrag(scope: store.terminalDragScope, id: summary.id, pane: nil))
        .contextMenu {
            TerminalPaneMenu(store: store, id: summary.id)
            if isAttached {
                Button("Detach") {
                    store.detachTerminal(id: summary.id)
                }
            } else if isRunning {
                Button("Reattach") {
                    Task { await store.selectTerminalThread(summary.id) }
                }
            }
            Divider()
            if isRunning {
                Button("End terminal…", role: .destructive) {
                    store.pendingEndTerminalId = summary.id
                }
            } else {
                Button("Remove Terminal", role: .destructive) {
                    Task { await store.removeTerminal(id: summary.id) }
                }
            }
        }
    }

    private var sidebarUtilityFooter: some View {
        HStack(spacing: 4) {
            Button {
                store.showSettings(store.settingsPane)
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "gearshape")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                        .frame(width: 16)
                    Text("Settings")
                        .font(.system(size: 12, weight: .medium))
                        .tracking(-0.1)
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                    Spacer()
                }
                .padding(.horizontal, 8)
                .frame(height: 28)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .frame(maxWidth: .infinity, alignment: .leading)
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .toolrollTooltip("Settings", shortcut: "⌘,")

            Menu {
                if let spend = store.workRowsResponse.spend?.todayLabel {
                    Text(spend)
                    Divider()
                }
                Button {
                    store.openProjectSettings()
                } label: {
                    Label("Project Settings…", systemImage: "folder.badge.gearshape")
                }
                Button {
                    store.showWorkspacePairing()
                } label: {
                    Label("Connect Remote Workspace…", systemImage: "network")
                }
                Button {
                    store.isAddProjectSheetOpen = true
                } label: {
                    Label("Add Local Project…", systemImage: "folder.badge.plus")
                }
                Button {
                    PermissionPanel.shared.show(store: store)
                } label: {
                    Label("Permissions…", systemImage: "lock.shield")
                }
                Button {
                    store.showPhonePairing()
                } label: {
                    Label("Connect a Chat App…", systemImage: "iphone")
                }
                Divider()
                Button {
                    Task { await store.refreshAll() }
                } label: {
                    Label("Refresh Workspace", systemImage: "arrow.clockwise")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .help("Quick Actions")
            .accessibilityLabel("Quick Actions")
        }
        .padding(.horizontal, 8)
        .padding(.top, 6)
        .padding(.bottom, 10)
    }

    private func activeRow(_ row: WorkRow) -> some View {
        SidebarHoverPeekTaskRow(store: store, row: row)
    }

    private func settledRow(_ row: WorkRow, archived: Bool = false) -> some View {
        let isSelected = (!store.isComposingNewWork && store.selectedTaskId == row.id) || store.bulkSelection.contains(row.id)
        let preview = archived ? "Archived" : row.threadState
        let hostBadge = HostBadgePolicy.nonDefaultHost(host: row.host, defaultHost: store.defaultHostName)

        return Button {
            Task { await store.handleRowClick(row) }
        } label: {
            SidebarInsetRow(
                title: row.title,
                age: row.age,
                project: row.project,
                preview: preview,
                host: hostBadge,
                tone: row.displayTone,
                provider: row.provider,
                isSelected: isSelected,
                emphasized: !archived && row.isUnread,
                mutedTitle: !isSelected && (archived || row.seen == true)
            )
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
        .accessibilityLabel({
            let repo = row.project?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let repoPart = repo.isEmpty ? "" : ", \(repo)"
            return archived
                ? "\(row.title)\(repoPart), archived"
                : "\(row.title)\(repoPart), \(row.word)\(row.check == nil ? "" : ", " + row.checkSummary(steps: nil).label)"
        }())
        .accessibilityValue(!archived && row.isUnread ? "Unread" : "")
        .contextMenu {
            if archived { ArchivedRowMenuItems(store: store, row: row) } else { TaskRowMenuItems(store: store, row: row) }
        }
    }

    private func chatThreadRow(_ thread: AgentChatThread) -> some View {
        let isSelected = store.selectedChatThreadId == thread.id
        let isRunning = store.runningChatThreadIds.contains(thread.id) || thread.running
        let sessionView = store.sessionView(for: thread.id)
        let needsAnswer = sessionView?.needsAnswer == true
        let unread = thread.seen == false && (needsAnswer || (!isRunning && thread.lastStatus != nil && thread.lastStatus != "running"))
        let offersTerminal = sessionView?.offersTerminal ?? true
        let preview = needsAnswer ? "Needs you" : isRunning ? "Working" : thread.lastStatus == "failed" ? "Failed" : thread.lastStatus == "stopped" ? "Stopped" : "Finished"

        return Button {
            store.selectChatThread(thread.id)
        } label: {
            SidebarInsetRow(
                title: thread.title,
                age: thread.relativeAge,
                project: thread.projectName,
                preview: preview,
                host: nil,
                tone: needsAnswer ? .needs : (isRunning ? .running : .finished),
                provider: thread.provider.rawValue,
                isSelected: isSelected,
                emphasized: unread,
                mutedTitle: thread.seen == true
            )
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
        .accessibilityValue(unread ? "Unread" : "")
        .contextMenu {
            Button("Open terminal") {
                store.selectChatThread(thread.id)
                store.setChatThreadViewMode(.terminal, for: thread.id)
            }
            .disabled(!offersTerminal)
            Button("Split with terminal") {
                store.selectChatThread(thread.id)
                store.setChatThreadViewMode(.split, for: thread.id)
            }
            .disabled(!offersTerminal)
            Divider()
            Button("Ship…") {
                Task { await store.openChatShipSheet(threadId: thread.id) }
            }
            Divider()
            Button("Delete Chat", role: .destructive) {
                store.deleteChatThread(id: thread.id)
            }
        }
    }

}

struct ToolrollBrandMark: View {
    var height: CGFloat = 17

    var body: some View {
        ToolrollSharedUI.ToolrollBrandMark(height: height, color: ToolrollPalette.ink)
    }
}

struct WorkspaceMenu: View {
    @State private var showMove = false
    @State private var moveThread: String?
    @State private var review: WorkspaceContinuation?
    @State private var switching = false
    @Bindable var store: WorkbenchStore

    var body: some View {
        Menu {
            Section("Workspace") {
                ForEach(store.profiles) { profile in
                    Button {
                        Task { await store.switchProfile(name: profile.name) }
                    } label: {
                        if profile.name == store.activeProfile.name {
                            Label(profile.displayTitle, systemImage: "checkmark")
                        } else {
                            Text(profile.displayTitle)
                        }
                    }
                }
            }
            if store.isLocalSession && !store.activeProfile.isDemo {
                Button("Devices…") { showMove = true }
                if let id = store.selectedChatThread?.id, id.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil {
                    Button("Move chat to Mac…") { moveThread = id; showMove = true }
                }
            }
            if !store.activeProfile.isDemo, store.showLeadConversation || store.selectedChatThread != nil {
                let others = store.profiles.filter { !$0.isDemo && $0.name != store.activeProfile.name && $0.name != "local" && $0.workspaceId?.isEmpty == false }
                if !others.isEmpty {
                    Menu("Copy to Lead draft") {
                        ForEach(others) { target in
                            Button(target.displayTitle) {
                                review = WorkspaceContinuation(store: store, target: target)
                            }
                        }
                    }
                    .disabled(switching)
                }
            }
            Divider()
            Button {
                store.showSettings(.agents)
            } label: {
                Label("Setup & Agents…", systemImage: "cpu")
            }
            Button {
                store.isAddProjectSheetOpen = true
            } label: {
                Label("Add Project…", systemImage: "folder.badge.plus")
            }
            Button {
                Task { _ = await store.connectToLocalConsoleIfAvailable(silent: false, autoStart: true) }
            } label: {
                Label(store.activeProfile.isDemo ? "Leave Demo & Connect Locally" : "Reconnect Local Toolroll", systemImage: "arrow.triangle.2.circlepath")
            }
            Button {
                store.showWorkspacePairing()
            } label: {
                Label("Connect Remote Workspace…", systemImage: "network")
            }
            Button {
                store.showPhonePairing()
            } label: {
                Label("Connect a Chat App…", systemImage: "iphone")
            }
            Button {
                store.showSettings(.appearance)
            } label: {
                Label("Appearance…", systemImage: "paintbrush")
            }
        } label: {
            HStack(spacing: 7) {
                ToolrollBrandMark(height: 16)
                Text("Toolroll")
                    .font(.system(size: 13, weight: .semibold))
                    .tracking(-0.2)
                    .foregroundStyle(ToolrollPalette.ink)
                if store.activeProfile.isDemo {
                    Text("Demo").font(.callout).foregroundStyle(ToolrollPalette.muted)
                } else if !store.sseConnected {
                    Image(systemName: "wifi.slash").help("Not connected")
                }
                Image(systemName: "chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 6)
            .frame(height: 28)
            .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .frame(maxWidth: .infinity, alignment: .leading)
        .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
        .sheet(isPresented: $showMove, onDismiss: { moveThread = nil }) {
            MacDevicesSheet(store: store, thread: moveThread)
        }
        .sheet(item: $review) { proposal in
            VStack(alignment: .leading, spacing: 14) {
                Text("Continue on " + proposal.target.displayTitle).font(.title2.bold())
                Text(verbatim: proposal.target.account + " · " + proposal.target.origin).textSelection(.enabled)
                if let text = proposal.text {
                    Text("Switch workspaces and open a Lead draft. Files, approvals and work stay here.")
                    ScrollView { Text(verbatim: text).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
                } else {
                    Text(proposal.unavailable)
                }
                HStack {
                    Spacer()
                    Button("Cancel") { review = nil }.keyboardShortcut(.cancelAction)
                    if proposal.text != nil {
                        Button("Open draft") {
                            review = nil
                            switching = true
                            Task {
                                defer { switching = false }
                                await proposal.open(in: store)
                            }
                        }.buttonStyle(.borderedProminent)
                    }
                }
            }
            .padding(24).frame(width: 480, height: proposal.text == nil ? nil : 440)
        }
        .help("Workspace: \(store.activeProfile.displayTitle)")
        .accessibilityLabel("Toolroll workspace menu, \(store.activeProfile.displayTitle), \(store.activeProfile.isDemo ? "offline" : (store.sseConnected ? "connected" : "not connected"))")
    }
}

struct NeedsOrderMenu: View {
    @Binding var order: NeedsOrder

    var body: some View {
        Menu {
            Picker("Sort", selection: $order) {
                ForEach(NeedsOrder.allCases) { one in Text(one.title).tag(one) }
            }
            .pickerStyle(.inline)
        } label: {
            Text(order.title)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ToolrollPalette.muted)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.visible)
        .fixedSize()
        .accessibilityLabel("Sort")
        .accessibilityValue(order.title)
    }
}

private extension WorkRow {
    @MainActor var threadState: String {
        if check != nil { return checkSummary(steps: nil).label }
        if need?.question != nil { return "Needs an answer" }
        if group == "review" || need?.ask == "review" { return "Ready to review" }
        if !word.isEmpty { return word }
        return StatusChip(tone: displayTone).label
    }
}

private struct SidebarHoverPeekTaskRow: View {
    @Bindable var store: WorkbenchStore
    let row: WorkRow
    var group: ForYouGroup?

    @State private var isPeeking: Bool = false
    @State private var hoverTask: Task<Void, Never>? = nil

    private var canPeek: Bool {
        row.status == .running || (store.liveTile(forTaskId: row.id)?.isActive == true)
    }

    private var isSelected: Bool {
        (!store.isComposingNewWork && store.selectedTaskId == row.id) || store.bulkSelection.contains(row.id)
    }

    private var popoverEdge: Edge {
        WorkspaceThemeEngine.shared.config.isSidebarOnRight ? .leading : .trailing
    }

    var body: some View {
        let unread = group.map { $0.seen == false } ?? row.isUnread
        let hostBadge = HostBadgePolicy.nonDefaultHost(host: row.host, defaultHost: store.defaultHostName)
        let statusLine = group?.before?.line ?? row.threadState
        Button {
            cancelHoverPeek()
            Task { await store.handleRowClick(row) }
        } label: {
            SidebarInsetRow(
                title: row.title,
                age: row.age,
                project: row.project,
                preview: statusLine,
                host: hostBadge,
                tone: row.displayTone,
                provider: row.provider ?? group?.provider,
                isSelected: isSelected,
                emphasized: unread,
                mutedTitle: (group?.seen ?? row.seen) == true
            )
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
        .accessibilityLabel({
            let repo = row.project?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let repoPart = repo.isEmpty ? "" : ", \(repo)"
            return "\(row.title)\(repoPart), \(group?.before?.line ?? group?.sentence ?? row.waitsFor?.words ?? row.word)\(row.check == nil ? "" : ", " + row.checkSummary(steps: nil).label)"
        }())
        .accessibilityValue([unread ? "Unread" : nil, row.fileOverlap].compactMap { $0 }.joined(separator: ", "))
        .accessibilityHint("Opens the task. More actions in its context menu.")
        .contextMenu { TaskRowMenuItems(store: store, row: row) }
        .onHover { hovering in
            if hovering && canPeek {
                hoverTask?.cancel()
                hoverTask = Task {
                    try? await Task.sleep(for: .milliseconds(180))
                    guard !Task.isCancelled else { return }
                    await MainActor.run {
                        if canPeek {
                            isPeeking = true
                        }
                    }
                    if store.liveFleetTiles.isEmpty {
                        await store.refreshLiveFleet()
                    }
                }
            } else {
                cancelHoverPeek()
            }
        }
        .onDisappear {
            cancelHoverPeek()
        }
        .popover(isPresented: $isPeeking, arrowEdge: popoverEdge) {
            FleetPeekCard(row: row, tile: store.liveTile(forTaskId: row.id))
        }
    }

    private func cancelHoverPeek() {
        hoverTask?.cancel()
        hoverTask = nil
        if isPeeking {
            isPeeking = false
        }
    }
}

extension NeedRow {
    var words: String { [title, line, ask, reason].compactMap { $0 }.first { !$0.isEmpty } ?? "Waiting on you" }
}

private struct SidebarInsetCardWrapper: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    let enabled: Bool
    let isRightSidebar: Bool

    func body(content: Content) -> some View {
        if enabled {
            content
                .toolrollFloatingInsetSurface(kind: .sidebar)
                .padding(.top, 6)
                .padding(.bottom, 10)
                .padding(.leading, isRightSidebar ? 4 : 10)
                .padding(.trailing, isRightSidebar ? 10 : 4)
                .background(ToolrollPalette.workspaceFrame(colorScheme).ignoresSafeArea())
        } else {
            content
                .background(ToolrollPalette.isThemed ? ToolrollPalette.workspaceFrame(colorScheme).ignoresSafeArea() : Color.clear.ignoresSafeArea())
        }
    }
}

struct NeedAskRow: View {
    let need: NeedRow
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            SidebarInsetRow(
                title: need.words,
                age: need.age,
                project: need.project,
                preview: need.reason ?? need.ask ?? "Waiting on you",
                host: nil,
                tone: .needs,
                isSelected: false,
                emphasized: true
            )
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
    }
}

struct SidebarInsetRow: View {
    let title: String
    let age: String?
    let project: String?
    let preview: String
    let host: String?
    let tone: TaskStatusTone
    var provider: String? = nil
    var isSelected: Bool = false
    var emphasized: Bool = false
    var mutedTitle: Bool = false

    private var accessibilitySummary: String {
        let trimmedProject = project?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let effectivePreview = preview.isEmpty ? (trimmedProject.isEmpty ? "Workspace" : trimmedProject) : preview
        var parts: [String] = [title]
        if !trimmedProject.isEmpty && !effectivePreview.localizedCaseInsensitiveContains(trimmedProject) {
            parts.append(trimmedProject)
        }
        if !effectivePreview.isEmpty {
            parts.append(effectivePreview)
        }
        if let host, !host.isEmpty {
            parts.append(host)
        }
        let compactTime = RepoPill.compactAge(age)
        if !compactTime.isEmpty {
            parts.append(compactTime)
        }
        return parts.joined(separator: ", ")
    }

    var body: some View {
        let compactTime = RepoPill.compactAge(age)
        HStack(alignment: .top, spacing: 8) {
            Group {
                if let provider, ProviderBrandGlyph.image(for: provider) != nil {
                    ProviderBrandGlyph(provider: provider, size: 16)
                } else {
                    Color.clear
                }
            }.frame(width: 16, height: 16)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(verbatim: title)
                        .font(DesignTokens.typeBody.weight(isSelected || emphasized ? .semibold : .medium))
                        .foregroundStyle(mutedTitle ? ToolrollPalette.seenTitle : ToolrollPalette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if !compactTime.isEmpty {
                        Text(compactTime).font(DesignTokens.typeFootnote).monospacedDigit()
                            .foregroundStyle(DesignTokens.textSecondaryOpaque).fixedSize()
                    }
                }
                HStack(spacing: 4) {
                    if let project, !project.isEmpty {
                        Text(verbatim: project).truncationMode(.middle)
                        Text("·")
                    }
                    Text(verbatim: preview).layoutPriority(1)
                    if let host { Text(verbatim: host).truncationMode(.middle) }
                }
                .font(DesignTokens.typeCallout).foregroundStyle(DesignTokens.textSecondaryOpaque).lineLimit(1)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .background(
            isSelected ? (ToolrollPalette.isThemed ? ToolrollPalette.tintSoft : Color.accentColor.opacity(0.14)) : Color.clear,
            in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
        )
        .toolrollHoverSurface(cornerRadius: DesignTokens.radiusMd, isSelected: false)
        .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilitySummary)
    }
}

struct SidebarCountHeader: View {
    let title: String
    let count: Int

    var body: some View {
        HStack(spacing: 6) {
            Text(title)
                .foregroundColor(ToolrollPalette.isThemed ? ToolrollPalette.muted : nil)
            Text("\(count)")
                .monospacedDigit()
                .foregroundStyle(ToolrollPalette.isThemed ? AnyShapeStyle(ToolrollPalette.muted) : AnyShapeStyle(.tertiary))
                .contentTransition(.numericText(countsDown: true))
                .animation(.snappy, value: count)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct ThreadTerminalStateBadge: View {
    let state: ThreadTerminalLiveState

    static func dotColor(for state: ThreadTerminalLiveState?, endedAt: String?) -> Color {
        if let state {
            switch state.phase {
            case .liveAttached:
                return state.isControlling ? ToolrollPalette.success : ToolrollPalette.live
            case .liveDetached, .connecting:
                return ToolrollPalette.live
            case .exited(let code):
                if let code, code != 0 {
                    return ToolrollPalette.danger
                }
                return ToolrollPalette.muted.opacity(0.65)
            case .disconnected:
                return ToolrollPalette.muted
            }
        }
        return endedAt == nil ? ToolrollPalette.live : ToolrollPalette.muted.opacity(0.65)
    }

    static func symbol(for state: ThreadTerminalLiveState?, endedAt: String?) -> String {
        guard let state else { return endedAt == nil ? "terminal" : "terminal.fill" }
        switch state.phase {
        case .liveAttached, .liveDetached, .connecting: return "terminal"
        case .exited(let code): return (code ?? 0) != 0 ? "exclamationmark.triangle" : "checkmark"
        case .disconnected: return "bolt.horizontal"
        }
    }

    var body: some View {
        let color = Self.dotColor(for: state, endedAt: nil)
        HStack(spacing: 3) {
            Image(systemName: Self.symbol(for: state, endedAt: nil))
                .font(.system(size: 9, weight: .medium))
            Text("\(LiveTerminalPaneView.programDisplayName(state.program)) · \(state.shortLabel)")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(color)
                .lineLimit(1)
        }
    }
}

@MainActor
private struct WorkspaceContinuation: Identifiable {
    let id = UUID()
    let source: AccountChats
    let target: ConnectionProfile
    let thread: String?
    let text: String?
    let unavailable: String

    init(store: WorkbenchStore, target: ConnectionProfile) {
        self.source = store.chats
        self.target = target
        self.thread = store.selectedChatThreadId
        self.text = Self.excerpt(store)
        if !store.sseConnected || store.chats.owner == nil {
            unavailable = "Reconnect to the current workspace before switching."
        } else if Self.busy(store) {
            unavailable = "Wait for the reply to finish, then try again."
        } else {
            unavailable = "No recent messages to share. Messages that may contain keys are excluded."
        }
    }

    private static func busy(_ store: WorkbenchStore) -> Bool {
        if let chat = store.selectedChatThread {
            return store.runningChatThreadIds.contains(chat.id) || chat.messages.last?.isStreaming == true
        }
        let lead = store.pastLeadChat ?? store.leadChat
        return lead.busy || !lead.queued.isEmpty
    }

    private static func excerpt(_ store: WorkbenchStore) -> String? {
        guard store.sseConnected, store.chats.owner != nil, !busy(store) else { return nil }
        let lines: [ContinuationText.Line]
        if let chat = store.selectedChatThread {
            lines = chat.messages.suffix(24).compactMap {
                $0.secretCard == nil && !$0.isError ? .init(user: $0.role == .user, text: $0.text) : nil
            }
        } else {
            let lead = store.pastLeadChat ?? store.leadChat
            guard store.showLeadConversation else { return nil }
            lines = lead.messages.suffix(24).compactMap {
                guard $0.automatic != true, ["operator", "assistant"].contains($0.role) else { return nil }
                return .init(user: $0.role == "operator", text: $0.text)
            }
        }
        return ContinuationText.excerpt(lines, source: store.activeProfile.displayTitle, limit: 2000)
    }

    func open(in store: WorkbenchStore) async {
        guard store.chats === source, store.selectedChatThreadId == thread,
              let text, Self.excerpt(store) == text, store.profiles.contains(target) else {
            store.notice = .init(kind: .refusal, message: "The conversation or workspace changed. Review it again.")
            return
        }
        guard source.drafts.values.allSatisfy({ $0.isEmpty && !$0.isQueued && !$0.isSending }),
              source.home.isEmpty, source.leadTab.isEmpty, source.newWork.isEmpty,
              source.pendingWaitingLeadMessages.isEmpty, source.pendingChatReviewComments.values.allSatisfy(\.isEmpty),
              source.pendingTaskReviewComments.isEmpty, source.pendingTaskReviewCommentsByTask.values.allSatisfy(\.isEmpty),
              source.taskSteerDrafts.values.allSatisfy(\.isEmpty) else {
            store.notice = .init(kind: .refusal, message: "Send or clear pending drafts before switching workspaces.")
            return
        }
        await store.switchProfile(name: target.name)
        guard store.activeProfile == target, store.chats !== source, let owner = store.chats.owner,
              !owner.local, owner.install == target.workspaceId, owner.account == target.account, owner.origin == target.origin,
              store.workDraft.isEmpty, !store.workDraft.isSending, !store.workDraft.isQueued else {
            store.notice = .init(kind: .refusal, message: "Couldn’t open an empty draft in that workspace. Nothing was sent.")
            return
        }
        store.selectedProject = nil
        store.openLeadCanvas()
        store.leadDraft = text
    }
}
