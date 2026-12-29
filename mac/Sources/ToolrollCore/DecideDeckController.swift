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
    @Published public var reasonBanner: String?
    @Published public var statusLine: String?
    @Published public var notePrompt: DecideNotePrompt?
    private var unsentNotes: [String: (source: String, choice: DecideChoice, note: String)] = [:]

    public func draft(for prompt: DecideNotePrompt) -> String {
        guard let saved = unsentNotes[prompt.id], saved.source == prompt.card.source, saved.choice == prompt.choice else { return "" }
        return saved.note
    }

    public func cancelNote() {
        if let prompt = notePrompt { unsentNotes.removeValue(forKey: prompt.id) }
        notePrompt = nil
    }
    @Published public var isLoading: Bool = false
    @Published public var isLoadingMore: Bool = false
    @Published public var projectFilter: String?
    @Published public private(set) var sendingLabels: [String] = []
    @Published public private(set) var sessionGeneration: UInt64 = 0

    @Published public private(set) var loadError: String?
    private let defaults: UserDefaults
    private var client: ToolrollClient?
    private var isDemo: Bool = false
    private var sessionIdentity: WorkspaceSessionIdentity?
    private var holdTimerTasks: [String: Task<Void, Never>] = [:]
    private var inFlightExecutionTasks: [String: Task<Void, Never>] = [:]
    private var inFlightCardIds: Set<String> = []
    public var onOpenCard: (@MainActor (DecideCard) -> Void)?
    public var requiresResultConfirmation: @MainActor () -> Bool = { true }
    public var onMutated: (@MainActor () async -> Void)?

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.isEnabled = DecideDeckPreferences.isEnabled(defaults: defaults)
    }

    public func configure(
        client: ToolrollClient?,
        isDemo: Bool,
        viewerName: String = "",
        originURL: String = "",
        workspaceId: String? = nil
    ) {
        let nextIdentity = WorkspaceSessionIdentity(
            origin: originURL,
            account: viewerName,
            workspaceId: workspaceId,
            isDemo: isDemo,
            clientToken: client.map(ObjectIdentifier.init)
        )
        if sessionIdentity != nextIdentity {
            resetSessionState()
            self.sessionIdentity = nextIdentity
            self.client = client
            self.isDemo = isDemo
            if isDemo {
                applyDeck(DemoFixtures.decideDeck)
            }
            return
        }
        self.client = client
        self.isDemo = isDemo
        if isDemo && deck == nil {
            applyDeck(DemoFixtures.decideDeck)
        }
    }

    public func resetSessionState() {
        sessionGeneration &+= 1
        for task in holdTimerTasks.values {
            task.cancel()
        }
        holdTimerTasks.removeAll()
        for task in inFlightExecutionTasks.values {
            task.cancel()
        }
        inFlightExecutionTasks.removeAll()
        inFlightCardIds.removeAll()
        _ = holdBuffer.clear()
        loadError = nil
        projectFilter = nil
        deck = nil
        cards = []
        currentIndex = 0
        reasonBanner = nil
        statusLine = nil
        notePrompt = nil
        unsentNotes.removeAll()
        sendingLabels = []
        isLoading = false
        isLoadingMore = false
    }

    public var currentCard: DecideCard? {
        guard !cards.isEmpty, cards.indices.contains(currentIndex) else { return nil }
        return cards[currentIndex]
    }

    public var pendingCommits: [DecidePendingCommit] {
        holdBuffer.queue
    }

    public var pendingCommit: DecidePendingCommit? {
        holdBuffer.pending
    }

    public var loadedCardCount: Int {
        deck?.cards.count ?? cards.count
    }

    public var totalDeckCount: Int {
        max(loadedCardCount, deck?.totalCount ?? cards.count)
    }

    public var remainingCount: Int {
        max(cards.count, totalDeckCount - holdBuffer.count - inFlightCardIds.count)
    }

    public var hasMoreCursor: Bool {
        !(deck?.nextCursor ?? "").isEmpty
    }

    public var isTruncated: Bool {
        (deck?.hasMore == true) || hasMoreCursor || totalDeckCount > loadedCardCount
    }

    public var paginationLabel: String? {
        isTruncated ? "\(loadedCardCount) of \(totalDeckCount)" : nil
    }

    public var undoWindowSeconds: TimeInterval {
        let ms = deck?.undoWindowMs ?? 4000
        return max(0.5, Double(ms) / 1000.0)
    }

    public func reload() async {
        let gen = sessionGeneration
        if isDemo {
            applyDeck(DemoFixtures.decideDeck)
            return
        }
        guard let boundClient = client else {
            loadError = "Connect to Toolroll to load decisions."
            return
        }
        isLoading = true
        do {
            let fetched = try await boundClient.fetchDecideDeck(project: projectFilter)
            guard sessionGeneration == gen, self.client === boundClient else { return }
            applyDeck(fetched)
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return }
            loadError = error.localizedDescription
        }
        if sessionGeneration == gen {
            isLoading = false
        }
    }

    public func loadMore() async {
        guard !isDemo, let boundClient = client, let cursor = deck?.nextCursor, !cursor.isEmpty, !isLoadingMore else {
            return
        }
        let gen = sessionGeneration
        isLoadingMore = true
        defer {
            if sessionGeneration == gen {
                isLoadingMore = false
            }
        }
        do {
            let page = try await boundClient.fetchDecideDeck(project: projectFilter, cursor: cursor)
            guard sessionGeneration == gen, self.client === boundClient else { return }
            if let existing = deck {
                var seen = Set(existing.cards.map(\.id))
                var merged = existing.cards
                for card in page.cards where !seen.contains(card.id) {
                    seen.insert(card.id)
                    merged.append(card)
                }
                let nextHasMore = (page.hasMore == true) || !(page.nextCursor ?? "").isEmpty
                let combined = DecideDeckResponse(
                    version: existing.version,
                    generatedAt: page.generatedAt,
                    project: existing.project,
                    projectName: existing.projectName,
                    totalCount: max(page.totalCount, merged.count),
                    needsYouCount: page.needsYouCount,
                    roadmapInboxCount: max(existing.roadmapInboxCount, page.roadmapInboxCount),
                    canAct: page.canAct,
                    undoWindowMs: page.undoWindowMs,
                    room: page.room,
                    hasMore: nextHasMore ? true : nil,
                    nextCursor: page.nextCursor,
                    cards: merged
                )
                applyDeck(combined)
            } else {
                applyDeck(page)
            }
        } catch {
            guard sessionGeneration == gen, self.client === boundClient else { return }
            loadError = error.localizedDescription
        }
    }

    public func applyDeck(_ response: DecideDeckResponse) {
        loadError = nil
        deck = response
        let hiddenIds = holdBuffer.pendingCardIds.union(inFlightCardIds)
        cards = response.cards.filter { !hiddenIds.contains($0.id) }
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
        guard !cards.isEmpty else {
            if hasMoreCursor { Task { await loadMore() } }
            return
        }
        reasonBanner = nil
        if currentIndex == cards.count - 1 && hasMoreCursor {
            Task { await loadMore() }
            return
        }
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
        guard let latest = currentCard, latest == prompt.card, !latest.alreadyAnswered,
              latest.mainChoice == prompt.choice || latest.upChoice == prompt.choice || latest.otherChoices.contains(prompt.choice) else {
            reasonBanner = "This card changed. Review it again."
            unsentNotes[prompt.id] = (prompt.card.source, prompt.choice, note)
            notePrompt = nil
            return
        }
        let feedback = FeedbackNote(note)
        guard !feedback.tooLong else { return }
        guard feedback.canSend else {
            reasonBanner = "Add a short note explaining what should change."
            return
        }
        unsentNotes[prompt.id] = (prompt.card.source, prompt.choice, note)
        notePrompt = nil
        stageCommit(card: prompt.card, choice: prompt.choice, direction: prompt.direction, note: feedback.text, now: now, autoFlush: autoFlush)
    }

    public func chooseOtherOption(_ choice: DecideChoice, now: Date = Date(), autoFlush: Bool = true) {
        guard let card = currentCard else { return }
        if choice.destructive || choice.tone == "danger" || choice.opensPrompt == "card" || choice.actKind == "open" {
            reasonBanner = choice.reason ?? "Open the card to take this action."
            onOpenCard?(card)
            return
        }
        if choice.opensPrompt == "note" {
            reasonBanner = nil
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
        if choice.actKind == "approve-plan" || (choice.actKind == "accept-result" && requiresResultConfirmation()), let onOpenCard {
            onOpenCard(card)
            return
        }
        let gen = sessionGeneration
        let windowSeconds = undoWindowSeconds
        guard let staged = holdBuffer.stage(
            card: card,
            choice: choice,
            direction: direction,
            note: note,
            now: now,
            undoWindowSeconds: windowSeconds,
            sessionGeneration: gen
        ) else {
            return
        }
        cards.removeAll { $0.id == card.id }
        if currentIndex >= cards.count {
            currentIndex = max(0, cards.count - 1)
        }
        let secs = Int(ceil(windowSeconds))
        statusLine = "\(choice.label) · ⌘Z to undo (\(secs)s)"

        if cards.isEmpty && hasMoreCursor {
            Task { await loadMore() }
        }

        guard autoFlush else { return }
        let entryId = staged.id
        holdTimerTasks[entryId] = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(windowSeconds))
            } catch {
                return
            }
            guard let self, !Task.isCancelled else { return }
            self.handleTimerExpired(entryId: entryId, expectedGeneration: gen)
        }
    }

    private func handleTimerExpired(entryId: String, expectedGeneration: UInt64) {
        holdTimerTasks.removeValue(forKey: entryId)
        guard sessionGeneration == expectedGeneration else { return }
        guard let entry = holdBuffer.take(id: entryId) else { return }
        guard entry.sessionGeneration == expectedGeneration else { return }
        inFlightCardIds.insert(entry.card.id)
        _ = launchExecution(entry, expectedGeneration: expectedGeneration)
    }

    @discardableResult
    public func undoHeldCommit(id: String? = nil) -> Bool {
        guard let restored = holdBuffer.undo(id: id) else { return false }
        holdTimerTasks.removeValue(forKey: restored.id)?.cancel()
        let insertAt = min(currentIndex, cards.count)
        cards.insert(restored.card, at: insertAt)
        currentIndex = insertAt
        statusLine = "Undid \(restored.choice.label) — nothing was sent."
        reasonBanner = nil
        return true
    }

    public func flushDue(at now: Date = Date()) async {
        let gen = sessionGeneration
        let dueEntries = holdBuffer.takeAllDue(at: now)
        guard !dueEntries.isEmpty else { return }
        var tasks: [Task<Void, Never>] = []
        for entry in dueEntries {
            holdTimerTasks.removeValue(forKey: entry.id)?.cancel()
            guard entry.sessionGeneration == gen else { continue }
            inFlightCardIds.insert(entry.card.id)
            tasks.append(launchExecution(entry, expectedGeneration: gen))
        }
        for task in tasks {
            await task.value
        }
    }

    private func launchExecution(_ pending: DecidePendingCommit, expectedGeneration: UInt64) -> Task<Void, Never> {
        let boundClient = self.client
        let demo = self.isDemo
        let task = Task { [weak self] in
            guard let self else { return }
            await self.executePending(
                pending,
                boundClient: boundClient,
                isDemo: demo,
                expectedGeneration: expectedGeneration
            )
        }
        inFlightExecutionTasks[pending.id] = task
        return task
    }

    private func executePending(
        _ pending: DecidePendingCommit,
        boundClient: ToolrollClient?,
        isDemo: Bool,
        expectedGeneration: UInt64
    ) async {
        let label = "\(pending.choice.label) · \(pending.card.title)"
        sendingLabels.append(label)
        defer {
            if sessionGeneration == expectedGeneration {
                inFlightExecutionTasks.removeValue(forKey: pending.id)
                inFlightCardIds.remove(pending.card.id)
                if let idx = sendingLabels.firstIndex(of: label) {
                    sendingLabels.remove(at: idx)
                }
            }
        }
        guard sessionGeneration == expectedGeneration, !Task.isCancelled else { return }
        let noteKey = DecideNotePrompt(card: pending.card, choice: pending.choice, direction: pending.direction).id
        if isDemo {
            unsentNotes[noteKey] = nil
            statusLine = "\(pending.choice.label) (demo)."
            return
        }
        guard let boundClient, self.client === boundClient else { return }
        do {
            let result = try await boundClient.executeDecideChoice(
                card: pending.card,
                choice: pending.choice,
                note: pending.note,
                requireConfirmation: requiresResultConfirmation()
            )
            guard sessionGeneration == expectedGeneration, self.client === boundClient, !Task.isCancelled else {
                return
            }
            if result.ok {
                unsentNotes[noteKey] = nil
                statusLine = result.message
                if let onMutated { await onMutated() }
                guard sessionGeneration == expectedGeneration, self.client === boundClient else { return }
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
            guard sessionGeneration == expectedGeneration, self.client === boundClient, !Task.isCancelled else {
                return
            }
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
