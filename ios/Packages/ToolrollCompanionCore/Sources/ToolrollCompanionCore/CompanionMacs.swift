import CryptoKit
import Foundation
import Security

// Several Macs on one iPhone. Each paired Mac has its own slot: its own record, its own three transport keys in the
// keychain, its own snapshot, chat book and Canvas images (all keyed by its machineId + deviceId), its own approval keys
// and its own connection. Every request is addressed to exactly one slot and goes out only on that slot's session.

/// One Mac this iPhone is paired with.
public struct PairedMac: Codable, Equatable, Sendable, Identifiable {
    /// A random id made on this iPhone when the Mac was paired (never the Mac's ids, so it can travel to a widget).
    public let id: String
    public var record: PairedWorkspaceRecord
    /// The name the Mac's last hello gave (nil until one arrives: the record's own label is used).
    public var label: String?
    /// The keychain account prefix of this slot's three keys. Empty only for the pairing migrated from the one-Mac
    /// layout, whose keys stay where that layout wrote them; every new pairing gets `mac.<id>.`.
    public let keyPrefix: String
    /// When this Mac was last the one on screen (the switcher lists the most recent first).
    public var lastUsedAt: Date

    public init(id: String, record: PairedWorkspaceRecord, label: String?, keyPrefix: String, lastUsedAt: Date) {
        self.id = id
        self.record = record
        self.label = label
        self.keyPrefix = keyPrefix
        self.lastUsedAt = lastUsedAt
    }

    public var displayLabel: String {
        let name = (label ?? record.workspaceLabel).trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? "Your Mac" : name
    }

    /// The scope the snapshot, chat book and Canvas images of this pairing are kept under.
    public var scope: String { "\(record.machineId)\u{0}\(record.deviceId)" }

    /// This slot's keychain accounts, in `CompanionPairingStore.keyNames` order.
    public var keyAccounts: [String] { CompanionPairingStore.keyNames.map { keyPrefix + $0 } }

    /// The same Mac and workspace (a pairing again replaces the older slot).
    public func isSameMac(as other: PairedWorkspaceRecord) -> Bool {
        record.workspaceId == other.workspaceId && record.machineId == other.machineId
    }
}

/// What the store keeps in settings: every paired Mac and the one on screen.
public struct CompanionMacsLayout: Codable, Equatable, Sendable {
    public static let version = 2
    public var v: Int
    public var macs: [PairedMac]
    public var active: String?
    /// The migration receipt: the SHA-256 (hex) of the one-Mac record this layout took over. Written in the same durable
    /// write as the migrated slot, so the old settings are removed only once the layout holding them is on disk.
    public var migrated: String?

    public init(macs: [PairedMac] = [], active: String? = nil, migrated: String? = nil) {
        v = Self.version
        self.macs = macs
        self.active = active
        self.migrated = migrated
    }
}

/// What reading the saved layout found.
public enum CompanionLayoutRead: Equatable, Sendable {
    case absent
    case data(Data)
    /// It exists but couldn't be read (damaged, protected, a folder in its place): never overwritten.
    case unreadable
}

/// Where the layout lives. `write` returns only once the bytes are durable (UserDefaults persists asynchronously, so it
/// can't be the migration boundary).
public protocol CompanionLayoutStorage: AnyObject {
    func read() -> CompanionLayoutRead
    func write(_ data: Data) throws
}

/// The layout file: written to a temporary file, flushed with `fsync`, renamed over the old one, and the folder flushed,
/// so after `write` returns either the whole new layout or the whole old one is on disk, never a part.
public final class CompanionLayoutFile: CompanionLayoutStorage, @unchecked Sendable {
    public let url: URL

    public init(url: URL) {
        self.url = url
    }

    /// `<Application Support>/CompanionPairings/macs.json`.
    public static func standard() -> CompanionLayoutFile {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return CompanionLayoutFile(url: base.appendingPathComponent("CompanionPairings", isDirectory: true).appendingPathComponent("macs.json"))
    }

    public func read() -> CompanionLayoutRead {
        var info = stat()
        if lstat(url.path, &info) != 0 { return errno == ENOENT ? .absent : .unreadable }
        guard (info.st_mode & S_IFMT) == S_IFREG, let data = try? Data(contentsOf: url) else { return .unreadable }
        return .data(data)
    }

