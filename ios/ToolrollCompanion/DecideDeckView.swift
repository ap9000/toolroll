import SwiftUI
import UIKit
import ToolrollCompanionCore
import ToolrollShared
import ToolrollSharedUI

/// The decisions on For you: what was answered and can still be taken back, and what was put off. It outlives the
/// screen, so an answer is sent (or taken back) whatever is on screen when its time is up.
@MainActor
@Observable
final class DecisionDesk {
    @ObservationIgnored private weak var app: CompanionAppState?
    @ObservationIgnored private var scope: String?
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var line: Task<Bool, Never>?
    @ObservationIgnored private var morning: Task<Void, Never>?
    @ObservationIgnored private var expiry: Task<Void, Never>?
    @ObservationIgnored private let bars = NSHashTable<UIView>.weakObjects()
    fileprivate var answers = DecideAnswers()
    private var later = DecideLater()
    private var read = DecideRead()
    @ObservationIgnored private var top: DecideCard?
    /// The card picked from the list, on top until it is answered or put off.
    private var front: String?
    /// The card whose answer is on its way.
    private(set) var sending: String?
    /// Why nothing happened, said once above the card.
    private(set) var problem: String?
    /// What was just answered, so its row doesn't show again before the list is read.
    @ObservationIgnored private var sent: [String: Date] = [:]

    init(_ app: CompanionAppState) { self.app = app }

    var held: [DecideAnswers.Held] { answers.held }

    private static func key(_ scope: String) -> String { "decide.later.v1." + scope }

    static func forget(_ scope: String) { UserDefaults.standard.removeObject(forKey: key(scope)) }

    /// Another Mac's cards are never answered from here: a held answer is dropped with nothing sent.
    func follow(_ next: String?) {
        guard next != scope else { return }
        scope = next
        timer?.cancel()
        timer = nil
        sent = [:]
        sending = nil
        answers.startOver()
        problem = nil
        front = nil
        read = DecideRead()
        top = nil
        later = next.flatMap { UserDefaults.standard.data(forKey: Self.key($0)) }
            .flatMap { try? JSONDecoder().decode(DecideLater.self, from: $0) } ?? DecideLater()
        recount()
    }

    private func save() {
        // The demo starts over each time.
        guard let scope, app?.isDemoMode != true, let data = try? JSONEncoder().encode(later) else { return }
        UserDefaults.standard.set(data, forKey: Self.key(scope))
    }

    // MARK: Whether Undo can be reached

    /// What a swipe has when it begins, so one that ends after the cards left the screen holds nothing.
    var visit: Int { answers.visit }
    var onScreen: Bool { answers.onScreen }

    /// Every screen with the cards says here when it comes and goes (`DecisionsOnScreen`), and nothing else does.
    func show(_ screen: String, _ on: Bool) {
        if on { answers.show(screen); look() } else if !answers.leave(screen).isEmpty { cameBack() }
    }

    private func cameBack(_ why: String = DecideAnswers.takenBack) {
        timer?.cancel()
        timer = nil
        recount()
        say(why)
    }

    // MARK: While approvals are unlocked

