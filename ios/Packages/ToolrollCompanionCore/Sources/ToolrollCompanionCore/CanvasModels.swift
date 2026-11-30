import CryptoKit
import Foundation

// MARK: - Canvas reads (src/companion/canvas.ts, src/canvas-reads.ts)

/// `device.hello`'s feature words for Canvas reads (`canvas.v1`) and interactive pins/tasks (`canvas.v2`).
public enum CanvasFeature {
    public static let word = "canvas.v1"
    public static let writeWord = "canvas.v2"

    public static func supported(_ features: [String]?) -> Bool {
        features?.contains(word) ?? false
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

/// A capture's variant: an app screen's appearance, or a web tile's viewport.
public enum CanvasVariant: String, CompanionOpenEnum {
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
    /// Changes whenever the capture does: what the phone caches images under.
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

    /// Width over height, when the Mac knew the size.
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
    /// nil: the Mac couldn't tell (git unreadable).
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

    /// The variant to show first: the one matching the phone's appearance when there is one.
    public func preferred(dark: Bool) -> CanvasScreenVariant? {
        variant(dark ? .dark : .light) ?? variant(.desktop) ?? variants.first
    }

    /// The other appearance of this screen, when both were captured.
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

public enum CanvasSectionKind: String, CompanionOpenEnum {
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

public enum CanvasPinStatus: String, CompanionOpenEnum {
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

public enum CanvasPinKind: String, CompanionOpenEnum {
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

public struct CanvasPin: Codable, Equatable, Sendable, Identifiable, Hashable {
    public let id: String
    public let screen: String?
    public let variant: CanvasVariant?
    public let kind: CanvasPinKind
    public let status: CanvasPinStatus
    /// Repo content (a request file): shown as plain text, never as markup or links.
    public let body: String
    public let author: String
    public let element: String?
    public let x: Double
    public let y: Double
    public let createdAt: String?
    public let task: CanvasPinTask?

    public init(id: String, screen: String?, variant: CanvasVariant?, kind: CanvasPinKind, status: CanvasPinStatus, body: String, author: String,
                element: String?, x: Double, y: Double, createdAt: String?, task: CanvasPinTask?) {
        self.id = id
        self.screen = screen
        self.variant = variant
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

    /// Where the marker sits on the image, kept inside it whatever the Mac sent.
    public var clampedX: Double { x.isFinite ? min(0.98, max(0.02, x)) : 0.5 }
    public var clampedY: Double { y.isFinite ? min(0.98, max(0.02, y)) : 0.5 }

    /// Pins without an appearance show on every variant of their screen.
    public func shows(on variant: CanvasVariant) -> Bool {
        self.variant == nil || self.variant == variant
    }
}

public struct CanvasPins: Codable, Equatable, Sendable {
    public let project: CanvasProject
    public let pins: [CanvasPin]
    public let more: Bool

    public init(project: CanvasProject, pins: [CanvasPin], more: Bool) {
        self.project = project
        self.pins = pins
        self.more = more
    }
}

/// Answer to `canvas.pin.create`, `canvas.pin.task`, and `canvas.pin.status`.
public struct CanvasPinActionResult: Codable, Equatable, Sendable {
    public let pin: CanvasPin?
    public let task: CanvasPinTask?

    public init(pin: CanvasPin?, task: CanvasPinTask? = nil) {
        self.pin = pin
        self.task = task
    }
}

public enum CanvasCaptureState: String, CompanionOpenEnum {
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

/// `canvas.screen.thumb`: one small image, base64.
public struct CanvasThumb: Codable, Equatable, Sendable {
    public let key: String
    public let digest: String
    public let mime: String
    public let data: String
}

/// `canvas.screen.image`: one piece of a full capture.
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

/// Image bytes the phone shows: a thumbnail or a whole capture, checked.
public struct CanvasImageData: Equatable, Sendable {
    public let key: String
    public let data: Data

    public init(key: String, data: Data) {
        self.key = key
        self.data = data
    }

    /// PNG or JPEG by its first bytes (anything else is never handed to the image decoder).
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

/// Joins the pieces of one capture, in order, and proves the result is the image the Mac hashed.
public struct CanvasImageAssembler: Sendable {
    /// The most the phone takes for one capture (the Mac's own limit is 20 MiB).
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

    /// Takes the next piece. Throws on a piece out of order, a capture that changed between pieces, or a size past the limit.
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

    /// The whole capture, once every piece is in and its sha256 matches the Mac's.
    public func finish() throws -> CanvasImageData {
        guard let key, let digest, isComplete else { throw CanvasImageError.malformed }
        let actual = SHA256.hash(data: buffer).map { String(format: "%02x", $0) }.joined()
        guard actual == digest.lowercased() else { throw CanvasImageError.digestMismatch }
        guard CanvasImageData.isImage(buffer) else { throw CanvasImageError.malformed }
        return CanvasImageData(key: key, data: buffer)
    }
}
