import Foundation
import ToolrollShared

public enum RoadmapLayoutMode: String, Sendable, CaseIterable, Equatable {
    case board
    case list
}

public enum RoadmapQuickActionKind: String, Sendable, CaseIterable, Equatable {
    case status
    case priority
    case labelAdd = "label-add"
    case labelRemove = "label-remove"
    case assign
    case rename
    case due
    case project
    case depRelates = "dep-relates"
    case depBlocks = "dep-blocks"
    case depBlockedBy = "dep-blocked-by"
    case goProject = "go-project"
    case goViews = "go-views"

    public var title: String {
        switch self {
        case .status: return "Change status"
        case .priority: return "Change priority"
        case .labelAdd: return "Add label"
        case .labelRemove: return "Remove label"
        case .assign: return "Assign"
        case .rename: return "Rename title"
        case .due: return "Set due date"
        case .project: return "Set project"
        case .depRelates: return "Relate to item"
        case .depBlocks: return "Mark blocking"
        case .depBlockedBy: return "Mark blocked by"
        case .goProject: return "Filter by project"
        case .goViews: return "Saved views"
        }
    }
}

public struct RoadmapQuickActionPrompt: Sendable, Equatable, Identifiable {
    public var id: String { "\(kind.rawValue)-\(itemId ?? "board")" }
    public let kind: RoadmapQuickActionKind
    public let itemId: String?

    public init(kind: RoadmapQuickActionKind, itemId: String? = nil) {
        self.kind = kind
        self.itemId = itemId
    }
}

public struct RoadmapDisplayGroup: Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let role: String?
    public let wipLimit: Int?
    public let isColumn: Bool
    public let totalCount: Int
    public let shownCount: Int
    public let hasMore: Bool
    public let nextCursor: String?
    public let items: [RoadmapCard]

    public init(
        id: String,
        name: String,
        role: String? = nil,
        wipLimit: Int? = nil,
        isColumn: Bool,
        totalCount: Int,
        shownCount: Int,
        hasMore: Bool,
        nextCursor: String? = nil,
        items: [RoadmapCard]
    ) {
        self.id = id
        self.name = name
        self.role = role
        self.wipLimit = wipLimit
        self.isColumn = isColumn
        self.totalCount = totalCount
        self.shownCount = shownCount
        self.hasMore = hasMore
        self.nextCursor = nextCursor
        self.items = items
    }
}

private struct RoadmapViewState: Codable {
    let layout: String
    let activeViewId: String?
    let query: RoadmapBoardQuery
    let collapsedGroups: Set<String>
    let selectedItemId: String?
}

@MainActor
public final class RoadmapController: ObservableObject {
    @Published public var board: RoadmapBoardResponse?
    @Published public var viewsMeta: RoadmapViewsResponse?
    @Published public var selectedItemId: String? {
        didSet { savePersistedViewState() }
    }
    @Published public var selectedDetail: RoadmapItemDetailResponse?
    @Published public var focusedItemId: String?
    @Published public var selectedIds: Set<String> = []
    @Published public var layout: RoadmapLayoutMode = .board {
        didSet { savePersistedViewState() }
    }
    @Published public var query: RoadmapBoardQuery = RoadmapBoardQuery() {
        didSet { savePersistedViewState() }
    }
    @Published public var activeViewId: String? {
        didSet { savePersistedViewState() }
    }
    @Published public var collapsedGroups: Set<String> = [] {
        didSet { savePersistedViewState() }
    }
    @Published public var peekCard: RoadmapCard?
    @Published public var activeQuickAction: RoadmapQuickActionPrompt?
    @Published public var showCreateSheet: Bool = false
    @Published public var createDefaultColumnId: String = "inbox"
    @Published public var showFilterPopover: Bool = false
    @Published public var showDisplayPopover: Bool = false
    @Published public var showShortcutsHelp: Bool = false
    @Published public var promoteItemId: String?
    @Published public var promotePreview: RoadmapPromotePreviewResponse?
    @Published public var promoteStale: Bool = false
    @Published public var promoteError: String?
    @Published public var isPromoteLoading: Bool = false
    @Published public var isLoading: Bool = false
    @Published public var commentDrafts: [String: String] = [:]
    @Published public var isLoadingDetail: Bool = false
    @Published public var loadingGroupId: String?
    @Published public var errorBanner: String?
    @Published public var searchFocusToken: Int = 0
    @Published public var editFocusToken: Int = 0
    @Published public var commentFocusToken: Int = 0
    @Published public var inspectorToggleToken: Int = 0
    @Published public var inspectorRevealToken: Int = 0
    @Published public var commandMenuToken: Int = 0
    @Published public var isInspectorVisible: Bool = false
    @Published public private(set) var sessionGeneration: UInt64 = 0

    public let undoCoordinator: RoadmapUndoCoordinator
    public private(set) var filterHistory: [RoadmapBoardQuery] = []
    private let defaults: UserDefaults
    private var boardRequest = UUID()
    private var isRestoringPersistedState: Bool = false
    private var keyState = RoadmapKeymap.State()
    private var client: ToolrollClient?
    private var isDemo: Bool = false
    private var viewerName: String = ""
    private var originURL: String = ""
    private var sessionIdentity: WorkspaceSessionIdentity?
    private var detailLoadTask: Task<Void, Never>?
    private var detailRequestSeq: UInt64 = 0
    public var copyHandler: @MainActor (String) -> Void = { _ in }
    public var onPromotedTask: (@MainActor (String) -> Void)?

    public init(undoCoordinator: RoadmapUndoCoordinator? = nil, defaults: UserDefaults = .standard) {
        self.undoCoordinator = undoCoordinator ?? RoadmapUndoCoordinator()
        self.defaults = defaults
    }

    public func toggleCollapsedGroup(_ groupId: String) {
        if collapsedGroups.contains(groupId) {
            collapsedGroups.remove(groupId)
        } else {
            collapsedGroups.insert(groupId)
        }
    }

