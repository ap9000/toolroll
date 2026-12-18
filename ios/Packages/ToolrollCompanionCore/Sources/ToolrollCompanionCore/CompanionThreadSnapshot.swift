import CryptoKit
import Foundation

/// Lightweight on-disk snapshot of recent thread lists and message tails for ~0 ms cold open before the relay connects.
///
/// Security invariants:
/// - Stores ONLY display metadata (thread ids, titles, agent/project names, status labels) and bounded, secret-redacted
///   message text tails. Never stores tokens, pairing keys, credentials, auth headers, attachment bytes, or approval acts.
/// - Kept strictly inside the app's own Application Support container (excluded from backups, `.completeFileProtection`).
/// - Keyed and verified per `(machineId, deviceId)` pairing; deleted atomically via `CompanionPairingTombstones` on
///   sign-out / unpair / terminal refusal so an in-flight write can never recreate cleared data.
public struct CompanionThreadSnapshot: Codable, Equatable, Sendable {
    public static let version = 1
    public static let maxDirectThreads = 40
    public static let maxLeadTails = 6
    public static let maxDirectTails = 12
    public static let maxMessagesPerTail = 30
    public static let maxTitleCharacters = 200
    public static let maxTextCharacters = 2_000

    public struct DirectThreadEntry: Codable, Equatable, Sendable, Identifiable {
        public let id: String
        public let title: String
        public let agent: String
        public let project: String
        public let changed: Int
        public let readOnly: Bool
        public let state: String?
        public let activity: String?
        public let problem: String?

        public init(
            id: String,
            title: String,
            agent: String,
            project: String,
            changed: Int = 0,
            readOnly: Bool = false,
            state: String? = nil,
            activity: String? = nil,
            problem: String? = nil
        ) {
            self.id = id
            self.title = title
            self.agent = agent
            self.project = project
            self.changed = changed
            self.readOnly = readOnly
            self.state = state
            self.activity = activity
            self.problem = problem
        }

        public init(sanitizing summary: DirectChatSummary) {
            id = summary.id
            title = CompanionThreadSnapshot.sanitizeText(summary.title, limit: CompanionThreadSnapshot.maxTitleCharacters).text
            agent = CompanionThreadSnapshot.sanitizeText(summary.agent, limit: 80).text
            project = CompanionThreadSnapshot.sanitizeText(summary.project, limit: 120).text
            changed = summary.changed
            readOnly = summary.readOnly
            state = summary.live?.state
            activity = summary.live?.activity.map { CompanionThreadSnapshot.sanitizeText($0, limit: 160).text }
            problem = summary.live?.problem.map { CompanionThreadSnapshot.sanitizeText($0, limit: 160).text }
        }

        public var summary: DirectChatSummary {
            let live: ThreadLive? = state.map {
                ThreadLive(state: $0, activity: activity, problem: problem)
            }
            return DirectChatSummary(
                id: id,
                agent: agent,
                title: title,
                project: project,
                changed: changed,
                readOnly: readOnly,
                live: live
            )
        }
    }

    public struct MessageTail: Codable, Equatable, Sendable, Identifiable {
        public let id: Int
        public let role: ChatRole
        public let text: String
        public let createdAt: String
        public let truncated: Bool

        public init(id: Int, role: ChatRole, text: String, createdAt: String, truncated: Bool = false) {
            self.id = id
            self.role = role
            self.text = text
            self.createdAt = createdAt
            self.truncated = truncated
        }
    }

    public struct LeadThreadTail: Codable, Equatable, Sendable {
        public let threadKey: String
        public let title: String
        public let leadName: String
        public let savedAt: Date
        public let earlier: Bool
        public let messages: [MessageTail]

        public init(threadKey: String, title: String, leadName: String, savedAt: Date, earlier: Bool, messages: [MessageTail]) {
            self.threadKey = threadKey
            self.title = title
            self.leadName = leadName
            self.savedAt = savedAt
            self.earlier = earlier
            self.messages = messages
        }
    }

