import CryptoKit
import Foundation
import ToolrollShared

public struct TaskArrival: Equatable, Sendable {
    public enum About: Equatable, Sendable {
        case question(String)
        case note(String)
        case plan
    }

    public let task: String
    public let about: About
    public let settled: String?

    public init(task: String, about: About, settled: String?) {
        self.task = task
        self.about = about
        self.settled = settled
    }
}

public extension DecideCard {
    var taskArrival: TaskArrival? {
        guard let task else { return nil }
        let about: TaskArrival.About
        switch taskDestination {
        case .question(let key): about = .question(String(key))
        case .plan: about = .plan
        case .review(let kind, let run, let digest):
            about = .note([kind, run.map(String.init), digest, id].compactMap { $0 }.joined(separator: ":"))
        }
        return TaskArrival(task: task, about: about, settled: nil)
    }

    enum TaskDestination: Equatable, Sendable {
        case question(Int)
        case plan
        case review(kind: String, run: Int?, digest: String?)
    }

    var taskDestination: TaskDestination {
        if kind == "question", let id = mainChoice?.decisionId ?? otherChoices.compactMap(\.decisionId).first {
            return .question(id)
        }
        if kind == "plan" || kind == "release" { return .plan }
        return .review(kind: kind, run: mainChoice?.runId, digest: mainChoice?.digest)
    }
}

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
    /// Left: the sheet with "What should change?" and the other ways out. It never answers by itself.
    case changes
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
    /// Points a second, in the card's direction, when the finger lifts. A card set down again answers nothing.
    public static let commitSpeed: Double = 100
    public static let changed = "This changed. Read it again."
    public static func changed(_ card: DecideCard) -> String { card.kind == "plan" ? "The plan changed. Review it again." : changed }

    /// - Parameter requestShown: a `step` card's whole request is on screen. Until the view has measured that, right
    ///   opens the chat, where all of it can be read. Whether right may answer at all is the Mac's to say.
    public static func resolveIntent(card: DecideCard, direction: DecideSwipeDirection, requestShown: Bool = false) -> DecideSwipeIntent {
        switch direction {
        case .right:
            if card.kind == "step", !requestShown || card.request?.displayInput == nil || card.mainChoice?.opensPrompt == "card" {
                return .openCard(href: card.href, reason: card.reason ?? "Read the whole request first.")
            }
            guard let choice = card.mainChoice else {
                // No recommended answer: a person picks one.
                if !card.alreadyAnswered, card.blockCode != "viewer-only", !card.otherChoices.isEmpty { return .menu(card.otherChoices) }
                return .blocked(reason: card.reason ?? "Choose an option on the card before deciding.", danger: false)
            }
            return evaluateChoice(card: card, choice: choice)
        case .left:
            return .changes
        case .up:
            guard let upChoice = card.upChoice else { return .none }
            return evaluateChoice(card: card, choice: upChoice)
        }
    }

    /// Whether the Mac said this phone may no longer read these.
    public static func endsAccess(_ error: Error) -> Bool {
        guard let code = (error as? CompanionRPCError)?.code else { return false }
        return ["standing_revoked", "not_found", "not_allowed", "not_approver", "route_not_allowed"].contains(code)
    }

    /// What letting go of a card does. `shown` is the card as it was when the finger touched it: if the deck has since
    /// brought other words, or dropped it, nothing is answered.
    public static func release(shown: DecideCard, latest: [DecideCard], dx: Double, dy: Double, speed: Double, requestShown: Bool = false) -> DecideSwipeIntent {
        guard let mark = bookmark(card: shown, dx: dx, dy: dy, requestShown: requestShown), mark.direction != .up,
              abs(dx) >= commitHorizontal, speed * (mark.direction == .right ? 1 : -1) >= commitSpeed else { return .none }
        guard let now = latest.first(where: { $0.asks(sameAs: shown) }) else { return .blocked(reason: changed(shown), danger: false) }
        return resolveIntent(card: now, direction: mark.direction, requestShown: requestShown)
    }

    /// What a card's button does: the same as the swipe, but for a chat's step, which only a button answers.
    public static func press(card: DecideCard, choice: DecideChoice, requestShown: Bool = false) -> DecideSwipeIntent {
        switch choice.actKind {
        case "deny-step": return .commit(choice)
        case "allow-step":
            guard requestShown, card.request?.displayInput != nil, choice.opensPrompt != "card", choice.digest == card.request?.digest else {
                return .openCard(href: card.href, reason: choice.reason ?? "Read the whole request first.")
            }
            return choice.requiresAuth == "none" ? .commit(choice) : .passkey(choice, reason: "Needs your passkey.")
        default: return evaluateChoice(card: card, choice: choice)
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
        if choice.actKind == "open", card.blockCode != "viewer-only", !card.alreadyAnswered {
            return .openCard(href: card.href, reason: choice.reason ?? "Open the card to finish this decision.")
        }
        if !choice.swipeAllowed {
            if choice.blockCode == "auth-required", choice.opensPrompt == "passkey" || choice.requiresAuth == "passkey" {
                return .passkey(choice, reason: choice.reason ?? "Needs your passkey — release to open the passkey prompt.")
            }
            if choice.blockCode == "auth-required", choice.opensPrompt == "card" {
                return .openCard(href: card.href, reason: choice.reason ?? "Open this card to confirm.")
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

    public static func bookmark(card: DecideCard, dx: Double, dy: Double, requestShown: Bool = false) -> DecideDragBookmark? {
        let absX = abs(dx)
        let absY = abs(dy)
        let direction: DecideSwipeDirection
        let distance: Double
        let threshold: Double

        if card.upChoice != nil && dy < -showThreshold && absY > absX * 1.15 {
            direction = .up
            distance = -dy
            threshold = commitVertical
        } else if dx > showThreshold && absX > absY * 1.3 {
            direction = .right
            distance = dx
            threshold = commitHorizontal
        } else if dx < -showThreshold && absX > absY * 1.3 {
            direction = .left
            distance = -dx
            threshold = commitHorizontal
        } else {
            return nil
        }

        let intent = resolveIntent(card: card, direction: direction, requestShown: requestShown)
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
        case .changes:
            return DecideDragBookmark(direction: direction, label: card.asideLabel, progress: progress, solid: solid, blocked: false, reason: nil)
        case .menu:
            return DecideDragBookmark(direction: direction, label: "Choices…", progress: progress, solid: solid, blocked: false, reason: nil)
        case .commit(let choice), .note(let choice):
            return DecideDragBookmark(direction: direction, label: choice.label, progress: progress, solid: solid, blocked: false, reason: nil)
        }
    }
}

public extension DecideCard {
    /// The same words, choices and pins. The age moves on its own, and a passkey window that opens or closes changes
    /// how a choice is confirmed, never what is asked.
    func asks(sameAs other: DecideCard) -> Bool {
        guard id == other.id, let mine = words, let theirs = other.words else { return false }
        return mine == theirs
    }

    /// The same in everything but its age: its words, who may answer it, and whether it asks for the passkey.
    func stands(as other: DecideCard) -> Bool {
        guard id == other.id, let mine = fields(without: Self.aside), let theirs = other.fields(without: Self.aside) else { return false }
        return mine == theirs
    }

    /// A short mark of those words, to tell a later reading of this card from this one without keeping what it said.
    var mark: String? { words.map { SHA256.hash(data: $0).map { String(format: "%02x", $0) }.joined() } }

    /// Its age, whether it was opened, and what Archive checks: nothing about what it asks.
    private static let aside: Set<String> = ["age", "seen", "familyStamp"]

    private var words: Data? { fields(without: Self.aside.union(["swipeAllowed", "blockCode", "reason", "requiresAuth", "opensPrompt", "passkeyFor"])) }

    private func fields(without left: Set<String>) -> Data? {
        guard let data = try? JSONEncoder().encode(self),
              let all = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        // The card and its choices only: a request is part of what is asked, whatever its keys.
        func settle(_ one: [String: Any]) -> [String: Any] { one.filter { !left.contains($0.key) } }
        var fields = settle(all)
        for key in ["mainChoice", "upChoice"] {
            if let choice = fields[key] as? [String: Any] { fields[key] = settle(choice) }
        }
        if let others = fields["otherChoices"] as? [[String: Any]] { fields["otherChoices"] = others.map(settle) }
        return try? JSONSerialization.data(withJSONObject: fields, options: .sortedKeys)
    }

    /// Not opened on any device since it asked: what the badge counts. Ideas on the Roadmap were never in it.
    var isUnread: Bool { source == "needs-you" && seen != true }

    /// The left button and the left swipe: the sheet with everything but the main answer.
    var asideLabel: String {
        otherChoices.contains { $0.opensPrompt == "note" } ? "Changes" : "Other"
    }

    /// What approving this commits to, always shown whole: who builds a plan and the most it may cost, or what a merge
    /// merges. A merge's line is made of the values it is checked against (`mergesExactly`).
    var commitment: String? {
        if let main = mainChoice, main.actKind == "merge" {
            guard let head = main.digest, let base = main.source else { return nil }
            let how = switch main.optionId { case "squash": "Squash-merges"; case "rebase": "Rebase-merges"; default: "Merges" }
            return "\(how) into \(base.visible) · \(head.prefix(7))"
        }
        return terms.map(\.visible).flatMap { $0.isEmpty ? nil : $0 }
    }

    /// Why the main answer asks for the passkey, when the Mac gives a reason.
    var passkeyReason: String? {
        guard mainChoice?.requiresAuth == "passkey", let why = passkeyFor?.visible, !why.isEmpty else { return nil }
        return why
    }

    /// What its main answer is bound to, for the kinds whose terms can change while the card waits.
    fileprivate var pinned: DecideRead.Pin? {
        guard ["plan", "release", "result", "merge"].contains(kind), let main = mainChoice, let digest = main.digest else { return nil }
        return .init(act: main.actKind, run: main.runId, terms: [digest, main.source ?? "", main.optionId ?? ""])
    }

    /// The task this card belongs to.
    var task: String? { taskId ?? CompanionTaskId.fromHref(href) }

    static var declineReason: String { "Declined from the phone." }

    var declineAction: WorkAction? {
        guard kind == "plan", let task, !alreadyAnswered, blockCode != "viewer-only",
              blockCode != "already-answered" else { return nil }
        return .decline(task: task, note: Self.declineReason)
    }

    /// The task its row is listed under: the first version, when a revision asks.
    var listedTask: String? { rootId ?? task }

    /// How the list may name the same thing.
    var listIds: [String] { [id] + (listedTask.map { ["task:" + $0] } ?? []) }

    /// How long it has waited, as the lists say it.
    var shortAge: String {
        let words = age.replacingOccurrences(of: " ago", with: "")
        return words == "0m" ? "now" : words
    }

    /// What to call whoever wrote the card's words.
    var agentName: String { ThreadCard.agentName(provider) ?? "The agent" }

    /// Which words an agent wrote. An older Mac doesn't say, so what may be an agent's counts as one's.
    private var quotes: Set<String> {
        if let quoted { return Set(quoted) }
        switch kind {
        case "question": return ["title", "summary"]
        case "plan": return ["summary", "risk"]
        case "result", "finding", "roadmap": return ["summary"]
        default: return []
        }
    }

    /// The headline, for the screen and for VoiceOver.
    var headline: String { title.visible }
    var spokenHeadline: String { quotes.contains("title") ? "\(agentName) asks: \(headline)" : headline }

    /// An agent's own words, always shown apart from Toolroll's and under its name.
    var said: DecideSaid? {
        var lines = [String]()
        if quotes.contains("summary"), let summary { lines.append(summary.visible) }
        if kind == "question", let main = mainChoice, main.actKind == "answer-decision", let what = main.consequence { lines.insert(what.visible, at: 0) }
        if quotes.contains("risk"), let risk { lines.append(risk.visible) }
        lines.removeAll(where: \.isEmpty)
        guard !lines.isEmpty else { return nil }
        let by = switch kind {
        case "plan": "The plan says"
        case "finding": "The review says"
        case "roadmap": "The idea says"
        default: "\(agentName) says"
        }
        return DecideSaid(by: by, lines: Array(lines.prefix(2)))
    }

    /// What Toolroll itself says under the title: with an agent's words, three lines at most. Its own warning always
    /// stays, whatever else is said.
    var brief: [DecideFact] {
        var facts = [DecideFact]()
        func add(_ kind: DecideFact.Kind, _ text: String?) {
            if let text = text?.visible, !text.isEmpty { facts.append(DecideFact(kind: kind, text: text)) }
        }
        if kind == "question", let main = mainChoice, main.actKind == "answer-decision" { add(.recommended, "\(agentName) recommends: \(main.label)") }
        let caution = caveats.first ?? (quotes.contains("risk") ? nil : risk)
        if !quotes.contains("summary"), let summary, summary.visible != caution?.visible {
            add(.does, kind == "step" ? "In “\(summary)”" : summary)
        }
        let warned = facts.count
        add(.risk, caution)
        let warning = warned < facts.count ? warned : nil
        // A merge card is sent only once its checks have passed.
        if kind == "merge" || evidence.map({ $0.checks.status == "passed" && !$0.checks.stale && !$0.checks.skipped }) == true { add(.checks, "All checks passed") }
        add(.size, size)
        let room = 3 - (said?.lines.count ?? 0)
        guard let warning, warning >= room else { return Array(facts.prefix(room)) }
        return facts.prefix(max(0, room - 1)) + [facts[warning]]
    }
}

/// An agent's words with who said them.
public struct DecideSaid: Equatable, Sendable {
    public let by: String
    public let lines: [String]
}

public struct DecideFact: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case recommended, does, risk, checks, size }
    public let kind: Kind
    public let text: String

    /// VoiceOver can't see where a line stands, so it says whose it is.
    public var spoken: String { kind == .recommended ? text : "Toolroll: " + text }
}

