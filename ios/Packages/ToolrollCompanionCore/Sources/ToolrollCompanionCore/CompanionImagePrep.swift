import CoreGraphics
import Foundation
import ImageIO
import enum ToolrollShared.ChatImageLimits
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif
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
    case dimensions
    case unreadable
    case tooLarge(limitMB: Int)
    case unsupported
    case locked

    /// The words the composer shows.
    public var message: String {
        switch self {
        case .dimensions: return ChatImageLimits.dimensionMessage
        case .unreadable: return "That file couldn't be read."
        case .tooLarge(let mb): return "That file is over \(mb) MB."
        case .unsupported: return "Attach a photo, a PDF, or a text, Markdown, JSON or log file."
        case .locked: return "That PDF is password-protected."
        }
    }
}

// MARK: - Photos

/// Photos as the Mac takes them: decoded with ImageIO (HEIC included), turned upright, by default 2,048 px on the long
/// edge, re-encoded as JPEG at quality 0.8 and at most 4 MiB, and stripped of every metadata segment (Exif, GPS, XMP,
/// IPTC, comments) — only the frame, its tables and a colour profile remain.
public enum ChatImagePrep {
    public static let maxPixels = 2_048
    public static let quality: CGFloat = 0.8

    public static func prepare(_ data: Data, filename: String = "photo.jpg", fullResolution: Bool = false) throws -> PreparedAttachment {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0 else { throw ChatPrepError.unreadable }
        var edge = maxPixels
        if fullResolution {
            guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? Int,
                  let height = properties[kCGImagePropertyPixelHeight] as? Int,
                  width > 0, height > 0 else { throw ChatPrepError.unreadable }
            guard ChatImageLimits.accepts(width: width, height: height) else { throw ChatPrepError.dimensions }
            edge = max(width, height)
        }
        return try prepare(filename: filename, edge: edge, fullResolution: fullResolution) { edge in
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: edge,
                kCGImageSourceShouldCacheImmediately: true,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { throw ChatPrepError.unreadable }
            return image
        }
    }

    #if canImport(UIKit)
    /// Camera and clipboard images already have pixels. Draw upright at the target size before the first encode.
    public static func prepare(_ image: UIImage, filename: String, fullResolution: Bool) throws -> PreparedAttachment {
        let width = (image.size.width * image.scale).rounded()
        let height = (image.size.height * image.scale).rounded()
        guard let w = Int(exactly: width), let h = Int(exactly: height), w > 0, h > 0 else { throw ChatPrepError.unreadable }
        if fullResolution && !ChatImageLimits.accepts(width: w, height: h) { throw ChatPrepError.dimensions }
        return try prepare(filename: filename, edge: fullResolution ? max(w, h) : maxPixels, fullResolution: fullResolution) { edge in
            let ratio = min(1, CGFloat(edge) / max(width, height))
            let size = CGSize(width: max(1, (width * ratio).rounded()), height: max(1, (height * ratio).rounded()))
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            let rendered = UIGraphicsImageRenderer(size: size, format: format).image { _ in
                image.draw(in: CGRect(origin: .zero, size: size))
            }
            guard let frame = rendered.cgImage else { throw ChatPrepError.unreadable }
            return frame
        }
    }
    #endif

    private static func prepare(filename: String, edge: Int, fullResolution: Bool, render: (Int) throws -> CGImage) throws -> PreparedAttachment {
        var edge = edge
        var quality = quality
        for _ in 0..<6 {
            let image = try render(edge)
            guard ChatImageLimits.accepts(width: image.width, height: image.height) else { throw ChatPrepError.dimensions }
            let jpeg = try encodeJPEG(image, quality: quality)
            if jpeg.count <= ChatAttachmentLimits.imageBytes {
                return PreparedAttachment(kind: "image", mime: "image/jpeg", filename: jpegName(filename), data: jpeg,
                                          pixelSize: CGSize(width: image.width, height: image.height))
            }
            if !fullResolution { edge = Int(Double(edge) * 0.8) }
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

    /// The JPEG with every segment the policy refuses removed — before the first scan, between progressive scans and
    /// after the last — and nothing kept after the end of the image. Entropy-coded data is copied as it is (0xFF00
    /// stuffing, restart markers and fill bytes walked through). Bytes it can't walk are returned unchanged (the Mac
    /// refuses them).
    public static func strip(_ data: Data) -> Data {
        let bytes = [UInt8](data)
        guard let walked = walk(bytes) else { return data }
        var out: [UInt8] = []
        out.reserveCapacity(bytes.count)
        for piece in walked where piece.keep { out.append(contentsOf: bytes[piece.range]) }
        return Data(out)
    }

    /// The application segments and comments a JPEG carries anywhere (for checks and tests).
    public static func segments(_ data: Data) -> [(marker: UInt8, body: Data)] {
        let bytes = [UInt8](data)
        return (walk(bytes) ?? []).compactMap { piece in
            guard let marker = piece.marker, piece.range.count >= 4 else { return nil }
            return (marker, Data(bytes[(piece.range.lowerBound + 4)..<piece.range.upperBound]))
        }
    }

    /// The file as pieces in order: SOI, each marker segment (with its marker), each scan's entropy data, EOI. Nil when it
    /// isn't a JPEG this can walk to its end.
    private static func walk(_ bytes: [UInt8]) -> [(range: Range<Int>, marker: UInt8?, keep: Bool)]? {
        guard bytes.count >= 4, bytes[0] == 0xff, bytes[1] == 0xd8 else { return nil }
        var pieces: [(range: Range<Int>, marker: UInt8?, keep: Bool)] = [(0..<2, nil, true)]
        var at = 2
        while at + 2 <= bytes.count {
            guard bytes[at] == 0xff else { return nil }
            let marker = bytes[at + 1]
            if marker == 0xff { at += 1; continue }
            if marker == 0xd9 { pieces.append((at..<(at + 2), nil, true)); return pieces }
            if marker == 0x01 || (0xd0...0xd7).contains(marker) { pieces.append((at..<(at + 2), nil, true)); at += 2; continue }
            guard at + 4 <= bytes.count else { return nil }
            let length = Int(bytes[at + 2]) << 8 | Int(bytes[at + 3])
            guard length >= 2, at + 2 + length <= bytes.count else { return nil }
            let body = Data(bytes[(at + 4)..<(at + 2 + length)])
            let isMeta = (0xe0...0xef).contains(marker) || marker == 0xfe
            pieces.append((at..<(at + 2 + length), isMeta ? marker : nil, keeps(marker: marker, body: body)))
            at += 2 + length
            if marker == 0xda {
                // The scan's entropy-coded data, up to the next marker that isn't stuffing, a restart or fill.
                let start = at
                var next = at
                while true {
                    guard let found = bytes[next...].firstIndex(of: 0xff), found + 1 < bytes.count else { return nil }
                    let after = bytes[found + 1]
                    if after == 0x00 || (0xd0...0xd7).contains(after) { next = found + 2; continue }
                    if after == 0xff { next = found + 1; continue }
                    at = found
                    break
                }
                pieces.append((start..<at, nil, true))
            }
        }
        return nil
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
