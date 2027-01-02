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

    /// Returns `true` when `ticket` is the exact most recently accepted read in the current generation.
    public func isCurrentAccepted(_ ticket: Ticket) -> Bool {
        ticket.generation == generation && ticket.number == appliedNumber && appliedNumber > 0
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

/// Unified authorization refusal taxonomy for every Direct Chat RPC (`chat.direct.list`, `chat.direct.read`,
/// `chat.direct.diff`, `chat.direct.send`, `chat.direct.stop`, `chat.direct.start`).
public enum DirectAccessRefusal: Equatable, Sendable {
    /// Account is no longer an approver (`not_approver`): purges Lead + Direct caches and stops retries.
    case notApprover
    /// Direct Chat access revoked globally (`not_allowed`, `standing_revoked`, or feature dropped): purges all Direct
    /// list entries and tails, leaving Lead tails intact.
    case allDirect
    /// Individual Direct Chat thread is gone or inaccessible (`not_found`, `denied`): purges that thread and voids
    /// every outstanding list and read ticket for the pairing.
    case thread(String)

    public static func of(code: String, threadId: String? = nil) -> Self? {
        switch code {
        case ChatErrorCode.notApprover:
            return .notApprover
        case "not_allowed", ChatErrorCode.standingRevoked:
            return .allDirect
        case ChatErrorCode.notFound, ChatErrorCode.denied:
            return threadId.map { .thread($0) }
        default:
            return nil
        }
    }

    public static func of(_ error: Error, threadId: String? = nil) -> Self? {
        guard let rpc = error as? CompanionRPCError else { return nil }
        return of(code: rpc.code, threadId: threadId)
    }

    public func affects(threadId: String) -> Bool {
        switch self {
        case .notApprover, .allDirect: return true
        case .thread(let id): return id == threadId
        }
    }

    public var userMessage: String {
        switch self {
        case .notApprover:
            return "The lead talks with approvers. Ask an approver to change your role."
        case .allDirect:
            return "Direct chat isn't available to you any more."
        case .thread:
            return "This conversation isn't available to you any more."
        }
    }
}

/// Describes the latest Direct Chat access/purge event for the active pairing so open screens clear invalidated data
/// without confusing a refusal with a trigger to re-fetch.
public enum DirectAccessEvent: Equatable, Sendable {
    case refusal(DirectAccessRefusal)
    case vanished(Set<String>)
    case reset

    public var refusal: DirectAccessRefusal? {
        if case .refusal(let value) = self { return value }
        return nil
    }

    public func affects(threadId: String) -> Bool {
        switch self {
        case .refusal(let refusal): return refusal.affects(threadId: threadId)
        case .vanished(let ids): return ids.contains(threadId)
        case .reset: return true
        }
    }
}

/// Single source of truth for Direct Chat list/tail caching, read ordering, and refusal purging per pairing.
///
/// Invariants:
/// - Every refusal path (`directList`, `directRead`, `directDiff`, `directSend`, `directStop`, `directStart`, and
///   Lead `not_approver`) goes through `purge(_:pairingTicket:fence:persisted:)`.
/// - `purge` revalidates `fence.admits(pairingTicket)` BEFORE any mutation so a late error from Mac A after switching
///   to Mac B can never purge Mac B's cache or outbox.
/// - Even an individual thread refusal (`.thread(id)`) invalidates EVERY outstanding list ticket AND every
///   outstanding thread-read ticket for the pairing, so a delayed `chat.direct.list` or `chat.direct.read` started
///   before the refusal can never restore refused metadata or messages.
public struct DirectChatAccessCoordinator: Sendable {
    public struct ListApplyResult: Equatable, Sendable {
        public let applied: Bool
        public let vanishedIDs: Set<String>
    }

    public struct PurgeResult: Equatable, Sendable {
        public enum MarkdownClearScope: Equatable, Sendable {
            case all
            case allDirect
            case thread(String)
        }

        public let refusal: DirectAccessRefusal
        public let markdownClear: MarkdownClearScope
        public let shouldFlushSnapshot: Bool
        public let shouldPurgeLeadNotApprover: Bool
    }

    public private(set) var listOrder = OrderedReadGate()
    public private(set) var readGate = ChatReadGate()
    public private(set) var memoryCache: DirectSnapshotMemoryCache
    public var directList: [DirectChatSummary]?
    public var directListStale = false
    public private(set) var directListSavedAt: Date?
    /// Incremented ONLY when an authoritative `chat.direct.list` succeeds so refused screens can detect genuine
    /// access restoration when the Mac lists the thread again.
    public private(set) var directListRevision: UInt64 = 0
    /// Incremented on purge, vanished threads, or reset so open screens drop invalidated data immediately (NEVER
    /// used as an automatic read-retry trigger).
    public private(set) var accessGeneration: UInt64 = 0
    public private(set) var lastEvent: DirectAccessEvent?

    public init(memoryCache: DirectSnapshotMemoryCache = DirectSnapshotMemoryCache()) {
        self.memoryCache = memoryCache
    }

    public mutating func reset() {
        listOrder.invalidate()
        readGate.invalidate()
        accessGeneration &+= 1
        lastEvent = .reset
        directList = nil
        directListStale = false
        directListSavedAt = nil
        memoryCache.removeAll()
    }

    public mutating func hydrate(from snapshot: CompanionThreadSnapshot) {
        memoryCache.hydrate(from: snapshot)
        directListSavedAt = snapshot.directListSavedAt
        if !snapshot.directThreads.isEmpty {
            directList = snapshot.hydratedDirectSummaries
            directListStale = true
        } else {
            directList = nil
            directListStale = false
        }
    }

    public mutating func setDemoEmpty() {
        directList = []
        directListStale = false
        directListSavedAt = nil
    }

    public mutating func setDemoList(_ chats: [DirectChatSummary]) {
        directList = chats
        directListStale = false
        directListSavedAt = nil
    }

    public mutating func beginListRead() -> OrderedReadGate.Ticket {
        listOrder.begin()
    }

    /// Accepts `ticket` monotonically BEFORE deferring a list apply while scrolling, so an older
    /// concurrent list read finishing later can never overwrite a newer buffered list.
    public mutating func acceptListRead(
        _ ticket: OrderedReadGate.Ticket,
        pairingTicket: CompanionSessionFence.Ticket?,
        fence: CompanionSessionFence
    ) -> Bool {
        guard fence.admits(pairingTicket) else { return false }
        return listOrder.accept(ticket)
    }

    /// Returns `true` when applying `list` removes/revokes any known direct thread (from visible
    /// list, memory cache, or persisted snapshot), changes access (`readOnly`), or introduces or
    /// changes a question (`asking` / `needsAnswer`) or stop/stuck state — all of which must apply
    /// immediately even while scrolling.
    public func listRequiresImmediateApply(
        _ list: [DirectChatSummary],
        persisted: CompanionThreadSnapshot?
    ) -> Bool {
        guard let existing = directList else { return true }
        let allowedIDs = Set(list.map(\.id))
        if existing.contains(where: { !allowedIDs.contains($0.id) }) { return true }
        if memoryCache.containsThreadOutside(allowedIDs) { return true }
        if let persisted {
            if persisted.directThreads.contains(where: { !allowedIDs.contains($0.id) }) { return true }
            if persisted.directTails.keys.contains(where: { !allowedIDs.contains($0) }) { return true }
        }
        guard existing.count == list.count else { return true }
        return list.indices.contains { existing[$0].excludingProgress != list[$0].excludingProgress }
    }

    public func acceptsListFailure(_ ticket: OrderedReadGate.Ticket, isRefusal: Bool) -> Bool {
        listOrder.acceptsFailure(ticket, isRefusal: isRefusal)
    }

    /// Applies a list whose `ticket` was already accepted via `acceptListRead(...)`, re-verifying
    /// that no newer list read or refusal/reset invalidated it in the meantime.
    @discardableResult
    public mutating func applyAcceptedList(
        _ list: [DirectChatSummary],
        ticket: OrderedReadGate.Ticket,
        pairingTicket: CompanionSessionFence.Ticket?,
        fence: CompanionSessionFence,
        at now: Date,
        persisted: inout CompanionThreadSnapshot?
    ) -> ListApplyResult {
        guard fence.admits(pairingTicket), listOrder.isCurrentAccepted(ticket) else {
            return ListApplyResult(applied: false, vanishedIDs: [])
        }
        return commitList(list, at: now, persisted: &persisted)
    }

    @discardableResult
    public mutating func applyList(
        _ list: [DirectChatSummary],
        ticket: OrderedReadGate.Ticket,
        pairingTicket: CompanionSessionFence.Ticket?,
        fence: CompanionSessionFence,
        at now: Date,
        persisted: inout CompanionThreadSnapshot?
    ) -> ListApplyResult {
        guard fence.admits(pairingTicket), listOrder.accept(ticket) else {
            return ListApplyResult(applied: false, vanishedIDs: [])
        }
        return commitList(list, at: now, persisted: &persisted)
    }

    private mutating func commitList(
        _ list: [DirectChatSummary],
        at now: Date,
        persisted: inout CompanionThreadSnapshot?
    ) -> ListApplyResult {
        let allowedIDs = Set(list.map(\.id))
        let purgedFromMemory = memoryCache.retainOnly(allowedIDs)
        let purgedFromDisk = persisted?.updateDirectThreads(list, at: now) ?? []
        let vanished = purgedFromMemory.union(purgedFromDisk)
        directList = list
        directListStale = false
        directListSavedAt = now
        directListRevision &+= 1
        if !vanished.isEmpty {
            readGate.invalidate()
            accessGeneration &+= 1
            lastEvent = .vanished(vanished)
        }
        return ListApplyResult(applied: true, vanishedIDs: vanished)
    }

    public func beginThreadRead() -> Int {
        readGate.ticket()
    }

    public func admitsThreadRead(_ ticket: Int) -> Bool {
        readGate.admits(ticket)
    }

    public mutating func cachedSnapshot(for id: String, persisted: CompanionThreadSnapshot?) -> (snapshot: DirectSnapshot, savedAt: Date)? {
        if let cached = memoryCache.snapshot(for: id) { return cached }
        return persisted?.hydratedDirectSnapshot(for: id)
    }

    @discardableResult
    public mutating func recordSnapshot(
        _ snapshot: DirectSnapshot,
        readTicket: Int,
        pairingTicket: CompanionSessionFence.Ticket?,
        fence: CompanionSessionFence,
        at now: Date,
        persisted: inout CompanionThreadSnapshot?
    ) -> Bool {
        guard fence.admits(pairingTicket), readGate.admits(readTicket) else { return false }
        memoryCache.store(snapshot, at: now)
        if snapshot.running {
            persisted?.directTails[snapshot.chat.id] = nil
        } else {
            persisted?.updateDirectTail(from: snapshot, at: now)
        }
        return true
    }

    /// The ONE purge function for every Direct Chat authorization refusal path.
    ///
    /// Revalidates `fence.admits(pairingTicket)` first so a late refusal from a previous Mac can never touch the
    /// currently active Mac. Invalidates ALL outstanding list and read tickets for this pairing (even on an
    /// individual `.thread(id)` refusal) and scrubs both in-memory and persisted caches.
    @discardableResult
    public mutating func purge(
        _ refusal: DirectAccessRefusal,
        pairingTicket: CompanionSessionFence.Ticket?,
        fence: CompanionSessionFence,
        persisted: inout CompanionThreadSnapshot?
    ) -> PurgeResult? {
        guard fence.admits(pairingTicket) else { return nil }
        listOrder.invalidate()
        readGate.invalidate()
        accessGeneration &+= 1
        lastEvent = .refusal(refusal)

        switch refusal {
        case .notApprover:
            directList = []
            directListStale = false
            directListSavedAt = nil
            memoryCache.removeAll()
            let hadPersisted = persisted.map {
                !$0.directThreads.isEmpty || !$0.directTails.isEmpty || !$0.leadTails.isEmpty || $0.directListSavedAt != nil
            } ?? false
            persisted?.forget(.notApprover, threadKeys: [])
            return PurgeResult(
                refusal: refusal,
                markdownClear: .all,
                shouldFlushSnapshot: hadPersisted,
                shouldPurgeLeadNotApprover: true
            )
        case .allDirect:
            directList = []
            directListStale = false
            directListSavedAt = nil
            memoryCache.removeAll()
            let hadPersisted = persisted.map {
                !$0.directThreads.isEmpty || !$0.directTails.isEmpty || $0.directListSavedAt != nil
            } ?? false
            persisted?.forgetAllDirect()
            return PurgeResult(
                refusal: refusal,
                markdownClear: .allDirect,
                shouldFlushSnapshot: hadPersisted,
                shouldPurgeLeadNotApprover: false
            )
        case .thread(let id):
            memoryCache.remove(id: id)
            directList?.removeAll { $0.id == id }
            let hadPersisted = persisted.map {
                $0.directTails[id] != nil || $0.directThreads.contains { $0.id == id }
            } ?? false
            persisted?.forgetDirect(id: id)
            return PurgeResult(
                refusal: refusal,
                markdownClear: .thread(id),
                shouldFlushSnapshot: hadPersisted,
                shouldPurgeLeadNotApprover: false
            )
        }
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

    public func containsThreadOutside(_ allowedIDs: Set<String>) -> Bool {
        entries.keys.contains { !allowedIDs.contains($0) }
    }
    public var ids: Set<String> { Set(entries.keys) }

    /// Stores a bounded, non-authoritative display tail (at most `maxTurnsPerEntry` turns, `version == ""`,
    /// `running == false`, no held/waiting action state) and evicts least-recently-used threads beyond `maxEntries`.
    public mutating func store(_ snapshot: DirectSnapshot, at now: Date) {
        let bounded = Self.boundedPreview(from: snapshot, previous: entries[snapshot.chat.id]?.snapshot, maxTurns: maxTurnsPerEntry, maxText: maxTextCharacters)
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

    private static func boundedPreview(from snapshot: DirectSnapshot, previous: DirectSnapshot?, maxTurns: Int, maxText: Int) -> DirectSnapshot {
        let kept = snapshot.turns.suffix(maxTurns)
        let turns: [DirectTurn] = kept.enumerated().map { index, turn in
            if let old = previous?.turns, index < old.count {
                let prior = old[index]
                if prior.id == turn.id, prior.agent == turn.agent, prior.truncated == turn.truncated,
                   prior.prompt.utf8.elementsEqual(turn.prompt.utf8), prior.reply.utf8.elementsEqual(turn.reply.utf8) {
                    return prior
                }
            }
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

/// Lightweight on-disk snapshot of recent thread lists for ~0 ms cold open before the relay connects. Message tails are
/// held in memory only (`persisted()` drops them before every write).
///
/// Security invariants:
/// - Stores ONLY minimal display metadata (thread ids, titles, agent/project names, allowlisted status tokens) and
///   bounded message text tails that pass a conservative structural exclusion check (`isSafeToPersist`).
/// - Any message body or title containing a credential-looking key (`pass`, `passwd`, `password`, `secret`, `token`,
///   `key`, `auth`, `authorization`, `cookie`, `session`, `bearer`, `basic`, `credential`, `--user`, `-u `, private key
///   headers, etc.) or a long high-entropy run is NEVER written to disk — an empty body plus a `notCached` marker is
///   persisted instead, and the real content is re-read from the Mac when connected.
/// - Kept strictly inside the app's own Application Support container (excluded from backups, `.completeFileProtection`).
/// - Keyed and verified per `(machineId, deviceId)` pairing; serialized with a per-pairing revision gate and deleted
///   atomically via `CompanionPairingTombstones` so an older in-flight write can never overwrite a refusal scrub or
///   recreate deleted pairing data.
public struct CompanionThreadSnapshot: Codable, Equatable, Sendable {
    /// 4: message bodies are never written to disk (thread lists only); earlier files are deleted on load.
    public static let version = 4
    public static let maxDirectThreads = 40
    public static let maxLeadTails = 6
    public static let maxDirectTails = 12
    public static let maxMessagesPerTail = 30
    public static let maxTitleCharacters = 200
    public static let maxTextCharacters = 2_000
    /// In-memory cold-open placeholder rendered when a message body was intentionally omitted from disk (`notCached`).
    public static let notCachedMessage = "Not cached on this device."
    /// In-memory cold-open placeholder rendered when a thread title was intentionally omitted from disk (`titleNotCached`).
    public static let notCachedTitle = "Conversation"

    private static let allowedStates: Set<String> = [
        "running", "stopping", "completed", "held", "interrupted", "failed", "stopped", "empty",
    ]

    public struct DirectThreadEntry: Codable, Equatable, Sendable, Identifiable {
        public let id: String
        public let title: String
        public let titleNotCached: Bool
        public let agent: String
        public let project: String
        public let readOnly: Bool
        public let state: String?

        public init(
            id: String,
            title: String,
            titleNotCached: Bool = false,
            agent: String,
            project: String,
            readOnly: Bool = false,
            state: String? = nil
        ) {
            self.id = id
            self.title = title
            self.titleNotCached = titleNotCached
            self.agent = agent
            self.project = project
            self.readOnly = readOnly
            self.state = state
        }

        public init(sanitizing summary: DirectChatSummary) {
            id = summary.id
            let cleanTitle = CompanionThreadSnapshot.persistableText(summary.title, limit: CompanionThreadSnapshot.maxTitleCharacters)
            title = cleanTitle.text
            titleNotCached = cleanTitle.notCached
            agent = CompanionThreadSnapshot.persistableMetadata(summary.agent, limit: 80)
            project = CompanionThreadSnapshot.persistableMetadata(summary.project, limit: 120)
            readOnly = summary.readOnly
            state = summary.live.flatMap { CompanionThreadSnapshot.sanitizeState($0.state) }
        }

        func sanitized() -> DirectThreadEntry {
            let cleanTitle = CompanionThreadSnapshot.persistableText(
                title,
                alreadyNotCached: titleNotCached,
                limit: CompanionThreadSnapshot.maxTitleCharacters
            )
            return DirectThreadEntry(
                id: id,
                title: cleanTitle.text,
                titleNotCached: cleanTitle.notCached,
                agent: CompanionThreadSnapshot.persistableMetadata(agent, limit: 80),
                project: CompanionThreadSnapshot.persistableMetadata(project, limit: 120),
                readOnly: readOnly,
                state: state.flatMap(CompanionThreadSnapshot.sanitizeState)
            )
        }

        public var summary: DirectChatSummary {
            let live: ThreadLive? = state.flatMap(CompanionThreadSnapshot.sanitizeState).map { ThreadLive(state: $0) }
            return DirectChatSummary(
                id: id,
                agent: agent,
                title: titleNotCached ? CompanionThreadSnapshot.notCachedTitle : title,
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
        public let notCached: Bool

        public init(
            id: Int,
            role: ChatRole,
            text: String,
            createdAt: String,
            truncated: Bool = false,
            notCached: Bool = false
        ) {
            self.id = id
            self.role = role
            self.text = text
            self.createdAt = createdAt
            self.truncated = truncated
            self.notCached = notCached
        }

        func sanitized() -> MessageTail {
            let clean = CompanionThreadSnapshot.persistableText(
                text,
                alreadyNotCached: notCached,
                limit: CompanionThreadSnapshot.maxTextCharacters
            )
            return MessageTail(
                id: id,
                role: role,
                text: clean.text,
                createdAt: CompanionThreadSnapshot.sanitizeTimestamp(createdAt),
                truncated: clean.notCached ? false : (truncated || clean.clipped),
                notCached: clean.notCached
            )
        }
    }

    public struct LeadThreadTail: Codable, Equatable, Sendable {
        public let threadKey: String
        public let title: String
        public let titleNotCached: Bool
        public let leadName: String
        public let savedAt: Date
        public let earlier: Bool
        public let messages: [MessageTail]

        public init(
            threadKey: String,
            title: String,
            titleNotCached: Bool = false,
            leadName: String,
            savedAt: Date,
            earlier: Bool,
            messages: [MessageTail]
        ) {
            self.threadKey = threadKey
            self.title = title
            self.titleNotCached = titleNotCached
            self.leadName = leadName
            self.savedAt = savedAt
            self.earlier = earlier
            self.messages = messages
        }

        func sanitized() -> LeadThreadTail {
            let cleanTitle = CompanionThreadSnapshot.persistableText(
                title,
                alreadyNotCached: titleNotCached,
                limit: CompanionThreadSnapshot.maxTitleCharacters
            )
            return LeadThreadTail(
                threadKey: threadKey,
                title: cleanTitle.text,
                titleNotCached: cleanTitle.notCached,
                leadName: CompanionThreadSnapshot.persistableMetadata(leadName, limit: 80),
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
        public let promptNotCached: Bool
        public let replyNotCached: Bool

        public init(
            id: Int,
            agent: String? = nil,
            prompt: String,
            reply: String,
            truncated: Bool = false,
            promptNotCached: Bool = false,
            replyNotCached: Bool = false
        ) {
            self.id = id
            self.agent = agent
            self.prompt = prompt
            self.reply = reply
            self.truncated = truncated
            self.promptNotCached = promptNotCached
            self.replyNotCached = replyNotCached
        }

        func sanitized() -> DirectTurnTail {
            let cleanPrompt = CompanionThreadSnapshot.persistableText(
                prompt,
                alreadyNotCached: promptNotCached,
                limit: CompanionThreadSnapshot.maxTextCharacters
            )
            let cleanReply = CompanionThreadSnapshot.persistableText(
                reply,
                alreadyNotCached: replyNotCached,
                limit: CompanionThreadSnapshot.maxTextCharacters
            )
            let cleanAgent: String? = agent.flatMap { value in
                let cleaned = CompanionThreadSnapshot.persistableMetadata(value, limit: 80)
                return cleaned.isEmpty ? nil : cleaned
            }
            return DirectTurnTail(
                id: id,
                agent: cleanAgent,
                prompt: cleanPrompt.text,
                reply: cleanReply.text,
                truncated: (cleanPrompt.notCached && cleanReply.notCached)
                    ? false
                    : (truncated || cleanPrompt.clipped || cleanReply.clipped),
                promptNotCached: cleanPrompt.notCached,
                replyNotCached: cleanReply.notCached
            )
        }
    }

    public struct DirectThreadTail: Codable, Equatable, Sendable {
        public let id: String
        public let title: String
        public let titleNotCached: Bool
        public let agent: String
        public let project: String
        public let readOnly: Bool
        public let savedAt: Date
        public let earlier: Bool
        public let turns: [DirectTurnTail]

        public init(
            id: String,
            title: String,
            titleNotCached: Bool = false,
            agent: String,
            project: String,
            readOnly: Bool,
            savedAt: Date,
            earlier: Bool,
            turns: [DirectTurnTail]
        ) {
            self.id = id
            self.title = title
            self.titleNotCached = titleNotCached
            self.agent = agent
            self.project = project
            self.readOnly = readOnly
            self.savedAt = savedAt
            self.earlier = earlier
            self.turns = turns
        }

        func sanitized() -> DirectThreadTail {
            let cleanTitle = CompanionThreadSnapshot.persistableText(
                title,
                alreadyNotCached: titleNotCached,
                limit: CompanionThreadSnapshot.maxTitleCharacters
            )
            return DirectThreadTail(
                id: id,
                title: cleanTitle.text,
                titleNotCached: cleanTitle.notCached,
                agent: CompanionThreadSnapshot.persistableMetadata(agent, limit: 80),
                project: CompanionThreadSnapshot.persistableMetadata(project, limit: 120),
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

    // MARK: - Structural credential exclusion (H3)

    /// Case-insensitive credential-looking keys and flags whose presence disqualifies a message body from being
    /// persisted to disk at all (stored as `""` + `notCached: true` and re-read from the Mac when online).
    private static let unsafeKeywordSubstrings: [String] = [
        "pass",
        "passwd",
        "password",
        "secret",
        "token",
        "key",
        "auth",
        "authorization",
        "cookie",
        "session",
        "bearer",
        "basic",
        "credential",
        "--user",
        "-u ",
        "-u=",
        "-u\"",
        "-u'",
        "-----begin",
        "-----end",
        "private-lines",
        "putty-user-key-file",
    ]

    /// Structural patterns not covered by simple substring checks (concatenated `-uuser:pass`, short credential
    /// abbreviations `pwd`/`psk`/`sid`, and URL-embedded `scheme://user:pass@host`).
    private static let unsafeStructuralPatterns: [NSRegularExpression] = [
        #"(?:^|[\s;|&])-u[^\s:]+:[^\s]+"#,
        #"(?:^|[^a-z0-9])(?:pwd|psk|sid)(?:$|[^a-z0-9])"#,
        #"://[^\s/@]+:[^\s/@]+@"#,
    ].map { try! NSRegularExpression(pattern: $0) }

    private static let timestampRegex = try! NSRegularExpression(pattern: #"^[0-9T:.Z+-]{1,40}$"#)

    /// Invisible/format scalars stripped before keyword checks so zero-width characters cannot break a keyword match.
    private static let invisibleFormatScalars: Set<UInt32> = [
        0x00AD, 0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF,
    ]

    /// Conservative structural check: returns `true` ONLY when `text` contains no known secret shape, no
    /// credential-looking keyword/flag, and no long high-entropy run. Fails closed on any uncertain body.
    public static func isSafeToPersist(_ text: String) -> Bool {
        guard !text.isEmpty else { return true }
        if CompanionSecretRedactor.containsSecret(text) { return false }

        let stripped = stripInvisibleScalars(text)
        let compat = stripped.precomposedStringWithCompatibilityMapping
        for candidate in [stripped, compat] {
            let asciiLower = CompanionSecretRedactor.jsASCII(candidate).lowercased()
            if unsafeKeywordSubstrings.contains(where: { asciiLower.contains($0) }) {
                return false
            }
            let range = NSRange(asciiLower.startIndex..., in: asciiLower)
            if unsafeStructuralPatterns.contains(where: { $0.firstMatch(in: asciiLower, range: range) != nil }) {
                return false
            }
            if containsHighEntropyRun(candidate) {
                return false
            }
        }
        return true
    }

    private static func stripInvisibleScalars(_ text: String) -> String {
        guard text.unicodeScalars.contains(where: { invisibleFormatScalars.contains($0.value) }) else {
            return text
        }
        return String(String.UnicodeScalarView(text.unicodeScalars.filter { !invisibleFormatScalars.contains($0.value) }))
    }

    /// Detects unlabelled secrets (raw API tokens, hex keys, base64 blobs, random passwords) via character-class
    /// diversity and Shannon entropy.
    static func containsHighEntropyRun(_ text: String) -> Bool {
        let primaryTokens = text.split { ch in
            ch.isWhitespace || ch.isNewline || "\"'`()[]{}<>,;?:&".contains(ch)
        }

        for rawToken in primaryTokens {
            // Check raw token and `name=value` tail (preserving trailing base64 `=`/`==` padding).
            var candidates: [Substring] = [rawToken]
            let eqSplit = rawToken.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: true)
            if eqSplit.count == 2 {
                candidates.append(eqSplit[0])
                candidates.append(eqSplit[1])
            }

            for candidate in candidates {
                let forBase64 = trimEdgePunctuation(candidate, keepEquals: true)
                if looksLikeHighEntropyBase64(forBase64) {
                    return true
                }
                for segment in candidate.split(separator: "/", omittingEmptySubsequences: true) {
                    let clean = trimEdgePunctuation(segment, keepEquals: false)
                    if looksLikeHighEntropyToken(clean) {
                        return true
                    }
                }
            }
        }
        return false
    }

    private static func trimEdgePunctuation(_ value: Substring, keepEquals: Bool) -> Substring {
        let trimSet: Set<Character> = keepEquals ? [".", "!", "?", ",", ";", ":"] : [".", "!", "?", ",", ";", ":", "="]
        var start = value.startIndex
        var end = value.endIndex
        while start < end, trimSet.contains(value[start]) {
            start = value.index(after: start)
        }
        while end > start {
            let prev = value.index(before: end)
            if trimSet.contains(value[prev]) {
                end = prev
            } else {
                break
            }
        }
        return value[start..<end]
    }

    private static func looksLikeHighEntropyBase64(_ token: Substring) -> Bool {
        let count = token.count
        guard count >= 16 else { return false }
        var eqCount = 0
        var hasUpper = false
        var hasLower = false
        var hasDigit = false
        var hasPlusOrSlash = false
        for byte in token.utf8 {
            if byte == 0x3D { // '='
                eqCount += 1
                if eqCount > 2 { return false }
                continue
            }
            if eqCount > 0 { return false } // '=' only allowed as trailing padding
            if byte >= 0x41 && byte <= 0x5A { hasUpper = true }
            else if byte >= 0x61 && byte <= 0x7A { hasLower = true }
            else if byte >= 0x30 && byte <= 0x39 { hasDigit = true }
            else if byte == 0x2B || byte == 0x2F { hasPlusOrSlash = true }
            else { return false }
        }
        let entropy = shannonEntropy(token)
        if eqCount > 0 || hasPlusOrSlash {
            if count >= 16 && (eqCount > 0 || token.contains("+")) {
                return ((hasUpper && hasLower) || (hasDigit && (hasUpper || hasLower))) && entropy >= 3.5
            }
            if count >= 24 {
                return hasUpper && hasLower && hasDigit && entropy >= 3.8
            }
        }
        return false
    }

    private static func looksLikeHighEntropyToken(_ token: Substring) -> Bool {
        let count = token.count
        guard count >= 20 else { return false }

        var hasUpper = false
        var hasLower = false
        var hasDigit = false
        var hasSymbol = false
        var hasHexAlpha = false
        var hexDigits = 0
        var allHexOrDash = true
        var allOpaque = true

        for byte in token.utf8 {
            if byte >= 0x41 && byte <= 0x5A {
                hasUpper = true
                if byte <= 0x46 { hasHexAlpha = true; hexDigits += 1 } else { allHexOrDash = false }
            } else if byte >= 0x61 && byte <= 0x7A {
                hasLower = true
                if byte <= 0x66 { hasHexAlpha = true; hexDigits += 1 } else { allHexOrDash = false }
            } else if byte >= 0x30 && byte <= 0x39 {
                hasDigit = true
                hexDigits += 1
            } else if byte == 0x2D { // '-'
                hasSymbol = true
            } else {
                allHexOrDash = false
                hasSymbol = true
                let isOpaqueSym = byte == 0x5F || byte == 0x2B || byte == 0x2F || byte == 0x3D || byte == 0x2E
                if !isOpaqueSym { allOpaque = false }
            }
        }

        let entropy = shannonEntropy(token)

        // 1. Long hex / UUID-shaped secret (>= 32 hex chars with both digits and a-f).
        if allHexOrDash && hexDigits >= 32 && hasDigit && hasHexAlpha && entropy >= 3.0 {
            return true
        }

        // 2. Mixed high-entropy token/password (>= 20 chars with digits + letters).
        let classCount = (hasUpper ? 1 : 0) + (hasLower ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0)
        if hasDigit && (hasUpper || hasLower) {
            if count >= 20 && classCount >= 3 && entropy >= 3.5 {
                return true
            }
            if count >= 24 && classCount >= 2 && entropy >= 3.5 {
                return true
            }
        }

        // 3. Very long opaque single-token run (e.g. 40+ char unspaced random token).
        if count >= 40 && allOpaque && entropy >= 4.0 {
            return true
        }

        return false
    }

    private static func shannonEntropy(_ value: Substring) -> Double {
        let bytes = value.utf8
        guard !bytes.isEmpty else { return 0 }
        var counts: [UInt8: Int] = [:]
        var total = 0
        for byte in bytes {
            counts[byte, default: 0] += 1
            total += 1
        }
        let n = Double(total)
        var entropy = 0.0
        for count in counts.values {
            let p = Double(count) / n
            entropy -= p * log2(p)
        }
        return entropy
    }

    private static func sanitizeState(_ state: String) -> String? {
        allowedStates.contains(state) ? state : nil
    }

    private static func sanitizeTimestamp(_ value: String) -> String {
        guard !value.isEmpty else { return "" }
        let range = NSRange(value.startIndex..., in: value)
        return timestampRegex.firstMatch(in: value, range: range) != nil ? value : ""
    }

    /// Evaluates whether a message body or title may be written to disk. Any unsafe body becomes `("", false, true)`
    /// so zero bytes of the body are serialized into JSON.
    public static func persistableText(
        _ text: String,
        alreadyNotCached: Bool = false,
        limit: Int = maxTextCharacters
    ) -> (text: String, clipped: Bool, notCached: Bool) {
        if alreadyNotCached || !isSafeToPersist(text) {
            return ("", false, true)
        }
        if text.count > limit, limit > 1 {
            return (String(text.prefix(limit - 1)) + "…", true, false)
        }
        return (text, false, false)
    }

    /// Evaluates small metadata fields (`agent`, `project`, `leadName`). Unsafe values are omitted (`""`).
    private static func persistableMetadata(_ text: String, limit: Int) -> String {
        guard isSafeToPersist(text) else { return "" }
        if text.count > limit, limit > 1 {
            return String(text.prefix(limit - 1)) + "…"
        }
        return text
    }

    /// Returns a copy with every persisted field guaranteed to satisfy length bounds and structural credential exclusion.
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

    /// What is written to disk: the sanitized thread list only. Message bodies (Lead and Direct Chat tails) are never
    /// persisted — no pattern list can prove a free-form message holds no password (`mysql -p…`, `redis-cli -a …`), so
    /// tails live only in the in-memory preview cache and are re-read from the Mac.
    public func persisted() -> CompanionThreadSnapshot {
        CompanionThreadSnapshot(
            machineId: machineId,
            deviceId: deviceId,
            savedAt: savedAt,
            directListSavedAt: directListSavedAt,
            directThreads: directThreads.prefix(Self.maxDirectThreads).map { $0.sanitized() },
            leadTails: [:],
            directTails: [:]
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
            let persisted = Self.persistableText(message.text, limit: Self.maxTextCharacters)
            return MessageTail(
                id: message.id,
                role: message.role,
                text: persisted.text,
                createdAt: Self.sanitizeTimestamp(message.createdAt),
                truncated: persisted.notCached ? false : (message.truncated || persisted.clipped),
                notCached: persisted.notCached
            )
        }
        let cleanTitle = Self.persistableText(title, limit: Self.maxTitleCharacters)
        let cleanLead = Self.persistableMetadata(chat.leadName, limit: 80)
        leadTails[threadKey] = LeadThreadTail(
            threadKey: threadKey,
            title: cleanTitle.text,
            titleNotCached: cleanTitle.notCached,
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
            let prompt = Self.persistableText(turn.prompt, limit: Self.maxTextCharacters)
            let reply = Self.persistableText(turn.reply, limit: Self.maxTextCharacters)
            let agent: String? = turn.agent.flatMap { value in
                let clean = Self.persistableMetadata(value, limit: 80)
                return clean.isEmpty ? nil : clean
            }
            return DirectTurnTail(
                id: turn.id,
                agent: agent,
                prompt: prompt.text,
                reply: reply.text,
                truncated: (prompt.notCached && reply.notCached) ? false : (turn.truncated || prompt.clipped || reply.clipped),
                promptNotCached: prompt.notCached,
                replyNotCached: reply.notCached
            )
        }
        let cleanTitle = Self.persistableText(snapshot.chat.title, limit: Self.maxTitleCharacters)
        directTails[snapshot.chat.id] = DirectThreadTail(
            id: snapshot.chat.id,
            title: cleanTitle.text,
            titleNotCached: cleanTitle.notCached,
            agent: Self.persistableMetadata(snapshot.chat.agent, limit: 80),
            project: Self.persistableMetadata(snapshot.chat.project, limit: 120),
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
        let displayTitle = tail.titleNotCached ? Self.notCachedTitle : tail.title
        let thread = ChatThread(key: threadKey) ?? .lead
        let info: PhoneChatThreadInfo
        switch thread {
        case .lead: info = PhoneChatThreadInfo(kind: "lead", title: displayTitle)
        case .project(let id): info = PhoneChatThreadInfo(kind: "project", project: id, title: displayTitle)
        case .task(let id): info = PhoneChatThreadInfo(kind: "task", task: id, title: displayTitle)
        case .past(let id): info = PhoneChatThreadInfo(kind: "past", title: displayTitle, id: id)
        }
        let messages = tail.messages.map {
            PhoneChatMessage(
                id: $0.id,
                role: $0.role,
                text: $0.notCached ? Self.notCachedMessage : $0.text,
                truncated: $0.truncated,
                createdAt: $0.createdAt
            )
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
            title: tail.titleNotCached ? Self.notCachedTitle : tail.title,
            project: tail.project,
            changed: 0,
            readOnly: tail.readOnly,
            live: nil
        )
        let turns = tail.turns.map {
            DirectTurn(
                id: $0.id,
                agent: $0.agent,
                prompt: $0.promptNotCached ? Self.notCachedMessage : $0.prompt,
                reply: $0.replyNotCached ? Self.notCachedMessage : $0.reply,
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

    private let queue = DispatchQueue(label: "dev.toolroll.snapshot.writer", qos: .utility)
    private var globalWatermark: UInt64 = 0
    private var issued: [String: UInt64] = [:]
    private var committed: [String: UInt64] = [:]

    public init() {}

    func read<T>(_ body: () -> T) -> T { queue.sync(execute: body) }

    /// Claims the next strictly increasing revision for a pairing mutation.
    public func nextRevision(for key: String) -> UInt64 {
        queue.sync {
            let next = max(globalWatermark, max(issued[key, default: 0], committed[key, default: 0])) &+ 1
            issued[key] = next
            return next
        }
    }

    /// Serializes a write for `key` at `revision`. Returns `false` without touching disk if a newer revision has
    /// already been claimed or committed (including a `delete` or `deleteAll`).
    @discardableResult
    public func writeIfCurrent(_ key: String, revision: UInt64, write: () throws -> Bool) rethrows -> Bool {
        try queue.sync {
            let latestIssued = max(globalWatermark, issued[key, default: 0])
            let latestCommitted = max(globalWatermark, committed[key, default: 0])
            guard revision > latestCommitted, revision >= latestIssued else { return false }
            if revision > issued[key, default: 0] { issued[key] = revision }
            let didWrite = try write()
            if didWrite { committed[key] = revision }
            return didWrite
        }
    }

    @discardableResult
    public func writeLatest(_ key: String, write: () throws -> Bool) rethrows -> Bool {
        try queue.sync { try commitLatest(key, write: write) }
    }

    func enqueueLatest(_ key: String, write: @escaping @Sendable () throws -> Bool) -> Task<Bool, Never> {
        let (receipt, completion) = AsyncStream<Bool>.makeStream()
        queue.async { [self] in
            completion.yield((try? commitLatest(key, write: write)) == true)
            completion.finish()
        }
        return Task { await receipt.first(where: { _ in true }) ?? false }
    }

    func commitLatest(_ key: String, write: () throws -> Bool) rethrows -> Bool {
        dispatchPrecondition(condition: .onQueue(queue))
        let next = max(globalWatermark, max(issued[key, default: 0], committed[key, default: 0])) &+ 1
        issued[key] = next
        let didWrite = try write()
        if didWrite { committed[key] = next }
        return didWrite
    }

    /// Serializes deletion for `key`, advancing both revisions so no earlier in-flight write can land afterward.
    public func delete(_ key: String, perform: () -> Void) {
        queue.sync {
            let next = max(globalWatermark, max(issued[key, default: 0], committed[key, default: 0])) &+ 1
            issued[key] = next
            committed[key] = next
            perform()
        }
    }

    /// Serializes wiping every key, advancing the global watermark so no earlier in-flight write for any pairing
    /// can land afterward.
    public func deleteAll(perform: () -> Void) {
        queue.sync {
            let maxSeen = max(globalWatermark, max(issued.values.max() ?? 0, committed.values.max() ?? 0))
            globalWatermark = maxSeen &+ 1
            issued.removeAll()
            committed.removeAll()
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
    /// last committed write) and the pairing has not been tombstoned. Always writes `persisted()`: thread lists, never message bodies.
    @discardableResult
    public func save(_ snapshot: CompanionThreadSnapshot, revision: UInt64) throws -> Bool {
        guard !snapshot.machineId.isEmpty, !snapshot.deviceId.isEmpty, revision > 0 else { return false }
        let key = CompanionPairingTombstones.key(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
        let clean = snapshot.persisted()
        return try writeGate.writeIfCurrent(key, revision: revision) {
            try writeFileIfLive(clean, key: key)
        }
    }

    /// Convenience save that claims a fresh revision atomically under the write gate.
    @discardableResult
    public func save(_ snapshot: CompanionThreadSnapshot) throws -> Bool {
        guard !snapshot.machineId.isEmpty, !snapshot.deviceId.isEmpty else { return false }
        let key = CompanionPairingTombstones.key(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
        let clean = snapshot.persisted()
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
        writeGate.read { readFile(machineId: machineId, deviceId: deviceId) }
    }

    private func readFile(machineId: String, deviceId: String) -> CompanionThreadSnapshot? {
        guard !machineId.isEmpty, !deviceId.isEmpty else { return nil }
        guard let data = try? Data(contentsOf: url(machineId: machineId, deviceId: deviceId)) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        guard let snapshot = try? decoder.decode(CompanionThreadSnapshot.self, from: data),
              snapshot.v == CompanionThreadSnapshot.version
        else {
            // An older file may hold message bodies (version 3 and earlier): remove it rather than leave it on disk.
            try? FileManager.default.removeItem(at: url(machineId: machineId, deviceId: deviceId))
            return nil
        }
        guard snapshot.machineId == machineId, snapshot.deviceId == deviceId else { return nil }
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
        writeGate.deleteAll {
            guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
            for name in names where name.hasPrefix("threads-") {
                try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
            }
        }
    }
}
