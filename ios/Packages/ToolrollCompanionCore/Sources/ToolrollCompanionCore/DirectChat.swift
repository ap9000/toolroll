import CryptoKit
import Foundation

public struct DirectCard: Codable, Equatable, Sendable {
    public let receipt: String?
    public let message: String?
    public let agent: String?
    public let reply: Bool
    public let queued: Bool?
    public let held: Bool?
    public let stamp: String?
    public let threadId: String?

    public var awaitingReceipt: Bool {
        reply && threadId != nil && (receipt == nil || receipt == "sent" || receipt == "received" || receipt == "held")
    }

    public var queueState: String? {
        if held == true { return "Held" }
        if queued == true { return "Waiting" }
        return nil
    }
}

public struct DirectChatSummary: Decodable, Identifiable, Sendable {
    public let id: String
    public let agent: String
    public let title: String
    public let project: String
    public let changed: Int
    public let readOnly: Bool
    public let live: ThreadLive?

    public init(id: String, agent: String, title: String, project: String, changed: Int = 0, readOnly: Bool = false, live: ThreadLive? = nil) {
        self.id = id
        self.agent = agent
        self.title = title
        self.project = project
        self.changed = changed
        self.readOnly = readOnly
        self.live = live
    }
}

public struct DirectTurn: Decodable, Sendable, Identifiable {
    public let id: Int
    public let agent: String?
    public let origin: String?
    public let receipt: String?
    public let prompt: String
    public let reply: String
    public let problem: String?
    public let retryable: Bool?
    public let status: String
    public let truncated: Bool

    public init(
        id: Int,
        agent: String? = nil,
        origin: String? = nil,
        receipt: String? = nil,
        prompt: String,
        reply: String,
        problem: String? = nil,
        retryable: Bool? = nil,
        status: String = "completed",
        truncated: Bool = false
    ) {
        self.id = id
        self.agent = agent
        self.origin = origin
        self.receipt = receipt
        self.prompt = prompt
        self.reply = reply
        self.problem = problem
        self.retryable = retryable
        self.status = status
        self.truncated = truncated
    }

    // Older Macs used the problem field for a normal stop. A spending limit is still a problem.
    public var stoppedByUser: Bool {
        (receipt == "stopped" || status == "stopped") && (problem == nil || problem == "Stopped")
    }
}

public struct DirectSnapshot: Decodable, Sendable {
    public let chat: DirectChatSummary
    public let version: String
    public let running: Bool
    public let stopping: Bool
    public let activity: String?
    public let waitingOrigin: String?
    public let waiting: String?
    public let held: Bool
    public let holdReason: String?
    public let earlier: Bool
    public let turns: [DirectTurn]

    public init(
        chat: DirectChatSummary,
        version: String,
        running: Bool = false,
        stopping: Bool = false,
        activity: String? = nil,
        waitingOrigin: String? = nil,
        waiting: String? = nil,
        held: Bool = false,
        holdReason: String? = nil,
        earlier: Bool = false,
        turns: [DirectTurn]
    ) {
        self.chat = chat
        self.version = version
        self.running = running
        self.stopping = stopping
        self.activity = activity
        self.waitingOrigin = waitingOrigin
        self.waiting = waiting
        self.held = held
        self.holdReason = holdReason
        self.earlier = earlier
        self.turns = turns
    }
}

public enum DirectRead: Decodable, Sendable {
    case unchanged
    case changed(DirectSnapshot)

    private enum Keys: CodingKey { case unchanged }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        if try c.decodeIfPresent(Bool.self, forKey: .unchanged) == true {
            self = .unchanged
        } else {
            self = .changed(try DirectSnapshot(from: decoder))
        }
    }
}

public struct DirectDiff: Decodable, Sendable {
    public let files: [ResultDiffFileBody]
    public let truncated: Bool
}

public enum DirectChat {
    public static let liveFeature = "threads.live.v1"
    public static let feature = "chat.direct.v1"

    /// Tracks whether the displayed Direct Chat snapshot came from an authoritative Mac read for the current active
    /// session. Cached snapshots render immediately while keeping drafts editable, whereas Send, Retry, and Stop stay
    /// disabled until an authoritative read confirms the conversation's live state (including any held follow-up).
    public struct Authority: Equatable, Sendable {
        public private(set) var isAuthoritative = false
        public private(set) var confirmedVersion: String?

        public init() {}

        /// Marks the displayed snapshot as cached/unverified (drafts remain editable; actions stay disabled).
        public mutating func showCached() {
            isAuthoritative = false
            confirmedVersion = nil
        }

        /// Version token to send on `chat.direct.read`: `nil` while unverified so the Mac returns a full authoritative
        /// snapshot instead of `.unchanged`.
        public func readVersion(pushed: Bool) -> String? {
            guard pushed, isAuthoritative, let confirmedVersion, !confirmedVersion.isEmpty else { return nil }
            return confirmedVersion
        }