    public func write(_ data: Data) throws {
        let folder = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let temp = folder.appendingPathComponent(".macs-\(UUID().uuidString).tmp")
        let fd = open(temp.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw CompanionPairingStoreError.layoutNotSaved }
        var ok = true
        data.withUnsafeBytes { raw in
            var offset = 0
            while ok, offset < raw.count {
                let wrote = Foundation.write(fd, raw.baseAddress! + offset, raw.count - offset)
                if wrote <= 0 { ok = false } else { offset += wrote }
            }
        }
        if ok, fsync(fd) != 0 { ok = false }
        close(fd)
        guard ok, rename(temp.path, url.path) == 0 else {
            unlink(temp.path)
            throw CompanionPairingStoreError.layoutNotSaved
        }
        let dir = open(folder.path, O_RDONLY)
        if dir >= 0 {
            fsync(dir)
            close(dir)
        }
        #if os(iOS)
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: url.path)
        #endif
    }
}

/// Where secrets live (the keychain on a device; memory in tests).
public protocol CompanionSecretStore: AnyObject, Sendable {
    func save(_ data: Data, account: String) throws
    func read(account: String) -> CompanionKeychain.ItemRead
    func delete(account: String)
}

/// The app's keychain (`CompanionKeychain`).
public final class CompanionKeychainSecrets: CompanionSecretStore {
    public static let shared = CompanionKeychainSecrets()
    public init() {}
    public func save(_ data: Data, account: String) throws { try CompanionKeychain.save(data, account: account) }
    public func read(account: String) -> CompanionKeychain.ItemRead { CompanionKeychain.read(account: account) }
    public func delete(account: String) { CompanionKeychain.delete(account: account) }
}

/// Where the layout lives (`UserDefaults` on a device).
public protocol CompanionSettingsStore: AnyObject {
    func data(forKey key: String) -> Data?
    func string(forKey key: String) -> String?
    func set(_ value: Any?, forKey key: String)
    func removeObject(forKey key: String)
}

extension UserDefaults: CompanionSettingsStore {}

public enum CompanionPairingStoreError: Error, Equatable, Sendable {
    case keysNotSaved
    case layoutNotSaved
    /// The saved pairings exist but can't be read (damaged, or written by a newer build): nothing may replace them.
    case layoutUnreadable
}

/// Every paired Mac, its keys and which one is on screen.
///
/// Migration from the one-Mac layout (`paired.workspace.record.v1` + three keychain items) is automatic and lossless:
/// the record and label move into a slot whose keys are the very keychain items the old layout wrote (nothing in the
/// keychain is copied, moved or deleted). The steps, each safe to stop after: (1) the layout file, holding the migrated
/// slot and a receipt naming the old record (its SHA-256), is written durably (temporary file, fsync, rename, folder
/// fsync); (2) the old record and label are removed from settings. The old settings are removed only under a durable
/// receipt for exactly those bytes, or once one is written for a record the migrated slot provably holds; an old
/// record that was never migrated (unreadable) is never deleted. A saved layout that exists but can't be read is never
/// replaced: every write refuses.
@MainActor
public final class CompanionPairingStore {
    /// Where development builds kept the layout in settings (moved to the file on first launch).
    public nonisolated static let layoutKey = "paired.macs.v2"
    public nonisolated static let legacyRecordKey = "paired.workspace.record.v1"
    public nonisolated static let legacyLabelKey = "paired.workspace.label.v1"

    /// The three transport secrets, in the order `CompanionRelayClient.connect` takes them.
    public nonisolated static let keyNames = ["device.psk", "phone.noise.priv", "device.relay.priv"]
    /// Upper bound on Macs paired with one iPhone (each Mac holds at most 32 phones; this keeps the switcher sane).
    public nonisolated static let maxMacs = 8

    public enum Migration: Equatable, Sendable {
        /// Nothing to migrate (already the new layout, or nothing paired).
        case none
        /// The one-Mac pairing became this slot.
        case migrated(PairedMac)
        /// A migration that stopped after writing the new layout was finished (old settings removed).
        case finishedCleanup
        /// The saved pairings can't be read: nothing was migrated or removed.
        case unreadableLayout
    }

    private let settings: CompanionSettingsStore
    private let storage: CompanionLayoutStorage
    private let secrets: CompanionSecretStore
    private let makeId: () -> String
    public private(set) var layout: CompanionMacsLayout
    /// Saved pairings exist and can't be read: shown as none, and nothing may overwrite them.
    public let unreadable: Bool

