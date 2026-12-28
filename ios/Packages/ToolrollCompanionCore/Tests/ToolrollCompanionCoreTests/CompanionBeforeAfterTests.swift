import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import ToolrollCompanionCore

private func shot(_ artifact: Int, _ caption: String) -> ResultScreenshot {
    ResultScreenshot(artifact: artifact, caption: caption, path: caption, mime: "image/png", size: 1)
}

/// A white picture with one black block.
private func picture(_ width: Int, _ height: Int, block: CGRect? = nil) throws -> CGImage {
    let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                         space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    if let block {
        context.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1))
        context.fill(CGRect(x: block.minX, y: Double(height) - block.maxY, width: block.width, height: block.height))
    }
    return try #require(context.makeImage())
}

@Test("Comparisons decode as the Mac writes them; without the field every screenshot stays in the row")
func comparisonsDecode() throws {
    let data = try repoFixture("companion-work-result.json")
    let evidence = try JSONDecoder().decode(TaskResultEvidence.self, from: data)
    let one = try #require(evidence.beforeAfter?.first)
    #expect(one.before?.shot.artifact == 11 && one.after?.shot.artifact == 12 && one.after?.run == 2)
    #expect(one.reading == nil && one.words == nil && one.standing == .unsettled)
    #expect(evidence.otherScreenshots.isEmpty)

    var object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    object["beforeAfter"] = nil
    let older = try JSONDecoder().decode(TaskResultEvidence.self, from: JSONSerialization.data(withJSONObject: object))
    #expect(older.beforeAfter == nil)
    #expect(older.otherScreenshots == older.screenshots && older.screenshots.count == 2)
}

@Test("A screenshot leaves the row only when a comparison shows it for this same build")
func otherScreenshots() {
    let pair = ResultComparison(before: .init(run: 3, shot: shot(7, "cart.png")), after: .init(run: 5, shot: shot(8, "cart.png")))
    let evidence = TaskResultEvidence(version: 1, task: "t", run: 5, screenshots: [shot(7, "menu.png"), shot(8, "cart.png")], checks: nil, beforeAfter: [pair])
    #expect(evidence.otherScreenshots.map(\.artifact) == [7])
    #expect(!TaskResultEvidence(version: 1, task: "t", run: 5, screenshots: [], checks: nil, beforeAfter: [pair]).isEmpty)
}

@Test("Only a fixed reading counts as passing", arguments: [
    ("fixed", ResultComparison.Standing.passes), ("still-failing", .fails), ("failing", .fails), ("out-of-date", .unsettled), ("check-changed", .unsettled), ("a newer word", .unsettled),
])
func comparisonStanding(reading: String, standing: ResultComparison.Standing) {
    #expect(ResultComparison(before: nil, after: nil, reading: reading).standing == standing)
}

@Test("A comparison is named by what both sides show, and says which side has no picture")
func comparisonWords() {
    func named(_ caption: String) -> String? { ResultComparison(before: nil, after: .init(run: 1, shot: shot(1, caption))).title }
    #expect(named("evidence/payouts-after.png") == "Payouts")
    #expect(named("After: every row lines up") == "Every row lines up")
    #expect(named("evidence/after.png") == nil)
    #expect(named("Afternoon menu") == "Afternoon menu")
    let side = ResultComparison.Side(run: 1, shot: shot(1, "a"))
    #expect(ResultComparison(before: nil, after: side).missing == "No before screenshot was saved.")
    #expect(ResultComparison(before: side, after: nil).missing == "No after screenshot was saved.")
    #expect(ResultComparison(before: side, after: side).missing == nil)
    // Saved and unreadable is not the same as never saved.
    #expect(ResultComparison(before: side, after: nil, unread: true).missing == "The after screenshot couldn't be read.")
    #expect(ResultComparison(before: side, after: nil).build(.before) == "Build #1")
    #expect(ResultComparison(before: side, after: nil).build(.after) == nil)
}

@Test("The difference marks the rows that changed, and never squeezes a longer page to fit")
func proofDifference() throws {
    let plain = try picture(100, 200), marked = try picture(100, 200, block: CGRect(x: 10, y: 150, width: 50, height: 20))
    let changed = try ProofDifference.compare(before: plain, after: marked)
    #expect(changed.summary == "5.0% changed")
    #expect(changed.area == CGRect(x: 0.1, y: 0.75, width: 0.5, height: 0.1))
    #expect(changed.heatmap != nil)
    let same = try ProofDifference.compare(before: marked, after: marked)
    #expect(same.summary == "No clear difference found" && same.rows == nil && same.heatmap == nil)
    // The same page, twice as long: the block they share is no change, only the added half is.
    let longer = try ProofDifference.compare(before: marked, after: picture(100, 400, block: CGRect(x: 10, y: 150, width: 50, height: 20)))
    #expect(longer.summary == "50.0% changed · different sizes")
    #expect(longer.rows == 0.5...1)
}

@Test("A tall picture opens at its top, or where it changed when that is out of sight")
func proofWindow() {
    #expect(ProofLayout.scroll(picture: 800, window: 400, rows: nil) == 0)
    #expect(ProofLayout.scroll(picture: 300, window: 400, rows: 0.9...1) == 0)
    #expect(ProofLayout.scroll(picture: 800, window: 400, rows: 0.1...0.4) == 0)
    #expect(ProofLayout.scroll(picture: 800, window: 400, rows: 0.6...0.7) == 320)
    #expect(ProofLayout.scroll(picture: 800, window: 400, rows: 0.95...1) == 400)
    // Phone screens sit beside each other; wide pages one above the other.
    #expect(!ProofLayout.stacks(width: 390, height: 640, ratio: 2.16))
    #expect(ProofLayout.stacks(width: 390, height: 640, ratio: 0.6))
}