    /// The unlocked time began, moved or ended. When it ends, what was held in it comes back and the cards are read again.
    func followUnlock() {
        expiry?.cancel()
        expiry = nil
        guard let until = app?.approvalsUnlockedUntil(now: Date()) else { lock(); return }
        expiry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, until.timeIntervalSinceNow) + 0.05))
            guard !Task.isCancelled else { return }
            self?.app?.expireApprovals(through: until)
        }
    }

    /// `asked`: the person locked approvals, so nothing held is sent. Otherwise only an answer given while they were
    /// unlocked stops.
    func lock(asked: Bool = false) {
        if !answers.lock(asked: asked).isEmpty { cameBack(DecideAnswers.locked) }
    }

    // MARK: What is on the stack

    /// The card on top. When its terms change under the person, the line over it says so until they act.
    func onTop(_ card: DecideCard?) {
        top = card
        look()
    }

    private func look() {
        guard answers.onScreen, let top, read.look(at: top, among: latest), problem != DecideDeckPolicy.changed(top) else { return }
        UIAccessibility.post(notification: .announcement, argument: DecideDeckPolicy.changed(top))
    }

    func change(of card: DecideCard) -> String? { read.hasChanged(card) ? DecideDeckPolicy.changed(card) : nil }

    func shown(_ cards: [DecideCard], now: Date) -> [DecideCard] {
        let left = answers.visibleCards(from: cards).filter { !later.hides($0, now: now) }
        guard let front, let picked = left.first(where: { $0.id == front }) else { return left }
        return [picked] + left.filter { $0.id != front }
    }

    /// Puts a card on top. It answers nothing.
    func bringForward(_ card: DecideCard) {
        problem = nil
        front = card.id
    }

    /// Something is put off, so the figures need the cards to tell what to leave out.
    var hasPutOff: Bool { later.next(after: Date()) != nil }

    /// What was put off or answered here leaves the line, the tab and the app icon together, and comes back to all three.
    func recount() {
        guard let app else { return }
        let now = Date(), asking = app.showsDeck ? latest.filter { $0.source == "needs-you" } : []
        let left = Set(shown(asking, now: now).filter { !app.isArchiving($0) }.map(\.id))
        app.setAway(asking.filter { !left.contains($0.id) })
        morning?.cancel()
        guard let back = later.next(after: now) else { return }
        morning = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(1, back.timeIntervalSince(now))))
            guard !Task.isCancelled else { return }
            self?.recount()
        }
    }

    /// What waits without a card stays a row.
    func rows(_ entries: [NeedsEntry], beside cards: [DecideCard]) -> [NeedsEntry] {
        entries.without(cards).filter { entry in
            let id = if case .ask(let need) = entry { need.id } else { entry.id }
            return sent[id].map { Date().timeIntervalSince($0) > 30 } ?? true
        }
    }

    func waiting(_ cards: [DecideCard], now: Date) -> Int { cards.filter { later.hides($0, now: now) }.count }
    func nextReturn(after now: Date) -> Date? { later.next(after: now) }

    func putOff(_ card: DecideCard) {
        problem = nil
        if front == card.id { front = nil }
        read.settle(card.id)
        later.add(card, now: Date(), calendar: .current)
        save()
        recount()
        UIAccessibility.post(notification: .announcement, argument: "Put off until tomorrow morning")
    }

    func bringBack() {
        later.clear()
        save()
        recount()
    }

    func say(_ words: String?) {
        problem = words
        if let words { UIAccessibility.post(notification: .announcement, argument: words) }
    }

    // MARK: Answering

    private var latest: [DecideCard] { app?.decideDeckState.value?.cards ?? [] }

    /// An older Mac doesn't say what was opened, so nothing is marked.
    func isUnread(_ card: DecideCard) -> Bool { card.isUnread && app?.decksFollowList == true }

    /// The card can take an answer now: it has none held, none on its way and none that arrived.
    func takesAnswer(_ card: DecideCard) -> Bool { answers.takesAnswer(card) }

    /// The card as the Mac last sent it, if it still asks the same.
    private func asked(_ card: DecideCard) -> DecideCard? { latest.first { $0.asks(sameAs: card) } }

    func hold(_ card: DecideCard, _ choice: DecideChoice, note: String? = nil, since: Int? = nil, wasUnlocked: Bool = false) {
        guard answers.takesAnswer(card) else { return }
        guard let app, let scope, scope == app.chatScope, app.canRunActions || app.usesDemoData else { say("Your Mac isn’t connected. Nothing was sent."); return }
        guard let now = asked(card), now.choices.contains(choice) else { say(DecideDeckPolicy.changed(card)); return }
        problem = nil
        let window = app.decideDeckState.value?.undoWindowMs ?? DecideDeckPolicy.defaultUndoWindowMs
        let start = Date()
        let unlocked = app.approvalsUnlockedUntil(now: start) != nil
        guard !wasUnlocked || unlocked else { say(DecideAnswers.locked); return }
        guard answers.hold(now, choice, note: note, scope: scope, now: start, windowMs: window, since: since, unlocked: unlocked) else { say(DecideAnswers.takenBack); return }
        read.settle(now.id)
        recount()
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        UIAccessibility.post(notification: .announcement, argument: choice.heldWords(now) + ". Undo is available.")
        if timer == nil { timer = Task { [weak self] in await self?.count() } }
    }

    /// Undo bars on screen say so here, so nothing is sent that couldn't be taken back.
    func undoShows(in bar: UIView) { bars.add(bar) }

    private var undoVisible: Bool {
        UIApplication.shared.applicationState == .active && bars.allObjects.contains(where: \.isOnTop)
    }

    private func count() async {
        defer { if !Task.isCancelled { timer = nil } }
        var unseen = 0
        while !Task.isCancelled, let next = answers.held.map(\.expiresAt).min() {
            let now = Date()
            if app?.approvalsUnlockedUntil(now: now) == nil {
                app?.expireApprovals(through: now)
                lock()
                if Task.isCancelled { return }
            }
            let visible = undoVisible
            // Something over the bar, such as a sheet closing, may take a moment. Longer, and Undo is out of reach.
            unseen = visible ? 0 : unseen + 1
            if unseen > 4 { takeBack(); return }
            while let due = answers.due(now: now, latest: latest, scope: app?.chatScope, undoVisible: visible) {
                recount()
                switch due {
                case .send(let act):
                    let visit = answers.visit
                    Task { await send(act, since: visit) }
                case .back(_, let why): say(why)
                }
            }
            try? await Task.sleep(for: .seconds(min(0.25, max(0.02, next.timeIntervalSinceNow))))
        }
    }

    /// The cards can't be answered any more: access ended, or another Mac or mode is starting.
    func takeBack() {
        if !answers.takeBack().isEmpty { cameBack() }
    }

    func undo(_ id: String) {
        guard answers.undo(id) != nil else { return }
        recount()
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    private func send(_ act: DecideAnswers.Held, since visit: Int) async {
        await inTurn(act.card, scope: act.scope) { [weak self] app in
            guard let self, self.visit == visit else { return .refused(DecideAnswers.takenBack) }
            if act.unlocked && app.approvalsUnlockedUntil(now: .now) == nil { return .refused(DecideAnswers.locked) }
            // Another answer may have been on its way first.
            guard self.latest.first(where: { $0.id == act.id })?.stands(as: act.card) == true else { return .refused(DecideDeckPolicy.changed(act.card)) }
            return await app.executeDeckChoice(card: act.card, choice: act.choice, scope: act.scope, note: act.note)
        }
    }

    /// A choice that asks for the passkey is confirmed there, and changes are typed out and sent, so neither is held first.
    @discardableResult
    func confirm(_ card: DecideCard, _ choice: DecideChoice, note: String? = nil) async -> Bool {
        guard answers.takesAnswer(card) else { return false }
        guard let scope, scope == app?.chatScope, let now = asked(card), now.choices.contains(choice), answers.begin(now) else { say(DecideDeckPolicy.changed(card)); return false }
        return await inTurn(now, scope: scope) { app in await app.executeDeckChoice(card: now, choice: choice, scope: scope, note: note) }
    }

    func dontDoThis(_ card: DecideCard) async {
        guard answers.takesAnswer(card) else { return }
        guard let scope, scope == app?.chatScope, let now = asked(card), answers.beginDecline(now) else { say(DecideDeckPolicy.changed(card)); return }
        await inTurn(now, scope: scope) { await $0.declineFromDeck(card: now, scope: scope) }
    }

    /// The phone sends one change, then the next, each to the Mac it was given to.
    @discardableResult
    private func inTurn(_ card: DecideCard, scope from: String, _ act: @escaping @MainActor (CompanionAppState) async -> DecideOutcome) async -> Bool {
        let before = line, round = answers.round, lost = answers.lost
        let turn = Task { () -> Bool in
            _ = await before?.value
            // Another Mac came on screen, even if this one is back: nothing is sent, and nothing is said about it.
            guard let app, onScreen(from, round) else { return false }
            // The one before it may have gone through. That stays on screen, and this one isn't sent.
            guard lost == answers.lost else {
                answers.finish(card, sent: false)
                recount()
                return false
            }
            problem = nil
            sending = card.id
            let outcome = await act(app)
            guard onScreen(from, round) else { return false }
            sending = nil
            return finish(card, outcome)
        }
        line = turn
        return await turn.value
    }

    /// The Mac an act was given to is on screen, and has been since.
    private func onScreen(_ from: String, _ round: Int) -> Bool {
        follow(app?.chatScope)
        return from == scope && round == answers.round
    }

    @discardableResult
    private func finish(_ card: DecideCard, _ outcome: DecideOutcome) -> Bool {
        defer { recount() }
        guard case .done(let said, let tell) = outcome else {
            UINotificationFeedbackGenerator().notificationOccurred(.error)
            if case .refused(let why) = outcome {
                answers.finish(card, sent: false)
                say(why)
            } else { say(answers.lose(card)) }
            return false
        }
        answers.finish(card, sent: true)
        for id in card.listIds { sent[id] = Date() }
        UINotificationFeedbackGenerator().notificationOccurred(tell ? .warning : .success)
        if tell { say(said) }
        return true
    }
}

