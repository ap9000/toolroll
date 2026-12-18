import CryptoKit
import Foundation

/// Orders concurrent reads within one pairing and invalidates every in-flight read started before an access change or
/// pairing switch.
public struct OrderedReadGate: Equatable, Sendable {
    public struct Ticket: Equatable, Sendable {
        public let generation: UInt64
        public let number: UInt64
    }

    private var generation: UInt64 = 0
    private var nextNumber: UInt64 = 0
    private var appliedNumber: UInt64 = 0

    public init() {}

    /// Issues a monotonically increasing ticket in the current generation.
    public mutating func begin() -> Ticket {
        nextNumber &+= 1
        return Ticket(generation: generation, number: nextNumber)
    }

    /// Returns `true` and advances the applied watermark only when `ticket` belongs to the current generation and is
    /// strictly newer than every previously applied read.
    public mutating func accept(_ ticket: Ticket) -> Bool {
        guard ticket.generation == generation, ticket.number > appliedNumber else { return false }
        appliedNumber = ticket.number
        return true
    }

    /// Returns `true` when an error for `ticket` may affect state (same generation, and either newer than the last
    /// applied read or an authorization refusal).
    public func acceptsFailure(_ ticket: Ticket, isRefusal: Bool) -> Bool {
        guard ticket.generation == generation else { return false }
        return isRefusal || ticket.number > appliedNumber
    }

    /// Voids every in-flight read started before this point (access refusal, pairing switch, or sign-out).
    public mutating func invalidate() {
        generation &+= 1
        nextNumber = 0
        appliedNumber = 0
    }
}

/// Bounded LRU in-memory preview cache for recently opened Direct Chat tails so browsing many conversations never
/// accumulates unbounded message histories in memory.
public struct DirectSnapshotMemoryCache: Sendable {
    public static let defaultMaxTextCharacters = 4_000

    private struct Entry: Sendable {
        let snapshot: DirectSnapshot
        let savedAt: Date
        var sequence: UInt64
    }

    public let maxEntries: Int
    public let maxTurnsPerEntry: Int
    public let maxTextCharacters: Int
    private var entries: [String: Entry] = [:]
    private var clock: UInt64 = 0

    public init(
        maxEntries: Int = CompanionThreadSnapshot.maxDirectTails,
        maxTurnsPerEntry: Int = CompanionThreadSnapshot.maxMessagesPerTail,
        maxTextCharacters: Int = defaultMaxTextCharacters
    ) {
        self.maxEntries = max(1, maxEntries)
        self.maxTurnsPerEntry = max(1, maxTurnsPerEntry)
        self.maxTextCharacters = max(64, maxTextCharacters)
    }

    public var count: Int { entries.count }
    public var ids: Set<String> { Set(entries.keys) }

    /// Stores a bounded, non-authoritative display tail (at most `maxTurnsPerEntry` turns, `version == ""`,
    /// `running == false`, no held/waiting action state) and evicts least-recently-used threads beyond `maxEntries`.
    public mutating func store(_ snapshot: DirectSnapshot, at now: Date) {
        let bounded = Self.boundedPreview(from: snapshot, maxTurns: maxTurnsPerEntry, maxText: maxTextCharacters)
        clock &+= 1
        entries[snapshot.chat.id] = Entry(snapshot: bounded, savedAt: now, sequence: clock)
        evictIfNeeded()
    }

    /// Seeds the memory cache from a persisted `CompanionThreadSnapshot`, newest tails first, up to `maxEntries`.
    public mutating func hydrate(from snapshot: CompanionThreadSnapshot) {
        entries.removeAll(keepingCapacity: false)
        let ordered = snapshot.directTails.values.sorted { $0.savedAt < $1.savedAt }.suffix(maxEntries)
        for tail in ordered {
            if let hydrated = snapshot.hydratedDirectSnapshot(for: tail.id) {
                clock &+= 1
                entries[tail.id] = Entry(snapshot: hydrated.snapshot, savedAt: hydrated.savedAt, sequence: clock)
            }
        }
    }

