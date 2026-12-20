import Foundation

/// Rounded scroll geometry snapshot shared between iOS 18+ `onScrollGeometryChange` and the iOS 17 coordinate-space
/// fallback.
public struct ChatScrollMetrics: Equatable, Sendable {
    /// Scroll offset from the top of content (0 at top, increases when scrolling down).
    public let contentOffsetY: Double
    /// Total scrollable content height.
    public let contentHeight: Double
    /// Visible viewport height excluding top and bottom insets.
    public let viewportHeight: Double

    public init(contentOffsetY: Double, contentHeight: Double, viewportHeight: Double) {
        self.contentOffsetY = contentOffsetY
        self.contentHeight = contentHeight
        self.viewportHeight = viewportHeight
    }

    /// Points of content remaining below the visible viewport bottom (<= 0 when at/past bottom or short content).
    public var distanceFromBottom: Double {
        contentHeight - (contentOffsetY + viewportHeight)
    }

    /// Expected `contentOffsetY` when resting at the bottom of the content.
    public var bottomOffsetY: Double {
        max(0, contentHeight - viewportHeight)
    }

    /// Rounded to whole points so sub-pixel jitter does not trigger spurious state updates.
    public var quantized: ChatScrollMetrics {
        ChatScrollMetrics(
            contentOffsetY: contentOffsetY.rounded(),
            contentHeight: contentHeight.rounded(),
            viewportHeight: viewportHeight.rounded()
        )
    }
}

/// Preserves "follow the bottom" intent across streaming token updates, asynchronous Markdown layout expansions, and
/// user scrolling on both iOS 18+ (geometry + scroll phase) and iOS 17 (coordinate-space geometry fallback).
public struct ChatScrollFollowState: Equatable, Sendable {
    public static let bottomThreshold: Double = 80
    public static let catchUpThreshold: Double = 4
    public static let scrollUpTolerance: Double = 4
    public static let stepUpTolerance: Double = 2

    public enum GeometryAction: Equatable, Sendable {
        case none
        case catchUp
    }

    public private(set) var followingBottom = true
    public private(set) var newReply = false
    private var lastMetrics: ChatScrollMetrics?
    /// Highest non-rubber-banded `contentOffsetY` observed while pinned near the bottom. Used to detect slow
    /// multi-frame upward drags (including on iOS 17 where scroll-phase callbacks do not exist) before crossing 80 pt.
    private var pinnedOffsetY: Double?
    /// True while a programmatic jump-to-bottom is in flight toward the end.
    private var jumpingToBottom = false

    public init() {}