private extension UIView {
    /// All of it on screen: no sheet or page over it, and not scrolled out of the one it is on.
    var isOnTop: Bool {
        guard let window, !bounds.isEmpty, var top = window.rootViewController else { return false }
        while let next = top.presentedViewController { top = next }
        guard isDescendant(of: top.view) else { return false }
        let whole = convert(bounds, to: window)
        var seen = whole.intersection(window.bounds), above = superview
        while let view = above, view !== window {
            guard !view.isHidden, view.alpha > 0 else { return false }
            if view.clipsToBounds || view === top.view { seen = seen.intersection(view.convert(view.bounds, to: window)) }
            above = view.superview
        }
        return seen.height >= whole.height - 1 && seen.width >= whole.width - 1
    }
}

private extension DecideCard {
    var choices: [DecideChoice] { [mainChoice, upChoice].compactMap { $0 } + otherChoices }
}

private extension DecideChoice {
    /// The bar with Undo, while nothing has been sent.
    func heldWords(_ card: DecideCard) -> String {
        switch actKind {
        case "approve-plan": "Plan approved"
        case "accept-result": "Result accepted"
        case "answer-decision": "Answered: " + label.visible
        case "allow-step": "Allowed once"
        case "deny-step": "Not allowed"
        case "merge": "Merging"
        case "retry-task": "Trying again"
        default: label.visible
        }
    }

    var asksPasskey: Bool { requiresAuth == "passkey" && opensPrompt == "passkey" && actKind != "open" }
}

private extension DecideCard {
    var stateWords: String { kind == "plan" && chip == "Plan" ? "Plan ready" : chip }
}

/// What a person does with a card, wherever it is shown.
@MainActor
struct DecisionActs {
    let app: CompanionAppState
    let open: (DecideCard) -> Void
    let sheet: (DecideCard) -> Void

    private var desk: DecisionDesk { app.decisions }

    /// The right button. It does what the swipe does, except for a chat's step, which only the button answers.
    func main(_ card: DecideCard) {
        guard let choice = card.mainChoice else {
            act(card, DecideDeckPolicy.resolveIntent(card: card, direction: .right))
            return
        }
        act(card, DecideDeckPolicy.press(card: card, choice: choice, requestShown: card.request?.displayInput != nil))
    }

    func act(_ card: DecideCard, _ intent: DecideSwipeIntent, note: String? = nil) {
        switch intent {
        case .none: break
        case .commit(let choice): desk.hold(card, choice, note: note)
        case .passkey(let choice, _): Task { await desk.confirm(card, choice, note: note) }
        case .changes, .menu, .note: sheet(card)
        case .openCard: open(card)
        case .blocked(let reason, _): desk.say(reason)
        }
    }
}

/// In an inset list the first cell has rounded corners, even with a clear background.
struct DecisionHeading: View {
    let app: CompanionAppState
    let cards: [DecideCard]
    @State private var listing = false
    private var desk: DecisionDesk { app.decisions }

