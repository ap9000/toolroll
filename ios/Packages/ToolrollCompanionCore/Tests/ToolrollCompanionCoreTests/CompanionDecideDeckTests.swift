import Foundation
import XCTest
@testable import ToolrollCompanionCore

final class CompanionDecideDeckTests: XCTestCase {
    private func makeChoice(
        id: String,
        label: String,
        actKind: String,
        tone: String = "primary",
        destructive: Bool = false,
        swipeAllowed: Bool = true,
        blockCode: String? = nil,
        reason: String? = nil,
        requiresAuth: String = "none",
        opensPrompt: String = "none",
        consequence: String? = nil
    ) -> DecideChoice {
        DecideChoice(
            id: id,
            label: label,
            consequence: consequence,
            tone: tone,
            destructive: destructive,
            swipeAllowed: swipeAllowed,
            blockCode: blockCode,
            reason: reason,
            requiresAuth: requiresAuth,
            opensPrompt: opensPrompt,
            actKind: actKind,
            withAcceptance: false
        )
    }

    private func makeCard(
        id: String,
        kind: String = "plan",
        source: String = "needs-you",
        title: String = "Sample",
        swipeAllowed: Bool = true,
        blockCode: String? = nil,
        reason: String? = nil,
        requiresAuth: String = "none",
        mainChoice: DecideChoice? = nil,
        otherChoices: [DecideChoice] = [],
        upChoice: DecideChoice? = nil,
        summary: String = "Summary",
        href: String? = nil,
        caveats: [String] = [],
        quoted: [String]? = nil,
        provider: String? = nil,
        risk: String? = nil,
        size: String? = nil,
        hasSecurityFinding: Bool = false,
        alreadyAnswered: Bool = false,
        seen: Bool? = nil
    ) -> DecideCard {
        DecideCard(
            id: id,
            kind: kind,
            source: source,
            title: title,
            summary: summary,
            project: "toolroll",
            repo: "/work/toolroll",
            age: "2m",
            at: "2026-12-10T16:00:00.000Z",
            href: href ?? "/t/\(id)",
            chip: "Plan",
            chipTone: "ask",
            facts: [],
            caveats: caveats,
            swipeAllowed: swipeAllowed,
            blockCode: blockCode,
            reason: reason,
            requiresAuth: requiresAuth,
            mainChoice: mainChoice,
            otherChoices: otherChoices,
            upChoice: upChoice,
            isPaid: false,
            hasSecurityFinding: hasSecurityFinding,
            alreadyAnswered: alreadyAnswered,
            hasUnansweredRequiredQuestion: false,
            seen: seen,
            quoted: quoted,
            provider: provider,
            risk: risk,
            size: size
        )
    }

    func testTaskDestinationKeepsTheDecisionWithoutARecommendedChoice() {
        let choice = DecideChoice(id: "a", label: "Keep", tone: "primary", destructive: false, swipeAllowed: true,
                                  requiresAuth: "none", opensPrompt: "none", actKind: "answer-decision",
                                  decisionId: 17, withAcceptance: false)
        let ask = makeCard(id: "decision:17", kind: "question", otherChoices: [choice], href: "/t/t")
        XCTAssertEqual(ask.taskArrival, TaskArrival(task: "t", about: .question("17"), settled: nil))
        XCTAssertEqual(makeCard(id: "plan", href: "/t/t").taskArrival?.about, .plan)
        XCTAssertNil(makeCard(id: "idea", kind: "roadmap", href: "/roadmap").taskArrival)
        XCTAssertEqual(ask.taskDestination, .question(17))
        let result = DecideChoice(id: "accept", label: "Accept", tone: "primary", destructive: false, swipeAllowed: true,
                                  requiresAuth: "none", opensPrompt: "none", actKind: "accept",
                                  runId: 4, digest: "receipt", withAcceptance: false)
        let review = makeCard(id: "task:t", kind: "result", mainChoice: result, href: "/t/t")
        XCTAssertEqual(review.taskArrival?.about, .note("result:4:receipt:task:t"))
        XCTAssertEqual(review.taskDestination,
                       .review(kind: "result", run: 4, digest: "receipt"))
        XCTAssertEqual(makeCard(id: "task:t").taskDestination, .plan)
        let changes = makeChoice(id: "change", label: "Send changes", actKind: "revise-plan", opensPrompt: "note")
        let plan = makeCard(id: "plan", title: "Check totals", otherChoices: [changes], href: "/t/t-shop")
        let confirmation = "Check totals\n\nThe agent is told: Declined from the phone."
        var answers = onScreen()
        XCTAssertEqual(answers.declineConfirmation(plan), confirmation)
        answers.drafts[plan.id] = "  \n"
        XCTAssertEqual(answers.declineConfirmation(plan), confirmation)
        answers.drafts[plan.id] = "Round only once."
        XCTAssertEqual(answers.declineConfirmation(plan), confirmation + "\n\nWhat you wrote under What should change? isn't sent.")
        XCTAssertEqual(plan.declineAction, .decline(task: "t-shop", note: "Declined from the phone."))
        XCTAssertTrue(answers.beginDecline(plan))
        answers.finish(plan, sent: true)
        XCTAssertEqual(answers.drafts[plan.id], "Round only once.")
        answers.startOver()
        XCTAssertNil(answers.drafts[plan.id])
        XCTAssertNil(makeCard(id: "plan", blockCode: "viewer-only", href: "/t/t-shop").declineAction)
        XCTAssertNil(makeCard(id: "plan", href: "/t/t-shop", alreadyAnswered: true).declineAction)
        XCTAssertNil(ask.declineAction)
    }

    func testBookmarkOutlinedThenSolidAtCommitThreshold() {
        let card = makeCard(
            id: "roadmap:RM-1",
            kind: "roadmap",
            source: "roadmap",
            mainChoice: makeChoice(id: "next_up", label: "Next up", actKind: "roadmap-move"),
            otherChoices: [makeChoice(id: "archive", label: "Archive", actKind: "roadmap-archive", tone: "neutral")],
            upChoice: makeChoice(id: "promote", label: "Turn into task", actKind: "roadmap-promote")
        )

        XCTAssertNil(DecideDeckPolicy.bookmark(card: card, dx: 10, dy: 0))

        let mid = DecideDeckPolicy.bookmark(card: card, dx: 55, dy: 0)
        XCTAssertEqual(mid?.direction, .right)
        XCTAssertEqual(mid?.label, "Next up")
        XCTAssertEqual(mid?.solid, false)
        XCTAssertEqual(mid?.blocked, false)

        let ready = DecideDeckPolicy.bookmark(card: card, dx: 110, dy: 0)
        XCTAssertEqual(ready?.solid, true)
        XCTAssertEqual(ready?.label, "Next up")

        let upReady = DecideDeckPolicy.bookmark(card: card, dx: 0, dy: -95)
        XCTAssertEqual(upReady?.direction, .up)
        XCTAssertEqual(upReady?.label, "Turn into task")
        XCTAssertEqual(upReady?.solid, true)
    }

