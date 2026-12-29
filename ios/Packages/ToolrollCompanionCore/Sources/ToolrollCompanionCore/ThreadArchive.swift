import Foundation

public struct ThreadSelection: Equatable, Sendable {
    public private(set) var active = false
    public private(set) var ids = Set<String>()
    public var canArchive: Bool { active && !ids.isEmpty }

    public init() {}

    public mutating func enter(_ id: String? = nil) {
        active = true
        ids = id.map { [$0] } ?? []
    }

    public mutating func toggle(_ id: String) {
        guard active else { return }
        if !ids.insert(id).inserted { ids.remove(id) }
    }

    public mutating func selectAll(_ visible: Set<String>) {
        guard active else { return }
        ids = visible
    }

    public mutating func prune(_ visible: Set<String>) { ids.formIntersection(visible) }
    public mutating func end() { self = Self() }
}

public enum ArchiveItem: Equatable, Sendable, Identifiable {
    case task(String, stamp: String)
    case list(String)

    public var id: String {
        switch self {
        case .task(let task, _): "task:" + task
        case .list(let key): key
        }
    }

    var action: WorkAction {
        switch self {
        case .task(let task, let stamp): .filing(task: task, stamp: stamp, operation: .archive)
        case .list(let key): .archiveListItem(key)
        }
    }
}

public struct ArchiveVisibility: Sendable {
    public private(set) var pending = Set<String>()
    public private(set) var revision = 0
    public var running: Bool { !pending.isEmpty }
    public private(set) var hasTasks = false
    public private(set) var refreshing = false
    public private(set) var batch = 0
    public private(set) var projectChanged = false

    public init() {}

    public mutating func begin(_ items: [ArchiveItem]) {
        batch += 1
        refreshing = true
        projectChanged = false
        hasTasks = items.contains { if case .task = $0 { true } else { false } }
        if hasTasks { revision += 1 }
        pending = Set(items.map(\.id))
    }

    public mutating func changeProject() { projectChanged = true }

    public mutating func reconcile() {
        // Reads that started before the receipts arrived must not undo them.
        if hasTasks { revision += 1 }
        pending.removeAll()
    }

    // A first load invalidated by reconciliation needs its own visible error if the replacement fails.
    public static func inboxReads(requested: Set<WorkView>, loaded: Set<WorkView>) -> [(view: WorkView, quiet: Bool)] {
        let views = WorkView.allCases.filter { $0 == .needsYou || requested.contains($0) }
        return views.filter { !loaded.contains($0) }.map { ($0, false) }
            + views.filter { loaded.contains($0) }.map { ($0, true) }
    }

    public mutating func finishRefresh() { refreshing = false }

    public func showsChat(_ id: String, status: ThreadStatus, lists: ListPreferences) -> Bool {
        if !status.canArchiveChat { return true }
        let key = "direct:" + id
        return !pending.contains(key) && !lists[key].hidden
    }
}

public struct ArchiveBatch: Sendable {
    public let items: [ArchiveItem]
    public private(set) var archived = Set<String>()
    public private(set) var reasons = [String]()
    public var failed: [ArchiveItem] { items.filter { !archived.contains($0.id) } }

    private mutating func record(_ error: Error) {
        let message = (error as? CompanionRPCError)?.message ?? ""
        let reason = message.isEmpty ? (ApprovalCopy.failure(error, verb: .approve)?.message ?? "Unlock cancelled.") : message
        if reasons.count < 3, !reasons.contains(reason) { reasons.append(reason) }
    }

