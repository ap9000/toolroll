import Foundation
import ToolrollShared

// MARK: - Companion Roadmap Triage RPC Models

public struct CompanionRoadmapMoveRequest: Encodable, Equatable, Sendable {
    public let itemId: String
    public let columnId: String
    public let version: Int?
    public let idempotencyKey: String

    public init(itemId: String, columnId: String, version: Int? = nil, idempotencyKey: String) {
        self.itemId = itemId
        self.columnId = columnId
        self.version = version
        self.idempotencyKey = idempotencyKey
    }
}

public struct CompanionRoadmapArchiveRequest: Encodable, Equatable, Sendable {
    public let itemId: String
    public let version: Int?
    public let reason: String?
    public let fromSwipe: Bool
    public let idempotencyKey: String

    public init(itemId: String, version: Int? = nil, fromSwipe: Bool = true, reason: String? = nil, idempotencyKey: String) {
        self.itemId = itemId
        self.version = version
        self.reason = reason
        self.fromSwipe = fromSwipe
        self.idempotencyKey = idempotencyKey
    }
}

public struct CompanionRoadmapMutationResult: Decodable, Equatable, Sendable {
    public let ok: Bool
    public let itemId: String?
    public let itemVersion: Int?
    public let seq: Int?

    public init(ok: Bool, itemId: String? = nil, itemVersion: Int? = nil, seq: Int? = nil) {
        self.ok = ok
        self.itemId = itemId
        self.itemVersion = itemVersion
        self.seq = seq
    }
}

public struct CompanionRoadmapPromoteRequest: Encodable, Equatable, Sendable {
    public let itemId: String
    public let itemVersion: Int
    public let proposalDigest: String
    public let repo: String
    public let title: String
    public let goal: String
    public let acceptance: [RoadmapPromoteAcceptance]
    public let planning: String
    public let deliverable: String
    public let checks: String?
    public let allowAdditionalTask: Bool
    public let idempotencyKey: String

    public init(
        itemId: String,
        itemVersion: Int,
        proposalDigest: String,
        repo: String,
        title: String,
        goal: String,
        acceptance: [RoadmapPromoteAcceptance],
        planning: String = "auto",
        deliverable: String = "branch",
        checks: String? = nil,
        allowAdditionalTask: Bool = false,
        idempotencyKey: String
    ) {
        self.itemId = itemId
        self.itemVersion = itemVersion
        self.proposalDigest = proposalDigest
        self.repo = repo
        self.title = title
        self.goal = goal
        self.acceptance = acceptance
        self.planning = planning
        self.deliverable = deliverable
        self.checks = checks
        self.allowAdditionalTask = allowAdditionalTask
        self.idempotencyKey = idempotencyKey
    }
}

public struct CompanionRoadmapPromoteResult: Decodable, Equatable, Sendable {
    public let ok: Bool
    public let itemId: String?
    public let taskId: String?
    public let taskHref: String?

    public init(ok: Bool, itemId: String? = nil, taskId: String? = nil, taskHref: String? = nil) {
        self.ok = ok
        self.itemId = itemId
        self.taskId = taskId
        self.taskHref = taskHref
    }
}

// MARK: - Fail-Closed Swipe Policy & Gesture State Machine

public enum DecideSwipeDirection: String, Equatable, Sendable {
    case right
    case left
    case up
}

public enum DecideSwipeIntent: Equatable, Sendable {
    case none
    case commit(DecideChoice)
    case note(DecideChoice)
    case menu([DecideChoice])
    case passkey(DecideChoice, reason: String)
    case openCard(href: String, reason: String)
    case blocked(reason: String, danger: Bool)
}

public struct DecideDragBookmark: Equatable, Sendable {
    public let direction: DecideSwipeDirection
    public let label: String
    public let progress: Double
    public let solid: Bool
    public let blocked: Bool
    public let reason: String?

    public init(direction: DecideSwipeDirection, label: String, progress: Double, solid: Bool, blocked: Bool, reason: String?) {
        self.direction = direction
        self.label = label
        self.progress = progress
        self.solid = solid
        self.blocked = blocked
        self.reason = reason
    }
}

/// Pure fail-closed gesture evaluator shared across iPhone and iPad deck views and unit tests.
public enum DecideDeckPolicy {
    public static let defaultUndoWindowMs: Int = 4_000
    public static let showThreshold: Double = 18
    public static let commitHorizontal: Double = 96
    public static let commitVertical: Double = 84

