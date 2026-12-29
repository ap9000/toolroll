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

public struct WorkspaceSessionIdentity: Sendable, Equatable {
    public let origin: String
    public let account: String
    public let workspaceId: String?
    public let isDemo: Bool
    public let clientToken: ObjectIdentifier?

    public init(
        origin: String,
        account: String,
        workspaceId: String? = nil,
        isDemo: Bool,
        clientToken: ObjectIdentifier?
    ) {
        self.origin = origin
        self.account = account
        self.workspaceId = workspaceId
        self.isDemo = isDemo
        self.clientToken = clientToken
    }
}

public struct DecideCardPresentation: Sendable, Equatable {
    public let rightVerdict: DecideSwipeVerdict
    public let topBanner: String?
    public let bannerDismissible: Bool
    public let visibleFacts: [String]
    public let visibleCaveats: [String]

    public init(
        rightVerdict: DecideSwipeVerdict,
        topBanner: String?,
        bannerDismissible: Bool,
        visibleFacts: [String],
        visibleCaveats: [String]
    ) {
        self.rightVerdict = rightVerdict
        self.topBanner = topBanner
        self.bannerDismissible = bannerDismissible
        self.visibleFacts = visibleFacts
        self.visibleCaveats = visibleCaveats
    }

    public static func resolve(
        card: DecideCard,
        activeBanner: String? = nil,
        dragDirection: DecideSwipeDirection? = nil
    ) -> DecideCardPresentation {
        let rightVerdict = DecideDeckPolicy.evaluate(card: card, direction: .right)
        let dragVerdict = dragDirection.map { DecideDeckPolicy.evaluate(card: card, direction: $0) }

        let topBanner: String?
        let bannerDismissible: Bool
        if let drag = dragVerdict, !drag.allowed, let why = drag.reason, !why.isEmpty {
            topBanner = why
            bannerDismissible = false
        } else if let active = activeBanner?.trimmingCharacters(in: .whitespacesAndNewlines), !active.isEmpty {
            topBanner = active
            bannerDismissible = true
        } else if !rightVerdict.allowed, let why = rightVerdict.reason, !why.isEmpty {
            topBanner = why
            bannerDismissible = false
        } else {
            topBanner = nil
            bannerDismissible = false
        }

        let bannerLower = (topBanner ?? "").lowercased()
        let authGated = card.requiresAuth != "none" || rightVerdict.blockCode == "auth-required"
        let bannerMentionsProtected = bannerLower.contains("protected") || bannerLower.contains("two approvers")
        let bannerMentionsAuth = bannerLower.contains("password") || bannerLower.contains("passkey")

        let visibleFacts = card.facts.filter { fact in
            let lower = fact.lowercased()
            if authGated && bannerMentionsProtected && lower == "protected work" {
                return false
            }
            return true
        }

        let visibleCaveats = card.caveats.filter { caveat in
            let lower = caveat.lowercased()
            if !bannerLower.isEmpty && lower == bannerLower {
                return false
            }
            if authGated && bannerMentionsProtected && lower.contains("protected work") && lower.contains("two approvers") {
                return false
            }
            if authGated && bannerMentionsAuth && (lower.contains("password") || lower.contains("passkey")) {
                return false
            }
            return true
        }

        return DecideCardPresentation(
            rightVerdict: rightVerdict,
            topBanner: topBanner,
            bannerDismissible: bannerDismissible,
            visibleFacts: visibleFacts,
            visibleCaveats: visibleCaveats
        )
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
    public let undoWindowSeconds: TimeInterval
    public let sessionGeneration: UInt64

    public init(
        id: String = UUID().uuidString,
        card: DecideCard,
        choice: DecideChoice,
        direction: DecideSwipeDirection,
        note: String? = nil,
        createdAt: Date = Date(),
        undoWindowSeconds: TimeInterval = DecideDeckPolicy.defaultUndoWindowSeconds,
        sessionGeneration: UInt64 = 0
    ) {
        let window = max(0.1, undoWindowSeconds)
        self.id = id
        self.card = card
        self.choice = choice
        self.direction = direction
        self.note = note
        self.createdAt = createdAt
        self.undoWindowSeconds = window
        self.expiresAt = createdAt.addingTimeInterval(window)
        self.sessionGeneration = sessionGeneration
    }

    public func isDue(at now: Date) -> Bool {
        now >= expiresAt
    }

    public func remainingSeconds(at now: Date) -> TimeInterval {
        max(0, expiresAt.timeIntervalSince(now))
    }
}

public struct DecideUndoHoldBuffer: Sendable, Equatable {
    public private(set) var queue: [DecidePendingCommit]