    public struct DirectTurnTail: Codable, Equatable, Sendable, Identifiable {
        public let id: Int
        public let agent: String?
        public let origin: String?
        public let receipt: String?
        public let prompt: String
        public let reply: String
        public let status: String
        public let truncated: Bool

        public init(
            id: Int,
            agent: String? = nil,
            origin: String? = nil,
            receipt: String? = nil,
            prompt: String,
            reply: String,
            status: String = "completed",
            truncated: Bool = false
        ) {
            self.id = id
            self.agent = agent
            self.origin = origin
            self.receipt = receipt
            self.prompt = prompt
            self.reply = reply
            self.status = status
            self.truncated = truncated
        }
    }

    public struct DirectThreadTail: Codable, Equatable, Sendable {
        public let id: String
        public let title: String
        public let agent: String
        public let project: String
        public let readOnly: Bool
        public let savedAt: Date
        public let earlier: Bool
        public let turns: [DirectTurnTail]

        public init(
            id: String,
            title: String,
            agent: String,
            project: String,
            readOnly: Bool,
            savedAt: Date,
            earlier: Bool,
            turns: [DirectTurnTail]
        ) {
            self.id = id
            self.title = title
            self.agent = agent
            self.project = project
            self.readOnly = readOnly
            self.savedAt = savedAt
            self.earlier = earlier
            self.turns = turns
        }
    }

    public var v: Int
    public var machineId: String
    public var deviceId: String
    public var savedAt: Date
    public var directThreads: [DirectThreadEntry]
    public var leadTails: [String: LeadThreadTail]
    public var directTails: [String: DirectThreadTail]

    public init(
        machineId: String,
        deviceId: String,
        savedAt: Date = Date(timeIntervalSince1970: 0),
        directThreads: [DirectThreadEntry] = [],
        leadTails: [String: LeadThreadTail] = [:],
        directTails: [String: DirectThreadTail] = [:]
    ) {
        self.v = Self.version
        self.machineId = machineId
        self.deviceId = deviceId
        self.savedAt = savedAt
        self.directThreads = directThreads
        self.leadTails = leadTails
        self.directTails = directTails
    }

    // MARK: - Sanitization