    /// Processes a scroll geometry update. Returns `.catchUp` when content growth (streaming or asynchronous Markdown
    /// parsing) pushed the bottom out of view while the user intends to follow the bottom.
    ///
    /// Any upward drag away from the bottom disengages bottom-following immediately — even before crossing 80 pt — so a
    /// streaming update never interrupts an active upward drag. A row the person just opened (`rowOpened`) grows in
    /// place: what it pushes out of view isn't followed.
    public mutating func observe(_ metrics: ChatScrollMetrics, userScrolling: Bool, rowOpened: Bool = false) -> GeometryAction {
        let previous = lastMetrics
        lastMetrics = metrics

        guard metrics.viewportHeight > 0 else { return .none }
        let gap = metrics.distanceFromBottom
        let near = gap <= Self.bottomThreshold
        let atBottom = gap <= Self.catchUpThreshold
        let clampedOffset = min(metrics.contentOffsetY, metrics.bottomOffsetY)

        let heightGrew = previous.map { metrics.contentHeight > $0.contentHeight + 1 } ?? false
        let heightShrank = previous.map { metrics.contentHeight < $0.contentHeight - 1 } ?? false
        if heightShrank, let pinned = pinnedOffsetY {
            pinnedOffsetY = min(pinned, metrics.bottomOffsetY)
        }

        if rowOpened, heightGrew, !atBottom {
            followingBottom = false
            pinnedOffsetY = nil
            jumpingToBottom = false
            return .none
        }

        // The keyboard closing makes the view taller and lowers the offset by as much: nobody scrolled up.
        let viewportGrowth = previous.map { max(0, metrics.viewportHeight - $0.viewportHeight) } ?? 0
        if viewportGrowth > 0 { pinnedOffsetY = pinnedOffsetY.map { max(0, $0 - viewportGrowth) } }

        let movedUpFromPin = pinnedOffsetY.map { metrics.contentOffsetY < $0 - Self.scrollUpTolerance } ?? false
        let movedUpFromPrev = previous.map { metrics.contentOffsetY < $0.contentOffsetY - viewportGrowth - Self.stepUpTolerance } ?? false
        let movedDownFromPrev = previous.map { metrics.contentOffsetY > $0.contentOffsetY + 1 } ?? false
        let viewportUnchanged = previous.map { metrics.viewportHeight >= $0.viewportHeight - 1 } ?? true
        let scrolledUp = !atBottom && !heightShrank && (movedUpFromPin || movedUpFromPrev)

        if userScrolling {
            jumpingToBottom = false
            if scrolledUp {
                followingBottom = false
                pinnedOffsetY = nil
            } else if atBottom || (near && (movedDownFromPrev || (followingBottom && !movedUpFromPrev))) {
                followingBottom = true
                newReply = false
                if atBottom {
                    pinnedOffsetY = max(pinnedOffsetY ?? clampedOffset, clampedOffset)
                } else if pinnedOffsetY == nil {
                    pinnedOffsetY = clampedOffset
                }
            } else if !near {
                followingBottom = false
                pinnedOffsetY = nil
            }
            return .none
        }

        if scrolledUp {
            jumpingToBottom = false
            followingBottom = false
            pinnedOffsetY = nil
            return .none
        }

        if near {
            jumpingToBottom = false
            if followingBottom {
                if atBottom {
                    pinnedOffsetY = max(pinnedOffsetY ?? clampedOffset, clampedOffset)
                } else if pinnedOffsetY == nil {
                    pinnedOffsetY = clampedOffset
                }
                newReply = false
                if heightGrew && !atBottom {
                    return .catchUp
                }
                return .none
            } else if atBottom || movedDownFromPrev {
                followingBottom = true
                newReply = false
                pinnedOffsetY = clampedOffset
                return .none
            } else {
                // User already disengaged inside the near zone; stay disengaged across streaming updates.
                return .none
            }
        }

        // Not near bottom (gap > 80 pt):
        if jumpingToBottom {
            // Programmatic jump in progress (moving down toward bottom): stay in follow mode until settled.
            return heightGrew ? .catchUp : .none
        }

        if followingBottom {
            if heightGrew || heightShrank {
                // Content changed (large streaming update, async Markdown, a corrected estimate) without user scrolling up.
                return .catchUp
            }
            if movedDownFromPrev {
                // Programmatic scroll is actively catching up toward the end.
                return .none
            }
            if viewportUnchanged, previous != nil {
                // Offset moved away from the bottom without content growth or viewport shrink (e.g. iOS 17 drag).
                followingBottom = false
                pinnedOffsetY = nil
            }
        }
        return .none
    }

    /// Handles a new reply / version update. Returns `true` when the view should scroll to the bottom.
    public mutating func noteReplyUpdate(userScrolling: Bool) -> Bool {
        guard followingBottom else {
            newReply = true
            return false
        }
        newReply = false
        return !userScrolling
    }

    /// Re-engages bottom following after an explicit "Jump to latest" tap or user send.
    public mutating func jumpToBottom() {
        followingBottom = true
        newReply = false
        pinnedOffsetY = nil
        jumpingToBottom = true
    }

    /// Resets state when switching conversations.
    public mutating func reset() {
        followingBottom = true
        newReply = false
        lastMetrics = nil
        pinnedOffsetY = nil
        jumpingToBottom = false
    }
}
