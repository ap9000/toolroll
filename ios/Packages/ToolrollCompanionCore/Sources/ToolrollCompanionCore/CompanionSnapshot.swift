import CryptoKit
import Foundation

/// What the phone last saw, kept on disk so a cold launch away from the Mac still shows it under "Last updated" (U11).
/// Keyed by the pairing (machineId + deviceId): a snapshot from another pairing is never shown.
public struct CompanionSnapshot: Codable, Equatable, Sendable {
    public static let version = 1
    /// At most this many opened tasks are kept (the newest).
    public static let maxTasks = 8

    public struct TaskEntry: Codable, Equatable, Sendable {
        public var row: WorkRow?
        public var steps: StepCards?
        public var diff: ResultDiff?
        public var openedAt: Date

        public init(row: WorkRow?, steps: StepCards?, diff: ResultDiff?, openedAt: Date) {
            self.row = row
            self.steps = steps
            self.diff = diff
            self.openedAt = openedAt
        }
    }

    public struct RoadmapNextUpSnapshot: Codable, Equatable, Sendable {
        public struct Item: Codable, Equatable, Sendable {
            public var id: String
            public var title: String
            public var priority: Int
            public var project: String?
            public var needsYou: Bool

            public init(id: String, title: String, priority: Int = 0, project: String? = nil, needsYou: Bool = false) {
                self.id = id
                self.title = title
                self.priority = priority
                self.project = project
                self.needsYou = needsYou
            }
        }

        public var count: Int
        public var items: [Item]

        public init(count: Int, items: [Item]) {
            self.count = count
            self.items = items
        }
    }

    public var v: Int
    public var machineId: String
    public var deviceId: String
    public var savedAt: Date
    public var workspaceLabel: String
    public var consoleUrl: String?
    public var needsCount: Int?
    public var lists: ListPreferences?
    /// Work views by their server name (`needs-you`, `all`, …), page 1 and anything loaded after it.
    public var inbox: [String: InboxPage]
    /// Per-list freshness timestamps for each cached inbox view (`needs-you`, `all`, …); never advanced by unrelated
    /// task/diff/fleet reads. Optional for backward compatibility with existing v1 snapshots on disk.
    public var inboxSavedAt: [String: Date]?
    public var tasks: [String: TaskEntry]
    /// Next-up column digest for the optional Roadmap Next-up widget (scrubbed with the snapshot on unpair).
    public var roadmapNextUp: RoadmapNextUpSnapshot?
    /// Last seen Toolroll update status and timestamp (for calm Restarting continuity across brief restarts).
    public var update: UpdateStatus?
    public var updateSeenAt: Date?

    public init(
        machineId: String, deviceId: String, savedAt: Date, workspaceLabel: String, consoleUrl: String? = nil,
        needsCount: Int? = nil, inbox: [String: InboxPage] = [:], inboxSavedAt: [String: Date]? = nil,
        tasks: [String: TaskEntry] = [:],
        roadmapNextUp: RoadmapNextUpSnapshot? = nil, update: UpdateStatus? = nil, updateSeenAt: Date? = nil
    ) {
        self.v = Self.version
        self.machineId = machineId
        self.deviceId = deviceId
        self.savedAt = savedAt
        self.workspaceLabel = workspaceLabel
        self.consoleUrl = consoleUrl
        self.needsCount = needsCount
        self.inbox = inbox
        self.inboxSavedAt = inboxSavedAt
        self.tasks = tasks
        self.roadmapNextUp = roadmapNextUp
        self.update = update
        self.updateSeenAt = updateSeenAt
    }

    /// Returns the freshness timestamp for one inbox list (`WorkView`), falling back to `savedAt` only for legacy
    /// snapshots that predate per-list `inboxSavedAt`.
    public func updatedAt(for view: WorkView) -> Date? {
        guard inbox[view.rawValue] != nil else { return nil }
        return inboxSavedAt?[view.rawValue] ?? savedAt
    }

    /// Computes combined freshness for the Threads screen from the Direct Chat list timestamp and the `.all` inbox
    /// list timestamp (never global `lastUpdated`).
    public static func threadsUpdatedAt(
        hasDirect: Bool,
        directListSavedAt: Date?,
        hasInbox: Bool,
        inboxUpdatedAt: Date?
    ) -> Date? {
        switch (hasDirect ? directListSavedAt : nil, hasInbox ? inboxUpdatedAt : nil) {
        case let (directDate?, inboxDate?): return min(directDate, inboxDate)
        case let (directDate?, nil): return directDate
        case let (nil, inboxDate?): return inboxDate
        case (nil, nil): return directListSavedAt ?? inboxUpdatedAt
        }
    }

    /// Keeps the newest `maxTasks` opened tasks.
    public mutating func trimTasks() {
        guard tasks.count > Self.maxTasks else { return }
        let keep = tasks.sorted { $0.value.openedAt > $1.value.openedAt }.prefix(Self.maxTasks).map(\.key)
        tasks = tasks.filter { keep.contains($0.key) }
    }
}

/// One snapshot file per pairing in Application Support, written atomically with complete file protection (unreadable
/// while the iPhone is locked), excluded from backups. `deleteAll()` runs on remove, refused, damaged and pair again.
/// Serialized by `writeGate` so an older detached save can never overwrite a newer write or resurrect a deleted pairing.
public struct CompanionSnapshotStore: Sendable {
    public static let sharedWriteGate = CompanionThreadSnapshotWriteGate()

