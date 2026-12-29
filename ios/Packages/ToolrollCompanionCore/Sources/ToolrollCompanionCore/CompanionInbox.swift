import Foundation

public extension NeedRow {
    var linkedTaskID: String? {
        for path in [action?.href, href].compactMap({ $0 }) {
            switch PhoneChatDestination.legacy(path) {
            case .task(let id), .result(let id, _): return id
            default: continue
            }
        }
        return nil
    }

    // A later visit to the same flow is a new request.
    var listKey: String { "ask:" + id + ":" + (at ?? "") }
}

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
    /// Linked tasks as one item, as page 1 brought them: no later page carries them, or repeats a task they hold.
    public var forYou: ForYou?

    public init(rows: [WorkRow], otherNeeds: [NeedRow], next: String?, moreFailure: String? = nil, firstPageIds: [String]? = nil, forYou: ForYou? = nil) {
        self.rows = rows
        self.otherNeeds = otherNeeds
        self.next = next
        self.moreFailure = moreFailure
        self.firstPageIds = firstPageIds ?? rows.map(\.id)
        self.forYou = forYou
    }

    public init(firstPage: WorkRows) {
        self.init(rows: firstPage.rows, otherNeeds: firstPage.needs.flatMap(\.rows), next: firstPage.next, forYou: firstPage.forYou)
    }

    /// The groups to draw, or nil for the plain list (an older Mac, nothing linked, or a view that doesn't group).
    public var groups: ForYou? { forYou.flatMap { $0.groups.isEmpty ? nil : $0 } }

    /// The rows no group shows.
    public var otherRows: [WorkRow] {
        guard let groups else { return rows }
        let grouped = Set(groups.grouped)
        return rows.filter { !grouped.contains($0.id) }
    }

    /// The rows waiting on the person in the order the list shows them: each group's first task, then the rest.
    public var waitingRows: [WorkRow] {
        // A group can lead with a task its page doesn't list as waiting (its plan sits behind a build): it is still one of
        // the things to do, so it is a row here too.
        let heads = (groups?.groups ?? []).map { group in rows.first { $0.id == group.id && $0.kind.isNeedsYou } ?? WorkRow(leading: group) }
        return heads + otherRows.filter(\.isWaiting)
    }

    public func visibleCounts(total: Int, badge: Int?, lists: ListPreferences, demo: Bool) -> (needs: Int, unread: Int) {
        let hidden = otherNeeds.filter { lists[$0.listKey].hidden }.count
        let demoHidden = demo ? rows.filter { $0.kind.isNeedsYou && lists["task:" + $0.id].hidden }.count : 0
        let needs = max(0, total - hidden - demoHidden)
        return (needs, min(needs, badge ?? needs))
    }

    /// More than page 1 is on screen.
    public var hasLoadedMore: Bool { rows.count > firstPageIds.count }

    private enum CodingKeys: String, CodingKey { case rows, otherNeeds, next, firstPageIds, forYou }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        rows = try c.decode([WorkRow].self, forKey: .rows)
        otherNeeds = try c.decode([NeedRow].self, forKey: .otherNeeds)
        next = try c.decodeIfPresent(String.self, forKey: .next)
        firstPageIds = try c.decodeIfPresent([String].self, forKey: .firstPageIds) ?? rows.map(\.id)
        forYou = try? c.decodeIfPresent(ForYou.self, forKey: .forYou)
        moreFailure = nil
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(rows, forKey: .rows)
        try c.encode(otherNeeds, forKey: .otherNeeds)
        try c.encodeIfPresent(next, forKey: .next)
        try c.encode(firstPageIds, forKey: .firstPageIds)
        try c.encodeIfPresent(forYou, forKey: .forYou)
    }
}