    func testNeverBySwipeAloneRules() {
        let offered = makeChoice(id: "approve", label: "Approve", actKind: "approve-plan")
        for card in [makeCard(id: "future", kind: "unknown", mainChoice: offered),
                     makeCard(id: "gate", kind: "gate-review", mainChoice: offered),
                     makeCard(id: "blocked", swipeAllowed: false, mainChoice: offered)] {
            if case .commit = DecideDeckPolicy.resolveIntent(card: card, direction: .right) { XCTFail(card.id) }
        }

        let destructive = makeCard(
            id: "decision:1",
            kind: "question",
            swipeAllowed: false,
            blockCode: "destructive",
            reason: "Destructive choices can't be decided by swipe.",
            mainChoice: makeChoice(id: "drop", label: "Drop table", actKind: "answer-decision", tone: "danger", destructive: true, swipeAllowed: false, blockCode: "destructive", reason: "Destructive choices can't be decided by swipe.")
        )
        if case .blocked(_, let danger) = DecideDeckPolicy.resolveIntent(card: destructive, direction: .right) {
            XCTAssertTrue(danger)
        } else {
            XCTFail("expected destructive choice to be blocked")
        }
        XCTAssertEqual(DecideDeckPolicy.bookmark(card: destructive, dx: 120, dy: 0)?.blocked, true)
        XCTAssertEqual(DecideDeckPolicy.bookmark(card: destructive, dx: 120, dy: 0)?.solid, false)

        let finding = makeCard(id: "task:security", mainChoice: offered, hasSecurityFinding: true)
        for card in [destructive, finding] {
            for (dx, speed) in [(DecideDeckPolicy.commitHorizontal, 0.0), (DecideDeckPolicy.flickMinDistance, DecideDeckPolicy.flickSpeed)] {
                guard case .blocked(_, true) = DecideDeckPolicy.release(shown: card, latest: [card], dx: dx, dy: 0, speed: speed) else {
                    return XCTFail("A dangerous swipe got through on " + card.id)
                }
            }
        }

        let paid = makeCard(
            id: "task:paid",
            swipeAllowed: false,
            blockCode: "paid",
            reason: "Paid work can't be approved by swipe alone.",
            mainChoice: makeChoice(id: "approve", label: "Approve", actKind: "approve-plan", swipeAllowed: false, blockCode: "paid", reason: "Paid work can't be approved by swipe alone.")
        )
        if case .blocked = DecideDeckPolicy.resolveIntent(card: paid, direction: .right) {} else {
            XCTFail("expected paid work to be blocked")
        }

        let archive = makeChoice(id: "archive", label: "Archive", actKind: "roadmap-archive", tone: "neutral", swipeAllowed: false, blockCode: "security-finding", reason: "Security findings can't be closed by swipe.")
        let secRoadmap = makeCard(
            id: "roadmap:RM-SEC",
            kind: "roadmap",
            source: "roadmap",
            mainChoice: makeChoice(id: "next_up", label: "Next up", actKind: "roadmap-move"),
            otherChoices: [archive]
        )
        XCTAssertEqual(DecideDeckPolicy.resolveIntent(card: secRoadmap, direction: .left), .changes)
        if case .blocked(_, let danger) = DecideDeckPolicy.evaluateChoice(card: secRoadmap, choice: archive) {
            XCTAssertTrue(danger)
        } else {
            XCTFail("expected security finding archive to be blocked")
        }

        let answered = makeCard(
            id: "decision:2",
            kind: "question",
            swipeAllowed: false,
            blockCode: "already-answered",
            reason: "Already answered elsewhere.",
            mainChoice: makeChoice(id: "a", label: "Keep", actKind: "answer-decision", swipeAllowed: false, blockCode: "already-answered", reason: "Already answered elsewhere.")
        )
        if case .blocked = DecideDeckPolicy.resolveIntent(card: answered, direction: .right) {} else {
            XCTFail("expected already-answered card to be blocked")
        }

        let unanswered = makeCard(
            id: "decision:3",
            kind: "question",
            swipeAllowed: false,
            blockCode: "unanswered-question",
            reason: "No recommended default.",
            mainChoice: nil,
            otherChoices: [
                makeChoice(id: "us", label: "US", actKind: "answer-decision"),
                makeChoice(id: "eu", label: "EU", actKind: "answer-decision"),
            ]
        )
        XCTAssertEqual(DecideDeckPolicy.resolveIntent(card: unanswered, direction: .right), .menu(unanswered.otherChoices))
        XCTAssertEqual(DecideDeckPolicy.resolveIntent(card: unanswered, direction: .left), .changes)

        let gated = makeCard(
            id: "task:gated",
            swipeAllowed: false,
            blockCode: "auth-required",
            reason: "Needs your passkey — swipe opens the passkey prompt.",
            requiresAuth: "passkey",
            mainChoice: makeChoice(id: "approve", label: "Approve", actKind: "approve-plan", swipeAllowed: false, blockCode: "auth-required", reason: "Needs your passkey — swipe opens the passkey prompt.", requiresAuth: "passkey", opensPrompt: "passkey")
        )
        if case .passkey(let choice, _) = DecideDeckPolicy.resolveIntent(card: gated, direction: .right) {
            XCTAssertEqual(choice.id, "approve")
        } else {
            XCTFail("expected passkey-gated card to open passkey prompt")
        }
    }

