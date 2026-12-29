import CryptoKit
import Foundation

public final class CanvasImageCache: @unchecked Sendable {
    public enum Kind: String, Sendable {
        case thumb
        case full
    }

    public let directory: URL
    public let limitBytes: Int
    private let lock = NSLock()
    // Count replacements as extra bytes until the next scan. Overestimating costs a
    // scan, underestimating could leave this pairing's files over budget.
    private var remainingBytes: Int?
    private var generation: UInt64 = 0

    public init(directory: URL, limitBytes: Int = 96 * 1024 * 1024) {
        self.directory = directory
        self.limitBytes = limitBytes
        purgeLegacyFiles()
    }

    func purgeLegacyFiles() {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasPrefix("img-") {
            try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
        }
    }

    public static let shared: CanvasImageCache = {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        return CanvasImageCache(directory: base.appendingPathComponent("CanvasImages", isDirectory: true))
    }()

    public static func standard() -> CanvasImageCache { shared }

    public func ticket() -> UInt64 {
        lock.withLock { generation }
    }

    public func folder(scope: String) -> URL {
        let digest = SHA256.hash(data: Data("canvas-scope\u{0}\(scope)".utf8))
        return directory.appendingPathComponent("scope-" + digest.prefix(12).map { String(format: "%02x", $0) }.joined(), isDirectory: true)
    }

    public func url(scope: String, project: String, key: String, kind: Kind) -> URL {
        let digest = SHA256.hash(data: Data("\(scope)\u{0}\(project)\u{0}\(key)\u{0}\(kind.rawValue)".utf8))
        return folder(scope: scope).appendingPathComponent("img-" + digest.prefix(16).map { String(format: "%02x", $0) }.joined())
    }

    public func load(scope: String, project: String, key: String, kind: Kind) -> CanvasImageData? {
        let file = url(scope: scope, project: project, key: key, kind: kind)
        guard let data = try? Data(contentsOf: file), CanvasImageData.isImage(data) else { return nil }
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
        return CanvasImageData(key: key, data: data)
    }

    @discardableResult
    public func save(_ image: CanvasImageData, scope: String, project: String, kind: Kind, ticket: UInt64) -> Bool {
        guard CanvasImageData.isImage(image.data), image.data.count <= limitBytes / 4 else { return false }
        return lock.withLock {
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
                if let remainingBytes, remainingBytes >= image.data.count {
                    self.remainingBytes = remainingBytes - image.data.count
                } else {
                    trimLocked()
                }
                return true
            } catch {
                return false
            }
        }
    }

    public func trim() {
        lock.withLock { trimLocked() }
    }

    private func trimLocked() {
        remainingBytes = nil
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let top = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) else { return }
        var entries: [(url: URL, modified: Date, size: Int)] = []
        var complete = true
        var total = 0
        let attributes = Set(keys)
        for item in top {
            let files: [URL]
            if item.lastPathComponent.hasPrefix("scope-") {
                guard let contents = try? FileManager.default.contentsOfDirectory(at: item, includingPropertiesForKeys: keys) else {
                    complete = false
                    continue
                }
                files = contents
            } else {
                files = [item]
            }
            for file in files where file.lastPathComponent.hasPrefix("img-") {
                guard let values = try? file.resourceValues(forKeys: attributes), let size = values.fileSize else {
                    complete = false
                    continue
                }
                total += size
                entries.append((file, values.contentModificationDate ?? .distantPast, size))
            }
        }
        if total > limitBytes {
            entries.sort { $0.modified < $1.modified }
            for entry in entries {
                guard total > limitBytes else { break }
                do {
                    try FileManager.default.removeItem(at: entry.url)
                    total -= entry.size
                } catch {
                    complete = false
                }
            }
        }
        if complete { remainingBytes = limitBytes - total }
    }

    public func delete(scope: String) {
        lock.withLock {
            generation &+= 1
            remainingBytes = nil
            try? FileManager.default.removeItem(at: folder(scope: scope))
        }
    }

    public func deleteAll() {
        lock.withLock {
            generation &+= 1
            remainingBytes = nil
            try? FileManager.default.removeItem(at: directory)
        }
    }
}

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