        /// Records an authoritative `.changed(snapshot)` read from the Mac.
        public mutating func confirm(_ snapshot: DirectSnapshot, allowEmptyVersion: Bool = false) {
            guard allowEmptyVersion || !snapshot.version.isEmpty else {
                isAuthoritative = false
                confirmedVersion = nil
                return
            }
            isAuthoritative = true
            confirmedVersion = snapshot.version.isEmpty ? nil : snapshot.version
        }

        /// Invalidates authority (disconnect, background, read failure, or access change) while keeping cached UI visible.
        public mutating func invalidate() {
            isAuthoritative = false
        }

        /// True only when Send, Retry, and Stop may act on this conversation.
        public func canAct(connected: Bool, busy: Bool, readError: String?, readOnly: Bool) -> Bool {
            connected && isAuthoritative && !busy && readError == nil && !readOnly
        }
    }

    /// A navigation choice supersedes any start still waiting for the Mac.
    public struct Selection {
        public init() {}
        public private(set) var generation = 0
        public var id: String? { didSet { generation += 1 } }

        public mutating func openLead() { id = nil }

        public mutating func started(_ chat: String, at ticket: Int) {
            if id == nil, ticket == generation { id = chat }
        }
    }

    /// A saved card can be started once. Recover its device-scoped receipt even after an app restart.
    public static func cardKey(_ id: Int, stamp: String) -> String {
        let digest = SHA256.hash(data: Data("chat.direct.start/\(id)/\(stamp)".utf8))
        return digest.withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)).uuidString.lowercased() }
    }

    @MainActor
    public static func follow(pushed: Bool = false, visible: () -> Bool, read: (String?) async throws -> DirectRead,
                              update: (DirectSnapshot) -> Void,
                              wait: () async throws -> Void = { try await Task.sleep(for: .seconds(1)) }) async throws {
        var current: DirectSnapshot?
        var dropped = 0
        while visible(), !Task.isCancelled {
            let result: DirectRead
            do {
                result = try await read(current?.version)
                dropped = 0
            } catch {
                // A dropped connection mid-reply reconnects by itself. The Mac's own refusal is final.
                dropped += 1
                guard current?.running == true, !(error is CompanionRPCError), !(error is CancellationError), dropped < 10 else { throw error }
                try await wait()
                continue
            }
            guard visible(), !Task.isCancelled else { return }
            if case .changed(let next) = result {
                current = next
                update(next)
            }
            guard !pushed, current?.running == true else { return }
            try await wait()
        }
    }

    public static func url(_ id: String, consoleUrl: String?) -> URL? {
        guard id.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil,
              let base = CompanionHandoff.chatURL(consoleUrl: consoleUrl, thread: .lead) else { return nil }
        return base.deletingLastPathComponent().appending(path: "direct-chats").appending(path: id)
    }
}

private struct DirectList: Decodable { let chats: [DirectChatSummary] }
private struct DirectResult: Decodable { let threadId: String }
private struct DirectStart: Encodable { let card: Int; let stamp: String; let idempotencyKey: String }
private struct DirectSend: Encodable { let threadId: String; let message: String; let idempotencyKey: String }

public extension CompanionDataSource {
    func directList() async throws -> [DirectChatSummary] { throw Self.workUnsupported }
    func directRead(_ id: String, version: String?) async throws -> DirectRead { throw Self.workUnsupported }
    func directDiff(_ id: String) async throws -> DirectDiff { throw Self.workUnsupported }
    func directStart(card: Int, stamp: String, key: String) async throws -> String { throw Self.workUnsupported }
    func directSend(_ id: String, message: String, key: String) async throws -> String { throw Self.workUnsupported }
    func directStop(_ id: String) async throws { throw Self.workUnsupported }
}

extension LiveCompanionSource {
    public func directList() async throws -> [DirectChatSummary] {
        let reply: DirectList = try await client.call("chat.direct.list", params: [String: String]())
        return reply.chats
    }

    public func directRead(_ id: String, version: String?) async throws -> DirectRead {
        var params = ["threadId": id]
        params["version"] = version
        return try await client.call("chat.direct.read", params: params)
    }

    public func directDiff(_ id: String) async throws -> DirectDiff {
        try await client.call("chat.direct.diff", params: ["threadId": id])
    }

    public func directStart(card: Int, stamp: String, key: String) async throws -> String {
        let reply: DirectResult = try await client.call("chat.direct.start", params: DirectStart(card: card, stamp: stamp, idempotencyKey: key))
        return reply.threadId
    }

    public func directSend(_ id: String, message: String, key: String) async throws -> String {
        let reply: DirectResult = try await client.call("chat.direct.send", params: DirectSend(threadId: id, message: message, idempotencyKey: key))
        return reply.threadId
    }

    public func directStop(_ id: String) async throws {
        let _: DirectResult = try await client.call("chat.direct.stop", params: ["threadId": id])
    }
}
