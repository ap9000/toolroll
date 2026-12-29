import Foundation
import Observation
import ToolrollShared

/// Where one screen's data stands. `value` survives a failed refresh, so cached data stays visible (dimmed).
public enum LoadPhase: Equatable, Sendable {
    case idle
    case loading
    case loaded
    case failed(String)
}

public struct Loadable<Value: Equatable>: Equatable {
    public var value: Value?
    public var phase: LoadPhase

    public init(value: Value? = nil, phase: LoadPhase = .idle) {
        self.value = value
        self.phase = phase
    }

    public var isLoading: Bool { phase == .loading }
    public var failure: String? {
        if case .failed(let message) = phase { return message }
        return nil
    }
}

extension Loadable: Sendable where Value: Sendable {}

/// Saved result evidence keyed by the exact load key (`scope + task + run + latestRun`) so revisiting
/// an already-opened task draws saved screenshots and checks on the first frame with no spinner.
public struct CachedTaskEvidence: Equatable, Sendable {
    public let key: String
    public let evidence: TaskResultEvidence

    public init(key: String, evidence: TaskResultEvidence) {
        self.key = key
        self.evidence = evidence
    }
}

/// Structural fingerprint of an `InboxPage`: changes only when row identity, ordering, section
/// placement, group/need membership, pagination, or load phase changes. Content-only updates to a
/// single row (such as a running build's `detail`, `age`, or `seen`) keep the same structure so
/// list containers do not redraw; only that row's `TaskItemBox` notifies.
public struct InboxStructure: Equatable, Sendable {
    public struct RowSlot: Equatable, Sendable {
        public let id: String
        public let rank: Int?
        public let group: WorkRowGroup
        public let kind: RowKind
        public let needAt: String?
        public let needGroup: NeedGroupKey?
        public let hasNeed: Bool
        public let hasWaitsFor: Bool
        public let archived: Bool
        public let archivedDeleted: Bool
        public let movedToRoadmap: Bool
        public let threadAgent: String?
        public let threadRun: Int?
        public let project: String?

        public init(_ row: WorkRow) {
            id = row.id
            rank = row.rank
            group = row.group
            kind = row.kind
            needAt = row.need?.at
            needGroup = row.need?.group
            hasNeed = row.need != nil
            hasWaitsFor = row.waitsFor != nil
            archived = row.archived != nil
            archivedDeleted = row.archived?.reason == "Deleted from iPhone"
            movedToRoadmap = row.movedToRoadmap != nil
            threadAgent = row.threadAgent
            threadRun = row.threadRun
            project = row.project
        }
    }

    public let phase: LoadPhase
    public let slots: [RowSlot]
    public let otherNeeds: [NeedRow]
    public let forYou: ForYou?
    public let next: String?
    public let moreFailure: String?

    public init(page: InboxPage?, phase: LoadPhase) {
        self.phase = phase
        self.slots = page?.rows.map(RowSlot.init) ?? []
        self.otherNeeds = page?.otherNeeds ?? []
        self.forYou = page?.forYou
        self.next = page?.next
        self.moreFailure = page?.moreFailure
    }
}

// MARK: - Fine-grained per-item @Observable models

/// Tab badge and global inbox counts. Views reading badge counts observe only this box.
@MainActor
@Observable
public final class CountsBox {
    public private(set) var needsCount: Int?
    public private(set) var alertBadge: Int?
    public private(set) var visibleNeeds: Int?
    public private(set) var visibleUnread: Int = 0
    public private(set) var hasActiveLocalRun: Bool = false

    public init() {}

    @discardableResult
    public func update(needsCount: Int?, alertBadge: Int?, visibleNeeds: Int?, visibleUnread: Int) -> Bool {
        var changed = false
        if self.needsCount != needsCount { self.needsCount = needsCount; changed = true }
        if self.alertBadge != alertBadge { self.alertBadge = alertBadge; changed = true }
        if self.visibleNeeds != visibleNeeds { self.visibleNeeds = visibleNeeds; changed = true }
        if self.visibleUnread != visibleUnread { self.visibleUnread = visibleUnread; changed = true }
        return changed
    }

    @discardableResult
    public func setHasActiveLocalRun(_ active: Bool) -> Bool {
        guard hasActiveLocalRun != active else { return false }
        hasActiveLocalRun = active
        return true
    }

    public func clearCounts() {
        _ = update(needsCount: nil, alertBadge: nil, visibleNeeds: nil, visibleUnread: 0)
    }

    public func clear() {
        clearCounts()
        _ = setHasActiveLocalRun(false)
    }
}

/// One Work view's structural state. `layoutPage` and `structureRevision` change only when list
/// structure changes; `latestPage` always holds the newest rows for snapshots and cursor merges.
@MainActor
@Observable
public final class InboxBox {
    private struct SectionsCacheKey: Equatable {
        let revision: UInt64
        let pendingArchived: Set<String>
        let needsOnly: Bool
        let order: NeedsOrder
        let unifiedDeck: Bool
    }