public extension String {
    /// Someone else's words on one line, with nothing hidden in them: a character that hides or turns text around is
    /// named, as in ⟦U+202E⟧ (src/plain-words.ts visibleWords).
    var visible: String {
        split(whereSeparator: { $0 == " " || $0 == "\u{A0}" || $0 == "\t" || $0 == "\u{B}" || $0 == "\u{C}" || $0 == "\n" || $0 == "\r" || $0 == "\r\n" })
            .joined(separator: " ").naming(lines: false)
    }

    /// The same, with its own line breaks.
    var visibleLines: String { replacingOccurrences(of: "\r\n", with: "\n").naming(lines: true) }

    private func naming(lines: Bool) -> String {
        let all = Array(unicodeScalars)
        var out = String.UnicodeScalarView()
        for (at, one) in all.enumerated() {
            let kind = one.properties.generalCategory
            guard kind == .control || kind == .format || kind == .lineSeparator || kind == .paragraphSeparator || one.properties.isDefaultIgnorableCodePoint else {
                out.append(one)
                continue
            }
            let before = at > 0 ? all[at - 1] : nil
            let keeps: Bool = switch one.value {
            case 0x09, 0x0A: lines
            // The marks that pick an emoji's look and join several into one.
            case 0xFE0E, 0xFE0F: before?.properties.isEmoji == true
            case 0x200D: before.map { $0.value == 0xFE0F || ($0.value > 0xFF && $0.properties.isEmoji) } == true
                && at + 1 < all.count && all[at + 1].value > 0xFF && all[at + 1].properties.isEmoji
            default: false
            }
            if keeps { out.append(one) } else { out.append(contentsOf: "⟦U+\(String(format: "%04X", one.value))⟧".unicodeScalars) }
        }
        return String(out)
    }
}

