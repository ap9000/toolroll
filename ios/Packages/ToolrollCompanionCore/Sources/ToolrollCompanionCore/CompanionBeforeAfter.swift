import CoreGraphics
import Foundation
import enum ToolrollShared.CanvasVisualDiff

/// One before/after comparison of a result (`task.result` `beforeAfter`, src/companion/before-after.ts). The Mac pairs
/// the screenshots; the phone only shows them. An older Mac sends none.
public struct ResultComparison: Codable, Equatable, Hashable, Sendable {
    /// One side: a screenshot and the build that saved it, which is the run its bytes are read from.
    public struct Side: Codable, Equatable, Hashable, Sendable {
        public let run: Int
        public let shot: ResultScreenshot

        public init(run: Int, shot: ResultScreenshot) {
            self.run = run
            self.shot = shot
        }
    }

    public let before: Side?
    public let after: Side?
    /// How the saved failure reads now ("fixed", "still-failing", "out-of-date"…); nil when no check ties the two.
    public let reading: String?
    /// The Mac's own sentence for that reading.
    public let words: String?
    /// The missing side's screenshots exist but the Mac couldn't read them; nil when that build saved none.
    public let unread: Bool?

    public init(before: Side?, after: Side?, reading: String? = nil, words: String? = nil, unread: Bool? = nil) {
        self.before = before
        self.after = after
        self.reading = reading
        self.words = words
        self.unread = unread
    }

    public subscript(side: ProofSide) -> Side? { side == .before ? before : after }

    /// The build a side's picture is from: "Build #3".
    public func build(_ side: ProofSide) -> String? { self[side].map { "Build #\($0.run)" } }

    public enum Standing: Sendable { case passes, fails, unsettled }

    /// Only "fixed" reads as a pass. A reading this phone doesn't know never does.
    public var standing: Standing {
        switch reading {
        case "fixed": return .passes
        case "still-failing", "failing": return .fails
        default: return .unsettled
        }
    }

    /// What both sides show, from the agent's caption without its "before" or "after"; nil when nothing is left.
    public var title: String? {
        guard let shot = (after ?? before)?.shot else { return nil }
        let words = shot.title.replacingOccurrences(of: #"\b(before|after)\b"#, with: "", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: " :-–—·()"))
        return words.isEmpty ? nil : words.prefix(1).uppercased() + words.dropFirst()
    }

    /// Said when a side has no screenshot, so one picture is never read as a comparison.
    public var missing: String? {
        guard (before == nil) != (after == nil) else { return nil }
        let side = before == nil ? "before" : "after"
        return unread == true ? "The \(side) screenshot couldn't be read." : "No \(side) screenshot was saved."
    }
}

extension TaskResultEvidence {
    /// The run's screenshots that no comparison already shows.
    public var otherScreenshots: [ResultScreenshot] {
        let shown = Set((beforeAfter ?? []).flatMap { [$0.before, $0.after] }.compactMap { $0 }.filter { $0.run == run }.map(\.shot.artifact))
        return screenshots.filter { !shown.contains($0.artifact) }
    }
}

public enum ProofSide: String, Sendable {
    case before = "Before", after = "After"
}

public enum ProofMode: String, CaseIterable, Identifiable, Sendable {
    case wipe = "Wipe", sideBySide = "Side by side", diff = "Diff"
    public var id: String { rawValue }
}

/// What changed between the two pictures. They line up at the top left at one width, so a longer page isn't squeezed
/// to fit a shorter one. Compared small and with some tolerance, so finding nothing is never called "no change".
public struct ProofDifference: @unchecked Sendable {
    /// The changed pixels, on the after picture's shape.
    public let heatmap: CGImage?
    /// "4.2% changed".
    public let summary: String
    /// Where the changes are, as fractions of the after picture; nil when none were found.
    public let area: CGRect?

    public var rows: ClosedRange<Double>? { area.map { $0.minY...$0.maxY } }
    public var bytes: Int { heatmap.map { $0.bytesPerRow * $0.height } ?? 0 }

    /// Throws only when its task is cancelled.
    public static func compare(before: CGImage, after: CGImage, maxWidth: Int = 640) throws -> ProofDifference {
        let sameShape = abs(ratio(before) - ratio(after)) < 0.005
        let placed = sameShape ? before : placed(before, on: after, maxWidth: maxWidth) ?? before
        try Task.checkCancellation()
        let result = CanvasVisualDiff.compare(before: placed, after: after, maxWidth: maxWidth)
        try Task.checkCancellation()
        let amount = result.isIdentical ? "No clear difference found"
            : result.changedPercent < 0.1 ? "Less than 0.1% changed" : String(format: "%.1f%% changed", result.changedPercent)
        return ProofDifference(heatmap: result.isIdentical ? nil : result.heatmapImage,
                               summary: sameShape ? amount : amount + " · different sizes",
                               area: result.isIdentical ? nil : result.heatmapImage.flatMap(changedArea))
    }

    static func ratio(_ image: CGImage) -> Double { Double(image.height) / Double(max(1, image.width)) }