    public let view: WorkView
    public private(set) var phase: LoadPhase = .idle
    public private(set) var layoutPage: InboxPage?
    public private(set) var structureRevision: UInt64 = 0
    @ObservationIgnored public private(set) var latestPage: InboxPage?
    @ObservationIgnored public private(set) var updatedAt: Date?
    @ObservationIgnored private var structure = InboxStructure(page: nil, phase: .idle)
    @ObservationIgnored private var sectionsCache: (key: SectionsCacheKey, sections: [InboxSection])?

    public init(view: WorkView) {
        self.view = view
    }

    public var loadable: Loadable<InboxPage> {
        Loadable(value: layoutPage, phase: phase)
    }

    public var latestLoadable: Loadable<InboxPage> {
        Loadable(value: latestPage, phase: phase)
    }

    /// Returns cached `InboxSection`s for the current structural layout, avoiding re-filtering and
    /// re-sorting hundreds of rows when unrelated view state invalidates the list body.
    public func cachedSections(
        for page: InboxPage,
        pendingArchived: Set<String>,
        needsOnly: Bool,
        order: NeedsOrder,
        unifiedDeck: Bool
    ) -> [InboxSection] {
        let key = SectionsCacheKey(
            revision: structureRevision,
            pendingArchived: pendingArchived,
            needsOnly: needsOnly,
            order: order,
            unifiedDeck: unifiedDeck
        )
        if let cached = sectionsCache, cached.key == key {
            return cached.sections
        }
        let sections = page.sections(needsOnly: needsOnly, order: order, unifiedDeck: unifiedDeck)
        sectionsCache = (key, sections)
        return sections
    }

    @discardableResult
    public func setPhase(_ next: LoadPhase) -> Bool {
        guard phase != next else { return false }
        phase = next
        structure = InboxStructure(page: latestPage, phase: next)
        return true
    }

    @discardableResult
    public func setMoreFailure(_ message: String?) -> Bool {
        guard latestPage?.moreFailure != message else { return false }
        latestPage?.moreFailure = message
        if layoutPage != nil {
            layoutPage?.moreFailure = message
            structure = InboxStructure(page: latestPage, phase: phase)
            structureRevision &+= 1
        }
        return true
    }

    @discardableResult
    public func apply(page: InboxPage?, phase nextPhase: LoadPhase, updatedAt nextUpdatedAt: Date?) -> Bool {
        if let nextUpdatedAt {
            updatedAt = nextUpdatedAt
        } else if page == nil {
            updatedAt = nil
        }
        if latestPage == page && phase == nextPhase {
            return false
        }
        let dataChanged = latestPage != page
        latestPage = page
        var notified = false
        if phase != nextPhase {
            phase = nextPhase
            notified = true
        }
        let nextStructure = InboxStructure(page: page, phase: nextPhase)
        if structure != nextStructure {
            structure = nextStructure
            layoutPage = page
            structureRevision &+= 1
            sectionsCache = nil
            notified = true
        }
        return dataChanged || notified
    }

    @discardableResult
    public func removeArchived(_ archivedIds: Set<String>) -> Bool {
        guard var page = latestPage else { return false }
        let before = page
        page.removeArchived(archivedIds)
        guard page != before else { return false }
        return apply(page: page, phase: phase, updatedAt: updatedAt)
    }

    @discardableResult
    public func removeTask(_ taskId: String) -> Bool {
        guard var page = latestPage else { return false }
        let before = page.rows.count
        page.rows.removeAll { $0.id == taskId }
        guard page.rows.count != before else { return false }
        return apply(page: page, phase: phase, updatedAt: updatedAt)
    }

    public func clear() {
        updatedAt = nil
        latestPage = nil
        sectionsCache = nil
        let empty = InboxStructure(page: nil, phase: .idle)
        if phase != .idle { phase = .idle }
        if structure != empty || layoutPage != nil {
            structure = empty
            layoutPage = nil
            structureRevision &+= 1
        }
    }
}

/// Structural fingerprint of the Direct Chat list: changes only when thread membership, ordering,
/// `readOnly`, or `ThreadStatus` (bucket / Work visibility) changes. Content-only updates (such as
/// a running direct chat's `activity` or `signalAt`) leave the structure intact so `WorkInboxView`
/// and `ThreadsView` do not redraw their enclosing list; only that row's `DirectChatItemBox` notifies.
public struct DirectListStructure: Equatable, Sendable {
    public struct Slot: Equatable, Sendable {
        public let id: String
        public let readOnly: Bool
        public let status: ThreadStatus
        public let liveStatus: ThreadStatus?

