import Foundation
import Observation
import ToolrollCompanionCore

@MainActor
@Observable
final class RoadmapStore {
    private(set) var roadmapTick = 0
    var pendingRoadmapDraft: CompanionRoadmapDraft?
    var pendingRoadmapItemId: String?
    var roadmapNotice: String?
    @ObservationIgnored private var roadmapGuard = RoadmapRequestGuard()

    @MainActor
    @Observable
    final class Filters {
        var groupBy: RoadmapGroupBy = .column
        var sort: RoadmapOrdering = .manual
        var showCompleted = true
        var includeArchived = false
        var selectedRepo: String?
        var selectedPriority: Int?
        var columnFilter: [String]?
        var searchText = ""
        var query: String?

        func request(phone: Bool) -> CompanionRoadmapBoardRequest {
            CompanionRoadmapBoardRequest(
                repo: selectedRepo, q: query, columns: columnFilter,
                priorities: selectedPriority.map { [$0] },
                includeArchived: phone ? includeArchived : nil,
                groupBy: groupBy, sort: sort, orderCompletedByRecency: true,
                showCompleted: showCompleted, showSubItems: phone && includeArchived ? true : nil
            )
        }
    }

    private(set) var phoneFilters = Filters()
    private(set) var tabletFilters = Filters()

    func invalidate() { roadmapTick &+= 1 }

    func resetSession() {
        roadmapGuard.resetSession()
        pendingRoadmapDraft = nil
        pendingRoadmapItemId = nil
        roadmapNotice = nil
        phoneFilters = Filters()
        tabletFilters = Filters()
    }

    private func roadmapFetch<T: Sendable>(
        _ owner: CompanionAppState.ActOwner, app: CompanionAppState,
        _ read: @escaping @Sendable (any CompanionDataSource) async throws -> T
    ) async throws -> T {
        if let ticket = owner.ticket { return try await app.fetch(ticket, read) }
        let value = try await read(owner.source)
        guard app.owns(owner.ticket, owner.session) else { throw CompanionMacRoutingError.notActive }
        return value
    }