    public static func resolveIntent(card: DecideCard, direction: DecideSwipeDirection) -> DecideSwipeIntent {
        switch direction {
        case .right:
            guard let choice = card.mainChoice else {
                return .blocked(reason: card.reason ?? "Choose an option on the card before deciding.", danger: false)
            }
            return evaluateChoice(card: card, choice: choice)
        case .left:
            if card.otherChoices.isEmpty { return .none }
            if card.otherChoices.count > 1 { return .menu(card.otherChoices) }
            return evaluateChoice(card: card, choice: card.otherChoices[0])
        case .up:
            guard let upChoice = card.upChoice else { return .none }
            return evaluateChoice(card: card, choice: upChoice)
        }
    }

    public static func evaluateChoice(card: DecideCard, choice: DecideChoice) -> DecideSwipeIntent {
        let danger = choice.destructive || choice.blockCode == "destructive" || choice.blockCode == "security-finding"
        if choice.destructive {
            return .blocked(
                reason: choice.reason ?? "Destructive choices can't be decided by swipe. Open the card.",
                danger: true
            )
        }
        if !choice.swipeAllowed {
            if choice.blockCode == "auth-required", choice.opensPrompt == "passkey" || choice.requiresAuth == "passkey" {
                return .passkey(choice, reason: choice.reason ?? "Needs your passkey — release to open the passkey prompt.")
            }
            if choice.blockCode == "auth-required", choice.opensPrompt == "card" {
                return .openCard(href: card.href, reason: choice.reason ?? "Open this card on your Mac to confirm.")
            }
            return .blocked(
                reason: choice.reason ?? card.reason ?? "This choice can't be decided by swipe. Open the card.",
                danger: danger
            )
        }
        if choice.opensPrompt == "note" {
            return .note(choice)
        }
        if choice.opensPrompt == "passkey" {
            return .passkey(choice, reason: choice.reason ?? "Needs your passkey — release to open the passkey prompt.")
        }
        if choice.opensPrompt == "card" || choice.actKind == "open" {
            return .openCard(href: card.href, reason: choice.reason ?? "Open the card to finish this decision.")
        }
        return .commit(choice)
    }

    public static func bookmark(card: DecideCard, dx: Double, dy: Double) -> DecideDragBookmark? {
        let absX = abs(dx)
        let absY = abs(dy)
        let direction: DecideSwipeDirection
        let distance: Double
        let threshold: Double

        if card.upChoice != nil && dy < -showThreshold && absY > absX * 1.15 {
            direction = .up
            distance = -dy
            threshold = commitVertical
        } else if dx > showThreshold && absX >= absY * 0.75 {
            direction = .right
            distance = dx
            threshold = commitHorizontal
        } else if dx < -showThreshold && absX >= absY * 0.75 {
            direction = .left
            distance = -dx
            threshold = commitHorizontal
        } else {
            return nil
        }

        let intent = resolveIntent(card: card, direction: direction)
        if case .none = intent { return nil }

        let progress = min(1.0, max(0.0, (distance - showThreshold) / max(1.0, threshold - showThreshold)))
        let solid = distance >= threshold

        switch intent {
        case .none:
            return nil
        case .blocked(let reason, _):
            let label: String
            switch direction {
            case .right: label = card.mainChoice?.label ?? "Can't swipe"
            case .left: label = card.otherChoices.first?.label ?? "Can't swipe"
            case .up: label = card.upChoice?.label ?? "Can't swipe"
            }
            return DecideDragBookmark(direction: direction, label: label, progress: progress, solid: false, blocked: true, reason: reason)
        case .passkey(let choice, let reason):
            return DecideDragBookmark(direction: direction, label: choice.label, progress: progress, solid: solid, blocked: false, reason: reason)
        case .openCard(_, let reason):
            return DecideDragBookmark(direction: direction, label: "Open card", progress: progress, solid: solid, blocked: false, reason: reason)
        case .menu:
            return DecideDragBookmark(direction: direction, label: "Choices…", progress: progress, solid: solid, blocked: false, reason: nil)
        case .commit(let choice), .note(let choice):
            return DecideDragBookmark(direction: direction, label: choice.label, progress: progress, solid: solid, blocked: false, reason: nil)
        }
    }
}