        public init(_ item: DirectChatSummary) {
            id = item.id
            readOnly = item.readOnly
            status = item.threadStatus
            liveStatus = item.live?.status
        }
    }

    public let present: Bool
    public let slots: [Slot]

    public init(_ list: [DirectChatSummary]?) {
        present = list != nil
        slots = list?.map(Slot.init) ?? []
    }
}

/// Per-thread observable model for Direct Chat list rows.
@MainActor
@Observable
public final class DirectChatItemBox {
    public let id: String
    public private(set) var summary: DirectChatSummary?

    public init(id: String, summary: DirectChatSummary? = nil) {
        self.id = id
        self.summary = summary
    }

    @discardableResult
    public func setSummary(_ next: DirectChatSummary?) -> Bool {
        guard summary != next else { return false }
        summary = next
        return true
    }
}

/// Splits the Direct Chat list into structural layout (`layoutList`) and per-thread `DirectChatItemBox`es.
@MainActor
@Observable
public final class DirectListBox {
    public private(set) var layoutList: [DirectChatSummary]?
    public private(set) var structureRevision: UInt64 = 0
    @ObservationIgnored public private(set) var latestList: [DirectChatSummary]?
    @ObservationIgnored private var structure = DirectListStructure(nil)
    @ObservationIgnored private var items: [String: DirectChatItemBox] = [:]

    public init() {}

    public func itemBox(_ id: String) -> DirectChatItemBox {
        if let existing = items[id] { return existing }
        let box = DirectChatItemBox(id: id)
        items[id] = box
        return box
    }

    @discardableResult
    public func apply(_ next: [DirectChatSummary]?) -> Bool {
        if latestList == next {
            return false
        }
        let previousById: [String: DirectChatSummary] = Dictionary(
            (latestList ?? []).map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        latestList = next
        let changed = true
        let nextStructure = DirectListStructure(next)
        if structure != nextStructure {
            structure = nextStructure
            layoutList = next
            structureRevision &+= 1
        }
        if let next {
            let nextIds = Set(next.map(\.id))
            for (id, box) in items where !nextIds.contains(id) {
                _ = box.setSummary(nil)
            }
            for item in next {
                if previousById[item.id] == item, items[item.id]?.summary == item {
                    continue
                }
                _ = itemBox(item.id).setSummary(item)
            }
        } else {
            for box in items.values {
                _ = box.setSummary(nil)
            }
        }
        return changed
    }

    public func reset() {
        latestList = nil
        let empty = DirectListStructure(nil)
        if structure != empty || layoutList != nil {
            structure = empty
            layoutList = nil
            structureRevision &+= 1
        }
        for box in items.values {
            _ = box.setSummary(nil)
        }
        items.removeAll(keepingCapacity: false)
    }
}

/// Per-task observable model: updating one running task's row, steps, diff, result, live tile, or
/// list state invalidates only views observing this specific task.
@MainActor
@Observable
public final class TaskItemBox {
    public let id: String
    public private(set) var row: WorkRow?
    public private(set) var steps: Loadable<StepCards> = Loadable()
    public private(set) var diff: Loadable<ResultDiff> = Loadable()
    public private(set) var result: Loadable<PhoneTaskResult> = Loadable()
    public private(set) var liveTile: LiveFleetTile?
    public private(set) var listState: ListState = .normal
    public private(set) var cachedEvidence: CachedTaskEvidence?
    public private(set) var liveTick: Int = 0

    public init(id: String) {
        self.id = id
    }

    public func bumpLiveTick() {
        liveTick &+= 1
    }

    @discardableResult
    public func setRow(_ next: WorkRow?) -> Bool {
        guard row != next else { return false }
        row = next
        return true
    }

    @discardableResult
    public func setSteps(_ next: Loadable<StepCards>) -> Bool {
        guard steps != next else { return false }
        steps = next
        return true
    }

    @discardableResult
    public func setStepsPhase(_ next: LoadPhase) -> Bool {
        guard steps.phase != next else { return false }
        steps.phase = next
        return true
    }

    @discardableResult
    public func setDiff(_ next: Loadable<ResultDiff>) -> Bool {
        guard diff != next else { return false }
        diff = next
        return true
    }

    @discardableResult
    public func setDiffPhase(_ next: LoadPhase) -> Bool {
        guard diff.phase != next else { return false }
        diff.phase = next
        return true
    }

    @discardableResult
    public func setResult(_ next: Loadable<PhoneTaskResult>) -> Bool {
        guard result != next else { return false }
        result = next
        return true
    }

    @discardableResult
    public func setLiveTile(_ next: LiveFleetTile?) -> Bool {
        guard liveTile != next else { return false }
        liveTile = next
        return true
    }

    @discardableResult
    public func setListState(_ next: ListState) -> Bool {
        guard listState != next else { return false }
        listState = next
        return true
    }

