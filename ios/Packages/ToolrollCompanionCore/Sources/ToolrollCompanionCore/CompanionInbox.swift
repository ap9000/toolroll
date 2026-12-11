import Foundation

/// One Work view as loaded so far (page 1 plus any "Load more" pages).
public struct InboxPage: Equatable, Sendable, Codable {
    public var rows: [WorkRow]
    /// Waiting asks that are no task row (a held release, a flow card, a setup step).
    public var otherNeeds: [NeedRow]
    /// The cursor of the page after the last one loaded, or nil when everything is loaded.
    public var next: String?
    /// Why the last "Load more" failed, shown next to the button (which stays usable).
    public var moreFailure: String?
    /// The ids page 1 brought, so a refresh knows which rows it speaks for.
    public var firstPageIds: [String]

    public init(rows: [WorkRow], otherNeeds: [NeedRow], next: String?, moreFailure: String? = nil, firstPageIds: [String]? = nil) {
        self.rows = rows
        self.otherNeeds = otherNeeds
        self.next = next
        self.moreFailure = moreFailure
        self.firstPageIds = firstPageIds ?? rows.map(\.id)
    }

    /// More than page 1 is on screen.
    public var hasLoadedMore: Bool { rows.count > firstPageIds.count }

    private enum CodingKeys: String, CodingKey { case rows, otherNeeds, next, firstPageIds }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        rows = try c.decode([WorkRow].self, forKey: .rows)
        otherNeeds = try c.decode([NeedRow].self, forKey: .otherNeeds)
        next = try c.decodeIfPresent(String.self, forKey: .next)
        firstPageIds = try c.decodeIfPresent([String].self, forKey: .firstPageIds) ?? rows.map(\.id)
        moreFailure = nil
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(rows, forKey: .rows)
        try c.encode(otherNeeds, forKey: .otherNeeds)
        try c.encodeIfPresent(next, forKey: .next)
        try c.encode(firstPageIds, forKey: .firstPageIds)
    }
}

/// How fetched pages join what's on screen.
public enum InboxMerge {
    /// A fresh page 1. With only page 1 loaded it replaces everything. With more pages loaded (C2) it replaces only
    /// what page 1 spoke for: fresh page-1 rows first, then the loaded tail (minus anything page 1 now carries), and the
    /// tail's cursor is kept, so the list never snaps back under the person's finger.
    public static func refreshed(current: InboxPage?, firstPage: WorkRows) -> InboxPage {
        let fresh = InboxPage(rows: firstPage.rows, otherNeeds: firstPage.needs.flatMap(\.rows), next: firstPage.next)
        guard let current, current.hasLoadedMore else { return fresh }
        let freshIds = Set(firstPage.rows.map(\.id))
        let oldFirst = Set(current.firstPageIds)
        let tail = current.rows.filter { !oldFirst.contains($0.id) && !freshIds.contains($0.id) }
        // Page 1 ended (no cursor): what used to be the tail is gone from the server's view.
        guard firstPage.next != nil else { return fresh }
        return InboxPage(
            rows: firstPage.rows + tail,
            otherNeeds: fresh.otherNeeds,
            next: current.next,
            moreFailure: current.moreFailure,
            firstPageIds: firstPage.rows.map(\.id)
        )
    }

    /// The page loaded with `cursor`, joined onto what's on screen now (re-read after the await, never the copy taken
    /// before it). Nil when the screen moved on meanwhile (a refresh reset the cursor, another "Load more" landed):
    /// a stale page never overwrites a newer state.
    public static func appended(current: InboxPage?, cursor: String, page: WorkRows) -> InboxPage? {
        guard var current, current.next == cursor else { return nil }
        let seen = Set(current.rows.map(\.id))
        current.rows += page.rows.filter { !seen.contains($0.id) }
        current.next = page.next
        current.moreFailure = nil
        return current
    }
}

/// What one Work read was asked under: the view, the app's generation (a new Mac, demo or not) and, for a view that
/// lists what waits on the person, its order. A reply, a page or a failure alike, changes the screen only while the
/// ticket it was asked under is still the current one: a slow read from before an order change or a new Mac never
/// lands on the list that replaced it.
public struct InboxTicket: Equatable, Sendable {
    public let view: WorkView
    public let epoch: Int
    public let demo: Bool
    public let order: NeedsOrder
    /// The one project shown (a `task.projects` id), nil for every project.
    public let project: String?

    public init(view: WorkView, epoch: Int, demo: Bool, order: NeedsOrder, project: String? = nil) {
        self.view = view
        self.epoch = epoch
        self.demo = demo
        self.order = Self.ordered(view) ? order : .newest
        self.project = project
    }

    /// The views the Mac sorts by the person's order (they list what waits on the person); the rest stay newest first.
    public static func ordered(_ view: WorkView) -> Bool { view == .needsYou || view == .all }
}

/// Newest first / Oldest first for what waits on the person, by when each began waiting (the wire's `at`). Kept per
/// device; Newest first until the person picks the other.
public enum NeedsOrder: String, CaseIterable, Identifiable, Sendable {
    case newest
    case oldest

    public var id: String { rawValue }
    public var title: String { self == .newest ? "Newest first" : "Oldest first" }
}

/// One row of Needs you: a waiting task, or an ask that is no task (a held release, a flow card, a setup step).
public enum NeedsEntry: Identifiable, Equatable, Sendable {
    case task(WorkRow)
    case ask(NeedRow)

    public var id: String {
        switch self {
        case .task(let row): return "task:\(row.id)"
        case .ask(let need): return "ask:\(need.id)"
        }
    }

    /// When it began waiting (ISO 8601 from the Mac), or nil when the Mac didn't say.
    public var raisedAt: String? {
        switch self {
        case .task(let row): return row.need?.at
        case .ask(let need): return need.at
        }
    }

    /// Every waiting task and ask in one list, in `order`. Nothing is dropped; a row with no time keeps its place
    /// after the timed ones.
    public static func sorted(tasks: [WorkRow], asks: [NeedRow], order: NeedsOrder) -> [NeedsEntry] {
        let all = tasks.map(NeedsEntry.task) + asks.map(NeedsEntry.ask)
        return all.enumerated().sorted { a, b in
            switch (a.element.raisedAt.flatMap { $0.isEmpty ? nil : $0 }, b.element.raisedAt.flatMap { $0.isEmpty ? nil : $0 }) {
            case let (x?, y?) where x != y: return order == .newest ? x > y : x < y
            case (.some, .none): return true
            case (.none, .some): return false
            default: return a.offset < b.offset
            }
        }.map(\.element)
    }
}