    /// `settings` holds only the one-Mac layout's old keys; the layout itself is in `layout` (durable writes).
    public init(
        settings: CompanionSettingsStore,
        layout storage: CompanionLayoutStorage,
        secrets: CompanionSecretStore,
        makeId: @escaping () -> String = CompanionPairingStore.randomId
    ) {
        self.settings = settings
        self.storage = storage
        self.secrets = secrets
        self.makeId = makeId
        switch storage.read() {
        case .data(let raw):
            let decoded = Self.decode(raw)
            layout = decoded ?? CompanionMacsLayout()
            unreadable = decoded == nil
        case .unreadable:
            layout = CompanionMacsLayout()
            unreadable = true
        case .absent:
            // A development build kept the layout in settings: it moves to the file (and stays unreadable if damaged).
            if let raw = settings.data(forKey: Self.layoutKey) {
                if let decoded = Self.decode(raw), (try? storage.write(raw)) != nil {
                    layout = decoded
                    unreadable = false
                    settings.removeObject(forKey: Self.layoutKey)
                } else {
                    layout = CompanionMacsLayout()
                    unreadable = true
                }
            } else {
                layout = CompanionMacsLayout()
                unreadable = false
            }
        }
    }

    nonisolated static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// 16 lowercase hex characters from the system's random source.
    public nonisolated static func randomId() -> String {
        var bytes = [UInt8](repeating: 0, count: 8)
        if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) != errSecSuccess {
            bytes = (0..<8).map { _ in UInt8.random(in: 0...255) }
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func decode(_ data: Data?) -> CompanionMacsLayout? {
        guard let data, let layout = try? JSONDecoder().decode(CompanionMacsLayout.self, from: data),
              layout.v == CompanionMacsLayout.version
        else { return nil }
        return layout
    }

    // MARK: Reads

    public var macs: [PairedMac] { layout.macs }
    public var activeId: String? { layout.active }
    public var active: PairedMac? { layout.active.flatMap(mac) }
    public func mac(_ id: String) -> PairedMac? { layout.macs.first { $0.id == id } }

    /// The slot's three keys (C1 rules: only all-missing means gone; anything else unreadable is transient).
    public func keys(for id: String) -> CompanionKeychain.ReadOutcome {
        guard let mac = mac(id) else { return .missing }
        return CompanionKeychain.classify(mac.keyAccounts.map(secrets.read(account:)))
    }

    /// Reads the slot's three keys off the main actor using the same C1 classification as `keys(for:)`.
    public func loadKeys(for id: String) async -> CompanionKeychain.ReadOutcome {
        guard let mac = mac(id) else { return .missing }
        let accounts = mac.keyAccounts
        let secrets = self.secrets
        return await Task.detached(priority: .userInitiated) {
            CompanionKeychain.classify(accounts.map(secrets.read(account:)))
        }.value
    }

    // MARK: Migration

    @discardableResult
    public func migrateIfNeeded(now: Date = Date()) -> Migration {
        guard !unreadable else { return .unreadableLayout }
        let legacy = settings.data(forKey: Self.legacyRecordKey)
        let hadLayout = !layout.macs.isEmpty || layout.migrated != nil || storage.read() != .absent
        if hadLayout {
            guard let legacy else {
                // Stopped after removing the old record: its label goes too, under the receipt.
                guard layout.migrated != nil, settings.string(forKey: Self.legacyLabelKey) != nil else { return .none }
                settings.removeObject(forKey: Self.legacyLabelKey)
                return .finishedCleanup
            }
            let digest = Self.digest(legacy)
            if layout.migrated != digest {
                // No receipt for these bytes: only a record the migrated slot provably holds may go, and only once a
                // receipt for it is durable.
                guard let record = try? JSONDecoder().decode(PairedWorkspaceRecord.self, from: legacy),
                      layout.macs.contains(where: { $0.keyPrefix.isEmpty && $0.record == record })
                else { return .none }
                var next = layout
                next.migrated = digest
                guard write(next) else { return .none }
            }
            removeLegacy()
            return .finishedCleanup
        }
        guard let legacy, let record = try? JSONDecoder().decode(PairedWorkspaceRecord.self, from: legacy) else { return .none }
        let label = settings.string(forKey: Self.legacyLabelKey)
        let mac = PairedMac(id: makeId(), record: record, label: label, keyPrefix: "", lastUsedAt: now)
        // (1) The new layout with its receipt, durable before anything old goes; (2) the old settings.
        guard write(CompanionMacsLayout(macs: [mac], active: mac.id, migrated: Self.digest(legacy))) else { return .none }
        removeLegacy()
        return .migrated(mac)
    }

    private func removeLegacy() {
        settings.removeObject(forKey: Self.legacyRecordKey)
        settings.removeObject(forKey: Self.legacyLabelKey)
    }

    // MARK: Writes

    /// Stores a finished pairing in a new slot (its keys first, all or none) and makes it the active Mac. An older slot
    /// for the same Mac and workspace is removed (its keys deleted) and returned, so the caller wipes its data.
    @discardableResult
    public func add(_ keys: CompanionPairingKeys, now: Date = Date()) throws -> (mac: PairedMac, replaced: [PairedMac]) {
        guard !unreadable else { throw CompanionPairingStoreError.layoutUnreadable }
        var id = makeId()
        while layout.macs.contains(where: { $0.id == id }) { id = makeId() }
        let mac = PairedMac(id: id, record: keys.record, label: nil, keyPrefix: "mac.\(id).", lastUsedAt: now)
        let values = [keys.devicePsk, keys.phoneNoisePriv, keys.deviceRelayPriv]
        do {
            for (account, value) in zip(mac.keyAccounts, values) { try secrets.save(value, account: account) }
        } catch {
            mac.keyAccounts.forEach(secrets.delete(account:))
            throw CompanionPairingStoreError.keysNotSaved
        }
        let replaced = layout.macs.filter { $0.isSameMac(as: keys.record) }
        var next = layout
        next.macs.removeAll { $0.isSameMac(as: keys.record) }
        next.macs.append(mac)
        next.active = mac.id
        guard write(next) else {
            mac.keyAccounts.forEach(secrets.delete(account:))
            throw CompanionPairingStoreError.layoutNotSaved
        }
        // Only once the new slot is written do the replaced slot's keys go.
        for old in replaced { old.keyAccounts.forEach(secrets.delete(account:)) }
        return (mac, replaced)
    }

    /// Whether another pairing fits (a pairing again with a Mac already here always fits).
    public func canAdd(sameMacAs record: PairedWorkspaceRecord? = nil) -> Bool {
        guard !unreadable else { return false }
        if let record, layout.macs.contains(where: { $0.isSameMac(as: record) }) { return true }
        return layout.macs.count < Self.maxMacs
    }

    public func setActive(_ id: String?, now: Date = Date()) {
        guard layout.active != id else { return }
        var next = layout
        guard id == nil || next.macs.contains(where: { $0.id == id }) else { return }
        next.active = id
        if let id, let index = next.macs.firstIndex(where: { $0.id == id }) { next.macs[index].lastUsedAt = now }
        write(next)
    }

    /// A hello's refreshed addresses. Only the paths may change: a record for another Mac is refused.
    public func updateRecord(_ id: String, _ record: PairedWorkspaceRecord) {
        guard let index = layout.macs.firstIndex(where: { $0.id == id }) else { return }
        let old = layout.macs[index].record
        guard CompanionMacPin(record: old) == CompanionMacPin(record: record), old != record else { return }
        var next = layout
        next.macs[index].record = record
        write(next)
    }

    public func setLabel(_ id: String, _ label: String?) {
        guard let index = layout.macs.firstIndex(where: { $0.id == id }), layout.macs[index].label != label else { return }
        var next = layout
        next.macs[index].label = label
        write(next)
    }

    /// Removes one Mac: its keys (its own accounts only) and its slot. Returns it so the caller wipes its data. The
    /// active Mac becomes the most recently used one left, or none.
    @discardableResult
    public func remove(_ id: String) -> PairedMac? {
        guard !unreadable, let mac = mac(id) else { return nil }
        mac.keyAccounts.forEach(secrets.delete(account:))
        var next = layout
        next.macs.removeAll { $0.id == id }
        if next.active == id { next.active = next.macs.max { $0.lastUsedAt < $1.lastUsedAt }?.id }
        write(next)
        return mac
    }

    @discardableResult
    private func write(_ next: CompanionMacsLayout) -> Bool {
        guard !unreadable, let data = try? JSONEncoder().encode(next), (try? storage.write(data)) != nil else { return false }
        layout = next
        return true
    }
}

// MARK: - Addressing

/// The identity a connection is pinned to: one workspace on one Mac, its static key, and this iPhone's device there.
/// Paths are not part of it (a hello refreshes them).
public struct CompanionMacPin: Equatable, Hashable, Sendable {
    public let workspaceId: String
    public let machineId: String
    public let macStaticPub: String
    public let deviceId: String

