import Foundation
import ToolrollShared

public struct DecideNotePrompt: Sendable, Equatable, Identifiable {
    public var id: String { "\(card.id)-\(choice.id)" }
    public let card: DecideCard
    public let choice: DecideChoice
    public let direction: DecideSwipeDirection

    public init(card: DecideCard, choice: DecideChoice, direction: DecideSwipeDirection) {
        self.card = card
        self.choice = choice
        self.direction = direction
    }
}

@MainActor
public final class DecideDeckController: ObservableObject {
    @Published public var isEnabled: Bool {
        didSet {
            DecideDeckPreferences.setEnabled(isEnabled, defaults: defaults)
        }
    }
    @Published public var deck: DecideDeckResponse?
    @Published public var cards: [DecideCard] = []
    @Published public var currentIndex: Int = 0
    @Published public var holdBuffer: DecideUndoHoldBuffer = DecideUndoHoldBuffer()
    @Published public var swipeAccumulator: TrackpadSwipeAccumulator = TrackpadSwipeAccumulator()
    @Published public var reasonBanner: String?
    @Published public var statusLine: String?
    @Published public var notePrompt: DecideNotePrompt?
    @Published public var isLoading: Bool = false
    @Published public var projectFilter: String?

    private let defaults: UserDefaults
    private var client: ToolrollClient?
    private var isDemo: Bool = false
    private var holdTimerTask: Task<Void, Never>?
    public var onOpenCard: (@MainActor (DecideCard) -> Void)?
    public var onMutated: (@MainActor () async -> Void)?

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.isEnabled = DecideDeckPreferences.isEnabled(defaults: defaults)
    }

    public func configure(client: ToolrollClient?, isDemo: Bool) {
        self.client = client
        self.isDemo = isDemo
        if isDemo {
            applyDeck(DemoFixtures.decideDeck)
        }
    }

    public var currentCard: DecideCard? {
        guard !cards.isEmpty, cards.indices.contains(currentIndex) else { return nil }
        return cards[currentIndex]
    }

    public var pendingCommit: DecidePendingCommit? {
        holdBuffer.pending
    }

    public var undoWindowSeconds: TimeInterval {
        let ms = deck?.undoWindowMs ?? 4000
        return max(0.5, Double(ms) / 1000.0)
    }

    public func reload() async {
        if isDemo {
            applyDeck(DemoFixtures.decideDeck)
            return
        }
        guard let client else { return }
        isLoading = true
        do {
            let fetched = try await client.fetchDecideDeck(project: projectFilter)
            applyDeck(fetched)
        } catch {
            reasonBanner = error.localizedDescription
        }
        isLoading = false
    }

    public func applyDeck(_ response: DecideDeckResponse) {
        deck = response
        let heldId = holdBuffer.pending?.card.id
        cards = response.cards.filter { $0.id != heldId }
        if currentIndex >= cards.count {
            currentIndex = max(0, cards.count - 1)
        }
    }

    public func stepPrevious() {
        guard !cards.isEmpty else { return }
        reasonBanner = nil
        currentIndex = (currentIndex - 1 + cards.count) % cards.count
    }

    public func stepNext() {
        guard !cards.isEmpty else { return }
        reasonBanner = nil
        currentIndex = (currentIndex + 1) % cards.count
    }

    public func jumpTo(index: Int) {
        guard cards.indices.contains(index) else { return }
        reasonBanner = nil
        currentIndex = index
    }

    @discardableResult
    public func triggerSwipe(_ direction: DecideSwipeDirection, now: Date = Date(), autoFlush: Bool = true) -> DecideSwipeVerdict {
        guard let card = currentCard else {
            return DecideSwipeVerdict(allowed: false, blockCode: "empty", reason: "No cards left in the deck.")
        }
        let verdict = DecideDeckPolicy.evaluate(card: card, direction: direction)
        guard verdict.allowed else {
            reasonBanner = verdict.reason ?? card.reason ?? "Open the card to decide."
            return verdict
        }
        let chosen: DecideChoice?
        switch direction {
        case .right: chosen = card.mainChoice
        case .left: chosen = card.otherChoices.first
        case .up: chosen = card.upChoice
        }
        guard let choice = chosen else {
            reasonBanner = "No action available for that swipe."
            return DecideSwipeVerdict(allowed: false, blockCode: "no-choice", reason: reasonBanner)
        }
        if verdict.opensPrompt == "note" {
            reasonBanner = nil
            notePrompt = DecideNotePrompt(card: card, choice: choice, direction: direction)
            return verdict
        }
        stageCommit(card: card, choice: choice, direction: direction, note: nil, now: now, autoFlush: autoFlush)
        return verdict
    }

    public func submitNotePrompt(note: String, now: Date = Date(), autoFlush: Bool = true) {
        guard let prompt = notePrompt else { return }
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            reasonBanner = "Add a short note explaining what should change."
            return
        }
        notePrompt = nil
        stageCommit(card: prompt.card, choice: prompt.choice, direction: prompt.direction, note: trimmed, now: now, autoFlush: autoFlush)
    }

    public func chooseOtherOption(_ choice: DecideChoice, now: Date = Date(), autoFlush: Bool = true) {
        guard let card = currentCard else { return }
        if choice.destructive || choice.tone == "danger" || choice.opensPrompt == "card" || choice.actKind == "open" {
            reasonBanner = choice.reason ?? "Open the card to take this action."
            onOpenCard?(card)
            return
        }
        if choice.opensPrompt == "note" {
            notePrompt = DecideNotePrompt(card: card, choice: choice, direction: .left)
            return
        }
        stageCommit(card: card, choice: choice, direction: .left, note: nil, now: now, autoFlush: autoFlush)
    }

    private func stageCommit(
        card: DecideCard,
        choice: DecideChoice,
        direction: DecideSwipeDirection,
        note: String?,
        now: Date,
        autoFlush: Bool
    ) {
        reasonBanner = nil
        if let displaced = holdBuffer.stage(
            card: card,
            choice: choice,
            direction: direction,
            note: note,
            now: now,
            undoWindowSeconds: undoWindowSeconds
        ) {
            Task { await executePending(displaced) }
        }
        cards.removeAll { $0.id == card.id }
        if currentIndex >= cards.count {
            currentIndex = max(0, cards.count - 1)
        }
        let secs = Int(ceil(undoWindowSeconds))
        statusLine = "\(choice.label) · ⌘Z to undo (\(secs)s)"
        holdTimerTask?.cancel()
        guard autoFlush else { return }
        let waitSeconds = undoWindowSeconds
        holdTimerTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(waitSeconds))
            guard let self, !Task.isCancelled else { return }
            await self.flushDue(at: Date())
        }
    }

    @discardableResult
    public func undoHeldCommit() -> Bool {
        holdTimerTask?.cancel()
        holdTimerTask = nil
        guard let restored = holdBuffer.undo() else { return false }
        let insertAt = min(currentIndex, cards.count)
        cards.insert(restored.card, at: insertAt)
        currentIndex = insertAt
        statusLine = "Undid \(restored.choice.label) — nothing was sent."
        reasonBanner = nil
        return true
    }

    public func flushDue(at now: Date = Date()) async {
        guard let due = holdBuffer.takeIfDue(at: now) else { return }
        holdTimerTask?.cancel()
        holdTimerTask = nil
        await executePending(due)
    }

    private func executePending(_ pending: DecidePendingCommit) async {
        if isDemo {
            statusLine = "\(pending.choice.label) (demo)."
            return
        }
        guard let client else { return }
        do {
            let result = try await client.executeDecideChoice(
                card: pending.card,
                choice: pending.choice,
                note: pending.note
            )
            if result.ok {
                statusLine = result.message
                if let onMutated { await onMutated() }
                await reload()
            } else {
                restoreCard(pending.card)
                reasonBanner = result.message
                statusLine = nil
                if result.needsCardOpen {
                    onOpenCard?(pending.card)
                }
            }
        } catch {
            restoreCard(pending.card)
            reasonBanner = error.localizedDescription
            statusLine = nil
        }
    }

    private func restoreCard(_ card: DecideCard) {
        if !cards.contains(where: { $0.id == card.id }) {
            let at = min(currentIndex, cards.count)
            cards.insert(card, at: at)
            currentIndex = at
        }
    }
}
