import CryptoKit
import Foundation
import ToolrollShared

public struct AnswerDraftID: Codable, Hashable, Sendable {
    /// `message`: words for the agent working on `run`, not an answer to a question.
    public enum Kind: String, Codable, Sendable { case live, decision, message }
    public let task: String
    public let run: Int
    public let kind: Kind
    public let id: Int
    public let digest: String

    public init(task: String, run: Int, kind: Kind, id: Int, digest: String = "") {
        self.task = task
        self.run = run
        self.kind = kind
        self.id = id
        self.digest = digest
    }
}

/// One line comment drafted on a result's diff.
public struct DiffDraftComment: Codable, Equatable, Sendable {
    public let key: DiffLineKey
    public var note: String
    /// The line's text, shown with the comment.
    public let quote: String

    public init(key: DiffLineKey, note: String, quote: String) {
        self.key = key
        self.note = note
        self.quote = quote
    }
}

/// What one result's review keeps on this phone: its line comments, the overall note, and a send back whose outcome
/// isn't known (kept with its idempotency key, so a retry after a restart can't file a second revision).
public struct DiffDraftEntry: Codable, Equatable, Sendable {
    public var comments: [DiffDraftComment]
    public var note: String
    public var pending: TaskReviseRequest?
    public var savedAt: Date
    /// The app put text of its own in `note`.
    public var filledIn: Bool?

    public init(comments: [DiffDraftComment] = [], note: String = "", pending: TaskReviseRequest? = nil, savedAt: Date, filledIn: Bool? = nil) {
        self.filledIn = filledIn
        self.comments = comments
        self.note = note
        self.pending = pending
        self.savedAt = savedAt
    }

    public var isEmpty: Bool { comments.isEmpty && note.isEmpty && pending == nil }
}

/// The diff reviews drafted for one pairing, by `task#run`. Never sent anywhere; a review goes out only on a tap.
public struct CompanionDiffDraftBook: Codable, Equatable, Sendable {
    public static let version = 1
    /// At most this many results keep drafts (the oldest saved go first).
    public static let maxEntries = 24

    public var v: Int
    public var machineId: String
    public var deviceId: String
    public var entries: [String: DiffDraftEntry]
    public var answers: [AnswerDraftID: String]?

    public init(machineId: String, deviceId: String) {
        v = Self.version
        self.machineId = machineId
        self.deviceId = deviceId
        entries = [:]
    }

    public static func key(task: String, run: Int) -> String { "\(task)#\(run)" }

    public func entry(task: String, run: Int) -> DiffDraftEntry? { entries[Self.key(task: task, run: run)] }

    /// Keeps `entry` for the result (an empty one removes it), within `maxEntries`.
    public mutating func set(_ entry: DiffDraftEntry, task: String, run: Int) {
        let key = Self.key(task: task, run: run)
        if entry.isEmpty { entries.removeValue(forKey: key); return }
        entries[key] = entry
        guard entries.count > Self.maxEntries else { return }
        let keep = Set(entries.sorted { $0.value.savedAt > $1.value.savedAt }.prefix(Self.maxEntries).map(\.key))
        entries = entries.filter { keep.contains($0.key) }
    }
}

/// One draft file per pairing in Application Support, written atomically with complete file protection and excluded
/// from backups (as the Lead tab's book is, CompanionChatBookStore). `delete` runs when the pairing is forgotten.
public struct CompanionDiffDraftStore: Sendable {
    public let directory: URL
    /// Deleted pairings: a save for one is dropped, atomically with the deletion (it can't come back).
    public let tombstones: CompanionPairingTombstones

    public init(directory: URL, tombstones: CompanionPairingTombstones = .shared) {
        self.directory = directory
        self.tombstones = tombstones
    }

    public static func standard() -> CompanionDiffDraftStore {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return CompanionDiffDraftStore(directory: base.appendingPathComponent("CompanionReview", isDirectory: true))
    }

    static func fileName(machineId: String, deviceId: String) -> String {
        let digest = SHA256.hash(data: Data("\(machineId)\u{0}\(deviceId)".utf8))
        return "review-" + digest.prefix(12).map { String(format: "%02x", $0) }.joined() + ".json"
    }

    private func url(machineId: String, deviceId: String) -> URL {
        directory.appendingPathComponent(Self.fileName(machineId: machineId, deviceId: deviceId))
    }

    public func save(_ book: CompanionDiffDraftBook) throws {
        var book = book
        book.answers = book.answers?.filter { !SecretText.mayHoldKey($0.value) }
        let key = CompanionPairingTombstones.key(machineId: book.machineId, deviceId: book.deviceId)
        try tombstones.ifLive(key) {
            let target = url(machineId: book.machineId, deviceId: book.deviceId)
            if book.entries.isEmpty, book.answers?.isEmpty != false {
                do { try FileManager.default.removeItem(at: target) }
                catch let error as CocoaError where error.code == .fileNoSuchFile { return }
                return
            }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .millisecondsSince1970
            let data = try encoder.encode(book)
            var file = target
            #if os(iOS)
            try data.write(to: file, options: [.atomic, .completeFileProtection])
            #else
            try data.write(to: file, options: [.atomic])
            #endif
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? file.setResourceValues(values)
        }
    }