    public init(record: PairedWorkspaceRecord) {
        workspaceId = record.workspaceId
        machineId = record.machineId
        macStaticPub = record.macStaticPubBase64Url
        deviceId = record.deviceId
    }
}

/// A request addressed to one Mac was about to go to another (or to none). Nothing was sent.
public enum CompanionMacRoutingError: Error, Equatable, Sendable {
    /// A pinned connection was asked to connect with another Mac's record.
    case otherMac
    /// A pinned connection never pairs.
    case pinned
    /// The Mac this was meant for isn't the one on screen any more (switched or removed).
    case notActive

    public var message: String {
        switch self {
        case .otherMac, .pinned: return "That was meant for another Mac. Nothing was sent."
        case .notActive: return "You switched Macs, so nothing was sent. Open it on the Mac it belongs to."
        }
    }
}

/// A value that belongs to one Mac (a prepared finish, a challenge, an upload): it can be used only for that Mac.
public struct MacAddressed<Value: Sendable>: Sendable {
    public let mac: String
    private let value: Value

    public init(_ value: Value, mac: String) {
        self.mac = mac
        self.value = value
    }

    /// The value, when `target` is the Mac it belongs to; otherwise `notActive`.
    public func value(for target: String?) throws -> Value {
        guard let target, target == mac else { throw CompanionMacRoutingError.notActive }
        return value
    }
}

extension MacAddressed: Equatable where Value: Equatable {}

// MARK: - All Macs (read-only)

/// One Mac's line in "All Macs": counts and what needs you there, from what this iPhone last read from it.
public struct CompanionMacSummary: Equatable, Sendable, Identifiable {
    public enum Reach: Equatable, Sendable {
        /// Never read yet.
        case unknown
        case reachable
        case unreachable
        /// The Mac removed this iPhone (or the account): only Pair again / Remove.
        case refused
    }

