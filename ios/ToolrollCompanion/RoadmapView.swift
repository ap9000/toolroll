import SwiftUI
import ToolrollCompanionCore
import ToolrollShared
import UIKit

enum RoadmapLayoutMode: String, CaseIterable {
    case list
    case board
}

enum RoadmapRoute: Hashable {
    case item(String)
    case task(String)
    case diff(DiffRoute)
}

// MARK: - iPhone 3rd Tab: Roadmap (Grouped List + Swipe Actions + Board Pager + Quick-Add)

struct RoadmapView: View {
    let appState: CompanionAppState

    @State private var layout: RoadmapLayoutMode = .list
    @State private var groupBy: RoadmapGroupBy = .column
    @State private var sort: RoadmapOrdering = .manual
    @State private var showCompleted: Bool = true
    @State private var selectedRepo: String? = nil
    @State private var selectedPriority: Int? = nil
    @State private var searchText: String = ""
    @State private var collapsedGroups: Set<String> = []
    @State private var selectedBoardColumn: String = "inbox"
    @State private var path: [RoadmapRoute] = []

    @State private var showDisplaySheet = false
    @State private var showQuickAdd = false
    @State private var activeDraft: CompanionRoadmapDraft? = nil
    @State private var moveTargetCard: RoadmapCard? = nil
    @State private var promoteTargetCard: RoadmapCard? = nil
    @State private var hapticCount = 0

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance

    private var boardRequest: CompanionRoadmapBoardRequest {
        CompanionRoadmapBoardRequest(
            repo: selectedRepo,
            q: searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : searchText.trimmingCharacters(in: .whitespacesAndNewlines),
            priorities: selectedPriority.map { [$0] },
            groupBy: groupBy,
            sort: sort,
            orderCompletedByRecency: true,
            showCompleted: showCompleted
        )
    }

    private var state: Loadable<RoadmapBoardResponse> { appState.roadmapBoardState }

    private var displayedGroups: [RoadmapGroupView] {
        guard let board = state.value else { return [] }
        if let groups = board.groups, !groups.isEmpty {
            return groups
        }
        return board.columns.map { col in
            RoadmapGroupView(
                id: col.id, name: col.name, role: col.role, wipLimit: col.wipLimit, isColumn: true,
                totalCount: col.totalCount, shownCount: col.shownCount, hasMore: col.hasMore,
                nextCursor: col.nextCursor, items: col.items
            )
        }
    }