/// How fetched pages join what's on screen.
public enum InboxMerge {
    /// A fresh page 1. With only page 1 loaded it replaces everything. With more pages loaded (C2) it replaces only
    /// what page 1 spoke for: fresh page-1 rows first, then the loaded tail (minus anything page 1 now carries), and the
    /// tail's cursor is kept, so the list never snaps back under the person's finger.
    public static func refreshed(current: InboxPage?, firstPage: WorkRows) -> InboxPage {
        let fresh = InboxPage(firstPage: firstPage)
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
            firstPageIds: firstPage.rows.map(\.id),
            forYou: fresh.forYou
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
    public let archiveRevision: Int
    public let demo: Bool
    public let order: NeedsOrder
    /// The one project shown (a `task.projects` id), nil for every project.
    public let project: String?

    public init(view: WorkView, epoch: Int, demo: Bool, order: NeedsOrder, project: String? = nil, archiveRevision: Int = 0) {
        self.view = view
        self.epoch = epoch
        self.archiveRevision = archiveRevision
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

    public var filingKey: String {
        if case .ask(let need) = self { return need.listKey }
        return id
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

/// What a Work row is, in the phone's words. One mapping for every screen, so a state keeps its word and colour.
public enum RowKind: Equatable, Sendable {
    case decide
    case review
    case unblock
    case running
    case queued
    case done
    case failed
    case ready
    case stopped(String)

    init(row: WorkRow) {
        if row.isWaiting {
            switch row.group {
            case .decide: self = .decide
            case .review: self = .review
            case .unblock: self = .unblock
            default:
                switch row.need?.group {
                case .review: self = .review
                case .unblock: self = .unblock
                default: self = .decide
                }
            }
            return
        }
        if row.status.tone == .ready {
            self = .ready
        } else if row.group == .building || row.status.tone == .live {
            self = .running
        } else if row.word.tone == .failed || row.status.tone == .problem {
            self = .failed
        } else if row.status.tone == .done {
            self = .done
        } else if row.rank == 2 {
            self = .queued
        } else {
            self = .stopped(row.status.label)
        }
    }

    public var isNeedsYou: Bool {
        switch self {
        case .decide, .review, .unblock: return true
        default: return false
        }
    }

    var tone: WorkTone {
        switch self {
        case .decide, .review, .unblock: return .needs
        case .running: return .live
        case .done: return .done
        case .failed: return .failed
        case .queued, .ready, .stopped: return .neutral
        }
    }

    public func word(for row: WorkRow? = nil) -> String {
        switch self {
        case .decide:
            switch row?.need?.ask {
            case .answer: return "Answer"
            case .approve, nil: return "Approve plan"
            // Anything else in the Mac's own words, such as Open finding.
            default: return row?.need?.action?.label ?? "Decide"
            }
        case .review: return "Review result"
        case .unblock: return "Unblock"
        case .running:
            if let label = row?.status.label, ["Planning", "Checking", "Reviewing"].contains(label) { return label }
            return "Running"
        case .queued: return row?.waiting != nil ? "Retrying" : row?.waitsFor != nil ? row?.status.label ?? "Waiting" : "Queued"
        case .ready: return "Ready"
        case .done: return "Done"
        case .failed: return "Failed"
        case .stopped(let label): return label
        }
    }
}

public extension WorkRows {
    /// What needs the person, linked tasks counted once: the figure every badge shows.
    var askingCount: Int { forYou?.count ?? needsCount }
}

extension WorkRow {
    init(leading group: ForYouGroup) {
        let failed = group.kind == .failed
        self.init(seen: group.seen, id: group.id, title: group.title, href: group.href, project: group.project, age: "",
                  status: WorkStatus(label: group.action.label, tone: failed ? .problem : .attention, token: ""),
                  word: WorkWord(word: group.action.label, tone: failed ? .failed : .needs),
                  group: failed ? .unblock : group.kind == .review ? .review : .decide, rank: 0, detail: group.sentence)
    }
}

public extension WorkRow {
    var kind: RowKind { RowKind(row: self) }
    var isWaiting: Bool {
        guard archived == nil, movedToRoadmap == nil, status.tone != .done else { return false }
        if need != nil { return true }
        if let rank { return rank == 0 }
        return status.tone == .attention || status.tone == .problem
    }

    var isUnread: Bool {
        seen == false && archived == nil && movedToRoadmap == nil
            && (isWaiting || rank == 3 || (rank == nil && status.tone == .done))
    }

    /// The one line that says what the row asks or where it stands.
    var askLine: String? {
        need?.line ?? need?.reason ?? problem ?? detail
    }

    /// Both the text and the symbol must reflect a failed check even when one read still shows an older pass.
    func checkIssue(_ steps: StepCards?) -> WorkCheck? {
        if check == .failed || steps?.check == .failed { return .failed }
        if let issue = check ?? steps?.check { return issue }
        if kind == .review, let step = steps?.cards?.first(where: { $0.key == .checks && $0.state == .stuck }) {
            return step.mark == .stuck ? .failed : .other
        }
        return nil
    }

    func workStatus(steps: StepCards?) -> WorkTone {
        if let issue = checkIssue(steps) { return issue == .failed ? .failed : .neutral }
        if word.tone == .failed || status.tone == .problem { return .failed }
        if kind == .review, steps?.passedChecks != nil { return .done }
        return kind.tone
    }

    /// Suppress a previous result while the selected card loads its own steps.
    func homeSteps(_ cached: StepCards?) -> StepCards? {
        guard let cached, cached.task.id == id, cached.task.title == title else { return nil }
        if kind == .review, let run = need?.action?.homeRun, cached.review?.run != run { return nil }
        return cached
    }

    func homeChanges(steps: StepCards?, diff: ResultDiff?, tile: LiveFleetTile?) -> HomeChanges? {
        guard steps == nil || steps?.task.id == id else { return nil }
        if kind == .running, let tile, tile.isActive {
            return HomeChanges(task: id, expectedRun: steps?.liveRun, sourceTask: tile.taskId, run: tile.runId,
                               added: tile.insertions, removed: tile.deletions)
        }
        guard kind == .review || kind == .done, let diff, diff.problem == nil, diff.current != false,
              let run = steps?.review?.run ?? steps?.latestRun else { return nil }
        return HomeChanges(task: id, expectedRun: run, sourceTask: diff.task, run: diff.run,
                           added: diff.totals?.additions, removed: diff.totals?.deletions)
    }

    /// The status and the most useful fact. The full scope stays on the task.
    func workSummary(steps: StepCards?, diff: ResultDiff?) -> String {
        switch checkIssue(steps) {
        case .failed: return kind == .done ? "Checks failed after acceptance" : "Checks failed"
        case .stale: return "Checks are out of date"
        case .unreadable: return "Checks couldn’t be read"
        case .other: return "Check status unknown"
        case nil: break
        }
        if word.tone == .failed || status.tone == .problem { return problem ?? status.label }
        if let waitsFor { return waitsFor.words }
        let action = kind.word(for: self)
        let fact: String?
        switch kind {
        case .running:
            if let progress = steps.flatMap(PlanSteps.progress) { return progress.label }
            fact = nil
        case .review:
            if let passed = steps?.passedChecks {
                let summary = passed.hasPrefix("All ") ? String(passed.dropFirst(4)) : passed
                guard let diff, diff.task == id, let run = steps?.review?.run, diff.run == run,
                      diff.problem == nil, diff.current != false, !diff.files.isEmpty else { return summary }
                let count = diff.totals?.files ?? diff.files.count
                return summary + (count == 1 ? " · 1 file" : " · \(count) files")
            }
            fact = steps?.review?.accept?.blockers.first ?? problem
        case .decide:
            if let terms = steps?.waitingTerms,
               let count = terms.decision?.planFiles ?? terms.rows.first(where: { $0.label.lowercased() == "files" })?.lines.count,
               count > 0 {
                fact = count == 1 ? "1 file" : "\(count) files"
            } else {
                fact = nil
            }
        case .ready, .done:
            fact = landed ?? detail
        case .queued:
            fact = waiting?.lastFailure
        case .unblock, .failed, .stopped:
            fact = problem ?? askLine
        }
        guard let fact, !fact.isEmpty, fact != action else { return action }
        return "\(action) · \(fact)"
    }
}

public extension StepCards {
    var passedChecks: String? {
        guard check == nil, review?.accept?.blockers.isEmpty != false,
              let sentence = cards?.first(where: { $0.key == .checks && $0.state == .done && $0.mark == .done })?.sentence,
              let label = WorkCheck.passedLabel(sentence)
        else { return nil }
        return label
    }
}

public struct InboxSection: Identifiable, Sendable {
    public enum Kind: String, CaseIterable, Sendable {
        case decide = "Decide"
        case review = "Review"
        case running = "Running"
        case queued = "Queued"
        case finished = "Finished"
    }

    public let id: Kind
    public let entries: [NeedsEntry]
}

public extension InboxPage {
    /// Keep the Mac's page order outside the waiting groups. Needs you lists only what waits on the person.
    func sections(needsOnly: Bool, order: NeedsOrder, unifiedDeck: Bool = false) -> [InboxSection] {
        let rows = otherRows
        let waiting = rows.filter { $0.kind.isNeedsYou }
        var groups = [InboxSection.Kind: [NeedsEntry]]()
        for entry in NeedsEntry.sorted(tasks: waiting, asks: otherNeeds, order: order) {
            let review: Bool
            switch entry {
            case .task(let row): review = row.kind == .review
            case .ask(let need): review = need.group == .review
            }
            groups[review && !unifiedDeck ? .review : .decide, default: []].append(entry)
        }
        var seen = Set(waiting.map(\.id))
        for row in needsOnly ? [] : rows {
            guard seen.insert(row.id).inserted else { continue }
            let group: InboxSection.Kind
            switch row.kind {
            case .running: group = .running
            case .queued: group = .queued
            default: group = .finished
            }
            groups[group, default: []].append(.task(row))
        }
        return InboxSection.Kind.allCases.compactMap { id in
            groups[id].map { InboxSection(id: id, entries: $0) }
        }
    }
}
