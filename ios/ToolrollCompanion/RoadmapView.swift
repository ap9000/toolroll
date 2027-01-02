import SwiftUI
import ToolrollCompanionCore
import ToolrollShared
import ToolrollSharedUI
import UIKit

enum RoadmapLayoutMode: String, CaseIterable {
    case list
    case board
}

enum RoadmapRoute: Hashable {
    case item(String)
    case task(String)
    case diff(DiffRoute)
    case terminal(Route)
}

// Only text edits wait. Refreshes, live events, filters and pagination use the same applied query.
struct RoadmapSearch: ViewModifier {
    let text: String
    @Binding var query: String?
    func body(content: Content) -> some View {
        let next = text.trimmingCharacters(in: .whitespacesAndNewlines)
        content.task(id: next) {
            guard next != query else { return }
            await Self.apply(next) { query = $0 }
        }
    }

    static func apply(_ next: String,
                      wait: @MainActor (Duration) async throws -> Void = { try await ContinuousClock().sleep(for: $0) },
                      update: (String?) -> Void) async {
        if !next.isEmpty {
            do { try await wait(.milliseconds(200)) } catch { return }
        }
        guard !Task.isCancelled else { return }
        update(next.isEmpty ? nil : next)
    }
}

private struct RoadmapLoad: Equatable {
    let scope: String?
    let request: CompanionRoadmapBoardRequest
    let live: Int
    let refresh: Int
}

private struct RoadmapUpdates: ViewModifier {
    let app: CompanionAppState
    let request: CompanionRoadmapBoardRequest
    let onOpen: () -> Void
    @State private var opened = false

    func body(content: Content) -> some View {
        let load = RoadmapLoad(scope: app.chatScope, request: request, live: app.liveRoadmapTick, refresh: app.refreshTick)
        content
            .task(id: load) {
                guard !Task.isCancelled, app.chatScope == load.scope else { return }
                await app.loadRoadmap(load.request, quiet: app.roadmapBoardState.value != nil)
                guard !Task.isCancelled, app.chatScope == load.scope, !opened else { return }
                opened = true
                onOpen()
            }
            .onDisappear { opened = false }
    }
}

struct RoadmapRowActions<Actions: View>: ViewModifier {
    let appState: CompanionAppState
    let card: RoadmapCard
    let canEdit: Bool
    let archived: Bool
    let request: CompanionRoadmapBoardRequest
    var parent: String? = nil
    @ViewBuilder var actions: () -> Actions

    func body(content: Content) -> some View {
        let key = "roadmap:" + card.id
        content.modifier(ListActions(app: appState, id: key, title: card.title, link: appState.listURL("/roadmap/" + card.id),
                              archived: archived, canFile: canEdit, canSwipe: card.schemaId != "security-finding@1",
                              deleteDetail: "Moves this item to Archived for everyone. Turn on Show archived to restore it.",
                              file: { operation, swipe in
            let session = appState.canvasSession
            if appState.usesDemoData {
                try await appState.setListItem(key, to: operation == .restore ? .normal : operation == .delete ? .deleted : .archived)
            } else if operation == .restore {
                let change = CompanionRoadmapUpdateRequest(itemId: card.id, version: card.version, archived: false,
                                                            idempotencyKey: UUID().uuidString)
                let result = await appState.updateRoadmapItem(change, reload: request)
                if !result.ok { throw ApprovalLocalRefusal(result.message ?? "Couldn't restore this item.") }
            } else {
                let result = await appState.archiveRoadmapItem(itemId: card.id, version: card.version, fromSwipe: swipe,
                    reason: operation == .delete ? "Deleted from iPhone" : nil, reload: request)
                if !result.ok { throw ApprovalLocalRefusal(result.message ?? "Couldn't archive this item.") }
            }
            if let parent, session == appState.canvasSession, !appState.usesDemoData {
                await appState.loadRoadmapItem(id: parent, quiet: true)
            }
        }) {
            actions()
        } preview: { EmptyView() })
    }
}

// MARK: - iPhone Roadmap (Grouped List + Swipe Actions + Board Pager + Quick-Add)

struct RoadmapView: View {
    let appState: CompanionAppState

    @State private var layout: RoadmapLayoutMode = .list
    @State private var groupBy: RoadmapGroupBy = .column
    @State private var sort: RoadmapOrdering = .manual
    @State private var includeArchived = false
    @State private var showCompleted: Bool = true
    @State private var selectedRepo: String? = nil
    @State private var selectedPriority: Int? = nil
    @State private var searchText: String = ""
    @State private var query: String?
    @State private var collapsedGroups: Set<String> = []
    @State private var selectedBoardColumn: String = "inbox"
    @State private var path: [RoadmapRoute] = []

    @State private var showDisplaySheet = false
    @State private var showQuickAdd = false
    @State private var activeDraft: CompanionRoadmapDraft? = nil
    @State private var promoteTargetCard: RoadmapCard? = nil
    @State private var hapticCount = 0

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance

