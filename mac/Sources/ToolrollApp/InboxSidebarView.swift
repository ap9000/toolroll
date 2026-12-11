import SwiftUI
import ToolrollCore
import ToolrollSharedUI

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
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(searchFocused ? ToolrollPalette.inputLine : ToolrollPalette.line, lineWidth: 1)
                )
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
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .strokeBorder(ToolrollPalette.line, lineWidth: 1)
                )
                .padding(.horizontal, 8)
                .padding(.bottom, 6)
            }

            VStack(spacing: 1) {
                workNavRow
                roadmapNavRow
                if store.decideController.isEnabled {
                    decideNavRow
                }
                fleetNavRow
                canvasNavRow
                automationsNavRow
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 8)

            HairlineDivider()
                .padding(.horizontal, 12)
                .padding(.bottom, 4)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if !store.needsRows.isEmpty {
                        activeSection(title: "Needs you", count: store.needsRows.count, solidBadge: true, rows: store.needsRows, sortable: store.needsRows.count > 1)
                    }

                    let activeTasks = store.runningRows + store.queuedRows
                    let activeChats = store.filteredChatThreads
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
                    } else if !store.archivedRows.isEmpty {
                        archivedGroup(indented: false)
                    }
                }
                .padding(.vertical, 6)
            }
            .frame(maxHeight: .infinity)

            HairlineDivider()
                .padding(.horizontal, 12)

            sidebarUtilityFooter
        }
        .background(Color.clear)
        .onDrop(of: [.fileURL], isTargeted: nil) { providers in
            for provider in providers {
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    guard let url, url.hasDirectoryPath else { return }
                    Task { @MainActor in
                        await store.addLocalProject(path: url.path)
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
                            Task { await store.addLocalProject(path: repo.path) }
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

    private var workNavRow: some View {
        let isHomeActive = store.workspaceMode == .workbench && store.isShowingWorkHome
        let pending = store.leadChat.pendingProposals
        return Button {
            store.openWorkHome()
            Task { await store.refreshLeadChat() }
        } label: {
            HStack(spacing: 8) {
                if store.leadChat.busy {
                    ToolrollKineticLoader(provider: "lead", height: 11)
                        .frame(width: 16, height: 16)
                } else {
                    Image(systemName: isHomeActive ? "house.fill" : "house")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(isHomeActive ? ToolrollPalette.ink : ToolrollPalette.muted)
                        .frame(width: 16)
                }
                Text("Home")
                    .font(.system(size: 12.5, weight: isHomeActive ? .semibold : .medium))
                    .tracking(-0.15)
                    .foregroundStyle(isHomeActive ? ToolrollPalette.ink : ToolrollPalette.ink.opacity(0.85))
                Spacer()
                if pending > 0 {
                    Text("\(pending)")
                        .font(.system(size: 10.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(ToolrollPalette.inverseInk)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1)
                        .background(ToolrollPalette.ink, in: Capsule())
                } else {
                    Text("⌘N")
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(ToolrollPalette.muted.opacity(0.75))
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(
                isHomeActive ? Color.white.opacity(0.08) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(pending > 0 ? "Home, \(pending) proposals" : "Home")
        .help("Home — Lead canvas and unified Lead, Chat, or Task launcher (⌘N)")
    }

    private var fleetNavRow: some View {
        let isFleetActive = store.workspaceMode == .fleet
        let activeCount = max(
            store.liveFleetTiles.filter(\.isActive).count,
            store.runningRows.count
        )
        return Button {
            withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                if isFleetActive {
                    store.workspaceMode = .workbench
                } else {
                    store.openLiveFleet()
                }
            }
        } label: {
            HStack(spacing: 8) {
                if activeCount > 0 {
                    ToolrollKineticLoader(provider: "lead", height: 10)
                        .frame(width: 16, height: 16)
                } else {
                    Image(systemName: isFleetActive ? "square.grid.2x2.fill" : "square.grid.2x2")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(isFleetActive ? ToolrollPalette.ink : ToolrollPalette.muted)
                        .frame(width: 16)
                }
                Text("Live Fleet")
                    .font(.system(size: 12.5, weight: isFleetActive ? .semibold : .medium))
                    .tracking(-0.15)
                    .foregroundStyle(isFleetActive ? ToolrollPalette.ink : ToolrollPalette.ink.opacity(0.85))
                Spacer()
                if activeCount > 0 {
                    Text("\(activeCount)")
                        .font(.system(size: 10.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(ToolrollPalette.signal)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1)
                        .background(ToolrollPalette.signalSoft, in: Capsule())
                } else {
                    Text("⌘⇧L")
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(ToolrollPalette.muted.opacity(0.75))
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(
                isFleetActive ? Color.white.opacity(0.08) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(activeCount > 0 ? "Live Fleet, \(activeCount) active" : "Live Fleet")
        .help("Live Fleet Grid (⌘⇧L)")
    }

    private var canvasNavRow: some View {
        let isCanvasActive = store.workspaceMode == .canvas
        return Button {
            withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                store.workspaceMode = isCanvasActive ? .workbench : .canvas
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "rectangle.on.rectangle")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(isCanvasActive ? ToolrollPalette.ink : ToolrollPalette.muted)
                    .frame(width: 16)
                Text("Canvas")
                    .font(.system(size: 12.5, weight: isCanvasActive ? .semibold : .medium))
                    .tracking(-0.15)
                    .foregroundStyle(isCanvasActive ? ToolrollPalette.ink : ToolrollPalette.ink.opacity(0.85))
                Spacer()
                Text("⌘3")
                    .font(.system(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(ToolrollPalette.muted.opacity(0.75))
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(
                isCanvasActive ? Color.white.opacity(0.08) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Canvas")
        .help("Canvas (⌘3)")
    }

    private var roadmapNavRow: some View {
        let isRoadmapActive = store.workspaceMode == .roadmap
        let count = store.roadmapController.board?.totalCount ?? 0
        return Button {
            withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                if isRoadmapActive {
                    store.workspaceMode = .workbench
                } else {
                    store.openRoadmap()
                }
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "rectangle.split.3x1")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(isRoadmapActive ? ToolrollPalette.ink : ToolrollPalette.muted)
                    .frame(width: 16)
                Text("Roadmap")
                    .font(.system(size: 12.5, weight: isRoadmapActive ? .semibold : .medium))
                    .tracking(-0.15)
                    .foregroundStyle(isRoadmapActive ? ToolrollPalette.ink : ToolrollPalette.ink.opacity(0.85))
                Spacer()
                if count > 0 {
                    Text("\(count)")
                        .font(.system(size: 10.5, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(
                isRoadmapActive ? Color.white.opacity(0.08) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Roadmap")
    }

    private var decideNavRow: some View {
        let isDecideActive = store.workspaceMode == .decide
        let waiting = store.decideController.remainingCount
        return Button {
            withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                if isDecideActive {
                    store.workspaceMode = .workbench
                } else {
                    store.openDecideDeck()
                }
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "rectangle.stack")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(isDecideActive ? ToolrollPalette.ink : ToolrollPalette.muted)
                    .frame(width: 16)
                Text("Swipe to decide")
                    .font(.system(size: 12.5, weight: isDecideActive ? .semibold : .medium))
                    .tracking(-0.15)
                    .foregroundStyle(isDecideActive ? ToolrollPalette.ink : ToolrollPalette.ink.opacity(0.85))
                Spacer()
                if waiting > 0 {
                    Text("\(waiting)")
                        .font(.system(size: 10.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(ToolrollPalette.inverseInk)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1)
                        .background(ToolrollPalette.ink, in: Capsule())
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(
                isDecideActive ? Color.white.opacity(0.08) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Swipe to decide")
    }

    private var automationsNavRow: some View {
        let isAutoActive = store.workspaceMode == .automations
        let waiting = store.automations?.automations.filter { $0.group == "needs" }.count ?? 0
        return Button {
            withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                store.workspaceMode = isAutoActive ? .workbench : .automations
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "clock.arrow.2.circlepath")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(isAutoActive ? ToolrollPalette.ink : ToolrollPalette.muted)
                    .frame(width: 16)
                Text("Automations")
                    .font(.system(size: 12.5, weight: isAutoActive ? .semibold : .medium))
                    .tracking(-0.15)
                    .foregroundStyle(isAutoActive ? ToolrollPalette.ink : ToolrollPalette.ink.opacity(0.85))
                Spacer()
                if waiting > 0 {
                    Text("\(waiting)")
                        .font(.system(size: 10.5, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(ToolrollPalette.inverseInk)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1)
                        .background(ToolrollPalette.ink, in: Capsule())
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(
                isAutoActive ? Color.white.opacity(0.08) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(waiting > 0 ? "Automations, \(waiting) waiting" : "Automations")
    }

    private var historySection: some View {
        VStack(alignment: .leading, spacing: 2) {
            Button {
                withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                    store.isSettledExpanded.toggle()
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: store.isSettledExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                        .frame(width: 10)
                    Text("History")
                        .font(.system(size: 11.5, weight: .medium))
                        .tracking(-0.1)
                    Spacer()
                    Text("\(store.settledRows.count)")
                        .font(.system(size: 11))
                        .monospacedDigit()
                }
                .foregroundStyle(ToolrollPalette.muted)
                .padding(.horizontal, 12)
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if store.isSettledExpanded {
                let visibleSettled = Array(store.settledRows.prefix(store.settledDisplayLimit))
                ForEach(visibleSettled) { row in
                    settledRow(row)
                }
                if store.settledRows.count > store.settledDisplayLimit {
                    Button {
                        store.settledDisplayLimit += 15
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "chevron.down")
                                .font(.system(size: 9))
                            Text("Show \(store.settledRows.count - store.settledDisplayLimit) more")
                                .font(.system(size: 11))
                        }
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 5)
                    }
                    .buttonStyle(.plain)
                }
                if !store.archivedRows.isEmpty {
                    archivedGroup(indented: true)
                }
            }
        }
    }

    private func unifiedThreadsSection(
        title: String,
        projectScope: String?,
        tasks: [WorkRow],
        chats: [AgentChatThread],
        terminals: [TerminalSummary]
    ) -> some View {
        let total = tasks.count + chats.count + terminals.count
        let targetProject = projectScope ?? store.selectedProject ?? store.activeProject ?? store.allProjects.first
        return VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(title)
                    .font(.system(size: 11.5, weight: .medium))
                    .tracking(-0.1)
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
                if targetProject != nil || store.activeProfile.isDemo {
                    Menu {
                        Section("New terminal (\(store.terminalStore.liveTerminalCount)/\(store.terminalStore.maxLiveTerminals) live)") {
                            Button("Shell") {
                                Task { await store.startProjectTerminal(project: targetProject, program: "shell", openDrawer: false, selectAsStandalone: true) }
                            }
                            .disabled(!store.terminalStore.canStartNewTerminal)
                            Button("Claude Code") {
                                Task { await store.startProjectTerminal(project: targetProject, program: "claude", openDrawer: false, selectAsStandalone: true) }
                            }
                            .disabled(!store.terminalStore.canStartNewTerminal)
                            Button("Codex") {
                                Task { await store.startProjectTerminal(project: targetProject, program: "codex", openDrawer: false, selectAsStandalone: true) }
                            }
                            .disabled(!store.terminalStore.canStartNewTerminal)
                        }
                    } label: {
                        Image(systemName: "terminal")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(ToolrollPalette.muted)
                            .frame(width: 20, height: 18)
                            .contentShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .toolrollHoverSurface(cornerRadius: 4)
                    .help("Start terminal (\(store.terminalStore.liveTerminalCount)/\(store.terminalStore.maxLiveTerminals) live)")
                    .accessibilityLabel("Start terminal")
                }
                Text("\(total)")
                    .font(.system(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 2)

            ForEach(tasks) { row in
                activeRow(row)
            }
            ForEach(chats) { thread in
                chatThreadRow(thread)
            }
            ForEach(terminals) { summary in
                terminalThreadRow(summary)
            }
        }
    }

    private func terminalThreadRow(_ summary: TerminalSummary) -> some View {
        let state = store.terminalStore.terminalState(forTerminalId: summary.id)
        let isSelected = store.selectedTerminalId == summary.id
        let isSplit = store.isTerminalSplitOpen && store.terminalStore.splitTerminalId == summary.id
        let isRunning = state?.isRunning ?? (summary.endedAt == nil)
        let isAttached = state?.phase == .liveAttached
        let statusColor = ThreadTerminalStateBadge.dotColor(for: state, endedAt: summary.endedAt)
        let statusLabel = isSplit ? "Split" : (state?.shortLabel ?? (summary.endedAt == nil ? "Running" : "Ended"))
        let subtitle = summary.branch.isEmpty ? summary.project : "\(summary.project) · \(summary.branch)"

        return Button {
            Task { await store.selectTerminalThread(summary.id) }
        } label: {
            HStack(alignment: .center, spacing: 7) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 6, height: 6)
                    .frame(width: 15, height: 15)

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
            .padding(.horizontal, 9)
            .padding(.vertical, 5.5)
            .background(
                (isSelected || isSplit) ? Color.white.opacity(isSelected ? 0.09 : 0.05) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 8)
        .accessibilityLabel("\(LiveTerminalPaneView.programDisplayName(summary.program)) terminal in \(summary.project), \(statusLabel)")
        .contextMenu {
            if store.selectedTerminalId != summary.id {
                Button("Split Right") {
                    Task { await store.openTerminalInSplit(summary.id) }
                }
            }
            if isAttached {
                Button("Detach") {
                    store.detachTerminal(id: summary.id)
                }
            } else if isRunning {
                Button("Reattach") {
                    Task { await store.reattachTerminal(id: summary.id, makeActive: true) }
                }
            }
            Divider()
            if isRunning {
                Button("Close Terminal", role: .destructive) {
                    Task { await store.closeTerminal(id: summary.id) }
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
                if let spend = store.workRowsResponse.spend, spend.todayUsd > 0.004 {
                    Text(String(format: "Today's spend: $%.2f", spend.todayUsd))
                    Divider()
                }
                Button("Project Settings…") {
                    store.openProjectSettings()
                }
                Button("Setup & Agents…") {
                    store.isSetupOpen = true
                }
                Button("Appearance & Themes…") {
                    store.isAppearanceSheetOpen = true
                }
                Button("Add Local Project…") {
                    store.isAddProjectSheetOpen = true
                }
                Button("Pair Phone for Push Alerts…") {
                    store.isPhonePairSheetOpen = true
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

    private func activeSection(title: String, count: Int, solidBadge: Bool, rows: [WorkRow], sortable: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(title)
                    .font(.system(size: 11.5, weight: .medium))
                    .tracking(-0.1)
                    .foregroundStyle(solidBadge ? ToolrollPalette.ink : ToolrollPalette.muted)
                Spacer()
                if sortable { NeedsOrderMenu(order: $store.needsOrder) }
                Text("\(count)")
                    .font(.system(size: 10.5, weight: solidBadge ? .semibold : .regular))
                    .monospacedDigit()
                    .foregroundStyle(solidBadge ? ToolrollPalette.inverseInk : ToolrollPalette.muted)
                    .padding(.horizontal, solidBadge ? 5.5 : 0)
                    .padding(.vertical, solidBadge ? 1 : 0)
                    .background(solidBadge ? ToolrollPalette.ink : Color.clear, in: Capsule())
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 2)

            ForEach(rows) { row in
                activeRow(row)
            }
        }
    }

    private func activeRow(_ row: WorkRow) -> some View {
        SidebarHoverPeekTaskRow(store: store, row: row) {
            statusDot(for: row.status)
        }
    }

    private func archivedGroup(indented: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Button {
                withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) { store.isArchivedExpanded.toggle() }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: store.isArchivedExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                        .frame(width: 10)
                    Text("Archived")
                        .font(.system(size: 11.5, weight: .medium))
                        .tracking(-0.1)
                    Spacer()
                    Text("\(store.archivedRows.count)")
                        .font(.system(size: 11))
                        .monospacedDigit()
                }
                .foregroundStyle(ToolrollPalette.muted)
                .padding(.leading, indented ? 20 : 12)
                .padding(.trailing, 12)
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if store.isArchivedExpanded {
                ForEach(store.archivedRows) { row in settledRow(row, archived: true) }
            }
        }
    }

    private func settledRow(_ row: WorkRow, archived: Bool = false) -> some View {
        let isSelected = (!store.isComposingNewWork && store.selectedTaskId == row.id) || store.bulkSelection.contains(row.id)

        return Button {
            Task { await store.handleRowClick(row) }
        } label: {
            HStack(spacing: 7) {
                Circle()
                    .fill(row.status == .failed ? ToolrollPalette.danger : ToolrollPalette.muted.opacity(0.55))
                    .frame(width: 5, height: 5)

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
                    .foregroundStyle(ToolrollPalette.muted.opacity(0.75))
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, WorkspaceThemeEngine.shared.config.isCompact ? 4 : 5)
            .background(
                isSelected ? Color.white.opacity(0.09) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 8)
        .accessibilityLabel(archived ? "\(row.title), archived" : "\(row.title), \(row.word)")
        .contextMenu {
            if archived { ArchivedRowMenuItems(store: store, row: row) } else { TaskRowMenuItems(store: store, row: row) }
        }
    }

    private func chatThreadRow(_ thread: AgentChatThread) -> some View {
        let isSelected = store.selectedChatThreadId == thread.id
        let isRunning = store.runningChatThreadIds.contains(thread.id) || thread.running
        let changedCount = max(thread.changedFilesCount, store.chatThreadDiffs[thread.id]?.changedFiles.count ?? 0)
        let termState = store.terminalStore.terminalState(forChatThreadId: thread.id)

        return Button {
            store.selectChatThread(thread.id)
        } label: {
            HStack(alignment: .center, spacing: 7) {
                if isRunning {
                    ToolrollKineticLoader(provider: thread.provider.rawValue, height: 11)
                        .frame(width: 15, height: 15)
                } else {
                    ProviderBrandGlyph(provider: thread.provider.rawValue, size: 13, tinted: true, inTile: false)
                        .frame(width: 15, height: 15)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(thread.title)
                        .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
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
                                .foregroundStyle(ToolrollPalette.success)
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
                isSelected ? Color.white.opacity(0.09) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 8)
        .contextMenu {
            Button("Open Terminal") {
                store.selectChatThread(thread.id)
                store.setChatThreadViewMode(.terminal)
            }
            Button("Split with Terminal") {
                store.selectChatThread(thread.id)
                store.setChatThreadViewMode(.split)
            }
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

    @ViewBuilder
    private func statusDot(for tone: TaskStatusTone) -> some View {
        switch tone {
        case .needs:
            Circle().fill(ToolrollPalette.warning).frame(width: 6, height: 6)
        case .running:
            Circle().fill(ToolrollPalette.live).frame(width: 6, height: 6)
        case .finished:
            Circle().fill(ToolrollPalette.success).frame(width: 6, height: 6)
        case .failed:
            Circle().fill(ToolrollPalette.danger).frame(width: 6, height: 6)
        case .queued, .unknown:
            Circle().strokeBorder(ToolrollPalette.muted, lineWidth: 1).frame(width: 6, height: 6)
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
            Button("Setup & Agents…") { store.isSetupOpen = true }
            Button("Add Project…") { store.isAddProjectSheetOpen = true }
            Button("Reconnect Local Toolroll") {
                Task { _ = await store.connectToLocalConsoleIfAvailable(silent: false) }
            }
            Button("Connect Remote Workspace…") { store.isPairSheetOpen = true }
            Button("Pair Phone (Telegram / Slack / Discord)…") { store.isPhonePairSheetOpen = true }
            Button("Appearance & Themes…") { store.isAppearanceSheetOpen = true }
        } label: {
            HStack(spacing: 7) {
                ToolrollBrandMark(height: 16)
                Text("Toolroll")
                    .font(.system(size: 13, weight: .semibold))
                    .tracking(-0.2)
                    .foregroundStyle(ToolrollPalette.ink)
                Circle()
                    .fill(store.sseConnected ? ToolrollPalette.success : ToolrollPalette.muted)
                    .frame(width: 5.5, height: 5.5)
                    .help(store.sseConnected ? "Connected" : "Not connected")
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
        .accessibilityLabel("Toolroll workspace menu, \(store.activeProfile.displayTitle), \(store.sseConnected ? "connected" : "not connected")")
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

private struct SidebarHoverPeekTaskRow<StatusDot: View>: View {
    @Bindable var store: WorkbenchStore
    let row: WorkRow
    let statusDot: () -> StatusDot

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
                HStack(alignment: .top, spacing: 7) {
                    statusDot()
                        .padding(.top, 5)
                    Text(row.title)
                        .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
                        .tracking(-0.1)
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    Text(row.age)
                        .font(.system(size: 10.5))
                        .monospacedDigit()
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }

                if (row.project?.isEmpty == false) || termState != nil {
                    HStack(spacing: 5) {
                        if let project = row.project, !project.isEmpty {
                            Text(project)
                                .font(.system(size: 10.5))
                                .foregroundStyle(ToolrollPalette.muted)
                                .lineLimit(1)
                        }
                        if let summary = pres?.summary {
                            Text("· \(summary)")
                                .font(.system(size: 10.5))
                                .foregroundStyle(ToolrollPalette.live)
                                .lineLimit(1)
                        }
                        if let termState {
                            ThreadTerminalStateBadge(state: termState)
                        }
                        Spacer()
                    }
                    .padding(.leading, 13)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, WorkspaceThemeEngine.shared.config.isCompact ? 5 : 6.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isSelected ? Color.white.opacity(0.09) : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .toolrollHoverSurface(cornerRadius: 7, isSelected: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 8)
        .accessibilityLabel("\(row.title), \(row.word)")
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

    var body: some View {
        let color = Self.dotColor(for: state, endedAt: nil)
        HStack(spacing: 3) {
            Circle()
                .fill(color)
                .frame(width: 4.5, height: 4.5)
            Text("\(LiveTerminalPaneView.programDisplayName(state.program)) · \(state.shortLabel)")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(color)
                .lineLimit(1)
        }
    }
}