/// Which decisions to read. A Mac without `flag` takes none of these and sends its first page over every project.
public struct DecideDeckQuery: Encodable, Equatable, Sendable {
    public static let flag = "decide.v2"
    public var project: String?
    public var order: String?
    public var cursor: String?

    public init(project: String? = nil, order: NeedsOrder? = nil, cursor: String? = nil) {
        self.project = project
        self.order = order?.rawValue
        self.cursor = cursor
    }

    /// The first `pages` pages as one, fewer when the Mac has fewer.
    @MainActor
    public func read(pages: Int, from page: (DecideDeckQuery) async throws -> DecideDeckResponse) async throws -> DecideDeckResponse {
        var asked = self
        var all = try await page(asked), left = pages - 1
        while left > 0, let cursor = all.nextCursor {
            asked.cursor = cursor
            all = all.followed(by: try await page(asked))
            left -= 1
        }
        return all
    }
}

public extension DecideDeckResponse {
    /// This page and the next. One that moved between them counts once.
    func followed(by next: DecideDeckResponse) -> DecideDeckResponse {
        let here = Set(cards.map(\.id)), ideas = cards.firstIndex { $0.source == "roadmap" } ?? cards.endIndex
        var both = cards
        both.insert(contentsOf: next.cards.filter { !here.contains($0.id) }, at: ideas)
        return DecideDeckResponse(version: version, generatedAt: generatedAt, project: project, projectName: projectName, totalCount: totalCount, needsYouCount: needsYouCount,
                                  roadmapInboxCount: roadmapInboxCount, canAct: canAct, undoWindowMs: undoWindowMs, room: room, hasMore: next.hasMore, nextCursor: next.nextCursor, cards: both)
    }
}

