import Foundation
import ToolrollShared

public enum ThreadGroup: String, CaseIterable, Sendable {
    case waiting = "Waiting for you"
    case busy = "Busy"
    case finished = "Finished"

    /// Canonical Option A collapsible bucket (Needs you, Running, Settled — no Idle bucket).
    public var bucket: ThreadBucket {
        switch self {
        case .waiting: .needsYou
        case .busy: .running
        case .finished: .settled
        }
    }
}

public typealias ThreadStatus = ToolrollShared.ThreadStatus

public extension ThreadStatus {
    var canArchiveChat: Bool { self != .asking && self != .working && self != .stuck }

    var group: ThreadGroup {
        switch self {
        case .asking, .stuck: .waiting
        case .working, .waiting: .busy
        case .fine: .finished
        case .unknown: .busy
        }
    }
}

public extension DirectChatSummary {
    var threadStatus: ThreadStatus {
        if readOnly { return .fine }
        if sessionView?.needsAnswer == true { return .asking }
        return live?.status ?? .unknown
    }
}

public struct ThreadStep: Decodable, Equatable, Sendable {
    public let title: String?
    public let state: String
    public init(title: String?, state: String) {
        self.title = title
        self.state = state
    }
}

public struct ThreadLive: Decodable, Equatable, Sendable {
    public let state: String
    public internal(set) var activity: String?
    public let startedAt: String?
    public internal(set) var signalAt: String?
    public let problem: String?
    public let steps: [ThreadStep]?

    public init(
        state: String,
        activity: String? = nil,
        startedAt: String? = nil,
        signalAt: String? = nil,
        problem: String? = nil,
        steps: [ThreadStep]? = nil
    ) {
        self.state = state
        self.activity = activity
        self.startedAt = startedAt
        self.signalAt = signalAt
        self.problem = problem
        self.steps = steps
    }

    public var status: ThreadStatus {
        switch state {
        case "asking": .asking
        case "running", "stopping": .working
        case "completed": .fine
        case "held", "interrupted", "failed", "stopped": .stuck
        case "empty": .waiting
        default: .unknown
        }
    }

    public var progress: String? {
        state == "running" ? Self.progress(steps ?? []) : nil
    }

    static func progress(_ steps: [ThreadStep]) -> String? {
        guard !steps.isEmpty else { return nil }
        if let i = steps.firstIndex(where: { $0.state == "blocked" }) { return "stuck on step \(i + 1) of \(steps.count)" }
        let current = steps.indices.filter { steps[$0].state == "in_progress" }
        if current.count == 1, let index = current.first { return "step \(index + 1) of \(steps.count)" }
        return "\(steps.filter { $0.state == "completed" }.count) of \(steps.count) done"
    }
}

public struct ThreadRowState: Equatable, Sendable {
    public let state: String
    public let spoken: String
    public let tone: WorkTone

    public static func cached(offline: Bool, stale: Bool) -> Self? {
        guard offline || stale else { return nil }
        let words = offline ? "Mac unreachable" : "Cached"
        return Self(state: words, spoken: words, tone: .neutral)
    }
}

public struct ThreadCard: Identifiable, Equatable, Sendable {
    public private(set) var seen: Bool?
    public enum Destination: Hashable, Sendable { case task(String), direct(String) }
    public private(set) var runId: Int?
    public let id: Destination
    public let title: String
    public let project: String?
    public let age: String?
    public let host: String?
    public let agent: String
    public let provider: String?
    public let status: ThreadStatus
    public let summary: String

    public var isUnread: Bool { seen == false && status.group != .busy }

    public func rowState(offline: Bool, stale: Bool) -> ThreadRowState {
        if let cached = ThreadRowState.cached(offline: offline, stale: stale) { return cached }
        let tone: WorkTone = switch status {
        case .asking: .needs
        case .working: .live
        case .stuck: .failed
        case .fine: .done
        case .waiting, .unknown: .neutral
        }
        let words = stateWords
        var visible = words
        if let activity, !activity.isEmpty, activity != words {
            visible = status == .working && steps.isEmpty ? activity : "\(words) · \(activity)"
        }
        var spoken = visible
        if case .direct = id, status == .asking, let activity, !activity.isEmpty {
            spoken = "\(summary) · \(activity)"
        } else if let name = agent == "Agent" ? provider : agent, !name.isEmpty, !visible.hasPrefix(name) {
            spoken = "\(name) · \(visible)"
        }
        return ThreadRowState(state: visible, spoken: spoken, tone: tone)
    }