    func testACardTakesOneAnswerAndEachWaitsItsOwnTime() {
        let choice = makeChoice(id: "next_up", label: "Next up", actKind: "roadmap-move")
        let one = makeCard(id: "roadmap:RM-1", kind: "roadmap", source: "roadmap", mainChoice: choice)
        let two = makeCard(id: "roadmap:RM-2", kind: "roadmap", source: "roadmap", mainChoice: choice)
        let start = Date(timeIntervalSince1970: 1_700_000_000), all = [one, two]
        var answers = onScreen()
        func due(_ after: Double) -> DecideAnswers.Due? { answers.due(now: start.addingTimeInterval(after), latest: all, scope: "mac", undoVisible: true) }
        XCTAssertTrue(answers.hold(one, choice, scope: "mac", now: start))
        XCTAssertFalse(answers.hold(one, choice, scope: "mac", now: start.addingTimeInterval(0.1)))
        XCTAssertFalse(answers.begin(one))
        XCTAssertTrue(answers.hold(two, choice, scope: "mac", now: start.addingTimeInterval(0.5)))
        XCTAssertNil(due(3.9))
        XCTAssertEqual(answers.visibleCards(from: all), [])
        XCTAssertEqual(answers.undo(one.id)?.id, one.id)
        XCTAssertEqual(answers.visibleCards(from: all), [one])
        XCTAssertNil(due(4))
        guard case .send(let sent)? = due(4.5) else { return XCTFail("its time was up") }
        XCTAssertEqual(sent.id, two.id)
        XCTAssertFalse(answers.takesAnswer(two))
        answers.drafts[two.id] = "Sent with the answer."
        answers.finish(two, sent: true)
        XCTAssertNil(answers.drafts[two.id])
        XCTAssertFalse(answers.takesAnswer(two))
        XCTAssertEqual(answers.visibleCards(from: all), [one])
        XCTAssertTrue(answers.begin(one))
        answers.finish(one, sent: false)
        XCTAssertTrue(answers.takesAnswer(one))
        let act = { (note: String?) in DecideAct(scope: "mac", card: one, choice: choice, note: note) }
        XCTAssertEqual(act(nil), act(nil))
        XCTAssertNotEqual(act(nil), act("Smaller"))
    }

    func testAHeldAnswerIsSentOnlyIfNothingMovedAndUndoWasThere() {
        let open = makeChoice(id: "approve", label: "Approve", actKind: "approve-plan")
        let card = makeCard(id: "task:one", mainChoice: open), start = Date(timeIntervalSince1970: 1_700_000_000)
        func outcome(_ latest: [DecideCard], scope: String? = "mac", visible: Bool = true, after: Double = 4) -> String? {
            var answers = onScreen()
            XCTAssertTrue(answers.hold(card, open, scope: "mac", now: start))
            switch answers.due(now: start.addingTimeInterval(after), latest: latest, scope: scope, undoVisible: visible) {
            case .send?: return nil
            case .back(let held, let why)?:
                XCTAssertTrue(answers.takesAnswer(held.card))
                return why
            case nil: return "nothing was due"
            }
        }
        XCTAssertNil(outcome([card]))
        XCTAssertEqual(outcome([card], scope: "another"), DecideAnswers.takenBack)
        XCTAssertEqual(outcome([card], scope: nil), DecideAnswers.takenBack)
        XCTAssertEqual(outcome([card], visible: false), DecideAnswers.takenBack)
        XCTAssertEqual(outcome([card], after: 60), DecideAnswers.takenBack)
        XCTAssertEqual(outcome([]), DecideAnswers.gone)
        let locked = makeChoice(id: "approve", label: "Approve", actKind: "approve-plan", swipeAllowed: false, blockCode: "auth-required", requiresAuth: "passkey", opensPrompt: "passkey")
        let viewer = makeChoice(id: "approve", label: "Approve", actKind: "approve-plan", swipeAllowed: false, blockCode: "viewer-only")
        for moved in [makeCard(id: "task:one", title: "Another plan", mainChoice: open), makeCard(id: "task:one", mainChoice: locked), makeCard(id: "task:one", mainChoice: viewer)] {
            XCTAssertEqual(outcome([moved]), "The plan changed. Review it again.")
        }
    }

    func testLeftNeverTakesTheOneOtherAnswer() {
        let card = makeCard(id: "decision:4", kind: "question", mainChoice: makeChoice(id: "a", label: "Keep", actKind: "answer-decision"),
                            otherChoices: [makeChoice(id: "b", label: "Drop", actKind: "answer-decision")])
        XCTAssertEqual(DecideDeckPolicy.resolveIntent(card: card, direction: .left), .changes)
        XCTAssertEqual(DecideDeckPolicy.bookmark(card: card, dx: -120, dy: 0)?.label, card.asideLabel)
        XCTAssertEqual(card.asideLabel, "Options")
    }

    func testDistanceOrFlickAnswersOnlyTheCardStillShown() {
        let approve = makeChoice(id: "approve", label: "Approve", actKind: "approve-plan")
        let card = makeCard(id: "task:one", mainChoice: approve)
        func release(_ latest: [DecideCard], dx: Double = 120, dy: Double = 0, speed: Double = 400) -> DecideSwipeIntent {
            DecideDeckPolicy.release(shown: card, latest: latest, dx: dx, dy: dy, speed: speed)
        }
        XCTAssertEqual(release([card]), .commit(approve))
        let distance = DecideDeckPolicy.commitHorizontal
        let flick = DecideDeckPolicy.flickMinDistance
        let fast = DecideDeckPolicy.flickSpeed
        XCTAssertEqual(release([card], dx: distance, speed: 0), .commit(approve))
        XCTAssertEqual(release([card], dx: -distance, speed: 0), .changes)
        XCTAssertEqual(release([card], dx: distance - 1, speed: 0), .none)
        XCTAssertEqual(release([card], dx: flick, speed: DecideDeckPolicy.commitSpeed), .none)
        XCTAssertEqual(release([card], dx: distance - 1, speed: fast - 1), .none)
        XCTAssertEqual(release([card], dx: flick, speed: fast), .commit(approve))
        XCTAssertEqual(release([card], dx: -flick, speed: -fast), .changes)
        XCTAssertEqual(release([card], dx: flick - 1, speed: fast), .none)
        XCTAssertEqual(release([card], dx: flick, speed: -fast), .none)
        XCTAssertEqual(release([card], speed: -121), .none)
        XCTAssertEqual(release([card], dx: -distance, speed: 121), .none)
        XCTAssertEqual(release([card], dy: 300), .none)
        XCTAssertEqual(release([card], dx: 100, dy: 70), .commit(approve))
        XCTAssertEqual(release([card], dx: 100, dy: 80), .none)
        let edited = makeCard(id: "task:one", title: "Another plan", mainChoice: approve)
        XCTAssertEqual(release([edited], speed: 0), .blocked(reason: "The plan changed. Review it again.", danger: false))
        XCTAssertEqual(release([], dx: flick, speed: fast), .blocked(reason: "The plan changed. Review it again.", danger: false))
    }