public extension [NeedsEntry] {
    /// The pinned rows beside the cards. What waits leaves only for a card of its own, or while the cards are being read.
    func pinned(beside cards: [DecideCard]?) -> [NeedsEntry] {
        let waiting = filter { if case .task(let row) = $0 { row.isWaiting } else { true } }
        let carded = Set(waiting.map(\.id)).subtracting(cards.map { waiting.without($0).map(\.id) } ?? [])
        return filter { !carded.contains($0.id) }
    }

    /// What waits and has no card. An older Mac makes none for a chat's step, and what waits never disappears.
    func without(_ cards: [DecideCard]) -> [NeedsEntry] {
        func chat(_ href: String) -> String? {
            if case .direct(let thread) = CompanionPushWithdrawal.route(from: ["url": href]) { return thread }
            return nil
        }
        let ids = Set(cards.flatMap { $0.listIds + [$0.taskId, CompanionTaskId.fromHref($0.href)].compactMap { $0 }.map { "task:" + $0 } })
        let chats = Set(cards.filter { $0.kind == "step" }.compactMap { chat($0.href) })
        return filter {
            switch $0 {
            case .task(let row): !ids.contains("task:" + row.id)
            // A chat takes one answer at a time, so its first step is the card for all of them.
            case .ask(let need): !ids.contains(need.id) && !(need.turboThread.map(chats.contains) ?? false)
            }
        }
    }
}

/// Cards a person put off, kept on this phone only. One comes back when it says something new, or the next morning.
/// Only a mark of each card is saved, never its words.
public struct DecideLater: Codable, Equatable, Sendable {
    private struct Put: Codable, Equatable, Sendable {
        let mark: String
        let until: Date
    }
    public static let morning = 6
    private var put: [String: Put] = [:]

    public init() {}