    var body: some View {
        TimelineView(.explicit([.distantPast] + [desk.nextReturn(after: .now)].compactMap { $0 })) { _ in
            let shown = desk.shown(cards, now: .now)
            let asks = listed(shown)
            VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                count(shown)
                let change = shown.first.flatMap { desk.change(of: $0) }
                if let problem = desk.problem, problem != change { notice(problem).accessibilityIdentifier("decisions.problem") }
                if let change { notice(change).accessibilityIdentifier("decisions.changed") }
            }
            .lineLimit(nil)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onChange(of: asks.count > 1) { _, several in if !several { listing = false } }
            .sheet(isPresented: $listing) {
                DecisionList(app: app, title: heading(shown), cards: asks, more: max(0, needs(asks) - asks.count)) { desk.bringForward($0) }
            }
        }
    }

    private func notice(_ words: String) -> some View {
        Label(words, systemImage: "exclamationmark.circle")
            .font(DesignTokens.typeFootnote)
            .foregroundStyle(DesignTokens.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// What needs the person, or the new ideas when nothing does.
    private func listed(_ shown: [DecideCard]) -> [DecideCard] {
        let asking = shown.filter { $0.source == "needs-you" }
        return asking.isEmpty ? shown : asking
    }

    /// The line over the cards. With several, a tap lists them.
    @ViewBuilder private func count(_ shown: [DecideCard]) -> some View {
        let words = Text(verbatim: heading(shown)).font(DesignTokens.typeHeadline).foregroundStyle(DesignTokens.textPrimary)
        if listed(shown).count > 1 {
            Button { listing = true } label: {
                words.frame(minHeight: DesignTokens.targetTouch).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(.isHeader)
            .accessibilityHint("Lists them")
            .accessibilityIdentifier("decisions.count")
        } else {
            words.frame(minHeight: DesignTokens.targetTouch)
                .accessibilityAddTraits(.isHeader).accessibilityIdentifier("decisions.count")
        }
    }

    /// The same figure as the badges', never less than the cards on screen.
    private func needs(_ asking: [DecideCard]) -> Int { max(app.needsCount ?? 0, asking.count) }

    private func heading(_ shown: [DecideCard]) -> String {
        let count = needs(shown.filter { $0.source == "needs-you" })
        if count > 0 { return count == 1 ? "1 needs you" : "\(count) need you" }
        let ideas = shown.count
        return ideas == 0 ? "Nothing needs you" : ideas == 1 ? "1 new idea" : "\(ideas) new ideas"
    }
}

struct DecisionStack<Menu: ViewModifier>: View {
    let app: CompanionAppState
    let cards: [DecideCard]
    let open: (DecideCard) -> Void
    let menu: (DecideCard) -> Menu
    @State private var offset: CGFloat = 0
    /// The card as it was when a finger touched it. An answer counts for these words only.
    @State private var touched: DecideCard?
    @State private var leaving = false
    @State private var sheet: DecideCard?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var desk: DecisionDesk { app.decisions }
    private var acts: DecisionActs { DecisionActs(app: app, open: open) { sheet = $0 } }

    var body: some View {
        TimelineView(.explicit([.distantPast] + [desk.nextReturn(after: .now)].compactMap { $0 })) { _ in
            let now = Date()
            let shown = desk.shown(cards, now: now)
            let waiting = desk.waiting(cards, now: now)
            VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                if let card = shown.first {
                    stage(card, next: shown.count > 1)
                }
                if waiting > 0 {
                    Button("\(waiting) for later", systemImage: "clock") { desk.bringBack() }
                        .font(DesignTokens.typeFootnote.weight(.medium))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .frame(minHeight: DesignTokens.targetTouch)
                        .buttonStyle(.plain)
                        .accessibilityHint("Shows them now")
                        .accessibilityIdentifier("decisions.later")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            // Outside what comes and goes with the cards, so the last one leaves nothing behind for the next.
            .onChange(of: shown.first?.id) { _, _ in settle() }
            .onChange(of: shown.first, initial: true) { _, card in desk.onTop(card) }
            .task(id: "\(shown.count)#\(cards.count)") {
                // The next ones are here before the last card is answered.
                if shown.count < 5 { await app.loadMoreDecisions() }
            }
        }
        .onChange(of: app.chatScope, initial: true) { _, next in
            settle()
            desk.follow(next)
        }
        .sheet(item: $sheet) { card in
            DecisionSheet(app: app, opened: card, acts: acts)
        }
    }

    private func stage(_ card: DecideCard, next: Bool) -> some View {
        let mark = offset == 0 ? nil : DecideDeckPolicy.bookmark(card: card, dx: offset, dy: 0, requestShown: card.request?.displayInput != nil)
        return DecisionCard(card: card, unread: desk.isUnread(card), busy: !desk.takesAnswer(card), main: { press(card) { acts.main($0) } },
                            aside: { touched = nil; if !leaving { sheet = card } }, open: { touched = nil; if !leaving { open(card) } },
                            later: { touched = nil; if !leaving { desk.putOff(card) } })
            .modifier(menu(card))
            .background {
                CardPan(enabled: !reduceMotion && !leaving && desk.takesAnswer(card), touched: { touched = card }) { x in
                    offset = x
                } ended: { size, speed in
                    release(card, size: size, speed: speed)
                }
                .accessibilityHidden(true)
            }
            .rotationEffect(.degrees(min(6, max(-6, offset / 24))))
            .offset(x: offset)
            .background { if let mark { behind(mark) } }
            .background(alignment: .bottom) {
                if next, offset == 0 {
                    RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
                        .fill(ToolrollTheme.surface.opacity(0.6))
                        .frame(height: 60)
                        .padding(.horizontal, DesignTokens.spaceLg)
                        .offset(y: 12)
                        .accessibilityHidden(true)
                }
            }
            .padding(.bottom, next ? 12 : 0)
            .id(card.id)
            .transition(.opacity)
            .animation(ToolrollMotion.quick(reduceMotion: reduceMotion), value: card.id)
    }

    private func behind(_ mark: DecideDragBookmark) -> some View {
        let right = mark.direction == .right
        return VStack(spacing: DesignTokens.spaceSm) {
            Image(systemName: mark.blocked ? "hand.tap" : right ? "checkmark" : "pencil").font(.title2)
            Text(verbatim: mark.label).font(DesignTokens.typeCallout.weight(.semibold)).multilineTextAlignment(.center)
        }
        .foregroundStyle(right && !mark.blocked ? DesignTokens.tintAction : DesignTokens.textPrimary)
        .opacity(0.35 + mark.progress * 0.65)
        .frame(maxWidth: 110)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: right ? .leading : .trailing)
        .accessibilityHidden(true)
        .sensoryFeedback(.impact(weight: .light), trigger: mark.solid) { _, solid in solid }
    }

    /// A tap counts for the words that were there when the finger came down.
    private func press(_ card: DecideCard, _ act: (DecideCard) -> Void) {
        defer { touched = nil }
        guard !leaving else { return }
        if let touched, touched.id == card.id, !card.asks(sameAs: touched) { desk.say(DecideDeckPolicy.changed(card)) } else { act(card) }
    }

    private func release(_ card: DecideCard, size: CGSize, speed: CGFloat) {
        let words = touched ?? card
        touched = nil
        guard desk.onScreen, !leaving, words.id == card.id else { withAnimation(interactionSpring) { offset = 0 }; return }
        let latest = app.decideDeckState.value?.cards ?? []
        let intent = DecideDeckPolicy.release(shown: words, latest: latest, dx: size.width, dy: size.height,
                                              speed: speed, requestShown: words.request?.displayInput != nil)
        // What happens next is about the card as it is now, with the same words.
        let now = latest.first { $0.asks(sameAs: words) } ?? words
        guard case .commit(let choice) = intent else {
            withAnimation(interactionSpring) { offset = 0 }
            acts.act(now, intent)
            return
        }
        let visit = desk.visit
        let unlocked = app.approvalsUnlockedUntil(now: .now) != nil
        leaving = true
        withAnimation(.easeOut(duration: DesignTokens.motionQuick)) { offset = 600 } completion: {
            // Another card came on screen meanwhile.
            guard leaving else { return }
            settle()
            desk.hold(now, choice, since: visit, wasUnlocked: unlocked)
        }
    }

    /// The next card starts straight, with nothing left of the last one's touch.
    private func settle() {
        offset = 0
        touched = nil
        leaving = false
    }
}

/// Every decision in the line's number, one row each. A tap puts that one on top of the cards and answers nothing.
private struct DecisionList: View {
    let app: CompanionAppState
    let title: String
    let cards: [DecideCard]
    /// How many the Mac has beyond the ones it sent.
    let more: Int
    let pick: (DecideCard) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(cards) { card in
                        Button { pick(card); dismiss() } label: { row(card) }
                            .buttonStyle(.plain)
                            .accessibilityElement(children: .combine)
                            .accessibilityAddTraits(.isButton)
                            .accessibilityIdentifier("decisions.row." + card.id)
                    }
                    if app.decideDeckState.value?.nextCursor != nil {
                        ProgressView().frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch)
                            .task(id: cards.count) { await app.loadMoreDecisions() }
                            .accessibilityLabel("Loading more")
                    }
                } footer: {
                    if more > 0, app.decideDeckState.value?.nextCursor == nil { Text("\(more) more after these.") }
                }
                .listRowBackground(ToolrollTheme.surface)
            }
            .scrollContentBackground(.hidden)
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .safeAreaInset(edge: .bottom) { DecisionUndoBar(desk: app.decisions) }
            .phoneTitle(title)
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func row(_ card: DecideCard) -> some View {
        let unread = app.decisions.isUnread(card)
        return HStack(alignment: .top, spacing: DesignTokens.spaceMd) {
            AgentMark(id: card.provider, size: 24)
            VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                Text(verbatim: card.headline).font(DesignTokens.typeBody.weight(unread ? .semibold : .medium)).foregroundStyle(DesignTokens.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(unread ? "Unread, " + card.spokenHeadline : card.spokenHeadline)
                Text(verbatim: [card.project, card.stateWords].compactMap { $0 }.joined(separator: " · "))
                    .font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondary)
            }
            Spacer(minLength: DesignTokens.spaceSm)
            Text(verbatim: card.shortAge).font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondary)
        }
        .frame(minHeight: DesignTokens.targetTouch)
        .contentShape(Rectangle())
    }
}