    @discardableResult
    public func setCachedEvidence(_ next: CachedTaskEvidence?) -> Bool {
        guard cachedEvidence != next else { return false }
        cachedEvidence = next
        return true
    }

    public func clear() {
        _ = setRow(nil)
        _ = setSteps(Loadable())
        _ = setDiff(Loadable())
        _ = setResult(Loadable())
        _ = setLiveTile(nil)
        _ = setListState(.normal)
        _ = setCachedEvidence(nil)
        if liveTick != 0 { liveTick = 0 }
    }
}

/// Per-run observable model: O(1) lookup for live tiles and live worktree diffs by run id.
@MainActor
@Observable
public final class LiveRunBox {
    public let runId: Int
    public private(set) var tile: LiveFleetTile?
    public private(set) var diff: Loadable<LiveRunDiff> = Loadable()

    public init(runId: Int) {
        self.runId = runId
    }

    @discardableResult
    public func setTile(_ next: LiveFleetTile?) -> Bool {
        guard tile != next else { return false }
        tile = next
        return true
    }

    @discardableResult
    public func setDiff(_ next: Loadable<LiveRunDiff>) -> Bool {
        guard diff != next else { return false }
        diff = next
        return true
    }

    @discardableResult
    public func setDiffPhase(_ next: LoadPhase) -> Bool {
        guard diff.phase != next else { return false }
        diff.phase = next
        return true
    }

    public func clear() {
        _ = setTile(nil)
        _ = setDiff(Loadable())
    }
}

/// Observable wrapper for `ListPreferences` with equality check before writes.
@MainActor
@Observable
public final class ListPreferencesBox {
    public private(set) var preferences = ListPreferences()

    public init() {}

    @discardableResult
    public func set(_ next: ListPreferences) -> Bool {
        guard preferences != next else { return false }
        preferences = next
        return true
    }

    @discardableResult
    public func setItem(_ key: String, to state: ListState) -> Bool {
        guard preferences[key] != state else { return false }
        preferences[key] = state
        return true
    }

    public func clear() {
        _ = set(ListPreferences())
    }
}

/// Observable fleet list for views that render the whole fleet; O(1) indices stay non-observed.
@MainActor
@Observable
public final class LiveFleetBox {
    public private(set) var tiles: [LiveFleetTile] = []
    /// Only populated when a running task's live tile overrides its default `.running` bucket
    /// (e.g. failed/stopped/done/blocked). Stays equal during normal running updates so list
    /// containers like `ThreadsView` do not redraw on live progress ticks.
    public private(set) var taskBucketOverrides: [String: ThreadBucket] = [:]
    @ObservationIgnored public private(set) var byTask: [String: LiveFleetTile] = [:]
    @ObservationIgnored public private(set) var byRun: [Int: LiveFleetTile] = [:]

    public init() {}

    public static func runningBucketOverride(for tile: LiveFleetTile) -> ThreadBucket? {
        switch (tile.state, tile.why) {
        case ("needs-you", "question"): return .needsYou
        case ("failed", _), ("stopped", _): return .needsYou
        case ("done", _): return .settled
        default: break
        }
        if tile.isActive, (tile.stepStates ?? []).contains("blocked") {
            return .needsYou
        }
        return nil
    }

    @discardableResult
    public func set(
        _ next: [LiveFleetTile],
        byTask: [String: LiveFleetTile],
        byRun: [Int: LiveFleetTile],
        overrides: [String: ThreadBucket]
    ) -> Bool {
        self.byTask = byTask
        self.byRun = byRun
        var changed = false
        if taskBucketOverrides != overrides {
            taskBucketOverrides = overrides
            changed = true
        }
        if tiles != next {
            tiles = next
            changed = true
        }
        return changed
    }

    public func clear() {
        byTask.removeAll()
        byRun.removeAll()
        if !taskBucketOverrides.isEmpty { taskBucketOverrides = [:] }
        if !tiles.isEmpty { tiles = [] }
    }
}

@MainActor
@Observable
public final class DiffFileBox {
    public private(set) var state: Loadable<ResultDiffFile> = Loadable()

    public init() {}

    @discardableResult
    public func set(_ next: Loadable<ResultDiffFile>) -> Bool {
        guard state != next else { return false }
        state = next
        return true
    }

    @discardableResult
    public func setPhase(_ next: LoadPhase) -> Bool {
        guard state.phase != next else { return false }
        state.phase = next
        return true
    }

    public func clear() {
        _ = set(Loadable())
    }
}

@MainActor
@Observable
public final class DecideDeckBox {
    public private(set) var state: Loadable<DecideDeckResponse> = Loadable()

    public init() {}

    @discardableResult
    public func set(_ next: Loadable<DecideDeckResponse>) -> Bool {
        guard state != next else { return false }
        state = next
        return true
    }