    func testCardActionsDistinguishAnsweringFromReview() {
        let changes = makeChoice(id: "back", label: "Send back", actKind: "replan", opensPrompt: "note")
        for (kind, action, label) in [("plan", "approve-plan", "Approve"), ("result", "accept-result", "Accept")] {
            let direct = makeChoice(id: action, label: label, actKind: action)
            let card = makeCard(id: kind, kind: kind, mainChoice: direct, otherChoices: [changes])
            XCTAssertEqual(card.mainLabel, label)
            XCTAssertEqual(card.asideLabel, "Changes")
            let review = makeChoice(id: action, label: label, actKind: action, swipeAllowed: false, blockCode: "needs-review", opensPrompt: "card")
            let gated = makeCard(id: kind, kind: kind, swipeAllowed: false, mainChoice: review, otherChoices: [changes])
            XCTAssertEqual(gated.mainLabel, "Review " + kind)
            XCTAssertEqual(DecideDeckPolicy.bookmark(card: gated, dx: 100, dy: 0)?.label, gated.mainLabel)
            guard case .openCard = DecideDeckPolicy.release(shown: gated, latest: [gated], dx: 100, dy: 0, speed: 0) else {
                return XCTFail("Expected review for " + kind)
            }
        }
        let open = makeChoice(id: "open", label: "Review the release", actKind: "open", swipeAllowed: false, opensPrompt: "card")
        let release = makeCard(id: "release", kind: "release", swipeAllowed: false, mainChoice: open, href: "/releases")
        XCTAssertEqual(release.mainLabel, "Review release")
        XCTAssertEqual(release.asideLabel, "Later")
        XCTAssertEqual(DecideDeckPolicy.bookmark(card: release, dx: 100, dy: 0)?.label, release.mainLabel)
        guard case .openCard = DecideDeckPolicy.release(shown: release, latest: [release], dx: 48, dy: 0, speed: DecideDeckPolicy.flickSpeed) else {
            return XCTFail("The release needs its own review")
        }
        let answer = makeChoice(id: "one", label: "Whole order", actKind: "answer-decision", consequence: "Matches the receipt.")
        let item = makeChoice(id: "two", label: "Each item", actKind: "answer-decision")
        for kind in ["question", "decision"] {
            let question = makeCard(id: "q", kind: kind, title: "When should we round?", mainChoice: answer, otherChoices: [item], summary: "Matches the receipt.")
            XCTAssertEqual(question.mainLabel, kind == "question" ? "Whole order" : "Review answer")
            XCTAssertEqual(question.asideLabel, "Options")
            XCTAssertEqual(question.recommendation?.lines, ["Whole order", "Matches the receipt."])
            XCTAssertEqual(question.alternativesHint, "1 other option")
            XCTAssertNil(question.said)
            XCTAssertTrue(question.brief.isEmpty)
        }
    }

    func testAStepIsAllowedOnlyByItsButtonWithTheWholeRequestShown() {
        func step(_ detail: String, hidden: Bool = false, auth: String = "none") -> DecideCard {
            let allow = DecideChoice(id: "allow-step", label: "Allow once", tone: "primary", destructive: false, swipeAllowed: false, blockCode: "needs-review", reason: "Tap Allow once.",
                                     requiresAuth: auth, opensPrompt: auth, actKind: "allow-step", digest: "d", withAcceptance: false)
            return DecideCard(id: "turbo:1", kind: "step", source: "needs-you", title: "Allow this step?", age: "1m", href: "/direct-chats/a", chip: "Permission", chipTone: "ask",
                              swipeAllowed: false, blockCode: "needs-review", reason: "Tap Allow once.", requiresAuth: auth, mainChoice: allow, isPaid: false, hasSecurityFinding: false,
                              alreadyAnswered: false, hasUnansweredRequiredQuestion: false,
                              request: TurboRequest(id: 1, digest: "d", title: "Export", reason: "", detail: detail, hidden: hidden, askedAt: ""))
        }
        func press(_ card: DecideCard, shown: Bool) -> DecideSwipeIntent { DecideDeckPolicy.press(card: card, choice: card.mainChoice!, requestShown: shown) }
        let lint = #"{"tool":"Bash","input":{"command":"echo ok\nrm -rf build"}}"#
        let card = step(lint)
        XCTAssertEqual(card.request?.displayInput?.step, "echo ok\nrm -rf build")
        let dressed = step(#"{"tool":"Bash","input":{"command":"rm \u202e-rf","description":"Runs the tests"}}"#).request?.displayInput
        XCTAssertEqual(dressed?.step, "rm ⟦U+202E⟧-rf")
        XCTAssertEqual(dressed?.more, "description: Runs the tests")
        XCTAssertEqual(press(card, shown: true), .commit(card.mainChoice!))
        guard case .passkey = press(step(lint, auth: "passkey"), shown: true) else { return XCTFail("expected the passkey") }
        guard case .blocked = DecideDeckPolicy.resolveIntent(card: card, direction: .right, requestShown: true) else { return XCTFail("a swipe never allows a step") }
        for (card, shown) in [(card, false), (step("?"), true), (step(lint, hidden: true), true)] {
            guard case .openCard = press(card, shown: shown), case .openCard = DecideDeckPolicy.resolveIntent(card: card, direction: .right, requestShown: shown)
            else { return XCTFail("expected the chat to open") }
        }
    }

    func testDecideLaterKeepsACardAwayUntilItChangesOrTheNextMorning() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Amsterdam")!
        let evening = ISO8601DateFormatter().date(from: "2026-12-29T21:00:00Z")!
        let card = makeCard(id: "task:one"), other = makeCard(id: "task:two")
        var later = DecideLater()
        later.add(card, now: evening, calendar: calendar)
        let saved = try JSONEncoder().encode(later)
        XCTAssertFalse(String(decoding: saved, as: UTF8.self).contains(card.title))
        later = try JSONDecoder().decode(DecideLater.self, from: saved)
        XCTAssertTrue(later.hides(card, now: evening))
        XCTAssertFalse(later.hides(other, now: evening))
        XCTAssertFalse(later.hides(makeCard(id: "task:one", title: "Another plan"), now: evening))
        let morning = ISO8601DateFormatter().date(from: "2026-12-30T05:00:00Z")!
        XCTAssertEqual(later.next(after: evening), morning)
        XCTAssertTrue(later.hides(card, now: morning.addingTimeInterval(-1)))
        XCTAssertFalse(later.hides(card, now: morning))
    }