    public let id: String
    public let label: String
    public let reach: Reach
    public let savedAt: Date?
    public let needsCount: Int
    public let runningCount: Int
    /// Rows that wait on a person, newest-first as the Mac sent them (at most `CompanionMacSummaries.maxRows`).
    public let needs: [WorkRow]
    /// Waiting asks that are no task row.
    public let otherNeeds: [NeedRow]
}

public enum CompanionMacSummaries {
    public static let maxRows = 12

    /// One summary per Mac, in `macs` order. `snapshots[mac.id]` is what was last read from it (nil if nothing).
    public static func make(
        macs: [PairedMac], snapshots: [String: CompanionSnapshot], reach: [String: CompanionMacSummary.Reach]
    ) -> [CompanionMacSummary] {
        macs.map { mac in
            let snapshot = snapshots[mac.id].flatMap { $0.machineId == mac.record.machineId && $0.deviceId == mac.record.deviceId ? $0 : nil }
            let state = reach[mac.id] ?? .unknown
            guard state != .refused, let snapshot else {
                return CompanionMacSummary(
                    id: mac.id, label: mac.displayLabel, reach: state, savedAt: nil, needsCount: 0, runningCount: 0,
                    needs: [], otherNeeds: []
                )
            }
            let needsPage = snapshot.inbox[WorkView.needsYou.rawValue]
            let allPage = snapshot.inbox[WorkView.all.rawValue]
            let source = needsPage ?? allPage
            let needs = source?.waitingRows ?? []
            let other = source?.otherNeeds ?? []
            let running = snapshot.inbox[WorkView.running.rawValue]?.rows.filter { $0.rank == 1 }
                ?? (allPage?.rows ?? []).filter { $0.rank == 1 }
            return CompanionMacSummary(
                id: mac.id, label: mac.displayLabel, reach: state, savedAt: snapshot.savedAt,
                needsCount: source?.forYou.map { snapshot.needsCount ?? $0.count } ?? max(snapshot.needsCount ?? 0, needs.count + other.count),
                runningCount: running.count,
                needs: Array(needs.prefix(maxRows)), otherNeeds: Array(other.prefix(maxRows))
            )
        }
    }
}
