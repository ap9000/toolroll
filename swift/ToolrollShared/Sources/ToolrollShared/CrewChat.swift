import Foundation

public struct CrewCall: Encodable, Sendable, Equatable {
    public let method: String
    public var params: Fields
    public struct Fields: Encodable, Sendable, Equatable {
        public var leadId: String?
        public var crewCursor, crewBefore, jobCursor, board, sweep, cursor, sweepCursor, thread, limit, replyTo, post, run, card: Int?
        public var enabled: Bool?
        public var kind, body, path, task, note, answer, toLane, idempotencyKey: String?
        public init() {}
    }

    public init(_ action: String, board: Int? = nil, write: Bool = false) {
        method = action == "feed" ? "lead.crew.read" : action == "again" ? "crew.note.again" : action == "answer" ? "crew.answer.change" : "crew.board." + action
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
    public var enabled, stopping, more, finished: Bool?
    public var said, sendBack: String?
    public init() {}
}

public extension LeadSetup {
    /// The card that turns crew chat on shows why, what changes and the cost. The rest is one tap away.
    static func terms(_ lines: [String], title: String, setup: LeadSetup?) -> (shown: [String], more: [String]) {
        guard setup?.communication == "crew", title.hasPrefix("Turn on crew chat"), lines.count > 3 else { return (lines, []) }
        return (Array(lines.prefix(3)), Array(lines.dropFirst(3)))
    }
}

public enum CrewSample {
    public static let redraw = LeadMessageCrew(board: 7, job: "List redraw")
    public static let emptyStates = LeadMessageCrew(board: 8, job: "Empty states")

    #if DEBUG
    public static var selected: String? {
        let input = ProcessInfo.processInfo.arguments
        guard let index = input.firstIndex(of: "--debug-state"), input.indices.contains(index + 1) else { return nil }
        let state = input[index + 1]
        return state.hasPrefix("crew") ? state : nil
    }

    public static let card = 159
    public static func inChat(_ state: String) -> Bool { state == "crew-card" || state == "crew-line" || state == "crew-answers" }
    /// What the Lead did by itself: it turned the chat on, told, asked and stopped agents.
    public static let changes: [(id: Int, said: String, crew: LeadCrewChange, sent: LeadSent?)] = [
        (160, "Turned on crew chat for 3 agents.", LeadCrewChange(board: 7, on: true), nil),
        (161, "Redirected Codex.", LeadCrewChange(board: 7, task: "ios"),
         sent("told", "Codex", "codex", "ios", "Keep the row heights by message ID. Don’t touch the session code, Claude has it.", "Read", readAt: "2026-12-29T16:59:00.000Z")),
        (162, "Asked.", LeadCrewChange(board: 7, task: "review"),
         sent("asked", "Gemini", "gemini", "review", "How long until the small phones are checked?", "Not read", alert: true, again: true)),
        (163, "Stopped Claude.", LeadCrewChange(board: 7, task: "safety", stopped: true), sent("stopped", "Claude", "claude", "safety", "", "Stopped"))]
    /// Questions the Lead answered: one the agent read, one the person changed, and one changed after the agent had finished.
    public static func answers(running: String, review: String) -> [LeadAnswered] {
        [.init(card: 164, sent: answer("Codex", "codex", running, "Every list uses the shared row heights.", "Read",
                                       .init(asked: "Should the thread list keep its own row heights?", from: "The approved plan", change: true))),
         .init(card: 165, sent: answer("Gemini", "gemini", running, "Check the smallest iPhone first.", "Sent",
                                       .init(asked: "Which phone size should I check first?", from: "An earlier decision", was: "Check the standard size first."))),
         .init(card: 166, sent: answer("Claude", "claude", review, "Keep the session for a week.", "Not sent",
                                       .init(asked: "How long should a session stay open?", from: "This project's instructions", was: "Keep the session for a day.",
                                             sendBack: "New answer to your question \"session\": Keep the session for a week.")))]
    }
    /// The same card once the person's words took the answer's place.
    public static func changed(_ old: LeadSent, to words: String) -> LeadSent {
        answer(old.name, old.provider, old.task, words, "Sent", .init(asked: old.answer?.asked ?? "", from: old.answer?.from ?? "", was: old.text))
    }
    private static func answer(_ name: String, _ provider: String, _ task: String, _ text: String, _ status: String, _ answer: LeadSentAnswer) -> LeadSent {
        LeadSent(act: "told", name: name, provider: provider, task: task, text: text, status: status, by: "Lead", answer: answer)
    }
    private static func sent(_ act: String, _ name: String, _ provider: String, _ task: String, _ text: String, _ status: String,
                             alert: Bool? = nil, readAt: String? = nil, again: Bool? = nil) -> LeadSent {
        LeadSent(act: act, name: name, provider: provider, task: task, text: text, status: status, alert: alert, by: "Lead", readAt: readAt, again: again)
    }
    public static let asked = "2026-12-29T16:58:00.000Z"
    public static let answered = "2026-12-29T16:59:00.000Z"
    public static let question = "The message list jumps when a reply arrives. Get Codex to fix it, with Gemini and Claude checking."
    public static let answer = "Codex and Claude both need ios/ThreadList.swift, so they should agree before they edit."
    public static let title = "Turn on crew chat for List redraw?"
    public static let reason = "Two agents edit the same file."
    public static let lines = [reason, "They share one chat, and you can read all of it.", "Estimated cost $2.40",
                               "Tasks ios, review, safety", "Work and approvals stay the same.", "Shared files", "Preset, separate · $1.90"]
    public static let setup = LeadSetup(planning: "preset", communication: "crew", reason: reason, signals: ["shared-files"], estimateMicrousd: 2_400_000)
    #endif
}
