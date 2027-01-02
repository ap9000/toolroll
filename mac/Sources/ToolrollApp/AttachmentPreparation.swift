import Foundation
import ImageIO
import ToolrollCore
import enum ToolrollShared.ChatImageLimits
import UniformTypeIdentifiers

actor AttachmentPreparation {
    static let shared = AttachmentPreparation()

    struct Image: Sendable {
        let data: Data
        let mime: String
    }

    func read(_ url: URL, limit: Int) throws -> Data? {
        try Task.checkCancellation()
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        guard let data = try handle.read(upToCount: limit + 1), data.count <= limit else { return nil }
        return data
    }

    func prepare(_ url: URL, fullResolution: Bool) throws -> Image {
        try Task.checkCancellation()
        return try autoreleasepool {
            let failure = ToolrollClientError.refused("Couldn’t read this image. Choose another image and try again.")
            guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
                  let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? Int,
                  let height = properties[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0 else { throw failure }
            if fullResolution && !ChatImageLimits.accepts(width: width, height: height) {
                throw ToolrollClientError.refused(ChatImageLimits.dimensionMessage)
            }
            let longest = max(width, height)
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: fullResolution ? longest : min(1600, longest)
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
                  ChatImageLimits.accepts(width: image.width, height: image.height) else { throw failure }
            try Task.checkCancellation()
            let alpha = properties[kCGImagePropertyHasAlpha] as? Bool == true
            let png = CGImageSourceGetType(source) == UTType.png.identifier as CFString
            let type: UTType = alpha || (png && image.width * image.height <= 1_000_000) ? .png : .jpeg
            let output = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil),
                  let mime = type.preferredMIMEType else { throw failure }
            let encoding = [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary
            CGImageDestinationAddImage(destination, image, type == .jpeg ? encoding : nil)
            guard CGImageDestinationFinalize(destination), output.length > 0 else { throw failure }
            guard output.length <= 4 * 1_024 * 1_024 else {
                throw ToolrollClientError.refused("The encoded image exceeds 4 MB. Choose a smaller image or turn off full resolution.")
            }
            return Image(data: output as Data, mime: mime)
        }
    }

    func inline(_ attachments: [ComposerAttachment], prepared: [UUID: Image],
                fullResolution: Bool) throws -> [ToolrollClient.LeadImageUpload] {
        try attachments.filter { $0.kind == .image }.prefix(4).map { item in
            try Task.checkCancellation()
            let image = try prepared[item.id] ?? prepare(URL(fileURLWithPath: item.path), fullResolution: fullResolution)
            return ToolrollClient.LeadImageUpload(filename: item.displayName, mediaType: image.mime,
                                                  dataBase64: image.data.base64EncodedString())
        }
    }
}
