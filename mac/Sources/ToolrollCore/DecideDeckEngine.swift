import Foundation
import ToolrollShared

public enum DecideDeckPreferences {
    public static let enabledKey = "toolroll.swipeToDecideEnabled"

    public static func isEnabled(defaults: UserDefaults = .standard) -> Bool {
        defaults.bool(forKey: enabledKey)
    }

    public static func setEnabled(_ enabled: Bool, defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: enabledKey)
    }
}

public enum DecideSwipeDirection: String, Sendable, Equatable {
    case right
    case left
    case up
}

public struct DecideSwipeVerdict: Sendable, Equatable {
    public let allowed: Bool
    public let blockCode: String?
    public let reason: String?
    public let opensPrompt: String

    public init(allowed: Bool, blockCode: String? = nil, reason: String? = nil, opensPrompt: String = "none") {
        self.allowed = allowed
        self.blockCode = blockCode
        self.reason = reason
        self.opensPrompt = opensPrompt
    }
}

public enum DecideDeckPolicy {
    public static let defaultUndoWindowSeconds: TimeInterval = 4.0

    public static func evaluate(card: DecideCard, direction: DecideSwipeDirection) -> DecideSwipeVerdict {
        let choice: DecideChoice?
        switch direction {
        case .right:
            choice = card.mainChoice
        case .left:
            choice = card.otherChoices.first
        case .up:
            choice = card.upChoice
        }

        guard let choice else {
            return DecideSwipeVerdict(
                allowed: false,
                blockCode: "no-choice",
                reason: card.reason ?? "No swipe action is available for this card.",
                opensPrompt: "card"
            )
        }
        if choice.destructive || choice.tone == "danger" {
            return DecideSwipeVerdict(
                allowed: false,
                blockCode: "destructive",
                reason: choice.reason ?? "Destructive actions can't run from a swipe. Open the card.",
                opensPrompt: "card"
            )
        }
        if card.isPaid {
            return DecideSwipeVerdict(
                allowed: false,
                blockCode: "paid",
                reason: card.reason ?? "Paid actions require reviewing the card first.",
                opensPrompt: "card"
            )
        }
        if card.hasSecurityFinding {
            return DecideSwipeVerdict(
                allowed: false,
                blockCode: "security-finding",
                reason: card.reason ?? "Security and trust-boundary findings require reviewing the card.",
                opensPrompt: "card"
            )
        }
        if card.alreadyAnswered {
            return DecideSwipeVerdict(
                allowed: false,
                blockCode: "already-answered",
                reason: card.reason ?? "This was already answered elsewhere.",
                opensPrompt: "card"
            )
        }
        if card.hasUnansweredRequiredQuestion {
            return DecideSwipeVerdict(
                allowed: false,
                blockCode: "unanswered-required",
                reason: card.reason ?? "Answer the required question before proceeding.",
                opensPrompt: "card"
            )
        }
        if card.requiresAuth != "none" || choice.requiresAuth != "none" || choice.opensPrompt == "password" || choice.opensPrompt == "passkey" {
            return DecideSwipeVerdict(
                allowed: false,
                blockCode: "auth-required",
                reason: choice.reason ?? card.reason ?? "This action needs your password. Open the card.",
                opensPrompt: choice.opensPrompt == "none" ? "card" : choice.opensPrompt
            )
        }
        if choice.opensPrompt == "note" {
            return DecideSwipeVerdict(
                allowed: true,
                blockCode: nil,
                reason: nil,
                opensPrompt: "note"
            )
        }
        if choice.opensPrompt == "card" || !choice.swipeAllowed || (direction == .right && !card.swipeAllowed) {
            return DecideSwipeVerdict(
                allowed: false,
                blockCode: choice.blockCode ?? card.blockCode ?? "blocked",
                reason: choice.reason ?? card.reason ?? "Open the card to decide.",
                opensPrompt: "card"
            )
        }
        return DecideSwipeVerdict(allowed: true, blockCode: nil, reason: nil, opensPrompt: "none")
    }
}

