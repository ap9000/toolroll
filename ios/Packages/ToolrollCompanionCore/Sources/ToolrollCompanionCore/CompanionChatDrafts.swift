import CryptoKit
import Foundation
import class ToolrollShared.CanvasPageDraftStore

/// A thread the person opened recently (the thread switcher lists them).
public struct ChatRecentThread: Codable, Equatable, Sendable, Identifiable {
    public let thread: ChatThread
    public var title: String
    public var openedAt: Date

    public var id: String { thread.key }

    public init(thread: ChatThread, title: String, openedAt: Date) {
        self.thread = thread
        self.title = title
        self.openedAt = openedAt
    }
}

/// What the Lead tab keeps for one pairing: unsent drafts per thread, sends the Mac hasn't shown yet (with their
/// idempotency keys), recently opened threads, and the last conversation read per thread (shown read-only and marked
/// stale while the Mac can't be reached). Never sent anywhere; a draft goes out only on a tap.
public struct CompanionChatBook: Codable, Equatable, Sendable {
    public static let version = 1
    /// At most this many threads keep a cached conversation, and this many are listed as recent.
    public static let maxCachedThreads = 6
    public static let maxRecentThreads = 12

    public var v: Int
    public var machineId: String
    public var deviceId: String
    public var drafts: [String: String]
    public var homeDraft: String? {
        didSet { note(homeDraft, in: Self.home) }
    }
    private static let home = "home"
    /// The boxes that have held something like a key since they were last empty. Nothing of theirs is written down.
    public private(set) var held: Set<String> = []
    // Local to this pairing. Keep the quoted lines and a digest, never a second copy of the patch.
    public private(set) var directQuotes: [String: [String: Data]]?

    public mutating func rememberQuote(_ quote: String, diff: DirectDiff, thread: String) {
        guard let stamp = diff.previewStamp else { return }
        if directQuotes == nil { directQuotes = [:] }
        if directQuotes?[thread]?[quote] == nil { directQuotes?[thread, default: [:]][quote] = stamp }
    }

    public func checkingQuotes(in message: String, thread: String, latest: DirectDiff) -> String {
        guard let quotes = directQuotes?[thread] else { return message }
        let stamp = latest.previewStamp
        let warning = "The diff changed since this comment.\n"
        var checked = message
        for (quote, original) in quotes where original != stamp && !checked.contains(warning + quote) {
            checked = checked.replacingOccurrences(of: quote, with: warning + quote)
        }
        return checked
    }

    /// Transfer only for review. The existing conversation owns attachments and delivery.
    public mutating func moveHomeDraftToLead() {
        guard let homeDraft, !homeDraft.isEmpty else { return }
        let key = ChatThread.lead.key
        let prior = drafts[key].map { $0 + "\n" } ?? ""
        setDraft(prior + homeDraft, for: key)
        if held.contains(Self.home) { hold(key) }
        self.homeDraft = nil
    }

    private enum CodingKeys: String, CodingKey { case v, machineId, deviceId, drafts, homeDraft, directQuotes, outbox, recents, chats }

    /// Puts a message in the outbox. One from a box that held a key isn't written down either.
    public mutating func send(_ entry: ChatOutboxEntry, from box: String? = nil) {
        var entry = entry
        if box.map(held.contains) == true || SecretText.mayHoldKey(entry.text) { entry.heldKey = true }
        outbox.append(entry)
    }

    /// Takes a message back out to change it.
    public mutating func takeBack(_ entry: ChatOutboxEntry, to box: String) {
        outbox.removeAll { $0.key == entry.key }
        setDraft(entry.text, for: box)
        if entry.heldKey { hold(box) }
    }

    public var outbox: [ChatOutboxEntry]
    public var recents: [ChatRecentThread]
    public var chats: [String: CachedChat]

    public struct CachedChat: Codable, Equatable, Sendable {
        public var chat: PhoneChat
        public var savedAt: Date