    @MainActor
    public static func run(
        _ items: [ArchiveItem], keys: ActionKeyLedger<WorkAction>,
        owns: @MainActor () -> Bool, available: @MainActor () -> Bool,
        latest: @MainActor (ArchiveItem) -> ArchiveItem? = { $0 },
        boundChanges: Bool = false, alwaysAsk: Bool = false, windowSafe: @MainActor () async -> Bool = { true },
        unlock: @MainActor () async throws -> Void, relock: @MainActor () -> Void = {},
        send: @MainActor (ArchiveItem, String) async throws -> Void,
        reload: @MainActor (ArchiveBatch) async -> Void
    ) async -> ArchiveBatch {
        var result = ArchiveBatch(items: items)
        var unlocked = false
        var unlocking = false
        // An unlock without an answer may still have opened the window.
        var asked = false
        @MainActor func check() throws {
            guard owns(), available() else { throw ApprovalLocalRefusal("Your Mac is no longer connected.") }
            try Task.checkCancellation()
        }
        @MainActor func unlockOnce() async throws {
            try check()
            guard !unlocked else { throw ApprovalLocalRefusal("Approvals locked again. Try again.") }
            unlocking = true
            asked = true
            try await unlock()
            unlocking = false
            unlocked = true
        }
        for original in items {
            let askedBefore = asked
            defer { if alwaysAsk && !askedBefore && asked { relock() } }
            do {
                try check()
                guard let item = latest(original), item.id == original.id else {
                    result.record(ApprovalLocalRefusal("This thread changed. Refresh and try again."))
                    continue
                }
                @MainActor func unchanged() -> Bool {
                    guard latest(item) == item else {
                        result.record(ApprovalLocalRefusal("This thread changed. Try again."))
                        return false
                    }
                    return true
                }
                if !boundChanges && item.action.ridesApprovalsWindow {
                    if alwaysAsk && unlocked {
                        result.record(ApprovalLocalRefusal("Always ask is on. Archive one task at a time on this iPhone."))
                        continue
                    }
                    if !unlocked {
                        let safe = await windowSafe()
                        try check()
                        guard unchanged() else { continue }
                        if alwaysAsk || !safe {
                            try await unlockOnce()
                            try check()
                            guard unchanged() else { continue }
                        }
                    }
                }
                let action = item.action
                @MainActor func attempt() async throws {
                    try check()
                    // A dropped connection stops the batch. Try again keeps the uncertain act's key.
                    try await ActionRetry.run(action, keys: keys, attempts: 1) { key in
                        try await send(item, key)
                    }
                }
                let key = keys.key(for: action)
                do {
                    try await attempt()
                } catch let rpc as CompanionRPCError where rpc.code == ApprovalCopy.stepUpRequired && !boundChanges && !unlocked {
                    try check()
                    guard unchanged() else { continue }
                    try await unlockOnce()
                    try check()
                    guard unchanged() else { continue }
                    keys.restore(action, key: key)
                    try await attempt()
                }
                result.archived.insert(item.id)
            } catch {
                result.record(error)
                guard !unlocking, let rpc = error as? CompanionRPCError,
                      ![ApprovalCopy.stepUpRequired, ApprovalCopy.windowOff, ApprovalCopy.standingRevoked,
                        CompanionRPCError.deadlineExceeded, ApprovalCopy.unavailable, ChatErrorCode.notApprover,
                        ChatErrorCode.rateLimited, CompanionStreamZeroCode.accountRevoked,
                        CompanionStreamZeroCode.deviceRevoked, "offline"].contains(rpc.code)
                else { break }
            }
        }
        if !items.isEmpty, owns() { await reload(result) }
        return result
    }
}

public extension InboxPage {
    mutating func removeArchived(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        rows.removeAll { ids.contains("task:" + $0.id) }
        firstPageIds.removeAll { ids.contains("task:" + $0) }
        // A group's copy of a waiting task can outlive its row, even in the folded heading.
        guard let groups else { return }
        var released = Set<String>()
        let kept = groups.groups.filter { group in
            let members = [group.id] + (group.waiting?.rows.map(\.id) ?? [])
            guard members.contains(where: { ids.contains("task:" + $0) }) else { return true }
            released.formUnion(members)
            return false
        }
        guard !released.isEmpty else { return }
        for group in kept {
            released.remove(group.id)
            for row in group.waiting?.rows ?? [] { released.remove(row.id) }
        }
        forYou = ForYou(count: groups.count - (groups.groups.count - kept.count), labels: groups.labels,
                        groups: kept, grouped: groups.grouped.filter { !released.contains($0) })
    }
}
