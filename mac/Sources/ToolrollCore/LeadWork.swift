import Foundation
import ToolrollShared

public typealias LeadWork = ToolrollShared.LeadWork
public typealias LeadWorkPart = ToolrollShared.LeadWorkPart
public typealias LeadWorkCall = ToolrollShared.LeadWorkCall

public struct LeadWorkNow: Sendable, Equatable {
    public let parts: [LeadWorkPart]
    public let now: String?

    public init(parts: [LeadWorkPart], now: String?) {
        self.parts = parts
        self.now = now
    }
}

extension LeadWork {
    var readable: LeadWork? {
        guard v == 1 else { return nil }
        return LeadWork(v: v, ms: ms, parts: parts.filter { $0.partId != nil }, fold: fold == "" ? nil : fold)
    }

    static func live(_ value: Any?) -> LeadWorkNow? {
        guard var body = value as? [String: Any] else { return nil }
        body["ms"] = 0
        guard let data = try? JSONSerialization.data(withJSONObject: body),
              let work = (try? JSONDecoder().decode(LeadWork.self, from: data))?.readable else { return nil }
        return LeadWorkNow(parts: work.parts, now: body["now"] as? String)
    }
}

public extension LeadWorkPart {
    var partId: String? {
        switch self {
        case .say(let id, _), .work(let id, _, _), .message(let id, _, _): id
        case .other: nil
        }
    }
}

public extension LiveLeadTurn {
    private var writing: String? {
        guard let work, work.now == nil, case .say(_, let words)? = work.parts.last else { return nil }
        return words.isEmpty ? text : words
    }

    var settledParts: [LeadWorkPart] {
        guard let work else { return [] }
        return writing == nil ? work.parts : Array(work.parts.dropLast())
    }

    var answerWords: String { done && !ok ? "" : writing ?? "" }

    var liveLabel: String? { done ? nil : work?.now ?? "Writing" }

    func keepingWords(of previous: LiveLeadTurn?) -> LiveLeadTurn {
        guard done, ok, answerWords.isEmpty, let previous, previous.turnId == turnId, let before = previous.work else { return self }
        return LiveLeadTurn(room: room, turnId: turnId, stepStartedAt: stepStartedAt, startedAt: startedAt, status: status,
                            text: previous.text, tools: tools, work: LeadWorkNow(parts: before.parts, now: nil), done: done, ok: ok)
    }
}

public enum LeadAnswerKey {
    public static func saved(_ messages: [LeadMessage]) -> [Int: String] { walk(messages).keys }

    public static func live(after messages: [LeadMessage]) -> String {
        walk(messages).waiting.map { "after:\($0)" } ?? "live"
    }

    private static func walk(_ messages: [LeadMessage]) -> (keys: [Int: String], waiting: Int?) {
        var keys: [Int: String] = [:]
        var question: Int?
        for message in messages {
            if message.isOperator {
                question = message.id
            } else if message.automatic != true, let asked = question {
                keys[message.id] = "after:\(asked)"
                question = nil
            } else {
                keys[message.id] = "message:\(message.id)"
            }
        }
        return (keys, question)
    }
}

public struct LeadScrollFollow: Equatable, Sendable {
    public private(set) var following = true
    private var last: (top: Double, end: Double)?

    public init() {}

    public static func == (a: Self, b: Self) -> Bool {
        a.following == b.following && a.last?.top == b.last?.top && a.last?.end == b.last?.end
    }

    public mutating func observe(top: Double, height: Double, viewport: Double) -> Bool {
        let end = max(0, height - viewport)
        defer { last = (top, end) }
        if let last, top < last.top - 1, top < end - 2 {
            following = false
        } else if top >= end - 2 {
            following = true
        }
        return following && top < end - 1 && (end != last?.end || top != last?.top)
    }

    public mutating func resume() { following = true }
}

public enum LeadWorkTime {
    public static func words(milliseconds: Double) -> String {
        let seconds = milliseconds.isFinite ? Int(min(max(0, milliseconds / 1000), 1_000_000_000)) : 0
        return seconds < 60 ? "\(seconds)s" : "\(seconds / 60)m \(seconds % 60)s"
    }
}
