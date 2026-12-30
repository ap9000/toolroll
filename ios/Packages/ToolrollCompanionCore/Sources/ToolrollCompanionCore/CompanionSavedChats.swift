import CryptoKit
import Foundation
import Security

/// The newest words of a chat, kept on this phone to read before the Mac has answered.
///
/// Each chat is a file of its own, encrypted with a key that belongs to its pairing. The key is in the Keychain, only while
/// the phone is unlocked and never on another device. The files are protected the same way and stay out of backups. A file
/// says nothing about which chat it holds. Only what the Mac sent to be shown goes in, after it hid passwords and keys.
///
/// A pairing's chats go with its key when it is removed. One chat goes when the Mac says this account may no longer see it.
/// Only the chats saved last are kept.
public struct CompanionSavedChats: Sendable {
    /// Each kind has its own place and its own limit, so one never pushes out another.
    public enum Kind: String, Sendable, CaseIterable {
        case task

        var limit: Int {
            switch self {
            case .task: 30
            }
        }
    }

    public struct Pairing: Hashable, Sendable {
        public let machineId: String
        public let deviceId: String

        public init(machineId: String, deviceId: String) {
            self.machineId = machineId
            self.deviceId = deviceId
        }

        var scope: String { CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId) }
        var name: String { CompanionSavedChats.digest(scope) }
    }

    /// Where the keys are. The Keychain, or a test's own.
    public struct Keys: Sendable {
        public enum Found: Sendable {
            case key(Data)
            case none
            /// There may be one: the phone is locked, or the Keychain doesn't answer.
            case unreadable
        }

        public let read: @Sendable (String) -> Found
        /// Makes one, unless there is one that can't be read now.
        public let make: @Sendable (String) -> Data?
        public let delete: @Sendable (String) -> Void

        public init(read: @escaping @Sendable (String) -> Found, make: @escaping @Sendable (String) -> Data?, delete: @escaping @Sendable (String) -> Void) {
            self.read = read
            self.make = make
            self.delete = delete
        }
    }

    private struct Saved<Page: Codable>: Codable {
        let id: String
        let page: Page
    }
    private struct SavedID: Decodable { let id: String }

    /// More than the largest page the Mac sends.
    static let maxBytes = 512 * 1024
    private static let version = "1"

    public let directory: URL
    private let keys: Keys
    private let tombstones: CompanionPairingTombstones
    private let gate: CompanionThreadSnapshotWriteGate

    public init(directory: URL, keys: Keys = .keychain, tombstones: CompanionPairingTombstones = .shared,
                gate: CompanionThreadSnapshotWriteGate = CompanionThreadSnapshotWriteGate()) {
        self.directory = directory
        self.keys = keys
        self.tombstones = tombstones
        self.gate = gate
    }

    public static let standard = CompanionSavedChats(directory:
        (FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory)
            .appendingPathComponent("CompanionSavedChats", isDirectory: true))

    // MARK: One chat

    /// Claims the next save of a chat. An older one that is still being written then loses to it.
    public func nextRevision(_ kind: Kind, _ id: String, of pairing: Pairing) -> UInt64 { gate.nextRevision(for: gateKey(kind, id, pairing)) }

    /// False when a newer save or a removal came first, or when the phone is locked.
    @discardableResult
    public func save<Page: Codable>(_ page: Page, _ kind: Kind, _ id: String, of pairing: Pairing, revision: UInt64) throws -> Bool {
        guard !pairing.machineId.isEmpty, !pairing.deviceId.isEmpty, !id.isEmpty else { return false }
        let plain = try JSONEncoder().encode(Saved(id: id, page: page))
        guard plain.count <= Self.maxBytes else { return false }
        return try gate.writeIfCurrent(gateKey(kind, id, pairing), revision: revision) {
            var written = false
            try tombstones.ifLive(pairing.scope) {
                let found: Data? = switch keys.read(pairing.name) {
                case .key(let key): key
                case .none: keys.make(pairing.name)
                case .unreadable: nil
                }
                guard let key = found else { return }
                let folder = folder(kind, pairing)
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                let name = Self.fileName(id, key: key)
                guard let sealed = try AES.GCM.seal(plain, using: SymmetricKey(data: key), authenticating: Self.label(kind, name, pairing)).combined else { return }
                var target = folder.appendingPathComponent(name)
                #if os(iOS)
                try sealed.write(to: target, options: [.atomic, .completeFileProtection])
                #else
                try sealed.write(to: target, options: [.atomic])
                #endif
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try target.setResourceValues(values)
                written = true
                trim(kind, pairing)
            }
            return written
        }
    }

    /// Nil when there is none, when it can't be read now, or when it isn't what was saved.
    public func load<Page: Codable>(_: Page.Type, _ kind: Kind, _ id: String, of pairing: Pairing) -> Page? {
        guard !tombstones.isBuried(pairing.scope), case .key(let key) = keys.read(pairing.name) else { return nil }
        let name = Self.fileName(id, key: key)
        guard let sealed = try? Data(contentsOf: folder(kind, pairing).appendingPathComponent(name)),
              let plain = open(sealed, key, Self.label(kind, name, pairing)),
              let saved = try? JSONDecoder().decode(Saved<Page>.self, from: plain), saved.id == id else { return nil }
        return saved.page
    }

    /// While the phone is locked its file can't be told from the others, so all of that kind go.
    public func delete(_ kind: Kind, _ id: String, of pairing: Pairing) {
        gate.delete(gateKey(kind, id, pairing)) {
            guard case .key(let key) = keys.read(pairing.name) else {
                try? FileManager.default.removeItem(at: folder(kind, pairing))
                return
            }
            try? FileManager.default.removeItem(at: folder(kind, pairing).appendingPathComponent(Self.fileName(id, key: key)))
        }
    }

    // MARK: All of a pairing's

    /// The chats that are here, to ask the Mac whether this account may still see them. Nil while that can't be read: the
    /// phone is locked, or was locked meanwhile. Without a key nothing here can ever be opened, so there are none.
    public func ids(_ kind: Kind, of pairing: Pairing) -> [String]? {
        let key: Data
        switch keys.read(pairing.name) {
        case .key(let found): key = found
        case .none: return []
        case .unreadable: return nil
        }
        var ids: [String] = []
        for file in files(kind, pairing) {
            guard let sealed = try? Data(contentsOf: file) else {
                // Gone since the folder was read, or locked away with the phone.
                if FileManager.default.fileExists(atPath: file.path) { return nil }
                continue
            }
            guard let plain = open(sealed, key, Self.label(kind, file.lastPathComponent, pairing)),
                  let saved = try? JSONDecoder().decode(SavedID.self, from: plain) else { continue }
            ids.append(saved.id)
        }
        return ids
    }

    /// The key goes first: without it nothing that is left can be read.
    public func delete(_ pairing: Pairing) {
        tombstones.bury(pairing.scope) {
            keys.delete(pairing.name)
            try? FileManager.default.removeItem(at: directory.appendingPathComponent(pairing.name, isDirectory: true))
        }
    }

    // MARK: Files

    private func open(_ sealed: Data, _ key: Data, _ label: Data) -> Data? {
        guard let box = try? AES.GCM.SealedBox(combined: sealed) else { return nil }
        return try? AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: label)
    }

    private func folder(_ kind: Kind, _ pairing: Pairing) -> URL {
        directory.appendingPathComponent(pairing.name, isDirectory: true).appendingPathComponent(kind.rawValue, isDirectory: true)
    }

    private func files(_ kind: Kind, _ pairing: Pairing) -> [URL] {
        (try? FileManager.default.contentsOfDirectory(at: folder(kind, pairing), includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
    }

    /// Removes the ones saved longest ago.
    private func trim(_ kind: Kind, _ pairing: Pairing) {
        let files = files(kind, pairing)
        guard files.count > kind.limit else { return }
        func saved(_ file: URL) -> Date { (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast }
        for file in files.map({ ($0, saved($0)) }).sorted(by: { $0.1 > $1.1 }).dropFirst(kind.limit) { try? FileManager.default.removeItem(at: file.0) }
    }

    private func gateKey(_ kind: Kind, _ id: String, _ pairing: Pairing) -> String { [pairing.scope, kind.rawValue, id].joined(separator: "\u{0}") }

    /// Ties the words to their file: one put in another's place doesn't open.
    private static func label(_ kind: Kind, _ name: String, _ pairing: Pairing) -> Data {
        Data([version, pairing.scope, kind.rawValue, name].joined(separator: "\u{0}").utf8)
    }

    /// Made with the key, so a task's name can't be guessed from the file's.
    private static func fileName(_ id: String, key: Data) -> String {
        HMAC<SHA256>.authenticationCode(for: Data(id.utf8), using: SymmetricKey(data: key)).map { String(format: "%02x", $0) }.joined()
    }

    static func digest(_ text: String) -> String { SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined() }
}

extension CompanionSavedChats.Keys {
    private static let service = "dev.toolroll.ios.saved-chats"

    static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    /// Readable only while the phone is unlocked, never in a backup or on another device.
    static func item(_ data: Data, _ account: String) -> [String: Any] {
        query(account).merging([kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]) { _, new in new }
    }

    public static let keychain = CompanionSavedChats.Keys(
        read: { account in
            var out: AnyObject?
            let ask = query(account).merging([kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]) { _, new in new }
            switch SecItemCopyMatching(ask as CFDictionary, &out) {
            case errSecSuccess: return (out as? Data).flatMap { $0.count == 32 ? .key($0) : nil } ?? .none
            case errSecItemNotFound: return .none
            default: return .unreadable
            }
        },
        make: { account in
            let data = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
            // One that is there and can't be read now is never written over: what it opens would be lost.
            return SecItemAdd(item(data, account) as CFDictionary, nil) == errSecSuccess ? data : nil
        },
        delete: { SecItemDelete(query($0) as CFDictionary) }
    )
}