        public init(chat: PhoneChat, savedAt: Date) {
            self.chat = chat
            self.savedAt = savedAt
        }
    }

    public init(machineId: String, deviceId: String) {
        v = Self.version
        self.machineId = machineId
        self.deviceId = deviceId
        drafts = [:]
        outbox = []
        recents = []
        chats = [:]
    }

    public mutating func setDraft(_ text: String, for threadKey: String) {
        if threadKey.hasPrefix("direct:"), let quotes = directQuotes?[String(threadKey.dropFirst(7))] {
            let kept = quotes.filter { text.contains($0.key) }
            directQuotes?[String(threadKey.dropFirst(7))] = kept.isEmpty ? nil : kept
        }
        drafts[threadKey] = text.isEmpty ? nil : text
        note(text, in: threadKey)
    }

    public mutating func hold(_ box: String) { held.insert(box) }

    /// Emptying a box is what lifts it. Taking the key out doesn't: a part of it may still be there.
    private mutating func note(_ text: String?, in box: String) {
        if text?.isEmpty != false { held.remove(box) } else if let text, SecretText.mayHoldKey(text) { hold(box) }
    }

    /// An older version may have written a key down.
    mutating func noteKeys() {
        for (box, text) in drafts { note(text, in: box) }
        note(homeDraft, in: Self.home)
        for index in outbox.indices where SecretText.mayHoldKey(outbox[index].text) { outbox[index].heldKey = true }
    }

    /// What may be written down: a draft or a waiting message that has held a key stays on screen and in memory only.
    public var withoutKeys: Self {
        var kept = self
        kept.drafts = drafts.filter { !held.contains($0.key) }
        kept.directQuotes = directQuotes?.filter { !held.contains("direct:" + $0.key) }
        if held.contains(Self.home) { kept.homeDraft = nil }
        kept.outbox = outbox.map { $0.heldKey ? $0.withoutText : $0 }
        return kept
    }

    public mutating func noteOpened(_ thread: ChatThread, title: String, at now: Date) {
        recents.removeAll { $0.thread == thread }
        recents.insert(ChatRecentThread(thread: thread, title: title, openedAt: now), at: 0)
        if recents.count > Self.maxRecentThreads { recents = Array(recents.prefix(Self.maxRecentThreads)) }
    }

    public mutating func cache(_ chat: PhoneChat, for threadKey: String, at now: Date) {
        chats[threadKey] = CachedChat(chat: chat, savedAt: now)
        guard chats.count > Self.maxCachedThreads else { return }
        let keep = Set(chats.sorted { $0.value.savedAt > $1.value.savedAt }.prefix(Self.maxCachedThreads).map(\.key))
        chats = chats.filter { keep.contains($0.key) }
    }

    public func nextRetry(excluding inFlight: Set<String>) -> ChatOutboxEntry? {
        outbox.first { $0.state == .sending && !inFlight.contains($0.key) }
    }

    /// Ambiguous sends past the retry horizon stop retrying and ask the person to check the conversation.
    @discardableResult
    public mutating func expireRetries(now: Date) -> Bool {
        var changed = false
        for index in outbox.indices where outbox[index].state == .sending && !outbox[index].withinRetryHorizon(now: now) {
            outbox[index].state = .unconfirmed
            changed = true
        }
        return changed
    }
}

/// One book file per pairing in Application Support, written atomically with complete file protection, excluded from
/// backups. `deleteAll()` runs when the pairing is forgotten. Serialized by `writeGate` so an older detached save
/// can never overwrite a newer synchronous save or resurrect a deleted pairing.
public struct CompanionChatBookStore: Sendable {
    public static let sharedWriteGate = CompanionThreadSnapshotWriteGate()

    public let directory: URL
    /// Deleted pairings: a save for one is dropped, atomically with the deletion (it can't come back).
    public let tombstones: CompanionPairingTombstones
    /// Serializes background and synchronous writes and deletes per pairing with monotonic revision checks.
    public let writeGate: CompanionThreadSnapshotWriteGate