/// One decision: whose it is, what it asks, up to three facts and two buttons.
private struct DecisionCard: View {
    let card: DecideCard
    let unread: Bool
    let busy: Bool
    let main: () -> Void
    let aside: () -> Void
    let open: () -> Void
    let later: () -> Void

    private var canAct: Bool {
        guard let choice = card.mainChoice else { return !card.otherChoices.isEmpty && !card.alreadyAnswered && card.blockCode != "viewer-only" }
        switch DecideDeckPolicy.press(card: card, choice: choice, requestShown: card.request?.displayInput != nil) {
        case .openCard, .blocked, .none: return false
        default: return true
        }
    }

    private var mainLabel: String { canAct ? card.mainChoice?.label.visible ?? "Choose" : "Open" }

    var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceLg) {
            Button(action: open) { words }
                .buttonStyle(.plain)
                .accessibilityHint("Opens the details")
                .accessibilityIdentifier("decision.card")
                .accessibilityActions {
                    Button(mainLabel, action: canAct ? main : open)
                    Button(card.asideLabel, action: aside)
                    Button("Decide later", action: later)
                }
            if canAct, card.mainChoice?.asksPasskey == true, let why = card.passkeyReason {
                quiet("\(DeviceUnlockName.current): \(why)").accessibilityIdentifier("decision.passkey")
            }
            CardActionRow {
                Button(card.asideLabel, action: aside)
                    .buttonStyle(ThemeButtonStyle(.secondary, compact: false))
                    .accessibilityIdentifier("decision.aside")
                Button(action: canAct ? main : open) {
                    if canAct, card.mainChoice?.asksPasskey == true { Label(mainLabel, systemImage: "faceid") } else { Text(verbatim: mainLabel) }
                }
                .buttonStyle(ThemeButtonStyle(compact: false, busy: busy))
                .accessibilityIdentifier("decision.main")
            }
            .disabled(busy)
        }
        .padding(DesignTokens.spaceXl)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            HStack(spacing: DesignTokens.spaceSm) {
                AgentMark(id: card.provider, size: 20)
                (Text(verbatim: card.project.map { $0 + " · " } ?? "").foregroundStyle(DesignTokens.textSecondary)
                    + Text(verbatim: card.stateWords).foregroundStyle(DesignTokens.textNeeds))
                    .lineLimit(2)
                    .accessibilityLabel([unread ? "Unread" : nil, card.project, card.stateWords].compactMap { $0 }.joined(separator: ", "))
                Spacer(minLength: DesignTokens.spaceSm)
                Text(verbatim: card.shortAge).foregroundStyle(DesignTokens.textSecondary)
            }
            .font(DesignTokens.typeCallout)
            Text(verbatim: card.headline)
                .font(DesignTokens.typeTitle2.weight(unread ? .semibold : .medium))
                .foregroundStyle(DesignTokens.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel(card.spokenHeadline)
            if let step = card.request?.displayInput {
                // All of it, with its own line breaks: what is read here is what runs.
                Text(verbatim: step.step)
                    .font(DesignTokens.typeMono)
                    .foregroundStyle(DesignTokens.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(DesignTokens.spaceMd)
                    .background(DesignTokens.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    .accessibilityIdentifier("decision.request")
                if let more = step.more { quote(by: "The rest of \(card.agentName)’s request", [more], mono: true) }
                if let why = card.request?.reason, !why.isEmpty { line(why.visible, icon: "exclamationmark.shield", spoken: "Toolroll: " + why.visible) }
            }
            if let one = card.agentQuote {
                quote(by: (one.count ?? 1) > 1 ? "\(one.attribution.visible) (\(one.count ?? 1) reports)" : one.attribution.visible, [one.text.visibleLines])
            }
            if let said = card.said { quote(by: said.by, said.lines) }
            ForEach(Array(card.brief.enumerated()), id: \.offset) { _, fact in
                line(fact.text, icon: fact.kind.icon, spoken: fact.spoken)
            }
            if !canAct, let reason = card.mainChoice?.reason ?? card.reason { line(reason, icon: "info.circle") }
            if let commitment = card.commitment { quiet(commitment) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    /// Never cut off, whatever the text size.
    private func quiet(_ text: String) -> some View {
        Text(verbatim: text).font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// Words that aren't Toolroll's: behind a bar, under the name of whoever wrote them.
    private func quote(by: String, _ lines: [String], mono: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            Text(verbatim: by).font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondary)
            ForEach(Array(lines.enumerated()), id: \.offset) { _, text in
                Text(verbatim: text).font(mono ? DesignTokens.typeMono : DesignTokens.typeCallout).foregroundStyle(DesignTokens.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.leading, DesignTokens.spaceMd)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .leading) { RoundedRectangle(cornerRadius: 1).fill(DesignTokens.textSecondary.opacity(0.4)).frame(width: 2) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(by + ": " + lines.joined(separator: ". "))
    }

    private func line(_ text: String, icon: String, spoken: String? = nil) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceMd) {
            Image(systemName: icon).foregroundStyle(DesignTokens.textSecondary).fixedSize().frame(minWidth: DesignTokens.spaceXl).accessibilityHidden(true)
            Text(verbatim: text).foregroundStyle(DesignTokens.textPrimary).fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel(spoken ?? text)
        }
        .font(DesignTokens.typeCallout)
    }
}

private extension DecideFact.Kind {
    var icon: String {
        switch self {
        case .recommended: "star"
        case .does: "checklist"
        case .risk: "exclamationmark.triangle"
        case .checks: "checkmark.circle"
        case .size: "doc.on.doc"
        }
    }
}

/// Everything but the main answer. Opening it answers nothing.
private struct DecisionSheet: View {
    let app: CompanionAppState
    /// The card as it was when the sheet opened.
    let opened: DecideCard
    let acts: DecisionActs
    @State private var sending = false
    @State private var asking = false
    @Environment(\.dismiss) private var dismiss

    private var desk: DecisionDesk { app.decisions }
    /// As the Mac last sent it while it asks the same, so who may answer and whether it needs the passkey are current.
    private var card: DecideCard { app.decideDeckState.value?.cards.first { $0.asks(sameAs: opened) } ?? opened }
    private var note: Binding<String> {
        Binding(get: { desk.answers.drafts[card.id] ?? "" }, set: { desk.answers.drafts[card.id] = $0 })
    }
    private var sendBack: DecideChoice? { card.otherChoices.first { $0.opensPrompt == "note" } }
    private var deny: DecideChoice? { card.otherChoices.first { $0.actKind == "deny-step" } }
    private var answers: [DecideChoice] {
        ([card.mainChoice].compactMap { $0 } + card.otherChoices).filter { $0.actKind == "answer-decision" }
    }
    private var rest: [DecideChoice] {
        (card.otherChoices + [card.upChoice].compactMap { $0 }).filter { $0 != sendBack && $0 != deny && $0.actKind != "answer-decision" }
    }

    var body: some View {
        FittedSheet {
            Text(verbatim: card.headline).font(DesignTokens.typeTitle2).fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel(card.spokenHeadline)
                .accessibilityAddTraits(.isHeader)
            if let problem = desk.problem {
                Text(verbatim: problem).font(DesignTokens.typeFootnote).accessibilityIdentifier("decision.sheet.problem")
            }
            if let sendBack {
                field("What should change?")
                let feedback = FeedbackNote(note.wrappedValue)
                FeedbackCount(feedback)
                Button("Send changes") {
                    sending = true
                    Task {
                        let sent = await desk.confirm(card, sendBack, note: feedback.text)
                        sending = false
                        if sent { dismiss() }
                    }
                }
                .buttonStyle(ThemeButtonStyle(compact: false, busy: sending))
                .disabled(sending || !feedback.canSend)
                .accessibilityIdentifier("decision.send")
            }
            if let deny {
                field("What should it do instead?")
                Button(deny.label) { choose(deny) }
                    .buttonStyle(ThemeButtonStyle(compact: false))
                    .accessibilityIdentifier("decision.deny")
            }
            if !answers.isEmpty {
                field("Add a note to your answer")
                Text(verbatim: "\(card.agentName)’s options").font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondary)
                ForEach(answers, id: \.id) { one in
                    row(one.label.visible, detail: one.consequence?.visible, icon: one == card.mainChoice ? "star" : "circle") { choose(one) }
                        .accessibilityIdentifier("decision.answer." + (one.optionId ?? one.id))
                }
            }
            VStack(spacing: 0) {
                ForEach(rest, id: \.id) { one in
                    row(one.label.visible, detail: one.swipeAllowed ? nil : one.reason, icon: icon(one)) { choose(one) }
                    Divider()
                }
                if card.task != nil || card.kind == "step" {
                    row("Ask about it", icon: "text.bubble") { ask(nil) }
                    Divider()
                }
                if card.kind == "plan", card.task != nil {
                    row("Use another agent", icon: Vocabulary.Symbols.agents) { ask("Use another agent for this task: ") }
                    Divider()
                }
                row("Decide later", icon: "clock") { dismiss(); desk.putOff(card) }
                    .accessibilityIdentifier("decision.later")
                if card.declineAction != nil, desk.takesAnswer(card) {
                    Divider()
                    row("Don’t do this", icon: "xmark") { asking = true }
                        .accessibilityIdentifier("decision.decline")
                }
            }
        }
        .disabled(sending)
        .safeAreaInset(edge: .bottom) { DecisionUndoBar(desk: desk) }
        .interactiveDismissDisabled(sending)
        .onAppear { desk.say(nil) }
        .confirmationDialog("Don’t do this?", isPresented: $asking, titleVisibility: .visible) {
            Button("Don’t do this", role: .destructive) { dismiss(); Task { await desk.dontDoThis(card) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(verbatim: desk.answers.declineConfirmation(card))
        }
    }

    private func field(_ prompt: String) -> some View {
        TextField(prompt, text: note, axis: .vertical)
            .lineLimit(3...8)
            .textFieldStyle(.plain)
            .accessibilityIdentifier("decision.note")
            .padding(DesignTokens.spaceLg)
            .background(DesignTokens.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field, style: .continuous))
    }

    private func row(_ title: String, detail: String? = nil, icon: String, act: @escaping () -> Void) -> some View {
        Button(action: act) {
            HStack(spacing: DesignTokens.spaceMd) {
                Image(systemName: icon).foregroundStyle(DesignTokens.textSecondary).frame(width: 24).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                    Text(verbatim: title).foregroundStyle(DesignTokens.textPrimary)
                    if let detail, !detail.isEmpty { Text(verbatim: detail).font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondary) }
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func icon(_ choice: DecideChoice) -> String {
        switch choice.actKind {
        case "roadmap-archive": "archivebox"
        case "roadmap-promote": "square.and.pencil"
        default: "arrow.right.circle"
        }
    }

    private func choose(_ choice: DecideChoice) {
        let words = desk.answers.drafts[card.id]?.trimmingCharacters(in: .whitespacesAndNewlines)
        dismiss()
        acts.act(card, DecideDeckPolicy.press(card: card, choice: choice, requestShown: card.request?.displayInput != nil), note: words?.isEmpty == false ? words : nil)
    }

    private func ask(_ start: String?) {
        dismiss()
        guard let task = card.task else { acts.open(card); return }
        app.leadChat.open(.task(task), title: card.headline)
        if let start, app.leadChat.draft.isEmpty { app.leadChat.draft = start }
    }
}

/// Takes the place of the message box's top edge while an answer can still be taken back. Each has its own Undo.
struct DecisionUndoBar: View {
    let desk: DecisionDesk
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        if !desk.held.isEmpty { bars }
    }

    private var bars: some View {
        VStack(spacing: DesignTokens.spaceXs) {
            ForEach(desk.held) { held in
                let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: DesignTokens.spaceMd))
                layout {
                    Text(verbatim: held.choice.heldWords(held.card)).font(DesignTokens.typeBody).fixedSize(horizontal: false, vertical: true)
                    if !size.isAccessibilitySize { Spacer(minLength: 0) }
                    TimelineView(.periodic(from: held.expiresAt.addingTimeInterval(-60), by: 1)) { time in
                        let left = max(0, Int(held.expiresAt.timeIntervalSince(time.date).rounded()))
                        Button { desk.undo(held.id) } label: {
                            Text("Undo \(left)").font(DesignTokens.typeBody.weight(.semibold)).monospacedDigit()
                                .foregroundStyle(DesignTokens.tintAction)
                                .frame(minHeight: DesignTokens.targetTouch)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Undo, \(left) seconds left")
                        .accessibilityIdentifier("decision.undo")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, DesignTokens.spaceXl)
                .padding(.vertical, DesignTokens.spaceXs)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.composer, style: .continuous))
                .padding(.horizontal, DesignTokens.phoneGutter)
                .padding(.bottom, DesignTokens.spaceSm)
                .transition(.opacity)
            }
        }
        .background { UndoMark(desk: desk).accessibilityHidden(true) }
    }

    /// Tells the desk where Undo is.
    private struct UndoMark: UIViewRepresentable {
        let desk: DecisionDesk
        func makeUIView(context: Context) -> UIView {
            let view = UIView()
            view.isUserInteractionEnabled = false
            desk.undoShows(in: view)
            return view
        }
        func updateUIView(_ view: UIView, context: Context) {}
    }
}

/// A screen with the cards and Undo on it. The desk hears from here, and only from here, whether they can be seen.
struct DecisionsOnScreen: ViewModifier {
    let desk: DecisionDesk
    /// Its tab is open, with no page over it.
    var open = true
    @State private var id = UUID().uuidString
    @State private var appeared = false
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        let showing = open && phase != .background
        content
            .onAppear {
                appeared = true
                desk.show(id, showing)
            }
            .onDisappear {
                appeared = false
                desk.show(id, false)
            }
            .onChange(of: showing) { _, on in desk.show(id, on && appeared) }
    }
}

