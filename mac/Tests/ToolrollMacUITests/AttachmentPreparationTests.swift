import AppKit
import ImageIO
import Testing
import ToolrollCore
@testable import ToolrollApp

private extension AttachmentPreparation {
    func measured(_ url: URL) throws -> (Image, Bool) {
        (try prepare(url, fullResolution: false), Thread.isMainThread)
    }
}

@MainActor
@Test("Image uploads downsample off the main thread and reuse the same bytes for inline delivery")
func preparedImageUpload() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
    defer { try? FileManager.default.removeItem(at: url) }
    func write(width: Int, height: Int) throws {
        let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                             bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                             bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let image = try #require(context.makeImage())
        let target = try #require(CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(target, image, nil)
        try #require(CGImageDestinationFinalize(target))
    }
    try write(width: 2400, height: 1200)
    let worker = AttachmentPreparation.shared
    let (prepared, onMain) = try await worker.measured(url)
    #expect(!onMain)
    #expect(prepared.mime == "image/png")
    #expect(prepared.data.count <= 4 * 1024 * 1024)
    let source = try #require(CGImageSourceCreateWithData(prepared.data as CFData, nil))
    let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
    #expect(image.width == 1600 && image.height == 800)
    let cached = CanvasThumbnailCache.shared
    let thumb = await cached.load(atPath: url.path, maxPixelDimension: 420, revision: "first")
    #expect(thumb?.size == NSSize(width: 420, height: 210))
    #expect(cached.image(atPath: url.path, maxPixelDimension: 420, revision: "first") === thumb)
    try write(width: 8193, height: 32)
    await #expect(throws: ToolrollClientError.self) { try await worker.prepare(url, fullResolution: true) }
    let latest = await cached.load(atPath: url.path, maxPixelDimension: 420, revision: "second")
    #expect(latest != nil && latest !== thumb)
    let attachment = ComposerAttachment(kind: .image, path: url.path, displayName: "Screen")
    let fallback = try await worker.inline([attachment], prepared: [attachment.id: prepared], fullResolution: true)
    #expect(fallback.first?.dataBase64 == prepared.data.base64EncodedString())
}