    public mutating func add(_ card: DecideCard, now: Date, calendar: Calendar) {
        guard let mark = card.mark,
              let until = calendar.nextDate(after: now, matching: DateComponents(hour: Self.morning), matchingPolicy: .nextTime) else { return }
        put = put.filter { $0.value.until > now }
        put[card.id] = Put(mark: mark, until: until)
    }

    public mutating func remove(_ id: String) { put[id] = nil }
    public mutating func clear() { put = [:] }

    public func hides(_ card: DecideCard, now: Date) -> Bool {
        guard let one = put[card.id], one.until > now else { return false }
        return one.mark == card.mark
    }

    /// When the next card comes back by itself.
    public func next(after now: Date) -> Date? { put.values.map(\.until).filter { $0 > now }.min() }
}

public extension DecideChoice {
    /// The Mac would merge the commit the card named, into that branch, in that way.
    func mergesExactly(_ terms: FinishTerms) -> Bool {
        guard actKind == "merge", let digest, let source, let optionId else { return false }
        return terms.head == digest && terms.base == source && terms.method == optionId
    }
}

/// Which terms were on screen, to say so when the same card comes back with others.
public struct DecideRead: Equatable, Sendable {
    fileprivate struct Pin: Equatable, Sendable {
        let act: String
        let run: Int?
        let terms: [String]
    }
    private var read: [String: Pin] = [:]
    private var changed: Set<String> = []

    public init() {}

    /// The card on top, on screen now. True when its terms just changed under the person.
    public mutating func look(at card: DecideCard, among latest: [DecideCard]) -> Bool {
        let here = Set(latest.map(\.id)).union([card.id])
        read = read.filter { here.contains($0.key) }
        changed.formIntersection(here)
        guard let now = card.pinned else { return false }
        let before = read.updateValue(now, forKey: card.id)
        guard let before, before.act == now.act, before.run == now.run, before.terms != now.terms else { return false }
        changed.insert(card.id)
        return true
    }

    public func hasChanged(_ card: DecideCard) -> Bool { changed.contains(card.id) }

    /// The person acted on the new terms.
    public mutating func settle(_ id: String) { changed.remove(id) }
}

/// One answer to one card: the same act, tried again after a lost connection, keeps its key.
public struct DecideAct: Hashable, Sendable {
    public let scope: String
    public let card: String
    public let mark: String
    public let choice: String
    public let note: String?

    public init(scope: String, card: DecideCard, choice: DecideChoice, note: String?) {
        self.scope = scope
        self.card = card.id
        self.mark = card.mark ?? ""
        self.choice = choice.id
        self.note = note
    }
}

/// What became of an answer.
public enum DecideOutcome: Equatable, Sendable {
    /// `tell`: something about it went wrong that the person should know.
    case done(String, tell: Bool = false)
    case refused(String)
    /// The connection was lost, or the Mac didn't say. It may have gone through.
    case unknown

    public static let unclear = "Your Mac didn’t confirm this. It may have gone through."
    public static let unclearAndStopped = "Your Mac didn’t confirm your last answer. It may have gone through. Nothing after it was sent."
}

/// The answers given on this phone. A card takes one answer, ever: while it waits to be sent, while it is on its way and
/// once it arrived, no other counts. Only undo, a refusal or new words on the card open it again. Each answer waits its
/// own time, for the Mac it was given to, and is sent only if everything on the card still stands.
public struct DecideAnswers: Equatable, Sendable {
    public struct Held: Equatable, Sendable, Identifiable {
        public let card: DecideCard
        public let choice: DecideChoice
        public let note: String?
        /// The Mac and account that were on screen.
        public let scope: String
        public fileprivate(set) var expiresAt: Date
        /// Approvals were unlocked. It doesn't outlast that.
        public let unlocked: Bool
        public var id: String { card.id }
    }

    public enum Due: Equatable, Sendable {
        case send(Held)
        /// Nothing was sent. The card is back, with the reason.
        case back(Held, String)
    }

    public static let takenBack = "Nothing was sent. Decide again."
    public static let locked = "Approvals are locked. Nothing was sent."
    public static let gone = "This is no longer waiting. Nothing was sent."

    public private(set) var held: [Held] = []
    /// By the words each was answered in, so the same task's next decision still shows.
    private var answered: [String: String] = [:]
    private enum Sending: Equatable, Sendable { case answer, decline }
    private var onItsWay: [String: Sending] = [:]
    public var drafts: [String: String] = [:]
    /// The screens that show the cards with Undo. Nothing else decides whether an answer may be held.
    private var screens: Set<String> = []
    /// Goes up when Undo went out of reach. A swipe that began before then holds nothing.
    public private(set) var visit = 0
    /// Goes up when another Mac came on screen. What was on its way to the last one says nothing here.
    public private(set) var round = 0
    /// Goes up when an answer may have gone through. What waited behind it isn't sent.
    public private(set) var lost = 0

