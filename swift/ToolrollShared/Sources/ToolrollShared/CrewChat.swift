import Foundation

public struct CrewCall: Encodable, Sendable, Equatable {
    public let method: String
    public var params: Fields
    public struct Fields: Encodable, Sendable, Equatable {
        public var leadId: String?
        public var crewCursor, crewBefore, jobCursor, board, sweep, cursor, sweepCursor, thread, limit, replyTo, post, run: Int?
        public var enabled: Bool?
        public var kind, body, path, task, note, toLane, idempotencyKey: String?
        public init() {}
    }

    public init(_ action: String, board: Int? = nil, write: Bool = false) {
        method = action == "feed" ? "lead.crew.read" : "crew.board." + action
        params = Fields()
        params.board = board
        if write { params.idempotencyKey = UUID().uuidString.lowercased() }
    }
}

public struct CrewJob: Codable, Sendable, Identifiable, Equatable {
    public struct Member: Codable, Sendable, Equatable {
        public let task: String
        public let provider: String?
        public init(_ task: String, _ provider: String?) { self.task = task; self.provider = provider }
    }
    public let board: Int?
    public let sweep: Int?
    public let title: String?
    public let enabled: Bool?
    public let finished: Bool?
    public let members: [Member]?
    public var id: String { board.map { "job-\($0)" } ?? "sweep-\(sweep ?? 0)" }
    public var name: String { title ?? "Job \(board ?? sweep ?? 0)" }
    public init(board: Int, title: String, enabled: Bool, finished: Bool, members: [Member]) {
        self.board = board
        sweep = nil
        self.title = title
        self.enabled = enabled
        self.finished = finished
        self.members = members
    }
}

public struct CrewResult: Codable, Sendable {
    public var crew: LeadCrew?
    public var jobs, available: [CrewJob]?
    public var posts: [LeadCrewPost]?
    public var next, nextSweep, id, board, run: Int?
    public var enabled, stopping, more: Bool?
    public var said: String?
    public init() {}
}

public extension LeadSetup {
    /// The card that turns crew chat on shows why, what changes and the cost. The rest is one tap away.
    static func terms(_ lines: [String], title: String, setup: LeadSetup?) -> (shown: [String], more: [String]) {
        guard setup?.communication == "crew", title.hasPrefix("Turn on crew chat"), lines.count > 3 else { return (lines, []) }
        return (Array(lines.prefix(3)), Array(lines.dropFirst(3)))
    }
}

#if DEBUG
public enum CrewSample {
    public static let card = 159
    public static let asked = "2026-12-29T16:58:00.000Z"
    public static let answered = "2026-12-29T16:59:00.000Z"
    public static let question = "The message list jumps when a reply arrives. Get Codex to fix it, with Gemini and Claude checking."
    public static let answer = "Codex and Claude both need ios/ThreadList.swift, so they should agree before they edit."
    public static let title = "Turn on crew chat for List redraw?"
    public static let reason = "Two agents edit the same file."
    public static let lines = [reason, "They share one chat, and you can read all of it.", "Estimated cost $2.40",
                               "Tasks ios, review, safety", "Work and approvals stay the same.", "Shared files", "Preset, separate · $1.90"]
    public static let setup = LeadSetup(planning: "preset", communication: "crew", reason: reason, signals: ["shared-files"], estimateMicrousd: 2_400_000)
}
#endif
