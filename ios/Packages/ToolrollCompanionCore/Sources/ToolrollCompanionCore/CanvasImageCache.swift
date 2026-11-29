import CryptoKit
import Foundation

/// Canvas images kept on the phone, keyed by the capture's key (the Mac changes it whenever the capture changes), so a
/// screen opened again shows at once. Files are written atomically with complete file protection (unreadable while the
/// iPhone is locked), excluded from backups, and the folder is held under `limitBytes`: the least recently used go first.
/// `deleteAll()` runs when the pairing is removed, refused or damaged.
public struct CanvasImageCache: Sendable {
    public enum Kind: String, Sendable {
        case thumb
        case full
    }

    public let directory: URL
    public let limitBytes: Int

    public init(directory: URL, limitBytes: Int = 96 * 1024 * 1024) {
        self.directory = directory
        self.limitBytes = limitBytes
    }

    /// `<Caches>/CanvasImages`.
    public static func standard() -> CanvasImageCache {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        return CanvasImageCache(directory: base.appendingPathComponent("CanvasImages", isDirectory: true))
    }

    /// The file for one capture of one project in one pairing scope; the name never carries the Mac's words.
    func url(scope: String, project: String, key: String, kind: Kind) -> URL {
        let digest = SHA256.hash(data: Data("\(scope)\u{0}\(project)\u{0}\(key)\u{0}\(kind.rawValue)".utf8))
        return directory.appendingPathComponent("img-" + digest.prefix(16).map { String(format: "%02x", $0) }.joined())
    }

    public func load(scope: String, project: String, key: String, kind: Kind) -> CanvasImageData? {
        let file = url(scope: scope, project: project, key: key, kind: kind)
        guard let data = try? Data(contentsOf: file), CanvasImageData.isImage(data) else { return nil }
        // Touched on use, so eviction drops what hasn't been looked at.
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
        return CanvasImageData(key: key, data: data)
    }

    public func save(_ image: CanvasImageData, scope: String, project: String, kind: Kind) {
        guard CanvasImageData.isImage(image.data), image.data.count <= limitBytes / 4 else { return }
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var target = url(scope: scope, project: project, key: image.key, kind: kind)
            #if os(iOS)
            try image.data.write(to: target, options: [.atomic, .completeFileProtection])
            #else
            try image.data.write(to: target, options: [.atomic])
            #endif
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? target.setResourceValues(values)
            trim()
        } catch {
            return
        }
    }

    /// Drops the least recently used files until the folder is under the limit.
    public func trim() {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) else { return }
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

    public func deleteAll() {
        try? FileManager.default.removeItem(at: directory)
    }
}