    public var pending: DecidePendingCommit? { queue.last }
    public var isEmpty: Bool { queue.isEmpty }
    public var count: Int { queue.count }
    public var pendingCardIds: Set<String> { Set(queue.map(\.card.id)) }

    public init(queue: [DecidePendingCommit] = []) {
        self.queue = queue
    }

    public init(pending: DecidePendingCommit?) {
        self.queue = pending.map { [$0] } ?? []
    }

    @discardableResult
    public mutating func stage(
        card: DecideCard,
        choice: DecideChoice,
        direction: DecideSwipeDirection,
        note: String? = nil,
        now: Date = Date(),
        undoWindowSeconds: TimeInterval = DecideDeckPolicy.defaultUndoWindowSeconds,
        sessionGeneration: UInt64 = 0
    ) -> DecidePendingCommit? {
        guard !queue.contains(where: { $0.card.id == card.id }) else { return nil }
        let commit = DecidePendingCommit(
            card: card,
            choice: choice,
            direction: direction,
            note: note,
            createdAt: now,
            undoWindowSeconds: undoWindowSeconds,
            sessionGeneration: sessionGeneration
        )
        queue.append(commit)
        return commit
    }

    public mutating func undo(id: String? = nil) -> DecidePendingCommit? {
        guard !queue.isEmpty else { return nil }
        if let id {
            guard let idx = queue.firstIndex(where: { $0.id == id }) else { return nil }
            return queue.remove(at: idx)
        }
        return queue.removeLast()
    }

    public mutating func take(id: String) -> DecidePendingCommit? {
        guard let idx = queue.firstIndex(where: { $0.id == id }) else { return nil }
        return queue.remove(at: idx)
    }

    public mutating func takeIfDue(at now: Date) -> DecidePendingCommit? {
        guard let idx = queue.firstIndex(where: { $0.isDue(at: now) }) else { return nil }
        return queue.remove(at: idx)
    }

    public mutating func takeAllDue(at now: Date) -> [DecidePendingCommit] {
        var due: [DecidePendingCommit] = []
        var remaining: [DecidePendingCommit] = []
        for item in queue {
            if item.isDue(at: now) {
                due.append(item)
            } else {
                remaining.append(item)
            }
        }
        queue = remaining
        return due
    }

    @discardableResult
    public mutating func clear() -> [DecidePendingCommit] {
        let removed = queue
        queue.removeAll()
        return removed
    }
}

public struct TrackpadSwipeAccumulator: Sendable, Equatable {
    public static let commitThreshold: Double = 120.0
    public static let maxDragVisual: Double = 240.0

    public private(set) var active: Bool = false
    private var card: DecideCard?
    private var session: UInt64?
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

    public mutating func record(card: DecideCard, session: UInt64, phase: Phase,
                                deltaX: Double, deltaY: Double, isMomentum: Bool) -> DecideSwipeDirection? {
        guard !isMomentum else { return nil }
        if phase == .began {
            self.card = card
            self.session = session
        }
        guard self.card == card, self.session == session else {
            reset()
            return nil
        }
        return record(phase: phase, deltaX: deltaX, deltaY: deltaY, isMomentum: false)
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
        card = nil
        session = nil
        active = false
        horizontalDelta = 0
        verticalDelta = 0
    }
}
