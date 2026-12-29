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
    public let status: ThreadStatus
    public let summary: String

    public var isUnread: Bool { seen == false && status.group != .busy }

    /// Whose face it wears: the agent on the work or, before one has started, the lead that brings it to you.
    public var face: String { Self.face(agent: agent, status: status) }

    public static func face(agent: String?, status: ThreadStatus) -> String {
        let known = agent.flatMap { $0 == "Agent" ? nil : $0 }
        return known ?? (status == .asking ? "Lead" : "Agent")
    }
    public let activity: String?
    public let signal: Date?
    public let steps: [ThreadStep]
    public let retryAt: Date?

    public init(_ chat: DirectChatSummary, turboPending: Bool = false, host: String? = nil) {
        retryAt = nil
        seen = chat.seen
        id = .direct(chat.id)
        project = chat.project.isEmpty ? nil : chat.project
        self.host = host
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
        case "gemini": "Gemini"
        case "openrouter": "OpenRouter"
        case "pi": "Pi"
        case "lead": "Lead"
        default: nil
        }
    }

    public init(_ row: WorkRow, tile: LiveFleetTile?, host: String? = nil) {
        seen = row.isUnread || row.seen == true ? row.seen : nil
        id = .task(row.id)
        if row.kind == .running, let tile, tile.isActive { runId = tile.runId }
        title = row.title
        project = row.project
        age = RepoPill.compactAge(row.age)
        self.host = host
        let kind = row.kind
        let afterBuild = ["Checking", "Reviewing"].contains(kind.word(for: row))
        agent = row.threadAgent ?? Self.agentName(tile?.provider) ?? "Agent"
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
            let word = kind == .queued && row.waitsFor == nil ? "Hasn’t started" : tile?.isPaused == true && kind == .running ? "Paused" : kind.word(for: row)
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