    private static let bearerRegex = try! NSRegularExpression(pattern: #"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{16,}"#)

    /// Redacts any secret/token shape and bounds length before persisting text into the snapshot cache.
    public static func sanitizeText(_ text: String, limit: Int = maxTextCharacters) -> (text: String, clipped: Bool) {
        if CompanionSecretRedactor.containsSecret(text) {
            return (CompanionSecretRedactor.mask, false)
        }
        let range = NSRange(text.startIndex..., in: text)
        if bearerRegex.firstMatch(in: text, range: range) != nil {
            return (CompanionSecretRedactor.mask, false)
        }
        if text.count > limit, limit > 1 {
            return (String(text.prefix(limit - 1)) + "…", true)
        }
        return (text, false)
    }

    // MARK: - Updates

    public mutating func updateDirectThreads(_ list: [DirectChatSummary], at now: Date) {
        directThreads = list.prefix(Self.maxDirectThreads).map(DirectThreadEntry.init(sanitizing:))
        savedAt = now
    }

    public mutating func updateLeadTail(from chat: PhoneChat, for threadKey: String, title: String, at now: Date) {
        let kept = chat.messages.suffix(Self.maxMessagesPerTail)
        let tails: [MessageTail] = kept.map { message in
            let sanitized = Self.sanitizeText(message.text, limit: Self.maxTextCharacters)
            return MessageTail(
                id: message.id,
                role: message.role,
                text: sanitized.text,
                createdAt: message.createdAt,
                truncated: message.truncated || sanitized.clipped
            )
        }
        let cleanTitle = Self.sanitizeText(title, limit: Self.maxTitleCharacters).text
        let cleanLead = Self.sanitizeText(chat.leadName, limit: 80).text
        leadTails[threadKey] = LeadThreadTail(
            threadKey: threadKey,
            title: cleanTitle,
            leadName: cleanLead,
            savedAt: now,
            earlier: chat.earlier || chat.messages.count > kept.count,
            messages: tails
        )
        savedAt = now
        if leadTails.count > Self.maxLeadTails {
            let keep = Set(leadTails.sorted { $0.value.savedAt > $1.value.savedAt }.prefix(Self.maxLeadTails).map(\.key))
            leadTails = leadTails.filter { keep.contains($0.key) }
        }
    }

    public mutating func updateDirectTail(from snapshot: DirectSnapshot, at now: Date) {
        let kept = snapshot.turns.suffix(Self.maxMessagesPerTail)
        let turns: [DirectTurnTail] = kept.map { turn in
            let prompt = Self.sanitizeText(turn.prompt, limit: Self.maxTextCharacters)
            let reply = Self.sanitizeText(turn.reply, limit: Self.maxTextCharacters)
            return DirectTurnTail(
                id: turn.id,
                agent: turn.agent.map { Self.sanitizeText($0, limit: 80).text },
                origin: turn.origin.map { Self.sanitizeText($0, limit: 80).text },
                receipt: turn.receipt,
                prompt: prompt.text,
                reply: reply.text,
                status: turn.status,
                truncated: turn.truncated || prompt.clipped || reply.clipped
            )
        }
        directTails[snapshot.chat.id] = DirectThreadTail(
            id: snapshot.chat.id,
            title: Self.sanitizeText(snapshot.chat.title, limit: Self.maxTitleCharacters).text,
            agent: Self.sanitizeText(snapshot.chat.agent, limit: 80).text,
            project: Self.sanitizeText(snapshot.chat.project, limit: 120).text,
            readOnly: snapshot.chat.readOnly,
            savedAt: now,
            earlier: snapshot.earlier || snapshot.turns.count > kept.count,
            turns: turns
        )
        savedAt = now
        if directTails.count > Self.maxDirectTails {
            let keep = Set(directTails.sorted { $0.value.savedAt > $1.value.savedAt }.prefix(Self.maxDirectTails).map(\.key))
            directTails = directTails.filter { keep.contains($0.key) }
        }
    }

    public mutating func forget(_ refusal: ChatAccessRefusal, threadKeys: Set<String>) {
        if refusal == .notApprover {
            directThreads = []
            leadTails = [:]
            directTails = [:]
            return
        }
        leadTails = leadTails.filter { !threadKeys.contains($0.key) }
    }

    public mutating func forgetDirect(id: String) {
        directThreads.removeAll { $0.id == id }
        directTails.removeValue(forKey: id)
    }

    // MARK: - Cold-open hydration

    public var hydratedDirectSummaries: [DirectChatSummary] {
        directThreads.map(\.summary)
    }

    public func hydratedLeadChat(for threadKey: String) -> (chat: PhoneChat, savedAt: Date)? {
        guard let tail = leadTails[threadKey] else { return nil }
        let thread = ChatThread(key: threadKey) ?? .lead
        let info: PhoneChatThreadInfo
        switch thread {
        case .lead: info = PhoneChatThreadInfo(kind: "lead", title: tail.title)
        case .project(let id): info = PhoneChatThreadInfo(kind: "project", project: id, title: tail.title)
        case .task(let id): info = PhoneChatThreadInfo(kind: "task", task: id, title: tail.title)
        case .past(let id): info = PhoneChatThreadInfo(kind: "past", title: tail.title, id: id)
        }
        let messages = tail.messages.map {
            PhoneChatMessage(id: $0.id, role: $0.role, text: $0.text, truncated: $0.truncated, createdAt: $0.createdAt)
        }
        let chat = PhoneChat(
            key: threadKey,
            thread: info,
            leadName: tail.leadName,
            canSend: !thread.isPast,
            busy: false,
            earlier: tail.earlier,
            messages: messages
        )
        return (chat, tail.savedAt)
    }

    /// Hydrates a cached Direct Chat tail for instant cold open. Uses empty `version` and `running: false` so the
    /// subsequent live fetch requests an authoritative full snapshot rather than returning `.unchanged`.
    public func hydratedDirectSnapshot(for id: String) -> (snapshot: DirectSnapshot, savedAt: Date)? {
        guard let tail = directTails[id] else { return nil }
        let summary = DirectChatSummary(
            id: tail.id,
            agent: tail.agent,
            title: tail.title,
            project: tail.project,
            changed: 0,
            readOnly: tail.readOnly,
            live: nil
        )
        let turns = tail.turns.map {
            DirectTurn(
                id: $0.id,
                agent: $0.agent,
                origin: $0.origin,
                receipt: $0.receipt,
                prompt: $0.prompt,
                reply: $0.reply,
                status: $0.status,
                truncated: $0.truncated
            )
        }
        let snapshot = DirectSnapshot(
            chat: summary,
            version: "",
            running: false,
            stopping: false,
            earlier: tail.earlier,
            turns: turns
        )
        return (snapshot, tail.savedAt)
    }
}

/// Persists one lightweight `CompanionThreadSnapshot` file per pairing inside the app's own Application Support container
/// with complete file protection and backup exclusion. Protected by `CompanionPairingTombstones` so deleted/signed-out
/// pairings can never have a snapshot recreated by an in-flight background save.
public struct CompanionThreadSnapshotStore: Sendable {
    public let directory: URL
    public let tombstones: CompanionPairingTombstones

