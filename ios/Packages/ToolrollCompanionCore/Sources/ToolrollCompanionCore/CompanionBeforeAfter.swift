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

    public init(before: Side?, after: Side?, reading: String? = nil, words: String? = nil) {
        self.before = before
        self.after = after
        self.reading = reading
        self.words = words
    }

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
        switch (before, after) {
        case (nil, .some): return "No before screenshot was saved."
        case (.some, nil): return "No after screenshot was saved."
        default: return nil
        }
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
/// to fit a shorter one.
public struct ProofDifference: @unchecked Sendable {
    /// The changed pixels, on the after picture's shape.
    public let heatmap: CGImage?
    /// "4.2% changed".
    public let summary: String
    /// Where the changes are, as fractions of the after picture's height; nil when nothing changed.
    public let rows: ClosedRange<Double>?

    public static func compare(before: CGImage, after: CGImage, maxWidth: Int = 640) -> ProofDifference {
        let sameShape = abs(ratio(before) - ratio(after)) < 0.005
        let result = CanvasVisualDiff.compare(before: sameShape ? before : placed(before, on: after, maxWidth: maxWidth) ?? before, after: after, maxWidth: maxWidth)
        let amount = result.isIdentical ? "No visible change"
            : result.changedPercent < 0.1 ? "Less than 0.1% changed" : String(format: "%.1f%% changed", result.changedPercent)
        return ProofDifference(heatmap: result.isIdentical ? nil : result.heatmapImage,
                               summary: sameShape ? amount : amount + " · different sizes",
                               rows: result.isIdentical ? nil : result.heatmapImage.flatMap(changedRows))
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

    private static func changedRows(_ heatmap: CGImage) -> ClosedRange<Double>? {
        guard let data = heatmap.dataProvider?.data, let bytes = CFDataGetBytePtr(data) else { return nil }
        func changed(_ row: Int) -> Bool {
            stride(from: row * heatmap.bytesPerRow + 3, to: row * heatmap.bytesPerRow + heatmap.width * 4, by: 4).contains { bytes[$0] != 0 }
        }
        let rows = 0..<heatmap.height
        guard let first = rows.first(where: changed), let last = rows.last(where: changed) else { return nil }
        return Double(first) / Double(heatmap.height)...Double(last + 1) / Double(heatmap.height)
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

/// One zoom for every picture on screen, so both sides always show the same place: 1× to 4×, never dragged off.
public struct ProofZoom: Equatable, Sendable {
    public private(set) var scale: Double = 1
    public private(set) var offset: CGSize = .zero
    private var heldScale: Double = 1
    private var heldOffset: CGSize = .zero

    public init() {}

    public var isZoomed: Bool { scale > 1 }

    public mutating func pinch(_ magnification: Double, in size: CGSize) {
        scale = min(4, max(1, heldScale * magnification))
        offset = kept(offset, in: size)
    }

    public mutating func drag(_ travel: CGSize, in size: CGSize) {
        offset = kept(CGSize(width: heldOffset.width + travel.width, height: heldOffset.height + travel.height), in: size)
    }

    public mutating func settle() {
        heldScale = scale
        heldOffset = offset
    }

    public mutating func toggle() {
        self = ProofZoom(scale: isZoomed ? 1 : 2)
    }

    public mutating func step(in larger: Bool, size: CGSize) {
        settle()
        pinch(larger ? 1.5 : 1 / 1.5, in: size)
        settle()
    }

    private init(scale: Double) {
        self.scale = scale
        heldScale = scale
    }

    private func kept(_ offset: CGSize, in size: CGSize) -> CGSize {
        let x = size.width * (scale - 1) / 2, y = size.height * (scale - 1) / 2
        return CGSize(width: min(x, max(-x, offset.width)), height: min(y, max(-y, offset.height)))
    }
}
