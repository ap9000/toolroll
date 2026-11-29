import CryptoKit
import Foundation

/// Canvas images kept on the phone, keyed by the capture's key (the Mac changes it whenever the capture changes), so a
/// screen opened again shows at once. Files are written atomically with complete file protection (unreadable while the
/// iPhone is locked), excluded from backups, and the folder is held under `limitBytes`: the least recently used go first.
///
/// `deleteAll()` runs when the pairing is removed, refused or damaged, and starts a new generation: a read that began
/// before it (its `ticket()` is older) can never write its image back afterwards. The check and the write happen under
/// one lock, so a deletion can't fall between them.
public final class CanvasImageCache: @unchecked Sendable {
    public enum Kind: String, Sendable {
        case thumb
        case full
    }

    public let directory: URL
    public let limitBytes: Int
    private let lock = NSLock()
    private var generation: UInt64 = 0

    public init(directory: URL, limitBytes: Int = 96 * 1024 * 1024) {
        self.directory = directory
        self.limitBytes = limitBytes
        purgeLegacyFiles()
    }

    /// Builds before several Macs kept every image at the top of the folder, keyed only by digest, so they can't be told
    /// apart by pairing: they're deleted (a cache; they're read again), before any scope folder is used.
    func purgeLegacyFiles() {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasPrefix("img-") {
            try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
        }
    }

    /// The app's one cache, `<Caches>/CanvasImages` (shared, so a deletion and every read agree on the generation).
    public static let shared: CanvasImageCache = {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        return CanvasImageCache(directory: base.appendingPathComponent("CanvasImages", isDirectory: true))
    }()

    public static func standard() -> CanvasImageCache { shared }

    /// Taken when a read starts; a save with an older ticket is dropped.
    public func ticket() -> UInt64 {
        lock.withLock { generation }
    }

    /// One pairing scope's folder: every image of one Mac's pairing lives under it, so removing that Mac removes them
    /// and nothing else. The name never carries the Mac's words.
    func folder(scope: String) -> URL {
        let digest = SHA256.hash(data: Data("canvas-scope\u{0}\(scope)".utf8))
        return directory.appendingPathComponent("scope-" + digest.prefix(12).map { String(format: "%02x", $0) }.joined(), isDirectory: true)
    }

    /// The file for one capture of one project in one pairing scope; the name never carries the Mac's words.
    func url(scope: String, project: String, key: String, kind: Kind) -> URL {
        let digest = SHA256.hash(data: Data("\(scope)\u{0}\(project)\u{0}\(key)\u{0}\(kind.rawValue)".utf8))
        return folder(scope: scope).appendingPathComponent("img-" + digest.prefix(16).map { String(format: "%02x", $0) }.joined())
    }

    public func load(scope: String, project: String, key: String, kind: Kind) -> CanvasImageData? {
        let file = url(scope: scope, project: project, key: key, kind: kind)
        guard let data = try? Data(contentsOf: file), CanvasImageData.isImage(data) else { return nil }
        // Touched on use, so eviction drops what hasn't been looked at.
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
        return CanvasImageData(key: key, data: data)
    }

    /// Saves the image when `ticket` is still current (nothing was deleted since the read began). Returns whether it was.
    @discardableResult
    public func save(_ image: CanvasImageData, scope: String, project: String, kind: Kind, ticket: UInt64) -> Bool {
        guard CanvasImageData.isImage(image.data), image.data.count <= limitBytes / 4 else { return false }
        let written: Bool = lock.withLock {
            guard ticket == generation else { return false }
            do {
                try FileManager.default.createDirectory(at: folder(scope: scope), withIntermediateDirectories: true)
                var target = url(scope: scope, project: project, key: image.key, kind: kind)
                #if os(iOS)
                try image.data.write(to: target, options: [.atomic, .completeFileProtection])
                #else
                try image.data.write(to: target, options: [.atomic])
                #endif
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try? target.setResourceValues(values)
                return true
            } catch {
                return false
            }
        }
        if written { trim() }
        return written
    }

    /// Drops the least recently used files until the folder is under the limit.
    public func trim() {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let top = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) else { return }
        // One level of scope folders (and any file an older build left at the top).
        let files = top.flatMap { item -> [URL] in
            guard item.lastPathComponent.hasPrefix("scope-") else { return [item] }
            return (try? FileManager.default.contentsOfDirectory(at: item, includingPropertiesForKeys: keys)) ?? []
        }
        var entries = files.filter { $0.lastPathComponent.hasPrefix("img-") }.compactMap { file -> (URL, Date, Int)? in
            guard let values = try? file.resourceValues(forKeys: Set(keys)) else { return nil }
            return (file, values.contentModificationDate ?? .distantPast, values.fileSize ?? 0)
        }
        var total = entries.reduce(0) { $0 + $1.2 }
        guard total > limitBytes else { return }
        entries.sort { $0.1 < $1.1 }
        for (file, _, size) in entries where total > limitBytes {
            try? FileManager.default.removeItem(at: file)
            total -= size
        }
    }

    /// Deletes one pairing scope's images and starts a new generation (reads begun before can't write back; another
    /// scope's read in flight only misses its cache write).
    public func delete(scope: String) {
        lock.withLock {
            generation &+= 1
            try? FileManager.default.removeItem(at: folder(scope: scope))
        }
    }

    /// Deletes every image and starts a new generation (reads begun before can't write back).
    public func deleteAll() {
        lock.withLock {
            generation &+= 1
            try? FileManager.default.removeItem(at: directory)
        }
    }
}

/// Whether a Canvas read may still land: every read takes a ticket when it starts, and its result is used only while
/// the gate wasn't retired since. Retiring is permanent (the pairing changed, was removed or refused, the app left or
/// entered the demo): a retired gate never answers current again, for old tickets or new ones. A new session gets a new
/// gate (and a new CanvasStore).
public final class CanvasResultGate: @unchecked Sendable {
    private let lock = NSLock()
    private var retired = false

    public init() {}

    public var isRetired: Bool { lock.withLock { retired } }

    public func begin() -> UInt64 {
        lock.withLock { retired ? UInt64.max : 0 }
    }

    public func isCurrent(_ ticket: UInt64) -> Bool {
        lock.withLock { !retired && ticket == 0 }
    }

    public func retire() {
        lock.withLock { retired = true }
    }
}
