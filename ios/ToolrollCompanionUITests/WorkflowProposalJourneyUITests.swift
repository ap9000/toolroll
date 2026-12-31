import XCTest

/// A drafted workflow from its card, and choosing the setup when sending. Each journey counts its taps.
@MainActor
final class WorkflowProposalJourneyUITests: JourneyCase {
    private var taps = 0

    private func control(_ name: String) -> XCUIElement {
        let element = app.descendants(matching: .any)[name].firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 20), name)
        if !element.isHittable { element.scrollIntoViewIfNeeded(in: app) }
        XCTAssertTrue(element.isHittable, name)
        return element
    }

    private func press(_ name: String) {
        let element = control(name)
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: element)
        XCTAssertEqual(XCTWaiter().wait(for: [ready], timeout: 20), .completed, name)
        element.tap()
        taps += 1
    }

    private func open(_ state: String, _ extra: [String] = []) {
        launch(["--demo", "--screen", "workflows:proposal-" + state] + extra)
        taps = 0
    }

    private func choice(_ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label)).firstMatch
    }

    func testApproveFromTheCardInOneTap() {
        open("draft")
        waitFor("Codex · Terra")
        waitFor("Stops at $10.00")
        waitFor("Crew chat, your choice · From Offline support")
        XCTAssertGreaterThanOrEqual(app.buttons["proposal.approve"].frame.height, minimumTouchTarget)
        shot("card-draft-light")
        press("proposal.approve")
        waitFor("Workflow approved.")
        XCTAssertEqual(taps, 1)
    }

    func testTurnOnCrewChatMidRunInOneTap() {
        open("chat", ["--scheme", "dark"])
        waitFor("Turn on crew chat?")
        waitFor("Nothing changes until you approve")
        waitFor("$0.40")
        XCTAssertFalse(app.buttons["proposal.edit"].exists)
        XCTAssertEqual(app.buttons["proposal.approve"].label, "Turn on")
        shot("card-chat-dark")
        press("proposal.approve")
        waitFor("Crew chat is on.")
        XCTAssertEqual(taps, 1)
    }

    /// The real Lead composer: hold Send, pick, and the sent message says it was the person's choice.
    func testHoldSendToChooseTheSetupInTwoActions() {
        launch(["--demo", "--lead-tab", "--scheme", "dark"])
        let field = app.textFields["Message"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        field.tap()
        field.typeText("Make lists work offline")
        taps = 0
        let send = app.buttons["Send"].firstMatch
        XCTAssertTrue(send.waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Send'")).count, 1, "one Send for VoiceOver")
        let place = send.frame
        send.press(forDuration: 0.8)
        taps += 1
        for choice in ["Let the Lead choose", "Crew chat", "Drafted workflow", "Both"] {
            XCTAssertTrue(self.choice(choice).waitForExistence(timeout: 10), choice)
        }
        XCTAssertTrue(choice("Let the Lead choose").isSelected)
        shot("send-menu")
        XCTAssertEqual(send.frame, place, "Send left its place")
        XCTAssertTrue(send.exists && choice("Both").frame.maxY <= place.minY, "The menu covers Send")
        choice("Both").tap()
        taps += 1
        waitFor("Drafted workflow · Crew chat · Your choice")
        XCTAssertEqual(taps, 2)
        shot("lead-your-choice")
        let approve = app.buttons["proposal.approve"].firstMatch
        XCTAssertTrue(approve.waitForExistence(timeout: 40))
        shot("lead-card")
        taps = 0
        press("proposal.approve")
        waitFor("Workflow approved.")
        XCTAssertEqual(taps, 1)
        shot("lead-card-approved")
    }

    /// Holding Send and changing your mind sends nothing, and the next plain tap sends without a setup.
    func testLeavingTheSetupMenuSendsNothing() {
        launch(["--demo", "--lead-tab"])
        let field = app.textFields["Message"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        field.tap()
        field.typeText("Make lists work offline")
        let send = app.buttons["Send"].firstMatch
        let plan = app.buttons["composer.plan"].firstMatch
        XCTAssertTrue(plan.isHittable)
        plan.tap()
        let together = choice("Workflow + crew")
        XCTAssertTrue(together.waitForExistence(timeout: 10))
        together.tap()
        XCTAssertEqual(field.value as? String, "Make lists work offline")
        shot("compact-plan")
        plan.tap()
        choice("Use default").tap()
        send.press(forDuration: 0.8)
        XCTAssertTrue(choice("Both").waitForExistence(timeout: 10))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap()
        XCTAssertTrue(choice("Both").waitForNonExistence(timeout: 10))
        XCTAssertEqual(field.value as? String, "Make lists work offline")
        send.tap()
        let sent = app.staticTexts.matching(NSPredicate(format: "label == %@", "Make lists work offline")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 10))
        XCTAssertNotEqual(field.value as? String, "Make lists work offline")
        XCTAssertFalse(element(containing: "Your choice").exists)
    }

    /// At the largest sizes the choices scroll beside Send instead of running off the screen.
    func testTheSetupMenuFitsLargeText() {
        launch(["--demo", "--lead-tab", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"])
        let field = app.textFields["Message"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        field.tap()
        field.typeText("Make lists work offline")
        let send = app.buttons["Send"].firstMatch
        let place = send.frame
        send.press(forDuration: 0.8)
        XCTAssertTrue(choice("Let the Lead choose").waitForExistence(timeout: 10))
        shot("send-menu-large")
        XCTAssertEqual(send.frame, place, "Send left its place")
        XCTAssertGreaterThanOrEqual(choice("Let the Lead choose").frame.minY, 0)
        // The menu itself, as a row can show too little of itself to be swiped.
        let menu = app.scrollViews.containing(.button, identifier: "setup.send.both").firstMatch
        for _ in 0..<4 where !choice("Both").isHittable { menu.swipeUp() }
        choice("Both").tap()
        waitFor("Your choice")
    }

    func testTheTaskShowsTheSetupAsThePersonsChoice() {
        launch(["--demo", "--screen", "task:t-live-watch"])
        waitFor("Show live output for a running build")
        waitFor("Drafted workflow · Crew chat · Your choice")
        shot("task-your-choice")
    }

    func testDefaultSetupIsFoundInSettings() {
        launch(["--demo", "--screen", "settings", "--scheme", "dark"])
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 20))
        let search = app.textFields["Search Settings"].firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 10))
        search.tap()
        search.typeText("default setup")
        let found = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Default setup"))
        XCTAssertTrue(found.firstMatch.waitForExistence(timeout: 10))
        found.firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Lead"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Default setup"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 10))
        shot("lead-settings")
        app.buttons["Default setup"].firstMatch.tap()
        waitFor("Planning")
        waitFor("Communication")
        shot("default-setup")
    }

    /// A new plan for a running job: what differs is marked in words, and its buttons need no scrolling.
    func testAChangedPlanMarksWhatDiffers() {
        open("replan", ["--scheme", "dark"])
        waitFor("Change the plan?")
        waitFor("Work already started stays. Nothing changes until you approve.")
        waitFor("Codex · Terra")
        for word in ["New", "Changed", "Removed"] { waitFor(word) }
        for name in ["proposal.approve", "proposal.edit"] {
            XCTAssertTrue(app.buttons[name].isHittable, name)
            XCTAssertLessThanOrEqual(app.buttons[name].frame.maxY, app.frame.maxY - 34, name)
        }
        XCTAssertFalse(element(containing: "Other options").exists)
        shot("card-replan-dark")
        press("proposal.details")
        waitFor("Other options")
        waitFor("Shared files")
        waitFor("Cost unknown")
        waitFor("Exact steps and limits")
        XCTAssertEqual(taps, 1)
        shot("card-details-dark")
    }

    /// Title, steps, cost, then buttons, in the order VoiceOver reads them, with Approve about twice as wide as Edit.
    func testTheCardReadsInOrder() {
        open("draft")
        waitFor("Codex · Terra")
        waitFor("Written by the Lead. It may include text from outside Toolroll.")
        let order = ["proposal.step.plan", "proposal.step.sync", "proposal.step.accept", "proposal.cost", "proposal.approve"]
        let tops = [element(containing: "Offline mode").frame.minY] + order.map { app.descendants(matching: .any)[$0].firstMatch.frame.minY }
        XCTAssertEqual(tops, tops.sorted())
        XCTAssertEqual(Set(tops).count, tops.count)
        let approve = app.buttons["proposal.approve"].frame, edit = app.buttons["proposal.edit"].frame
        XCTAssertEqual(approve.midY, edit.midY, accuracy: 1)
        XCTAssertEqual(approve.width / edit.width, 2, accuracy: 0.15)
        XCTAssertFalse(app.buttons["Send"].exists)
    }

    func testAMissingLimitAndAnOutsideSourceAreNeverFolded() {
        open("unknown")
        waitFor("No spending limit for Codex")
        waitFor("Cost unknown")
        shot("card-unknown")
        open("outside")
        waitFor("From Issue #42 on acme/lists")
        shot("card-outside")
    }

    /// Edit, the field, Save, Approve: the changed step is on the same card when it is approved.
    func testEditAStepThenApproveOnTheSameCard() {
        open("draft")
        press("proposal.edit")
        let field = control("proposal.title.plan")
        field.tap()
        taps += 1
        field.typeText(" today")
        XCTAssertTrue(app.switches["Use crew chat"].firstMatch.exists)
        shot("card-edit")
        press("proposal.save")
        waitGone("Edit steps")
        waitFor("today")
        shot("card-edited")
        XCTAssertFalse(app.staticTexts["Workflow approved."].exists)
        press("proposal.approve")
        waitFor("Workflow approved.")
        XCTAssertEqual(taps, 4)
    }

    func testNarrowAndLargeTextStayReadable() {
        open("draft@320")
        waitFor("Codex · Terra")
        shot("card-320-light")
        open("draft@320", ["--scheme", "dark"])
        waitFor("Codex · Terra")
        shot("card-320-dark")
        open("draft", ["--scheme", "dark"])
        waitFor("Codex · Terra")
        shot("card-draft-dark")
        open("draft", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"])
        waitFor("Codex · Terra")
        shot("card-large-top")
        XCTAssertGreaterThanOrEqual(control("proposal.edit").frame.minY, app.buttons["proposal.approve"].frame.maxY)
        let approve = control("proposal.approve")
        XCTAssertLessThanOrEqual(approve.frame.maxX, app.frame.maxX)
        XCTAssertGreaterThanOrEqual(approve.frame.minX, app.frame.minX)
        shot("card-large-actions")
    }

    func testEveryClosedStateSaysWhatToDoHere() {
        for (state, words) in [("refused", "Send again with Drafted workflow"), ("expired", "Ask the Lead to draft it again"),
                               ("replaced", "Replaced by a newer draft"), ("approved", "Already approved on another device"),
                               ("waiting", "Waiting for your passkey"), ("offline", "Reconnect to approve")] {
            open(state)
            waitFor(words)
            XCTAssertFalse(app.buttons["proposal.approve"].exists, state)
            XCTAssertFalse(element(containing: "your Mac").exists, state)
            shot("card-" + state)
        }
    }
}
