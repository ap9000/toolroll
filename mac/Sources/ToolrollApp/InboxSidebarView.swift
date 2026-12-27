import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.ForYouGroup

public struct InboxSidebarView: View {
    @Bindable var store: WorkbenchStore
    @State private var isSearchOpen: Bool = false
    @FocusState private var searchFocused: Bool

    public init(store: WorkbenchStore) {
        self.store = store
    }

    private var hasActiveFilter: Bool {
        store.selectedProject != nil || store.teamFilter != .everyone
    }

    private var showSearchBar: Bool {
        isSearchOpen || !store.sidebarSearch.isEmpty
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                WorkspaceMenu(store: store)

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
                .help("Search threads")

                filterMenuButton
            }
            .padding(.horizontal, 8)
            .padding(.top, 6)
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
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay {
                    if searchFocused {
                        RoundedRectangle(cornerRadius: 8).strokeBorder(ToolrollPalette.muted, lineWidth: 2)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 6)
            }

            if let proj = store.selectedProject {
                HStack(spacing: 6) {
                    Image(systemName: "folder")
                        .font(.system(size: 9.5))
                    Text(proj)
                        .font(.system(size: 11, weight: .medium))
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
                .frame(height: 24)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .padding(.horizontal, 8)
                .padding(.bottom, 6)
            }

            List {
                Section { navigationRows }
                if store.isLocalSession && !store.activeProfile.isDemo {
                    Section("On this Mac") {
                        DisclosureGroup("CLI history", isExpanded: $store.isCliThreadsExpanded) {
                            ForEach(store.filteredCliThreads) { thread in
                                Button { store.selectCliThread(thread) } label: {
                                    Label(thread.title, systemImage: "terminal").lineLimit(1)
                                }
                                .buttonStyle(.plain)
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
                let needsChats = store.filteredChatThreads.filter { store.sessionView(for: $0.id)?.needsAnswer == true }
                let turbo = store.turboNeeds.filter { need in
                    store.forYou != nil || store.filteredChatThreads.contains { $0.id == need.turboThreadId }
                        || (store.selectedProject == nil && store.sidebarSearch.isEmpty)
                }
                let turboIDs = Set(turbo.compactMap(\.turboThreadId))
                let asks = store.forYou == nil ? [] : store.otherAsks
                let needsCount = (store.forYou?.count ?? store.needsRows.count + turbo.count) + needsChats.count
                if needsCount > 0 {
                    Section {
                        ForEach(turbo, id: \.id) { need in TurboNeedRow(store: store, need: need) }
                        ForEach(needsChats) { chat in chatThreadRow(chat) }
                        ForEach(store.needsRows) { row in
                            SidebarHoverPeekTaskRow(store: store, row: row, group: store.group(for: row.id))
                        }
                        ForEach(asks, id: \.id) { ask in
                            NeedAskRow(need: ask) { store.openWorkHome() }
                        }
                    } header: {
                        HStack {
                            SidebarCountHeader(title: "Needs you", count: needsCount)
                            Spacer()
                            if (store.forYou == nil ? store.needsRows : store.otherWaitingRows).count > 1 { NeedsOrderMenu(order: $store.needsOrder) }
                        }
                    }
                }
                Group {
                    let activeTasks = store.runningRows + store.queuedRows
                    let activeChats = store.filteredChatThreads.filter { store.sessionView(for: $0.id)?.needsAnswer != true && !turboIDs.contains($0.id) }
                    let activeTerminals = store.standaloneTerminalRows
                    if store.sidebarGrouping == .project {
                        let taskGroups = Dictionary(grouping: activeTasks) { ($0.project?.isEmpty == false ? $0.project! : "Workspace") }
                        let chatGroups = Dictionary(grouping: activeChats) { ($0.projectName.isEmpty ? "Workspace" : $0.projectName) }
                        let terminalGroups = Dictionary(grouping: activeTerminals) { ($0.project.isEmpty ? "Workspace" : $0.project) }
                        let keys = Set(taskGroups.keys).union(chatGroups.keys).union(terminalGroups.keys).sorted()
                        if keys.isEmpty && (!store.allProjects.isEmpty || store.activeProfile.isDemo) {
                            unifiedThreadsSection(
                                title: "Threads",
                                projectScope: store.selectedProject ?? store.activeProject ?? store.allProjects.first,
                                tasks: [],
                                chats: [],
                                terminals: []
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
                                        terminals: projTerminals
                                    )
                                }
                            }
                        }
                    } else if !activeTasks.isEmpty || !activeChats.isEmpty || !activeTerminals.isEmpty || !store.allProjects.isEmpty || store.activeProfile.isDemo {
                        unifiedThreadsSection(
                            title: "Threads",
                            projectScope: store.selectedProject ?? store.activeProject ?? store.allProjects.first,
                            tasks: activeTasks,
                            chats: activeChats,
                            terminals: activeTerminals
                        )
                    }

                    if !store.settledRows.isEmpty {
                        historySection
                    } else if activeTasks.isEmpty && activeChats.isEmpty && activeTerminals.isEmpty && needsCount == 0 && !store.isLoading {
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
                            } else {
                                Button("New task") { store.isNewTaskSheetOpen = true }
                            }
                        }
                    }
                }
            }
            .listStyle(.sidebar)
            .scrollContentBackground(WorkspaceThemeEngine.shared.config.sidebarVibrancy || ToolrollPalette.isThemed ? .hidden : .visible)

            sidebarUtilityFooter
        }
        .background {
            if WorkspaceThemeEngine.shared.config.sidebarVibrancy { SidebarVibrancyBackground() }
            else if ToolrollPalette.isThemed { ToolrollPalette.ground.ignoresSafeArea() }
        }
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
        navigationRow("Work", icon: "tray.full", count: pending, selected: store.workspaceMode == .workbench && store.isShowingWorkHome) {
            store.openWorkHome()
            Task { await store.refreshLeadChat() }
        }
        .accessibilityLabel(pending > 0 ? "Work, \(pending) proposals" : "Work")
        .help("Open Work")
        navigationRow("Roadmap", icon: "rectangle.split.3x1", count: store.roadmapController.board?.totalCount ?? 0, selected: store.workspaceMode == .roadmap) {
            if store.workspaceMode == .roadmap { store.workspaceMode = .workbench } else { store.openRoadmap() }
        }
        navigationRow("Archive", icon: "archivebox", count: store.archivedRows.count, selected: store.workspaceMode == .archive) {
            if store.workspaceMode == .archive { store.workspaceMode = .workbench } else { store.openArchive() }
        }
        if store.decideController.isEnabled {
            navigationRow("Swipe to decide", icon: "rectangle.stack", count: store.decideController.remainingCount, selected: store.workspaceMode == .decide) {
                if store.workspaceMode == .decide { store.workspaceMode = .workbench } else { store.openDecideDeck() }
            }
        }
        navigationRow("Live Fleet", icon: "square.grid.2x2", count: active, selected: store.workspaceMode == .fleet) {
            if store.workspaceMode == .fleet { store.workspaceMode = .workbench } else { store.openLiveFleet() }
        }
        .accessibilityLabel(active > 0 ? "Live Fleet, \(active) active" : "Live Fleet")
        .help("Live Fleet Grid (⌘⇧L)")
        navigationRow("Canvas", icon: "rectangle.on.rectangle", selected: store.workspaceMode == .canvas) {
            store.workspaceMode = store.workspaceMode == .canvas ? .workbench : .canvas
        }
        .help("Canvas (⌘3)")
        navigationRow("Workflows", icon: "clock.arrow.2.circlepath", count: waiting, selected: store.workspaceMode == .automations) {
            store.workspaceMode = store.workspaceMode == .automations ? .workbench : .automations
        }
        .accessibilityLabel(waiting > 0 ? "Workflows, \(waiting) waiting" : "Workflows")
    }

    private func navigationRow(_ title: String, icon: String, count: Int = 0, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Label(title, systemImage: icon)
                    .fontWeight(selected ? .semibold : .regular)
                    .foregroundStyle(ToolrollPalette.ink)
                Spacer()
                if count > 0 { Text("\(count)").foregroundStyle(ToolrollPalette.muted) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(selected ? Color.accentColor.opacity(0.14) : Color.clear)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var historySection: some View {
        Section(isExpanded: $store.isSettledExpanded) {
            ForEach(store.settledRows.prefix(store.settledDisplayLimit)) { row in settledRow(row) }
            if store.settledRows.count > store.settledDisplayLimit {
                Button("Show \(store.settledRows.count - store.settledDisplayLimit) more") { store.settledDisplayLimit += 15 }
            }
        } header: {
            SidebarCountHeader(title: "History", count: store.settledRows.count)
        }
    }

    private func unifiedThreadsSection(
        title: String,
        projectScope: String?,
        tasks: [WorkRow],
        chats: [AgentChatThread],
        terminals: [TerminalSummary]
    ) -> some View {
        let targetProject = projectScope ?? store.selectedProject ?? store.activeProject ?? store.allProjects.first
        return Section {
            ForEach(tasks) { row in activeRow(row) }
            ForEach(chats) { thread in chatThreadRow(thread) }
            ForEach(terminals) { summary in terminalThreadRow(summary) }
        } header: {
            HStack {
                SidebarCountHeader(title: title, count: tasks.count + chats.count + terminals.count)
                Spacer()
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

    private func terminalThreadRow(_ summary: TerminalSummary) -> some View {
        let state = store.terminalStore.terminalState(forTerminalId: summary.id)
        let isSelected = store.selectedTerminalId == summary.id
        let isSplit = store.isTerminalSplitOpen && store.terminalStore.splitTerminalId == summary.id
        let isRunning = summary.endedAt == nil && store.terminalStore.session(for: summary.id)?.isExited != true
        let isAttached = state?.phase == .liveAttached
        let statusColor = ThreadTerminalStateBadge.dotColor(for: state, endedAt: summary.endedAt)
        let statusLabel = isSplit ? "Split" : (state?.shortLabel ?? (summary.endedAt == nil ? "Running" : "Ended"))
        let peers = store.standaloneTerminalRows.filter { $0.project == summary.project && $0.program == summary.program }
        let detail = peers.count > 1 ? String(summary.id.prefix(8)) : summary.branch
        let subtitle = detail.isEmpty ? summary.project : "\(summary.project) · \(detail)"

        return Button {
            Task { await store.selectTerminalThread(summary.id) }
        } label: {
            HStack(alignment: .center, spacing: 7) {
                Image(systemName: ThreadTerminalStateBadge.symbol(for: state, endedAt: summary.endedAt))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(statusColor)
                    .frame(width: 20, height: 20)

                VStack(alignment: .leading, spacing: 2) {
                    Text(LiveTerminalPaneView.programDisplayName(summary.program))
                        .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
                        .tracking(-0.1)
                        .foregroundStyle(isSelected ? ToolrollPalette.ink : ToolrollPalette.ink.opacity(0.9))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.system(size: 10.5))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                Spacer(minLength: 4)
                Text(statusLabel)
                    .font(.system(size: 10, weight: isSplit || isAttached ? .semibold : .medium))
                    .foregroundStyle(isSplit ? ToolrollPalette.live : statusColor)
                    .lineLimit(1)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground((isSelected || isSplit) ? Color.accentColor.opacity(isSelected ? 0.14 : 0.08) : Color.clear)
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
        HStack(spacing: 6) {
            Menu {
                if let spend = store.workRowsResponse.spend?.todayLabel {
                    Text(spend)
                    Divider()
                }
                Button("Project Settings…") {
                    store.openProjectSettings()
                }
                Button("Setup & Agents…") {
                    store.showSettings(.agents)
                }
                Button("Permissions…") {
                    PermissionPanel.shared.show(store: store)
                }
                Button("Appearance…") {
                    store.showSettings(.appearance)
                }
                Button("Add Local Project…") {
                    store.isAddProjectSheetOpen = true
                }
                Button("Pair Phone for Push Alerts…") {
                    store.showPhonePairing()
                }
                Divider()
                Button("Refresh Workspace") {
                    Task { await store.refreshAll() }
                }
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
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .help("Settings, Projects & Appearance")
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

        return Button {
            Task { await store.handleRowClick(row) }
        } label: {
            HStack(spacing: 7) {
                if store.notificationPreferences.showsListBadge(for: row.displayTone.workTone) {
                    StatusGlyph(tone: row.displayTone, bounce: store.newlyNeedsYouBounceCounts[row.id] ?? 0)
                }
                Text(row.title)
                    .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                    .tracking(-0.1)
                    .foregroundStyle(isSelected ? ToolrollPalette.ink : ToolrollPalette.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 6)

                Text(row.age)
                    .font(.system(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(ToolrollPalette.secondary(0.75))
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, WorkspaceThemeEngine.shared.config.isCompact ? 4 : 5)
            .background(
                isSelected ? Color.accentColor.opacity(0.14) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(archived ? "\(row.title), archived" : "\(row.title), \(row.word)\(row.check == nil ? "" : ", " + row.checkSummary(steps: nil).label)")
        .contextMenu {
            if archived { ArchivedRowMenuItems(store: store, row: row) } else { TaskRowMenuItems(store: store, row: row) }
        }
    }

    private func chatThreadRow(_ thread: AgentChatThread) -> some View {
        let isSelected = store.selectedChatThreadId == thread.id
        let isRunning = store.runningChatThreadIds.contains(thread.id) || thread.running
        let sessionView = store.sessionView(for: thread.id)
        let needsAnswer = sessionView?.needsAnswer == true
        let offersTerminal = sessionView?.offersTerminal ?? true
        let changedCount = max(thread.changedFilesCount, store.chatThreadDiffs[thread.id]?.changedFiles.count ?? 0)
        let termState = store.terminalStore.terminalState(forChatThreadId: thread.id)

        return Button {
            store.selectChatThread(thread.id)
        } label: {
            HStack(alignment: .center, spacing: 7) {
                if needsAnswer {
                    StatusGlyph(tone: .needs)
                        .frame(width: 20, height: 20)
                } else if isRunning && store.notificationPreferences.working.listBadge {
                    StatusGlyph(tone: .running)
                        .frame(width: 20, height: 20)
                } else {
                    ProviderBrandGlyph(provider: thread.provider.rawValue, size: 20)
                        .frame(width: 20, height: 20)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(thread.title)
                        .font(.system(size: 12.5, weight: (isSelected || needsAnswer) ? .semibold : .regular))
                        .tracking(-0.1)
                        .foregroundStyle(isSelected ? ToolrollPalette.ink : ToolrollPalette.ink.opacity(0.9))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    HStack(spacing: 5) {
                        Text("\(thread.projectName) · \(thread.agentName)")
                            .font(.system(size: 10.5))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                        if changedCount > 0 {
                            Text("+\(changedCount)")
                                .font(.system(size: 10, weight: .medium))
                                .monospacedDigit()
                                .foregroundStyle(ToolrollPalette.ink)
                        }
                        if let termState {
                            ThreadTerminalStateBadge(state: termState)
                        }
                    }
                }
                Spacer(minLength: 4)
                Text(thread.relativeAge)
                    .font(.system(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5.5)
            .background(
                isSelected ? Color.accentColor.opacity(0.14) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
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
            Divider()
            Button("Setup & Agents…") { store.showSettings(.agents) }
            Button("Add Project…") { store.isAddProjectSheetOpen = true }
            Button(store.activeProfile.isDemo ? "Leave demo and connect locally" : "Reconnect Local Toolroll") {
                Task { _ = await store.connectToLocalConsoleIfAvailable(silent: false) }
            }
            Button("Connect Remote Workspace…") { store.showWorkspacePairing() }
            Button("Pair Phone (Telegram / Slack / Discord)…") { store.showPhonePairing() }
            Button("Appearance…") { store.showSettings(.appearance) }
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
        .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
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
        let pres = store.presence.tasks[row.id]
        let termState = store.terminalStore.terminalState(forTaskId: row.id)
        Button {
            cancelHoverPeek()
            Task { await store.handleRowClick(row) }
        } label: {
            VStack(alignment: .leading, spacing: 2.5) {
                let showsGlyph = store.notificationPreferences.showsListBadge(for: row.displayTone.workTone)
                HStack(alignment: .top, spacing: 7) {
                    if showsGlyph {
                        StatusGlyph(tone: row.displayTone, bounce: store.newlyNeedsYouBounceCounts[row.id] ?? 0)
                    }
                    Text(row.title)
                        .font(.body.weight(isSelected ? .semibold : .regular))
                        .tracking(-0.1)
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                }

                HStack(spacing: 5) {
                    WorkMetadata(store.liveTile(forTaskId: row.id)?.homeChanges(for: row), project: row.project, age: row.age, monochrome: true)
                        .foregroundStyle(isSelected ? ToolrollPalette.ink : ToolrollPalette.muted)
                    if let summary = pres?.summary {
                        Text("· \(summary)")
                            .font(.system(size: 10.5))
                            .foregroundStyle(ToolrollPalette.ink)
                            .lineLimit(1)
                    }
                    if let termState {
                        ThreadTerminalStateBadge(state: termState)
                    }
                    Spacer()
                }
                .padding(.leading, showsGlyph ? 23 : 0)
                if let line = group?.before?.line ?? group?.sentence ?? row.waitsFor?.words {
                    Text(verbatim: line).font(.footnote)
                        .foregroundStyle(isSelected ? ToolrollPalette.ink : ToolrollPalette.muted)
                        .lineLimit(2).multilineTextAlignment(.leading)
                        .padding(.leading, showsGlyph ? 23 : 0)
                }
                if let overlap = row.fileOverlap {
                    Text(verbatim: overlap).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, WorkspaceThemeEngine.shared.config.isCompact ? 5 : 6.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isSelected ? Color.accentColor.opacity(0.14) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(row.title), \(group?.before?.line ?? group?.sentence ?? row.waitsFor?.words ?? row.word)\(row.check == nil ? "" : ", " + row.checkSummary(steps: nil).label)")
        .accessibilityValue(row.fileOverlap ?? "")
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

struct NeedAskRow: View {
    let need: NeedRow
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: 2.5) {
                Text(verbatim: need.words)
                    .font(.body).foregroundStyle(ToolrollPalette.ink).lineLimit(2)
                WorkMetadata(nil, project: need.project, age: need.age, monochrome: true).foregroundStyle(ToolrollPalette.muted)
            }
            .multilineTextAlignment(.leading)
            .padding(.horizontal, 9).padding(.vertical, 6.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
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