    /// Looks up a cached Direct Chat tail and marks it most-recently-used.
    public mutating func snapshot(for id: String) -> (snapshot: DirectSnapshot, savedAt: Date)? {
        guard var entry = entries[id] else { return nil }
        clock &+= 1
        entry.sequence = clock
        entries[id] = entry
        return (entry.snapshot, entry.savedAt)
    }

    /// Non-mutating lookup for inspection/tests.
    public func peek(for id: String) -> (snapshot: DirectSnapshot, savedAt: Date)? {
        entries[id].map { ($0.snapshot, $0.savedAt) }
    }

    /// Removes one thread from memory.
    public mutating func remove(id: String) {
        entries.removeValue(forKey: id)
    }

    /// Retains only threads in `allowedIDs`, returning the IDs that were removed.
    @discardableResult
    public mutating func retainOnly(_ allowedIDs: Set<String>) -> Set<String> {
        let removed = Set(entries.keys.filter { !allowedIDs.contains($0) })
        for id in removed { entries.removeValue(forKey: id) }
        return removed
    }

    /// Removes every cached thread tail from memory.
    public mutating func removeAll() {
        entries.removeAll(keepingCapacity: false)
    }

    private mutating func evictIfNeeded() {
        while entries.count > maxEntries {
            guard let oldest = entries.min(by: { $0.value.sequence < $1.value.sequence })?.key else { break }
            entries.removeValue(forKey: oldest)
        }
    }

    private static func boundedPreview(from snapshot: DirectSnapshot, maxTurns: Int, maxText: Int) -> DirectSnapshot {
        let kept = snapshot.turns.suffix(maxTurns)
        let turns: [DirectTurn] = kept.map { turn in
            let prompt = clip(turn.prompt, limit: maxText)
            let reply = clip(turn.reply, limit: maxText)
            return DirectTurn(
                id: turn.id,
                agent: turn.agent,
                prompt: prompt.text,
                reply: reply.text,
                status: "completed",
                truncated: turn.truncated || prompt.clipped || reply.clipped
            )
        }
        let summary = DirectChatSummary(
            id: snapshot.chat.id,
            agent: snapshot.chat.agent,
            title: snapshot.chat.title,
            project: snapshot.chat.project,
            changed: 0,
            readOnly: snapshot.chat.readOnly,
            live: nil
        )
        return DirectSnapshot(
            chat: summary,
            version: "",
            running: false,
            stopping: false,
            earlier: snapshot.earlier || snapshot.turns.count > kept.count,
            turns: turns
        )
    }

    private static func clip(_ text: String, limit: Int) -> (text: String, clipped: Bool) {
        guard text.count > limit, limit > 1 else { return (text, false) }
        return (String(text.prefix(limit - 1)) + "…", true)
    }
}

/// Lightweight on-disk snapshot of recent thread lists and message tails for ~0 ms cold open before the relay connects.
///
/// Security invariants:
/// - Stores ONLY minimal display metadata (thread ids, titles, agent/project names, allowlisted status tokens) and
///   bounded, aggressively secret-redacted message text tails. Never stores tokens, pairing keys, credentials, HTTP
///   auth/cookie headers, private keys, attachment bytes, held/waiting action state, or approval acts.
/// - Kept strictly inside the app's own Application Support container (excluded from backups, `.completeFileProtection`).
/// - Keyed and verified per `(machineId, deviceId)` pairing; serialized with a per-pairing revision gate and deleted
///   atomically via `CompanionPairingTombstones` so an older in-flight write can never overwrite a refusal scrub or
///   recreate deleted pairing data.
public struct CompanionThreadSnapshot: Codable, Equatable, Sendable {
    public static let version = 2
    public static let maxDirectThreads = 40
    public static let maxLeadTails = 6
    public static let maxDirectTails = 12
    public static let maxMessagesPerTail = 30
    public static let maxTitleCharacters = 200
    public static let maxTextCharacters = 2_000

    private static let allowedStates: Set<String> = [
        "running", "stopping", "completed", "held", "interrupted", "failed", "stopped", "empty",
    ]

