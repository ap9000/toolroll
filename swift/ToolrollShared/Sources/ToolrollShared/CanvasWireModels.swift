import CryptoKit
import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

public enum CanvasFeature {
    public static let word = "canvas.v1"
    public static let writeWord = "canvas.v2"

    public static func supported(_ features: [String]?) -> Bool {
        features?.contains(word) ?? false
    }

    public static func supportsCapturePins(_ features: [String]?) -> Bool {
        features?.contains("canvas.v3") ?? false
    }

    public static func supportsWrites(_ features: [String]?) -> Bool {
        features?.contains(writeWord) ?? false
    }
}

public struct CanvasProject: Codable, Equatable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let hasCanvas: Bool

    public init(id: String, name: String, hasCanvas: Bool) {
        self.id = id
        self.name = name
        self.hasCanvas = hasCanvas
    }
}

public struct CanvasProjects: Codable, Equatable, Sendable {
    public let projects: [CanvasProject]

    public init(projects: [CanvasProject]) {
        self.projects = projects
    }
}

public enum CanvasVariant: String, OpenWireEnum {
    case light, dark, desktop, mobile, other

    public var label: String {
        switch self {
        case .light: return "Light"
        case .dark: return "Dark"
        case .desktop: return "Desktop"
        case .mobile: return "Mobile"
        case .other: return "Other"
        }
    }
}

public struct CanvasScreenVariant: Codable, Equatable, Sendable, Hashable {
    public let variant: CanvasVariant
    public let key: String
    public let capturedAt: String
    public let commit: String?
    public let bytes: Int
    public let width: Int?
    public let height: Int?
    public let mime: String

    public init(variant: CanvasVariant, key: String, capturedAt: String, commit: String?, bytes: Int, width: Int?, height: Int?, mime: String) {
        self.variant = variant
        self.key = key
        self.capturedAt = capturedAt
        self.commit = commit
        self.bytes = bytes
        self.width = width
        self.height = height
        self.mime = mime
    }

    public var aspect: Double? {
        guard let width, let height, width > 0, height > 0 else { return nil }
        return Double(width) / Double(height)
    }
}

public struct CanvasScreen: Codable, Equatable, Sendable, Identifiable, Hashable {
    public let id: String
    public let title: String
    public let path: String?
    public let variants: [CanvasScreenVariant]
    public let stale: Bool?
    public let pins: Int

    public init(id: String, title: String, path: String?, variants: [CanvasScreenVariant], stale: Bool?, pins: Int) {
        self.id = id
        self.title = title
        self.path = path
        self.variants = variants
        self.stale = stale
        self.pins = pins
    }

    public func variant(_ wanted: CanvasVariant) -> CanvasScreenVariant? {
        variants.first { $0.variant == wanted }
    }

    public func preferred(dark: Bool) -> CanvasScreenVariant? {
        variant(dark ? .dark : .light) ?? variant(.desktop) ?? variants.first
    }

    public func counterpart(of variant: CanvasVariant) -> CanvasScreenVariant? {
        switch variant {
        case .light: return self.variant(.dark)
        case .dark: return self.variant(.light)
        case .desktop: return self.variant(.mobile)
        case .mobile: return self.variant(.desktop)
        case .other: return nil
        }
    }
}

public enum CanvasSectionKind: String, OpenWireEnum {
    case web, app, other
}

public struct CanvasSection: Codable, Equatable, Sendable, Identifiable, Hashable {
    public let id: String
    public let kind: CanvasSectionKind
    public let title: String
    public let device: String?
    public let capturedAt: String?
    public let commit: String?
    public let stale: Bool?
    public let screens: [CanvasScreen]

    public init(id: String, kind: CanvasSectionKind, title: String, device: String?, capturedAt: String?, commit: String?, stale: Bool?, screens: [CanvasScreen]) {
        self.id = id
        self.kind = kind
        self.title = title
        self.device = device
        self.capturedAt = capturedAt
        self.commit = commit
        self.stale = stale
        self.screens = screens
    }

    public var capturedCount: Int { screens.filter { !$0.variants.isEmpty }.count }
}

public struct CanvasListing: Codable, Equatable, Sendable {
    public let project: CanvasProject
    public let sections: [CanvasSection]