    @discardableResult
    public func setPhase(_ next: LoadPhase) -> Bool {
        guard state.phase != next else { return false }
        state.phase = next
        return true
    }

    public func clear() {
        _ = set(Loadable())
    }
}

@MainActor
@Observable
public final class RoadmapBoardBox {
    public private(set) var state: Loadable<RoadmapBoardResponse> = Loadable()

    public init() {}

    @discardableResult
    public func set(_ next: Loadable<RoadmapBoardResponse>) -> Bool {
        guard state != next else { return false }
        state = next
        return true
    }

    @discardableResult
    public func setPhase(_ next: LoadPhase) -> Bool {
        guard state.phase != next else { return false }
        state.phase = next
        return true
    }

    public func clear() {
        _ = set(Loadable())
    }
}

@MainActor
@Observable
public final class RoadmapItemBox {
    public let id: String
    public private(set) var state: Loadable<RoadmapItemDetailResponse> = Loadable()

    public init(id: String) {
        self.id = id
    }

    @discardableResult
    public func set(_ next: Loadable<RoadmapItemDetailResponse>) -> Bool {
        guard state != next else { return false }
        state = next
        return true
    }

    @discardableResult
    public func setPhase(_ next: LoadPhase) -> Bool {
        guard state.phase != next else { return false }
        state.phase = next
        return true
    }

    public func clear() {
        _ = set(Loadable())
    }
}

// MARK: - Split store container (not @Observable itself)

/// Holds all fine-grained `@Observable` boxes for one workspace mode (live or demo).
/// Looking up a box never creates a container-level observation dependency.
@MainActor
public final class CompanionObservedStore {
    public let counts = CountsBox()
    public let lists = ListPreferencesBox()
    public let fleet = LiveFleetBox()
    public let decideDeck = DecideDeckBox()
    public let roadmapBoard = RoadmapBoardBox()

    private var inboxes: [WorkView: InboxBox] = [:]
    private var tasks: [String: TaskItemBox] = [:]
    private var runs: [Int: LiveRunBox] = [:]
    private var diffFiles: [String: DiffFileBox] = [:]
    private var roadmapItems: [String: RoadmapItemBox] = [:]

    /// Non-observed metadata (persisted in snapshots, never invalidates views).
    public var opened: [String: Date] = [:]
    public var roadmapViews: RoadmapViewsResponse?
    public var roadmapNextUp: CompanionSnapshot.RoadmapNextUpSnapshot?

    public init() {
        for view in WorkView.allCases {
            inboxes[view] = InboxBox(view: view)
        }
    }

    // MARK: Box lookups (O(1), non-observing)

    public func inboxBox(_ view: WorkView) -> InboxBox {
        if let existing = inboxes[view] { return existing }
        let box = InboxBox(view: view)
        inboxes[view] = box
        return box
    }

    public func taskBox(_ id: String) -> TaskItemBox {
        if let existing = tasks[id] { return existing }
        let box = TaskItemBox(id: id)
        if let tile = fleet.byTask[id] { _ = box.setLiveTile(tile) }
        let state = lists.preferences["task:" + id]
        if state != .normal { _ = box.setListState(state) }
        tasks[id] = box
        return box
    }

    public func existingTaskBox(_ id: String) -> TaskItemBox? {
        tasks[id]
    }

    public func runBox(_ runId: Int) -> LiveRunBox {
        if let existing = runs[runId] { return existing }
        let box = LiveRunBox(runId: runId)
        if let tile = fleet.byRun[runId] { _ = box.setTile(tile) }
        runs[runId] = box
        return box
    }

    public func diffFileBox(_ key: String) -> DiffFileBox {
        if let existing = diffFiles[key] { return existing }
        let box = DiffFileBox()
        diffFiles[key] = box
        return box
    }

    public func roadmapItemBox(_ id: String) -> RoadmapItemBox {
        if let existing = roadmapItems[id] { return existing }
        let box = RoadmapItemBox(id: id)
        roadmapItems[id] = box
        return box
    }

    public var allLoadedRows: [WorkRow] {
        tasks.values.compactMap(\.row)
    }

    public var loadedInboxViews: [WorkView] {
        WorkView.allCases.filter { inboxes[$0]?.latestPage != nil || inboxes[$0]?.phase != .idle }
    }

    // MARK: Targeted mutations with equality checks

    /// Resolves the live tile for a task row. When `threadRun` is specified, ONLY that exact run
    /// may match — never falling back to a different run of the same task (so Pause/Resume/Stop
    /// actions can never target the wrong run if the specified run has already disappeared).
    public static func resolvedTile(
        for taskId: String,
        threadRun: Int?,
        byRun: [Int: LiveFleetTile],
        byTask: [String: LiveFleetTile]
    ) -> LiveFleetTile? {
        if let run = threadRun {
            guard let tile = byRun[run], tile.taskId.isEmpty || tile.taskId == taskId else {
                return nil
            }
            return tile
        }
        return byTask[taskId]
    }