    public init() {}

    public var onScreen: Bool { !screens.isEmpty }

    public mutating func show(_ screen: String) { screens.insert(screen) }

    /// The last screen with Undo on it went away: at once every answer still held comes back, unsent.
    public mutating func leave(_ screen: String) -> [Held] {
        guard screens.remove(screen) != nil, screens.isEmpty else { return [] }
        return takeBack()
    }

    /// Another Mac's cards, on the same screens.
    public mutating func startOver() {
        let (screens, visit, round, lost) = (screens, visit + 1, round + 1, lost)
        self = DecideAnswers()
        (self.screens, self.visit, self.round, self.lost) = (screens, visit, round, lost)
    }

    public func takesAnswer(_ card: DecideCard) -> Bool {
        guard let mark = card.mark else { return false }
        return !held.contains { $0.id == card.id } && onItsWay[card.id] == nil && answered[card.id] != mark
    }

    /// Holds an answer until its time to undo is up. False when the card has one already, or when the cards left the
    /// screen after `since`, the visit the swipe began in.
    public mutating func hold(_ card: DecideCard, _ choice: DecideChoice, note: String? = nil, scope: String, now: Date,
                              windowMs: Int = DecideDeckPolicy.defaultUndoWindowMs, since: Int? = nil, unlocked: Bool = false) -> Bool {
        guard takesAnswer(card), !screens.isEmpty, since ?? visit == visit else { return false }
        held.append(Held(card: card, choice: choice, note: note, scope: scope, expiresAt: now.addingTimeInterval(Double(max(500, windowMs)) / 1000), unlocked: unlocked))
        return true
    }

    /// An answer that is confirmed or typed out goes at once. False when the card has one already.
    public mutating func begin(_ card: DecideCard) -> Bool {
        guard takesAnswer(card) else { return false }
        onItsWay[card.id] = .answer
        return true
    }

    public func declineConfirmation(_ card: DecideCard) -> String {
        let message = "\(card.headline)\n\nThe agent is told: \(DecideCard.declineReason)"
        guard card.otherChoices.contains(where: { $0.opensPrompt == "note" }),
              drafts[card.id]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false else { return message }
        return message + "\n\nWhat you wrote under What should change? isn't sent."
    }

    public mutating func beginDecline(_ card: DecideCard) -> Bool {
        guard card.declineAction != nil, takesAnswer(card) else { return false }
        onItsWay[card.id] = .decline
        return true
    }

    public mutating func finish(_ card: DecideCard, sent: Bool) {
        let action = onItsWay.removeValue(forKey: card.id)
        if sent && action == .answer { drafts[card.id] = nil }
        answered[card.id] = sent ? card.mark : nil
    }

    /// The Mac didn't say, so it may have gone through. Every other answer still here comes back unsent: the connection
    /// may be gone, and what happened to this one has to be read first. Returns what to say.
    public mutating func lose(_ card: DecideCard) -> String {
        finish(card, sent: false)
        lost += 1
        defer { held = [] }
        return held.isEmpty && onItsWay.isEmpty ? DecideOutcome.unclear : DecideOutcome.unclearAndStopped
    }

    /// Approvals locked, by the person (`asked`) or because their time was up.
    public mutating func lock(asked: Bool) -> [Held] {
        asked || held.contains(where: \.unlocked) ? takeBack() : []
    }

    @discardableResult
    public mutating func undo(_ id: String) -> Held? {
        guard let at = held.firstIndex(where: { $0.id == id }) else { return nil }
        return held.remove(at: at)
    }

    /// Undo can't be reached any more: every answer still held comes back, unsent.
    @discardableResult
    public mutating func takeBack() -> [Held] {
        visit += 1
        defer { held = [] }
        return held
    }

    /// The next answer whose time is up, and whether it may go. `scope`: the Mac on screen now. `undoVisible`: Undo could
    /// be tapped until this moment.
    public mutating func due(now: Date, latest: [DecideCard], scope: String?, undoVisible: Bool) -> Due? {
        guard let at = held.firstIndex(where: { $0.expiresAt <= now }) else { return nil }
        let one = held.remove(at: at)
        // The app was asleep when its time was up: never sent much later.
        guard one.scope == scope, undoVisible, now.timeIntervalSince(one.expiresAt) <= 1.5 else { return .back(one, Self.takenBack) }
        // Another is still on its way. This one goes after it, and can be taken back until then.
        guard onItsWay.isEmpty else {
            var later = one
            later.expiresAt = now.addingTimeInterval(0.5)
            held.insert(later, at: at)
            return nil
        }
        guard let card = latest.first(where: { $0.id == one.id }) else { return .back(one, Self.gone) }
        guard card.stands(as: one.card) else { return .back(one, DecideDeckPolicy.changed(card)) }
        onItsWay[one.id] = .answer
        return .send(one)
    }

