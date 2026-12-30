import Foundation

public struct LiveShelfModel: Equatable, Sendable {
    public enum Thread: Hashable, Sendable {
        case task(String), direct(String)

        var key: String {
            switch self {
            case .task(let id): "task-\(id)"
            case .direct(let id): "direct-\(id)"
            }
        }
    }

    public struct Step: Sendable, Equatable {
        public let text: String
        public let status: String

        public init(_ text: String, _ status: String) {
            self.text = text
            self.status = status
        }
    }

    public struct Lane: Identifiable, Equatable, Sendable {
        public let id: String
        public let thread: Thread
        public let run: Int?
        public let task: String?
        public let provider: String
        public let title: String
        public let project: String
        public let steps: [Step]
        public let activity: String
        public let activeIndex: Int?
        public let waiting: Bool
        public let unseen: Bool
        public let runningSince: Date?
        let updated: Date

        public init?(thread: Thread, run: Int? = nil, task: String? = nil, provider: String = "", title: String, project: String?, state: String = "needs-you",
                     seen: Bool? = nil, quiet: Bool = false, now: String? = nil, steps: [Step] = [],
                     startedAt: String? = nil, activeStepAt: String? = nil, signalAt: String? = nil, endedAt: String? = nil) {
            guard endedAt == nil, ["working", "needs-you"].contains(state) else { return nil }
            self.thread = thread
            self.run = run
            self.task = task
            self.provider = provider
            id = run.map { "run-\($0)" } ?? thread.key
            self.title = Self.clean(title) ?? "Untitled thread"
            self.project = Self.clean(project)?.split(separator: "/").last.map(String.init) ?? ""
            self.steps = steps.filter { Self.clean($0.text) != nil }
            activeIndex = self.steps.firstIndex { $0.status == "active" }
            waiting = state == "needs-you"
            unseen = waiting && seen != true
            let moved = Self.date(activeStepAt)
            runningSince = state == "working" && !quiet && activeIndex != nil ? moved : nil
            updated = [Self.date(signalAt), moved, Self.date(startedAt)].compactMap { $0 }.max() ?? .distantPast
            activity = Self.clean(now) ?? (waiting ? self.title : quiet ? "Quiet" : "Working")
        }

        private static func clean(_ value: String?) -> String? {
            guard let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
            return text
        }

        private static func date(_ value: String?) -> Date? {
            guard let value else { return nil }
            return (try? Date(value, strategy: .iso8601.time(includingFractionalSeconds: true)))
                ?? (try? Date(value, strategy: .iso8601))
        }

        public var progress: String? {
            guard !steps.isEmpty else { return nil }
            let done = steps.count { $0.status == "done" }
            return "\(done)/\(steps.count) " + (steps.count == 1 ? "step" : "steps")
        }

        public func elapsed(at date: Date) -> String? {
            guard let runningSince, date >= runningSince else { return nil }
            let seconds = Int(date.timeIntervalSince(runningSince))
            return seconds >= 3600 ? "\(seconds / 3600)h \(seconds / 60 % 60)m"
                : String(format: "%d:%02d", seconds / 60, seconds % 60)
        }
    }

    public struct Project: Identifiable, Equatable, Sendable {
        public let id: String
        public var name: String { id.isEmpty ? "Unknown project" : id }
        public let lanes: [Lane]
        public let unseen: Bool
        let live: Bool
        public let detail: String
        public let count: String
        let updated: Date

        init(id: String, members: [Lane]) {
            self.id = id
            let ordered = members.sorted {
                if $0.unseen != $1.unseen { return $0.unseen }
                if $0.waiting != $1.waiting { return $0.waiting }
                if $0.updated != $1.updated { return $0.updated > $1.updated }
                if $0.title != $1.title { return $0.title < $1.title }
                return $0.id < $1.id
            }
            lanes = ordered
            updated = members.map(\.updated).max() ?? .distantPast
            let first = ordered[0]
            unseen = first.unseen
            let waiting = ordered.count(where: \.waiting)
            live = waiting < ordered.count
            count = [live ? "\(ordered.count - waiting) live" : nil, waiting > 0 ? "\(waiting) waiting" : nil]
                .compactMap { $0 }.joined(separator: " · ")
            detail = first.waiting ? (unseen ? "Needs you" : first.activity)
                : first.activeIndex.map { first.steps[$0].text } ?? first.activity
        }

        // A project with one thread leads with that thread's name: nothing else in the list says it.
        public var heading: String { lanes.count == 1 ? lanes[0].title : name }
        public var subheading: String {
            guard lanes.count == 1 else { return detail }
            return detail == heading ? name : "\(name) · \(detail)"
        }

        public func lane(_ id: String?) -> Lane {
            lanes.first { $0.id == id } ?? lanes[0]
        }
    }

    public let projects: [Project]
    public let agents: [Lane]
    public let hasLive: Bool
    public let summary: String
    public let needsYou: Bool
    public var spokenSummary: String { needsYou ? "\(summary), needs you" : summary }

    public init(_ tiles: [Lane], fallback: [Lane] = []) {
        var represented = Set<Thread>()
        let lanes = (tiles + fallback).filter { represented.insert($0.thread).inserted }
        let groups = Dictionary(grouping: lanes, by: \.project)
        projects = groups.map { Project(id: $0.key, members: $0.value) }.sorted {
            if $0.live != $1.live { return $0.live }
            if $0.updated != $1.updated { return $0.updated > $1.updated }
            if $0.name != $1.name { return $0.name < $1.name }
            return $0.id < $1.id
        }
        needsYou = projects.contains(where: \.unseen)
        let live = lanes.filter { !$0.waiting }
        var runs = Set<String>()
        agents = (tiles + fallback).filter { !$0.waiting && runs.insert($0.id).inserted }
            .sorted { ($0.thread.key, $0.id) < ($1.thread.key, $1.id) }
        let count = Set(live.map(\.project)).count
        hasLive = !live.isEmpty
        summary = hasLive ? "\(live.count) live · \(count) " + (count == 1 ? "project" : "projects")
            : "\(lanes.count) waiting"
    }

    public struct Selection: Equatable, Sendable {
        public var expanded: Bool { didSet { if !expanded { order = [] } } }
        private var order: [String] = []
        public var project: String?
        public var lane: String?

        private let resting: Bool

        /// `resting` is how the shelf comes back after its work has all finished.
        public init(expanded: Bool = true, resting: Bool = true) {
            self.expanded = expanded
            self.resting = resting
        }

        public mutating func back() {
            if project == nil { expanded = false }
            project = nil
            lane = nil
        }

        public func projects(in model: LiveShelfModel) -> [Project] {
            guard expanded, order.count == model.projects.count else { return model.projects }
            let groups = Dictionary(uniqueKeysWithValues: model.projects.map { ($0.id, $0) })
            let pinned = order.compactMap { groups[$0] }
            return pinned.count == order.count ? pinned : model.projects
        }

        public mutating func reconcile(_ model: LiveShelfModel) {
            if model.projects.isEmpty { self = .init(expanded: resting, resting: resting); return }
            if expanded && Set(order) != Set(model.projects.map(\.id)) {
                order = model.projects.map(\.id)
            }
            guard let project else { return }
            guard let group = model.projects.first(where: { $0.id == project }) else { back(); return }
            lane = group.lane(lane).id
        }
    }
}