    private var persistenceKey: String? {
        guard let id = sessionIdentity, !id.isDemo, !id.origin.isEmpty, !id.account.isEmpty,
              let workspace = id.workspaceId, !workspace.isEmpty else { return nil }
        return "toolroll.roadmap.\(id.origin.count).\(id.origin).\(id.account.count).\(id.account).\(workspace)"
    }

    private func savePersistedViewState() {
        guard !isRestoringPersistedState, let key = persistenceKey else { return }
        var filters = query
        filters.limit = nil
        let state = RoadmapViewState(layout: layout.rawValue, activeViewId: activeViewId, query: filters,
                                     collapsedGroups: collapsedGroups, selectedItemId: selectedItemId)
        if let data = try? JSONEncoder().encode(state) { defaults.set(data, forKey: key) }
    }

    private func restorePersistedViewState() {
        guard let key = persistenceKey, let data = defaults.data(forKey: key),
              let state = try? JSONDecoder().decode(RoadmapViewState.self, from: data) else { return }
        isRestoringPersistedState = true
        defer { isRestoringPersistedState = false }
        layout = RoadmapLayoutMode(rawValue: state.layout) ?? .board
        activeViewId = state.activeViewId
        query = state.query
        query.limit = nil
        collapsedGroups = state.collapsedGroups
        selectedItemId = state.selectedItemId
        focusedItemId = state.selectedItemId
    }

    public func configure(
        client: ToolrollClient?,
        isDemo: Bool,
        viewerName: String,
        originURL: String,
        workspaceId: String? = nil
    ) {
        let nextIdentity = WorkspaceSessionIdentity(
            origin: originURL,
            account: viewerName,
            workspaceId: workspaceId,
            isDemo: isDemo,
            clientToken: client.map(ObjectIdentifier.init)
        )
        if sessionIdentity != nextIdentity {
            resetSessionState()
            self.sessionIdentity = nextIdentity
            self.client = client
            self.isDemo = isDemo
            self.viewerName = viewerName
            self.originURL = originURL
            if isDemo {
                self.board = DemoFixtures.roadmapBoard
                if let first = DemoFixtures.roadmapCards.first {
                    self.selectedItemId = first.id
                    self.selectedDetail = DemoFixtures.roadmapDetail(for: first.id)
                    self.focusedItemId = first.id
                }
            } else {
                restorePersistedViewState()
            }
            return
        }
        self.client = client
        self.isDemo = isDemo
        self.viewerName = viewerName
        self.originURL = originURL
        if isDemo && self.board == nil {
            self.board = DemoFixtures.roadmapBoard
            if let first = DemoFixtures.roadmapCards.first {
                self.selectedItemId = first.id
                self.selectedDetail = DemoFixtures.roadmapDetail(for: first.id)
                self.focusedItemId = first.id
            }
        }
    }

    public func resetSessionState() {
        isRestoringPersistedState = true
        defer { isRestoringPersistedState = false }
        sessionGeneration &+= 1
        detailRequestSeq &+= 1
        detailLoadTask?.cancel()
        detailLoadTask = nil
        commentDrafts.removeAll()
        undoCoordinator.clear()
        keyState.clearPending()
        board = nil
        viewsMeta = nil
        selectedItemId = nil
        selectedDetail = nil
        focusedItemId = nil
        selectedIds.removeAll()
        layout = .board
        query = RoadmapBoardQuery()
        activeViewId = nil
        collapsedGroups.removeAll()
        peekCard = nil
        activeQuickAction = nil
        showCreateSheet = false
        showFilterPopover = false
        showDisplayPopover = false
        showShortcutsHelp = false
        promoteItemId = nil
        promotePreview = nil
        promoteStale = false
        promoteError = nil
        isPromoteLoading = false
        isLoading = false
        isLoadingDetail = false
        loadingGroupId = nil
        errorBanner = nil
        filterHistory.removeAll()
    }

    public var activeTargetItemId: String? {
        if let focusedItemId {
            return focusedItemId
        }
        if isInspectorVisible, let selectedItemId {
            return selectedItemId
        }
        return nil
    }

    public var statusLine: String? { undoCoordinator.statusLine }

    public var currentRoom: String {
        let bid = query.boardId
        return bid.isEmpty || bid == "global" ? "roadmap" : "roadmap:\(bid)"
    }

    public var displayGroups: [RoadmapDisplayGroup] {
        guard let board else { return [] }
        if let groups = board.groups {
            return groups.map { g in
                RoadmapDisplayGroup(
                    id: g.id,
                    name: g.name,
                    role: g.role,
                    wipLimit: g.wipLimit,
                    isColumn: g.isColumn,
                    totalCount: g.totalCount,
                    shownCount: g.shownCount,
                    hasMore: g.hasMore,
                    nextCursor: g.nextCursor,
                    items: g.items
                )
            }
        }
        return board.columns.map { col in
            RoadmapDisplayGroup(
                id: col.id,
                name: col.name,
                role: col.role,
                wipLimit: col.wipLimit,
                isColumn: true,
                totalCount: col.totalCount,
                shownCount: col.shownCount,
                hasMore: col.hasMore,
                nextCursor: col.nextCursor,
                items: col.items
            )
        }
    }

    public var flatCards: [RoadmapCard] {
        displayGroups.flatMap(\.items)
    }

