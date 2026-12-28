import CoreGraphics
import Foundation
import Testing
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
}

@Test("The difference marks the rows that changed, and never squeezes a longer page to fit")
func proofDifference() throws {
    let plain = try picture(100, 200), marked = try picture(100, 200, block: CGRect(x: 10, y: 150, width: 50, height: 20))
    let changed = ProofDifference.compare(before: plain, after: marked)
    #expect(changed.summary == "5.0% changed")
    #expect(changed.rows == 0.75...0.85)
    #expect(changed.heatmap != nil)
    let same = ProofDifference.compare(before: marked, after: marked)
    #expect(same.summary == "No visible change" && same.rows == nil && same.heatmap == nil)
    // The same page, twice as long: the block they share is no change, only the added half is.
    let longer = ProofDifference.compare(before: marked, after: try picture(100, 400, block: CGRect(x: 10, y: 150, width: 50, height: 20)))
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

@Test("Zoom stays between 1× and 4× and keeps the picture on screen")
func proofZoom() {
    let size = CGSize(width: 100, height: 200)
    var zoom = ProofZoom()
    zoom.drag(CGSize(width: 40, height: 40), in: size)
    #expect(zoom.offset == .zero)
    zoom.pinch(9, in: size)
    #expect(zoom.scale == 4)
    zoom.settle()
    zoom.drag(CGSize(width: 1_000, height: -50), in: size)
    #expect(zoom.offset == CGSize(width: 150, height: -50))
    zoom.settle()
    zoom.pinch(0.1, in: size)
    #expect(zoom.scale == 1 && zoom.offset == .zero)
    zoom.toggle()
    #expect(zoom.scale == 2)
    zoom.toggle()
    #expect(!zoom.isZoomed)
}