    public init(
        directory: URL,
        tombstones: CompanionPairingTombstones = .shared,
        writeGate: CompanionThreadSnapshotWriteGate = CompanionChatBookStore.sharedWriteGate
    ) {
        self.directory = directory
        self.tombstones = tombstones
        self.writeGate = writeGate
    }

    public static func standard() -> CompanionChatBookStore {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return CompanionChatBookStore(directory: base.appendingPathComponent("CompanionChat", isDirectory: true))
    }

    static func fileName(machineId: String, deviceId: String) -> String {
        let digest = SHA256.hash(data: Data("\(machineId)\u{0}\(deviceId)".utf8))
        return "chat-" + digest.prefix(12).map { String(format: "%02x", $0) }.joined() + ".json"
    }

    private func url(machineId: String, deviceId: String) -> URL {
        directory.appendingPathComponent(Self.fileName(machineId: machineId, deviceId: deviceId))
    }

    private func pageDirectory(_ scope: String) -> URL {
        let name = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent("chat-pages-" + name, isDirectory: true)
    }

    @MainActor public func pageDrafts(scope: String) -> CanvasPageDraftStore {
        CanvasPageDraftStore(directory: pageDirectory(scope)) { try tombstones.ifLive(scope, write: $0) }
    }

    /// Claims the next strictly increasing revision for a pairing's chat book writes.
    public func nextRevision(machineId: String, deviceId: String) -> UInt64 {
        guard !machineId.isEmpty, !deviceId.isEmpty else { return 0 }
        return writeGate.nextRevision(for: CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId))
    }

    /// Saves `kept` only if `revision` is still the latest claimed revision for its pairing (and newer than the
    /// last committed write or deletion). Returns `true` if written, `false` if superseded or tombstoned.
    @discardableResult
    public func save(_ kept: CompanionChatBook, revision: UInt64) throws -> Bool {
        guard !kept.machineId.isEmpty, !kept.deviceId.isEmpty, revision > 0 else { return false }
        let book = kept.withoutKeys
        let key = CompanionPairingTombstones.key(machineId: book.machineId, deviceId: book.deviceId)
        return try writeGate.writeIfCurrent(key, revision: revision) {
            try writeBookIfLive(book, key: key)
        }
    }

    public func enqueue(_ book: CompanionChatBook) -> Task<Bool, Never> {
        guard !book.machineId.isEmpty, !book.deviceId.isEmpty else { return Task { false } }
        let key = CompanionPairingTombstones.key(machineId: book.machineId, deviceId: book.deviceId)
        return writeGate.enqueueLatest(key) { try writeBookIfLive(book.withoutKeys, key: key) }
    }

    /// Synchronous latest save: claims a fresh revision atomically under the write gate so no earlier detached
    /// save can overwrite it afterwards.
    public func save(_ kept: CompanionChatBook) throws {
        let book = kept.withoutKeys
        let key = CompanionPairingTombstones.key(machineId: book.machineId, deviceId: book.deviceId)
        _ = try writeGate.writeLatest(key) {
            try writeBookIfLive(book, key: key)
        }
    }

    private func writeBookIfLive(_ book: CompanionChatBook, key: String) throws -> Bool {
        try tombstones.ifLive(key) {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .millisecondsSince1970
            let data = try encoder.encode(book)
            var target = url(machineId: book.machineId, deviceId: book.deviceId)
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

    /// The pairing's book, or an empty one (none, unreadable, another pairing's, another version).
    public func load(machineId: String, deviceId: String) -> CompanionChatBook {
        readableBook(machineId: machineId, deviceId: deviceId) ?? CompanionChatBook(machineId: machineId, deviceId: deviceId)
    }

    /// A missing book is new. A damaged or locked one may hold a draft that a handoff must not replace.
    public func readableBook(machineId: String, deviceId: String) -> CompanionChatBook? {
        writeGate.read { readFile(machineId: machineId, deviceId: deviceId) }
    }

    private func readFile(machineId: String, deviceId: String) -> CompanionChatBook? {
        let data: Data
        do { data = try Data(contentsOf: url(machineId: machineId, deviceId: deviceId)) }
        catch CocoaError.fileReadNoSuchFile { return CompanionChatBook(machineId: machineId, deviceId: deviceId) }
        catch { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        guard let book = try? decoder.decode(CompanionChatBook.self, from: data),
              book.v == CompanionChatBook.version, book.machineId == machineId, book.deviceId == deviceId
        else { return nil }
        var noted = book
        noted.noteKeys()
        if noted != book {
            let key = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)
            _ = try? writeGate.commitLatest(key) { try writeBookIfLive(noted.withoutKeys, key: key) }
        }
        return noted
    }

    /// Removes one pairing's book: its drafts, sends and cached conversations (the other Macs' stay).
    public func delete(machineId: String, deviceId: String) {
        let scope = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)
        writeGate.delete(scope) {
            tombstones.bury(scope) {
                try? FileManager.default.removeItem(at: pageDirectory(scope))
                try? FileManager.default.removeItem(at: url(machineId: machineId, deviceId: deviceId))
            }
        }
    }

    /// Removes every book (any pairing).
    public func deleteAll() {
        writeGate.deleteAll {
            guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
            for name in names where name.hasPrefix("chat-") {
                try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
            }
        }
    }
}