    public func visibleCards(from all: [DecideCard]) -> [DecideCard] {
        all.filter { card in
            (answered[card.id].map { $0 != card.mark } ?? true) && !held.contains { $0.id == card.id }
        }
    }
}

// MARK: - Default CompanionDataSource Fallbacks

public extension CompanionDataSource {
    func decideDeck(_ asked: DecideDeckQuery) async throws -> DecideDeckResponse { throw Self.workUnsupported }
    func decideDeck() async throws -> DecideDeckResponse { try await decideDeck(DecideDeckQuery()) }
    func roadmapMove(_ request: CompanionRoadmapMoveRequest) async throws -> CompanionRoadmapMutationResult { throw Self.workUnsupported }
    func roadmapArchive(_ request: CompanionRoadmapArchiveRequest) async throws -> CompanionRoadmapMutationResult { throw Self.workUnsupported }
    func roadmapPromotePreview(itemId: String, repo: String?) async throws -> RoadmapPromotePreviewResponse { throw Self.workUnsupported }
    func roadmapPromote(_ request: CompanionRoadmapPromoteRequest) async throws -> CompanionRoadmapPromoteResult { throw Self.workUnsupported }
}

// MARK: - Live Companion Source

extension LiveCompanionSource {
    private struct PromotePreviewParams: Encodable, Sendable {
        let itemId: String
        let repo: String?
    }