    public init(project: CanvasProject, sections: [CanvasSection]) {
        self.project = project
        self.sections = sections
    }

    public func screen(_ id: String) -> CanvasScreen? {
        for section in sections { if let hit = section.screens.first(where: { $0.id == id }) { return hit } }
        return nil
    }
}

public enum CanvasPinStatus: String, OpenWireEnum {
    case open, filed, done, other

    public var label: String {
        switch self {
        case .open: return "Open"
        case .filed: return "Task filed"
        case .done: return "Done"
        case .other: return "Open"
        }
    }
}

public enum CanvasPinKind: String, OpenWireEnum {
    case comment, change, options, other

    public var label: String {
        switch self {
        case .comment: return "Comment"
        case .change: return "Change"
        case .options: return "Options A–D"
        case .other: return "Pin"
        }
    }
}

public struct CanvasPinTask: Codable, Equatable, Sendable, Hashable {
    public let id: String
    public let title: String?
    public let status: String?

    public init(id: String, title: String?, status: String?) {
        self.id = id
        self.title = title
        self.status = status
    }
}

public enum CanvasCoordinate {
    public static func clamp(_ value: Double) -> Double {
        value.isFinite ? min(0.98, max(0.02, value)) : 0.5
    }
}

/// Same UTF-16 units as TEXT_LIMITS.note and FINDING_TEXT_LIMIT on the host.
public enum CanvasNote {
    public static let limit = 4_000
    public static let findingLimit = 1_000
    public static var overLimit: String { "Shorten the pin to \(limit.formatted()) characters." }

    public static func tooLong(_ text: String) -> Bool { text.utf16.count > limit }

    public static func notice(_ text: String) -> String? {
        if tooLong(text) { return overLimit }
        if text.utf16.count > findingLimit { return "The pin keeps your full note. Review findings have a \(findingLimit.formatted())-character limit." }
        return nil
    }
}

public enum CanvasPinId {
    public static func isPlainRequestId(_ id: String) -> Bool {
        guard (1...64).contains(id.count), let first = id.unicodeScalars.first, CharacterSet.alphanumerics.contains(first) else { return false }
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")
        return id.unicodeScalars.allSatisfy { allowed.contains($0) }
    }

    public static func newRequestId() -> String {
        let hex = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(10)
        return "r-\(hex)"
    }

    public static func authorName(account: String?) -> String? {
        let trimmed = account?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? nil : trimmed
    }
}

public struct CanvasRemotePin: Codable, Equatable, Sendable, Identifiable, Hashable {
    public let id: String
    public let screen: String?
    public let variant: CanvasVariant?
    public let captureKey: String?
    public let kind: CanvasPinKind
    public let status: CanvasPinStatus
    public let body: String
    public let author: String?
    public let element: String?
    public let x: Double
    public let y: Double
    public let createdAt: String?
    public let task: CanvasPinTask?

    public init(
        id: String, screen: String?, variant: CanvasVariant?, kind: CanvasPinKind, status: CanvasPinStatus,
        body: String, author: String?, element: String?, x: Double, y: Double, createdAt: String?, task: CanvasPinTask?,
        captureKey: String? = nil
    ) {
        self.id = id
        self.screen = screen
        self.variant = variant
        self.captureKey = captureKey
        self.kind = kind
        self.status = status
        self.body = body
        self.author = author
        self.element = element
        self.x = x
        self.y = y
        self.createdAt = createdAt
        self.task = task
    }

    public var clampedX: Double { CanvasCoordinate.clamp(x) }
    public var clampedY: Double { CanvasCoordinate.clamp(y) }

    public var layoutUnknown: Bool {
        screen?.hasPrefix("web:") == true && variant == nil && captureKey == nil
    }

    public func shows(on variant: CanvasVariant, key: String? = nil) -> Bool {
        guard variant != .other, captureKey == nil || captureKey == key else { return false }
        if self.variant == nil, screen?.hasPrefix("web:") == true {
            return variant == .desktop || variant == .mobile
        }
        return self.variant == variant
    }
}