/// The same cards on a page of their own: iPad's detail pane, and a question opened from the Lead's chat.
struct DecideDeckView: View {
    let appState: CompanionAppState
    let onOpenTask: (String) -> Void
    var onOpenFlow: ((String) -> Void)?
    var onDismiss: (() -> Void)?

    var body: some View {
        let load = appState.decideDeckState
        ScrollView {
            VStack(alignment: .leading) {
                if let deck = load.value {
                    DecisionHeading(app: appState, cards: deck.cards)
                    DecisionStack(app: appState, cards: deck.cards, open: open) { _ in EmptyModifier() }
                } else if let failure = load.failure {
                    Text(verbatim: failure).font(DesignTokens.typeCallout)
                    Button("Try again") { Task { await appState.loadDecideDeck() } }.buttonStyle(ThemeButtonStyle())
                } else {
                    ProgressView().frame(maxWidth: .infinity).padding(.vertical, 60)
                }
            }
            .padding(DesignTokens.phoneGutter)
            .frame(maxWidth: 580)
            .frame(maxWidth: .infinity)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .safeAreaInset(edge: .bottom) { DecisionUndoBar(desk: appState.decisions) }
        .modifier(DecisionsOnScreen(desk: appState.decisions))
        .phoneTitle("Decisions")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let onDismiss {
                ToolbarItem(placement: .cancellationAction) { Button("Close", action: onDismiss) }
            }
        }
        .task(id: "\(appState.refreshTick)#\(appState.isDemoMode)#\(appState.workProject?.id ?? "")#\(appState.needsOrder.rawValue)") { await appState.loadDecideDeck(quiet: load.value != nil) }
        .background {
            LiveWorkTickObserver(app: appState) {
                guard appState.canAutoRefresh else { return }
                Task { await appState.loadDecideDeck(quiet: true) }
            }
        }
    }

