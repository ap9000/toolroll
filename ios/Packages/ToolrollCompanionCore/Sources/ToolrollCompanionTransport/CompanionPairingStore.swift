import CryptoKit
import Foundation
import Security

public struct PairedMac: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public var record: PairedWorkspaceRecord
    public var label: String?
    public let keyPrefix: String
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

    public var scope: String { "\(record.machineId)\u{0}\(record.deviceId)" }

    public var keyAccounts: [String] { CompanionPairingStore.keyNames.map { keyPrefix + $0 } }

    public func isSameMac(as other: PairedWorkspaceRecord) -> Bool {
        record.workspaceId == other.workspaceId && record.machineId == other.machineId
    }
}

public struct CompanionMacsLayout: Codable, Equatable, Sendable {
    public static let version = 2
    public var v: Int
    public var macs: [PairedMac]
    public var active: String?
    public var migrated: String?

    public init(macs: [PairedMac] = [], active: String? = nil, migrated: String? = nil) {
        v = Self.version
        self.macs = macs
        self.active = active
        self.migrated = migrated
    }
}

public enum CompanionLayoutRead: Equatable, Sendable {
    case absent
    case data(Data)
    case unreadable
}

public protocol CompanionLayoutStorage: AnyObject {
    func read() -> CompanionLayoutRead
    func write(_ data: Data) throws
}

public final class CompanionLayoutFile: CompanionLayoutStorage, @unchecked Sendable {
    public let url: URL

    public init(url: URL) {
        self.url = url
    }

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

public protocol CompanionSecretStore: AnyObject, Sendable {
    func save(_ data: Data, account: String) throws
    func read(account: String) -> CompanionKeychain.ItemRead
    func delete(account: String)
}

public final class CompanionKeychainSecrets: CompanionSecretStore {
    public static let shared = CompanionKeychainSecrets()
    public init() {}
    public func save(_ data: Data, account: String) throws { try CompanionKeychain.save(data, account: account) }
    public func read(account: String) -> CompanionKeychain.ItemRead { CompanionKeychain.read(account: account) }
    public func delete(account: String) { CompanionKeychain.delete(account: account) }
}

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
    case layoutUnreadable
}

@MainActor
public final class CompanionPairingStore {
    public nonisolated static let layoutKey = "paired.macs.v2"
    public nonisolated static let legacyRecordKey = "paired.workspace.record.v1"
    public nonisolated static let legacyLabelKey = "paired.workspace.label.v1"

    public nonisolated static let keyNames = ["device.psk", "phone.noise.priv", "device.relay.priv"]
    public nonisolated static let maxMacs = 8

    public enum Migration: Equatable, Sendable {
        case none
        case migrated(PairedMac)
        case finishedCleanup
        case unreadableLayout
    }

    private let settings: CompanionSettingsStore
    private let storage: CompanionLayoutStorage
    private let secrets: CompanionSecretStore
    private let makeId: () -> String
    public private(set) var layout: CompanionMacsLayout
    public let unreadable: Bool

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

    public var macs: [PairedMac] { layout.macs }
    public var activeId: String? { layout.active }
    public var active: PairedMac? { layout.active.flatMap(mac) }
    public func mac(_ id: String) -> PairedMac? { layout.macs.first { $0.id == id } }

    public func keys(for id: String) -> CompanionKeychain.ReadOutcome {
        guard let mac = mac(id) else { return .missing }
        return CompanionKeychain.classify(mac.keyAccounts.map(secrets.read(account:)))
    }

    public func loadKeys(for id: String) async -> CompanionKeychain.ReadOutcome {
        guard let mac = mac(id) else { return .missing }
        let accounts = mac.keyAccounts
        let secrets = self.secrets
        return await Task.detached(priority: .userInitiated) {
            CompanionKeychain.classify(accounts.map(secrets.read(account:)))
        }.value
    }

    @discardableResult
    public func migrateIfNeeded(now: Date = Date()) -> Migration {
        guard !unreadable else { return .unreadableLayout }
        let legacy = settings.data(forKey: Self.legacyRecordKey)
        let hadLayout = !layout.macs.isEmpty || layout.migrated != nil || storage.read() != .absent
        if hadLayout {
            guard let legacy else {
                guard layout.migrated != nil, settings.string(forKey: Self.legacyLabelKey) != nil else { return .none }
                settings.removeObject(forKey: Self.legacyLabelKey)
                return .finishedCleanup
            }
            let digest = Self.digest(legacy)
            if layout.migrated != digest {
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
        guard write(CompanionMacsLayout(macs: [mac], active: mac.id, migrated: Self.digest(legacy))) else { return .none }
        removeLegacy()
        return .migrated(mac)
    }

    private func removeLegacy() {
        settings.removeObject(forKey: Self.legacyRecordKey)
        settings.removeObject(forKey: Self.legacyLabelKey)
    }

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
        for old in replaced { old.keyAccounts.forEach(secrets.delete(account:)) }
        return (mac, replaced)
    }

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

public enum CompanionMacRoutingError: Error, Equatable, Sendable {
    case otherMac
    case pinned
    case notActive
}