// MARK: - Access refusals (review round 2)

/// What an authorization refusal from the Mac takes away. A refused thread's words must not stay on screen or on disk:
/// not after a delayed read that started before the refusal, and not on the next offline launch.
public enum ChatAccessRefusal: Equatable, Sendable {
    /// The account is a viewer now: every conversation goes.
    case notApprover
    /// This conversation is gone for this account (`not_found` from a read, or a watch the Mac ended with `not_found`
    /// or `denied` because access changed).
    case thread

    /// The refusal a read or watch error code means, or nil for anything that isn't one (offline, a timeout…).
    public static func of(code: String) -> ChatAccessRefusal? {
        switch code {
        case ChatErrorCode.notApprover: return .notApprover
        case ChatErrorCode.notFound, ChatErrorCode.denied: return .thread
        default: return nil
        }
    }
}

extension ChatErrorCode {
    /// A watch the Mac ended because the account lost sight of it (it sends `not_found` today; `denied` is accepted too).
    public static let denied = "denied"
}

extension CompanionChatBook {
    /// Every key a refused conversation is known by here: the keys named, the canonical key the Mac reported for any of
    /// them (a task's family root), and every cached alias whose conversation has one of those canonical keys (two tasks of
    /// one family both cache the root's conversation).
    public func refusedKeys(_ threadKeys: Set<String>) -> Set<String> {
        var canonical = threadKeys
        for key in threadKeys { if let reported = chats[key]?.chat.key { canonical.insert(reported) } }
        var keys = canonical
        for (key, cached) in chats where canonical.contains(cached.chat.key) { keys.insert(key) }
        return keys
    }

    /// Removes what a refusal takes away: the cached conversations (all of them, or the refused thread's under every key
    /// it is known by), those threads in the recent list, and any send still retrying there — it stops and says why.
    /// Drafts stay: they are the person's own words and never leave the phone without a tap. Returns the keys refused.
    @discardableResult
    public mutating func forget(_ refusal: ChatAccessRefusal, threadKeys: Set<String>) -> Set<String> {
        let reason = refusal == .notApprover
            ? "The lead talks with approvers. Ask an approver to change your role."
            : "This conversation isn't available to you any more."
        let keys = refusal == .notApprover ? refusedKeys(threadKeys).union(chats.keys) : refusedKeys(threadKeys)
        let gone: (String) -> Bool = { refusal == .notApprover || keys.contains($0) }
        chats = chats.filter { !gone($0.key) }
        recents.removeAll { gone($0.thread.key) }
        for index in outbox.indices where gone(outbox[index].threadKey) && outbox[index].state == .sending {
            outbox[index].state = .notSent(reason: reason)
        }
        return keys
    }
}