    private func open(_ card: DecideCard) {
        if !card.open(in: appState, task: onOpenTask, flow: { onOpenFlow?($0) }) { return }
        if card.task == nil { onDismiss?() }
    }
}

extension DecideCard {
    /// Opens what this card is about. False when it leads nowhere on this phone.
    @MainActor @discardableResult
    func open(in app: CompanionAppState, task: (String) -> Void, flow: (String) -> Void) -> Bool {
        if let arrival = taskArrival {
            app.taskArrival = arrival
            task(arrival.task)
        } else if let item = roadmapItemId, app.supportsRoadmap { app.open(.roadmapItem(item)) }
        else if kind == "step", case .direct(let chat) = CompanionPushWithdrawal.route(from: ["url": href]) { app.open(.direct(chat)) }
        else if flowCardRef(href) != nil { flow(href) }
        else { app.decisions.say("There’s nothing more to open."); return false }
        return true
    }
}

/// A sideways drag over the card. It gives way at once to anything more upright, so the list still scrolls from here.
private struct CardPan: UIViewRepresentable {
    let enabled: Bool
    let touched: () -> Void
    let moved: (CGFloat) -> Void
    let ended: (CGSize, CGFloat) -> Void

    final class Anchor: UIView, UIGestureRecognizerDelegate {
        lazy var pan = UIPanGestureRecognizer(target: self, action: #selector(drag))
        var enabled = true
        var touched: () -> Void = {}
        var moved: (CGFloat) -> Void = { _ in }
        var ended: (CGSize, CGFloat) -> Void = { _, _ in }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            pan.view?.removeGestureRecognizer(pan)
            guard window != nil else { return }
            pan.delegate = self
            pan.maximumNumberOfTouches = 1
            var next = superview
            while let view = next, !(view is UICollectionViewCell || view is UIScrollView) { next = view.superview }
            // A recycled card must never receive another row's swipe.
            guard !(next is UICollectionView) else { return }
            next?.addGestureRecognizer(pan)
        }