    public init(directory: URL, tombstones: CompanionPairingTombstones = .shared) {
        self.directory = directory
        self.tombstones = tombstones
    }

    public static func standard() -> CompanionThreadSnapshotStore {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return CompanionThreadSnapshotStore(directory: base.appendingPathComponent("CompanionThreadSnapshot", isDirectory: true))
    }

    static func fileName(machineId: String, deviceId: String) -> String {
        let digest = SHA256.hash(data: Data("\(machineId)\u{0}\(deviceId)".utf8))
        return "threads-" + digest.prefix(12).map { String(format: "%02x", $0) }.joined() + ".json"
    }

    private func url(machineId: String, deviceId: String) -> URL {
        directory.appendingPathComponent(Self.fileName(machineId: machineId, deviceId: deviceId))
    }

    public func save(_ snapshot: CompanionThreadSnapshot) throws {
        guard !snapshot.machineId.isEmpty, !snapshot.deviceId.isEmpty else { return }
        let key = CompanionPairingTombstones.key(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
        try tombstones.ifLive(key) {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .millisecondsSince1970
            let data = try encoder.encode(snapshot)
            var target = url(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
            #if os(iOS)
            try data.write(to: target, options: [.atomic, .completeFileProtection])
            #else
            try data.write(to: target, options: [.atomic])
            #endif
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? target.setResourceValues(values)
        }
    }

    public func load(machineId: String, deviceId: String) -> CompanionThreadSnapshot? {
        guard !machineId.isEmpty, !deviceId.isEmpty else { return nil }
        guard let data = try? Data(contentsOf: url(machineId: machineId, deviceId: deviceId)) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        guard let snapshot = try? decoder.decode(CompanionThreadSnapshot.self, from: data),
              snapshot.v == CompanionThreadSnapshot.version,
              snapshot.machineId == machineId,
              snapshot.deviceId == deviceId
        else { return nil }
        return snapshot
    }

    public func delete(machineId: String, deviceId: String) {
        tombstones.bury(CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)) {
            try? FileManager.default.removeItem(at: url(machineId: machineId, deviceId: deviceId))
        }
    }

    public func deleteAll() {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasPrefix("threads-") {
            try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
        }
    }
}
