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
        opensPrompt: String = "none"
    ) -> DecideChoice {
        DecideChoice(
            id: id,
            label: label,
            consequence: nil,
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
        upChoice: DecideChoice? = nil
    ) -> DecideCard {
        DecideCard(
            id: id,
            kind: kind,
            source: source,
            title: title,
            summary: "Summary",
            project: "toolroll",
            repo: "/work/toolroll",
            age: "2m",
            at: "2026-12-10T16:00:00.000Z",
            href: "/t/\(id)",
            chip: "Plan",
            chipTone: "ask",
            facts: [],
            caveats: [],
            swipeAllowed: swipeAllowed,
            blockCode: blockCode,
            reason: reason,
            requiresAuth: requiresAuth,
            mainChoice: mainChoice,
            otherChoices: otherChoices,
            upChoice: upChoice,
            isPaid: false,
            hasSecurityFinding: false,
            alreadyAnswered: false,
            hasUnansweredRequiredQuestion: false
        )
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
        // 1. Destructive choice blocked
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

        // 2. Paid work blocked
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

        // 3. Closing security finding blocked
        let secRoadmap = makeCard(
            id: "roadmap:RM-SEC",
            kind: "roadmap",
            source: "roadmap",
            mainChoice: makeChoice(id: "next_up", label: "Next up", actKind: "roadmap-move"),
            otherChoices: [makeChoice(id: "archive", label: "Archive", actKind: "roadmap-archive", tone: "neutral", swipeAllowed: false, blockCode: "security-finding", reason: "Security findings can't be closed by swipe.")]
        )
        if case .blocked(_, let danger) = DecideDeckPolicy.resolveIntent(card: secRoadmap, direction: .left) {
            XCTAssertTrue(danger)
        } else {
            XCTFail("expected security finding archive to be blocked")
        }

        // 4. Already answered blocked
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

        // 5. Unanswered required question (no recommendation -> right blocked, left opens menu)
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
        if case .blocked = DecideDeckPolicy.resolveIntent(card: unanswered, direction: .right) {} else {
            XCTFail("expected unanswered question without default to be blocked")
        }
        if case .menu(let choices) = DecideDeckPolicy.resolveIntent(card: unanswered, direction: .left) {
            XCTAssertEqual(choices.count, 2)
        } else {
            XCTFail("expected multi-option left swipe to open menu")
        }

        // 6. Passkey-gated card opens passkey prompt instead of silent commit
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

    func testUndoWindowHoldsUnsentRestoresOnUndoAndExpiresAt4s() {
        let choice = makeChoice(id: "next_up", label: "Next up", actKind: "roadmap-move")
        let card1 = makeCard(id: "roadmap:RM-1", kind: "roadmap", source: "roadmap", mainChoice: choice)
        let card2 = makeCard(id: "roadmap:RM-2", kind: "roadmap", source: "roadmap", mainChoice: choice)
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)

        var hold = DecideUndoHoldState()
        XCTAssertNil(hold.enqueue(card: card1, choice: choice, idempotencyKey: "k1", now: t0))
        XCTAssertEqual(hold.visibleCards(from: [card1, card2]).map(\.id), ["roadmap:RM-2"])

        // Before 4s expires, nothing is popped for sending!
        XCTAssertNil(hold.takeExpired(now: t0.addingTimeInterval(3.5)))

        // Undo cancels and restores card1 with zero sends.
        let undone = hold.undo()
        XCTAssertEqual(undone?.card.id, "roadmap:RM-1")
        XCTAssertEqual(hold.visibleCards(from: [card1, card2]).map(\.id), ["roadmap:RM-1", "roadmap:RM-2"])

        // Re-enqueue and let 4s expire -> popped for sending!
        XCTAssertNil(hold.enqueue(card: card1, choice: choice, idempotencyKey: "k2", now: t0))
        let ready = hold.takeExpired(now: t0.addingTimeInterval(4.0))
        XCTAssertEqual(ready?.idempotencyKey, "k2")
        XCTAssertEqual(hold.visibleCards(from: [card1, card2]).map(\.id), ["roadmap:RM-2"])

        // Failure restores card to deck.
        hold.restoreAfterFailure(cardId: "roadmap:RM-1")
        XCTAssertEqual(hold.visibleCards(from: [card1, card2]).map(\.id), ["roadmap:RM-1", "roadmap:RM-2"])
    }
}