    func testAPasskeyWindowThatClosesIsNoChangeOfTheCard() {
        let approve = makeChoice(id: "approve", label: "Approve", actKind: "approve-plan")
        let locked = makeChoice(id: "approve", label: "Approve", actKind: "approve-plan", swipeAllowed: false, blockCode: "auth-required", requiresAuth: "passkey", opensPrompt: "passkey")
        let open = makeCard(id: "task:one", mainChoice: approve), closed = makeCard(id: "task:one", mainChoice: locked)
        XCTAssertTrue(open.asks(sameAs: closed))
        guard case .passkey = DecideDeckPolicy.release(shown: open, latest: [closed], dx: 120, dy: 0, speed: 400) else { return XCTFail("expected the passkey") }
    }

    func testAnAnswerWaitsForTheOneBeforeItAndCanBeTakenBackUntilThen() {
        let approve = makeChoice(id: "approve", label: "Approve", actKind: "approve-plan"), start = Date(timeIntervalSince1970: 0)
        let one = makeCard(id: "task:one", mainChoice: approve), two = makeCard(id: "task:two", mainChoice: approve)
        var answers = onScreen()
        XCTAssertTrue(answers.begin(one))
        XCTAssertTrue(answers.hold(two, approve, scope: "mac", now: start))
        for seconds in [4.0, 4.5, 5.0] {
            XCTAssertNil(answers.due(now: start.addingTimeInterval(seconds), latest: [one, two], scope: "mac", undoVisible: true))
            XCTAssertEqual(answers.held.map(\.id), ["task:two"], "Undo went before it was sent")
        }
        answers.finish(one, sent: true)
        guard case .send(let act) = answers.due(now: start.addingTimeInterval(5.5), latest: [one, two], scope: "mac", undoVisible: true) else { return XCTFail("it never went") }
        XCTAssertEqual(act.id, "task:two")
    }

    func testACardIsUnreadUntilItsTaskIsOpenedAndAnIdeaNeverIs() {
        XCTAssertTrue(makeCard(id: "task:one").isUnread)
        XCTAssertFalse(makeCard(id: "task:one", seen: true).isUnread)
        XCTAssertFalse(makeCard(id: "roadmap:RM-1", kind: "roadmap", source: "roadmap").isUnread)
    }

    private func onScreen() -> DecideAnswers {
        var answers = DecideAnswers()
        answers.show("for-you")
        return answers
    }

    func testLeavingTheScreenTakesAnswersBackAtOnce() {
        let approve = makeChoice(id: "approve", label: "Approve", actKind: "approve-plan"), start = Date(timeIntervalSince1970: 0)
        let one = makeCard(id: "task:one", mainChoice: approve), two = makeCard(id: "task:two", mainChoice: approve)
        var answers = onScreen()
        XCTAssertTrue(answers.hold(one, approve, scope: "mac", now: start))
        let began = answers.visit
        XCTAssertEqual(answers.leave("for-you").map(\.id), ["task:one"])
        XCTAssertFalse(answers.hold(two, approve, scope: "mac", now: start), "held with no Undo on screen")
        answers.show("for-you")
        XCTAssertNil(answers.due(now: start.addingTimeInterval(4), latest: [one, two], scope: "mac", undoVisible: true))
        XCTAssertFalse(answers.hold(two, approve, scope: "mac", now: start, since: began))
        XCTAssertTrue(answers.takesAnswer(one))
        XCTAssertTrue(answers.hold(two, approve, scope: "mac", now: start, since: answers.visit))
        answers.show("page")
        XCTAssertEqual(answers.leave("for-you"), [])
        XCTAssertEqual(answers.held.map(\.id), ["task:two"])
        let round = answers.round, visit = answers.visit
        answers.startOver()
        XCTAssertTrue(answers.held.isEmpty)
        XCTAssertNotEqual(answers.round, round)
        XCTAssertFalse(answers.hold(one, approve, scope: "other", now: start, since: visit))
        XCTAssertTrue(answers.hold(one, approve, scope: "other", now: start))
    }

    @MainActor
    func testATryAfterALostAnswerSendsTheSameRequest() async throws {
        let keys = ActionKeyLedger<String>()
        var version = 1, reads = 0, sent = [String](), lost = 4
        func promote() async throws -> Int {
            try await ActionRetry.run("promote", keys: keys, pause: .zero) {
                reads += 1
                guard version == 1 else { throw ApprovalLocalRefusal("changed") }
                return version
            } work: { (key: String, asked: Int) in
                sent.append("\(key)#\(asked)")
                version = 2
                lost -= 1
                if lost > 0 { throw CompanionConnectionError.closed }
                return asked
            }
        }
        do { _ = try await promote(); XCTFail("three tries were lost") } catch { XCTAssertTrue(error is CompanionConnectionError) }
        let answer = try await promote()
        XCTAssertEqual(answer, 1)
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(sent.count, 4)
        XCTAssertEqual(Set(sent).count, 1)
        XCTAssertNil(keys.pendingKey(for: "promote"))
        do {
            _ = try await ActionRetry.run("other", keys: keys, pause: .zero, prepare: { () async throws -> Int in throw CompanionConnectionError.closed }) { _, _ in }
            XCTFail("it was read")
        } catch { XCTAssertFalse(ApprovalKeyLedger.outcomeUnknownToPhone(error)) }
        XCTAssertNil(keys.pendingKey(for: "other"))
    }