    public var stateWords: String {
        let prefix = agent + " · "
        var words = summary.hasPrefix(prefix) ? String(summary.dropFirst(prefix.count)) : summary
        if !agent.isEmpty, words.hasPrefix(agent + " ") {
            var rest = words.dropFirst(agent.count + 1)
            if rest.hasPrefix("is ") { rest = rest.dropFirst(3) }
            if let first = rest.first {
                words = first.uppercased() + rest.dropFirst()
            }
        }
        return switch words {
        case "Answer", "Has a question": "Needs answer"
        case "Approve plan": "Plan ready"
        case "Review result": "Ready for review"
        case "Unblock": "Blocked"
        default: words == agent ? "Status unknown" : words
        }
    }

    /// Whose face it wears: the agent on the work or, before one has started, the lead that brings it to you.
    public var face: String { Self.face(agent: agent, status: status) }

    public static func face(agent: String?, status: ThreadStatus) -> String {
        let known = agent.flatMap { $0 == "Agent" ? nil : $0 }
        return known ?? (status == .asking ? "Lead" : "Agent")
    }
    /// The agent's logo, or nil before one has started.
    public var mark: String? { agent == "Agent" ? nil : agent.lowercased() }
    /// `summary` without the agent's name, for a row that shows its logo.
    public var state: String {
        guard summary.hasPrefix(agent) else { return summary }
        var words = summary.dropFirst(agent.count).drop { " ·,".contains($0) }
        if words.hasPrefix("is ") { words = words.dropFirst(3) }
        return words.prefix(1).uppercased() + words.dropFirst()
    }
    public let activity: String?
    public let signal: Date?
    public let steps: [ThreadStep]
    public let retryAt: Date?
    public let subagentCount: Int
    public let changedFiles: Int
    public let insertions: Int?
    public let deletions: Int?
    public let startedAt: Date?
    public let activeTerminalId: String?

    /// Project label suitable for display (omits internal "Unplaced" placeholder noise).
    public var displayProject: String? {
        guard let trimmed = project?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              trimmed.caseInsensitiveCompare("Unplaced") != .orderedSame else { return nil }
        return trimmed
    }

    public var isDirect: Bool {
        if case .direct = id { return true }
        return false
    }

    public var stepProgressText: String? {
        guard !steps.isEmpty else { return nil }
        let completed = steps.filter { $0.state == "completed" }.count
        if let active = steps.firstIndex(where: { $0.state == "in_progress" }) {
            return "Step \(active + 1)/\(steps.count)"
        }
        return "\(completed)/\(steps.count) steps"
    }

    public var diffSummaryText: String? {
        guard changedFiles > 0 else { return nil }
        return changedFiles == 1 ? "1 file" : "\(changedFiles) files"
    }