public struct DecidePendingCommit: Sendable, Equatable, Identifiable {
    public let id: String
    public let card: DecideCard
    public let choice: DecideChoice
    public let direction: DecideSwipeDirection
    public let note: String?
    public let createdAt: Date
    public let expiresAt: Date

    public init(
        id: String = UUID().uuidString,
        card: DecideCard,
        choice: DecideChoice,
        direction: DecideSwipeDirection,
        note: String? = nil,
        createdAt: Date = Date(),
        undoWindowSeconds: TimeInterval = DecideDeckPolicy.defaultUndoWindowSeconds
    ) {
        self.id = id
        self.card = card
        self.choice = choice
        self.direction = direction
        self.note = note
        self.createdAt = createdAt
        self.expiresAt = createdAt.addingTimeInterval(max(0.1, undoWindowSeconds))
    }

    public func isDue(at now: Date) -> Bool {
        now >= expiresAt
    }

    public func remainingSeconds(at now: Date) -> TimeInterval {
        max(0, expiresAt.timeIntervalSince(now))
    }
}

public struct DecideUndoHoldBuffer: Sendable, Equatable {
    public private(set) var pending: DecidePendingCommit?

    public init(pending: DecidePendingCommit? = nil) {
        self.pending = pending
    }

    @discardableResult
    public mutating func stage(
        card: DecideCard,
        choice: DecideChoice,
        direction: DecideSwipeDirection,
        note: String? = nil,
        now: Date = Date(),
        undoWindowSeconds: TimeInterval = DecideDeckPolicy.defaultUndoWindowSeconds
    ) -> DecidePendingCommit? {
        let displaced = pending
        pending = DecidePendingCommit(
            card: card,
            choice: choice,
            direction: direction,
            note: note,
            createdAt: now,
            undoWindowSeconds: undoWindowSeconds
        )
        return displaced
    }

    public mutating func undo() -> DecidePendingCommit? {
        guard let current = pending else { return nil }
        pending = nil
        return current
    }

    public mutating func takeIfDue(at now: Date) -> DecidePendingCommit? {
        guard let current = pending, current.isDue(at: now) else { return nil }
        pending = nil
        return current
    }
}

public struct TrackpadSwipeAccumulator: Sendable, Equatable {
    public static let commitThreshold: Double = 120.0
    public static let maxDragVisual: Double = 240.0

    public private(set) var active: Bool = false
    public private(set) var horizontalDelta: Double = 0
    public private(set) var verticalDelta: Double = 0

    public init() {}

    public enum Phase: Sendable, Equatable {
        case began
        case changed
        case ended
        case cancelled
    }

    public var clampedOffset: Double {
        max(-Self.maxDragVisual, min(Self.maxDragVisual, horizontalDelta))
    }

    public var progress: Double {
        min(1.0, abs(horizontalDelta) / Self.commitThreshold)
    }

    public var candidateDirection: DecideSwipeDirection? {
        guard abs(horizontalDelta) > 12, abs(horizontalDelta) >= abs(verticalDelta) * 1.1 else { return nil }
        return horizontalDelta > 0 ? .right : .left
    }

    public mutating func record(
        phase: Phase,
        deltaX: Double,
        deltaY: Double,
        isMomentum: Bool
    ) -> DecideSwipeDirection? {
        guard !isMomentum else { return nil }
        switch phase {
        case .began:
            active = true
            horizontalDelta = deltaX
            verticalDelta = deltaY
            return nil
        case .changed:
            if !active { active = true }
            horizontalDelta += deltaX
            verticalDelta += deltaY
            return nil
        case .cancelled:
            reset()
            return nil
        case .ended:
            let dx = horizontalDelta + deltaX
            let dy = verticalDelta + deltaY
            reset()
            guard abs(dx) >= Self.commitThreshold, abs(dx) >= abs(dy) * 1.15 else { return nil }
            return dx > 0 ? .right : .left
        }
    }

    public mutating func reset() {
        active = false
        horizontalDelta = 0
        verticalDelta = 0
    }
}
