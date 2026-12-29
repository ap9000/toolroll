import Foundation

/// Quantized viewport snapshot for `ShelfThreadScroll`. Because it records only rounded viewport
/// height and coarse top/bottom/overflow booleans, normal scrolling across the middle of a page
/// keeps the snapshot equal and avoids firing resize callbacks on every scroll frame.
public struct ShelfScrollViewport: Equatable, Sendable {
    public let height: Int
    public let scrolledFromTop: Bool
    public let overflows: Bool
    public let nearBottom: Bool
    public let hasGapBelow: Bool

    public init(offsetY: Double, contentHeight: Double, viewportHeight: Double) {
        let clampedViewport = max(0, viewportHeight)
        let clampedContent = max(0, contentHeight)
        let gap = clampedContent - offsetY - clampedViewport
        self.height = Int(clampedViewport.rounded())
        self.scrolledFromTop = offsetY > 1
        self.overflows = clampedContent > clampedViewport + 1
        self.nearBottom = gap <= 1
        self.hasGapBelow = gap > 0.5
    }
}

/// Decides whether shrinking the scroll viewport (for example when the live shelf expands) should
/// keep the bottom edge pinned.
///
/// Pages that open at the top (`!old.scrolledFromTop`) or have not yet overflowed the viewport
/// (`!old.overflows`, such as a task result page still laying out its body and bottom dock on open)
/// must stay at their top and never jump to the bottom.
public enum ShelfScrollResizePolicy {
    public static func shouldKeepBottom(from old: ShelfScrollViewport, to new: ShelfScrollViewport, scrolling: Bool = false) -> Bool {
        !scrolling && old.height > 0
            && new.height > 0
            && new.height < old.height
            && old.overflows
            && old.scrolledFromTop
            && old.nearBottom
            && new.hasGapBelow
    }
}