    public init(_ chat: DirectChatSummary, turboPending: Bool = false, host: String? = nil) {
        retryAt = nil
        seen = chat.seen
        id = .direct(chat.id)
        project = chat.project.isEmpty ? nil : chat.project
        self.host = host
        subagentCount = 0
        changedFiles = max(0, chat.changed)
        insertions = nil
        deletions = nil
        startedAt = RelativeTime.date(chat.live?.startedAt)
        activeTerminalId = chat.sessionView?.activeTerminalId
        provider = switch chat.agent {
        case "": nil
        case "GitHub Copilot": "copilot"
        case "Grok Build": "grok"
        case "Factory Droid": "droid"
        case "Kiro CLI": "kiro"
        case "Qwen Code": "qwen"
        default: chat.agent.lowercased()
        }
        agent = chat.agent
        let signalDate = RelativeTime.date(chat.live?.signalAt)
        age = signalDate.map { RepoPill.compactAge(RelativeTime.ago($0)) }
        if turboPending {
            title = "Allow this step?"
            status = .asking
            summary = "\(chat.agent) · Needs you"
            activity = chat.title
            steps = []
            signal = nil
            return
        }
        title = chat.title
        let live = chat.readOnly ? nil : chat.live
        let status = chat.threadStatus
        self.status = status
        let needsAnswer = status == .asking
        steps = (!needsAnswer && live?.state == "running") ? live?.steps ?? [] : []
        signal = signalDate
        if needsAnswer {
            activity = live?.activity ?? chat.sessionView?.pendingPrompt?.chatHeadline(agentName: chat.agent)
            summary = "\(chat.agent) · \(SessionViewWords.needsYouLabel)"
            return
        }
        activity = live?.state == "running" ? (live?.activity == "Working" ? nil : live?.activity)
            : live?.problem == "Stopped" ? nil : live?.problem
        switch live?.state {
        case "running":
            summary = live?.progress.map { "\(chat.agent), \($0)" }
                ?? (live?.activity == nil ? "Waiting for \(chat.agent)" : "\(chat.agent) is working")
        case "stopping": summary = "Stopping \(chat.agent)…"
        case "completed": summary = "\(chat.agent) is finished"
        case "held": summary = "\(chat.agent) · Message on hold"
        case "stopped": summary = "\(chat.agent) stopped"
        case "failed", "interrupted": summary = "\(chat.agent) couldn't finish"
        case "empty": summary = "\(chat.agent) hasn't started"
        default: summary = chat.readOnly ? "\(chat.agent) · Read only" : chat.agent
        }
    }

    public static func agentName(_ provider: String?) -> String? {
        switch provider?.lowercased() {
        case "codex": "Codex"
        case "claude": "Claude"
        case "gemini", "antigravity": "Gemini"
        case "openrouter": "OpenRouter"
        case "grok": "Grok"
        case "opencode": "OpenCode"
        case "cursor": "Cursor"
        case "copilot": "Copilot"
        case "pi": "Pi"
        case "lead": "Lead"
        default: nil
        }
    }

    public init(_ row: WorkRow, tile: LiveFleetTile?, host: String? = nil, fallbackProject: String? = nil) {
        seen = row.isUnread || row.seen == true ? row.seen : nil
        id = .task(row.id)
        if row.kind == .running, let tile, tile.isActive { runId = tile.runId }
        title = row.title
        project = row.project ?? fallbackProject
        age = RepoPill.compactAge(row.age)
        self.host = host
        let kind = row.kind
        let afterBuild = ["Checking", "Reviewing"].contains(kind.word(for: row))
        provider = row.provider
        agent = row.threadAgent ?? Self.agentName(tile?.provider) ?? "Agent"
        subagentCount = max(0, tile?.subagentCount ?? 0)
        changedFiles = max(0, tile?.changedFiles ?? 0)
        insertions = tile?.insertions
        deletions = tile?.deletions
        startedAt = RelativeTime.date(tile?.startedAt)
        activeTerminalId = nil
        // The fleet and work reads can land in either order. A newer answer from the
        // same run supersedes "Running", never a decision already on the work row.
        if kind == .running, let tile {
            let outcome: (ThreadStatus, String)? = switch (tile.state, tile.why) {
            case ("needs-you", "question"): (.asking, "Has a question")
            case ("failed", _): (.stuck, "Failed")
            case ("stopped", _): (.stuck, "Stopped")
            case ("done", _) where !afterBuild: (.fine, "Checking status")
            default: nil
            }
            if let (state, word) = outcome {
                status = state
                summary = agent == "Agent" ? word : "\(agent) · \(word)"
                steps = []
                signal = nil
                activity = nil
                retryAt = nil
                return
            }
        }
        let active = kind == .running && !afterBuild && tile?.isActive == true
        steps = active ? (tile?.stepStates ?? []).map { ThreadStep(title: nil, state: $0) } : []
        signal = active ? RelativeTime.date(tile?.signalAt) : nil
        retryAt = RelativeTime.date(row.waiting?.retryAt)
        activity = active ? tile?.activity : row.waitsFor?.words ?? Self.waitReason(row.status.token)
        switch kind {
        case .decide, .review: status = .asking
        case .unblock: status = row.workStatus(steps: nil) == .failed ? .stuck : .asking
        case .stopped, .failed: status = .stuck
        case .queued: status = .waiting
        case .running: status = steps.contains { $0.state == "blocked" } ? .stuck : tile?.isPaused == true ? .waiting : .working
        case .ready, .done: status = .fine
        }
        if let progress = ThreadLive.progress(steps), tile?.isPaused != true {
            summary = "\(agent), \(progress)"
        } else {
            let word: String = switch kind {
            case .queued where row.waitsFor == nil && row.waiting == nil: "Hasn’t started"
            case .running where tile?.isPaused == true: "Paused"
            case .decide where row.need == nil && row.word.word == "Answer": "Answer"
            default: kind.word(for: row)
            }
            summary = agent == "Agent" ? word : "\(agent) · \(word)"
        }
    }

