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
        public let statusLabel: String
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
            statusLabel = row.status.label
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
    @ObservationIgnored public private(set) var dataRevision: UInt64 = 0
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
        dataRevision &+= 1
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
        dataRevision &+= 1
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
        dataRevision &+= 1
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
        return DirectChatItemBox(id: id)
    }

    @discardableResult
    public func apply(_ next: [DirectChatSummary]?) -> Bool {
        guard latestList != next else { return false }
        latestList = next
        let nextStructure = DirectListStructure(next)
        if structure != nextStructure {
            structure = nextStructure
            layoutList = next
            structureRevision &+= 1
            let ids = Set(nextStructure.slots.map(\.id))
            for id in items.keys where !ids.contains(id) {
                items.removeValue(forKey: id)?.setSummary(nil)
            }
        }
        for item in next ?? [] {
            if let box = items[item.id] { box.setSummary(item) }
            else { items[item.id] = DirectChatItemBox(id: item.id, summary: item) }
        }
        return true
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
    public private(set) var canArchive = false
    public private(set) var steps: Loadable<StepCards> = Loadable()
    /// `steps` are what this phone saved last time. The Mac hasn't said yet what is true now.
    public private(set) var stepsAreSaved = false
    /// What the task asked for when `steps` were read (NeedRow.asked).
    public private(set) var stepsAsked: String?
    public private(set) var diff: Loadable<ResultDiff> = Loadable()
    public private(set) var result: Loadable<PhoneTaskResult> = Loadable()
    public private(set) var liveTile: LiveFleetTile?
    public private(set) var groupingTile: LiveFleetTile?
    public private(set) var listState: ListState = .normal
    public private(set) var cachedEvidence: CachedTaskEvidence?
    public private(set) var liveTick: Int = 0
    /// The task's chat as it was read last, to show at once when it is opened again. A snapshot never holds it, as it never
    /// holds the words of any other chat (CompanionThreadSnapshot) or a written result.
    @ObservationIgnored public var chat: SavedTaskChat?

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
        let eligible = next?.archived == nil && next?.familyStamp?.isEmpty == false
        if canArchive != eligible { canArchive = eligible }
        return true
    }

    @discardableResult
    public func setSteps(_ next: Loadable<StepCards>, asked: String? = nil) -> Bool {
        if stepsAsked != asked { stepsAsked = asked }
        if stepsAreSaved { stepsAreSaved = false }
        guard steps != next else { return false }
        steps = next
        return true
    }

    fileprivate func restore(_ saved: StepCards) {
        _ = setSteps(Loadable(value: saved, phase: .loaded))
        stepsAreSaved = true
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
        if groupingTile?.id != next?.id || groupingTile?.runId != next?.runId ||
            groupingTile?.state != next?.state || groupingTile?.why != next?.why ||
            groupingTile?.isPaused != next?.isPaused || groupingTile?.provider != next?.provider ||
            groupingTile?.subagentCount != next?.subagentCount || groupingTile?.startedAt != next?.startedAt ||
            groupingTile?.isActive != next?.isActive {
            groupingTile = next
        }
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
        chat = nil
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
    public struct Family: Equatable {
        public let id, taskId: String
        public let rootId: String?
        public let parentRun: Int?
    }
    public private(set) var families: [Family] = []
    public private(set) var tiles: [LiveFleetTile] = []
    /// Only populated when a running task's live tile overrides its default `.running` bucket
    /// (e.g. failed/stopped/done/blocked). Stays equal during normal running updates so list
    /// containers like `ThreadsView` do not redraw on live progress ticks.
    public private(set) var taskBucketOverrides: [String: ThreadBucket] = [:]
    @ObservationIgnored public private(set) var byTask: [String: LiveFleetTile] = [:]
    @ObservationIgnored public private(set) var byRun: [Int: LiveFleetTile] = [:]

    public init() {}

    fileprivate func setOverrides(_ next: [String: ThreadBucket]) {
        if taskBucketOverrides != next { taskBucketOverrides = next }
    }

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
            let layout = next.compactMap { tile -> Family? in
                guard tile.parentRun != nil || (tile.rootId != nil && tile.rootId != tile.taskId) else { return nil }
                return Family(id: tile.id, taskId: tile.taskId, rootId: tile.rootId, parentRun: tile.parentRun)
            }
            if families != layout { families = layout }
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
        if !families.isEmpty { families = [] }
    }
}