    private static func placed(_ image: CGImage, on other: CGImage, maxWidth: Int) -> CGImage? {
        let width = min(maxWidth, other.width), height = max(1, Int((Double(width) * ratio(other)).rounded()))
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.interpolationQuality = .medium
        let drawn = Double(width) * ratio(image)
        context.draw(image, in: CGRect(x: 0, y: Double(height) - drawn, width: Double(width), height: drawn))
        return context.makeImage()
    }

    private static func changedArea(_ heatmap: CGImage) -> CGRect? {
        guard let data = heatmap.dataProvider?.data, let bytes = CFDataGetBytePtr(data) else { return nil }
        var left = heatmap.width, right = -1, top = heatmap.height, bottom = -1
        for row in 0..<heatmap.height {
            for column in 0..<heatmap.width where bytes[row * heatmap.bytesPerRow + column * 4 + 3] != 0 {
                left = min(left, column); right = max(right, column)
                top = min(top, row); bottom = max(bottom, row)
            }
        }
        guard right >= 0 else { return nil }
        let width = Double(heatmap.width), height = Double(heatmap.height)
        return CGRect(x: Double(left) / width, y: Double(top) / height, width: Double(right + 1 - left) / width, height: Double(bottom + 1 - top) / height)
    }
}

public enum ProofLayout {
    /// How far down a tall picture to look through a shorter window: from its top, unless the change is out of sight.
    public static func scroll(picture: Double, window: Double, rows: ClosedRange<Double>?) -> Double {
        guard picture > window, let rows else { return 0 }
        let top = rows.lowerBound * picture, bottom = rows.upperBound * picture
        if bottom <= window { return 0 }
        let start = bottom - top >= window ? top - window * 0.1 : (top + bottom - window) / 2
        return min(max(0, start), picture - window)
    }

    /// Side by side means one above the other when that shows two wide pictures larger.
    public static func stacks(width: Double, height: Double, ratio: Double) -> Bool {
        guard width > 0, height > 0, ratio > 0 else { return false }
        return min(width, height / 2 / ratio) > min(width / 2, height / ratio)
    }
}

/// One zoom for every picture on screen, so both sides always show the same place: 1× to 4×, never dragged off. Points
/// are measured from the middle of the picture's space, and the point zoomed at stays where it is.
public struct ProofZoom: Equatable, Sendable {
    public private(set) var scale: Double = 1
    public private(set) var offset: CGSize = .zero
    private var heldScale: Double = 1
    private var heldOffset: CGSize = .zero
    // What the fingers have done so far, and how much of it is already held: a pinch and a drag overlap.
    private var magnification: Double = 1, heldMagnification: Double = 1
    private var travel: CGSize = .zero, heldTravel: CGSize = .zero
    private var anchor: CGPoint = .zero

    public init() {}

    public var isZoomed: Bool { scale > 1 }

    public mutating func pinch(_ magnification: Double, at point: CGPoint = .zero, in size: CGSize) {
        // A drag before the pinch moved the divider, not the picture.
        if !isZoomed { heldTravel = travel }
        self.magnification = magnification
        anchor = point
        place(in: size)
    }

    public mutating func drag(_ travel: CGSize, in size: CGSize) {
        self.travel = travel
        place(in: size)
    }

    public mutating func pinchEnded() {
        hold()
        magnification = 1
        heldMagnification = 1
    }

    public mutating func dragEnded() {
        hold()
        travel = .zero
        heldTravel = .zero
    }

    /// Twice the size at that point, or back.
    public mutating func toggle(at point: CGPoint, in size: CGSize) {
        let zoomed = isZoomed
        self = ProofZoom()
        if !zoomed { step(by: 2, at: point, in: size) }
    }

    public mutating func step(by factor: Double, at point: CGPoint, in size: CGSize) {
        pinch(factor, at: point, in: size)
        pinchEnded()
    }

    private mutating func hold() {
        heldScale = scale
        heldOffset = offset
        heldMagnification = magnification
        heldTravel = travel
    }

    private mutating func place(in size: CGSize) {
        scale = min(4, max(1, heldScale * magnification / heldMagnification))
        let grown = scale / heldScale
        let x = anchor.x - (anchor.x - heldOffset.width) * grown + travel.width - heldTravel.width
        let y = anchor.y - (anchor.y - heldOffset.height) * grown + travel.height - heldTravel.height
        let edgeX = size.width * (scale - 1) / 2, edgeY = size.height * (scale - 1) / 2
        offset = CGSize(width: min(edgeX, max(-edgeX, x)), height: min(edgeY, max(-edgeY, y)))
    }
}

/// Where the wipe's divider is, from the left. One finger moves it; a second one means a pinch, which puts it back and
/// leaves it alone until every finger has lifted.
public struct ProofWipe: Equatable, Sendable {
    public private(set) var split: Double = 0.5
    private var start: Double?
    private var pinching = false
    private var waits = false

    public init() {}

    public mutating func slide(to place: Double) {
        guard !waits else { return start = start ?? split }
        start = start ?? split
        split = min(1, max(0, place))
    }

    public mutating func pinch() {
        if !waits, let start { split = start }
        pinching = true
        waits = true
    }

    public mutating func pinchEnded() {
        pinching = false
        waits = start != nil
    }

    public mutating func slideEnded() {
        start = nil
        waits = pinching
    }

    public mutating func step(by amount: Double) { split = min(1, max(0, split + amount)) }
}