    public func decideDeck(_ asked: DecideDeckQuery) async throws -> DecideDeckResponse {
        try await client.call("decide.deck", params: asked)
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
    /// The same decisions the demo's lists show, plus one idea for the roadmap.
    public func decideDeck(_ asked: DecideDeckQuery) async throws -> DecideDeckResponse {
        #if DEBUG
        // As a Mac without decision cards: what waits is rows.
        if ProcessInfo.processInfo.arguments.contains("--no-decision-cards") { throw Self.workUnsupported }
        HomeSample.changed.withLock { $0 = DemoCue.count > 0 }
        #endif
        let page = try await workRows(view: .needsYou, cursor: nil, order: asked.order.flatMap(NeedsOrder.init(rawValue:)) ?? .newest, project: asked.project)
        var cards: [DecideCard] = []
        for row in page.rows where row.isWaiting {
            cards.append(Self.card(row, steps: try? await taskSteps(task: row.id)))
        }
        var asking = Set<String>()
        for need in page.needs.flatMap(\.rows) {
            if let chat = need.turboThread {
                guard asking.insert(chat).inserted, let request = await DemoDirectChatBook.shared.turbo.pending.first else { continue }
                cards.append(Self.card(need, request: request))
            } else {
                cards.append(Self.card(id: need.id, kind: "flow", title: need.title, summary: need.line, project: need.project, age: need.age, at: need.at,
                                       href: need.action?.href ?? need.href, chip: "Needs you", main: Self.choice("open", need.action?.label ?? "Open", act: "open", allowed: false, prompt: "card")))
            }
        }
        let needs = cards.count
        if HomeSample.current == nil, asked.project == nil { cards.append(Self.idea) }
        return DecideDeckResponse(
            version: 1, generatedAt: Date().ISO8601Format(), project: nil, projectName: "All projects", totalCount: cards.count,
            needsYouCount: needs, roadmapInboxCount: cards.count - needs, canAct: true, undoWindowMs: HomeSample.current == .replanned ? 10_000 : DecideDeckPolicy.defaultUndoWindowMs, room: "workspace", cards: cards
        )
    }

    /// As a Mac whose project is protected: every main answer asks for the passkey and says why.
    private static var protects: Bool {
        #if DEBUG
        ProcessInfo.processInfo.arguments.contains("--protected-project")
        #else
        false
        #endif
    }

    private static func choice(_ id: String, _ label: String, _ detail: String? = nil, act: String, allowed: Bool = true, block: String? = nil, reason: String? = nil, prompt: String = "none", auth: String = "none",
                               task: String? = nil, run: Int? = nil, decision: Int? = nil, option: String? = nil, digest: String? = nil, source: String? = nil, destructive: Bool = false) -> DecideChoice {
        DecideChoice(id: id, label: label, consequence: detail, tone: "primary", destructive: destructive, swipeAllowed: allowed, blockCode: allowed ? nil : block ?? (destructive ? "destructive" : "needs-review"),
                     reason: reason, requiresAuth: auth, opensPrompt: prompt, actKind: act, taskId: task, runId: run, decisionId: decision, optionId: option,
                     digest: digest, source: source, withAcceptance: false)
    }

    private static func card(id: String, kind: String, title: String, summary: String?, project: String?, age: String, at: String?, href: String, chip: String,
                             main: DecideChoice?, others: [DecideChoice] = [], task: String? = nil, provider: String? = nil, risk: String? = nil, size: String? = nil,
                             terms: String? = nil, caveats: [String] = [], request: TurboRequest? = nil) -> DecideCard {
        let locked = protects && main?.swipeAllowed == true && main?.opensPrompt == "none"
        let main = main.map { one in
            locked ? choice(one.id, one.label, one.consequence, act: one.actKind, allowed: false, block: "auth-required", prompt: "passkey", auth: "passkey", task: one.taskId, run: one.runId,
                            decision: one.decisionId, option: one.optionId, digest: one.digest, source: one.source) : one
        }
        return DecideCard(id: id, kind: kind, source: "needs-you", title: title, summary: summary, project: project, age: age, at: at, href: href, chip: chip, chipTone: "ask",
                   caveats: caveats, swipeAllowed: main?.swipeAllowed ?? false, blockCode: main?.blockCode, reason: main?.reason, requiresAuth: main?.requiresAuth ?? "none", mainChoice: main, otherChoices: others,
                   taskId: task, isPaid: false, hasSecurityFinding: false, alreadyAnswered: false, hasUnansweredRequiredQuestion: false,
                   provider: provider, risk: risk, size: size, terms: terms, passkeyFor: locked ? "protected project" : nil, request: request)
    }

    private static func card(_ need: NeedRow, request: TurboRequest) -> DecideCard {
        let readable = request.displayInput != nil
        let allow = choice("allow-step", "Allow once", act: "allow-step", allowed: false,
                           reason: readable ? "Read the request, then tap Allow once." : "Toolroll can’t show the full request. Open the chat to answer it.",
                           prompt: readable ? "none" : "card", digest: request.digest)
        return card(id: need.id, kind: "step", title: need.title, summary: need.line, project: need.project, age: "now", at: need.at, href: need.href, chip: "Permission", main: allow,
                    others: [choice("deny-step", "Don’t allow", act: "deny-step", allowed: false, digest: request.digest)], provider: "claude", request: readable ? request : nil)
    }

    private static func card(_ row: WorkRow, steps: StepCards?) -> DecideCard {
        let sendBack = steps?.review.map { choice("send-back", "Send back", act: "send-back-result", prompt: "note", task: row.id, run: $0.run, source: $0.source) }
        func make(_ kind: String, id: String? = nil, title: String? = nil, _ summary: String?, chip: String, main: DecideChoice?, others: [DecideChoice] = [], risk: String? = nil, size: String? = nil, terms: String? = nil) -> DecideCard {
            card(id: id ?? "task:" + row.id, kind: kind, title: title ?? row.title, summary: summary, project: row.project, age: row.age, at: row.need?.at, href: row.href, chip: chip,
                 main: main, others: others, task: row.id, provider: "claude", risk: risk, size: size, terms: terms, caveats: row.problem.map { [$0] } ?? [])
        }
        if let question = steps?.question, !question.options.isEmpty {
            let options = question.options.map {
                choice("option:" + $0.id, $0.label, $0.consequence, act: "answer-decision", allowed: $0.reversible, prompt: $0.reversible ? "none" : "card",
                       task: row.id, decision: question.id, option: $0.id, destructive: !$0.reversible)
            }
            let best = question.options.firstIndex { $0.recommended }
            return make("question", id: "decision:\(question.id)", title: question.text, nil, chip: "Question", main: best.map { options[$0] },
                        others: options.enumerated().filter { $0.offset != best }.map(\.element))
        }
        if let terms = steps?.waitingTerms {
            return make("plan", terms.decision?.summary.first ?? row.askLine, chip: "Plan", main: choice("approve", "Approve", act: "approve-plan", task: row.id, digest: terms.key),
                        others: [choice("replan", "Send back", act: "replan", prompt: "note", task: row.id, digest: terms.key)],
                        risk: terms.reading?.risks.first ?? terms.warnings.first, size: terms.rows.first { $0.label == "Files" }?.words,
                        terms: PlanReview(reading: nil, terms: terms.rows.map { ApprovalTerm(label: $0.label, words: $0.words) }).builderAndLimit)
        }
        if let finish = steps?.finish, finish.step == "merge", finish.canAct, finish.state == "ready", let run = finish.run {
            return make("merge", nil, chip: "Ready to merge", main: choice("merge", "Merge", act: "merge", task: row.id, run: run, option: "squash", digest: demoMergeHead, source: finish.base ?? "main"),
                        others: [sendBack].compactMap { $0 })
        }
        if let review = steps?.review, row.kind == .review, review.accept?.owed != "exception", row.problem == nil {
            return make("result", row.detail ?? row.askLine, chip: "Result ready", main: choice("accept", "Accept", act: "accept-result", task: row.id, run: review.run, digest: review.receipt),
                        others: [sendBack].compactMap { $0 })
        }
        return make("unblock", row.askLine, chip: "Needs you", main: choice("open", "Open", act: "open", allowed: false, prompt: "card", task: row.id))
    }

    private static var idea: DecideCard {
        DecideCard(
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