    @discardableResult
    public func applyInbox(
        _ view: WorkView,
        page: InboxPage,
        phase: LoadPhase = .loaded,
        updatedAt: Date?,
        needsCount: Int?,
        alertBadge: Int?,
        updateCounts: Bool,
        demo: Bool
    ) -> Bool {
        let box = inboxBox(view)
        let previousRows = box.latestPage?.rows
        let sameOrderAndCount: Bool = {
            guard let previousRows, previousRows.count == page.rows.count else { return false }
            for i in previousRows.indices where previousRows[i].id != page.rows[i].id {
                return false
            }
            return true
        }()
        var changed = box.apply(page: page, phase: phase, updatedAt: updatedAt)
        for (index, row) in page.rows.enumerated() {
            if sameOrderAndCount,
               let prevRow = previousRows?[index],
               prevRow == row,
               let existingBox = tasks[row.id],
               existingBox.row == row {
                let effectiveTile = Self.resolvedTile(
                    for: row.id,
                    threadRun: row.threadRun,
                    byRun: fleet.byRun,
                    byTask: fleet.byTask
                )
                if existingBox.setLiveTile(effectiveTile) { changed = true }
                continue
            }
            let item = taskBox(row.id)
            if item.setRow(row) { changed = true }
            let effectiveTile = Self.resolvedTile(
                for: row.id,
                threadRun: row.threadRun,
                byRun: fleet.byRun,
                byTask: fleet.byTask
            )
            if item.setLiveTile(effectiveTile) { changed = true }
        }
        if updateCounts {
            if recomputeCounts(total: needsCount, badge: alertBadge, demo: demo) {
                changed = true
            }
        } else if counts.needsCount != nil {
            if recomputeCounts(total: counts.needsCount, badge: counts.alertBadge, demo: demo) {
                changed = true
            }
        }
        return changed
    }

    @discardableResult
    public func applyLiveFleet(_ tiles: [LiveFleetTile]) -> Bool {
        var byTask: [String: LiveFleetTile] = [:]
        var byRun: [Int: LiveFleetTile] = [:]
        var overrides: [String: ThreadBucket] = [:]
        var hasActiveLocal = false
        for tile in tiles {
            if tile.runId > 0 {
                byRun[tile.runId] = tile
            }
            if !tile.taskId.isEmpty {
                if let existing = byTask[tile.taskId], existing.isActive && !tile.isActive {
                    // Prefer active tile over recently ended one for the same task.
                } else {
                    byTask[tile.taskId] = tile
                }
            }
            if tile.isActive && tile.local == true {
                hasActiveLocal = true
            }
        }
        for (taskId, tile) in byTask {
            if let bucket = LiveFleetBox.runningBucketOverride(for: tile) {
                overrides[taskId] = bucket
            }
        }

        var changed = false
        if counts.setHasActiveLocalRun(hasActiveLocal) { changed = true }
        if fleet.set(tiles, byTask: byTask, byRun: byRun, overrides: overrides) { changed = true }

        // Update existing run boxes and add boxes for active runs.
        for (runId, box) in runs {
            if box.setTile(byRun[runId]) { changed = true }
        }
        for (runId, tile) in byRun where runs[runId] == nil {
            let box = LiveRunBox(runId: runId)
            _ = box.setTile(tile)
            runs[runId] = box
            changed = true
        }

        // Update every tracked task box whose effective tile changed.
        for (taskId, box) in tasks {
            let nextTile = Self.resolvedTile(
                for: taskId,
                threadRun: box.row?.threadRun,
                byRun: byRun,
                byTask: byTask
            )
            if box.setLiveTile(nextTile) { changed = true }
        }
        for (taskId, tile) in byTask where tasks[taskId] == nil {
            let box = taskBox(taskId)
            if box.setLiveTile(tile) { changed = true }
        }

        return changed
    }

    @discardableResult
    public func applyLists(_ next: ListPreferences, demo: Bool) -> Bool {
        guard lists.set(next) else { return false }
        for (taskId, box) in tasks {
            _ = box.setListState(next["task:" + taskId])
        }
        _ = recomputeCounts(total: counts.needsCount, badge: counts.alertBadge, demo: demo)
        return true
    }

    @discardableResult
    public func setListItem(_ key: String, to state: ListState, demo: Bool) -> Bool {
        guard lists.setItem(key, to: state) else { return false }
        if key.hasPrefix("task:") {
            let taskId = String(key.dropFirst("task:".count))
            _ = taskBox(taskId).setListState(state)
        }
        _ = recomputeCounts(total: counts.needsCount, badge: counts.alertBadge, demo: demo)
        return true
    }