    public var activeFilterChips: [(key: String, label: String)] {
        var chips: [(String, String)] = []
        if let q = query.q, !q.isEmpty { chips.append(("q", "Search: \(q)")) }
        if let repo = query.repo, !repo.isEmpty {
            let name = board?.projects.first(where: { $0.path == repo })?.name ?? repo
            chips.append(("repo", "Project: \(name)"))
        }
        if !query.columns.isEmpty {
            let names = query.columns.map { cid in board?.columns.first(where: { $0.id == cid })?.name ?? cid }
            chips.append(("columns", "Column: \(names.joined(separator: ", "))"))
        }
        if !query.priorities.isEmpty {
            let labels = query.priorities.map(Self.priorityName)
            chips.append(("priorities", "Priority: \(labels.joined(separator: ", "))"))
        }
        if !query.schemas.isEmpty { chips.append(("schemas", "Type: \(query.schemas.joined(separator: ", "))")) }
        if !query.provenances.isEmpty { chips.append(("provenances", "Origin: \(query.provenances.joined(separator: ", "))")) }
        if let actor = query.actor, !actor.isEmpty { chips.append(("actor", "Actor: \(actor)")) }
        for lbl in query.whereLabels { chips.append(("label:\(lbl)", lbl)) }
        if let blocked = query.blocked { chips.append(("blocked", blocked == "only" ? "Blocked only" : "Not blocked")) }
        if query.hasSubItems { chips.append(("subItems", "Has sub-items")) }
        if let due = query.due { chips.append(("due", "Due: \(due)")) }
        if let links = query.hasLinks { chips.append(("links", "Links: \(links)")) }
        if query.includeArchived { chips.append(("archived", "Includes archived")) }
        return chips
    }

    public static func priorityName(_ p: Int) -> String {
        switch p {
        case 3: return "High"
        case 2: return "Medium"
        case 1: return "Low"
        default: return "None"
        }
    }

    public func reloadBoard(alsoLoadViews: Bool = false) async {
        let gen = sessionGeneration
        if isDemo {
            board = DemoFixtures.roadmapBoard
            return
        }
        guard let boundClient = client else {
            errorBanner = "Connect to Toolroll to load the roadmap."
            return
        }
        let request = UUID()
        boardRequest = request
        let requestedQuery = query
        isLoading = true
        errorBanner = nil
        do {
            let fetched = try await boundClient.fetchRoadmapBoard(query: requestedQuery)
            guard sessionGeneration == gen, boardRequest == request, self.client === boundClient else { return }
            let restoring = board == nil && selectedDetail == nil && !isLoadingDetail
            board = fetched
            if restoring, let id = selectedItemId {
                if flatCards.contains(where: { $0.id == id }) {
                    await openItem(id)
                    guard sessionGeneration == gen, boardRequest == request else { return }
                } else {
                    selectedItemId = nil
                }
            }
            if let focused = focusedItemId, !flatCards.contains(where: { $0.id == focused }) {
                focusedItemId = flatCards.first?.id
            } else if focusedItemId == nil {
                focusedItemId = flatCards.first?.id
            }
            if alsoLoadViews || viewsMeta == nil {
                let fetchedViews = try? await boundClient.fetchRoadmapViews(boardId: requestedQuery.boardId)
                guard sessionGeneration == gen, boardRequest == request, self.client === boundClient else { return }
                viewsMeta = fetchedViews
            }
        } catch {
            guard sessionGeneration == gen, boardRequest == request, self.client === boundClient else { return }
            errorBanner = error.localizedDescription
        }
        if sessionGeneration == gen, boardRequest == request {
            isLoading = false
        }
    }

    public func openItem(_ itemId: String) async {
        detailLoadTask?.cancel()
        detailLoadTask = nil
        peekCard = nil
        prepareDetail(itemId)
        await loadDetail(itemId, sequence: detailRequestSeq)
    }

    private func syncInspectorToFocus(_ itemId: String) {
        guard isInspectorVisible else { return }
        detailLoadTask?.cancel()
        prepareDetail(itemId)
        detailLoadTask = Task { [weak self, sequence = detailRequestSeq] in
            await self?.loadDetail(itemId, sequence: sequence)
        }
    }

    private func prepareDetail(_ itemId: String) {
        detailRequestSeq &+= 1
        if selectedDetail?.item.id != itemId { selectedDetail = nil }
        selectedItemId = itemId
        focusedItemId = itemId
        isLoadingDetail = true
    }

    private func loadDetail(_ itemId: String, sequence: UInt64) async {
        guard detailRequestSeq == sequence else { return }
        defer { if detailRequestSeq == sequence { isLoadingDetail = false } }
        if isDemo {
            selectedDetail = DemoFixtures.roadmapDetail(for: itemId)
            return
        }
        guard let client, !Task.isCancelled else { return }
        do {
            let detail = try await client.fetchRoadmapItemDetail(id: itemId)
            guard detailRequestSeq == sequence, selectedItemId == itemId, !Task.isCancelled else { return }
            guard detail.item.id == itemId else {
                errorBanner = "The item changed. Open it again."
                return
            }
            selectedDetail = detail
        } catch {
            guard detailRequestSeq == sequence, !Task.isCancelled else { return }
            errorBanner = error.localizedDescription
        }
    }

    public func refreshSelectedDetail() async {
        guard let id = selectedItemId else { return }
        await openItem(id)
    }