@Test("A comparison nobody waits for any more stops")
func proofDifferenceStops() async throws {
    let plain = try picture(100, 200)
    let work = Task {
        withUnsafeCurrentTask { $0?.cancel() }
        return try ProofDifference.compare(before: plain, after: plain)
    }
    await #expect(throws: CancellationError.self) { try await work.value }
}

@Test("Zoom stays between 1× and 4× and keeps the picture on screen")
func proofZoom() {
    let size = CGSize(width: 100, height: 200)
    var zoom = ProofZoom()
    zoom.drag(CGSize(width: 40, height: 40), in: size)
    #expect(zoom.offset == .zero)
    zoom.dragEnded()
    zoom.pinch(9, in: size)
    #expect(zoom.scale == 4)
    zoom.pinchEnded()
    zoom.drag(CGSize(width: 1_000, height: -50), in: size)
    #expect(zoom.offset == CGSize(width: 150, height: -50))
    zoom.dragEnded()
    zoom.pinch(0.1, in: size)
    #expect(zoom.scale == 1 && zoom.offset == .zero)
}

@Test("The point under the fingers stays put, and a drag that outlasts the pinch doesn't jump")
func proofZoomPoint() {
    let size = CGSize(width: 100, height: 200)
    var zoom = ProofZoom()
    zoom.toggle(at: CGPoint(x: 20, y: -60), in: size)
    // 20 right and 60 up of the middle, twice as far out, moved back by as much.
    #expect(zoom.scale == 2 && zoom.offset == CGSize(width: -20, height: 60))
    zoom.pinch(1.5, at: CGPoint(x: 20, y: -60), in: size)
    #expect(zoom.scale == 3 && zoom.offset == CGSize(width: -40, height: 120))
    zoom.drag(CGSize(width: 10, height: 0), in: size)
    zoom.pinchEnded()
    zoom.drag(CGSize(width: 15, height: 0), in: size)
    #expect(zoom.offset == CGSize(width: -25, height: 120))
    zoom.dragEnded()
    zoom.toggle(at: .zero, in: size)
    #expect(zoom == ProofZoom())
    // A drag that was moving the divider doesn't move the picture once a pinch starts.
    zoom.drag(CGSize(width: 40, height: 0), in: size)
    zoom.pinch(2, in: size)
    #expect(zoom.offset == .zero)
}

@Test("One finger moves the divider; a pinch puts it back and never moves it")
func proofWipe() {
    var wipe = ProofWipe()
    wipe.slide(to: 0.3)
    #expect(wipe.split == 0.3)
    wipe.slideEnded()
    wipe.slide(to: 0.4)
    wipe.pinch()
    #expect(wipe.split == 0.3)
    wipe.slide(to: 0.9)
    // The first finger is still down: it keeps waiting.
    wipe.pinchEnded()
    wipe.slide(to: 0.8)
    #expect(wipe.split == 0.3)
    wipe.slideEnded()
    wipe.slide(to: 2)
    #expect(wipe.split == 1)
    wipe.slideEnded()
    // Both fingers at once: the drag is only noticed after the pinch.
    wipe.pinch()
    wipe.slide(to: 0.1)
    wipe.slideEnded()
    wipe.slide(to: 0.1)
    #expect(wipe.split == 1)
    wipe.pinchEnded()
    wipe.slideEnded()
    wipe.slide(to: 0.1)
    #expect(wipe.split == 0.1)
}

@Test("A picture is decoded no larger than its place needs, and in full only when asked")
func proofImageDetail() throws {
    func png(_ image: CGImage) throws -> Data {
        let data = NSMutableData()
        let out = try #require(CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(out, image, nil)
        #expect(CGImageDestinationFinalize(out))
        return data as Data
    }
    let phone = try png(picture(1_980, 3_000)), wide = try png(picture(2_000, 1_000)), small = try png(picture(100, 200))
    func size(_ data: Data, _ detail: ProofDetail) throws -> [Int] {
        let decoded = try #require(ProofImage.decode(data, detail))
        return [decoded.image.width, decoded.image.height, decoded.isReduced ? 1 : 0]
    }
    #expect(try size(phone, .row) == [396, 600, 1])
    #expect(try size(phone, .page) == [1_320, 2_000, 1])
    #expect(try size(phone, .full) == [1_980, 3_000, 0])
    // A wide picture fills the row by its height.
    #expect(try size(wide, .row) == [1_200, 600, 1])
    #expect(try size(small, .page) == [100, 200, 0])
    #expect(ProofImage.decode(Data("no picture".utf8), .page) == nil)
    let long = try #require(ProofImage.decode(png(picture(1_000, 20_000)), .full))
    #expect(long.isReduced && Double(long.image.width * long.image.height) < ProofImage.mostPixels * 1.01)
}

@Test("Kept pictures are bounded by their bytes, the ones used longest ago going first")
func byteCache() {
    var cache = ByteCache<String>(limit: 100)
    cache.keep("a", for: "a", bytes: 40)
    cache.keep("b", for: "b", bytes: 40)
    #expect(cache.value("a") == "a")
    cache.keep("c", for: "c", bytes: 40)
    #expect(cache.value("b") == nil && cache.value("a") == "a" && cache.value("c") == "c" && cache.bytes == 80)
    cache.keep("a2", for: "a", bytes: 10)
    #expect(cache.value("a") == "a2" && cache.bytes == 50)
    cache.keep("huge", for: "huge", bytes: 101)
    #expect(cache.value("huge") == nil && cache.bytes == 50)
    cache.removeAll()
    #expect(cache.value("a") == nil && cache.bytes == 0)
}