/// Generic observable box for single `Loadable<Value>` slices with equality checks before writes.
@MainActor
@Observable
public final class LoadableBox<Value: Equatable> {
    public private(set) var state: Loadable<Value> = Loadable()

    public init() {}

    @discardableResult
    public func set(_ next: Loadable<Value>) -> Bool {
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

// Keep the identity of boxes in loaded pages. Only a small working set of other
// destinations needs to survive navigation, including a detail opened by a link.
@MainActor
private struct BoxCache<Key: Hashable, Box: AnyObject> {
    private(set) var boxes: [Key: Box] = [:]
    private var pinned = Set<Key>()
    private var recent: [Key] = []

    mutating func pin(_ keys: Set<Key>) {
        guard keys != pinned else { return }
        // A run that just ended may still be on screen.
        recent.append(contentsOf: pinned.subtracting(keys).filter { boxes[$0] != nil })
        pinned = keys
        recent.removeAll { keys.contains($0) }
        trim()
    }

    private mutating func trim() {
        while recent.count > CompanionSnapshot.maxTasks { boxes[recent.removeFirst()] = nil }
    }

    mutating func get(_ key: Key, make: () -> Box) -> Box {
        if !pinned.contains(key) {
            recent.removeAll { $0 == key }
            recent.append(key)
            trim()
        }
        if let box = boxes[key] { return box }
        let box = make()
        boxes[key] = box
        return box
    }
}

/// Holds all fine-grained `@Observable` boxes for one workspace mode (live or demo).
/// Looking up a box never creates a container-level observation dependency.
@MainActor
public final class CompanionObservedStore {
    public let counts = CountsBox()
    public let lists = ListPreferencesBox()
    public let fleet = LiveFleetBox()
    public let decideDeck = LoadableBox<DecideDeckResponse>()
    public let roadmapBoard = LoadableBox<RoadmapBoardResponse>()

    /// The decisions put off or answered on this phone. They are in no figure until they come back.
    public private(set) var away: [DecideCard] = []

    /// Whether a figure changed.
    @discardableResult
    public func setAway(_ cards: [DecideCard], demo: Bool) -> Bool {
        guard away != cards else { return false }
        away = cards
        return recomputeCounts(total: counts.needsCount, badge: counts.alertBadge, demo: demo)
    }

    public private(set) var listRevision = 0

    public func invalidateListReads() { listRevision &+= 1 }

    private var inboxes: [WorkView: InboxBox] = [:]
    private var tasks = BoxCache<String, TaskItemBox>()
    private var runs = BoxCache<Int, LiveRunBox>()
    private var diffFiles = BoxCache<String, LoadableBox<ResultDiffFile>>()
    private var roadmapItems = BoxCache<String, LoadableBox<RoadmapItemDetailResponse>>()

    public private(set) var opened: [String: Date] = [:]
    public func noteOpened(_ task: String, at time: Date) {
        if opened.updateValue(time, forKey: task) != nil { return }
        if opened.count > CompanionSnapshot.maxTasks, let oldest = opened.min(by: { $0.value < $1.value }) {
            opened[oldest.key] = nil
            tasks.boxes[oldest.key]?.chat = nil
        }
        pinLoadedTasks()
    }

    private func pinLoadedTasks() {
        var ids = Set(opened.keys)
        for box in inboxes.values {
            for row in box.latestPage?.rows ?? [] { ids.insert(row.id) }
        }
        tasks.pin(ids)
    }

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
        tasks.get(id) { [fleet, lists] in
            let box = TaskItemBox(id: id)
            box.setLiveTile(fleet.byTask[id])
            box.setListState(lists.preferences["task:" + id])
            return box
        }
    }

    public func runBox(_ runId: Int) -> LiveRunBox {
        runs.get(runId) { [fleet] in
            let box = LiveRunBox(runId: runId)
            box.setTile(fleet.byRun[runId])
            return box
        }
    }

    public func diffFileBox(_ key: String) -> LoadableBox<ResultDiffFile> {
        diffFiles.get(key) { LoadableBox() }
    }

    public func roadmapItemBox(_ id: String) -> LoadableBox<RoadmapItemDetailResponse> {
        roadmapItems.get(id) { LoadableBox() }
    }

    public var allLoadedRows: [WorkRow] {
        tasks.boxes.values.compactMap(\.row)
    }

    public var loadedInboxViews: [WorkView] {
        WorkView.allCases.filter { inboxes[$0]?.latestPage != nil || inboxes[$0]?.phase != .idle }
    }

    // MARK: Targeted mutations with equality checks

    /// True when `tile` belongs to `taskId` directly or via its task family root (`rootId`),
    /// which the inbox uses as the row identifier for revision runs.
    public static func tileMatchesTask(_ tile: LiveFleetTile, taskId: String) -> Bool {
        tile.taskId.isEmpty || tile.taskId == taskId || tile.rootId == taskId
    }

    /// Resolves the live tile for a task row. When `threadRun` is specified, ONLY that exact run
    /// may match (matching `taskId` or family `rootId`) — never falling back to a different run
    /// of the same task or family so Pause/Resume/Stop controls always target the exact run shown.
    public static func resolvedTile(
        for taskId: String,
        threadRun: Int?,
        byRun: [Int: LiveFleetTile],
        byTask: [String: LiveFleetTile]
    ) -> LiveFleetTile? {
        if let run = threadRun {
            guard let tile = byRun[run], tileMatchesTask(tile, taskId: taskId) else {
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
        let revision = box.structureRevision
        var changed = box.apply(page: page, phase: phase, updatedAt: updatedAt)
        if revision != box.structureRevision { pinLoadedTasks() }
        var overrides = fleet.taskBucketOverrides
        for row in page.rows {
            let item = taskBox(row.id)
            guard item.setRow(row) else { continue }
            changed = true
            let tile = Self.resolvedTile(for: row.id, threadRun: row.threadRun, byRun: fleet.byRun, byTask: fleet.byTask)
            item.setLiveTile(tile)
            let bucket = tile.flatMap(LiveFleetBox.runningBucketOverride)
            if overrides[row.id] != bucket { overrides[row.id] = bucket }
        }
        fleet.setOverrides(overrides)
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
            if let root = tile.rootId, !root.isEmpty, root != tile.taskId {
                if let existing = byTask[root], existing.isActive && !tile.isActive {
                    // Prefer active tile over recently ended one for the same family.
                } else if byTask[root]?.taskId != root || !byTask[root]!.isActive {
                    byTask[root] = tile
                }
            }
            if tile.isActive && tile.local == true {
                hasActiveLocal = true
            }
        }
        var changed = counts.setHasActiveLocalRun(hasActiveLocal)
        for (runId, box) in runs.boxes {
            if box.setTile(byRun[runId]) { changed = true }
        }
        runs.pin(Set(byRun.keys))
        for (taskId, box) in tasks.boxes {
            let tile = Self.resolvedTile(for: taskId, threadRun: box.row?.threadRun, byRun: byRun, byTask: byTask)
            if box.setLiveTile(tile) { changed = true }
            if let tile, let bucket = LiveFleetBox.runningBucketOverride(for: tile) {
                overrides[taskId] = bucket
            }
        }
        if fleet.set(tiles, byTask: byTask, byRun: byRun, overrides: overrides) { changed = true }
        return changed
    }

    @discardableResult
    public func applyLists(_ next: ListPreferences, demo: Bool, ticket: Int? = nil) -> Bool {
        guard ticket == nil || ticket == listRevision, lists.set(next) else { return false }
        for (taskId, box) in tasks.boxes {
            _ = box.setListState(next["task:" + taskId])
        }
        _ = recomputeCounts(total: counts.needsCount, badge: counts.alertBadge, demo: demo)
        return true
    }

    @discardableResult
    public func setListItem(_ key: String, to state: ListState, demo: Bool) -> Bool {
        invalidateListReads()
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
            visible = page.visibleCounts(total: total, badge: badge, lists: lists.preferences, demo: demo, away: away)
        } else {
            visible = (total, min(total, badge ?? total))
        }
        return counts.update(needsCount: total, alertBadge: badge, visibleNeeds: visible.needs, visibleUnread: visible.unread)
    }

    public func clearInboxesForScopeChange() {
        for view in WorkView.allCases {
            inboxBox(view).clear()
        }
        pinLoadedTasks()
        counts.clearCounts()
    }

    public func clearOrderedInboxes() {
        for view in WorkView.allCases where InboxTicket.ordered(view) {
            inboxBox(view).clear()
        }
        pinLoadedTasks()
    }

    /// Clears every existing box and drops all references immediately on Mac/account/mode switch so
    /// even a view still tearing down can never see the previous scope's data.
    public func reset() {
        invalidateListReads()
        counts.clear()
        lists.clear()
        fleet.clear()
        decideDeck.clear()
        away = []
        roadmapBoard.clear()
        for box in inboxes.values { box.clear() }
        for box in tasks.boxes.values { box.clear() }
        for box in runs.boxes.values { box.clear() }
        for box in diffFiles.boxes.values { box.clear() }
        for box in roadmapItems.boxes.values { box.clear() }
        tasks = .init()
        runs = .init()
        diffFiles = .init()
        roadmapItems = .init()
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
            let box = tasks.boxes[taskId]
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
        }
        opened = snapshot.tasks.mapValues(\.openedAt)
        pinLoadedTasks()
        for page in snapshot.inbox.values {
            for row in page.rows {
                let box = taskBox(row.id)
                _ = box.setRow(row)
                _ = box.setListState(savedLists["task:" + row.id])
            }
        }
        for (taskId, saved) in snapshot.tasks {
            let box = taskBox(taskId)
            if let row = saved.row { _ = box.setRow(row) }
            if let steps = saved.steps { box.restore(steps) }
            if let diff = saved.diff { _ = box.setDiff(Loadable(value: diff, phase: .loaded)) }
            _ = box.setListState(savedLists["task:" + taskId])
        }
        _ = recomputeCounts(total: snapshot.needsCount, badge: nil, demo: demo)
    }
}

// Compare whole values after removing only progress fields so new facts default to immediate.
public enum CompanionUrgentChange {
    public static func inboxRequiresImmediateApply(current: InboxPage?, next: InboxPage) -> Bool {
        guard var current, current.rows.count == next.rows.count else { return true }
        for i in current.rows.indices {
            var row = current.rows[i]
            let incoming = next.rows[i]
            if row == incoming { continue }
            row.age = incoming.age
            if row.kind == .running { row.detail = incoming.detail }
            if row != incoming { return true }
        }
        current.rows = next.rows
        return current != next
    }

    public static func fleetRequiresImmediateApply(current: [LiveFleetTile], next: [LiveFleetTile]) -> Bool {
        guard current.count == next.count else { return true }
        return current.indices.contains { current[$0].excludingProgress != next[$0].excludingProgress }
    }

    public static func stepsRequiresImmediateApply(current: StepCards?, next: StepCards) -> Bool {
        guard var current else { return true }
        current.headline = next.headline
        return current != next
    }

    public static func listsRequiresImmediateApply(current: ListPreferences, next: ListPreferences) -> Bool {
        current != next
    }

    public static func chatRequiresImmediateApply(current: PhoneChat?, next: PhoneChat) -> Bool {
        current != next
    }
}