    func loadRoadmap(_ request: CompanionRoadmapBoardRequest, quiet: Bool, app: CompanionAppState) async {
        guard let owner = app.actOwner() else {
            if !quiet { _ = app.roadmapBoardBox.setPhase(.failed(loadFailureMessage(OfflineError()))) }
            return
        }
        let token = roadmapGuard.beginBoardLoad(request)
        if !quiet { _ = app.roadmapBoardBox.setPhase(.loading) }
        do {
            let board = try await roadmapFetch(owner, app: app) { try await $0.roadmapBoard(request) }
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return }
            let changed = app.roadmapBoardBox.set(Loadable(value: board, phase: .loaded))
            if let nextUp = board.nextUpSnapshot(for: request) {
                app.saveNextUp(nextUp)
            }
            app.noteSuccess(changed: changed)
        } catch {
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session), !quiet else { return }
            _ = app.roadmapBoardBox.setPhase(app.failurePhase(error, keeping: app.roadmapBoardBox.state))
        }
    }

    func loadMoreRoadmapGroup(groupId: String, isColumn: Bool, request: CompanionRoadmapBoardRequest, app: CompanionAppState) async {
        guard let owner = app.actOwner(),
              let token = roadmapGuard.beginPagination(for: request),
              let board = app.roadmapBoardBox.state.value else { return }
        let cursor: String?
        if isColumn {
            cursor = board.columns.first(where: { $0.id == groupId })?.nextCursor
        } else {
            cursor = board.groups?.first(where: { $0.id == groupId })?.nextCursor
        }
        guard let cursor, !cursor.isEmpty else { return }
        let pageReq = CompanionRoadmapColumnRequest(
            boardId: request.boardId,
            columnId: isColumn ? groupId : "_group",
            groupKey: isColumn ? nil : groupId,
            cursor: cursor,
            limit: request.perColumnLimit ?? 50,
            repo: request.repo,
            q: request.q,
            columns: request.columns,
            priorities: request.priorities,
            whereLabels: request.whereLabels,
            groupBy: request.groupBy,
            groupLabelKey: request.groupLabelKey,
            sort: request.sort,
            orderCompletedByRecency: request.orderCompletedByRecency,
            showCompleted: request.showCompleted,
            showSubItems: request.showSubItems,
            includeArchived: request.includeArchived
        )
        do {
            let page = try await roadmapFetch(owner, app: app) { try await $0.roadmapColumn(pageReq) }
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session),
                  let current = app.roadmapBoardBox.state.value else { return }
            var nextColumns = current.columns
            var nextGroups = current.groups
            if page.reset == true {
                await loadRoadmap(request, quiet: true, app: app)
                return
            }
            if isColumn, let idx = nextColumns.firstIndex(where: { $0.id == groupId }) {
                let col = nextColumns[idx]
                let seen = Set(col.items.map(\.id))
                let merged = col.items + page.items.filter { !seen.contains($0.id) }
                nextColumns[idx] = RoadmapColumnView(
                    id: col.id, name: col.name, role: col.role, wipLimit: col.wipLimit, position: col.position,
                    totalCount: page.totalCount, shownCount: merged.count, hasMore: page.hasMore, nextCursor: page.nextCursor, items: merged
                )
            }
            if var groups = nextGroups, let gIdx = groups.firstIndex(where: { $0.id == groupId }) {
                let grp = groups[gIdx]
                let seen = Set(grp.items.map(\.id))
                let merged = grp.items + page.items.filter { !seen.contains($0.id) }
                groups[gIdx] = RoadmapGroupView(
                    id: grp.id, name: grp.name, role: grp.role, wipLimit: grp.wipLimit, isColumn: grp.isColumn,
                    totalCount: page.totalCount, shownCount: merged.count, hasMore: page.hasMore, nextCursor: page.nextCursor, items: merged
                )
                nextGroups = groups
            }
            let updated = RoadmapBoardResponse(
                version: current.version, board: current.board, columns: nextColumns, groups: nextGroups,
                projects: current.projects, latestSeq: current.latestSeq, canEdit: current.canEdit,
                totalCount: current.totalCount, shownCount: nextGroups?.reduce(0) { $0 + $1.shownCount } ?? nextColumns.reduce(0) { $0 + $1.shownCount }
            )
            let changed = app.roadmapBoardBox.set(Loadable(value: updated, phase: .loaded))
            app.noteSuccess(changed: changed)
        } catch {
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return }
            roadmapNotice = error.localizedDescription
        }
    }

    func loadRoadmapItem(id: String, quiet: Bool, app: CompanionAppState) async {
        let box = app.roadmapItemBox(id)
        guard let owner = app.actOwner() else {
            if !quiet {
                _ = box.setPhase(.failed(loadFailureMessage(OfflineError())))
            }
            return
        }
        let token = roadmapGuard.beginItemLoad(id: id)
        if !quiet {
            _ = box.setPhase(.loading)
        }
        do {
            let detail = try await roadmapFetch(owner, app: app) { try await $0.roadmapItem(id: id) }
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return }
            let changed = box.set(Loadable(value: detail, phase: .loaded))
            app.noteSuccess(changed: changed)
        } catch {
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session), !quiet else { return }
            _ = box.setPhase(app.failurePhase(error, keeping: box.state))
        }
    }

    func createRoadmapItem(_ request: CompanionRoadmapCreateRequest, reload: CompanionRoadmapBoardRequest, app: CompanionAppState) async -> (ok: Bool, itemId: String?, message: String?) {
        guard let owner = app.actOwner() else { return (false, nil, "Your Mac isn't connected.") }
        let token = roadmapGuard.beginSessionOperation()
        do {
            let res = try await owner.source.roadmapCreate(request)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (res.ok, res.itemId, res.message) }
            await loadRoadmap(roadmapGuard.activeBoardRequest ?? reload, quiet: true, app: app)
            return (res.ok, res.itemId, res.message)
        } catch {
            return (false, nil, error.localizedDescription)
        }
    }

    func moveRoadmapItem(itemId: String, toColumn columnId: String, version: Int?, reload: CompanionRoadmapBoardRequest, app: CompanionAppState) async -> (ok: Bool, message: String?) {
        guard let owner = app.actOwner() else { return (false, "Your Mac isn't connected.") }
        let token = roadmapGuard.beginSessionOperation()
        do {
            let req = CompanionRoadmapMoveRequest(itemId: itemId, columnId: columnId, version: version, idempotencyKey: UUID().uuidString)
            let res = try await owner.source.roadmapMove(req)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (res.ok, nil) }
            await loadRoadmap(roadmapGuard.activeBoardRequest ?? reload, quiet: true, app: app)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (res.ok, nil) }
            if app.roadmapItemBox(itemId).state.value != nil {
                await loadRoadmapItem(id: itemId, quiet: true, app: app)
            }
            return (res.ok, nil)
        } catch {
            if roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) {
                roadmapNotice = error.localizedDescription
            }
            return (false, error.localizedDescription)
        }
    }

    func updateRoadmapItem(_ request: CompanionRoadmapUpdateRequest, reload: CompanionRoadmapBoardRequest, app: CompanionAppState) async -> (ok: Bool, message: String?) {
        guard let owner = app.actOwner() else { return (false, "Your Mac isn't connected.") }
        let token = roadmapGuard.beginSessionOperation()
        do {
            let res = try await owner.source.roadmapUpdate(request)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (res.ok, res.message) }
            await loadRoadmap(roadmapGuard.activeBoardRequest ?? reload, quiet: true, app: app)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (res.ok, res.message) }
            if app.roadmapItemBox(request.itemId).state.value != nil {
                await loadRoadmapItem(id: request.itemId, quiet: true, app: app)
            }
            return (res.ok, res.message)
        } catch {
            if roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) {
                roadmapNotice = error.localizedDescription
            }
            return (false, error.localizedDescription)
        }
    }

    func archiveRoadmapItem(itemId: String, version: Int?, fromSwipe: Bool, reason: String?, reload: CompanionRoadmapBoardRequest, app: CompanionAppState) async -> (ok: Bool, message: String?) {
        guard let owner = app.actOwner() else { return (false, "Your Mac isn't connected.") }
        let token = roadmapGuard.beginSessionOperation()
        do {
            let req = CompanionRoadmapArchiveRequest(itemId: itemId, version: version, fromSwipe: fromSwipe, reason: reason, idempotencyKey: UUID().uuidString)
            let res = try await owner.source.roadmapArchive(req)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (res.ok, nil) }
            await loadRoadmap(roadmapGuard.activeBoardRequest ?? reload, quiet: true, app: app)
            return (res.ok, nil)
        } catch {
            if roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) {
                roadmapNotice = error.localizedDescription
            }
            return (false, error.localizedDescription)
        }
    }

    func mutateRoadmapLabel(itemId: String, add: [String]?, remove: [String]?, reload: CompanionRoadmapBoardRequest, app: CompanionAppState) async -> (ok: Bool, message: String?) {
        guard let owner = app.actOwner() else { return (false, "Your Mac isn't connected.") }
        let token = roadmapGuard.beginSessionOperation()
        do {
            let req = CompanionRoadmapLabelRequest(itemId: itemId, add: add, remove: remove, idempotencyKey: UUID().uuidString)
            let res = try await owner.source.roadmapLabel(req)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (res.ok, res.message) }
            await loadRoadmap(roadmapGuard.activeBoardRequest ?? reload, quiet: true, app: app)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (res.ok, res.message) }
            await loadRoadmapItem(id: itemId, quiet: true, app: app)
            return (res.ok, res.message)
        } catch {
            if roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) {
                roadmapNotice = error.localizedDescription
            }
            return (false, error.localizedDescription)
        }
    }

    func addRoadmapComment(itemId: String, body: String, app: CompanionAppState) async -> (ok: Bool, message: String?) {
        guard let owner = app.actOwner() else { return (false, "Your Mac isn't connected.") }
        let token = roadmapGuard.beginSessionOperation()
        do {
            let req = CompanionRoadmapCommentRequest(itemId: itemId, body: body, idempotencyKey: UUID().uuidString)
            let res = try await owner.source.roadmapComment(req)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (res.ok, res.message) }
            await loadRoadmapItem(id: itemId, quiet: true, app: app)
            return (res.ok, res.message)
        } catch {
            if roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) {
                roadmapNotice = error.localizedDescription
            }
            return (false, error.localizedDescription)
        }
    }

    func previewPromoteRoadmapItem(itemId: String, repo: String?, app: CompanionAppState) async throws -> RoadmapPromotePreviewResponse {
        guard let owner = app.actOwner() else { throw OfflineError() }
        let token = roadmapGuard.beginSessionOperation()
        let preview = try await roadmapFetch(owner, app: app) { try await $0.roadmapPromotePreview(itemId: itemId, repo: repo) }
        guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { throw CompanionMacRoutingError.notActive }
        return preview
    }

    func promoteRoadmapItem(_ request: CompanionRoadmapPromoteRequest, reload: CompanionRoadmapBoardRequest, app: CompanionAppState) async -> (ok: Bool, taskId: String?, message: String?) {
        guard let owner = app.actOwner() else { return (false, nil, "Your Mac isn't connected.") }
        let token = roadmapGuard.beginSessionOperation()
        do {
            let promoted = try await owner.source.roadmapPromote(request)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (promoted.ok, promoted.taskId, nil) }
            await loadRoadmap(roadmapGuard.activeBoardRequest ?? reload, quiet: true, app: app)
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (promoted.ok, promoted.taskId, nil) }
            if app.roadmapItemBox(request.itemId).state.value != nil {
                await loadRoadmapItem(id: request.itemId, quiet: true, app: app)
            }
            guard roadmapGuard.isCurrent(token), app.owns(owner.ticket, owner.session) else { return (promoted.ok, promoted.taskId, nil) }
            await app.loadInbox(.needsYou, quiet: true)
            return (promoted.ok, promoted.taskId, nil)
        } catch {
            return (false, nil, error.localizedDescription)
        }
    }
}