extension ChatAccessRefusal {
    /// Whether a refusal reaches what is on screen: a viewer refusal always does; a thread's only when the screen shows
    /// one of the refused keys. A send refused for another thread (answered late) leaves the shown thread alone.
    public func affects(screenKeys: Set<String>, refused: Set<String>) -> Bool {
        self == .notApprover || !screenKeys.isDisjoint(with: refused)
    }
}

/// Which reads may still land: every read takes a ticket; a refusal (or a thread switch) invalidates every ticket
/// taken before it, so a read that was already in flight can't put refused content back.
/// Also tracks monotonic read acceptance/commit and transient failure staleness so a passing failure
/// preserves an already-read (or buffered) conversation as stale while a refusal clears it immediately.
public struct ChatReadGate: Equatable, Sendable {
    public enum FailureDisposition: Equatable, Sendable {
        case ignore
        case dropAndFail
        case keepBufferedAndMarkStale
    }

    public private(set) var generation = 0
    public private(set) var readNumber = 0
    public private(set) var acceptedRead = 0
    public private(set) var appliedRead = 0
    public private(set) var latestTransientFailureRead = 0

    public var hasPendingBuffered: Bool { acceptedRead > appliedRead }

    public init() {}

    public func ticket() -> Int { generation }

    public mutating func invalidate() {
        generation += 1
        acceptedRead = readNumber
        appliedRead = readNumber
        latestTransientFailureRead = 0
    }

    public func admits(_ ticket: Int) -> Bool { ticket == generation }

    public mutating func beginRead(ticket: Int) -> Int? {
        guard admits(ticket) else { return nil }
        readNumber += 1
        return readNumber
    }

    public mutating func acceptRead(_ number: Int, ticket: Int) -> Bool {
        guard admits(ticket), number > acceptedRead else { return false }
        acceptedRead = number
        return true
    }

    public mutating func commitRead(_ number: Int, ticket: Int) -> (commit: Bool, markStale: Bool) {
        guard admits(ticket), number == acceptedRead, number > appliedRead else { return (false, false) }
        appliedRead = number
        return (true, latestTransientFailureRead > number)
    }

    public mutating func handleFailure(
        _ number: Int,
        ticket: Int,
        isRefusal: Bool,
        isUnsupported: Bool,
        hasShown: Bool
    ) -> FailureDisposition {
        guard admits(ticket) else { return .ignore }
        if isRefusal { return .dropAndFail }
        guard number > acceptedRead else { return .ignore }
        if isUnsupported { return .dropAndFail }
        latestTransientFailureRead = max(latestTransientFailureRead, number)
        return (hasShown || hasPendingBuffered) ? .keepBufferedAndMarkStale : .dropAndFail
    }
}

/// Shared availability predicate for Lead Chat Send, Retry, Stop, and Card actions so displayed controls and model
/// guards always enforce the exact same condition (preventing enabled-looking no-op buttons when stale or offline).
public struct LeadChatAvailability: Equatable, Sendable {
    public let canSend: Bool
    public let canRetry: Bool
    public let canStop: Bool
    public let canActOnCards: Bool

    public init(
        canRunActions: Bool,
        stale: Bool,
        blocked: Bool,
        chatCanSend: Bool,
        isStreaming: Bool,
        supportsChatCards: Bool
    ) {
        let liveConnected = canRunActions && !stale
        self.canSend = liveConnected && !blocked && chatCanSend
        self.canRetry = self.canSend
        self.canStop = liveConnected && isStreaming
        self.canActOnCards = liveConnected && supportsChatCards
    }
}

private extension DirectDiff {
    var previewStamp: Data? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        guard let data = try? encoder.encode(files) else { return nil }
        return Data(SHA256.hash(data: data))
    }
}