    /// The pairing's drafts, or an empty book (none, unreadable, another pairing's, another version).
    public func load(machineId: String, deviceId: String) -> CompanionDiffDraftBook {
        (try? read(machineId: machineId, deviceId: deviceId))
            ?? CompanionDiffDraftBook(machineId: machineId, deviceId: deviceId)
    }

    // A locked or unreadable book must never be treated as an empty starting point for a write.
    fileprivate func read(machineId: String, deviceId: String) throws -> CompanionDiffDraftBook {
        let data: Data
        do { data = try Data(contentsOf: url(machineId: machineId, deviceId: deviceId)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return CompanionDiffDraftBook(machineId: machineId, deviceId: deviceId)
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        let book = try decoder.decode(CompanionDiffDraftBook.self, from: data)
        guard book.v == CompanionDiffDraftBook.version, book.machineId == machineId, book.deviceId == deviceId
        else { throw CocoaError(.fileReadCorruptFile) }
        return book
    }

    /// One result's drafts for the pairing.
    public func entry(machineId: String, deviceId: String, task: String, run: Int) -> DiffDraftEntry? {
        load(machineId: machineId, deviceId: deviceId).entry(task: task, run: run)
    }

    /// Keeps one result's drafts (an empty entry removes them), reading the book fresh so other results' stay.
    public func update(machineId: String, deviceId: String, task: String, run: Int, entry: DiffDraftEntry) throws {
        var book = try read(machineId: machineId, deviceId: deviceId)
        book.set(entry, task: task, run: run)
        try save(book)
    }

    /// Removes one pairing's drafts (the other Macs' stay).
    public func delete(machineId: String, deviceId: String) {
        tombstones.bury(CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)) {
            try? FileManager.default.removeItem(at: url(machineId: machineId, deviceId: deviceId))
        }
    }

    /// Removes every pairing's drafts.
    public func deleteAll() {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasPrefix("review-") {
            try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
        }
    }
}

/// All open reviews for a pairing share one book. Neither composer guarantees a close callback,
/// so edits write through immediately and only failed writes need a lifecycle retry.
@MainActor
public final class CompanionDiffDraftWriter {
    private let store: CompanionDiffDraftStore
    private var books: [String: CompanionDiffDraftBook] = [:]
    private var dirty: Set<String> = []
    private var held = [String: Set<AnswerDraftID>]()

    public init(store: CompanionDiffDraftStore) { self.store = store }

    private func book(machineId: String, deviceId: String) throws -> CompanionDiffDraftBook {
        let scope = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)
        guard !store.tombstones.isBuried(scope) else { throw CompanionMacRoutingError.notActive }
        if let cached = books[scope] { return cached }
        let loaded = try store.read(machineId: machineId, deviceId: deviceId)
        for (id, text) in loaded.answers ?? [:] where SecretText.mayHoldKey(text) {
            held[scope, default: []].insert(id)
        }
        books[scope] = loaded
        return loaded
    }

    public func entry(machineId: String, deviceId: String, task: String, run: Int) throws -> DiffDraftEntry? {
        try book(machineId: machineId, deviceId: deviceId).entry(task: task, run: run)
    }

    public func update(machineId: String, deviceId: String, task: String, run: Int, entry: DiffDraftEntry) throws {
        let scope = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)
        _ = try book(machineId: machineId, deviceId: deviceId)
        books[scope]?.set(entry, task: task, run: run)
        dirty.insert(scope)
        try flush(scope)
    }

    public func answers(machineId: String, deviceId: String) throws -> [AnswerDraftID: String] {
        try book(machineId: machineId, deviceId: deviceId).answers ?? [:]
    }

    public func saveAnswer(_ text: String, for id: AnswerDraftID, machineId: String, deviceId: String) throws {
        let scope = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)
        var answers = try self.answers(machineId: machineId, deviceId: deviceId)
        if text.isEmpty { held[scope]?.remove(id) }
        else if SecretText.mayHoldKey(text) { held[scope, default: []].insert(id) }
        answers[id] = text.isEmpty ? nil : text
        books[scope]?.answers = answers
        dirty.insert(scope)
        try flush(scope)
    }

    private func flush(_ scope: String) throws {
        guard var book = books[scope] else { return }
        if let keys = held[scope] { book.answers = book.answers?.filter { !keys.contains($0.key) } }
        try store.save(book)
        dirty.remove(scope)
    }

    public func flushAll() {
        for scope in dirty { try? flush(scope) }
    }

    public func forget(machineId: String, deviceId: String) {
        let scope = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)
        dirty.remove(scope)
        held[scope] = nil
        books[scope] = nil
        store.delete(machineId: machineId, deviceId: deviceId)
    }

    public func releaseSavedBooks() {
        books = books.filter { dirty.contains($0.key) || held[$0.key]?.isEmpty == false }
    }
}
