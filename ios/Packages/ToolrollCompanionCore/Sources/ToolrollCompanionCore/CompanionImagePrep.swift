import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
#if canImport(PDFKit)
import PDFKit
#endif

/// A file ready to upload: its bytes as they will be sent, what they are, and (for a PDF) its first pages as JPEGs.
public struct PreparedAttachment: Equatable, Sendable {
    public let kind: String
    public let mime: String
    public let filename: String
    public let data: Data
    public let sha256: String
    /// A PDF's first pages, rendered here (the lead reads images), each a stripped JPEG.
    public let pages: [Data]
    /// Pixel size of an image (nil for a file).
    public let pixelSize: CGSize?

    public init(kind: String, mime: String, filename: String, data: Data, pages: [Data] = [], pixelSize: CGSize? = nil) {
        self.kind = kind
        self.mime = mime
        self.filename = filename
        self.data = data
        self.sha256 = ChatAttachmentHash.sha256(data)
        self.pages = pages
        self.pixelSize = pixelSize
    }

    public var isImage: Bool { kind == "image" }
}

public enum ChatPrepError: Error, Equatable, Sendable {
    case unreadable
    case tooLarge(limitMB: Int)
    case unsupported
    case locked

    /// The words the composer shows.
    public var message: String {
        switch self {
        case .unreadable: return "That file couldn't be read."
        case .tooLarge(let mb): return "That file is over \(mb) MB."
        case .unsupported: return "Attach a photo, a PDF, or a text, Markdown, JSON or log file."
        case .locked: return "That PDF is password-protected."
        }
    }
}

// MARK: - Photos

/// Photos as the Mac takes them: decoded with ImageIO (HEIC included), turned upright, at most 2,048 px on the long
/// edge, re-encoded as JPEG at quality 0.8 and at most 4 MiB, and stripped of every metadata segment (Exif, GPS, XMP,
/// IPTC, comments) — only the frame, its tables and a colour profile remain.
public enum ChatImagePrep {
    public static let maxPixels = 2_048
    public static let quality: CGFloat = 0.8

    public static func prepare(_ data: Data, filename: String = "photo.jpg") throws -> PreparedAttachment {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0 else { throw ChatPrepError.unreadable }
        var edge = maxPixels
        var quality = quality
        for _ in 0..<6 {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: edge,
                kCGImageSourceShouldCacheImmediately: true,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { throw ChatPrepError.unreadable }
            let jpeg = try encodeJPEG(image, quality: quality)
            if jpeg.count <= ChatAttachmentLimits.imageBytes {
                return PreparedAttachment(kind: "image", mime: "image/jpeg", filename: jpegName(filename), data: jpeg,
                                          pixelSize: CGSize(width: image.width, height: image.height))
            }
            edge = Int(Double(edge) * 0.8)
            quality = max(0.5, quality - 0.1)
        }
        throw ChatPrepError.tooLarge(limitMB: 4)
    }

    /// A CGImage as a stripped JPEG.
    public static func encodeJPEG(_ image: CGImage, quality: CGFloat) throws -> Data {
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { throw ChatPrepError.unreadable }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw ChatPrepError.unreadable }
        return JPEGMetadata.strip(out as Data)
    }

    static func jpegName(_ name: String) -> String {
        let base = (name as NSString).deletingPathExtension
        return (base.isEmpty ? "photo" : base) + ".jpg"
    }
}

/// JPEG metadata, segment by segment (the same policy the Mac enforces in companion/attachments.ts `jpegProblem`).
public enum JPEGMetadata {
    /// Whether a segment may stay: JFIF (APP0), a colour profile (APP2 ICC_PROFILE), Adobe's colour marker (APP14), and
    /// everything that isn't an application segment or a comment.
    static func keeps(marker: UInt8, body: Data) -> Bool {
        if marker == 0xfe { return false }
        guard marker >= 0xe0, marker <= 0xef else { return true }
        if marker == 0xe0 || marker == 0xee { return true }
        if marker == 0xe2 { return body.prefix(12) == Data("ICC_PROFILE\u{0}".utf8) }
        return false
    }