public struct CanvasPins: Codable, Equatable, Sendable {
    public let project: CanvasProject
    public let pins: [CanvasRemotePin]
    public let more: Bool

    public init(project: CanvasProject, pins: [CanvasRemotePin], more: Bool) {
        self.project = project
        self.pins = pins
        self.more = more
    }
}

public struct CanvasPinActionResult: Codable, Equatable, Sendable {
    public let pin: CanvasRemotePin?
    public let task: CanvasPinTask?

    public init(pin: CanvasRemotePin?, task: CanvasPinTask? = nil) {
        self.pin = pin
        self.task = task
    }
}

public enum CanvasCaptureState: String, OpenWireEnum {
    case idle, running, done, failed, other
}

public struct CanvasCaptureCapabilities: Codable, Equatable, Sendable {
    public let web: Bool
    public let app: [String]

    public init(web: Bool, app: [String]) {
        self.web = web
        self.app = app
    }
}

public struct CanvasCaptureStatus: Codable, Equatable, Sendable {
    public let project: String
    public let state: CanvasCaptureState
    public let progress: String?
    public let capturedCount: Int
    public let error: String?
    public let startedAt: String?
    public let finishedAt: String?
    public let capabilities: CanvasCaptureCapabilities

    public init(
        project: String,
        state: CanvasCaptureState,
        progress: String? = nil,
        capturedCount: Int = 0,
        error: String? = nil,
        startedAt: String? = nil,
        finishedAt: String? = nil,
        capabilities: CanvasCaptureCapabilities = CanvasCaptureCapabilities(web: false, app: [])
    ) {
        self.project = project
        self.state = state
        self.progress = progress
        self.capturedCount = capturedCount
        self.error = error
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.capabilities = capabilities
    }
}

public struct CanvasCaptureResponse: Codable, Equatable, Sendable {
    public let status: CanvasCaptureStatus

    public init(status: CanvasCaptureStatus) {
        self.status = status
    }
}

public struct CanvasThumb: Codable, Equatable, Sendable {
    public let key: String
    public let digest: String
    public let mime: String
    public let data: String

    public init(key: String, digest: String, mime: String, data: String) {
        self.key = key
        self.digest = digest
        self.mime = mime
        self.data = data
    }
}

public struct CanvasImagePiece: Codable, Equatable, Sendable {
    public let key: String
    public let digest: String
    public let mime: String
    public let offset: Int
    public let length: Int
    public let total: Int
    public let data: String

    public init(key: String, digest: String, mime: String, offset: Int, length: Int, total: Int, data: String) {
        self.key = key
        self.digest = digest
        self.mime = mime
        self.offset = offset
        self.length = length
        self.total = total
        self.data = data
    }
}

public struct CanvasImageData: Equatable, Sendable {
    public let key: String
    public let data: Data

    public init(key: String, data: Data) {
        self.key = key
        self.data = data
    }

    public static func isImage(_ data: Data) -> Bool {
        let png: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
        if data.count >= 8, Array(data.prefix(8)) == png { return true }
        return data.count >= 3 && data[data.startIndex] == 0xFF && data[data.startIndex + 1] == 0xD8 && data[data.startIndex + 2] == 0xFF
    }
}

public enum CanvasImageError: Error, Equatable, Sendable {
    case malformed
    case tooLarge
    case changed
    case digestMismatch
}

public struct CanvasImageAssembler: Sendable {
    public static let maxBytes = 20 * 1024 * 1024
    public static let pieceBytes = 256 * 1024

    public private(set) var key: String?
    public private(set) var digest: String?
    public private(set) var total: Int?
    private var buffer = Data()

    public init() {}

    public var received: Int { buffer.count }
    public var isComplete: Bool { total.map { buffer.count == $0 } ?? false }
    public var nextOffset: Int { buffer.count }

    public mutating func add(_ piece: CanvasImagePiece) throws {
        guard piece.offset == buffer.count, piece.length >= 0, piece.total >= 0, piece.total <= Self.maxBytes,
              piece.offset + piece.length <= piece.total,
              let data = Data(base64Encoded: piece.data), data.count == piece.length
        else { throw piece.total > Self.maxBytes ? CanvasImageError.tooLarge : CanvasImageError.malformed }
        if let key, key != piece.key || digest != piece.digest || total != piece.total { throw CanvasImageError.changed }
        key = piece.key
        digest = piece.digest
        total = piece.total
        if piece.length == 0, piece.total != buffer.count { throw CanvasImageError.malformed }
        buffer.append(data)
    }