    public func bumpLiveTaskTick(_ taskId: String) {
        taskBox(taskId).bumpLiveTick()
    }

    @discardableResult
    public func recomputeCounts(total: Int?, badge: Int?, demo: Bool) -> Bool {
        guard let total else {
            return counts.update(needsCount: nil, alertBadge: badge, visibleNeeds: nil, visibleUnread: 0)
        }
        let page = inboxBox(.needsYou).latestPage ?? inboxBox(.all).latestPage
        let visible: (needs: Int, unread: Int)
        if let page {
            visible = page.visibleCounts(total: total, badge: badge, lists: lists.preferences, demo: demo)
        } else {
            visible = (total, min(total, badge ?? total))
        }
        return counts.update(needsCount: total, alertBadge: badge, visibleNeeds: visible.needs, visibleUnread: visible.unread)
    }

    public func clearInboxesForScopeChange() {
        for view in WorkView.allCases {
            inboxBox(view).clear()
        }
        counts.clearCounts()
    }

    public func clearOrderedInboxes() {
        for view in WorkView.allCases where InboxTicket.ordered(view) {
            inboxBox(view).clear()
        }
    }

    /// Clears every existing box and drops all references immediately on Mac/account/mode switch so
    /// even a view still tearing down can never see the previous scope's data.
    public func reset() {
        counts.clear()
        lists.clear()
        fleet.clear()
        decideDeck.clear()
        roadmapBoard.clear()
        for box in inboxes.values { box.clear() }
        for box in tasks.values { box.clear() }
        for box in runs.values { box.clear() }
        for box in diffFiles.values { box.clear() }
        for box in roadmapItems.values { box.clear() }
        tasks.removeAll()
        runs.removeAll()
        diffFiles.removeAll()
        roadmapItems.removeAll()
        opened.removeAll()
        roadmapViews = nil
        roadmapNextUp = nil
    }

    // MARK: Snapshot export / restore helpers

    public func exportSnapshot(
        machineId: String,
        deviceId: String,
        savedAt: Date,
        workspaceLabel: String,
        consoleUrl: String?,
        update: UpdateStatus?,
        updateSeenAt: Date?
    ) -> CompanionSnapshot {
        var snapshot = CompanionSnapshot(
            machineId: machineId,
            deviceId: deviceId,
            savedAt: savedAt,
            workspaceLabel: workspaceLabel,
            consoleUrl: consoleUrl,
            needsCount: counts.needsCount,
            roadmapNextUp: roadmapNextUp,
            update: update,
            updateSeenAt: updateSeenAt
        )
        snapshot.lists = lists.preferences
        var inboxSavedAt: [String: Date] = [:]
        for view in WorkView.allCases {
            let box = inboxBox(view)
            if let page = box.latestPage {
                snapshot.inbox[view.rawValue] = page
                if let updated = box.updatedAt {
                    inboxSavedAt[view.rawValue] = updated
                }
            }
        }
        snapshot.inboxSavedAt = inboxSavedAt.isEmpty ? nil : inboxSavedAt
        for (taskId, openedAt) in opened {
            let box = tasks[taskId]
            snapshot.tasks[taskId] = .init(
                row: box?.row,
                steps: box?.steps.value,
                diff: box?.diff.value,
                openedAt: openedAt
            )
        }
        snapshot.trimTasks()
        return snapshot
    }