extension CompanionAppState {
    var roadmapTick: Int { roadmap.roadmapTick }
    var liveRoadmapTick: Int { roadmapTick }
    var roadmapBoardState: Loadable<RoadmapBoardResponse> { roadmapBoardBox.state }

    func roadmapDetail(_ itemId: String) -> Loadable<RoadmapItemDetailResponse> {
        roadmapItemBox(itemId).state
    }

    var pendingRoadmapDraft: CompanionRoadmapDraft? {
        get { roadmap.pendingRoadmapDraft }
        set { roadmap.pendingRoadmapDraft = newValue }
    }
    var pendingRoadmapItemId: String? {
        get { roadmap.pendingRoadmapItemId }
        set { roadmap.pendingRoadmapItemId = newValue }
    }
    var roadmapNotice: String? {
        get { roadmap.roadmapNotice }
        set { roadmap.roadmapNotice = newValue }
    }

    func loadRoadmap(_ request: CompanionRoadmapBoardRequest = .init(), quiet: Bool = false) async {
        await roadmap.loadRoadmap(request, quiet: quiet, app: self)
    }

    func loadMoreRoadmapGroup(groupId: String, isColumn: Bool, request: CompanionRoadmapBoardRequest) async {
        await roadmap.loadMoreRoadmapGroup(groupId: groupId, isColumn: isColumn, request: request, app: self)
    }

