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
        case .say(let id, _, _), .work(let id, _, _), .message(let id, _, _): id
        case .other: nil
        }
    }
}

public extension LiveLeadTurn {
    private var writing: String? {
        guard let work, work.now == nil, case .say(_, let words, _)? = work.parts.last else { return nil }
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

public struct LeadPendingMessage: Identifiable, Equatable, Sendable {
    public let id: String
    public let text: String
    public let serverMessageId: Int?

    public init(id: String, text: String, serverMessageId: Int? = nil) {
        self.id = id
        self.text = text
        self.serverMessageId = serverMessageId
    }
}

public struct LeadDeliveryStatus: Equatable, Sendable {
    public let shown: String
    public let spoken: String
    public let isProblem: Bool

    public init(shown: String, spoken: String, isProblem: Bool = false) {
        self.shown = shown
        self.spoken = spoken
        self.isProblem = isProblem
    }

    public static let sending = LeadDeliveryStatus(shown: "Sending…", spoken: "Sending", isProblem: false)

    public static func of(_ queued: LeadQueuedMessage?) -> LeadDeliveryStatus? {
        guard let queued else { return nil }
        switch queued.status {
        case "queued":
            let words = ChatReplyWords.waitingDeliveryWords(queued.detail)
            return LeadDeliveryStatus(shown: words, spoken: words, isProblem: false)
        case "failed":
            let words = ChatReplyWords.notSentDeliveryWords(queued.detail)
            return LeadDeliveryStatus(shown: words.shown, spoken: words.spoken, isProblem: true)
        case "uncertain":
            let raw = queued.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let words = raw.isEmpty ? "Couldn't confirm — check the conversation" : raw
            return LeadDeliveryStatus(shown: words, spoken: words, isProblem: true)
        case "cancelled":
            let raw = queued.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return raw.isEmpty ? nil : LeadDeliveryStatus(shown: raw, spoken: raw, isProblem: false)
        default:
            return nil
        }
    }
}

public struct LeadTranscriptLayout: Equatable, Sendable {
    public struct WaitingItem: Identifiable, Equatable, Sendable {
        public let id: String
        public let message: LeadMessage
        public let delivery: LeadDeliveryStatus
        public let isPending: Bool

        public init(id: String, message: LeadMessage, delivery: LeadDeliveryStatus, isPending: Bool) {
            self.id = id
            self.message = message
            self.delivery = delivery
            self.isPending = isPending
        }
    }

    public let beforeLive: [LeadMessage]
    public let visibleSending: LeadMessage?
    public let afterLive: [WaitingItem]
    public let deliveryByMessageId: [Int: LeadDeliveryStatus]
    public let joinedIDs: Set<Int>
    public let savedKeys: [Int: String]
    public let liveKey: String

    public static func joinedMessageIDs(messages: [LeadMessage], live: LiveLeadTurn? = nil) -> Set<Int> {
        var ids = Set<Int>()
        for message in messages {
            if let parts = message.work?.parts {
                ids.formUnion(ChatReplyWords.joinedMessageIDs(in: parts))
            }
        }
        if let parts = live?.work?.parts {
            ids.formUnion(ChatReplyWords.joinedMessageIDs(in: parts))
        }
        return ids
    }

    public static func build(
        messages: [LeadMessage],
        queued: [LeadQueuedMessage],
        live: LiveLeadTurn?,
        isWorking: Bool,
        sending: LeadMessage?,
        pendingWaiting: [LeadPendingMessage] = []
    ) -> LeadTranscriptLayout {
        let joinedIDs = joinedMessageIDs(messages: messages, live: live)
        let messageById = Dictionary(uniqueKeysWithValues: messages.map { ($0.id, $0) })
        let allIDs = Set(messages.map(\.id))
        var deliveryByMessageId: [Int: LeadDeliveryStatus] = [:]
        for item in queued {
            if let status = LeadDeliveryStatus.of(item) {
                deliveryByMessageId[item.id] = status
            }
        }

        let waitingQueued = queued.filter { $0.status == "queued" && !joinedIDs.contains($0.id) }
        let waitingIDs = Set(waitingQueued.map(\.id))

        let beforeLive = messages.filter { message in
            if message.isOperator && joinedIDs.contains(message.id) { return false }
            if isWorking && message.isOperator && waitingIDs.contains(message.id) { return false }
            return true
        }

        let visibleSending: LeadMessage? = sending.flatMap { candidate in
            guard !joinedIDs.contains(candidate.id), !allIDs.contains(candidate.id) else { return nil }
            return candidate
        }

        var unmatchedLiveJoined: [String] = (live?.work?.parts ?? []).compactMap { part in
            guard case .message(_, let messageId, let text) = part, !allIDs.contains(messageId) else { return nil }
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        var unmatchedQueuedTexts: [String] = waitingQueued.map {
            $0.text.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        var afterLive: [WaitingItem] = []
        if isWorking {
            for item in waitingQueued {
                let message = messageById[item.id] ?? LeadMessage(id: item.id, role: "operator", text: item.text)
                let delivery = LeadDeliveryStatus.of(item)
                    ?? LeadDeliveryStatus(shown: ChatReplyWords.waitingDeliveryWords(nil), spoken: ChatReplyWords.waitingDeliveryWords(nil))
                afterLive.append(WaitingItem(id: "queued:\(item.id)", message: message, delivery: delivery, isPending: false))
            }
        }

        for pending in pendingWaiting {
            if let serverId = pending.serverMessageId, joinedIDs.contains(serverId) || allIDs.contains(serverId) || waitingIDs.contains(serverId) {
                continue
            }
            let trimmed = pending.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if let idx = unmatchedQueuedTexts.firstIndex(of: trimmed) {
                unmatchedQueuedTexts.remove(at: idx)
                continue
            }
            if let idx = unmatchedLiveJoined.firstIndex(of: trimmed) {
                unmatchedLiveJoined.remove(at: idx)
                continue
            }
            let message = LeadMessage(id: -1, role: "operator", text: pending.text)
            afterLive.append(WaitingItem(id: "pending:\(pending.id)", message: message, delivery: .sending, isPending: true))
        }

        return LeadTranscriptLayout(
            beforeLive: beforeLive,
            visibleSending: visibleSending,
            afterLive: afterLive,
            deliveryByMessageId: deliveryByMessageId,
            joinedIDs: joinedIDs,
            savedKeys: LeadAnswerKey.saved(beforeLive),
            liveKey: LeadAnswerKey.live(after: beforeLive + (visibleSending.map { [$0] } ?? []))
        )
    }
}

public struct LeadScrollFollow: Equatable, Sendable {
    public static let offScreenThreshold: Double = 24
    public private(set) var following = true
    public private(set) var endOffScreen = false
    public private(set) var newReply = false
    private var last: (top: Double, end: Double)?

    public init() {}

    public var showsJumpButton: Bool { !following && endOffScreen }

    public static func == (a: Self, b: Self) -> Bool {
        a.following == b.following
            && a.endOffScreen == b.endOffScreen
            && a.newReply == b.newReply
            && a.last?.top == b.last?.top
            && a.last?.end == b.last?.end
    }

    public mutating func observe(top: Double, height: Double, viewport: Double) -> Bool {
        let end = max(0, height - viewport)
        defer {
            last = (top, end)
            endOffScreen = !following && (end - top) > Self.offScreenThreshold
        }
        if let last, top < min(last.top, last.end) - 1, top < end - 2 {
            following = false
        } else if top >= end - 2 {
            following = true
            newReply = false
        }
        return following && top < end - 1 && (end != last?.end || top != last?.top)
    }

    public mutating func noteReplyUpdate() {
        if !following { newReply = true }
    }

    public mutating func noteUserSend() -> Bool {
        guard following || !endOffScreen else { return false }
        resume()
        return true
    }

    public mutating func resume() {
        following = true
        newReply = false
        endOffScreen = false
    }
}

public enum LeadWorkTime {
    public static func words(milliseconds: Double) -> String {
        let seconds = milliseconds.isFinite ? Int(min(max(0, milliseconds / 1000), 1_000_000_000)) : 0
        return seconds < 60 ? "\(seconds)s" : "\(seconds / 60)m \(seconds % 60)s"
    }
}

public struct DirectChatViewport: Equatable, Sendable {
    public let atEnd: Bool
    private let height: Double
    private let viewport: Double

    public init(top: Double, height: Double, viewport: Double) {
        self.height = height.rounded()
        self.viewport = viewport.rounded()
        atEnd = height - top - viewport <= 2
    }

    public func followsGrowth(from previous: Self?, scrolling: Bool) -> Bool {
        guard let previous, previous.atEnd, !atEnd, !scrolling, previous.viewport > 0 else { return false }
        return previous.viewport == viewport && height > previous.height
    }
}