    public func restore(from snapshot: CompanionSnapshot, demo: Bool = false) {
        reset()
        let savedLists = snapshot.lists ?? ListPreferences()
        _ = lists.set(savedLists)
        roadmapNextUp = snapshot.roadmapNextUp
        for (raw, page) in snapshot.inbox {
            guard let view = WorkView(rawValue: raw) else { continue }
            let savedAt = snapshot.inboxSavedAt?[raw] ?? snapshot.savedAt
            _ = inboxBox(view).apply(page: page, phase: .loaded, updatedAt: savedAt)
            for row in page.rows {
                let box = taskBox(row.id)
                _ = box.setRow(row)
                _ = box.setListState(savedLists["task:" + row.id])
            }
        }
        for (taskId, saved) in snapshot.tasks {
            let box = taskBox(taskId)
            if let row = saved.row { _ = box.setRow(row) }
            if let steps = saved.steps { _ = box.setSteps(Loadable(value: steps, phase: .loaded)) }
            if let diff = saved.diff { _ = box.setDiff(Loadable(value: diff, phase: .loaded)) }
            _ = box.setListState(savedLists["task:" + taskId])
            opened[taskId] = saved.openedAt
        }
        _ = recomputeCounts(total: snapshot.needsCount, badge: nil, demo: demo)
    }
}

/// Pure urgency predicates enforcing that access loss, removals, approvals, questions, and
/// stop/failure states apply immediately even while the user is scrolling, while cosmetic
/// progress refreshes wait until scrolling stops.
public enum CompanionUrgentChange {
    public static func inboxRequiresImmediateApply(current: InboxPage?, next: InboxPage) -> Bool {
        guard let current else { return true }
        if current.otherNeeds != next.otherNeeds || current.forYou != next.forYou {
            return true
        }
        // Fast O(N) zero-allocation path when row count and order are unchanged.
        if current.rows.count == next.rows.count {
            var sameIds = true
            for i in current.rows.indices {
                let prev = current.rows[i]
                let row = next.rows[i]
                if prev.id != row.id {
                    sameIds = false
                    break
                }
                if prev.kind != row.kind
                    || prev.need != row.need
                    || prev.archived != row.archived
                    || prev.movedToRoadmap != row.movedToRoadmap
                    || prev.status.token != row.status.token
                    || prev.threadRun != row.threadRun {
                    return true
                }
            }
            if sameIds { return false }
        }
        let nextById = Dictionary(next.rows.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for oldRow in current.rows where nextById[oldRow.id] == nil {
            // A task disappeared (removed, archived, or access revoked).
            return true
        }
        let currentById = Dictionary(current.rows.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for row in next.rows {
            guard let prev = currentById[row.id] else {
                // Newly appearing approval, question, review, stop, failed, or archived row.
                let isStoppedOrFailed: Bool = switch row.kind {
                case .stopped, .failed: true
                default: false
                }
                if row.kind.isNeedsYou || isStoppedOrFailed
                    || row.archived != nil || row.need != nil {
                    return true
                }
                continue
            }
            if prev.kind != row.kind
                || prev.need != row.need
                || prev.archived != row.archived
                || prev.movedToRoadmap != row.movedToRoadmap
                || prev.status.token != row.status.token
                || prev.threadRun != row.threadRun {
                return true
            }
        }
        return false
    }

    public static func fleetRequiresImmediateApply(current: [LiveFleetTile], next: [LiveFleetTile]) -> Bool {
        let nextByRun = Dictionary(next.map { ($0.runId, $0) }, uniquingKeysWith: { _, last in last })
        for old in current where old.isActive && nextByRun[old.runId] == nil {
            // An active run disappeared (stopped or finished).
            return true
        }
        let currentByRun = Dictionary(current.map { ($0.runId, $0) }, uniquingKeysWith: { _, last in last })
        for tile in next {
            let blocked = (tile.stepStates ?? []).contains("blocked")
            let urgentState = tile.state == "needs-you"
                || tile.state == "failed"
                || tile.state == "stopped"
                || tile.state == "done"
                || tile.isPaused
                || blocked
            guard let prev = currentByRun[tile.runId] else {
                if urgentState { return true }
                continue
            }
            let prevBlocked = (prev.stepStates ?? []).contains("blocked")
            if prev.state != tile.state
                || prev.why != tile.why
                || prev.isPaused != tile.isPaused
                || prevBlocked != blocked {
                return true
            }
        }
        return false
    }

    public static func stepsRequiresImmediateApply(current: StepCards?, next: StepCards) -> Bool {
        guard let current else { return true }
        return current.task.state != next.task.state
            || current.question != next.question
            || current.agentQuestion != next.agentQuestion
            || current.waitingTerms != next.waitingTerms
            || current.review != next.review
            || current.planStopped != next.planStopped
            || current.releasable != next.releasable
            || current.movedToRoadmap != next.movedToRoadmap
            || current.approvesRelease != next.approvesRelease
            || current.finish != next.finish
            || current.liveRun != next.liveRun
    }

    public static func diffRequiresImmediateApply(current: ResultDiff?, next: ResultDiff) -> Bool {
        guard let current else { return true }
        return current.run != next.run || current.current != next.current || current.source != next.source
    }

    public static func resultRequiresImmediateApply(current: PhoneTaskResult?, next: PhoneTaskResult) -> Bool {
        guard let current else { return true }
        return current.run != next.run
    }

    public static func listsRequiresImmediateApply(current: ListPreferences, next: ListPreferences) -> Bool {
        current.hasVisibilityChange(comparedTo: next)
    }

    public static func chatRequiresImmediateApply(current: PhoneChat?, next: PhoneChat) -> Bool {
        guard let current else { return true }
        if current.canSend != next.canSend || current.busy != next.busy {
            return true
        }
        if current.messages.count > next.messages.count || current.conversations.count > next.conversations.count {
            return true
        }
        let currentById = Dictionary(current.messages.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for msg in next.messages {
            guard let prev = currentById[msg.id] else {
                if msg.ask != nil || !msg.cards.isEmpty {
                    return true
                }
                continue
            }
            if prev.ask != msg.ask || prev.cards != msg.cards {
                return true
            }
        }
        return false
    }
}