    func loadRoadmapItem(id: String, quiet: Bool = false) async {
        await roadmap.loadRoadmapItem(id: id, quiet: quiet, app: self)
    }

    @discardableResult
    func createRoadmapItem(_ request: CompanionRoadmapCreateRequest, reload: CompanionRoadmapBoardRequest = .init()) async -> (ok: Bool, itemId: String?, message: String?) {
        await roadmap.createRoadmapItem(request, reload: reload, app: self)
    }

    @discardableResult
    func moveRoadmapItem(itemId: String, toColumn columnId: String, version: Int? = nil, reload: CompanionRoadmapBoardRequest = .init()) async -> (ok: Bool, message: String?) {
        await roadmap.moveRoadmapItem(itemId: itemId, toColumn: columnId, version: version, reload: reload, app: self)
    }

    @discardableResult
    func updateRoadmapItem(_ request: CompanionRoadmapUpdateRequest, reload: CompanionRoadmapBoardRequest = .init()) async -> (ok: Bool, message: String?) {
        await roadmap.updateRoadmapItem(request, reload: reload, app: self)
    }

    @discardableResult
    func archiveRoadmapItem(itemId: String, version: Int? = nil, fromSwipe: Bool = false, reason: String? = nil, reload: CompanionRoadmapBoardRequest = .init()) async -> (ok: Bool, message: String?) {
        await roadmap.archiveRoadmapItem(itemId: itemId, version: version, fromSwipe: fromSwipe, reason: reason, reload: reload, app: self)
    }

    @discardableResult
    func mutateRoadmapLabel(itemId: String, add: [String]? = nil, remove: [String]? = nil, reload: CompanionRoadmapBoardRequest = .init()) async -> (ok: Bool, message: String?) {
        await roadmap.mutateRoadmapLabel(itemId: itemId, add: add, remove: remove, reload: reload, app: self)
    }

    @discardableResult
    func addRoadmapComment(itemId: String, body: String) async -> (ok: Bool, message: String?) {
        await roadmap.addRoadmapComment(itemId: itemId, body: body, app: self)
    }

    func previewPromoteRoadmapItem(itemId: String, repo: String?) async throws -> RoadmapPromotePreviewResponse {
        try await roadmap.previewPromoteRoadmapItem(itemId: itemId, repo: repo, app: self)
    }

    func promoteRoadmapItem(_ request: CompanionRoadmapPromoteRequest, reload: CompanionRoadmapBoardRequest = .init()) async -> (ok: Bool, taskId: String?, message: String?) {
        await roadmap.promoteRoadmapItem(request, reload: reload, app: self)
    }
}