    public func finish() throws -> CanvasImageData {
        guard let key, let digest, isComplete else { throw CanvasImageError.malformed }
        let actual = SHA256.hash(data: buffer).map { String(format: "%02x", $0) }.joined()
        guard actual == digest.lowercased() else { throw CanvasImageError.digestMismatch }
        guard CanvasImageData.isImage(buffer) else { throw CanvasImageError.malformed }
        return CanvasImageData(key: key, data: buffer)
    }
}

#if canImport(CoreGraphics)
public struct VisualDiffResult: Sendable {
    public let changedPercent: Double
    public let changedPixels: Int
    public let totalPixels: Int
    public let heatmapImage: CGImage?

    public init(changedPercent: Double, changedPixels: Int, totalPixels: Int, heatmapImage: CGImage?) {
        self.changedPercent = changedPercent
        self.changedPixels = changedPixels
        self.totalPixels = totalPixels
        self.heatmapImage = heatmapImage
    }

    public var isIdentical: Bool { changedPixels == 0 }
}

public enum CanvasVisualDiff {
    public static func compare(
        before: CGImage,
        after: CGImage,
        maxWidth: Int = 720,
        tolerance: Int = 14
    ) -> VisualDiffResult {
        let srcW = max(1, after.width)
        let srcH = max(1, after.height)
        let w = min(maxWidth, srcW)
        let h = max(1, Int((Double(srcH) * Double(w) / Double(srcW)).rounded()))
        let bytesPerRow = w * 4
        let byteCount = bytesPerRow * h

        guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else {
            return VisualDiffResult(changedPercent: 0, changedPixels: 0, totalPixels: w * h, heatmapImage: nil)
        }
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue

        var beforeBuf = [UInt8](repeating: 0, count: byteCount)
        var afterBuf = [UInt8](repeating: 0, count: byteCount)
        var heatBuf = [UInt8](repeating: 0, count: byteCount)

        let drawRect = CGRect(x: 0, y: 0, width: w, height: h)
        beforeBuf.withUnsafeMutableBytes { ptr in
            if let ctx = CGContext(data: ptr.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: bytesPerRow, space: colorSpace, bitmapInfo: bitmapInfo) {
                ctx.interpolationQuality = .medium
                ctx.draw(before, in: drawRect)
            }
        }
        afterBuf.withUnsafeMutableBytes { ptr in
            if let ctx = CGContext(data: ptr.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: bytesPerRow, space: colorSpace, bitmapInfo: bitmapInfo) {
                ctx.interpolationQuality = .medium
                ctx.draw(after, in: drawRect)
            }
        }

        var changed = 0
        let total = w * h
        for i in 0..<total {
            let o = i * 4
            let dr = abs(Int(beforeBuf[o]) - Int(afterBuf[o]))
            let dg = abs(Int(beforeBuf[o + 1]) - Int(afterBuf[o + 1]))
            let db = abs(Int(beforeBuf[o + 2]) - Int(afterBuf[o + 2]))
            let da = abs(Int(beforeBuf[o + 3]) - Int(afterBuf[o + 3]))
            if max(max(dr, dg), max(db, da)) > tolerance {
                changed += 1
                heatBuf[o] = 168
                heatBuf[o + 1] = 36
                heatBuf[o + 2] = 68
                heatBuf[o + 3] = 180
            }
        }

        let heatmap: CGImage? = heatBuf.withUnsafeMutableBytes { ptr in
            guard let ctx = CGContext(data: ptr.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: bytesPerRow, space: colorSpace, bitmapInfo: bitmapInfo) else {
                return nil
            }
            return ctx.makeImage()
        }

        let pct = total > 0 ? (Double(changed) / Double(total)) * 100.0 : 0.0
        return VisualDiffResult(changedPercent: pct, changedPixels: changed, totalPixels: total, heatmapImage: heatmap)
    }
}
#endif