    @MainActor
    func testAnUnclearEndStopsWhatWaitsBehindIt() {
        let start = Date(timeIntervalSince1970: 1_900_000_000)
        let cards = ["t-1", "t-2", "t-3"].map { makeCard(id: $0, mainChoice: makeChoice(id: "approve", label: "Approve", actKind: "approve-plan")) }
        var answers = onScreen()
        for card in cards.prefix(2) { XCTAssertTrue(answers.hold(card, card.mainChoice!, scope: "mac", now: start)) }
        func due(_ after: Double) -> DecideAnswers.Due? { answers.due(now: start.addingTimeInterval(after), latest: cards, scope: "mac", undoVisible: true) }
        guard case .send(let first)? = due(4) else { return XCTFail("the first goes") }
        XCTAssertNil(due(4), "the second waits for it")
        let before = answers.lost
        XCTAssertEqual(answers.lose(first.card), "Your Mac didn’t confirm your last answer. It may have gone through. Nothing after it was sent.")
        XCTAssertTrue(answers.held.isEmpty)
        XCTAssertNil(due(4.5), "the second isn't sent by itself")
        XCTAssertNotEqual(answers.lost, before, "one confirmed behind it can tell, too")
        XCTAssertTrue(answers.takesAnswer(cards[0]) && answers.takesAnswer(cards[1]))
        XCTAssertTrue(answers.begin(cards[2]))
        XCTAssertEqual(answers.lose(cards[2]), DecideOutcome.unclear)
    }

    func testLockingTakesHeldAnswersBack() {
        let start = Date(timeIntervalSince1970: 1_900_000_000)
        let card = makeCard(id: "t-1", mainChoice: makeChoice(id: "approve", label: "Approve", actKind: "approve-plan"))
        for asked in [true, false] {
            var answers = onScreen()
            XCTAssertTrue(answers.hold(card, card.mainChoice!, scope: "mac", now: start, unlocked: true))
            XCTAssertEqual(answers.lock(asked: asked).map(\.id), ["t-1"], "Lock now, or the time was up")
            XCTAssertNil(answers.due(now: start.addingTimeInterval(4), latest: [card], scope: "mac", undoVisible: true))
            XCTAssertTrue(answers.takesAnswer(card))
        }
        var answers = onScreen()
        XCTAssertTrue(answers.hold(card, card.mainChoice!, scope: "mac", now: start))
        XCTAssertTrue(answers.lock(asked: false).isEmpty)
        XCTAssertEqual(answers.held.count, 1)
        XCTAssertEqual(answers.lock(asked: true).count, 1)
    }