    var body: some View {
        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                headerBar
                if let notice = appState.roadmapNotice {
                    noticeBanner(notice)
                }
                contentBody
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if showQuickAdd {
                    RoadmapQuickAddComposer(
                        appState: appState,
                        cancel: { showQuickAdd = false },
                        initialDraft: activeDraft,
                        columns: state.value?.columns ?? [],
                        projects: state.value?.projects ?? [],
                        defaultColumnId: layout == .board ? selectedBoardColumn : nil,
                        reloadRequest: boardRequest
                    ) { _ in
                        showQuickAdd = false
                        hapticCount += 1
                    }
                }
            }
            .onChange(of: showQuickAdd) { _, open in
                if !open {
                    activeDraft = nil
                    syncPendingFromAppState()
                }
            }
            .onChange(of: appState.chatScope) { _, _ in showQuickAdd = false }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: RoadmapRoute.self) { route in
                switch route {
                case .item(let id):
                    RoadmapDetailView(
                        appState: appState,
                        itemId: id,
                        reloadRequest: boardRequest,
                        onOpenTask: { taskId in path.append(.task(taskId)) }
                    )
                case .task(let taskId):
                    TaskDetailView(appState: appState, taskId: taskId)
                case .diff(let diff):
                    DiffFileView(appState: appState, route: diff)
                }
            }
        }
        .environment(\.replaceTaskRoute, { id in
            if case .task = path.last { path.removeLast() }
            path.append(.task(id))
        })
        .environment(\.openRoute, { route in
            if case .diff = path.last { path.removeLast() }
            switch route {
            case .task(let id): path.append(.task(id))
            case .diff(let diff): path.append(.diff(diff))
            }
        })
        .task {
            await appState.loadRoadmap(boardRequest, quiet: state.value != nil)
            syncPendingFromAppState()
        }
        .onChange(of: boardRequest) { _, req in
            Task { await appState.loadRoadmap(req, quiet: true) }
        }
        .onChange(of: appState.liveRoadmapTick) { _, _ in
            Task { await appState.loadRoadmap(boardRequest, quiet: true) }
        }
        .onChange(of: appState.refreshTick) { _, _ in
            Task { await appState.loadRoadmap(boardRequest, quiet: true) }
        }
        .onChange(of: appState.pendingRoadmapDraft) { _, _ in syncPendingFromAppState() }
        .onChange(of: appState.pendingRoadmapItemId) { _, _ in syncPendingFromAppState() }
        .sheet(isPresented: $showDisplaySheet) {
            RoadmapDisplaySheet(
                groupBy: $groupBy,
                sort: $sort,
                showCompleted: $showCompleted,
                selectedRepo: $selectedRepo,
                selectedPriority: $selectedPriority,
                projects: state.value?.projects ?? []
            )
        }
        .sheet(item: $promoteTargetCard) { card in
            RoadmapPromoteSheet(
                appState: appState,
                itemId: card.id,
                defaultRepo: card.repo,
                reloadRequest: boardRequest
            ) { taskId in
                promoteTargetCard = nil
                hapticCount += 1
                path.append(.task(taskId))
            }
        }
        .confirmationDialog(
            "Move “\(moveTargetCard?.title ?? "")”",
            isPresented: Binding(get: { moveTargetCard != nil }, set: { if !$0 { moveTargetCard = nil } }),
            titleVisibility: .visible
        ) {
            if let card = moveTargetCard, let cols = state.value?.columns {
                ForEach(cols) { col in
                    Button(col.name) {
                        Task {
                            let res = await appState.moveRoadmapItem(
                                itemId: card.id, toColumn: col.id, version: card.version, reload: boardRequest
                            )
                            if res.ok { hapticCount += 1 }
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .sensoryFeedback(.impact(weight: .light), trigger: hapticCount)
    }

    private func syncPendingFromAppState() {
        if !showQuickAdd, let draft = appState.pendingRoadmapDraft {
            appState.pendingRoadmapDraft = nil
            path = []
            activeDraft = draft
            showQuickAdd = true
        }
        if let itemId = appState.pendingRoadmapItemId {
            appState.pendingRoadmapItemId = nil
            path = [.item(itemId)]
        }
    }

    private var headerBar: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                Text("Roadmap")
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .accessibilityIdentifier("roadmap.title")
                Spacer()
                Picker("Layout", selection: $layout) {
                    Image(systemName: "list.bullet").tag(RoadmapLayoutMode.list)
                        .accessibilityLabel("List")
                    Image(systemName: "rectangle.split.3x1").tag(RoadmapLayoutMode.board)
                        .accessibilityLabel("Board")
                }
                .pickerStyle(.segmented)
                .frame(width: 96)
                .accessibilityIdentifier("roadmap.layout.picker")

                Button {
                    dismissKeyboard()
                    showDisplaySheet = true
                } label: {
                    Image(systemName: hasActiveFilters ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
                        .font(.title3)
                        .foregroundStyle(ToolrollTheme.ink)
                }
                .accessibilityLabel("Display and filter")
                .accessibilityIdentifier("roadmap.filter.button")

                if state.value?.canEdit ?? appState.canRunActions {
                    Button {
                        activeDraft = nil
                        showQuickAdd = true
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.title3)
                            .foregroundStyle(appearance.signal)
                    }
                    .accessibilityLabel("New roadmap item")
                    .accessibilityIdentifier("roadmap.add.button")
                }
            }

            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                TextField("Search roadmap", text: $searchText)
                    .font(.subheadline)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("roadmap.search")
                if !searchText.isEmpty {
                    Button {
                        searchText = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .background(ToolrollTheme.paper)
    }

    private var hasActiveFilters: Bool {
        selectedRepo != nil || selectedPriority != nil || groupBy != .column || sort != .manual || !showCompleted
    }

    private func noticeBanner(_ text: String) -> some View {
        HStack(spacing: 8) {
            Text(text)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.ink)
            Spacer()
            Button {
                appState.roadmapNotice = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
            }
            .accessibilityLabel("Dismiss message")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(ToolrollTheme.raised)
    }

    @ViewBuilder
    private var contentBody: some View {
        if !appState.supportsRoadmap && state.value == nil {
            VStack(spacing: 10) {
                Image(systemName: "rectangle.split.3x1")
                    .font(.largeTitle)
                    .foregroundStyle(ToolrollTheme.muted)
                Text("Update Toolroll on your Mac")
                    .font(.headline)
                    .foregroundStyle(ToolrollTheme.ink)
                Text("This Mac doesn't serve Roadmap yet.")
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(24)
        } else if let board = state.value {
            if layout == .list {
                groupedListView(board)
            } else {
                boardPagerView(board)
            }
        } else if state.isLoading {
            ProgressView("Loading roadmap…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let failure = state.failure {
            VStack(spacing: 12) {
                Text(failure)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.center)
                Button("Try again") {
                    Task { await appState.loadRoadmap(boardRequest) }
                }
                .buttonStyle(OutlineButtonStyle())
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(24)
        } else {
            Spacer()
        }
    }

    private func groupedListView(_ board: RoadmapBoardResponse) -> some View {
        let roleMap = Dictionary(uniqueKeysWithValues: board.columns.map { ($0.id, $0.role) })
        return List {
            if displayedGroups.allSatisfy({ $0.items.isEmpty }) {
                Section {
                    VStack(spacing: 8) {
                        Text("No roadmap items match")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                        if board.canEdit {
                            Button("Add item") {
                                activeDraft = nil
                                showQuickAdd = true
                            }
                            .buttonStyle(OutlineButtonStyle())
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
                    .listRowBackground(Color.clear)
                }
            } else {
                ForEach(displayedGroups) { group in
                    let isCollapsed = collapsedGroups.contains(group.id)
                    Section {
                        if !isCollapsed {
                            ForEach(group.items) { card in
                                Button {
                                    path.append(.item(card.id))
                                } label: {
                                    groupedRow(card, role: roleMap[card.columnId] ?? "inbox")
                                }
                                .buttonStyle(.plain)
                                .listRowBackground(ToolrollTheme.surface)
                                .listRowSeparatorTint(ToolrollTheme.hairline)
                                .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                    if board.canEdit {
                                        Button {
                                            moveTargetCard = card
                                        } label: {
                                            Label("Move", systemImage: "arrow.right.square")
                                        }
                                        .tint(ToolrollTheme.ink)

                                        Button {
                                            let nextP = RoadmapPriorityLabel.nextCycle(card.priority)
                                            Task {
                                                let req = CompanionRoadmapUpdateRequest(
                                                    itemId: card.id, version: card.version, priority: nextP, idempotencyKey: UUID().uuidString
                                                )
                                                let res = await appState.updateRoadmapItem(req, reload: boardRequest)
                                                if res.ok { hapticCount += 1 }
                                            }
                                        } label: {
                                            Label("Priority", systemImage: "chart.bar")
                                        }
                                        .tint(ToolrollTheme.muted)
                                    }
                                }
                                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                    if board.canEdit {
                                        Button(role: .destructive) {
                                            Task {
                                                let res = await appState.archiveRoadmapItem(
                                                    itemId: card.id, version: card.version, fromSwipe: true, reload: boardRequest
                                                )
                                                if res.ok { hapticCount += 1 }
                                            }
                                        } label: {
                                            Label("Archive", systemImage: "archivebox")
                                        }

                                        Button {
                                            dismissKeyboard(); promoteTargetCard = card
                                        } label: {
                                            Label("Task", systemImage: "arrow.up.right.square")
                                        }
                                        .tint(appearance.signal)
                                    }
                                }
                                .contextMenu {
                                    roadmapCardMenu(card, columns: board.columns, canEdit: board.canEdit)
                                }
                            }

                            if group.hasMore {
                                Button {
                                    Task {
                                        await appState.loadMoreRoadmapGroup(
                                            groupId: group.id,
                                            isColumn: group.isColumn,
                                            request: boardRequest
                                        )
                                    }
                                } label: {
                                    HStack {
                                        Spacer()
                                        Text("Load more (\(group.totalCount - group.shownCount) remaining)")
                                            .font(.footnote.weight(.medium))
                                            .foregroundStyle(ToolrollTheme.muted)
                                        Spacer()
                                    }
                                }
                                .listRowBackground(ToolrollTheme.surface)
                            }
                        }
                    } header: {
                        Button {
                            let toggle = {
                                if isCollapsed { collapsedGroups.remove(group.id) } else { collapsedGroups.insert(group.id) }
                            }
                            if reduceMotion { toggle() } else { withAnimation(.snappy(duration: 0.2)) { toggle() } }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(ToolrollTheme.muted)
                                if let role = group.role {
                                    RoadmapStatusGlyph(role: role)
                                }
                                Text(group.name)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(ToolrollTheme.ink)
                                    .textCase(nil)
                                Text("\(group.totalCount)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(ToolrollTheme.muted)
                                Spacer()
                            }
                            .padding(.vertical, 2)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable {
            await appState.loadRoadmap(boardRequest, quiet: true)
        }
    }

    private func groupedRow(_ card: RoadmapCard, role: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            RoadmapStatusGlyph(role: role, needsYou: card.needsYou)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 4) {
                Text(card.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    if card.needsYou {
                        Text("Needs you").font(.caption).foregroundStyle(.secondary)
                    }
                    if let proj = card.projectName, !proj.isEmpty {
                        Text(proj)
                            .font(.caption2)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                    if let firstLabel = card.labels.first {
                        Text(firstLabel.k.isEmpty ? firstLabel.v : "\(firstLabel.k)=\(firstLabel.v)")
                            .font(.caption2)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                    if card.subItemsTotal > 0 {
                        Text("\(card.subItemsDone)/\(card.subItemsTotal)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                    if let task = card.linkedTasks.first {
                        Text("· \(task.statusWord)")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(task.needsYou ? appearance.signalText : ToolrollTheme.muted)
                    }
                }
            }
            Spacer(minLength: 4)
            RoadmapPriorityBars(priority: card.priority)
                .padding(.top, 4)
        }
        .padding(.vertical, 3)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("roadmap.row.\(card.id)")
    }

    private func boardPagerView(_ board: RoadmapBoardResponse) -> some View {
        let columns = board.columns
        let activeId = columns.contains(where: { $0.id == selectedBoardColumn }) ? selectedBoardColumn : (columns.first?.id ?? "inbox")
        return VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(columns) { col in
                        let active = col.id == activeId
                        Button {
                            let select = { selectedBoardColumn = col.id }
                            if reduceMotion { select() } else { withAnimation(.snappy(duration: 0.2)) { select() } }
                        } label: {
                            HStack(spacing: 5) {
                                RoadmapStatusGlyph(role: col.role)
                                Text(col.name)
                                    .font(.caption.weight(.semibold))
                                Text("\(col.totalCount)")
                                    .font(.caption2.monospacedDigit())
                                    .opacity(0.75)
                            }
                            .foregroundStyle(active ? appearance.onSignal : ToolrollTheme.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background(active ? appearance.signal : ToolrollTheme.surface, in: Capsule())
                            .overlay(Capsule().strokeBorder(active ? Color.clear : ToolrollTheme.border, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }

            TabView(selection: Binding(get: { activeId }, set: { selectedBoardColumn = $0 })) {
                ForEach(columns) { col in
                    ScrollView {
                        LazyVStack(spacing: 10) {
                            if col.items.isEmpty {
                                Text("Nothing in \(col.name)")
                                    .font(.subheadline)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .frame(maxWidth: .infinity, minHeight: 140)
                            } else {
                                ForEach(col.items) { card in
                                    Button {
                                        path.append(.item(card.id))
                                    } label: {
                                        RoadmapBoardCardView(card: card, columnRole: col.role)
                                    }
                                    .buttonStyle(.plain)
                                    .contextMenu {
                                        roadmapCardMenu(card, columns: columns, canEdit: board.canEdit)
                                    }
                                }
                                if col.hasMore {
                                    Button("Load more") {
                                        Task {
                                            await appState.loadMoreRoadmapGroup(groupId: col.id, isColumn: true, request: boardRequest)
                                        }
                                    }
                                    .buttonStyle(OutlineButtonStyle())
                                    .padding(.top, 4)
                                }
                            }
                        }
                        .padding(16)
                    }
                    .refreshable {
                        await appState.loadRoadmap(boardRequest, quiet: true)
                    }
                    .tag(col.id)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
        }
    }

    @ViewBuilder
    private func roadmapCardMenu(_ card: RoadmapCard, columns: [RoadmapColumnView], canEdit: Bool) -> some View {
        Button {
            path.append(.item(card.id))
        } label: {
            Label("Open item", systemImage: "doc.text")
        }
        if canEdit {
            Menu("Move to") {
                ForEach(columns) { col in
                    Button(col.name) {
                        Task {
                            let res = await appState.moveRoadmapItem(
                                itemId: card.id, toColumn: col.id, version: card.version, reload: boardRequest
                            )
                            if res.ok { hapticCount += 1 }
                        }
                    }
                }
            }
            Menu("Priority") {
                ForEach([3, 2, 1, 0], id: \.self) { level in
                    Button(RoadmapPriorityLabel.name(level)) {
                        Task {
                            let req = CompanionRoadmapUpdateRequest(
                                itemId: card.id, version: card.version, priority: level, idempotencyKey: UUID().uuidString
                            )
                            let res = await appState.updateRoadmapItem(req, reload: boardRequest)
                            if res.ok { hapticCount += 1 }
                        }
                    }
                }
            }
            Button {
                dismissKeyboard(); promoteTargetCard = card
            } label: {
                Label("Turn into task", systemImage: "arrow.right.circle")
            }
            Divider()
            Button(role: .destructive) {
                Task {
                    let res = await appState.archiveRoadmapItem(
                        itemId: card.id, version: card.version, fromSwipe: false, reload: boardRequest
                    )
                    if res.ok { hapticCount += 1 }
                }
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
        }
    }
}

// MARK: - iPad Multi-Column Board + Drag-and-Drop + Inspector + Hardware-Keyboard Linear Keys

struct IPadRoadmapView: View {
    let appState: CompanionAppState
    var onOpenTask: (String) -> Void

    @State private var layout: RoadmapLayoutMode = .board
    @State private var groupBy: RoadmapGroupBy = .column
    @State private var sort: RoadmapOrdering = .manual
    @State private var showCompleted: Bool = true
    @State private var selectedRepo: String? = nil
    @State private var selectedPriority: Int? = nil
    @State private var columnFilter: [String]? = nil
    @State private var searchText: String = ""

    @State private var selectedItemId: String? = nil
    @State private var showInspector: Bool = true
    @State private var dragTargetColumnId: String? = nil

    @State private var showDisplaySheet = false
    @State private var showQuickAdd = false
    @State private var activeDraft: CompanionRoadmapDraft? = nil
    @State private var showShortcuts = false
    @State private var moveTargetCard: RoadmapCard? = nil
    @State private var priorityTargetCard: RoadmapCard? = nil
    @State private var promoteTargetCard: RoadmapCard? = nil
    @State private var keyState = CompanionRoadmapKeymap.State()
    @State private var keyStatusHint: String? = nil
    @State private var hapticCount = 0

    @FocusState private var searchFocused: Bool
    @FocusState private var boardFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance

    private var boardRequest: CompanionRoadmapBoardRequest {
        CompanionRoadmapBoardRequest(
            repo: selectedRepo,
            q: searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : searchText.trimmingCharacters(in: .whitespacesAndNewlines),
            columns: columnFilter,
            priorities: selectedPriority.map { [$0] },
            groupBy: groupBy,
            sort: sort,
            orderCompletedByRecency: true,
            showCompleted: showCompleted
        )
    }

    private var state: Loadable<RoadmapBoardResponse> { appState.roadmapBoardState }

    private var orderedCards: [RoadmapCard] {
        guard let board = state.value else { return [] }
        if layout == .list, let groups = board.groups {
            return groups.flatMap(\.items)
        }
        return board.columns.flatMap(\.items)
    }

    private var selectedCard: RoadmapCard? {
        guard let id = selectedItemId else { return nil }
        return orderedCards.first(where: { $0.id == id })
    }

    var body: some View {
        VStack(spacing: 0) {
            iPadToolbar
            Divider().background(ToolrollTheme.border)
            if let notice = appState.roadmapNotice {
                HStack {
                    Text(notice).font(.footnote).foregroundStyle(ToolrollTheme.ink)
                    Spacer()
                    Button("Dismiss") { appState.roadmapNotice = nil }.font(.caption)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(ToolrollTheme.raised)
            }
            HStack(spacing: 0) {
                mainArea
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                if showInspector, let selectedItemId {
                    Divider().background(ToolrollTheme.border)
                    RoadmapDetailView(
                        appState: appState,
                        itemId: selectedItemId,
                        reloadRequest: boardRequest,
                        onOpenTask: onOpenTask,
                        onDismissInspector: { showInspector = false }
                    )
                    .id(selectedItemId)
                    .frame(width: 360)
                    .background(ToolrollTheme.paper)
                }
            }
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if showQuickAdd {
                RoadmapQuickAddComposer(
                    appState: appState,
                    cancel: { showQuickAdd = false },
                    initialDraft: activeDraft,
                    columns: state.value?.columns ?? [],
                    projects: state.value?.projects ?? [],
                    reloadRequest: boardRequest
                ) { newId in
                    if let newId {
                        selectedItemId = newId
                        showInspector = true
                    }
                    showQuickAdd = false
                    hapticCount += 1
                }
            }
        }
        .onChange(of: showQuickAdd) { _, open in
            if !open {
                activeDraft = nil
                syncPendingFromAppState()
            }
        }
        .onChange(of: appState.chatScope) { _, _ in showQuickAdd = false }
        .focusable()
        .focused($boardFocused)
        .onKeyPress { press in
            handleKeyPress(press)
        }
        .task {
            await appState.loadRoadmap(boardRequest, quiet: state.value != nil)
            syncPendingFromAppState()
            if selectedItemId == nil {
                selectedItemId = orderedCards.first?.id
            }
            if !showQuickAdd { boardFocused = true }
        }
        .onChange(of: boardRequest) { _, req in
            Task { await appState.loadRoadmap(req, quiet: true) }
        }
        .onChange(of: appState.liveRoadmapTick) { _, _ in
            Task { await appState.loadRoadmap(boardRequest, quiet: true) }
        }
        .onChange(of: appState.refreshTick) { _, _ in
            Task { await appState.loadRoadmap(boardRequest, quiet: true) }
        }
        .onChange(of: appState.pendingRoadmapDraft) { _, _ in syncPendingFromAppState() }
        .onChange(of: appState.pendingRoadmapItemId) { _, _ in syncPendingFromAppState() }
        .sheet(isPresented: $showDisplaySheet) {
            RoadmapDisplaySheet(
                groupBy: $groupBy,
                sort: $sort,
                showCompleted: $showCompleted,
                selectedRepo: $selectedRepo,
                selectedPriority: $selectedPriority,
                projects: state.value?.projects ?? []
            )
        }
        .popover(isPresented: $showShortcuts) {
            RoadmapShortcutsSheet().choicePopover()
        }
        .sheet(item: $promoteTargetCard) { card in
            RoadmapPromoteSheet(
                appState: appState,
                itemId: card.id,
                defaultRepo: card.repo,
                reloadRequest: boardRequest
            ) { taskId in
                promoteTargetCard = nil
                hapticCount += 1
                onOpenTask(taskId)
            }
        }
        .confirmationDialog(
            "Move “\(moveTargetCard?.title ?? "")”",
            isPresented: Binding(get: { moveTargetCard != nil }, set: { if !$0 { moveTargetCard = nil } }),
            titleVisibility: .visible
        ) {
            if let card = moveTargetCard, let cols = state.value?.columns {
                ForEach(cols) { col in
                    Button(col.name) {
                        Task {
                            let res = await appState.moveRoadmapItem(itemId: card.id, toColumn: col.id, version: card.version, reload: boardRequest)
                            if res.ok { hapticCount += 1 }
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog(
            "Priority for “\(priorityTargetCard?.title ?? "")”",
            isPresented: Binding(get: { priorityTargetCard != nil }, set: { if !$0 { priorityTargetCard = nil } }),
            titleVisibility: .visible
        ) {
            if let card = priorityTargetCard {
                ForEach([3, 2, 1, 0], id: \.self) { level in
                    Button(RoadmapPriorityLabel.name(level)) {
                        Task {
                            let req = CompanionRoadmapUpdateRequest(itemId: card.id, version: card.version, priority: level, idempotencyKey: UUID().uuidString)
                            let res = await appState.updateRoadmapItem(req, reload: boardRequest)
                            if res.ok { hapticCount += 1 }
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .sensoryFeedback(.impact(weight: .light), trigger: hapticCount)
    }

    private func syncPendingFromAppState() {
        if !showQuickAdd, let draft = appState.pendingRoadmapDraft {
            appState.pendingRoadmapDraft = nil
            activeDraft = draft
            showQuickAdd = true
        }
        if let itemId = appState.pendingRoadmapItemId {
            appState.pendingRoadmapItemId = nil
            selectedItemId = itemId
            showInspector = true
        }
    }

    private var iPadToolbar: some View {
        HStack(spacing: 12) {
            Text("Roadmap")
                .font(.title3.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .accessibilityIdentifier("ipad.roadmap.title")

            if let columnFilter, !columnFilter.isEmpty {
                Button {
                    self.columnFilter = nil
                } label: {
                    Label("Clear column filter", systemImage: "xmark.circle")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(OutlineButtonStyle())
            }

            if let hint = keyStatusHint {
                Text(hint)
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
            }

            Spacer()

            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
                TextField("Search (/)", text: $searchText)
                    .font(.subheadline)
                    .focused($searchFocused)
                    .frame(width: 180)
                    .autocorrectionDisabled()
                if !searchText.isEmpty {
                    Button { searchText = "" } label: {
                        Image(systemName: "xmark.circle.fill").font(.caption).foregroundStyle(ToolrollTheme.muted)
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))

            Picker("Layout", selection: $layout) {
                Label("Board", systemImage: "rectangle.split.3x1").tag(RoadmapLayoutMode.board)
                Label("List", systemImage: "list.bullet").tag(RoadmapLayoutMode.list)
            }
            .pickerStyle(.segmented)
            .frame(width: 150)
            .accessibilityIdentifier("ipad.roadmap.layout")

            Button {
                dismissKeyboard()
                showDisplaySheet = true
            } label: {
                Image(systemName: "line.3.horizontal.decrease.circle")
            }
            .buttonStyle(OutlineButtonStyle())
            .accessibilityLabel("Display and filter")

            Button {
                showInspector.toggle()
            } label: {
                Image(systemName: "sidebar.right")
            }
            .buttonStyle(OutlineButtonStyle())
            .accessibilityLabel("Toggle detail inspector")

            Button {
                showShortcuts = true
            } label: {
                Image(systemName: "keyboard")
            }
            .buttonStyle(OutlineButtonStyle())
            .accessibilityLabel("Keyboard shortcuts")

            if state.value?.canEdit ?? appState.canRunActions {
                Button {
                    activeDraft = nil
                    showQuickAdd = true
                } label: {
                    Label("New", systemImage: "plus")
                }
                .buttonStyle(SignalButtonStyle())
                .accessibilityIdentifier("ipad.roadmap.add")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    @ViewBuilder
    private var mainArea: some View {
        if let board = state.value {
            if layout == .board {
                multiColumnBoard(board)
            } else {
                iPadGroupedList(board)
            }
        } else if state.isLoading {
            ProgressView("Loading roadmap…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let failure = state.failure {
            VStack(spacing: 10) {
                Text(failure).font(.subheadline).foregroundStyle(ToolrollTheme.muted)
                Button("Try again") { Task { await appState.loadRoadmap(boardRequest) } }
                    .buttonStyle(OutlineButtonStyle())
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            Spacer()
        }
    }

    private func multiColumnBoard(_ board: RoadmapBoardResponse) -> some View {
        ScrollView(.horizontal) {
            LazyHStack(alignment: .top, spacing: 14) {
                ForEach(board.columns) { col in
                    let isDropTargeted = dragTargetColumnId == col.id
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 6) {
                            RoadmapStatusGlyph(role: col.role)
                            Text(col.name)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.ink)
                            Text("\(col.totalCount)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(ToolrollTheme.muted)
                            Spacer()
                            if let wip = col.wipLimit {
                                Text("WIP \(wip)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(col.totalCount > wip ? ToolrollTheme.danger : ToolrollTheme.muted)
                            }
                        }
                        .padding(.horizontal, 4)

                        ScrollView {
                            LazyVStack(spacing: 8) {
                                ForEach(col.items) { card in
                                    Button {
                                        selectedItemId = card.id
                                        showInspector = true
                                    } label: {
                                        RoadmapBoardCardView(
                                            card: card,
                                            columnRole: col.role,
                                            isSelected: selectedItemId == card.id
                                        )
                                    }
                                    .buttonStyle(.plain)
                                    .draggable(card.id) {
                                        RoadmapBoardCardView(card: card, columnRole: col.role, isSelected: true)
                                            .frame(width: 280)
                                    }
                                    .contextMenu {
                                        Button("Move to…") { moveTargetCard = card }
                                        Button("Priority…") { priorityTargetCard = card }
                                        Button("Turn into task") { dismissKeyboard(); promoteTargetCard = card }
                                    }
                                }
                                if col.hasMore {
                                    Button("Load more") {
                                        Task {
                                            await appState.loadMoreRoadmapGroup(groupId: col.id, isColumn: true, request: boardRequest)
                                        }
                                    }
                                    .buttonStyle(OutlineButtonStyle())
                                    .padding(.top, 4)
                                }
                            }
                        }
                    }
                    .padding(12)
                    .frame(width: 300)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .background(
                        isDropTargeted ? ToolrollTheme.raised : ToolrollTheme.paper,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(isDropTargeted ? appearance.signal : ToolrollTheme.border, lineWidth: isDropTargeted ? 1.5 : 1)
                    )
                    .dropDestination(for: String.self) { droppedIds, _ in
                        guard board.canEdit, let itemId = droppedIds.first else { return false }
                        let existing = orderedCards.first(where: { $0.id == itemId })
                        guard existing?.columnId != col.id else { return true }
                        Task {
                            let res = await appState.moveRoadmapItem(
                                itemId: itemId, toColumn: col.id, version: existing?.version, reload: boardRequest
                            )
                            if res.ok { hapticCount += 1 }
                        }
                        return true
                    } isTargeted: { targeted in
                        let update = { dragTargetColumnId = targeted ? col.id : (dragTargetColumnId == col.id ? nil : dragTargetColumnId) }
                        if reduceMotion { update() } else { withAnimation(.snappy(duration: 0.15)) { update() } }
                    }
                    .accessibilityIdentifier("ipad.roadmap.column.\(col.id)")
                }
            }
            .padding(16)
        }
    }

    private func iPadGroupedList(_ board: RoadmapBoardResponse) -> some View {
        let groups = board.groups ?? board.columns.map { col in
            RoadmapGroupView(
                id: col.id, name: col.name, role: col.role, wipLimit: col.wipLimit, isColumn: true,
                totalCount: col.totalCount, shownCount: col.shownCount, hasMore: col.hasMore,
                nextCursor: col.nextCursor, items: col.items
            )
        }
        let roleMap = Dictionary(uniqueKeysWithValues: board.columns.map { ($0.id, $0.role) })
        return List {
            ForEach(groups) { group in
                Section(header: Text("\(group.name) (\(group.totalCount))").font(.caption.weight(.semibold))) {
                    ForEach(group.items) { card in
                        Button {
                            selectedItemId = card.id
                            showInspector = true
                        } label: {
                            HStack(spacing: 10) {
                                RoadmapStatusGlyph(role: roleMap[card.columnId] ?? "inbox", needsYou: card.needsYou)
                                Text(card.title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(ToolrollTheme.ink)
                                    .lineLimit(1)
                                Spacer()
                                if card.needsYou { Text("Needs you").font(.caption).foregroundStyle(.secondary) }
                                if let proj = card.projectName {
                                    Text(proj).font(.caption).foregroundStyle(ToolrollTheme.muted)
                                }
                                RoadmapPriorityBars(priority: card.priority)
                            }
                            .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(selectedItemId == card.id ? ToolrollTheme.raised : ToolrollTheme.surface)
                    }
                    if group.hasMore {
                        Button("Load more") {
                            Task {
                                await appState.loadMoreRoadmapGroup(groupId: group.id, isColumn: group.isColumn, request: boardRequest)
                            }
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
    }

    private func handleKeyPress(_ press: KeyPress) -> KeyPress.Result {
        if searchFocused || showQuickAdd { return .ignored }
        let keyStr: String = {
            switch press.key {
            case .downArrow: return "ArrowDown"
            case .upArrow: return "ArrowUp"
            case .return: return "Enter"
            case .escape: return "Escape"
            default: return press.characters
            }
        }()
        let input = CompanionRoadmapKeyInput(
            key: keyStr,
            command: press.modifiers.contains(.command),
            shift: press.modifiers.contains(.shift),
            option: press.modifiers.contains(.option),
            control: press.modifiers.contains(.control)
        )
        let resolution = keyState.resolve(input)
        switch resolution {
        case .unhandled:
            keyStatusHint = nil
            return .ignored
        case .pendingChord(let prefix):
            keyStatusHint = "\(prefix)…"
            return .handled
        case .help:
            keyStatusHint = nil
            showShortcuts = true
            return .handled
        case .commandMenu:
            keyStatusHint = nil
            AppCommands.shared.send(.jump)
            return .handled
        case .action(let action):
            keyStatusHint = nil
            performShortcut(action)
            return .handled
        }
    }

    private func performShortcut(_ action: CompanionRoadmapShortcutAction) {
        let cards = orderedCards
        switch action {
        case .moveDown:
            guard !cards.isEmpty else { return }
            if let id = selectedItemId, let idx = cards.firstIndex(where: { $0.id == id }) {
                selectedItemId = cards[min(cards.count - 1, idx + 1)].id
            } else {
                selectedItemId = cards.first?.id
            }
        case .moveUp:
            guard !cards.isEmpty else { return }
            if let id = selectedItemId, let idx = cards.firstIndex(where: { $0.id == id }) {
                selectedItemId = cards[max(0, idx - 1)].id
            } else {
                selectedItemId = cards.first?.id
            }
        case .open:
            if selectedItemId != nil { showInspector = true }
        case .escape:
            if showInspector { showInspector = false } else { selectedItemId = nil }
        case .toggleLayout:
            layout = (layout == .board) ? .list : .board
        case .toggleInspector:
            showInspector.toggle()
        case .search:
            searchFocused = true
        case .goInbox:
            if let id = state.value?.columns.first(where: { $0.role == "inbox" })?.id { columnFilter = [id] }
        case .goNext:
            if let id = state.value?.columns.first(where: { $0.role == "next_up" })?.id { columnFilter = [id] }
        case .goDone:
            if let id = state.value?.columns.first(where: { $0.role == "done" })?.id { columnFilter = [id] }
        case .goMine:
            columnFilter = nil
        case .create:
            activeDraft = nil
            showQuickAdd = true
        case .status:
            if let card = selectedCard { moveTargetCard = card }
        case .priority:
            if let card = selectedCard { priorityTargetCard = card }
        case .promote:
            if let card = selectedCard { dismissKeyboard(); promoteTargetCard = card }
        case .labelAdd, .comment:
            if selectedItemId != nil { showInspector = true }
        case .filter:
            dismissKeyboard()
            showDisplaySheet = true
        case .copyId:
            if let id = selectedItemId {
                UIPasteboard.general.string = id
                appState.roadmapNotice = "Copied \(id)."
            }
        }
    }
}