    public struct DirectThreadEntry: Codable, Equatable, Sendable, Identifiable {
        public let id: String
        public let title: String
        public let agent: String
        public let project: String
        public let readOnly: Bool
        public let state: String?

        public init(
            id: String,
            title: String,
            agent: String,
            project: String,
            readOnly: Bool = false,
            state: String? = nil
        ) {
            self.id = id
            self.title = title
            self.agent = agent
            self.project = project
            self.readOnly = readOnly
            self.state = state
        }

        public init(sanitizing summary: DirectChatSummary) {
            id = summary.id
            title = CompanionThreadSnapshot.sanitizeText(summary.title, limit: CompanionThreadSnapshot.maxTitleCharacters).text
            agent = CompanionThreadSnapshot.sanitizeText(summary.agent, limit: 80).text
            project = CompanionThreadSnapshot.sanitizeText(summary.project, limit: 120).text
            readOnly = summary.readOnly
            state = summary.live.flatMap { CompanionThreadSnapshot.sanitizeState($0.state) }
        }

        func sanitized() -> DirectThreadEntry {
            DirectThreadEntry(
                id: id,
                title: CompanionThreadSnapshot.sanitizeText(title, limit: CompanionThreadSnapshot.maxTitleCharacters).text,
                agent: CompanionThreadSnapshot.sanitizeText(agent, limit: 80).text,
                project: CompanionThreadSnapshot.sanitizeText(project, limit: 120).text,
                readOnly: readOnly,
                state: state.flatMap(CompanionThreadSnapshot.sanitizeState)
            )
        }