    /// The JPEG with every segment the policy refuses removed (bytes after the scan start are copied as they are).
    public static func strip(_ data: Data) -> Data {
        let bytes = [UInt8](data)
        guard bytes.count >= 4, bytes[0] == 0xff, bytes[1] == 0xd8 else { return data }
        var out: [UInt8] = [0xff, 0xd8]
        var at = 2
        while at + 4 <= bytes.count {
            guard bytes[at] == 0xff else { break }
            let marker = bytes[at + 1]
            if marker == 0xff { at += 1; continue }
            if marker == 0xda || marker == 0xd9 { break }
            let length = Int(bytes[at + 2]) << 8 | Int(bytes[at + 3])
            guard length >= 2, at + 2 + length <= bytes.count else { break }
            let body = Data(bytes[(at + 4)..<(at + 2 + length)])
            if keeps(marker: marker, body: body) { out.append(contentsOf: bytes[at..<(at + 2 + length)]) }
            at += 2 + length
        }
        out.append(contentsOf: bytes[min(at, bytes.count)...])
        return Data(out)
    }

    /// The application segments and comments a JPEG carries before its image (for checks and tests).
    public static func segments(_ data: Data) -> [(marker: UInt8, body: Data)] {
        let bytes = [UInt8](data)
        guard bytes.count >= 4, bytes[0] == 0xff, bytes[1] == 0xd8 else { return [] }
        var out: [(UInt8, Data)] = []
        var at = 2
        while at + 4 <= bytes.count, bytes[at] == 0xff {
            let marker = bytes[at + 1]
            if marker == 0xda || marker == 0xd9 { break }
            let length = Int(bytes[at + 2]) << 8 | Int(bytes[at + 3])
            guard length >= 2, at + 2 + length <= bytes.count else { break }
            out.append((marker, Data(bytes[(at + 4)..<(at + 2 + length)])))
            at += 2 + length
        }
        return out
    }

    /// Whether the JPEG still carries anything the Mac refuses (Exif, GPS, XMP, IPTC, comments).
    public static func carriesMetadata(_ data: Data) -> Bool {
        segments(data).contains { !keeps(marker: $0.marker, body: $0.body) }
    }
}

// MARK: - Files

/// Files the Mac takes: PDFs (with their first pages rendered here) and text, Markdown, JSON and logs (UTF-8).
public enum ChatFilePrep {
    public static let pdfPages = 4
    /// A rendered page's long edge.
    public static let pageEdge: CGFloat = 1_600

    /// The kind of file a name and its bytes say it is, or nil when it can't be attached.
    public static func mime(filename: String, data: Data) -> String? {
        let ext = (filename as NSString).pathExtension.lowercased()
        if data.starts(with: Data("%PDF-".utf8)) { return ext == "pdf" || ext.isEmpty ? "application/pdf" : nil }
        guard String(data: data, encoding: .utf8) != nil, !data.contains(0) else { return nil }
        switch ext {
        case "md", "markdown": return "text/markdown"
        case "json": return "application/json"
        case "txt", "log", "text", "": return "text/plain"
        default: return nil
        }
    }

    public static func prepare(_ data: Data, filename: String) throws -> PreparedAttachment {
        guard let mime = mime(filename: filename, data: data) else { throw ChatPrepError.unsupported }
        if mime == "application/pdf" {
            guard data.count <= ChatAttachmentLimits.pdfBytes else { throw ChatPrepError.tooLarge(limitMB: 10) }
            return PreparedAttachment(kind: "file", mime: mime, filename: filename, data: data, pages: try renderPages(data))
        }
        guard data.count <= ChatAttachmentLimits.textBytes else { throw ChatPrepError.tooLarge(limitMB: 1) }
        return PreparedAttachment(kind: "file", mime: mime, filename: filename, data: data)
    }

    /// The first pages of a PDF as stripped JPEGs, on white, at most `pageEdge` on the long edge.
    public static func renderPages(_ data: Data, count: Int = pdfPages) throws -> [Data] {
        #if canImport(PDFKit)
        guard let document = PDFDocument(data: data) else { throw ChatPrepError.unreadable }
        if document.isLocked || document.isEncrypted { throw ChatPrepError.locked }
        var pages: [Data] = []
        for index in 0..<min(count, document.pageCount) {
            guard let page = document.page(at: index) else { continue }
            let bounds = page.bounds(for: .mediaBox)
            guard bounds.width > 0, bounds.height > 0 else { continue }
            let scale = min(4, pageEdge / max(bounds.width, bounds.height))
            let width = Int(bounds.width * scale), height = Int(bounds.height * scale)
            guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { continue }
            context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            context.scaleBy(x: scale, y: scale)
            context.translateBy(x: -bounds.minX, y: -bounds.minY)
            page.draw(with: .mediaBox, to: context)
            guard let image = context.makeImage() else { continue }
            let jpeg = try ChatImagePrep.encodeJPEG(image, quality: 0.75)
            if jpeg.count <= ChatAttachmentLimits.imageBytes { pages.append(jpeg) }
        }
        return pages
        #else
        return []
        #endif
    }
}