        /// The list's own cell would cut the card off as it moves.
        private func lift(_ up: Bool) {
            var next = superview
            while let view = next, !(view is UIScrollView) {
                if up { view.clipsToBounds = false }
                if view is UICollectionViewCell { view.layer.zPosition = up ? 1 : 0 }
                next = view.superview
            }
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard enabled, let host = recognizer.view, isDescendant(of: host),
                  let hit = touch.view, hit.isDescendant(of: host),
                  bounds.contains(touch.location(in: self)) else { return false }
            touched()
            return true
        }

        override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard recognizer === pan else { return super.gestureRecognizerShouldBegin(recognizer) }
            let speed = pan.velocity(in: window)
            if enabled, abs(speed.x) > abs(speed.y) * 1.3 { return true }
            // The touch scrolls the list instead, so what it touched counts for nothing.
            ended(.zero, 0)
            return false
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            other is UIPanGestureRecognizer && other.view is UIScrollView
        }

        @objc private func drag() {
            let move = pan.translation(in: window)
            switch pan.state {
            case .began:
                lift(true)
                moved(move.x)
            case .changed:
                // It turned into a scroll: the card goes back and answers nothing.
                if abs(move.y) > abs(move.x), abs(move.y) > 24 { pan.isEnabled = false; pan.isEnabled = true } else { moved(move.x) }
            case .ended:
                ended(CGSize(width: move.x, height: move.y), pan.velocity(in: window).x)
                lift(false)
            case .cancelled, .failed:
                ended(.zero, 0)
                lift(false)
            default: break
            }
        }
    }

    func makeUIView(context: Context) -> Anchor {
        let view = Anchor()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: Anchor, context: Context) {
        view.enabled = enabled
        view.touched = touched
        view.moved = moved
        view.ended = ended
    }

    static func dismantleUIView(_ view: Anchor, coordinator: ()) {
        view.enabled = false
        view.pan.view?.removeGestureRecognizer(view.pan)
    }
}