        public var summary: DirectChatSummary {
            let live: ThreadLive? = state.flatMap(CompanionThreadSnapshot.sanitizeState).map { ThreadLive(state: $0) }
            return DirectChatSummary(
                id: id,
                agent: agent,
                title: title,
                project: project,
                changed: 0,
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

        func sanitized() -> MessageTail {
            let clean = CompanionThreadSnapshot.sanitizeText(text, limit: CompanionThreadSnapshot.maxTextCharacters)
            return MessageTail(
                id: id,
                role: role,
                text: clean.text,
                createdAt: CompanionThreadSnapshot.sanitizeTimestamp(createdAt),
                truncated: truncated || clean.clipped
            )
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

        func sanitized() -> LeadThreadTail {
            LeadThreadTail(
                threadKey: threadKey,
                title: CompanionThreadSnapshot.sanitizeText(title, limit: CompanionThreadSnapshot.maxTitleCharacters).text,
                leadName: CompanionThreadSnapshot.sanitizeText(leadName, limit: 80).text,
                savedAt: savedAt,
                earlier: earlier,
                messages: messages.suffix(CompanionThreadSnapshot.maxMessagesPerTail).map { $0.sanitized() }
            )
        }
    }

    public struct DirectTurnTail: Codable, Equatable, Sendable, Identifiable {
        public let id: Int
        public let agent: String?
        public let prompt: String
        public let reply: String
        public let truncated: Bool

        public init(
            id: Int,
            agent: String? = nil,
            prompt: String,
            reply: String,
            truncated: Bool = false
        ) {
            self.id = id
            self.agent = agent
            self.prompt = prompt
            self.reply = reply
            self.truncated = truncated
        }

        func sanitized() -> DirectTurnTail {
            let cleanPrompt = CompanionThreadSnapshot.sanitizeText(prompt, limit: CompanionThreadSnapshot.maxTextCharacters)
            let cleanReply = CompanionThreadSnapshot.sanitizeText(reply, limit: CompanionThreadSnapshot.maxTextCharacters)
            return DirectTurnTail(
                id: id,
                agent: agent.map { CompanionThreadSnapshot.sanitizeText($0, limit: 80).text },
                prompt: cleanPrompt.text,
                reply: cleanReply.text,
                truncated: truncated || cleanPrompt.clipped || cleanReply.clipped
            )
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

        func sanitized() -> DirectThreadTail {
            DirectThreadTail(
                id: id,
                title: CompanionThreadSnapshot.sanitizeText(title, limit: CompanionThreadSnapshot.maxTitleCharacters).text,
                agent: CompanionThreadSnapshot.sanitizeText(agent, limit: 80).text,
                project: CompanionThreadSnapshot.sanitizeText(project, limit: 120).text,
                readOnly: readOnly,
                savedAt: savedAt,
                earlier: earlier,
                turns: turns.suffix(CompanionThreadSnapshot.maxMessagesPerTail).map { $0.sanitized() }
            )
        }
    }

    public var v: Int
    public var machineId: String
    public var deviceId: String
    public var savedAt: Date
    /// Freshness timestamp of `directThreads` only — never advanced by individual Lead or Direct tail writes.
    public var directListSavedAt: Date?
    public var directThreads: [DirectThreadEntry]
    public var leadTails: [String: LeadThreadTail]
    public var directTails: [String: DirectThreadTail]

    public init(
        machineId: String,
        deviceId: String,
        savedAt: Date = Date(timeIntervalSince1970: 0),
        directListSavedAt: Date? = nil,
        directThreads: [DirectThreadEntry] = [],
        leadTails: [String: LeadThreadTail] = [:],
        directTails: [String: DirectThreadTail] = [:]
    ) {
        self.v = Self.version
        self.machineId = machineId
        self.deviceId = deviceId
        self.savedAt = savedAt
        self.directListSavedAt = directListSavedAt
        self.directThreads = directThreads
        self.leadTails = leadTails
        self.directTails = directTails
    }

    // MARK: - Sanitization

    /// Broader credential patterns used specifically before persisting thread snapshots to disk.
    /// When in doubt, the entire text field is replaced with `[hidden]` so no part of a secret survives in JSON.
    private static let snapshotCredentialPatterns: [NSRegularExpression] = [
        // HTTP Bearer and Authorization / Proxy-Authorization / Cookie / API-key headers
        #"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}"#,
        #"(?i)\b(?:Proxy-)?Authorization\s*:\s*[^\s\r\n]{3,}"#,
        #"(?i)\b(?:Set-)?Cookie\s*:\s*[^\r\n=]+=[^\s;\r\n]{3,}"#,
        #"(?i)\bX-(?:API|Auth|Access|Session|Secret|Client|Service|Csrf|Xsrf)[-_]?(?:Key|Token|Secret|Id)\s*:\s*[^\s\r\n]{4,}"#,
        #"(?i)(?:^|[\s;|&])curl\b[^\r\n]{0,200}(?:-u|--user)\s+["']?[^\s"':]+:[^\s"']+"#,
        // Private keys (PEM begin/end, OpenSSH, PGP, PuTTY private lines, age keys, ASN.1 DER & base64 key body runs)
        #"(?i)-----(?:BEGIN|END)\s+[A-Z0-9 _-]*PRIVATE\s+KEY[A-Z0-9 _-]*-----"#,
        #"(?i)-----(?:BEGIN|END)\s+PGP\s+PRIVATE\s+KEY\s+BLOCK-----"#,
        #"(?i)\bPrivate-Lines\s*:\s*\d+"#,
        #"(?i)\bAGE-SECRET-KEY-1[A-Z0-9]{20,}"#,
        #"\bMII[A-Za-z0-9+/]{32,}={0,2}"#,
        #"(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/]{60,}={0,2}(?![A-Za-z0-9+/=_-])"#,
        // Generic credential assignments (env vars, JSON fields, YAML, query params):
        // *_token=, password=, *_secret=, *_api_key=, *_private_key=, etc. (snake_case, kebab-case, camelCase)
        #"(?i)(?:^|[^A-Za-z0-9_-])(?:[A-Za-z0-9_-]{0,40})(?:token|password|passwd|passphrase|secret|api[-_]?key|access[-_]?key|private[-_]?key|secret[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|session[-_]?key|auth[-_]?key|client[-_]?key|session[-_]?id|sessionid|connection[-_]?string|database[-_]?url|credentials?)["']?\s*[:=]\s*["']?[^\s"'`,;)}\]]{2,}"#,
        #"(?i)(?:^|[^A-Za-z0-9_-])(?:[A-Za-z0-9_-]{0,40}[-_])?(?:pwd|psk)["']?\s*[:=]\s*["']?[^\s"'`,;)}\]]{2,}"#,
        // Additional vendor token shapes
        #"\b(?:npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|dop_v1_[a-f0-9]{32,}|sbp_[a-f0-9]{32,}|sb_secret_[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{20,})"#,
        #"\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b"#,
        #"\bsk-[A-Za-z0-9_-]{20,}(?:\b|(?![\w-]))"#,
        #"\bpk_(?:live|test)_[A-Za-z0-9]{24,}\b"#,
        #"\b(?:xapp|xoxe)-\d+-[A-Za-z0-9-]{20,}"#,
    ].map { try! NSRegularExpression(pattern: $0) }

    /// Matches standalone `Basic <payload>` so HTTP Basic credentials pasted outside an `Authorization:` header are
    /// caught without false-positiving on plain English like `"Basic setup"`.
    private static let basicAuthRegex = try! NSRegularExpression(pattern: #"(?i)\bBasic\s+([A-Za-z0-9+/=_-]{4,})"#)
    private static let timestampRegex = try! NSRegularExpression(pattern: #"^[0-9T:.Z+-]{1,40}$"#)

    /// True when `text` matches either `CompanionSecretRedactor.containsSecret` or any broader snapshot credential rule.
    public static func containsCredential(_ text: String) -> Bool {
        if CompanionSecretRedactor.containsSecret(text) { return true }
        let lines = text.split(omittingEmptySubsequences: true, whereSeparator: \.isNewline).map(String.init)
        for candidate in [text] + lines {
            let ascii = CompanionSecretRedactor.jsASCII(candidate)
            let range = NSRange(ascii.startIndex..., in: ascii)
            if snapshotCredentialPatterns.contains(where: { $0.firstMatch(in: ascii, range: range) != nil }) {
                return true
            }
            if containsBasicAuthPayload(in: ascii) {
                return true
            }
        }
        return false
    }

    private static func containsBasicAuthPayload(in ascii: String) -> Bool {
        let range = NSRange(ascii.startIndex..., in: ascii)
        for match in basicAuthRegex.matches(in: ascii, range: range) {
            guard match.numberOfRanges > 1,
                  let tokenRange = Range(match.range(at: 1), in: ascii)
            else { continue }
            let token = String(ascii[tokenRange])
            if looksLikeBasicCredential(token) { return true }
        }
        return false
    }

    private static func looksLikeBasicCredential(_ token: String) -> Bool {
        // 1. Base64-decoded `user:pass` (standard or base64url, with optional padding)
        var normalized = token.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let rem = normalized.count % 4
        if rem != 0 { normalized += String(repeating: "=", count: 4 - rem) }
        if let decoded = Data(base64Encoded: normalized),
           let utf8 = String(data: decoded, encoding: .utf8),
           utf8.contains(":"),
           utf8.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value < 0x7F }) {
            return true
        }
        // 2. Explicit base64 padding or non-word base64 alphabet chars (`+`, `/`)
        if token.hasSuffix("=") || token.contains("+") || token.contains("/") {
            return token.count >= 6
        }
        // 3. Long high-entropy synthetic token combining digits and mixed case
        let hasDigit = token.contains(where: \.isNumber)
        let hasUpper = token.contains(where: \.isUppercase)
        let hasLower = token.contains(where: \.isLowercase)
        if token.count >= 12 && hasDigit && (hasUpper || hasLower) {
            return true
        }
        return false
    }

    private static func sanitizeState(_ state: String) -> String? {
        allowedStates.contains(state) ? state : nil
    }

    private static func sanitizeTimestamp(_ value: String) -> String {
        guard !value.isEmpty else { return "" }
        let range = NSRange(value.startIndex..., in: value)
        return timestampRegex.firstMatch(in: value, range: range) != nil ? value : ""
    }

    /// Redacts any secret/credential shape (whole field -> `[hidden]`) and bounds length before persisting text into
    /// the snapshot cache.
    public static func sanitizeText(_ text: String, limit: Int = maxTextCharacters) -> (text: String, clipped: Bool) {
        if containsCredential(text) {
            return (CompanionSecretRedactor.mask, false)
        }
        if text.count > limit, limit > 1 {
            return (String(text.prefix(limit - 1)) + "…", true)
        }
        return (text, false)
    }

    /// Returns a copy with every persisted field guaranteed to satisfy length bounds and credential redaction.
    public func sanitized() -> CompanionThreadSnapshot {
        CompanionThreadSnapshot(
            machineId: machineId,
            deviceId: deviceId,
            savedAt: savedAt,
            directListSavedAt: directListSavedAt,
            directThreads: directThreads.prefix(Self.maxDirectThreads).map { $0.sanitized() },
            leadTails: leadTails.mapValues { $0.sanitized() },
            directTails: directTails.mapValues { $0.sanitized() }
        )
    }

    // MARK: - Updates

    /// Replaces the cached Direct Chat list, updates `directListSavedAt`, and purges any persisted Direct Chat tails
    /// whose thread IDs no longer appear in the Mac's authorized list. Returns the purged tail IDs.
    @discardableResult
    public mutating func updateDirectThreads(_ list: [DirectChatSummary], at now: Date) -> Set<String> {
        let allowedIDs = Set(list.map(\.id))
        let removedTailIDs = Set(directTails.keys.filter { !allowedIDs.contains($0) })
        for id in removedTailIDs {
            directTails.removeValue(forKey: id)
        }
        directThreads = list.prefix(Self.maxDirectThreads).map(DirectThreadEntry.init(sanitizing:))
        directListSavedAt = now
        savedAt = now
        return removedTailIDs
    }

    public mutating func updateLeadTail(from chat: PhoneChat, for threadKey: String, title: String, at now: Date) {
        let kept = chat.messages.suffix(Self.maxMessagesPerTail)
        let tails: [MessageTail] = kept.map { message in
            let sanitized = Self.sanitizeText(message.text, limit: Self.maxTextCharacters)
            return MessageTail(
                id: message.id,
                role: message.role,
                text: sanitized.text,
                createdAt: Self.sanitizeTimestamp(message.createdAt),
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
                prompt: prompt.text,
                reply: reply.text,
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
            directListSavedAt = nil
            leadTails = [:]
            directTails = [:]
            return
        }
        leadTails = leadTails.filter { !threadKeys.contains($0.key) }
    }

    /// Purges all Direct Chat list entries and cached Direct Chat tails (e.g. on `not_allowed`, `standing_revoked`, or
    /// when the Mac no longer advertises `chat.direct.v1`), leaving Lead tails intact.
    public mutating func forgetAllDirect() {
        directThreads = []
        directListSavedAt = nil
        directTails = [:]
    }

    public mutating func forgetDirect(id: String) {
        directThreads.removeAll { $0.id == id }
        directTails.removeValue(forKey: id)
    }

    // MARK: - Cold-open hydration

    public var hydratedDirectSummaries: [DirectChatSummary] {
        directThreads.map(\.summary)
    }

    /// Hydrates a cached Lead thread tail for instant cold open. Uses `canSend: false` and `busy: false` so actions
    /// remain disabled until the authoritative live read confirms the conversation's state.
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
            canSend: false,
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
                prompt: $0.prompt,
                reply: $0.reply,
                status: "completed",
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

/// Serializes snapshot writes and deletes per pairing and drops stale writes from older revisions (including delayed
/// background writes racing a synchronous refusal flush).
public final class CompanionThreadSnapshotWriteGate: @unchecked Sendable {
    public static let shared = CompanionThreadSnapshotWriteGate()

    private let lock = NSLock()
    private var issued: [String: UInt64] = [:]
    private var committed: [String: UInt64] = [:]

    public init() {}

    /// Claims the next strictly increasing revision for a pairing mutation.
    public func nextRevision(for key: String) -> UInt64 {
        lock.withLock {
            let next = max(issued[key, default: 0], committed[key, default: 0]) &+ 1
            issued[key] = next
            return next
        }
    }

    /// Serializes a write for `key` at `revision`. Returns `false` without touching disk if a newer revision has
    /// already been claimed or committed.
    @discardableResult
    public func writeIfCurrent(_ key: String, revision: UInt64, write: () throws -> Bool) rethrows -> Bool {
        try lock.withLock {
            let latestIssued = issued[key, default: 0]
            let latestCommitted = committed[key, default: 0]
            guard revision > latestCommitted, revision >= latestIssued else { return false }
            if revision > latestIssued { issued[key] = revision }
            let didWrite = try write()
            if didWrite { committed[key] = revision }
            return didWrite
        }
    }

    /// Serializes an unversioned write by atomically claiming a fresh revision under the same lock.
    @discardableResult
    public func writeLatest(_ key: String, write: () throws -> Bool) rethrows -> Bool {
        try lock.withLock {
            let next = max(issued[key, default: 0], committed[key, default: 0]) &+ 1
            issued[key] = next
            let didWrite = try write()
            if didWrite { committed[key] = next }
            return didWrite
        }
    }

    /// Serializes deletion for `key`, advancing both revisions so no earlier in-flight write can land afterward.
    public func delete(_ key: String, perform: () -> Void) {
        lock.withLock {
            let next = max(issued[key, default: 0], committed[key, default: 0]) &+ 1
            issued[key] = next
            committed[key] = next
            perform()
        }
    }
}

/// Persists one lightweight `CompanionThreadSnapshot` file per pairing inside the app's own Application Support container
/// with complete file protection and backup exclusion. Protected by `CompanionThreadSnapshotWriteGate` (serialized per-pairing
/// revisions) and `CompanionPairingTombstones` (deleted/signed-out pairings can never be recreated).
public struct CompanionThreadSnapshotStore: Sendable {
    public let directory: URL
    public let tombstones: CompanionPairingTombstones
    public let writeGate: CompanionThreadSnapshotWriteGate

    public init(
        directory: URL,
        tombstones: CompanionPairingTombstones = .shared,
        writeGate: CompanionThreadSnapshotWriteGate = .shared
    ) {
        self.directory = directory
        self.tombstones = tombstones
        self.writeGate = writeGate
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

    /// Claims the next per-pairing write revision for serialized background and synchronous flushes.
    public func nextRevision(machineId: String, deviceId: String) -> UInt64 {
        guard !machineId.isEmpty, !deviceId.isEmpty else { return 0 }
        return writeGate.nextRevision(for: CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId))
    }

    /// Saves `snapshot` only if `revision` is still the latest claimed revision for its pairing (and newer than the
    /// last committed write) and the pairing has not been tombstoned. Always re-sanitizes before encoding.
    @discardableResult
    public func save(_ snapshot: CompanionThreadSnapshot, revision: UInt64) throws -> Bool {
        guard !snapshot.machineId.isEmpty, !snapshot.deviceId.isEmpty, revision > 0 else { return false }
        let key = CompanionPairingTombstones.key(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
        let clean = snapshot.sanitized()
        return try writeGate.writeIfCurrent(key, revision: revision) {
            try writeFileIfLive(clean, key: key)
        }
    }

    /// Convenience save that claims a fresh revision atomically under the write gate.
    @discardableResult
    public func save(_ snapshot: CompanionThreadSnapshot) throws -> Bool {
        guard !snapshot.machineId.isEmpty, !snapshot.deviceId.isEmpty else { return false }
        let key = CompanionPairingTombstones.key(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
        let clean = snapshot.sanitized()
        return try writeGate.writeLatest(key) {
            try writeFileIfLive(clean, key: key)
        }
    }

    private func writeFileIfLive(_ snapshot: CompanionThreadSnapshot, key: String) throws -> Bool {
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
        let key = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)
        writeGate.delete(key) {
            tombstones.bury(key) {
                try? FileManager.default.removeItem(at: url(machineId: machineId, deviceId: deviceId))
            }
        }
    }

    public func deleteAll() {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasPrefix("threads-") {
            try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
        }
    }
}