    public let directory: URL
    /// Deleted pairings: a save for one is dropped, atomically with the deletion (it can't come back).
    public let tombstones: CompanionPairingTombstones
    /// Serializes background and synchronous writes and deletes per pairing with monotonic revision checks.
    public let writeGate: CompanionThreadSnapshotWriteGate

    public init(
        directory: URL,
        tombstones: CompanionPairingTombstones = .shared,
        writeGate: CompanionThreadSnapshotWriteGate = CompanionSnapshotStore.sharedWriteGate
    ) {
        self.directory = directory
        self.tombstones = tombstones
        self.writeGate = writeGate
    }

    /// `<Application Support>/CompanionSnapshot`.
    public static func standard() -> CompanionSnapshotStore {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return CompanionSnapshotStore(directory: base.appendingPathComponent("CompanionSnapshot", isDirectory: true))
    }

    static func fileName(machineId: String, deviceId: String) -> String {
        let digest = SHA256.hash(data: Data("\(machineId)\u{0}\(deviceId)".utf8))
        return "snapshot-" + digest.prefix(12).map { String(format: "%02x", $0) }.joined() + ".json"
    }

    private func url(machineId: String, deviceId: String) -> URL {
        directory.appendingPathComponent(Self.fileName(machineId: machineId, deviceId: deviceId))
    }

    /// Claims the next strictly increasing revision for a pairing's snapshot writes.
    public func nextRevision(machineId: String, deviceId: String) -> UInt64 {
        guard !machineId.isEmpty, !deviceId.isEmpty else { return 0 }
        return writeGate.nextRevision(for: CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId))
    }

    /// Saves `snapshot` only if `revision` is still the latest claimed revision for its pairing (and newer than the
    /// last committed write or deletion).
    @discardableResult
    public func save(_ snapshot: CompanionSnapshot, revision: UInt64) throws -> Bool {
        guard !snapshot.machineId.isEmpty, !snapshot.deviceId.isEmpty, revision > 0 else { return false }
        let key = CompanionPairingTombstones.key(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
        return try writeGate.writeIfCurrent(key, revision: revision) {
            try writeSnapshotIfLive(snapshot, key: key)
        }
    }

    public func save(_ snapshot: CompanionSnapshot) throws {
        let key = CompanionPairingTombstones.key(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
        _ = try writeGate.writeLatest(key) {
            try writeSnapshotIfLive(snapshot, key: key)
        }
    }

    private func writeSnapshotIfLive(_ snapshot: CompanionSnapshot, key: String) throws -> Bool {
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

    /// The pairing's snapshot, or nil (none, unreadable, another pairing's, another version).
    public func load(machineId: String, deviceId: String) -> CompanionSnapshot? {
        guard let data = try? Data(contentsOf: url(machineId: machineId, deviceId: deviceId)) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        guard let snapshot = try? decoder.decode(CompanionSnapshot.self, from: data),
              snapshot.v == CompanionSnapshot.version,
              snapshot.machineId == machineId, snapshot.deviceId == deviceId
        else { return nil }
        return snapshot
    }

    /// Removes one pairing's snapshot (the other Macs' stay).
    public func delete(machineId: String, deviceId: String) {
        let key = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)
        writeGate.delete(key) {
            tombstones.bury(key) {
                try? FileManager.default.removeItem(at: url(machineId: machineId, deviceId: deviceId))
            }
        }
    }

    /// Removes every snapshot (any pairing).
    public func deleteAll() {
        writeGate.deleteAll {
            guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
            for name in names where name.hasPrefix("snapshot-") {
                try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
            }
        }
    }
}

public struct CompanionLaunchSnapshot: Sendable {
    public let workspace: CompanionSnapshot?
    public let book: CompanionChatBook
    public let threads: CompanionThreadSnapshot?

    public static func load(machineId: String, deviceId: String,
                            snapshots: CompanionSnapshotStore = .standard(),
                            books: CompanionChatBookStore = .standard(),
                            threads: CompanionThreadSnapshotStore = .standard()) async -> Self? {
        async let workspace = snapshots.load(machineId: machineId, deviceId: deviceId)
        async let book = books.readableBook(machineId: machineId, deviceId: deviceId)
        async let list = threads.load(machineId: machineId, deviceId: deviceId)
        let values = await (workspace, book, list)
        let scope = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId)
        guard let saved = values.1, !books.tombstones.isBuried(scope),
              !threads.tombstones.isBuried(scope), !snapshots.tombstones.isBuried(scope) else { return nil }
        return Self(workspace: values.0, book: saved, threads: values.2)
    }
}

// MARK: - Handoff

public enum CompanionHandoff {
    /// `consoleUrl` + `/t/<taskId>` for Handoff (U12), only for a plain http(s) origin with no path, credentials, query
    /// or fragment, and a task id of safe characters.
    public static func taskURL(consoleUrl: String?, taskId: String) -> URL? {
        guard let consoleUrl, consoleUrl.utf8.count <= 200,
              let base = URLComponents(string: consoleUrl),
              let scheme = base.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = base.host, !host.isEmpty,
              base.user == nil, base.password == nil, base.query == nil, base.fragment == nil,
              base.path.isEmpty || base.path == "/",
              CompanionTaskId.valid(taskId) != nil
        else { return nil }
        var c = URLComponents()
        c.scheme = scheme
        c.host = host
        c.port = base.port
        c.path = "/t/\(taskId)"
        return c.url
    }
}
