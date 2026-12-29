import CryptoKit
import Foundation
import Testing
@testable import ToolrollShared
#if canImport(CoreGraphics)
import CoreGraphics
#endif

private let pngHead: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]

private func fakePNG(_ count: Int) -> Data {
    var data = Data(pngHead)
    data.append(Data((0..<max(0, count - pngHead.count)).map { UInt8(truncatingIfNeeded: $0 &* 31) }))
    return data
}

@Test("CanvasRemotePin clamps coordinates to 0.02...0.98 and checks variant visibility")
func canvasPinClamping() {
    let p1 = CanvasRemotePin(
        id: "r-1", screen: "web:home", variant: .mobile, kind: .change, status: .open,
        body: "Fix", author: "you", element: nil, x: 7.0, y: -1.0, createdAt: nil, task: nil
    )
    #expect(p1.clampedX == 0.98)
    #expect(p1.clampedY == 0.02)
    #expect(p1.shows(on: .mobile))
    #expect(!p1.shows(on: .desktop))

    let p2 = CanvasRemotePin(
        id: "r-2", screen: nil, variant: nil, kind: .comment, status: .filed,
        body: "Note", author: "you", element: nil, x: .nan, y: .infinity, createdAt: nil, task: nil
    )
    #expect(p2.clampedX == 0.5)
    #expect(p2.clampedY == 0.5)
    #expect(!p2.shows(on: .desktop) && !p2.shows(on: .mobile))
    #expect(CanvasPinId.isPlainRequestId("r-abc_123"))
    #expect(!CanvasPinId.isPlainRequestId("../escape"))
}

@Test("CanvasImageCache scopes by pairing, evicts LRU, and respects generation tickets")
func canvasImageCacheBehavior() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("shared-canvas-cache-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }

    let cache = CanvasImageCache(directory: dir, limitBytes: 40_000)
    let first = CanvasImageData(key: "k1", data: fakePNG(9_000))
    #expect(cache.save(first, scope: "s1", project: "p1", kind: .full, ticket: cache.ticket()))
    #expect(cache.load(scope: "s1", project: "p1", key: "k1", kind: .full) == first)
    #expect(cache.load(scope: "s2", project: "p1", key: "k1", kind: .full) == nil)
    #expect(!cache.save(CanvasImageData(key: "bad", data: Data("not-png".utf8)), scope: "s1", project: "p1", kind: .full, ticket: cache.ticket()))

    let old = cache.url(scope: "s1", project: "p1", key: "k1", kind: .full)
    try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -3600)], ofItemAtPath: old.path)
    for n in 2...7 {
        #expect(cache.save(CanvasImageData(key: "k\(n)", data: fakePNG(9_000)), scope: "s1", project: "p1", kind: .full, ticket: cache.ticket()))
    }
    #expect(!FileManager.default.fileExists(atPath: old.path))

    let staleTicket = cache.ticket()
    cache.delete(scope: "s1")
    #expect(!cache.save(first, scope: "s1", project: "p1", kind: .thumb, ticket: staleTicket))

    let restarted = CanvasImageCache(directory: dir, limitBytes: 40_000)
    for n in 1...4 {
        let image = CanvasImageData(key: "p\(n)", data: fakePNG(10_000))
        #expect(restarted.save(image, scope: "s2", project: "p1", kind: .full, ticket: restarted.ticket()))
        let file = restarted.url(scope: "s2", project: "p1", key: image.key, kind: .full)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: Double(n))], ofItemAtPath: file.path)
    }
    let reopened = CanvasImageCache(directory: dir, limitBytes: 40_000)
    #expect(reopened.save(first, scope: "s1", project: "p1", kind: .full, ticket: reopened.ticket()))
    let remaining = try FileManager.default.contentsOfDirectory(atPath: reopened.folder(scope: "s2").path)
    #expect(remaining.count == 3)

    let gate = CanvasResultGate()
    let t = gate.begin()
    #expect(gate.isCurrent(t))
    gate.retire()
    #expect(!gate.isCurrent(t))
    #expect(!gate.isCurrent(gate.begin()))
}

#if canImport(CoreGraphics)
@Test("CanvasVisualDiff detects identical vs modified pixels")
func canvasVisualDiffTest() {
    func solid(_ fillBox: CGRect? = nil) -> CGImage {
        let cs = CGColorSpace(name: CGColorSpace.sRGB)!
        let ctx = CGContext(data: nil, width: 100, height: 100, bitsPerComponent: 8, bytesPerRow: 400, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.setFillColor(red: 0.1, green: 0.1, blue: 0.1, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: 100, height: 100))
        if let box = fillBox {
            ctx.setFillColor(red: 0.95, green: 0.95, blue: 0.95, alpha: 1.0)
            ctx.fill(box)
        }
        return ctx.makeImage()!
    }
    let a = solid()
    let b = solid()
    let c = solid(CGRect(x: 0, y: 0, width: 50, height: 50))
    #expect(CanvasVisualDiff.compare(before: a, after: b).isIdentical)
    let diff = CanvasVisualDiff.compare(before: a, after: c)
    #expect(!diff.isIdentical)
    #expect(diff.changedPercent > 24.0 && diff.changedPercent < 26.0)
}
#endif

@Test("The finding limit warns before submission while the full pin is still valid")
func canvasNoteLimits() {
    let summary = String(repeating: "📝", count: 500)
    #expect(CanvasNote.notice(summary) == nil)
    #expect(CanvasNote.notice(summary + "!") != nil)
    let full = String(repeating: summary, count: 4)
    #expect(!CanvasNote.tooLong(full))
    #expect(CanvasNote.tooLong(full + "!"))
}