    private var boardRequest: CompanionRoadmapBoardRequest {
        CompanionRoadmapBoardRequest(
            repo: selectedRepo,
            q: query,
            priorities: selectedPriority.map { [$0] },
            includeArchived: includeArchived,
            groupBy: groupBy,
            sort: sort,
            orderCompletedByRecency: true,
            showCompleted: showCompleted,
            showSubItems: includeArchived ? true : nil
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
            .composerBar {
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
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: RoadmapRoute.self) { route in
                switch route {
                case .item(let id):
                    RoadmapDetailView(
                        appState: appState,
                        itemId: id,
                        reloadRequest: boardRequest,
                        onOpenTask: { taskId in path.append(.task(taskId)) },
                        onOpenItem: { id in path.append(.item(id)) }
                    )
                case .task(let taskId):
                    TaskDetailView(appState: appState, taskId: taskId)
                case .diff(let diff):
                    DiffFileView(appState: appState, route: diff)
                case .terminal(let route):
                    RouteScreen(appState: appState, route: route)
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
            case .terminals, .taskTerminal, .terminalSession: path.append(.terminal(route))
            }
        })
        .modifier(RoadmapSearch(text: searchText, query: $query))
        .modifier(RoadmapUpdates(app: appState, request: boardRequest) {
            syncPendingFromAppState()
        })
        .onChange(of: path) { SystemRouter.shared.cancelAlert() }
        .cancelAlertOnPresentation(showQuickAdd || showDisplaySheet)
        .onChange(of: appState.pendingRoadmapDraft) { _, _ in syncPendingFromAppState() }
        .onChange(of: appState.pendingRoadmapItemId) { _, _ in syncPendingFromAppState() }
        .sheet(isPresented: $showDisplaySheet) {
            RoadmapDisplaySheet(
                groupBy: $groupBy,
                sort: $sort,
                showCompleted: $showCompleted,
                includeArchived: $includeArchived,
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

    private var boardTitle: some View {
        HStack(spacing: 2) {
            if !showQuickAdd {
                Button { appState.leadChat.selectTab(.work) } label: {
                    Image(systemName: "chevron.left").frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .accessibilityLabel("Back to For you")
            }
            Text("Roadmap").font(.title2.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
                .accessibilityIdentifier("roadmap.title")
        }
    }

    private var boardActions: some View {
        HStack(spacing: 4) {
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
            .frame(minWidth: 44, minHeight: 44)
            .accessibilityLabel("Display and filter")
            .accessibilityIdentifier("roadmap.filter.button")

            if state.value?.canEdit ?? appState.canRunActions {
                Button {
                    showQuickAdd = true
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.title3)
                        .foregroundStyle(appearance.tint)
                }
                .frame(minWidth: 44, minHeight: 44)
                .accessibilityLabel("New roadmap item")
                .accessibilityIdentifier("roadmap.add.button")
            }
        }
    }

    private var headerBar: some View {
        VStack(spacing: 10) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 4) { boardTitle.fixedSize(); Spacer(minLength: 0); boardActions.fixedSize() }
                VStack(alignment: .leading, spacing: 0) { boardTitle; boardActions }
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
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .background(ToolrollTheme.paper)
    }

    private var hasActiveFilters: Bool {
        selectedRepo != nil || selectedPriority != nil || groupBy != .column || sort != .manual || !showCompleted || includeArchived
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
                PhoneUpdateLink(appState: appState, feature: "Roadmap") {
                    Text("Update Toolroll on your Mac")
                        .font(DesignTokens.typeHeadline)
                    Text("Roadmap needs a newer version of Toolroll.")
                        .font(DesignTokens.typeFootnote)
                        .multilineTextAlignment(.center)
                }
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
            if displayedGroups.allSatisfy({ ordered($0.items).isEmpty }) {
                Section {
                    VStack(spacing: 8) {
                        Text("No roadmap items match")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                        if board.canEdit {
                            Button("Add item") {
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
                            ForEach(ordered(group.items)) { card in
                                cardButton(card, board: board, role: roleMap[card.columnId] ?? "inbox", boardLayout: false)
                                    .listRowBackground(ToolrollTheme.surface)
                                    .listRowSeparatorTint(ToolrollTheme.hairline)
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
                            if reduceMotion { toggle() } else { withAnimation(interactionSpring) { toggle() } }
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
                                Text("\(appState.usesDemoData ? ordered(group.items).count : group.totalCount)")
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
        .listGutter()
        .scrollContentBackground(.hidden)
        .refreshable {
            await appState.loadRoadmap(boardRequest, quiet: true)
        }
    }

    private func roadmapMeta(_ card: RoadmapCard) -> some View {
        let parts = [
            card.projectName,
            card.labels.first.map { $0.v.isEmpty ? $0.k : $0.v },
            card.subItemsTotal > 0 ? "\(card.subItemsDone) of \(card.subItemsTotal)" : nil,
        ].compactMap { $0 }.filter { !$0.isEmpty }
        let base = Text(verbatim: parts.joined(separator: " · ")).foregroundStyle(ToolrollTheme.muted)
        let status: Text? = card.linkedTasks.first.map { task in
            Text(verbatim: (parts.isEmpty ? "" : " · ") + task.statusWord)
                .fontWeight(.medium)
                .foregroundStyle(task.needsYou ? appearance.tintText : ToolrollTheme.muted)
        }
        return (status.map { base + $0 } ?? base)
            .font(.caption.monospacedDigit())
            .lineLimit(1)
            .truncationMode(.tail)
    }

    private func groupedRow(_ card: RoadmapCard, role: String, pinned: Bool = false, archived: Bool = false) -> some View {
        HStack(alignment: .top, spacing: 10) {
            RoadmapStatusGlyph(role: role, needsYou: card.needsYou)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 4) {
                Text(card.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                roadmapMeta(card)
            }
            Spacer(minLength: 4)
            HStack(spacing: 6) {
                if archived {
                    Image(systemName: "archivebox")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Archived")
                } else {
                    RowPin(pinned)
                }
                RoadmapPriorityBars(priority: card.priority)
            }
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
                            if reduceMotion { select() } else { withAnimation(interactionSpring) { select() } }
                        } label: {
                            HStack(spacing: 5) {
                                RoadmapStatusGlyph(role: col.role)
                                Text(col.name)
                                    .font(.caption.weight(.semibold))
                                Text("\(col.totalCount)")
                                    .font(.caption2.monospacedDigit())
                                    .opacity(0.75)
                            }
                            .foregroundStyle(active ? appearance.onTint : ToolrollTheme.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .frame(minHeight: 44)
                            .background(active ? appearance.tint : ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10))
                            .accessibilityAddTraits(active ? .isSelected : [])
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }

            TabView(selection: Binding(get: { activeId }, set: { selectedBoardColumn = $0 })) {
                ForEach(columns) { col in
                    List {
                        if ordered(col.items).isEmpty {
                            Text("Nothing in \(col.name)").foregroundStyle(.secondary)
                                .listRowBackground(Color.clear)
                        }
                        ForEach(ordered(col.items)) { card in
                            cardButton(card, board: board, role: col.role, boardLayout: true)
                                .listRowSeparator(.hidden)
                                .listRowBackground(Color.clear)
                        }
                        if col.hasMore {
                            Button("Load more") {
                                Task {
                                    await appState.loadMoreRoadmapGroup(groupId: col.id, isColumn: true, request: boardRequest)
                                }
                            }
                            .listRowBackground(ToolrollTheme.surface)
                        }
                    }
                    .listStyle(.plain)
                    .scrollContentBackground(.hidden)
                    .refreshable {
                        await appState.loadRoadmap(boardRequest, quiet: true)
                    }
                    .tag(col.id)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
        }
    }

    private func ordered(_ cards: [RoadmapCard]) -> [RoadmapCard] {
        let lists = appState.lists
        let visible = cards.filter { !appState.usesDemoData || includeArchived || !lists["roadmap:" + $0.id].hidden }
        return lists.ordered(visible) { "roadmap:" + $0.id }
    }

    private func cardButton(_ card: RoadmapCard, board: RoadmapBoardResponse, role: String, boardLayout: Bool) -> some View {
        let key = "roadmap:" + card.id
        let archived = card.archivedAt != nil || (appState.usesDemoData && appState.lists[key].hidden)
        let pinned = !archived && appState.lists[key] == .pinned
        return Button { path.append(.item(card.id)) } label: {
            Group {
                if boardLayout { RoadmapBoardCardView(card: card, columnRole: role, pinned: pinned, archived: archived) }
                else { groupedRow(card, role: role, pinned: pinned, archived: archived) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(RoadmapRowActions(appState: appState, card: card, canEdit: board.canEdit, archived: archived, request: boardRequest) {
            roadmapCardMenu(card, columns: board.columns, canEdit: board.canEdit && !archived)
        })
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
            if let projects = state.value?.projects, projects.contains(where: { $0.path != card.repo }) {
                Menu("Move to project") {
                    ForEach(projects.filter { $0.path != card.repo }, id: \.path) { project in
                        Button(project.name) {
                            let change = CompanionRoadmapUpdateRequest(itemId: card.id, version: card.version,
                                                                       repo: project.path, idempotencyKey: UUID().uuidString)
                            Task { await appState.updateRoadmapItem(change, reload: boardRequest) }
                        }
                    }
                }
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
    @State private var query: String?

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
            q: query,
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
        .composerBar {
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
        .focusable()
        .focused($boardFocused)
        .onKeyPress { press in
            handleKeyPress(press)
        }
        .modifier(RoadmapSearch(text: searchText, query: $query))
        .modifier(RoadmapUpdates(app: appState, request: boardRequest) {
            syncPendingFromAppState()
            if selectedItemId == nil {
                selectedItemId = orderedCards.first?.id
            }
            if !showQuickAdd && searchText.isEmpty { boardFocused = true }
        })
        .cancelAlertOnPresentation(showQuickAdd || showDisplaySheet)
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
        .sheet(isPresented: $showShortcuts) {
            RoadmapShortcutsSheet()
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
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
                        isDropTargeted ? appearance.tintSoft : ToolrollTheme.paper,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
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
                        if reduceMotion { update() } else { withAnimation(interactionSpring) { update() } }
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
                        .listRowBackground(ToolrollTheme.surface)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .listGutter()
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