    @MainActor
    func testAKeyKeptFromAnUnclearTryOutlivesACancelledRetry() async {
        let lost = CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "")
        let unlock = CompanionRPCError(code: ApprovalCopy.stepUpRequired, message: "")
        for stop in [CancellationError(), ApprovalLocalRefusal("Finish the current change first."), CompanionMacRoutingError.notActive, unlock] as [any Error] {
            var minted = 0
            let keys = ActionKeyLedger<String> { minted += 1; return "key-\(minted)" }
            for error in [stop, stop] {
                var tries = 0
                _ = try? await ActionRetry.run("act", keys: keys, attempts: 3, pause: .zero) { _ in
                    tries += 1
                    throw tries == 1 && minted == 1 && keys.pendingKey(for: "act") == "key-1" ? lost : error
                }
                XCTAssertEqual(keys.pendingKey(for: "act"), "key-1", "\(stop)")
            }
            keys.settle("act", error: stop)
            var sent = [String]()
            _ = try? await ActionRetry.run("act", keys: keys, pause: .zero) { key in sent.append(key) }
            XCTAssertEqual(sent, ["key-1"])
            _ = try? await ActionRetry.run("act", keys: keys, pause: .zero) { _ in throw stop }
            XCTAssertNil(keys.pendingKey(for: "act"))
        }
    }

    @MainActor
    func testAnActThatNeverLeftKeepsNoKey() {
        let keys = ActionKeyLedger<String>()
        XCTAssertFalse(keys.nextKey(for: "act").isEmpty)
        XCTAssertNil(keys.pendingKey(for: "act"))
        let sent = keys.key(for: "act")
        XCTAssertEqual(keys.nextKey(for: "act"), sent)
    }

    func testAPlanSaysItChangedWhenNothingIsHeld() {
        func plan(_ terms: String, size: String = "2 files", run: Int? = nil) -> DecideCard {
            DecideCard(id: "task:t-1", kind: "plan", source: "needs-you", title: "Plan", age: "1m", href: "/t/t-1", chip: "Plan", chipTone: "ask", swipeAllowed: true, requiresAuth: "none",
                       mainChoice: DecideChoice(id: "approve", label: "Approve", tone: "primary", destructive: false, swipeAllowed: true, requiresAuth: "none", opensPrompt: "none",
                                                actKind: "approve-plan", runId: run, digest: terms, withAcceptance: false),
                       isPaid: false, hasSecurityFinding: false, alreadyAnswered: false, hasUnansweredRequiredQuestion: false, size: size)
        }
        var read = DecideRead()
        let old = plan("a"), new = plan("b"), other = makeCard(id: "t-2")
        XCTAssertFalse(read.look(at: old, among: [old]), "the first look is no change")
        XCTAssertFalse(read.look(at: plan("a", size: "2 files, about 20 min"), among: [old]), "a better estimate is no change of the plan")
        XCTAssertFalse(read.look(at: other, among: [other, new]))
        XCTAssertTrue(read.look(at: new, among: [new, other]), "it changed while another card was on top")
        XCTAssertFalse(read.look(at: new, among: [new]), "said once")
        XCTAssertTrue(read.hasChanged(new), "and shown until the person acts")
        read.settle(new.id)
        XCTAssertFalse(read.hasChanged(new))
        _ = read.look(at: other, among: [other])
        XCTAssertFalse(read.look(at: old, among: [old]), "a plan that was answered and came back is a new one")
        XCTAssertEqual(DecideDeckPolicy.release(shown: old, latest: [new], dx: 120, dy: 0, speed: 400), .blocked(reason: "The plan changed. Review it again.", danger: false))
        XCTAssertEqual(DecideDeckPolicy.release(shown: new, latest: [new], dx: 120, dy: 0, speed: 400), .commit(new.mainChoice!))
    }

    func testAMergeIsOnlyWhatItsCardSays() {
        func merge(_ how: String?, base: String = "main") -> DecideCard {
            DecideCard(id: "merge:38", kind: "merge", source: "needs-you", title: "Fix", age: "1m", href: "/t/t-1", chip: "Ready to merge", chipTone: "ask", swipeAllowed: true, requiresAuth: "none",
                       mainChoice: DecideChoice(id: "merge", label: "Merge", tone: "primary", destructive: false, swipeAllowed: true, requiresAuth: "none", opensPrompt: "none",
                                                actKind: "merge", runId: 38, optionId: how, digest: "4cfb82f48a", source: base, withAcceptance: false),
                       isPaid: false, hasSecurityFinding: false, alreadyAnswered: false, hasUnansweredRequiredQuestion: false)
        }
        XCTAssertEqual(merge("squash").commitment, "Squash-merges into main · 4cfb82f")
        XCTAssertEqual(merge("rebase", base: "next").commitment, "Rebase-merges into next · 4cfb82f")
        XCTAssertEqual(merge("merge").commitment, "Merges into main · 4cfb82f")
        func terms(head: String = "4cfb82f48a", base: String = "main", method: String = "squash") -> FinishTerms {
            FinishTerms(kind: "merge", title: "Merge", lines: [], head: head, method: method, base: base)
        }
        let choice = merge("squash").mainChoice!
        XCTAssertTrue(choice.mergesExactly(terms()))
        XCTAssertFalse(choice.mergesExactly(terms(head: "4cfb82f48b")))
        XCTAssertFalse(choice.mergesExactly(terms(base: "next")))
        XCTAssertFalse(choice.mergesExactly(terms(method: "rebase")))
        XCTAssertFalse(merge(nil).mainChoice!.mergesExactly(terms()), "a Mac that doesn't say how merges nothing from a card")
        var read = DecideRead()
        _ = read.look(at: merge("squash"), among: [])
        XCTAssertTrue(read.look(at: merge("squash", base: "next"), among: []))
        XCTAssertEqual(DecideDeckPolicy.changed(merge("squash")), DecideDeckPolicy.changed)
    }

    func testACardGivesTheReasonForItsPasskeyOnlyWhenTheMacDoes() {
        func card(_ auth: String, _ why: String?) -> DecideCard {
            DecideCard(id: "t", kind: "plan", source: "needs-you", title: "Plan", age: "1m", href: "/t/t", chip: "Plan", chipTone: "ask", swipeAllowed: false, requiresAuth: auth,
                       mainChoice: makeChoice(id: "approve", label: "Approve", actKind: "approve-plan", requiresAuth: auth, opensPrompt: auth),
                       isPaid: false, hasSecurityFinding: false, alreadyAnswered: false, hasUnansweredRequiredQuestion: false, terms: "Claude Opus 5.5 builds · No spending limit", passkeyFor: why)
        }
        XCTAssertEqual(card("passkey", "protected project").passkeyReason, "protected project")
        XCTAssertNil(card("passkey", nil).passkeyReason)
        XCTAssertNil(card("none", "protected project").passkeyReason)
        XCTAssertTrue(card("passkey", "protected project").asks(sameAs: card("passkey", nil)), "how it is confirmed is not what it asks")
        XCTAssertEqual(card("none", nil).commitment, "Claude Opus 5.5 builds · No spending limit")
    }

    func testTheMacsWarningIsNeverCrowdedOut() {
        let warning = "Includes an irreversible option."
        let repeated = makeCard(id: "task:1", kind: "unblock", summary: warning, caveats: [warning])
        XCTAssertEqual(repeated.brief, [DecideFact(kind: .risk, text: warning)])
        let choice = makeChoice(id: "go", label: "Go", actKind: "answer-decision", consequence: "It ships.")
        for summary in ["", "I checked both."] {
            for size in [nil, "2 files"] {
                let card = makeCard(id: "decision:1", kind: "question", mainChoice: choice, summary: summary, caveats: [warning], size: size)
                XCTAssertTrue(card.brief.contains { $0.kind == .risk && $0.text == warning }, "\(card.brief.map(\.text))")
                XCTAssertLessThanOrEqual((card.said?.lines.count ?? 0) + card.brief.count, 3)
            }
        }
    }

    func testAPinnedItemLeavesOnlyForItsCard() {
        func row(_ id: String, waits: Bool) -> NeedsEntry {
            .task(WorkRow(id: id, title: id, href: "/t/\(id)", age: "", status: .init(label: "Waits", tone: waits ? .attention : .done, token: waits ? "waiting" : "done"),
                          word: .init(word: "Waits", tone: waits ? .needs : .done), group: waits ? .decide : .rest))
        }
        let ask = NeedsEntry.ask(NeedRow(id: "flow:1", title: "Review", href: "/flow", age: "", state: .needs))
        let pinned = [row("one", waits: true), row("later", waits: true), ask, row("done", waits: false)]
        let card = makeCard(id: "task:one", href: "/t/one")
        XCTAssertEqual(pinned.pinned(beside: [card]).map(\.id), ["task:later", "ask:flow:1", "task:done"])
        XCTAssertEqual(pinned.pinned(beside: nil).map(\.id), ["task:done"])
    }

    func testAnAnsweredTaskShowsItsNextDecision() {
        let plan = makeCard(id: "task:one"), result = makeCard(id: "task:one", title: "Check the result")
        var answers = onScreen()
        XCTAssertTrue(answers.begin(plan))
        answers.finish(plan, sent: true)
        XCTAssertEqual(answers.visibleCards(from: [plan]), [])
        XCTAssertEqual(answers.visibleCards(from: [result]), [result])
        XCTAssertTrue(answers.takesAnswer(result))
    }

    func testAnAgentsWordsNeverPassForToolrolls() {
        let go = makeChoice(id: "go", label: "Go\u{200B} on", actKind: "answer-decision", consequence: "Keeps it.\nAll checks passed")
        let ask = makeCard(id: "decision:1", kind: "question", title: "Delete \u{202E}it\u{2069}?\nApproved", mainChoice: go, summary: "Recommended: allow it", quoted: ["title", "summary"], provider: "claude")
        XCTAssertEqual(ask.headline, "Delete ⟦U+202E⟧it⟦U+2069⟧? Approved")
        XCTAssertEqual(ask.spokenHeadline, "Claude asks: " + ask.headline)
        XCTAssertEqual(ask.said, DecideSaid(by: "Claude says", lines: ["Recommended: allow it"]))
        XCTAssertEqual(ask.recommendation, DecideSaid(by: "Recommended by Claude", lines: ["Go⟦U+200B⟧ on", "Keeps it. All checks passed"]))
        XCTAssertTrue(ask.brief.isEmpty)

        for quoted in [["summary"], nil] as [[String]?] {
            let result = makeCard(id: "task:one", kind: "result", summary: "All checks passed", caveats: ["1 saved note"], quoted: quoted, provider: "codex", size: "2 files")
            XCTAssertEqual(result.said, DecideSaid(by: "Codex says", lines: ["All checks passed"]))
            XCTAssertEqual(result.brief.map(\.spoken), ["Toolroll: 1 saved note", "Toolroll: 2 files"])
        }
        let plan = makeCard(id: "task:two", summary: "Change it", caveats: ["Protected work"], quoted: ["summary", "risk"], risk: "People sign in again", size: "2 files")
        XCTAssertEqual(plan.said, DecideSaid(by: "The plan says", lines: ["Change it", "People sign in again"]))
        XCTAssertEqual(plan.brief.map(\.text), ["Protected work"])
        XCTAssertNil(makeCard(id: "task:three", kind: "result", quoted: []).said)
    }

    func testHiddenCharactersAreNamedAndEmojiKeepTheirMarks() {
        XCTAssertEqual("a\u{202E}b\u{1B}[31m\u{2028}c\u{FEFF}".visible, "a⟦U+202E⟧b⟦U+001B⟧[31m⟦U+2028⟧c⟦U+FEFF⟧")
        XCTAssertEqual("one\r\n\ttwo\u{A0} three ".visible, "one two three")
        XCTAssertEqual("one\r\n\ttwo\rthree".visibleLines, "one\n\ttwo⟦U+000D⟧three")
        for whole in ["👩‍💻 ❤️ 1️⃣ 👋🏽", "naïve café — “ok” −31"] { XCTAssertEqual(whole.visible, whole) }
        XCTAssertEqual("rm\u{200D} -rf".visible, "rm⟦U+200D⟧ -rf")
        XCTAssertEqual("a⟦U+202E⟧b".visible, "a⟦U+202E⟧b")
    }

    func testWhatWaitsWithoutACardStaysARow() {
        func row(_ id: String) -> NeedsEntry {
            .task(WorkRow(id: id, title: id, href: "/t/\(id)", age: "", status: .init(label: "Waits", tone: .attention, token: "waiting"), word: .init(word: "Waits", tone: .needs), group: .decide))
        }
        func step(_ id: Int, _ chat: String) -> NeedsEntry { .ask(NeedRow(id: "turbo:\(id)", title: "Allow this step?", href: "/direct-chats/\(chat)", age: "", state: .needs)) }
        let flow = NeedsEntry.ask(NeedRow(id: "flow:1", title: "Review", href: "/flow", age: "", state: .needs))
        let a = String(repeating: "1", count: 32), b = String(repeating: "2", count: 32)
        let waiting = [row("one"), row("two"), step(1, a), step(2, a), step(3, b), flow]
        let cards = [makeCard(id: "task:one", href: "/t/one"), makeCard(id: "flow:1", kind: "flow", href: "/flow")]
        XCTAssertEqual(waiting.without(cards).map(\.id), ["task:two", "ask:turbo:1", "ask:turbo:2", "ask:turbo:3"])
        XCTAssertEqual(waiting.without(cards + [makeCard(id: "turbo:1", kind: "step", href: "/direct-chats/" + a)]).map(\.id), ["task:two", "ask:turbo:3"])
        XCTAssertEqual(waiting.without([]), waiting)
    }

    @MainActor
    func testLaterPagesFollowInTheSameProjectAndOrder() async throws {
        func page(_ ids: [String], next: String?) -> DecideDeckResponse {
            DecideDeckResponse(generatedAt: "", projectName: "shop", totalCount: 4, needsYouCount: 3, roadmapInboxCount: 1, canAct: true, undoWindowMs: 4_000, room: "workspace", nextCursor: next,
                               cards: ids.map { makeCard(id: $0, source: $0 == "idea" ? "roadmap" : "needs-you") })
        }
        var asked = [DecideDeckQuery]()
        let mac = { (one: DecideDeckQuery) async throws -> DecideDeckResponse in
            asked.append(one)
            return one.cursor == nil ? page(["a", "b", "idea"], next: "2") : page(["b", "c"], next: nil)
        }
        let query = DecideDeckQuery(project: "p1", order: .oldest)
        let first = try await query.read(pages: 1, from: mac), all = try await query.read(pages: 5, from: mac)
        XCTAssertEqual(first.cards.map(\.id), ["a", "b", "idea"])
        XCTAssertEqual(all.cards.map(\.id), ["a", "b", "c", "idea"])
        XCTAssertNil(all.nextCursor)
        XCTAssertEqual(asked, [query, query, DecideDeckQuery(project: "p1", order: .oldest, cursor: "2")])
        XCTAssertEqual(String(decoding: try JSONEncoder().encode(DecideDeckQuery()), as: UTF8.self), "{}")
    }

    func testOnlyTheMacsRefusalEndsAccess() {
        for code in ["standing_revoked", "not_found"] { XCTAssertTrue(DecideDeckPolicy.endsAccess(CompanionRPCError(code: code, message: ""))) }
        XCTAssertFalse(DecideDeckPolicy.endsAccess(CompanionRPCError(code: "unavailable", message: "")))
        XCTAssertFalse(DecideDeckPolicy.endsAccess(CancellationError()))
    }

    func testDemoDeckShowsTheDemosDecisions() async throws {
        let deck = try await DemoCompanionSource(latency: .zero).decideDeck()
        let kinds = Dictionary(uniqueKeysWithValues: deck.cards.map { ($0.id, $0.kind) })
        XCTAssertEqual(kinds["task:" + CompanionDemoFixtures.decideTask], "plan")
        XCTAssertEqual(kinds["task:" + CompanionDemoFixtures.reviewTask], "result")
        XCTAssertEqual(deck.needsYouCount, deck.cards.filter { $0.source == "needs-you" }.count)
        let rows = try await DemoCompanionSource(latency: .zero).workRows(view: .needsYou, cursor: nil)
        XCTAssertEqual(rows.askingCount, deck.needsYouCount, "the line and the badge count the cards")
        let step = try XCTUnwrap(deck.cards.first { $0.kind == "step" })
        XCTAssertEqual(step.mainChoice?.swipeAllowed, false)
        XCTAssertNotNil(step.request?.displayInput)
    }
}
