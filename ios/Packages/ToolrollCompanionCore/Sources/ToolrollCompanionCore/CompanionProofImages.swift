import CoreGraphics
import Foundation
import ImageIO

/// How large a result's picture is decoded: only what its place on screen can show, until someone zooms in.
public enum ProofDetail: String, Sendable {
    /// The row of small screenshots.
    case row
    /// Across a phone's page, or a whole screen of it.
    case page
    /// All of it.
    case full

    /// The pixels it must cover. The picture keeps its shape and is never made larger.
    var covers: CGSize? {
        switch self {
        case .row: CGSize(width: 396, height: 600)
        case .page: CGSize(width: 1_320, height: 0)
        case .full: nil
        }
    }
}

/// A result's picture, already decoded, so drawing it costs the main thread nothing.
public struct ProofImage: @unchecked Sendable {
    public let image: CGImage
    /// The saved picture has more detail than this.
    public let isReduced: Bool

    public var bytes: Int { image.bytesPerRow * image.height }
    public var ratio: Double { Double(image.height) / Double(max(1, image.width)) }

    /// The most pixels one picture takes in memory (48 MB): a long page at full size would otherwise take hundreds.
    static let mostPixels = 12_000_000.0

    /// Nil when the bytes are no picture. Call it off the main thread.
    public static func decode(_ data: Data, _ detail: ProofDetail) -> ProofImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let facts = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = (facts[kCGImagePropertyPixelWidth] as? NSNumber)?.doubleValue,
              let height = (facts[kCGImagePropertyPixelHeight] as? NSNumber)?.doubleValue, width > 0, height > 0 else { return nil }
        let wanted = detail.covers.map { max($0.width / width, $0.height / height) } ?? 1
        let scale = min(1, wanted, (mostPixels / (width * height)).squareRoot())
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: max(1, Int((max(width, height) * scale).rounded(.up))),
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return ProofImage(image: image, isReduced: scale < 1)
    }
}

/// Values kept up to a number of bytes; the ones used longest ago go first. One larger than all of it is never kept.
public struct ByteCache<Value> {
    public let limit: Int
    public private(set) var bytes = 0
    private var kept: [String: (value: Value, bytes: Int)] = [:]
    /// Oldest use first.
    private var order: [String] = []

    public init(limit: Int) { self.limit = limit }

    public mutating func value(_ key: String) -> Value? {
        guard let found = kept[key] else { return nil }
        order.removeAll { $0 == key }
        order.append(key)
        return found.value
    }

    public mutating func keep(_ value: Value, for key: String, bytes size: Int) {
        remove(key)
        guard size <= limit else { return }
        while bytes + size > limit, let oldest = order.first { remove(oldest) }
        kept[key] = (value, size)
        order.append(key)
        bytes += size
    }

    public mutating func removeAll() { self = ByteCache(limit: limit) }

    private mutating func remove(_ key: String) {
        guard let gone = kept.removeValue(forKey: key) else { return }
        order.removeAll { $0 == key }
        bytes -= gone.bytes
    }
}