/// Pure undo-hold controller (4 s local buffer) so unit tests can verify zero premature sends and exact restore on undo.
public struct DecideUndoHoldState: Equatable, Sendable {
    public struct HeldAct: Equatable, Sendable {
        public let card: DecideCard
        public let choice: DecideChoice
        public let idempotencyKey: String
        public let expiresAt: Date

        public init(card: DecideCard, choice: DecideChoice, idempotencyKey: String, expiresAt: Date) {
            self.card = card
            self.choice = choice
            self.idempotencyKey = idempotencyKey
            self.expiresAt = expiresAt
        }
    }

    public private(set) var dismissedCardIds: Set<String> = []
    public private(set) var held: HeldAct?

    public init() {}

    /// Enqueues `choice` for `card` into the local 4 s undo hold. Returns any previously held act that should flush now.
    public mutating func enqueue(card: DecideCard, choice: DecideChoice, idempotencyKey: String, now: Date, windowMs: Int = DecideDeckPolicy.defaultUndoWindowMs) -> HeldAct? {
        let flushed = held
        if let flushed {
            dismissedCardIds.insert(flushed.card.id)
        }
        held = HeldAct(
            card: card,
            choice: choice,
            idempotencyKey: idempotencyKey,
            expiresAt: now.addingTimeInterval(Double(max(500, windowMs)) / 1000.0)
        )
        return flushed
    }

    /// Cancels the pending held act before it is sent, restoring the card to the deck.
    @discardableResult
    public mutating func undo() -> HeldAct? {
        let restored = held
        held = nil
        if let restored {
            dismissedCardIds.remove(restored.card.id)
        }
        return restored
    }

    /// Pops the held act when its 4 s window expires so the caller sends it to the existing server endpoint.
    public mutating func takeExpired(now: Date) -> HeldAct? {
        guard let current = held, now >= current.expiresAt else { return nil }
        held = nil
        dismissedCardIds.insert(current.card.id)
        return current
    }

    /// Restores a card whose server submission was refused or stale.
    public mutating func restoreAfterFailure(cardId: String) {
        dismissedCardIds.remove(cardId)
    }

    public func visibleCards(from all: [DecideCard]) -> [DecideCard] {
        all.filter { card in
            !dismissedCardIds.contains(card.id) && held?.card.id != card.id
        }
    }
}

// MARK: - Default CompanionDataSource Fallbacks

public extension CompanionDataSource {
    func decideDeck() async throws -> DecideDeckResponse { throw Self.workUnsupported }
    func roadmapMove(_ request: CompanionRoadmapMoveRequest) async throws -> CompanionRoadmapMutationResult { throw Self.workUnsupported }
    func roadmapArchive(_ request: CompanionRoadmapArchiveRequest) async throws -> CompanionRoadmapMutationResult { throw Self.workUnsupported }
    func roadmapPromotePreview(itemId: String, repo: String?) async throws -> RoadmapPromotePreviewResponse { throw Self.workUnsupported }
    func roadmapPromote(_ request: CompanionRoadmapPromoteRequest) async throws -> CompanionRoadmapPromoteResult { throw Self.workUnsupported }
}

// MARK: - Live Companion Source

extension LiveCompanionSource {
    private struct EmptyDeckParams: Encodable, Sendable {}
    private struct PromotePreviewParams: Encodable, Sendable {
        let itemId: String
        let repo: String?
    }

    public func decideDeck() async throws -> DecideDeckResponse {
        try await client.call("decide.deck", params: EmptyDeckParams())
    }

    public func roadmapMove(_ request: CompanionRoadmapMoveRequest) async throws -> CompanionRoadmapMutationResult {
        try await client.call("roadmap.move", params: request)
    }

    public func roadmapArchive(_ request: CompanionRoadmapArchiveRequest) async throws -> CompanionRoadmapMutationResult {
        try await client.call("roadmap.archive", params: request)
    }

    public func roadmapPromotePreview(itemId: String, repo: String?) async throws -> RoadmapPromotePreviewResponse {
        try await client.call("roadmap.promote.preview", params: PromotePreviewParams(itemId: itemId, repo: repo))
    }

    public func roadmapPromote(_ request: CompanionRoadmapPromoteRequest) async throws -> CompanionRoadmapPromoteResult {
        try await client.call("roadmap.promote", params: request)
    }
}