    public func loadMore(group: RoadmapDisplayGroup) async {
        guard let boundClient = client, !isDemo, group.hasMore else { return }
        let gen = sessionGeneration
        loadingGroupId = group.id
        do {
            let page = try await boundClient.fetchRoadmapColumnPage(
                columnId: group.id,
                groupKey: group.isColumn ? nil : group.id,
                query: query,
                cursor: group.nextCursor
            )
            guard sessionGeneration == gen, self.client === boundClient else { return }
            if let existing = board {
                let resetGroup = page.reset == true
                if !group.isColumn, let groups = existing.groups {
                    let nextGroups = groups.map { g -> RoadmapGroupView in
                        guard g.id == group.id else { return g }
                        let merged: [RoadmapCard]
                        if resetGroup {
                            merged = page.items
                        } else {
                            let existingIds = Set(g.items.map(\.id))
                            merged = g.items + page.items.filter { !existingIds.contains($0.id) }
                        }
                        return RoadmapGroupView(
                            id: g.id,
                            name: g.name,
                            role: g.role,
                            wipLimit: g.wipLimit,
                            isColumn: g.isColumn,
                            totalCount: page.totalCount,
                            shownCount: merged.count,
                            hasMore: page.hasMore,
                            nextCursor: page.nextCursor,
                            items: merged
                        )
                    }
                    board = RoadmapBoardResponse(
                        version: existing.version,
                        board: existing.board,
                        columns: existing.columns,
                        groups: nextGroups,
                        projects: existing.projects,
                        latestSeq: existing.latestSeq,
                        canEdit: existing.canEdit,
                        totalCount: existing.totalCount,
                        shownCount: nextGroups.reduce(0) { $0 + $1.shownCount }
                    )
                } else {
                    let nextCols = existing.columns.map { col -> RoadmapColumnView in
                        guard col.id == group.id else { return col }
                        let merged: [RoadmapCard]
                        if resetGroup {
                            merged = page.items
                        } else {
                            let existingIds = Set(col.items.map(\.id))
                            merged = col.items + page.items.filter { !existingIds.contains($0.id) }
                        }
                        return RoadmapColumnView(
                            id: col.id,
                            name: col.name,
                            role: col.role,
                            wipLimit: col.wipLimit,
                            position: col.position,
                            totalCount: page.totalCount,
                            shownCount: merged.count,
                            hasMore: page.hasMore,
                            nextCursor: page.nextCursor,
                            items: merged
                        )
                    }
                    board = RoadmapBoardResponse(
                        version: existing.version,
                        board: existing.board,
                        columns: nextCols,
                        groups: existing.groups,
                        projects: existing.projects,
                        latestSeq: existing.latestSeq,
                        canEdit: existing.canEdit,
                        totalCount: existing.totalCount,
                        shownCount: nextCols.reduce(0) { $0 + $1.shownCount }
                    )
                }
            }
            errorBanner = nil
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return }
            errorBanner = error.localizedDescription
        }
        if sessionGeneration == gen {
            loadingGroupId = nil
        }
    }

    public func applyQuery(_ next: RoadmapBoardQuery, recordFilterHistory: Bool = true) async {
        let old = query
        if recordFilterHistory && filterSlice(old) != filterSlice(next) {
            if isFilterEmpty(next) {
                filterHistory.removeAll()
            } else {
                filterHistory = Array(filterHistory.suffix(19)) + [old]
            }
        }
        if old.boardId != next.boardId {
            detailLoadTask?.cancel()
            detailRequestSeq &+= 1
            isLoadingDetail = false
            selectedItemId = nil
            selectedDetail = nil
            focusedItemId = nil
            selectedIds.removeAll()
            collapsedGroups.removeAll()
            filterHistory.removeAll()
            activeViewId = nil
            board = nil
            viewsMeta = nil
        }
        query = next
        await reloadBoard()
    }

    public func clearLastFilter() async {
        if let prev = filterHistory.popLast() {
            var next = prev
            next.groupBy = query.groupBy
            next.groupLabelKey = query.groupLabelKey
            next.sort = query.sort
            next.orderCompletedByRecency = query.orderCompletedByRecency
            next.showCompleted = query.showCompleted
            next.showSubItems = query.showSubItems
            next.showEmptyGroups = query.showEmptyGroups
            query = next
            await reloadBoard()
            return
        }
        guard let lastChip = activeFilterChips.last else { return }
        await removeFilterChip(lastChip.key)
    }

    public func clearAllFilters() async {
        filterHistory.removeAll()
        var next = query
        next.q = nil
        next.repo = nil
        next.columns = []
        next.priorities = []
        next.whereLabels = []
        next.provenances = []
        next.actor = nil
        next.createdVia = []
        next.schemas = []
        next.blocked = nil
        next.hasSubItems = false
        next.due = nil
        next.hasLinks = nil
        next.includeArchived = false
        query = next
        await reloadBoard()
    }

    public func removeFilterChip(_ key: String) async {
        var next = query
        if key == "q" { next.q = nil }
        else if key == "repo" { next.repo = nil }
        else if key == "columns" { next.columns = [] }
        else if key == "priorities" { next.priorities = [] }
        else if key == "schemas" { next.schemas = [] }
        else if key == "provenances" { next.provenances = [] }
        else if key == "actor" { next.actor = nil }
        else if key.hasPrefix("label:") {
            let lbl = String(key.dropFirst("label:".count))
            next.whereLabels.removeAll { $0 == lbl }
        }
        else if key == "blocked" { next.blocked = nil }
        else if key == "subItems" { next.hasSubItems = false }
        else if key == "due" { next.due = nil }
        else if key == "links" { next.hasLinks = nil }
        else if key == "archived" { next.includeArchived = false }
        await applyQuery(next, recordFilterHistory: false)
    }

    public func selectSavedView(_ view: RoadmapSavedView?) async {
        filterHistory.removeAll()
        guard let view else {
            activeViewId = nil
            query = RoadmapBoardQuery(boardId: query.boardId)
            layout = .board
            await reloadBoard()
            return
        }
        activeViewId = view.id
        layout = view.spec.display.layout == "list" ? .list : .board
        let f = view.spec.filter
        let d = view.spec.display
        query = RoadmapBoardQuery(
            boardId: query.boardId,
            repo: f.repo,
            q: f.q,
            includeArchived: f.includeArchived ?? false,
            columns: f.columns ?? [],
            priorities: f.priorities ?? [],
            whereLabels: f.labels ?? [],
            provenances: f.provenances ?? [],
            actor: f.actor,
            createdVia: f.createdVia ?? [],
            schemas: f.schemas ?? [],
            blocked: f.blocked,
            hasSubItems: f.hasSubItems ?? false,
            due: f.due,
            hasLinks: f.hasLinks,
            groupBy: d.grouping,
            groupLabelKey: d.groupLabelKey,
            sort: d.ordering,
            orderCompletedByRecency: d.orderCompletedByRecency,
            showCompleted: d.showCompleted,
            showSubItems: d.showSubItems,
            showEmptyGroups: d.showEmptyGroups
        )
        await reloadBoard()
    }

    private func filterSlice(_ q: RoadmapBoardQuery) -> [String] {
        [
            q.repo ?? "",
            q.q ?? "",
            String(q.includeArchived),
            q.columns.joined(separator: ","),
            q.priorities.map(String.init).joined(separator: ","),
            q.whereLabels.joined(separator: ","),
            q.provenances.joined(separator: ","),
            q.actor ?? "",
            q.createdVia.joined(separator: ","),
            q.schemas.joined(separator: ","),
            q.blocked ?? "",
            String(q.hasSubItems),
            q.due ?? "",
            q.hasLinks ?? "",
        ]
    }

    private func isFilterEmpty(_ q: RoadmapBoardQuery) -> Bool {
        filterSlice(q).allSatisfy { $0.isEmpty || $0 == "false" }
    }

    @discardableResult
    public func createItem(
        title: String,
        body: String = "",
        columnId: String,
        priority: Int = 0,
        repo: String? = nil,
        schemaId: String = "item@1",
        labels: [String] = [],
        parentItemId: String? = nil
    ) async -> String? {
        guard let boundClient = client, !isDemo else { return nil }
        let gen = sessionGeneration
        do {
            let res = try await boundClient.createRoadmapItem(RoadmapCreateItemRequest(
                boardId: query.boardId,
                columnId: columnId,
                parentItemId: parentItemId,
                repo: repo,
                schemaId: schemaId,
                title: title,
                body: body.isEmpty ? nil : body,
                priority: priority,
                labels: labels.isEmpty ? nil : labels
            ))
            guard sessionGeneration == gen, self.client === boundClient else { return nil }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not create item."
                return nil
            }
            undoCoordinator.setStatus("Created \(res.itemId ?? "item").")
            await reloadBoard(alsoLoadViews: true)
            guard sessionGeneration == gen, self.client === boundClient else { return nil }
            if let id = res.itemId {
                await openItem(id)
            }
            return res.itemId
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return nil }
            errorBanner = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    public func moveItem(itemId: String, toColumnId: String, recordUndo: Bool = true) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        let existing = flatCards.first(where: { $0.id == itemId })
        let detailItem = selectedDetail?.item.id == itemId ? selectedDetail?.item : nil
        let fromColumnId = existing?.columnId ?? detailItem?.columnId
        let fromPosition = existing?.position ?? detailItem?.position
        let version = existing?.version ?? detailItem?.version
        let targetColName = board?.columns.first(where: { $0.id == toColumnId })?.name ?? toColumnId

        do {
            let res = try await boundClient.moveRoadmapItem(
                id: itemId,
                request: RoadmapMoveItemRequest(columnId: toColumnId, version: version)
            )
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not move item."
                return false
            }
            if recordUndo, let fromColumnId, fromColumnId != toColumnId {
                undoCoordinator.register(
                    actionName: "Move \(itemId)",
                    status: "Moved \(itemId) to \(targetColName)",
                    undo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.performRawMove(itemId: itemId, toColumnId: fromColumnId, position: fromPosition)
                    },
                    redo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.performRawMove(itemId: itemId, toColumnId: toColumnId, position: nil)
                    }
                )
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    private func performRawMove(itemId: String, toColumnId: String, position: Double?) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        do {
            let res = try await boundClient.moveRoadmapItem(
                id: itemId,
                request: RoadmapMoveItemRequest(columnId: toColumnId, position: position)
            )
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not move item."
                return false
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func updatePriority(itemId: String, priority: Int, recordUndo: Bool = true) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        let existing = flatCards.first(where: { $0.id == itemId })
        let detailItem = selectedDetail?.item.id == itemId ? selectedDetail?.item : nil
        let prevPriority = existing?.priority ?? detailItem?.priority
        let version = existing?.version ?? detailItem?.version
        do {
            let res = try await boundClient.updateRoadmapItem(id: itemId, version: version, priority: priority)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not update priority."
                return false
            }
            if recordUndo, let prevPriority, prevPriority != priority {
                undoCoordinator.register(
                    actionName: "Priority change on \(itemId)",
                    status: "Set \(itemId) priority to \(Self.priorityName(priority))",
                    undo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updatePriority(itemId: itemId, priority: prevPriority, recordUndo: false)
                    },
                    redo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updatePriority(itemId: itemId, priority: priority, recordUndo: false)
                    }
                )
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func updateTitleAndBody(itemId: String, title: String, body: String?, recordUndo: Bool = true) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        let prevTitle = selectedDetail?.item.id == itemId ? selectedDetail?.item.title : flatCards.first(where: { $0.id == itemId })?.title
        let prevBody = selectedDetail?.item.id == itemId ? selectedDetail?.item.body : nil
        let version = selectedDetail?.item.id == itemId ? selectedDetail?.item.version : flatCards.first(where: { $0.id == itemId })?.version
        do {
            let res = try await boundClient.updateRoadmapItem(id: itemId, version: version, title: title, body: body)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not save edits."
                return false
            }
            if recordUndo, let prevTitle {
                undoCoordinator.register(
                    actionName: "Edit \(itemId)",
                    status: "Updated \(itemId)",
                    undo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updateTitleAndBody(itemId: itemId, title: prevTitle, body: prevBody, recordUndo: false)
                    },
                    redo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updateTitleAndBody(itemId: itemId, title: title, body: body, recordUndo: false)
                    }
                )
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func updateAssignee(itemId: String, assignee: String?, recordUndo: Bool = true) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        let prev = selectedDetail?.item.id == itemId ? selectedDetail?.item.assignee : flatCards.first(where: { $0.id == itemId })?.assignee
        let version = selectedDetail?.item.id == itemId ? selectedDetail?.item.version : flatCards.first(where: { $0.id == itemId })?.version
        let clean = assignee?.trimmingCharacters(in: .whitespacesAndNewlines)
        let patch: RoadmapPatchValue<String> = (clean == nil || clean!.isEmpty) ? .clear : .set(clean!)
        do {
            let res = try await boundClient.updateRoadmapItem(id: itemId, version: version, assignee: patch)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not update assignee."
                return false
            }
            if recordUndo && prev != clean {
                let label = clean.flatMap { $0.isEmpty ? nil : "Assigned \(itemId) to \($0)" } ?? "Unassigned \(itemId)"
                undoCoordinator.register(
                    actionName: "Assign \(itemId)",
                    status: label,
                    undo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updateAssignee(itemId: itemId, assignee: prev, recordUndo: false)
                    },
                    redo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updateAssignee(itemId: itemId, assignee: clean, recordUndo: false)
                    }
                )
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func updateDueDate(itemId: String, dueAt: String?, recordUndo: Bool = true) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        let prev = selectedDetail?.item.id == itemId ? selectedDetail?.item.dueAt : flatCards.first(where: { $0.id == itemId })?.dueAt
        let version = selectedDetail?.item.id == itemId ? selectedDetail?.item.version : flatCards.first(where: { $0.id == itemId })?.version
        let patch: RoadmapPatchValue<String> = (dueAt == nil || dueAt!.isEmpty) ? .clear : .set(dueAt!)
        do {
            let res = try await boundClient.updateRoadmapItem(id: itemId, version: version, dueAt: patch)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not update due date."
                return false
            }
            if recordUndo && prev != dueAt {
                undoCoordinator.register(
                    actionName: "Due date on \(itemId)",
                    status: dueAt == nil ? "Cleared due date on \(itemId)" : "Updated due date on \(itemId)",
                    undo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updateDueDate(itemId: itemId, dueAt: prev, recordUndo: false)
                    },
                    redo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updateDueDate(itemId: itemId, dueAt: dueAt, recordUndo: false)
                    }
                )
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func updateProject(itemId: String, repo: String?, recordUndo: Bool = true) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        let prev = selectedDetail?.item.id == itemId ? selectedDetail?.item.repo : flatCards.first(where: { $0.id == itemId })?.repo
        let version = selectedDetail?.item.id == itemId ? selectedDetail?.item.version : flatCards.first(where: { $0.id == itemId })?.version
        let patch: RoadmapPatchValue<String> = (repo == nil || repo!.isEmpty) ? .clear : .set(repo!)
        do {
            let res = try await boundClient.updateRoadmapItem(id: itemId, version: version, repo: patch)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not update project."
                return false
            }
            if recordUndo && prev != repo {
                undoCoordinator.register(
                    actionName: "Project on \(itemId)",
                    status: "Updated project on \(itemId)",
                    undo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updateProject(itemId: itemId, repo: prev, recordUndo: false)
                    },
                    redo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.updateProject(itemId: itemId, repo: repo, recordUndo: false)
                    }
                )
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func setArchived(itemId: String, archived: Bool, recordUndo: Bool = true) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        let version = selectedDetail?.item.id == itemId ? selectedDetail?.item.version : flatCards.first(where: { $0.id == itemId })?.version
        do {
            let res = try await boundClient.updateRoadmapItem(id: itemId, version: version, archived: archived)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not update archive status."
                return false
            }
            if recordUndo {
                undoCoordinator.register(
                    actionName: archived ? "Archive \(itemId)" : "Restore \(itemId)",
                    status: archived ? "Archived \(itemId)" : "Restored \(itemId)",
                    undo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.setArchived(itemId: itemId, archived: !archived, recordUndo: false)
                    },
                    redo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.setArchived(itemId: itemId, archived: archived, recordUndo: false)
                    }
                )
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func mutateLabels(itemId: String, add: [String] = [], remove: [String] = [], recordUndo: Bool = true) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        do {
            let res = try await boundClient.mutateRoadmapLabels(id: itemId, add: add, remove: remove)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not update labels."
                return false
            }
            if recordUndo && (!add.isEmpty || !remove.isEmpty) {
                undoCoordinator.register(
                    actionName: "Labels on \(itemId)",
                    status: "Updated labels on \(itemId)",
                    undo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.mutateLabels(itemId: itemId, add: remove, remove: add, recordUndo: false)
                    },
                    redo: { [weak self] in
                        guard let self, self.sessionGeneration == gen, self.client === boundClient else { return false }
                        return await self.mutateLabels(itemId: itemId, add: add, remove: remove, recordUndo: false)
                    }
                )
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func addDependency(itemId: String, kind: String, targetItemId: String, reversed: Bool = false) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        let urlId = reversed ? targetItemId : itemId
        let bodyTarget = reversed ? itemId : targetItemId
        do {
            let res = try await boundClient.mutateRoadmapDeps(id: urlId, action: "add", kind: kind, targetItemId: bodyTarget)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not add dependency."
                return false
            }
            undoCoordinator.setStatus("Linked \(urlId) \(kind) \(bodyTarget).")
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func removeDependency(itemId: String, kind: String, targetItemId: String) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        do {
            let res = try await boundClient.mutateRoadmapDeps(id: itemId, action: "remove", kind: kind, targetItemId: targetItemId)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not remove dependency."
                return false
            }
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func addComment(itemId: String, body: String) async -> Bool {
        guard let boundClient = client, !isDemo else { return false }
        let gen = sessionGeneration
        let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        do {
            let res = try await boundClient.addRoadmapComment(id: itemId, body: trimmed)
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Could not post comment."
                return false
            }
            undoCoordinator.setStatus("Posted comment on \(itemId).")
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func runBulk(columnId: String? = nil, priority: Int? = nil, archive: Bool? = nil) async -> Bool {
        guard let boundClient = client, !isDemo, !selectedIds.isEmpty else { return false }
        let gen = sessionGeneration
        let targetIds = Array(selectedIds).sorted()
        do {
            let res = try await boundClient.bulkUpdateRoadmapItems(RoadmapBulkRequest(
                itemIds: targetIds,
                columnId: columnId,
                priority: priority,
                archive: archive
            ))
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            guard res.ok else {
                errorBanner = res.message ?? res.error ?? "Bulk update failed."
                return false
            }
            let count = targetIds.count
            selectedIds.removeAll()
            undoCoordinator.setStatus("Updated \(count) \(count == 1 ? "item" : "items").")
            await reloadBoard()
            return true
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return false }
            errorBanner = error.localizedDescription
            return false
        }
    }

    public func beginPromote(itemId: String) async {
        let gen = sessionGeneration
        promoteItemId = itemId
        promotePreview = nil
        promoteStale = false
        promoteError = nil
        isPromoteLoading = true
        guard let boundClient = client, !isDemo else {
            isPromoteLoading = false
            return
        }
        do {
            let fetched = try await boundClient.previewRoadmapPromote(id: itemId)
            guard sessionGeneration == gen, self.client === boundClient, promoteItemId == itemId else { return }
            promotePreview = fetched
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return }
            promoteError = error.localizedDescription
        }
        if sessionGeneration == gen {
            isPromoteLoading = false
        }
    }

    public func commitPromote(
        repo: String,
        title: String,
        goal: String,
        acceptance: [RoadmapPromoteAcceptance],
        planning: String,
        deliverable: String,
        checks: String?,
        allowAdditionalTask: Bool
    ) async -> String? {
        guard let boundClient = client, !isDemo, let itemId = promoteItemId, let preview = promotePreview else { return nil }
        let gen = sessionGeneration
        promoteError = nil
        promoteStale = false
        do {
            let edited = repo != (preview.repo ?? "")
                || title != preview.title
                || goal != preview.goal
                || acceptance != preview.acceptance
                || planning != preview.planning
                || deliverable != preview.deliverable
                || checks != preview.checks
                || allowAdditionalTask != preview.allowAdditionalTask

            var digest = preview.proposalDigest
            if edited {
                let refreshed = try await boundClient.previewRoadmapPromote(
                    id: itemId,
                    request: RoadmapPromotePreviewRequest(
                        repo: repo,
                        title: title,
                        goal: goal,
                        acceptance: acceptance,
                        planning: planning,
                        deliverable: deliverable,
                        checks: checks,
                        allowAdditionalTask: allowAdditionalTask
                    )
                )
                guard sessionGeneration == gen, self.client === boundClient else { return nil }
                if refreshed.itemVersion != preview.itemVersion {
                    promoteStale = true
                    promoteError = "This item changed while you were reviewing. Reload the preview to confirm the latest text."
                    return nil
                }
                digest = refreshed.proposalDigest
            }

            let promoted = try await boundClient.promoteRoadmapItem(
                id: itemId,
                request: RoadmapPromoteRequest(
                    itemVersion: preview.itemVersion,
                    proposalDigest: digest,
                    repo: repo,
                    title: title,
                    goal: goal,
                    acceptance: acceptance,
                    planning: planning,
                    deliverable: deliverable,
                    checks: checks,
                    allowAdditionalTask: allowAdditionalTask
                )
            )
            guard sessionGeneration == gen, self.client === boundClient else { return nil }
            guard promoted.ok, let taskId = promoted.taskId else {
                if promoted.error == "stale-proposal" { promoteStale = true }
                promoteError = promoted.message ?? promoted.error ?? "Could not create task."
                return nil
            }
            promoteItemId = nil
            promotePreview = nil
            undoCoordinator.setStatus("Turned \(itemId) into task \(taskId).")
            await reloadBoard()
            guard sessionGeneration == gen, self.client === boundClient else { return nil }
            if selectedItemId == itemId { await refreshSelectedDetail() }
            guard sessionGeneration == gen, self.client === boundClient else { return nil }
            onPromotedTask?(taskId)
            return taskId
        } catch let err as ToolrollClientError {
            guard sessionGeneration == gen, self.client === boundClient else { return nil }
            if case .refused(let msg) = err, msg.localizedCaseInsensitiveContains("stale") || msg.localizedCaseInsensitiveContains("changed") {
                promoteStale = true
            }
            promoteError = err.localizedDescription
            return nil
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return nil }
            promoteError = error.localizedDescription
            return nil
        }
    }

    public func toggleSelect(_ itemId: String) {
        if selectedIds.contains(itemId) {
            selectedIds.remove(itemId)
        } else {
            selectedIds.insert(itemId)
        }
    }

    @discardableResult
    public func handleKey(_ input: RoadmapKeyInput, now: Date = Date()) -> RoadmapKeyResolution {
        let resolution = keyState.resolve(input, now: now)
        switch resolution {
        case .commandMenu:
            commandMenuToken += 1
            return resolution
        case .help:
            showShortcutsHelp.toggle()
            return resolution
        case .pendingChord, .unhandled:
            return resolution
        case .action(let action):
            performShortcutAction(action)
            return resolution
        }
    }

    private func bound(_ work: @escaping @MainActor () async -> Void) {
        let gen = sessionGeneration
        let pressedWith = client
        Task { @MainActor [weak self] in
            guard let self, self.sessionGeneration == gen, self.client === pressedWith else { return }
            await work()
        }
    }

    public func performShortcutAction(_ action: RoadmapShortcutAction) {
        let cards = flatCards
        let targetId = activeTargetItemId
        let canEdit = board?.canEdit ?? false

        switch action {
        case .moveDown:
            guard !cards.isEmpty else { return }
            let idx = focusedItemId.flatMap { id in cards.firstIndex(where: { $0.id == id }) } ?? -1
            let next = cards[min(cards.count - 1, idx + 1)]
            focusedItemId = next.id
            if peekCard != nil { peekCard = next }
            syncInspectorToFocus(next.id)

        case .moveUp:
            guard !cards.isEmpty else { return }
            let idx = focusedItemId.flatMap { id in cards.firstIndex(where: { $0.id == id }) } ?? cards.count
            let prev = cards[max(0, idx - 1)]
            focusedItemId = prev.id
            if peekCard != nil { peekCard = prev }
            syncInspectorToFocus(prev.id)

        case .open:
            if let targetId {
                bound { [unowned self, session = sessionGeneration] in
                    await self.openItem(targetId)
                    guard self.sessionGeneration == session, self.selectedItemId == targetId else { return }
                    self.inspectorRevealToken += 1
                }
            }

        case .peek:
            if peekCard != nil {
                peekCard = nil
            } else if let focused = cards.first(where: { $0.id == focusedItemId }) {
                peekCard = focused
            }

        case .escape:
            if activeQuickAction != nil { activeQuickAction = nil; return }
            if showShortcutsHelp { showShortcutsHelp = false; return }
            if showFilterPopover { showFilterPopover = false; return }
            if showDisplayPopover { showDisplayPopover = false; return }
            if peekCard != nil { peekCard = nil; return }
            if !selectedIds.isEmpty { selectedIds.removeAll(); return }
            focusedItemId = nil

        case .toggleLayout:
            layout = (layout == .board) ? .list : .board

        case .toggleInspector:
            inspectorToggleToken += 1

        case .search:
            searchFocusToken += 1

        case .filter:
            showFilterPopover = true

        case .filterClearLast:
            bound { [unowned self] in await self.clearLastFilter() }

        case .filterClearAll:
            bound { [unowned self] in await self.clearAllFilters() }

        case .select:
            if let focusedItemId { toggleSelect(focusedItemId) }

        case .create:
            if canEdit {
                createDefaultColumnId = board?.columns.first?.id ?? "inbox"
                showCreateSheet = true
            }

        case .promote:
            if canEdit, let targetId {
                bound { [unowned self] in await self.beginPromote(itemId: targetId) }
            }

        case .edit:
            if let targetId {
                Task {
                    if selectedItemId != targetId || selectedDetail?.item.id != targetId {
                        await openItem(targetId)
                    }
                    inspectorRevealToken += 1
                    editFocusToken += 1
                }
            }

        case .comment:
            if let targetId {
                Task {
                    if selectedItemId != targetId || selectedDetail?.item.id != targetId {
                        await openItem(targetId)
                    }
                    inspectorRevealToken += 1
                    commentFocusToken += 1
                }
            }

        case .copyId:
            if let targetId {
                copyHandler(targetId)
                undoCoordinator.setStatus("Copied \(targetId).")
            }

        case .copyUrl:
            if let targetId {
                let base = originURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                let url = base.isEmpty ? "/roadmap/\(targetId)" : "\(base)/roadmap/\(targetId)"
                copyHandler(url)
                undoCoordinator.setStatus("Copied link to \(targetId).")
            }

        case .goInbox:
            focusColumn(role: "inbox")

        case .goNext:
            focusColumn(role: "next_up")

        case .goDone:
            focusColumn(role: "done")

        case .goMine:
            let me = viewerName.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !me.isEmpty else {
                showFilterPopover = true
                return
            }
            var next = query
            next.actor = (next.actor == me) ? nil : me
            bound { [unowned self] in await self.applyQuery(next) }

        case .goProject:
            activeQuickAction = RoadmapQuickActionPrompt(kind: .goProject)

        case .goViews:
            activeQuickAction = RoadmapQuickActionPrompt(kind: .goViews)

        case .assignMe:
            guard canEdit, let targetId else { return }
            let me = viewerName.trimmingCharacters(in: .whitespacesAndNewlines)
            if me.isEmpty {
                activeQuickAction = RoadmapQuickActionPrompt(kind: .assign, itemId: targetId)
            } else {
                bound { [unowned self] in _ = await self.updateAssignee(itemId: targetId, assignee: me) }
            }

        case .status: openQuickAction(.status, targetId: targetId, canEdit: canEdit)
        case .priority: openQuickAction(.priority, targetId: targetId, canEdit: canEdit)
        case .labelAdd: openQuickAction(.labelAdd, targetId: targetId, canEdit: canEdit)
        case .labelRemove: openQuickAction(.labelRemove, targetId: targetId, canEdit: canEdit)
        case .assign: openQuickAction(.assign, targetId: targetId, canEdit: canEdit)
        case .rename: openQuickAction(.rename, targetId: targetId, canEdit: canEdit)
        case .due: openQuickAction(.due, targetId: targetId, canEdit: canEdit)
        case .project: openQuickAction(.project, targetId: targetId, canEdit: canEdit)
        case .depRelates: openQuickAction(.depRelates, targetId: targetId, canEdit: canEdit)
        case .depBlocks: openQuickAction(.depBlocks, targetId: targetId, canEdit: canEdit)
        case .depBlockedBy: openQuickAction(.depBlockedBy, targetId: targetId, canEdit: canEdit)
        case .submit:
            break
        }
    }

    private func openQuickAction(_ kind: RoadmapQuickActionKind, targetId: String?, canEdit: Bool) {
        guard canEdit, let targetId else { return }
        activeQuickAction = RoadmapQuickActionPrompt(kind: kind, itemId: targetId)
    }

    private func focusColumn(role: String) {
        guard let col = board?.columns.first(where: { $0.role == role }) ?? board?.columns.first else { return }
        if let first = flatCards.first(where: { $0.columnId == col.id }) {
            focusedItemId = first.id
            syncInspectorToFocus(first.id)
        }
    }
}