    private static func waitReason(_ token: String) -> String? {
        switch token {
        case "waiting-dependency": "Waiting for another task to finish"
        case "terminal-dependency": "Another task stopped. Review it first."
        case "held": "On hold until you release it"
        case "signed-out": "Sign in again on your Mac"
        case "launch-blocked": "The agent couldn’t start"
        case "agent-not-installed": "The agent isn’t installed"
        case "no-worker-online": "Waiting for a computer to come online"
        case "worker-at-capacity": "Waiting for a free computer"
        case "release-check-quiet": "Waiting for release checks to finish"
        case "provider-quota": "The agent reached its usage limit"
        case "stopped": "Paused. Open the task to review it."
        case "vanished-run": "The connection to the agent was lost"
        case "plan-stopped", "planning-stopped": "Planning stopped"
        default: nil
        }
    }

    public func quiet(at now: Date) -> Bool {
        status == .working && signal.map { now.timeIntervalSince($0) >= 300 } == true
    }

    public func age(at now: Date) -> String? {
        guard status == .working, let signal, signal <= now else { return nil }
        let seconds = Int(now.timeIntervalSince(signal))
        if seconds >= 3600 { return "Quiet for \(seconds / 3600) h" }
        if quiet(at: now) { return "Quiet for \(seconds / 60) minutes" }
        return seconds >= 60 ? "\(seconds / 60) min ago" : "\(seconds) s ago"
    }
}

public struct ThreadSections {
    public static let order: [ThreadBucket] = [.needsYou, .running, .settled]
    private let query: String
    private let project: String?
    private var groups: [ThreadBucket: [ThreadCard]] = [:]

    public init(query: String, project: String?) {
        self.query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        self.project = project
    }

    public var isEmpty: Bool { groups.isEmpty }

    public mutating func add(_ card: ThreadCard, override: ThreadBucket? = nil) {
        if let project, project != card.project { return }
        if !query.isEmpty && ![card.title, card.project ?? "", card.agent, card.stateWords]
            .contains(where: { $0.localizedStandardContains(query) }) { return }
        let bucket = override ?? (card.status == .waiting ? .waiting : card.status.group.bucket)
        groups[bucket, default: []].append(card)
    }

    public func rows(_ bucket: ThreadBucket) -> [ThreadCard] {
        let rows = groups[bucket] ?? []
        return bucket == .running ? rows + (groups[.waiting] ?? []) : rows
    }
}

public enum ThreadReceipt {
    public static func words(_ receipt: String?, agent: String, answer: Bool = false) -> String? {
        let item = answer ? "answer" : "message"
        return switch receipt {
        case "sent": agent.isEmpty ? "Sent to your Mac" : "Sent to \(agent)"
        case "received": "\(agent) has your \(item)"
        case "used": "\(agent) used your \(item)"
        case "held": "Message on hold"
        case "failed": "\(agent) couldn't finish"
        case "stopped": "Stopped"
        default: nil
        }
    }
}