// MARK: - Demo Companion Source

extension DemoCompanionSource {
    public func decideDeck() async throws -> DecideDeckResponse {
        let routinePlan = DecideCard(
            id: "task:demo-swipe-plan",
            kind: "plan",
            source: "needs-you",
            title: "Add compact badge to status bar",
            summary: "Shows waiting count beside the Work header without wrapping.",
            project: "toolroll",
            repo: "/demo/toolroll",
            age: "3m",
            at: "2026-12-10T15:57:00.000Z",
            href: "/t/demo-swipe-plan",
            chip: "Plan",
            chipTone: "ask",
            facts: ["2 paths", "1 check"],
            caveats: [],
            swipeAllowed: true,
            blockCode: nil,
            reason: nil,
            requiresAuth: "none",
            mainChoice: DecideChoice(
                id: "approve",
                label: "Approve",
                consequence: "Approves this plan so a builder can start.",
                tone: "primary",
                destructive: false,
                swipeAllowed: true,
                blockCode: nil,
                reason: nil,
                requiresAuth: "none",
                opensPrompt: "none",
                actKind: "approve-plan",
                endpoint: "/t/demo-swipe-plan/approve",
                taskId: "demo-swipe-plan",
                digest: String(repeating: "a", count: 64),
                withAcceptance: false
            ),
            otherChoices: [
                DecideChoice(
                    id: "replan",
                    label: "Send back",
                    consequence: "Opens a note to ask for changes to the plan.",
                    tone: "neutral",
                    destructive: false,
                    swipeAllowed: true,
                    blockCode: nil,
                    reason: nil,
                    requiresAuth: "none",
                    opensPrompt: "note",
                    actKind: "replan",
                    endpoint: "/t/demo-swipe-plan/plan",
                    taskId: "demo-swipe-plan",
                    digest: String(repeating: "a", count: 64),
                    withAcceptance: false
                ),
            ],
            upChoice: nil,
            taskId: "demo-swipe-plan",
            isPaid: false,
            hasSecurityFinding: false,
            alreadyAnswered: false,
            hasUnansweredRequiredQuestion: false
        )

        let gatedPlan = DecideCard(
            id: "task:demo-gated-plan",
            kind: "plan",
            source: "needs-you",
            title: "Rotate signing key schedule",
            summary: "Touches protected authentication code and requires a live passkey.",
            project: "toolroll",
            repo: "/demo/toolroll",
            age: "6m",
            at: "2026-12-10T15:54:00.000Z",
            href: "/t/demo-gated-plan",
            chip: "Plan",
            chipTone: "ask",
            facts: ["Protected work", "2 paths"],
            caveats: ["Protected work requires a live passkey."],
            swipeAllowed: false,
            blockCode: "auth-required",
            reason: "Protected work needs a live passkey — swipe opens the passkey prompt.",
            requiresAuth: "passkey",
            mainChoice: DecideChoice(
                id: "approve",
                label: "Approve",
                consequence: "Approves this plan with your passkey.",
                tone: "primary",
                destructive: false,
                swipeAllowed: false,
                blockCode: "auth-required",
                reason: "Protected work needs a live passkey — swipe opens the passkey prompt.",
                requiresAuth: "passkey",
                opensPrompt: "passkey",
                actKind: "approve-plan",
                endpoint: "/t/demo-gated-plan/approve",
                taskId: "demo-gated-plan",
                digest: String(repeating: "b", count: 64),
                withAcceptance: false
            ),
            otherChoices: [],
            upChoice: nil,
            taskId: "demo-gated-plan",
            isPaid: false,
            hasSecurityFinding: false,
            alreadyAnswered: false,
            hasUnansweredRequiredQuestion: false
        )

        let roadmapInbox = DecideCard(
            id: "roadmap:RM-42",
            kind: "roadmap",
            source: "roadmap",
            title: "Show elapsed timer in Deck undo bar",
            summary: "Helps confirm how long remains before a swipe sends.",
            project: "toolroll",
            repo: "/demo/toolroll",
            age: "12m",
            at: "2026-12-10T15:48:00.000Z",
            href: "/roadmap/RM-42",
            chip: "Inbox",
            chipTone: "ask",
            facts: ["RM-42", "Priority: Medium"],
            caveats: [],
            swipeAllowed: true,
            blockCode: nil,
            reason: nil,
            requiresAuth: "none",
            mainChoice: DecideChoice(
                id: "roadmap:next_up",
                label: "Next up",
                consequence: "Moves this item from Inbox to Next up.",
                tone: "primary",
                destructive: false,
                swipeAllowed: true,
                blockCode: nil,
                reason: nil,
                requiresAuth: "none",
                opensPrompt: "none",
                actKind: "roadmap-move",
                endpoint: "/engine/roadmap/items/RM-42/move",
                roadmapItemId: "RM-42",
                roadmapVersion: 1,
                targetColumnId: "next_up",
                withAcceptance: false
            ),
            otherChoices: [
                DecideChoice(
                    id: "roadmap:archive",
                    label: "Archive",
                    consequence: "Moves this item out of Inbox (restorable).",
                    tone: "neutral",
                    destructive: false,
                    swipeAllowed: true,
                    blockCode: nil,
                    reason: nil,
                    requiresAuth: "none",
                    opensPrompt: "none",
                    actKind: "roadmap-archive",
                    endpoint: "/engine/roadmap/items/RM-42",
                    roadmapItemId: "RM-42",
                    roadmapVersion: 1,
                    withAcceptance: false
                ),
            ],
            upChoice: DecideChoice(
                id: "roadmap:promote",
                label: "Turn into task",
                consequence: "Creates an unapproved task proposal for this item.",
                tone: "primary",
                destructive: false,
                swipeAllowed: true,
                blockCode: nil,
                reason: nil,
                requiresAuth: "none",
                opensPrompt: "none",
                actKind: "roadmap-promote",
                endpoint: "/engine/roadmap/items/RM-42/promote",
                roadmapItemId: "RM-42",
                roadmapVersion: 1,
                digest: "/demo/toolroll",
                withAcceptance: false
            ),
            roadmapItemId: "RM-42",
            roadmapBoardId: "global",
            roadmapVersion: 1,
            isPaid: false,
            hasSecurityFinding: false,
            alreadyAnswered: false,
            hasUnansweredRequiredQuestion: false
        )

        return DecideDeckResponse(
            version: 1,
            generatedAt: "2026-12-10T16:00:00.000Z",
            project: nil,
            projectName: "All projects",
            totalCount: 3,
            needsYouCount: 2,
            roadmapInboxCount: 1,
            canAct: true,
            undoWindowMs: DecideDeckPolicy.defaultUndoWindowMs,
            room: "workspace",
            cards: [routinePlan, gatedPlan, roadmapInbox]
        )
    }

    public func roadmapMove(_ request: CompanionRoadmapMoveRequest) async throws -> CompanionRoadmapMutationResult {
        CompanionRoadmapMutationResult(ok: true, itemId: request.itemId, itemVersion: (request.version ?? 1) + 1, seq: 1)
    }

    public func roadmapArchive(_ request: CompanionRoadmapArchiveRequest) async throws -> CompanionRoadmapMutationResult {
        CompanionRoadmapMutationResult(ok: true, itemId: request.itemId, itemVersion: (request.version ?? 1) + 1, seq: 1)
    }

    public func roadmapPromotePreview(itemId: String, repo: String?) async throws -> RoadmapPromotePreviewResponse {
        RoadmapPromotePreviewResponse(
            version: 1,
            itemId: itemId,
            itemVersion: 1,
            boardId: "global",
            proposalDigest: String(repeating: "c", count: 64),
            repo: repo ?? "/demo/toolroll",
            title: "Sample Roadmap task",
            goal: "Implement the sample roadmap item.",
            touches: [],
            acceptance: [RoadmapPromoteAcceptance(id: "c1", statement: "Done", how: nil, evidence: ["review"])],
            contentProvenance: "person",
            createdVia: "companion",
            quarantined: false,
            planning: "auto",
            deliverable: "branch",
            checks: nil,
            existingTaskIds: [],
            requiresAdditionalAck: false,
            allowAdditionalTask: false,
            projects: [RoadmapProjectOption(path: "/demo/toolroll", name: "toolroll")]
        )
    }

    public func roadmapPromote(_ request: CompanionRoadmapPromoteRequest) async throws -> CompanionRoadmapPromoteResult {
        CompanionRoadmapPromoteResult(ok: true, itemId: request.itemId, taskId: "demo-promoted-1", taskHref: "/t/demo-promoted-1")
    }
}
