import UIKit
import XCTest
import notify

/// The phone's journeys against a seeded Mac (scripts/companion-e2e-mac.ts, "a"): real pairing (codes compared on the
/// Mac), then login-only approvals through the paired device. Each relaunch restores the saved Mac before testing
/// acts and live cards on their real Mac paths. Ordered within a run: each step starts from the pairing test00 made
/// (run-ui-journeys.sh runs test00 first in every shard).
final class CompanionJourneyUITests: JourneyCase {
    func test00PairingAndApprovalsPolicy() throws {
        let mac = try E2EMac.named("a")
        let console = MacConsole(mac)
        let payload = try onMac { try await console.signIn(); return try await console.startPairing() }
        launch(["--pair-payload", payload])
        waitFor("Check the code on your Mac", timeout: 30)
        let pairing = try onMac { try await console.waitingPairing() }
        // The code the phone shows is the Mac's: compare, as a person does, before clicking Codes match.
        let phoneCode = element(containing: "Code:")
        XCTAssertTrue(phoneCode.waitForExistence(timeout: 10))
        let spokenCode = pairing.code.replacingOccurrences(of: "-", with: "")
        let phoneDigits = phoneCode.label.replacingOccurrences(of: "Code:", with: "").filter { $0.isLetter || $0.isNumber }
        XCTAssertEqual(phoneDigits.uppercased(), spokenCode.uppercased(), "the phone and the Mac show different codes")
        shot("01-pair-codes")
        try onMac { try await console.confirm(pairing.id) }
        selectForYou()
        XCTAssertFalse(button("Turn on approvals").exists)
        XCTAssertFalse(app.staticTexts["How often should approvals ask?"].exists)
        shot("04-paired-work")
    }

    private func finishPairing() {
        tap("Continue")
        // The Mac loads appearance after pairing. A previously paired account can already have a saved choice.
        let customize = app.staticTexts["Customize the look"]
        if customize.waitForExistence(timeout: 10) {
            tap("Skip")
            XCTAssertTrue(customize.waitForNonExistence(timeout: 10))
        }
        selectForYou()
    }

    /// Launch already paired, approvals NOT unlocked on open (so the journey decides when a passkey is asked for).
    /// `away`: the Mac can't be reached, so For you says that above what the phone kept.
    func launchLocked(_ extra: [String] = [], away: Bool = false) {
        launch(["-approvals.unlockOnOpen.v1", "<false/>"] + extra)
        selectForYou(shows: away ? "Can't reach" : "Needs you")
    }

    private func selectForYou(shows heading: String = "Needs you") {
        let tab = app.tabBars.buttons["For you"]
        XCTAssertTrue(tab.waitForExistence(timeout: 30))
        if !tab.isSelected { tab.tap() }
        waitFor(heading, timeout: 30)
    }

    func openTask(_ title: String) {
        // The same title is also on the agent above the message box, where a tap steers it.
        let row = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'work.' AND label CONTAINS[c] %@", title)).firstMatch
        if decision.waitForExistence(timeout: 10), decision.label.localizedCaseInsensitiveContains(title) { decision.tap(); return }
        // A decision further down the stack is a row in Threads.
        if !row.waitForExistence(timeout: 5) {
            app.tabBars.buttons["Threads"].tap()
            let thread = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'task:' AND label CONTAINS[c] %@", title)).firstMatch
            if scrollToExist(thread) {
                clearOfDock(thread)
                thread.tap()
                return
            }
            app.tabBars.buttons["For you"].tap()
        }
        row.scrollIntoViewIfNeeded(in: app)
        clearOfDock(row)
        XCTAssertTrue(row.exists && row.isHittable, "\(title) is still under a bar")
        row.tap()
    }

    private func tapTaskRow(_ row: XCUIElement, title: String) {
        // A row under the tab bar, the message box or the agents above it counts as hittable, but they take the tap.
        let agents = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'agent.'")).firstMatch
        let over = [app.tabBars.firstMatch, app.textFields["work.prompt"], app.textViews["work.prompt"], agents].filter(\.exists)
        let top = app.navigationBars.firstMatch.frame.maxY
        let clear = over.map(\.frame.minY).min() ?? app.frame.maxY
        for _ in 0..<4 {
            if row.frame.midY <= top { app.swipeDown(velocity: .slow) }
            else if row.frame.midY >= clear { app.swipeUp(velocity: .slow) }
            else { break }
        }
        XCTAssertTrue(row.exists && row.isHittable && row.frame.midY > top && row.frame.midY < clear, "\(title) isn't clear of the bars")
        row.tap()
    }

    func test01aThreadAlertsAcrossDevices() throws {
        let mac = try E2EMac.named("a")
        let console = MacConsole(mac)
        try onMac { try await console.signIn() }
        let questions = URL(fileURLWithPath: try XCTUnwrap(mac.world)).appendingPathComponent("toolroll/receipt-question")
        let id = "email-receipts"
        let first = "When should we send receipts?"
        let second = "What should the subject include?"
        let third = "Which date should appear on the receipt?"
        launchLocked()
        let inbox = app.tabBars.buttons["For you"]
        let threads = app.tabBars.buttons["Threads"]
        let thread = app.descendants(matching: .any)["task:" + id].firstMatch
        func card(_ question: String) -> XCUIElement {
            app.buttons.matching(NSPredicate(format: "identifier == 'decision.card' AND label CONTAINS %@", question)).firstMatch
        }

        func badge() -> Int? {
            guard let value = inbox.value as? String, value.hasSuffix(" unread") else { return nil }
            return Int(value.dropLast(" unread".count))
        }
        func wait(_ description: String, for condition: @escaping () -> Bool) {
            let check = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in condition() }, object: nil)
            XCTAssertEqual(XCTWaiter().wait(for: [check], timeout: 20), .completed, description)
        }
        wait("The paired Mac's initial For you badge") { (badge() ?? 0) > 0 }
        let baseline = try XCTUnwrap(badge())

        func expectRow(_ question: String, unread: Bool) {
            let count = baseline + (unread ? 1 : 0)
            let onInbox = inbox.isSelected
            let row = onInbox ? card(question) : thread
            wait("Email order receipts should be \(unread ? "unread" : "read") with a badge of \(count)") {
                guard row.exists, row.isHittable, badge() == count else { return false }
                if onInbox { return row.label.hasPrefix("Unread, ") == unread }
                guard row.label.contains("Email order receipts") else { return false }
                let words = (row.value as? String ?? "").components(separatedBy: ", ")
                return words.contains("Unread") == unread
            }
        }
        func ask(_ number: Int, _ question: String) throws {
            try Data(String(number).utf8).write(to: questions, options: .atomic)
            if !inbox.isSelected {
                XCTAssertTrue(scrollToExist(thread))
                thread.scrollIntoViewIfNeeded(in: app)
                if thread.frame.maxY > app.tabBars.firstMatch.frame.minY { clearOfDock(thread) }
            }
            expectRow(question, unread: true)
        }
        func backToInbox() {
            wait("The badge drops while the question is still open") {
                self.app.buttons["question.submit"].exists && badge() == baseline
            }
            let back = app.navigationBars.buttons["BackButton"].firstMatch
            XCTAssertTrue(back.label.contains("For you"))
            back.tap()
            waitFor("Needs you")
            XCTAssertTrue(inbox.isSelected)
        }
        func answer(_ question: String, _ choice: String) {
            card(question).tap()
            waitFor(question)
            XCTAssertTrue(app.buttons["question.submit"].exists)
            tap(choice)
            waitFor("has your answer")
            XCTAssertTrue(app.buttons["question.submit"].waitForNonExistence(timeout: 20))
            waitFor(question)
            threads.tap()
            XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 20))
            selectForYou()
            wait("Answering removes the task from For you without changing the badge") {
                !card(question).exists && badge() == baseline
            }
        }

        try ask(1, first)
        workflowShots("thread-unread")
        card(first).tap()
        waitFor(first)
        XCTAssertTrue(app.buttons["question.submit"].exists)
        backToInbox()
        expectRow(first, unread: false)
        workflowShots("thread-opened")
        answer(first, "After payment")

        threads.tap()
        XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 20))
        try ask(2, second)
        XCTAssertTrue(threads.isSelected)
        try onMac { try await console.openTask(id) }
        expectRow(second, unread: false)
        XCTAssertTrue(threads.isSelected)
        shot("thread-cleared-from-elsewhere")

        selectForYou()
        front(second)
        expectRow(second, unread: false)
        answer(second, "Order number")
        try ask(3, third)
        answer(third, "Payment date")
    }

    /// Unlock on write: with the setting left at its default, opening and reading ask for nothing, and a quick trip to
    /// the Home Screen and back still reads with no prompt. Approving still asks (test03, test04, test09).
    func test01bOpenAndReadWithoutAPrompt() throws {
        // No `-approvals.unlockOnOpen.v1` argument: the default is what's under test. A passkey asked on open would be
        // declined here and leave the cover up.
        launch(["--soft-passkey-decline-first"])
        selectForYou()
        XCTAssertFalse(element(containing: "Unlock to see your work.").exists, "opening asks for nothing")
        front("How should webhook retries back off?").tap()
        waitFor("How should webhook retries back off?")
        XCTAssertTrue(app.buttons["question.submit"].exists)
        shot("04b-read-without-unlock")
        XCUIDevice.shared.press(.home)
        app.activate()
        waitFor("How should webhook retries back off?", timeout: 20)
        XCTAssertFalse(element(containing: "Unlock to see your work.").exists, "coming back asks for nothing")
        shot("04c-read-after-app-switch")
        XCTAssertTrue(app.tabBars.buttons["Threads"].isSelected)
        let back = app.navigationBars.buttons["BackButton"].firstMatch
        XCTAssertTrue(back.label.contains("For you"))
        back.tap()
        XCTAssertTrue(app.navigationBars["For you"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.tabBars.buttons["For you"].isSelected)
        XCTAssertTrue(decision.wait(for: \.isHittable, toEqual: true, timeout: 10), "For you lost its place")
        XCTAssertTrue(decision.label.contains("How should webhook retries back off?"))
    }

    func test02ReversibleAnswer() throws {
        launchLocked()
        openTask("Choose the webhook retry policy")
        waitFor("How should webhook retries back off?")
        XCTAssertFalse(app.buttons["task.stages"].exists)
        XCTAssertTrue(app.buttons["question.submit"].exists)
        shot("05-question-reversible")
        tap("Fixed 5-minute retries")
        waitFor("has your answer")
        waitFor("Fixed 5-minute retries")
        waitFor("Next question")
        waitGone("How should webhook retries back off?", timeout: 20)
        XCTAssertFalse(app.buttons["question.submit"].exists)
        XCTAssertTrue(app.buttons["task.stages"].waitForExistence(timeout: 10), "the stages stay while the agent picks the answer up")
        shot("06-question-answered")
    }

    func test03IrreversibleRefusedThenAllowed() throws {
        launchLocked(["--soft-passkey-decline-first", "--soft-passkey-sheet"])
        openTask("Retire the legacy sessions table")
        waitFor("Drop the legacy sessions table?")
        let note = app.descendants(matching: .any)["question.note"].firstMatch
        XCTAssertTrue(note.waitForExistence(timeout: 10))
        note.tap()
        let draft = "Keep the export for the audit."
        note.typeText(draft)
        tap("Drop it now")
        let submit = app.buttons["question.submit"].firstMatch
        XCTAssertTrue(submit.wait(for: \.isHittable, toEqual: true, timeout: 10))
        submit.tap()
        waitFor("Confirm and send")
        shot("07-irreversible-confirm")
        tap("Cancel")
        XCTAssertTrue(submit.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertEqual(note.value as? String, draft)
        XCTAssertFalse(element(containing: "has your answer").exists)
        shot("08-irreversible-refused-canceled")
        XCTAssertTrue(element(containing: "Drop the legacy sessions table?").exists, "the question is still open")
        submit.tap()
        waitFor("Confirm and send")
        tap("Confirm and send")
        waitFor("has your answer", timeout: 30)
        XCTAssertFalse(passkeySheet.exists, "login-only policy needs no per-action passkey")
        waitFor("Drop it now")
        waitGone("Drop the legacy sessions table?", timeout: 30)
        shot("09-irreversible-allowed-after-confirm")
    }

    func test04ReleaseHold() throws {
        launchLocked()
        openTask("Migrate billing exports")
        waitFor("Release hold")
        shot("10-hold")
        tap("Release hold")
        // Lifting a hold needs approvals unlocked: the passkey is asked for, then the same request goes once more.
        waitFor("Hold released", timeout: 30)
        shot("11-hold-released")
    }

    func test05RetryWithDigestPin() throws {
        launchLocked()
        openTask("Fix the flaky refund test")
        waitFor("Retry build")
        shot("12-retry")
        tap("With note")
        let note = app.descendants(matching: .any)["Note for the next attempt"]
        XCTAssertTrue(note.waitForExistence(timeout: 10))
        note.typeText("Run the refund test with the timezone set to UTC.")
        shot("12b-retry-note")
        app.buttons["Retry"].tap()
        // The Mac refuses a retry without the build and plan it was pressed on (invalid_params): this one carries them.
        waitFor("Retrying build", timeout: 30)
        shot("13-retried")
    }

    func test06PlanAgain() throws {
        launchLocked()
        openTask("Plan the invoices v2 page")
        waitFor("Plan again")
        shot("14-plan-stopped")
        tap("Plan again")
        waitFor("Planning again", timeout: 30)
        shot("15-planning-again")
    }

    func test07SteerAndStop() throws {
        launchLocked()
        // Status lives in More now (the segmented control holds Needs you and All).
        tap("More")
        tap("Running")
        openTask("Harden webhook delivery")
        waitFor("Claude is building with Claude Sonnet")
        // The task's own live notice card opens Live output.
        let live = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Worker offline, ' OR label BEGINSWITH 'Building, '")).firstMatch
        XCTAssertTrue(live.wait(for: \.isHittable, toEqual: true, timeout: 20))
        live.tap()
        // This run's worker is offline and wrote nothing, so there's no Output to choose.
        XCTAssertTrue(app.navigationBars["Live output"].waitForExistence(timeout: 20))
        waitFor("Started at")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Streaming run'")).firstMatch.exists)
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        shot("09-paired-output")
        let field = app.textFields["Guide this agent…"].exists ? app.textFields["Guide this agent…"] : app.textViews.firstMatch
        if !field.waitForExistence(timeout: 20) { dump("07-no-steer-field") }
        field.tap()
        field.typeText("Keep backward compatibility with v1 consumers.")
        shot("15b-steer-keyboard")
        tap("Send steering note")
        waitFor("Sent to your Mac", timeout: 30)
        shot("16-steer-sent")
        tap("Stop")
        waitFor("Stop run #")
        shot("17-stop-confirm")
        tap("Stop run")
        waitFor("Stop requested for run", timeout: 30)
        shot("18-stop-requested")
    }

    // MARK: A task as a chat

    /// Has the Mac make one of the chat journeys' own tasks (`chatTasks` in scripts/companion-e2e-mac.mts).
    private func seedChat(_ name: String) throws {
        let world = try XCTUnwrap(E2EMac.named("a").world)
        let cue = URL(fileURLWithPath: world).appendingPathComponent("toolroll/task-chat")
        try Data(name.utf8).write(to: cue, options: .atomic)
        let made = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in (try? String(contentsOf: cue, encoding: .utf8)) == "\(name) ready" }, object: nil)
        XCTAssertEqual(XCTWaiter().wait(for: [made], timeout: 20), .completed, "The Mac didn't make the \(name) task")
    }

    private var chat: XCUIElement { app.descendants(matching: .any).matching(identifier: "task.chat").element }

    func test07zPictures() throws {
        try seedChat("stories")
        for look in ["light", "dark"] {
            launchLocked(["--scheme", look])
            for (name, task, title, request) in [
                ("working", "story-working", "Show refunds in the monthly export", "Show refunds in the monthly export"),
                ("question", "story-question", "Send a receipt after each refund", "Send a receipt after each refund"),
                ("plan", "story-plan", "Keep a draft order for 30 days", "Keep an unfinished order for 30 days"),
                ("result", "story-done", "Show the refund on the receipt", "Show the refund on the receipt"),
                ("unknown", "story-unknown", "Sort refunds by date", "Sort refunds by date")
            ] {
                let threads = app.tabBars.buttons["Threads"]
                if !threads.isSelected { threads.tap() }
                let search = app.searchFields.firstMatch
                XCTAssertTrue(search.wait(for: \.isHittable, toEqual: true, timeout: 20))
                search.tap()
                let clear = search.buttons["Clear text"]
                if clear.exists { clear.tap() }
                search.typeText(title)
                let thread = app.buttons["task:" + task].firstMatch
                XCTAssertTrue(thread.wait(for: \.isHittable, toEqual: true, timeout: 20), title)
                thread.tap()
                switch name {
                case "working": waitFor("Put the refund's reason in its own column")
                case "question": waitFor("Should each partial refund send its own email")
                case "plan": waitFor("Plan ready")
                case "result": waitFor("Marks the task complete without publishing.")
                default: waitFor("Sender not recorded")
                }
                shot("p-\(name)-\(look)")
                let attribution = name == "unknown" ? "Sender not recorded" : "Request, sent with your sign-in: " + request
                let requestLabel = waitFor(attribution)
                for _ in 0..<8 where !requestLabel.isHittable && requestLabel.frame.minY < app.navigationBars.firstMatch.frame.maxY {
                    let before = requestLabel.frame
                    app.swipeDown()
                    if requestLabel.frame == before { break }
                }
                XCTAssertTrue(requestLabel.isHittable)
                shot("p-\(name)-up-\(look)")
                if name == "working" {
                    app.editableField("task.chat.message").tap()
                    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
                    shot("p-working-keyboard-\(look)")
                }
                leaveTask()
            }
        }
    }

    /// Proves:
    /// 1. A plan that waits keeps its own page: the plan, its check and Approve are all there, and no chat hides them.
    /// 2. Approve signs that plan, on that page, with the passkey.
    /// 3. Once approved, the same page is the task's chat, with what was asked at its beginning.
    /// 4. Approve is gone, so it can't be pressed for a plan already decided.
    func test07bChatApprovesAPlan() throws {
        try seedChat("plan")
        launchLocked()
        openTask("Print the order number large")
        let request = waitFor("Request, sent with your sign-in: Print the order number at the top of each slip.")
        let plan = waitFor("Plan ready")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", "[0-9]+ of [0-9]+ waiting")).firstMatch.exists)
        XCTAssertLessThanOrEqual(request.frame.maxY, plan.frame.minY)
        let outcome = waitFor("The order number is the largest text")
        let limit = waitFor("No spend cap")
        let access = waitFor("Sensitive access")
        XCTAssertLessThan(plan.frame.minY, outcome.frame.minY)
        XCTAssertLessThan(outcome.frame.minY, access.frame.minY)
        XCTAssertLessThan(plan.frame.minY, limit.frame.minY)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Verification risk'")).firstMatch.exists)
        XCTAssertEqual(app.buttons["plan.Cost"].firstMatch.value as? String, "Collapsed")
        XCTAssertEqual(app.buttons["plan.Files and access"].firstMatch.value as? String, "Collapsed")
        let criteria = app.buttons["plan.Done when"].firstMatch
        XCTAssertTrue(criteria.waitForExistence(timeout: 20))
        clearOfDock(criteria)
        criteria.tap()
        waitFor("You check")
        XCTAssertEqual(criteria.value as? String, "Expanded")
        waitFor("The order number is the largest text")
        XCTAssertFalse(chat.exists, "The chat took the plan's place")
        let approve = app.buttons["task.approve"].firstMatch
        XCTAssertTrue(approve.waitForExistence(timeout: 20))
        shot("60-chat-plan")
        approve.tap()
        XCTAssertTrue(approve.waitForNonExistence(timeout: 30), "The plan is still waiting")
        XCTAssertTrue(chat.waitForExistence(timeout: 30), "The approved task isn't a chat")
        // Nothing shows above the request; VoiceOver, and touch and hold, say how it got here.
        reveal("Request, sent with your sign-in: Print the order number at the top of each slip.")
        shot("61-chat-plan-approved")
    }

    /// Proves:
    /// 1. A question the running agent asks is answered in the chat, and is said once: in its card, not also as a message.
    /// 2. Something new arriving in the chat leaves a half-written answer as it is.
    /// 3. Neither does leaving the app and coming back, which reads everything again.
    /// 4. The answer goes out as written and stands in the chat as the person's own words, under the question.
    /// 5. The card is gone, so the question can't be answered twice.
    func test07cChatAnswerDraftSurvivesARefresh() throws {
        try seedChat("question")
        launchLocked()
        openTask("Make the slip title bigger")
        let question = "Should the slip title be 60 or 64 points?"
        waitFor(question)
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", question)).count, 1, "The question is said twice")
        let field = app.editableField("question.answer")
        XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 20))
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        XCTAssertTrue(app.tabBars.buttons["Threads"].isSelected)
        shot("landing-for-you")
        let world = try XCTUnwrap(E2EMac.named("a").world)
        let file = URL(fileURLWithPath: world).appendingPathComponent("toolroll/task-alert")
        let notification = try String(contentsOf: file, encoding: .utf8)
        let receipt = app.descendants(matching: .any)["task.arrival"].firstMatch
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.look(saved) }
        func tapNotification(_ scheme: XCUIDevice.Appearance) {
            device.look(scheme)
            launch(["-approvals.unlockOnOpen.v1", "<false/>"], taskAlert: notification)
            XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 20))
            XCTAssertTrue(app.tabBars.buttons["Threads"].isSelected)
            XCTAssertFalse(app.keyboards.firstMatch.exists)
        }
        tapNotification(.light)
        XCTAssertTrue(waitFor(question).isHittable)
        XCTAssertFalse(receipt.exists)
        shot("landing-notification-open")
        field.tap()
        let words = "Use 60, and leave room for the logo."
        field.typeText(words)
        shot("62-chat-answer-draft")

        try seedChat("note")
        waitFor("The printer trims two points at the top.", timeout: 30)
        let sentNote = chat.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@",
            "The printer trims two points at the top.", "Sent with your sign-in")).firstMatch
        XCTAssertTrue(sentNote.waitForExistence(timeout: 20))
        XCTAssertEqual(field.value as? String, words, "A new message changed the draft")
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(field.waitForExistence(timeout: 30))
        XCTAssertEqual(field.value as? String, words, "Coming back changed the draft")
        shot("63-chat-answer-after-refresh")

        let submit = app.buttons["question.submit"].firstMatch
        XCTAssertTrue(submit.wait(for: \.isHittable, toEqual: true, timeout: 20))
        XCTAssertTrue(submit.isEnabled)
        if app.keyboards.firstMatch.exists {
            XCTAssertLessThanOrEqual(submit.frame.maxY, app.keyboards.firstMatch.frame.minY, "The keyboard covers Send answer")
        }
        submit.tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 30), "The question is still open")
        waitFor(words, timeout: 30)
        waitFor(question)
        // Typed here, and the server proved it: no line says it was only sent with this account's sign-in.
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", words, "Sent with your sign-in")).firstMatch.exists)
        shot("64-chat-answered")

        try seedChat("second-question")
        tapNotification(.dark)
        let followUp = "Should the logo go above the title?"
        XCTAssertTrue(receipt.wait(for: \.isHittable, toEqual: true, timeout: 20))
        XCTAssertTrue(waitFor("Already answered").isHittable)
        XCTAssertTrue(waitFor(followUp).isHittable)
        shot("landing-notification-answered")
        leaveTask()
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.wait(for: \.isHittable, toEqual: true, timeout: 20))
        search.tap()
        search.typeText("slip title")
        let row = app.buttons["task:chat-question"].firstMatch
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 20))
        shot("landing-search")
        row.tap()
        XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 20))
        XCTAssertTrue(waitFor(followUp).isHittable)
        XCTAssertFalse(receipt.exists, "A previous tap was replayed")
        shot("landing-reopen")
        field.tap()
        field.typeText("Yes, center it above the title.")
        tap("question.submit")
        XCTAssertTrue(field.waitForNonExistence(timeout: 30))
    }

    /// Proves:
    /// 1. A result with a requirement nobody showed says so in the chat's own page; plain Accept is not offered.
    /// 2. Accepting it asks why, and can't be done without a reason.
    /// 3. With one it signs that very result, and the task no longer asks for a decision.
    /// 4. What the agent said and the changed files are still in the page around the decision.
    func test07dChatAcceptsWithIncompleteEvidence() throws {
        try seedChat("evidence")
        launchLocked()
        openTask("Show the order summary")
        waitFor("The order summary shows above the total.")
        let page = app.scrollViews.containing(.any, identifier: "task.chat").firstMatch
        XCTAssertTrue(page.waitForExistence(timeout: 20))
        let title = NSPredicate(format: "label == %@", "Show the order summary")
        let bubble = chat.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Show the order summary")).firstMatch
        XCTAssertTrue(bubble.waitForExistence(timeout: 20))
        XCTAssertEqual(page.staticTexts.matching(title).count, chat.staticTexts.matching(title).count,
                       "The task title is repeated above the attributed request")
        XCTAssertFalse(app.buttons["Accept result"].exists, "Incomplete evidence is accepted without a reason")
        waitFor("summary.txt")
        let accept = app.buttons["task.complete"].firstMatch
        XCTAssertTrue(accept.waitForExistence(timeout: 20))
        XCTAssertTrue(accept.label.contains("Accept with reason"), accept.label)
        XCTAssertTrue(app.staticTexts["result.ask"].exists)
        shot("65-chat-evidence")
        accept.tap()
        waitFor("Accept with exception")
        waitFor("The summary fits on a phone")
        let sign = app.buttons["Accept with passkey"].firstMatch
        XCTAssertTrue(sign.waitForExistence(timeout: 10))
        XCTAssertFalse(sign.isEnabled, "An exception needs a reason")
        // The words above the field read the same: only the field takes them.
        let reason = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND (elementType == %d OR elementType == %d)",
            "Why is it OK to accept?", XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue)).firstMatch
        XCTAssertTrue(reason.waitForExistence(timeout: 10))
        reason.tap()
        reason.typeText("I checked it on my own phone.")
        XCTAssertTrue(sign.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        shot("66-chat-evidence-reason")
        sign.tap()
        waitGone("Accept with exception", timeout: 30)
        XCTAssertTrue(accept.waitForNonExistence(timeout: 30), "The result still waits")
        XCTAssertTrue(chat.exists)
        shot("67-chat-evidence-accepted")
    }

    /// Proves:
    /// 1. A finding that waits on the person is the page's one decision: its words are there, and Accept is not.
    /// 2. It can be closed only with a reason, and Cancel closes nothing.
    /// 3. Closing it settles that finding and nothing else: the result then asks to be accepted, and is not accepted by it.
    /// 4. The finding stays readable with its new state.
    func test07eChatSettlesAHeldFinding() throws {
        try seedChat("finding")
        launchLocked()
        openTask("Round order lines once")
        waitFor("Refunds may round twice.")
        let accept = app.buttons["task.complete"].firstMatch
        XCTAssertFalse(accept.exists, "A held finding is skipped by Accept")
        shot("68-chat-finding")
        tap("Review issue")
        waitFor("Does this need a fix?")
        let close = app.buttons["Waive issue"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 10))
        XCTAssertFalse(close.isEnabled, "A finding is closed without a reason")
        tap("Keep open")
        waitGone("Does this need a fix?")
        XCTAssertTrue(app.buttons["Review issue"].firstMatch.waitForExistence(timeout: 10), "Cancel settled the finding")
        tap("Review issue")
        let reason = app.descendants(matching: .any)["finding.reason"].firstMatch
        XCTAssertTrue(reason.waitForExistence(timeout: 10))
        reason.tap()
        reason.typeText("Refunds are rounded in one place.")
        shot("69-chat-finding-reason")
        close.tap()
        waitGone("Does this need a fix?", timeout: 30)
        XCTAssertTrue(accept.waitForExistence(timeout: 30), "The settled result doesn't ask to be accepted")
        XCTAssertTrue(accept.label.contains("Accept result"), accept.label)
        waitFor("Marks the task complete without publishing.")
        XCTAssertFalse(app.staticTexts["result.ask"].exists)
        tap("Earlier and resolved findings")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "Refunds may round twice.", "Closed")).firstMatch.waitForExistence(timeout: 10), "The settled finding can't be read")
        shot("70-chat-finding-settled")
    }

    /// Proves:
    /// 1. A message being written is still there after the task was left and opened again.
    /// 2. When its attempt ends and another starts, the words stay, say they weren't sent, and Send doesn't send them.
    /// 3. They go to the new attempt only when the person chooses it, once, and the field is empty after.
    func test07gChatKeepsAMessageForItsAttempt() throws {
        try seedChat("message")
        launchLocked()
        openTask("Align the slip barcode")
        let offline = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Worker offline'")).firstMatch
        XCTAssertTrue(offline.waitForExistence(timeout: 20))
        XCTAssertFalse(offline.label.hasPrefix("Building, "), offline.label)
        XCTAssertTrue(offline.label.contains("ago"), offline.label)
        let field = app.editableField("task.chat.message")
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        field.tap()
        let words = "Keep the barcode left of the total."
        field.typeText(words)
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        openTask("Align the slip barcode")
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        XCTAssertEqual(field.value as? String, words, "Leaving the task lost the message")

        try seedChat("attempt")
        let move = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Send to attempt #'")).firstMatch
        XCTAssertTrue(move.waitForExistence(timeout: 30), "Nothing says that another attempt started")
        XCTAssertEqual(field.value as? String, words)
        XCTAssertFalse(app.buttons["Send"].firstMatch.isEnabled, "Send would reach an attempt the writer didn't see")
        shot("74-chat-message-held")
        move.tap()
        XCTAssertTrue(move.waitForNonExistence(timeout: 30))
        waitFor(words, timeout: 30)
        XCTAssertNotEqual(field.value as? String, words, "The sent message is still in the field")
        shot("75-chat-message-sent")
    }

    /// What a chat shows now: each numbered message on screen, and where its top is.
    private func numbered(_ word: String) throws -> [Int: CGFloat] {
        let top = app.navigationBars.firstMatch.frame.maxY, bottom = app.windows.firstMatch.frame.maxY
        var found: [Int: CGFloat] = [:]
        let prefix = word + " "
        // An agent's first paragraph can be above the screen while the rest of that same message fills it.
        func measure(_ element: XCUIElementSnapshot) {
            let frame = element.frame
            let label = element.label.hasPrefix(prefix) ? element.label :
                element.children.first(where: { $0.label.hasPrefix(prefix) })?.label
            if element.identifier != "task.chat", let label, let number = Int(label.dropFirst(prefix.count).prefix(3)) {
                if frame.maxY > top, frame.minY < bottom {
                    XCTAssertNil(found.updateValue(frame.minY, forKey: number), "\(word) \(number) appears twice")
                }
                return
            }
            for child in element.children { measure(child) }
        }
        measure(try chat.snapshot())
        return found
    }

    /// Nothing that was on screen at `before` has moved since.
    private func assertStill(_ word: String, since before: [Int: CGFloat], _ why: String, file: StaticString = #filePath, line: UInt = #line) throws {
        let now = try numbered(word)
        let kept = before.keys.filter { now[$0] != nil }
        XCTAssertFalse(kept.isEmpty, "\(why): what was being read is gone (\(word) \(before.keys.sorted()) → \(now.keys.sorted()))", file: file, line: line)
        for number in kept {
            XCTAssertEqual(try XCTUnwrap(now[number]), try XCTUnwrap(before[number]), accuracy: 3, "\(why): \(word) \(number) moved", file: file, line: line)
        }
    }

    /// Scrolls up to the message with this number. Every message before it passes by once, and none moves by itself.
    private func scrollUp(_ word: String, to number: Int, swipes: Int = 60) throws {
        var last = try numbered(word)
        for _ in 0..<swipes where last[number] == nil {
            // A full-screen flick can coast past several short replies between snapshots.
            let bar = app.navigationBars.firstMatch
            let height = app.buttons["shelf.summary"].firstMatch.frame.minY - bar.frame.maxY
            XCTAssertGreaterThan(height, 0, "No chat visible above the shelf")
            let inset = height * 0.08
            let top = bar.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 1))
            let start = top.withOffset(CGVector(dx: 0, dy: inset))
            let end = top.withOffset(CGVector(dx: 0, dy: height - inset))
            start.press(forDuration: 0, thenDragTo: end, withVelocity: XCUIGestureVelocity(height * 0.52), thenHoldForDuration: 0)
            // The page rests: an earlier one may go in now. What is read then stays put.
            let rested = try numbered(word)
            let earlier = app.buttons["task.chat.earlier"].firstMatch
            if earlier.exists && !earlier.isEnabled {
                let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in !earlier.exists || earlier.isEnabled }, object: nil)
                XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 1), .completed)
            }
            try assertStill(word, since: rested, "An earlier page came in")
            let now = try numbered(word)
            let (from, to) = (try XCTUnwrap(last.keys.min()), try XCTUnwrap(now.keys.max()))
            XCTAssertGreaterThanOrEqual(to, from - 1, "Jumped from \(word) \(from) to \(to)")
            XCTAssertLessThanOrEqual(try XCTUnwrap(now.keys.min()), from, "Jumped back down from \(word) \(from)")
            last = now
        }
        XCTAssertNotNil(last[number], "\(word) \(number) never came")
    }

    private func leaveTask() { app.navigationBars.buttons["BackButton"].firstMatch.tap() }

    /// Proves:
    /// 1. A long chat opens at its newest message.
    /// 2. Scrolling up brings every earlier page by itself: no button is pressed, and the way to the first note has no gap.
    /// 3. A page that comes in above doesn't move the note being read.
    /// 4. Opened again, the chat is where it was being read.
    func test07fChatReadsEarlierPagesOnTheWayUp() throws {
        try seedChat("long")
        launchLocked()
        openTask("Sort the export columns")
        waitFor("Note 120:")
        XCTAssertEqual(try numbered("Note").keys.max(), 120)
        shot("71-chat-long-end")
        try scrollUp("Note", to: 1)
        waitFor("Sort the export columns")
        shot("72-chat-long-start")
        let left = try numbered("Note")
        leaveTask()
        openTask("Sort the export columns")
        waitFor("Note 001:")
        XCTAssertTrue(app.buttons["task.chat.earlier"].firstMatch.waitForNonExistence(timeout: 2))
        try assertStill("Note", since: left, "Opened again")
        shot("73-chat-long-again")
    }

    /// Proves, with a real build's log of 425 things and two attempts:
    /// 1. New words at the end don't move what is being read. New messages goes to them.
    /// 2. Opened again, the chat is where it was being read, with New messages if more came.
    func test07hALongBuildsChatStaysStill() throws { try longBuildsChat() }

    /// The same at the largest text size, in dark.
    func test07iALongBuildsChatStaysStillAtTheLargestText() throws {
        try longBuildsChat(["--scheme", "dark", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"], largest: true)
    }

    private func longBuildsChat(_ extra: [String] = [], largest: Bool = false) throws {
        let mark = largest ? "largest" : "usual", title = largest ? "Rewrite the import" : "Rewrite the export"
        try seedChat(largest ? "log-large" : "log")
        launchLocked(extra)
        // A single approval in All can span several screens at accessibility sizes.
        if largest {
            tap("More")
            let running = app.buttons["Running"].firstMatch
            scrollMenu(to: running)
            XCTAssertTrue(running.exists && running.isHittable, "Running isn't in reach in More")
            running.tap()
        }
        openTask(title)
        waitFor("Part 140:")
        if !largest {
            // The full step label survives in VoiceOver even if the visible line clips it.
            let words = "Read 2 files, searched once, edited 1 file"
            let steps = chat.buttons.matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
            func summary(in row: XCUIElementSnapshot) -> XCUIElementSnapshot? {
                if row.elementType == .staticText, row.label == words { return row }
                for child in row.children {
                    if let text = summary(in: child) { return text }
                }
                return nil
            }
            let line = try XCTUnwrap(summary(in: steps.snapshot()))
            let font = UIFont.preferredFont(forTextStyle: .subheadline)
            let size = (words as NSString).size(withAttributes: [.font: font])
            XCTAssertTrue(line.frame.width.rounded(.up) >= size.width.rounded(.down) || line.frame.height >= size.height * 2,
                          "A long step summary needs room to wrap")
            XCTAssertEqual(steps.value as? String, "Collapsed")
            steps.tap()
            let expanded = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Expanded"), object: steps)
            XCTAssertEqual(XCTWaiter().wait(for: [expanded], timeout: 5), .completed, "Step fold-out did not expand")
            shot("76-chat-log-steps-expanded-\(mark)")
            steps.tap()
            let collapsed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Collapsed"), object: steps)
            XCTAssertEqual(XCTWaiter().wait(for: [collapsed], timeout: 5), .completed, "Step fold-out did not collapse")
        }
        shot("76-chat-log-end-\(mark)")
        // Some way up, in the middle of a page.
        try scrollUp("Part", to: largest ? 137 : 128)
        let reading = try numbered("Part")
        try seedChat("log-more")
        let fresh = app.buttons["New messages"].firstMatch
        XCTAssertTrue(fresh.waitForExistence(timeout: 30), "Nothing says that new words came")
        waitFor("Part 143:", timeout: 5)
        try assertStill("Part", since: reading, "New words came")
        shot("77-chat-log-new-words-\(mark)")

        leaveTask()
        try seedChat("log-more")
        openTask(title)
        XCTAssertTrue(fresh.waitForExistence(timeout: 30), "Nothing says that new words came while the task was left")
        try assertStill("Part", since: reading, "Opened again")
        shot("78-chat-log-again-\(mark)")
        fresh.tap()
        waitFor("Part 146:", timeout: 30)
        XCTAssertTrue(fresh.waitForNonExistence(timeout: 10))
        XCTAssertEqual(try numbered("Part").keys.max(), 146)
        shot("79-chat-log-newest-\(mark)")

        // Writing, with the keyboard open, while more comes.
        let field = app.editableField("task.chat.message")
        field.tap()
        field.typeText("Keep the dates.")
        try seedChat("log-more")
        waitFor("Part 149:", timeout: 30)
        XCTAssertEqual(field.value as? String, "Keep the dates.")
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        let last = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Part 149:'")).firstMatch
        XCTAssertTrue(last.wait(for: \.isHittable, toEqual: true, timeout: 10), "The newest words are behind the message box")
        shot("80-chat-log-keyboard-\(mark)")

    }

    /// Proves, with a build's log of two attempts:
    /// 1. The way up to the first words has no gap, no repeat and no jump, whatever each message's height.
    /// 2. Opened again, the chat is still at its beginning.
    func test07kABuildsChatReadsBackToItsFirstWords() throws {
        let title = "Rewrite the report"
        try seedChat("log-start")
        launchLocked()
        openTask(title)
        waitFor("Part 048:")
        try scrollUp("Part", to: 1)
        shot("81-chat-log-start")
        let reading = try numbered("Part")
        leaveTask()
        openTask(title)
        waitFor("Part 001:")
        XCTAssertTrue(app.buttons["task.chat.earlier"].firstMatch.waitForNonExistence(timeout: 2))
        try assertStill("Part", since: reading, "Opened again at the beginning")
    }

    /// Proves:
    /// 1. When the Mac goes away the chat stays where it was being read, and nothing can be sent.
    /// 2. When it is back, what came meanwhile is there, and what is being read still hasn't moved.
    /// 3. Opened from nothing with the Mac away, the chat shows what this iPhone kept, with nothing to send or decide.
    /// 4. Once the Mac answers, the chat goes on from there.
    func test07jChatOutlivesTheConnection() throws {
        let title = "Rewrite the archive"
        try seedChat("log-away")
        launchLocked()
        openTask(title)
        waitFor("Part 140:")
        try scrollUp("Part", to: 130)
        let field = app.editableField("task.chat.message")
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        let reading = try numbered("Part")
        try seedChat("away")
        let gone = element(containing: "last updated")
        XCTAssertTrue(gone.waitForExistence(timeout: 60), "Nothing says that the Mac can't be reached")
        XCTAssertTrue(element(containing: "May be out of date").exists)
        try assertStill("Part", since: reading, "The Mac went away")
        XCTAssertFalse(app.buttons["Send"].firstMatch.isEnabled, "Send is on without the Mac")
        shot("82-chat-away")
        try seedChat("log-more")
        try seedChat("back")
        XCTAssertTrue(gone.waitForNonExistence(timeout: 60), "The Mac is back, and the page doesn't know")
        let fresh = app.buttons["New messages"].firstMatch
        XCTAssertTrue(fresh.waitForExistence(timeout: 60))
        try assertStill("Part", since: reading, "The Mac came back")
        fresh.tap()
        waitFor("Part 143:", timeout: 30)
        shot("83-chat-back")

        try seedChat("away")
        launchLocked(away: true)
        // For you hides its filters offline. Threads still lists the saved tasks.
        app.tabBars.buttons["Threads"].tap()
        XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 20))
        let saved = app.buttons["task:chat-log-away"].firstMatch
        XCTAssertTrue(scrollToExist(saved), "\(title) isn't in the saved threads")
        XCTAssertTrue(saved.label.contains(title), saved.label)
        tapTaskRow(saved, title: title)
        waitFor("Part 143:", timeout: 30)
        XCTAssertFalse(field.exists, "A message can be written to an attempt the Mac hasn't named")
        XCTAssertFalse(app.buttons["task.approve"].exists || app.buttons["task.complete"].exists)
        shot("84-chat-kept-copy")
        try seedChat("back")
        XCTAssertTrue(field.waitForExistence(timeout: 90), "The chat didn't go on once the Mac was back")
        waitFor("Part 143:")
        shot("85-chat-kept-copy-live")
    }

    func openLeadTab() {
        let tab = app.tabBars.buttons["Lead"]
        if tab.waitForExistence(timeout: 20) { tab.tap() } else { tap("Lead") }
        XCTAssertTrue(app.descendants(matching: .any)["Message"].firstMatch.waitForExistence(timeout: 20), "the Lead composer never appeared")
    }

    /// Lead cards still waiting on the person (ChatCardView's state, by identifier: its words follow the web's).
    func waitingCards() -> Int { app.descendants(matching: .any).matching(identifier: "chat.card.waiting").count }

    func waitForWaitingCards(_ n: Int, timeout: TimeInterval = 30, file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline, waitingCards() != n { RunLoop.current.run(until: Date().addingTimeInterval(0.5)) }
        if waitingCards() != n { dump("cards-\(n)"); XCTFail("expected \(n) cards waiting, see \(waitingCards())", file: file, line: line) }
    }

    func test08LeadCardsConfirmDismissStop() throws {
        launchLocked()
        openLeadTab()
        reveal("A few things are ready for you", timeout: 30)
        waitForWaitingCards(5)
        shot("19-lead-cards")
        // A tap card: this iPhone's own tap, through the Mac's shared door.
        tap("Put away task: Tidy the footer links")
        waitForWaitingCards(4)
        shot("20-card-confirmed")
        // Dismiss, from the card's More menu.
        tap("More: New task")
        tap("Dismiss")
        waitForWaitingCards(3)
        shot("21-card-dismissed")
        // Stop takes one tap: the card has already said what happens.
        waitFor("Stops when the agent confirms")
        shot("22-stop-card")
        tap("Stop task: Speed up CSV exports")
        waitForWaitingCards(2)
        shot("23-stop-card-done")
    }

    /// Tasks the lead points at are one list whose rows open on this phone; the link is in the row's menu.
    func test08bLeadShortcutsOpenHere() throws {
        launchLocked()
        openLeadTab()
        reveal("Two builds need a look", timeout: 30)
        let result = button("Open result: Show totals in the payouts list")
        XCTAssertTrue(result.waitForExistence(timeout: 10))
        XCTAssertTrue(button("Open task: Rotate the payment API keys").exists)
        XCTAssertFalse(app.buttons["Open on Mac"].exists)
        app.swipeDown()
        shot("23b-lead-shortcuts")
        tap("More: Show totals in the payouts list")
        XCTAssertTrue(button("Copy link").waitForExistence(timeout: 5))
        shot("23c-lead-shortcut-menu")
        tap("Copy link")
        tap("Open result: Show totals in the payouts list")
        waitFor("Checks failed")
        shot("23d-lead-shortcut-opened")
    }

    func test09ApproveCardWithPasskey() throws {
        launchLocked()
        openLeadTab()
        reveal("Approve: Improve the payouts empty state", timeout: 30)
        tap("Approve: Improve the payouts empty state")
        // The Mac's own wording and bound facts, beside the lead's card, before confirming.
        waitFor("Your Mac would do exactly this", timeout: 30)
        shot("24-approve-card-terms")
        dump("24-approve-card-terms")
        // The sheet's own button (the card's reads "Approve: …").
        app.buttons.matching(NSPredicate(format: "label == %@", "Approve")).firstMatch.tap()
        waitGone("Your Mac would do exactly this", timeout: 30)
        waitGone("Approve: Improve the payouts empty state", timeout: 30)
        shot("25-approve-card-done")
    }

    /// A workflow card waiting on this person (the Mac's seed 11): Needs you lists it like a task, its sheet shows the
    /// draft, and Approve confirms exactly that card on the paired phone (flow.card.read → approval.challenge verb flow →
    /// flow.card.decide); the Mac moves it on and Needs you no longer lists it.
    func test09bWorkflowDecisionWithPasskey() throws {
        launchLocked()
        let row = front("Refund for order 42?")
        shot("24b-workflow-row")
        row.tap()
        waitFor("Hi Priya", timeout: 30)
        shot("24c-workflow-sheet")
        dump("24c-workflow-sheet")
        tap("flow.approve")
        // Decided: the sheet shows Approved for a moment and closes (a refusal keeps it open with the reason).
        waitGone("Hi Priya", timeout: 30)
        shot("24d-workflow-approved")
        waitGone("Refund for order 42?", timeout: 30)
        shot("24e-workflow-gone")
    }

    func test10ResumeCardWithPasskey() throws {
        launchLocked()
        openLeadTab()
        reveal("Resume: Rotate the payment API keys", timeout: 30)
        tap("Resume: Rotate the payment API keys")
        waitFor("Your Mac would do exactly this", timeout: 30)
        shot("26-resume-card-terms")
        dump("26-resume-card-terms")
        // The sheet's own button (the card's reads "Resume: …").
        app.buttons.matching(NSPredicate(format: "label == %@", "Resume")).firstMatch.tap()
        waitGone("Your Mac would do exactly this", timeout: 30)
        waitGone("Resume: Rotate the payment API keys", timeout: 30)
        shot("27-resume-card-done")
    }

    func test11MessageFromThePhoneGetsACard() throws {
        launchLocked()
        openLeadTab()
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        composer.tap()
        composer.typeText("Pause the footer task until I review the copy.")
        tap("Send")
        // The message waits in the queue, the scripted lead answers with a pause card, and the phone can confirm it.
        reveal("I've prepared a pause", timeout: 60)
        dump("28-lead-reply-card")
        // The newest card's own button (its label is "<action>: <card>"; Dismiss and More aside).
        let pause = NSPredicate(format: "label CONTAINS %@ AND NOT (label BEGINSWITH %@) AND NOT (label BEGINSWITH %@)", ": ", "Dismiss", "More")
        let confirm = app.buttons.matching(pause).allElementsBoundByIndex.last ?? app.buttons.matching(pause).firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 10))
        confirm.scrollIntoViewIfNeeded(in: app)
        shot("28-lead-reply-card")
        let before = waitingCards()
        confirm.tap()
        waitForWaitingCards(before - 1)
        shot("29-lead-reply-card-confirmed")
    }

    /// A slow reply shows its steps, its words and the next message on the same screen, through a dropped connection and a trip out of the app.
    func test11cSlowReplyUpdatesWithoutLeavingTheScreen() throws {
        launchLocked()
        openLeadTab()
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        composer.tap()
        composer.typeText("Take your time and check the footer.")
        tap("Send")
        let label = { (text: String) in self.app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch }
        XCTAssertTrue(label("is replying").waitForExistence(timeout: 5))
        shot("40-slow-thinking")
        let read = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Read a project")).firstMatch
        XCTAssertTrue(read.waitForExistence(timeout: 25), "two reads of one project are one project, on one line")
        shot("41-slow-steps")
        XCTAssertTrue(label("“Tidy the footer links”").waitForExistence(timeout: 15), "the step names its task")
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "lead.live").count, 1, "one live row while it works")
        XCTAssertTrue(label("Take your time and check the footer.").exists)
        shot("42-slow-task")
        // Leave the app in the middle of the reply and come back.
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 3)
        app.activate()
        // Part of the sentence, seen before its end exists: the finished reply alone can't pass this.
        let partial = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ AND NOT (label CONTAINS %@)", "Every link", "your review.")).firstMatch
        XCTAssertTrue(partial.waitForExistence(timeout: 15), "words arrive while the reply is written")
        XCTAssertFalse(label("ready for your review.").exists, "the reply is still being written")
        shot("43-slow-words")
        XCTAssertTrue(label("ready for your review.").waitForExistence(timeout: 15))
        shot("44-slow-finished")
        XCTAssertTrue(label("Another device added this while you watched.").waitForExistence(timeout: 20), "an idle conversation still updates")
        shot("45-slow-later-message")
    }

    /// The Lead's question arrives while the app is away: its card is there on return, and one tap answers it.
    func test11fLeadQuestionIsAnsweredHere() throws {
        launchLocked()
        openLeadTab()
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        composer.tap()
        composer.typeText("Ask me how the footer should look.")
        tap("Send")
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 8)
        app.activate()
        waitFor("How should the footer links be laid out?", timeout: 30)
        shot("46-lead-question")
        let choice = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Two columns")).firstMatch
        XCTAssertTrue(choice.waitForExistence(timeout: 5) && choice.isHittable, "the first answer is on screen")
        choice.tap()
        waitFor("Two columns it is.", timeout: 30)
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "One long row")).firstMatch.exists, "an answered question has no buttons")
        shot("47-lead-question-answered")
    }

    /// New Conversation keeps the earlier one: it moves to Earlier in the title menu at once, opens read only with its
    /// words (titled by its first message), and Back returns to the fresh conversation (runs after test11).
    func test11bNewConversationKeepsTheEarlierOne() throws {
        launchLocked()
        openLeadTab()
        openTitleMenu(expect: "New Conversation")
        shot("29d-lead-title-menu")
        tap("New Conversation")
        waitGone("I've prepared a pause")
        openTitleMenu(expect: "New Conversation")
        shot("29e-lead-title-menu-earlier")
        tap("What should I look at first?")
        waitFor("Back to Current Conversation")
        reveal("What should I look at first?", timeout: 20)
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertFalse(composer.exists, "an earlier conversation has no composer")
        shot("29f-lead-earlier-conversation")
        tap("Back to Current Conversation")
        waitGone("Back to Current Conversation")
        XCTAssertTrue(composer.waitForExistence(timeout: 20), "the current conversation takes messages again")
    }

    /// `at`: how far down the screen the sheet's background shows in the left margin. A half-height sheet starts lower.
    private func workflowShots(_ name: String, at: CGFloat = 1 / 3) {
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.look(saved) }
        for appearance in [XCUIDevice.Appearance.light, .dark] {
            device.look(appearance)
            // The device setting changes before the sheet finishes its crossfade.
            // Read the grouped background in the list margin, above the keyboard.
            let deadline = ContinuousClock.now + .seconds(5)
            let dark = appearance == .dark
            var previous: UInt8?
            repeat {
                guard let image = app.screenshot().image.cgImage,
                      let margin = image.cropping(to: CGRect(x: image.width / 50, y: Int(CGFloat(image.height) * at), width: 4, height: 4)),
                      let sample = CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 1,
                                             space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
                      let pixel = sample.data else { XCTFail("Couldn’t read the sheet background"); return }
                sample.draw(margin, in: CGRect(x: 0, y: 0, width: 1, height: 1))
                let brightness = pixel.load(as: UInt8.self)
                if brightness == previous && (dark ? brightness < 40 : brightness > 230) { break }
                previous = brightness
            } while ContinuousClock.now < deadline
            guard ContinuousClock.now < deadline else { XCTFail("Workflow appearance didn’t settle: asked for \(dark ? "dark" : "light"), the device is \(device.appearance == .dark ? "dark" : "light")"); return }
            shot(name + (dark ? "-dark" : "-light"))
        }
    }

    func test11fCancelLeadModelChange() throws {
        launch(["-approvals.unlockOnOpen.v1", "<false/>", "-approvals.alwaysAsk.v1", "<true/>", "--soft-passkey-decline-first", "--soft-passkey-sheet"])
        let lead = app.tabBars.buttons["Lead"]
        var taps = CountedTaps(app: app)
        if !lead.isSelected { taps.tap(lead) }
        let start = taps.count
        let menu = app.descendants(matching: .any)["lead.model"].firstMatch
        XCTAssertTrue(menu.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        let before = try XCTUnwrap(menu.value as? String)
        XCTAssertFalse(before.contains("Opus") && before.contains("High"))
        taps.tap(menu)
        let target = before.contains("Opus") ? "claude-sonnet-5-6" : "claude-opus-5-6"
        taps.tap(app.buttons["lead.pick.claude-subscription." + target].firstMatch)
        XCTAssertEqual(taps.count - start, 2)
        let cancel = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Cancel"]
        taps.tap(cancel)
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 10))
        XCTAssertTrue(menu.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertEqual(menu.value as? String, before)
        taps.checkScreen()
        XCTAssertEqual(taps.count - start, 3)
    }

    func test11fLandCheckedOutResult() throws {
        launchLocked()
        app.tabBars.buttons["Threads"].tap()
        openSettledThread("Include tax on order receipts")
        var taps = CountedTaps(app: app)
        taps.tap(app.buttons["Land it"].firstMatch)
        waitFor("checked out and clean")
        taps.tap(app.buttons["finish.confirm"].firstMatch)
        waitFor("Landed on main")
        taps.checkScreen()
        XCTAssertLessThanOrEqual(taps.count, 3)
        let mac = try E2EMac.named("a")
        let file = URL(fileURLWithPath: try XCTUnwrap(mac.world)).appendingPathComponent("toolroll/app/src/receipt.txt")
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "Tax included\n")
    }

    func test11gStartWorkflowInThreeTaps() {
        launchLocked()
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        var taps = CountedTaps(app: app)
        taps.tap(app.buttons["home.workflow"].firstMatch)
        let title = "Add a printable order summary"
        let field = app.editableField("work.prompt")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        taps.typeTitle(title, in: field)
        taps.tap(app.buttons["workflow.pick.new-feature"].firstMatch)
        taps.tap(app.buttons["home.send"].firstMatch)
        let started = app.buttons["home.receipt"].firstMatch
        XCTAssertTrue(started.waitForExistence(timeout: 20), "Nothing says that the workflow started")
        taps.checkScreen()
        XCTAssertLessThanOrEqual(taps.count, 3)
        XCTAssertNotEqual(field.value as? String, title, "The sent words can be sent again")
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "Sending left the keyboard open")
        // Workflow is still chosen and nothing is written. Only a tap on it opens the keyboard, not coming back.
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(started.wait(for: \.isHittable, toEqual: true, timeout: 20))
        XCTAssertTrue(app.buttons["home.workflow"].firstMatch.isSelected)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "Coming back opened the keyboard")
        // The journeys after this one write to the Lead.
        app.buttons["home.lead"].firstMatch.tap()
        started.tap()
        waitFor(title)
    }

    func test11gSendingTwiceStartsOneTask() {
        launchLocked()
        let title = "Sort the packing slips by aisle"
        app.buttons["home.task"].firstMatch.tap()
        let field = app.editableField("work.prompt")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        field.typeText(title)
        let send = app.buttons["home.send"].firstMatch
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        send.tap(withNumberOfTaps: 2, numberOfTouches: 1)
        XCTAssertTrue(app.buttons["home.receipt"].firstMatch.waitForExistence(timeout: 20))
        XCTAssertNotEqual(field.value as? String, title, "The sent words can be sent again")
        app.buttons["home.lead"].firstMatch.tap()
        tap("All")
        let made = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'work.task.' AND label CONTAINS %@", title))
        for _ in 0..<8 where !made.firstMatch.exists { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(made.firstMatch.waitForExistence(timeout: 10), "The sent task isn't in the list")
        var tasks = Set(made.allElementsBoundByIndex.map(\.identifier))
        app.swipeUp(velocity: .slow)
        tasks.formUnion(made.allElementsBoundByIndex.map(\.identifier))
        XCTAssertEqual(tasks.count, 1, "Two taps on Send started \(tasks)")
        shot("home-sent-once")
    }

    func test11gWorkflowPicker() throws {
        launchLocked()
        let prompt = app.editableField("work.prompt")
        XCTAssertTrue(prompt.waitForExistence(timeout: 20))
        prompt.tap()
        prompt.typeText("Check the return address")
        tap("More")
        tap("workflow.open")
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Customer replies")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        workflowShots("workflow-picker")
        let search = app.searchFields.firstMatch
        if !search.exists { app.swipeDown() }
        XCTAssertTrue(search.waitForExistence(timeout: 10))
        search.tap()
        search.typeText("No matching example")
        waitFor("No matching workflows.")
        search.buttons.firstMatch.tap()
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        tap("workflow.start")
        let answer = app.descendants(matching: .any)["workflow.answer.0"].firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 20))
        tap("workflow.review")
        waitFor("Answer this question.")
        workflowShots("workflow-error")
        answer.tap()
        answer.typeText("Review order 52")
        tap("workflow.review")
        waitFor("Your request")
        waitFor("Review order 52")
        workflowShots("workflow-start")
        tap("workflow.confirm")
        waitFor("Workflow started.")
        tap("Done")
        XCTAssertEqual(prompt.value as? String, "Check the return address")
        openLeadTab()
        tap("workflow.open")
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        tap("Done")
    }

    func test11hWorkflowDraftsWithPasskey() throws {
        launchLocked()
        openLeadTab()
        for (prompt, terms, outcome) in [("Draft a returns workflow", "Check the receipt", "Workflow created."),
                                         ("Start a returns review", "Review order 83", "Workflow started.")] {
            let field = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
            field.tap()
            field.typeText(prompt)
            tap("Send")
            let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'lead.workflow.'")).firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 30))
            card.tap()
            waitFor(terms)
            workflowShots("workflow-" + terms)
            tap("workflow.confirm")
            waitFor(outcome, timeout: 30)
            tap("Done")
            XCTAssertTrue(card.waitForNonExistence(timeout: 20))
        }
    }

    private func openWorkflow(_ name: String) {
        tap("workflow.open")
        pickWorkflow(name)
    }

    private func pickWorkflow(_ name: String) {
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        // Leaving the steps goes back to what the workflow is for, with its steps still open.
        if !app.buttons["workflow.steps"].exists {
            XCTAssertTrue(row.waitForExistence(timeout: 20))
            row.tap()
            let steps = app.buttons["workflow.steps"]
            if !steps.waitForExistence(timeout: 5) || !steps.isHittable { steps.scrollIntoViewIfNeeded(in: app) }
            clearOfDock(steps)
            steps.tap()
        }
        editSteps()
    }

    /// Below the last step, which many steps put past the end of the screen.
    private func editSteps() {
        let edit = app.buttons["workflow.editSteps"]
        if !edit.waitForExistence(timeout: 3) || !edit.isHittable { edit.scrollIntoViewIfNeeded(in: app) }
        clearOfDock(edit)
        edit.tap()
        XCTAssertTrue(button("workflow.save").waitForExistence(timeout: 20))
    }

    private func workflowField(_ path: String) -> XCUIElement {
        let field = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == %@ AND (elementType == %d OR elementType == %d)", path,
            XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue
        )).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        return field
    }

    /// Pages lie on top of each other here, each with a Done of its own.
    private func tapDoneInFront() {
        let front = { [self] in app.buttons.matching(NSPredicate(format: "label == 'Done'")).allElementsBoundByIndex.last { $0.isHittable } }
        let found = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in front() != nil }, object: nil)
        XCTAssertEqual(XCTWaiter().wait(for: [found], timeout: 10), .completed)
        front()?.tap()
    }

    private func backToSteps() {
        // The steps open over the workflow's own page, so more than one bar is there. Only the steps have a way back.
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(button("workflow.save").waitForExistence(timeout: 10))
    }

    /// The block's picture. Its middle can be a blue word, which opens that word's own setting.
    private func block(_ id: String) -> XCUICoordinate {
        let block = button("workflow.step." + id)
        XCTAssertTrue(block.waitForExistence(timeout: 20))
        if !block.isHittable { block.scrollIntoViewIfNeeded(in: app) }
        return block.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 1)).withOffset(CGVector(dx: 28, dy: -28))
    }

    private func blockOrder() -> [String] {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'workflow.step.'")).allElementsBoundByIndex
            .map { ($0.identifier, $0.frame.minY) }.sorted { $0.1 < $1.1 }.map { String($0.0.dropFirst("workflow.step.".count)) }
    }

    private func openIntent(_ name: String) {
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        row.tap()
        XCTAssertTrue(app.staticTexts["workflow.brief"].waitForExistence(timeout: 20), "a saved workflow opens on what it is for")
    }

    /// The review names the change before its button is pressed.
    private func sign(_ words: String) {
        waitFor(words)
        tap("workflow.signing.confirm")
        XCTAssertTrue(app.buttons["workflow.signing.confirm"].waitForNonExistence(timeout: 20))
    }

    private func brief(says words: String) {
        let brief = app.staticTexts["workflow.brief"]
        let said = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", words), object: brief)
        XCTAssertEqual(XCTWaiter().wait(for: [said], timeout: 20), .completed, "the summary says “\(brief.label)”, not “\(words)”")
    }

    /// What a workflow is for comes first. An option flips on a tap, a schedule takes Face ID, and the steps are last.
    func test11lWorkflowIntent() throws {
        launchLocked()
        openLeadTab()
        tap("workflow.open")
        openIntent("Weekly upkeep")
        brief(says: "When you start it")
        let options = app.buttons["workflow.options"]
        XCTAssertEqual(options.value as? String, "Expanded")
        for option in ["security", "cli-versions"] {
            let flip = app.switches["workflow.option." + option]
            XCTAssertTrue(flip.waitForExistence(timeout: 10))
            flip.switches.firstMatch.tap()
        }
        brief(says: "Security audit and CLI versions on")
        workflowShots("workflow-intent-options")
        options.tap()
        XCTAssertTrue(app.switches["workflow.option.security"].waitForNonExistence(timeout: 10))
        XCTAssertEqual(options.value as? String, "Collapsed, 2 active · Security audit, CLI versions")
        workflowShots("workflow-intent-compact")
        tap("workflow.when")
        shot("workflow-intent-when-menu")
        tap("Every Monday at 9:00")
        // Nothing is saved until the review of exactly this is on screen and confirmed. Cancel leaves it as it was.
        waitFor("When you start it → Every Monday at 9:00")
        workflowShots("workflow-intent-review", at: 0.7)
        tap("workflow.signing.cancel")
        XCTAssertEqual(app.buttons["workflow.when"].value as? String, "When you start it")
        tap("workflow.when")
        tap("Every Monday at 9:00")
        sign("When you start it → Every Monday at 9:00")
        brief(says: "Every Monday at 9:00")
        XCTAssertEqual(app.buttons["workflow.when"].value as? String, "Every Monday at 9:00")
        tap("workflow.approval")
        tap("Auto-merge when green")
        sign("Pull requests merge once a person approved them")
        brief(says: "It merges once")
        tap("workflow.approval")
        tap("Open PR & wait")
        brief(says: "It waits for you to merge")
        tap("workflow.steps")
        XCTAssertTrue(app.buttons["workflow.intent.step.update"].waitForExistence(timeout: 10))
        workflowShots("workflow-intent-steps")
        app.swipeUp()
        app.buttons["workflow.intent.step.update"].tap()
        XCTAssertTrue(workflowField("workflow.field.instructions").exists)
        backToSteps()
        tapDoneInFront()
        // What was saved is what opens again.
        tapDoneInFront()
        openIntent("Weekly upkeep")
        brief(says: "Every Monday at 9:00")
        XCTAssertEqual(app.buttons["workflow.options"].value as? String, "Collapsed, 2 active · Security audit, CLI versions")
        tapDoneInFront()
        // One whose settings stay on the Mac still says what it does and can be paused.
        openIntent("Morning desk")
        tap("workflow.steps")
        waitFor("Run a script")
        XCTAssertTrue(app.descendants(matching: .any)["workflow.readOnly"].firstMatch.exists)
        XCTAssertFalse(app.buttons["workflow.editSteps"].exists)
        XCTAssertTrue(app.buttons["Copy workflow link"].firstMatch.exists)
        XCTAssertFalse(element(containing: "DESK_TOKEN").exists)
        workflowShots("workflow-intent-mac")
        tap("workflow.when")
        waitFor("Change this on your Mac.")
        shot("workflow-intent-mac-menu")
        tap("When you start it")
        brief(says: "When you start it")
    }

    /// What is asked for in plain words is shown before it is saved. Its review is signed, or it waits for the Mac.
    func test11nAskForAWorkflowChange() throws {
        launchLocked()
        openLeadTab()
        tap("workflow.open")
        openIntent("Weekly upkeep")
        let options = app.buttons["workflow.options"]
        if options.value as? String == "Expanded" { options.tap() }
        adjust("Let me choose if it updates the docs too")
        waitFor("Proposed change")
        waitFor("Also bring the docs up to date with what changed.")
        XCTAssertFalse(app.switches["workflow.option.update-docs"].exists)
        workflowShots("workflow-ask-proposed", at: 0.2)
        workflowField("workflow.adjust").tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        workflowShots("workflow-ask-keyboard")
        // Nobody acted on it yet: leaving asks first.
        tapDoneInFront()
        let leaving = app.alerts["Discard your request?"]
        XCTAssertTrue(leaving.waitForExistence(timeout: 10))
        leaving.buttons["Keep editing"].tap()
        waitFor("Proposed change")
        tap("workflow.adjust.apply")
        // The Mac's own review of exactly that, then Face ID.
        waitFor("Option added")
        workflowShots("workflow-ask-review", at: 0.7)
        tap("workflow.signing.cancel")
        waitFor("Proposed change")
        tap("workflow.adjust.apply")
        sign("Update docs")
        let option = app.switches["workflow.option.update-docs"]
        XCTAssertTrue(option.waitForExistence(timeout: 20), "Options opens by itself with the new one in it")
        shot("workflow-ask-added")
        XCTAssertTrue(option.isHittable, "and in sight")
        XCTAssertTrue(options.value as? String == "Expanded")
        XCTAssertTrue(app.otherElements["workflow.adjust.card"].waitForNonExistence(timeout: 10))
        app.swipeDown()
        brief(says: "Update docs on")
        tapDoneInFront()

        // One whose settings stay on the Mac is asked in the same place. Nothing here can apply it.
        openIntent("Morning desk")
        adjust("Let it use the night token")
        waitFor("Review this on your Mac")
        // The one the person named, by the name they gave.
        waitFor("Can use a secret saved on your Mac: NIGHT_TOKEN")
        workflowShots("workflow-ask-mac", at: 0.2)
        tap("workflow.adjust.apply")
        waitFor("Sent to your Mac")
        workflowShots("workflow-ask-sent", at: 0.2)
        tapDoneInFront()
        tapDoneInFront()
        waitFor("You asked on your iPhone to change the “Morning desk” workflow.")
        waitFor("Review this on your Mac.")
    }

    private func adjust(_ words: String) {
        let bar = workflowField("workflow.adjust")
        bar.tap()
        bar.typeText(words)
        tap("workflow.adjust.send")
    }

    func test11mWorkflowIntentAtALargeSize() throws {
        launchLocked(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"])
        openLeadTab()
        tap("workflow.open")
        openIntent("Weekly upkeep")
        let options = app.buttons["workflow.options"]
        options.scrollIntoViewIfNeeded(in: app)
        if options.value as? String == "Expanded" { options.tap() }
        workflowShots("workflow-intent-large-compact")
        adjust("Let me choose if it updates the docs too")
        waitFor("Proposed change")
        workflowShots("workflow-ask-large", at: 0.1)
        tap("workflow.adjust.cancel")
        options.tap()
        app.swipeUp()
        workflowShots("workflow-intent-large-options")
    }

    func test11iEditWorkflowSteps() throws {
        launchLocked()
        openLeadTab()
        let extra = "Include the order number."
        openWorkflow("Customer replies")
        XCTAssertFalse(button("workflow.save").isEnabled)
        workflowShots("workflow-steps")
        block("write").tap()
        let instructions = workflowField("workflow.field.instructions")
        workflowShots("workflow-settings")
        instructions.tap()
        instructions.typeText(" " + extra)
        let console = MacConsole(try E2EMac.named("a"))
        try onMac {
            try await console.signIn()
            try await console.restartPhoneAccess()
        }
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue((workflowField("workflow.field.instructions").value as? String)?.contains(extra) == true)
        backToSteps()
        let before = blockOrder()
        tap("workflow.add")
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 10))
        waitFor("Add after")
        waitFor("Ask and send")
        workflowShots("workflow-library")
        search.tap()
        search.typeText("Message")
        tap("workflow.kind.notify")
        XCTAssertTrue(button("workflow.save").waitForExistence(timeout: 10), "adding stays on the chain")
        let order = blockOrder()
        let new = try XCTUnwrap(order.first { !before.contains($0) }, "the new block is in the chain")
        XCTAssertEqual(order.firstIndex(of: new), order.firstIndex(of: "write").map { $0 + 1 }, "it goes after the block it was added to")
        let said = "the request\nA reply is ready: the draft from Write the reply"
        tap("workflow.word." + new + "/message")
        let message = workflowField("workflow.field.message")
        message.tap()
        XCTAssertEqual(message.value as? String, "the request", "a fill-in reads as words")
        message.typeText("\nA reply is ready:")
        for _ in 0..<2 {
            tap("workflow.insert")
            tap("the draft from Write the reply")
            XCTAssertEqual(message.value as? String, said)
            // One press takes the whole of it out, and it goes back in from the menu.
            message.typeText(XCUIKeyboardKey.delete.rawValue)
            XCTAssertEqual(message.value as? String, "the request\nA reply is ready: ")
        }
        tap("workflow.insert")
        workflowShots("workflow-insert")
        tap("the draft from Write the reply")
        workflowShots("workflow-word")
        // A fill-in is words to a press and to a double tap, and cut and paste bring it back whole.
        let unit = message.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 40, dy: 10))
        unit.press(forDuration: 1.2)
        XCTAssertFalse(app.buttons["Copy Image"].exists, "a fill-in isn't a picture")
        unit.doubleTap()
        XCTAssertTrue(app.menuItems["Cut"].waitForExistence(timeout: 10))
        app.menuItems["Cut"].tap()
        XCTAssertEqual(message.value as? String, String(said.dropFirst("the request".count)))
        unit.press(forDuration: 1.2)
        XCTAssertTrue(app.menuItems["Paste"].waitForExistence(timeout: 10))
        app.menuItems["Paste"].tap()
        XCTAssertEqual(message.value as? String, said)
        tapDoneInFront()
        waitFor("the request… A reply is ready: the draft from Write the reply")
        // The subject's word is right under this one on the next line.
        let address = app.buttons["workflow.word.send/email.to"]
        if !address.isHittable { address.scrollIntoViewIfNeeded(in: app) }
        address.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)).tap()
        XCTAssertTrue(app.navigationBars["To"].waitForExistence(timeout: 10), "a touch low on a word opens that word, not the one below it")
        tapDoneInFront()
        block(new).press(forDuration: 1, thenDragTo: block("check"), withVelocity: .slow, thenHoldForDuration: 1)
        let moved = XCTNSPredicateExpectation(predicate: NSPredicate { [self] _, _ in
            let order = blockOrder()
            return order.firstIndex(of: new) == order.firstIndex(of: "check").map { $0 + 1 }
        }, object: nil)
        XCTAssertEqual(XCTWaiter().wait(for: [moved], timeout: 10), .completed, "a dragged block lands after the one it is dropped on")
        block(new).tap()
        tap("workflow.moveUp")
        backToSteps()
        XCTAssertEqual(blockOrder().firstIndex(of: new), blockOrder().firstIndex(of: "write").map { $0 + 1 }, "and moves back without dragging")
        block(new).tap()
        let name = workflowField("workflow.field.title")
        name.tap()
        name.typeText(" for the team")
        backToSteps()
        waitFor("Message for the team")
        tap("Cancel")
        tap("Keep editing")
        tap("workflow.save")
        waitFor("Changed")
        waitFor("Added")
        workflowShots("workflow-edit-review")
        tap("workflow.confirm")
        // Saved, the workflow's own page is back, with the step in it.
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'workflow.intent.step.' AND label CONTAINS[c] 'message for the team'"))
            .firstMatch.waitForExistence(timeout: 20))
        editSteps()
        waitFor("Message for the team")
        tap("workflow.word." + new + "/message")
        XCTAssertEqual(workflowField("workflow.field.message").value as? String, said, "every word and line break was saved")
        app.navigationBars["Message"].buttons["Done"].tap()
        // What an edit would make wrong is said before it is done. After that it is said on the block, and before saving.
        for answer in ["Cancel", "Change"] {
            tap("workflow.word.check/onFail")
            // The row's label is beside the menu, not on it.
            button("If sent back").coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)).tap()
            let choice = app.buttons["Email it"]
            XCTAssertTrue(choice.waitForExistence(timeout: 10))
            choice.tap()
            waitFor("“Check the reply” will go to “Email it” both when it is approved and when it is sent back.")
            if answer == "Change" { shot("workflow-asks") }
            app.alerts.buttons[answer].tap()
            app.navigationBars["If sent back"].buttons["Done"].tap()
            XCTAssertEqual(button("workflow.word.check/onFail").label, answer == "Change" ? "Email it" : "Write the reply")
        }
        waitFor("This goes to “Email it” both when it is approved and when it is sent back.")
        workflowShots("workflow-note")
        block("write").tap()
        tap("Details")
        XCTAssertTrue(app.buttons["workflow.kind"].waitForExistence(timeout: 10))
        app.buttons["workflow.kind"].coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)).tap()
        XCTAssertTrue(search.waitForExistence(timeout: 10))
        XCTAssertTrue(button("workflow.kind.report").waitForExistence(timeout: 10))
        search.tap()
        search.typeText("Finish")
        waitFor("No matching blocks.")
        search.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 6) + "Hold")
        tap("workflow.kind.inbox")
        waitFor("uses the draft from Write the reply, which will be missing.")
        app.alerts.buttons["Cancel"].tap()
        XCTAssertEqual(app.buttons["workflow.kind"].value as? String, "Write something")
        backToSteps()
        block("write").tap()
        let saved = workflowField("workflow.field.instructions")
        XCTAssertTrue((saved.value as? String)?.contains(extra) == true)
        saved.tap()
        saved.typeText(" {{secret.shop}}")
        backToSteps()
        tap("workflow.save")
        waitFor("Save it like this?")
        app.alerts.buttons["Save"].tap()
        waitFor("This workflow needs a full review")
        if !button("workflow.fullEditor").exists { waitFor("The full editor isn’t available on this connection.") }
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Open on your Mac")).firstMatch.exists)
        workflowShots("workflow-full-review")
    }

    /// Lets the Mac's `claude` stand-in answer (scripts/companion-e2e-claude.sh), or makes it wait.
    private func claude(answers: Bool) throws {
        let go = URL(fileURLWithPath: try XCTUnwrap(E2EMac.named("a").world)).appendingPathComponent("say-go")
        if answers { try Data().write(to: go) } else if FileManager.default.fileExists(atPath: go.path) { try FileManager.default.removeItem(at: go) }
    }

    private func say(_ words: String) {
        let box = workflowField("workflow.say")
        box.tap()
        box.typeText(words)
    }

    func test11jSayAWorkflowStep() throws {
        launchLocked()
        openLeadTab()
        try claude(answers: false)
        openWorkflow("Customer replies")
        let before = blockOrder()
        workflowShots("say-empty")
        say("Tell the team what came in")
        waitFor("Next step goes here")
        workflowShots("say-typed")
        tap("workflow.say.send")
        waitFor("Thinking…")
        workflowShots("say-thinking")
        // Leaving while it thinks: the answer comes to nothing.
        tapDoneInFront()
        tap("Discard changes")
        try claude(answers: true)
        pickWorkflow("Customer replies")
        XCTAssertFalse(button("workflow.say.keep").waitForExistence(timeout: 3), "a late answer lands nowhere")
        // An empty field reads as nothing or as its prompt, by the version of iOS.
        let field = workflowField("workflow.say")
        XCTAssertTrue(["", field.placeholderValue].contains(field.value as? String), "words are left in the field: \(field.value ?? "")")

        block("write").tap()
        backToSteps()
        say("Tell the team what came in")
        tap("workflow.say.send")
        waitFor("Priya was charged twice for order 42 and asks for one refund.")
        // The newest request, which another journey may have started: it says whose it is, and is never called made up.
        waitFor("’s request, “")
        waitFor("Nothing was sent.")
        XCTAssertEqual(blockOrder(), before, "nothing is in the workflow yet")
        workflowShots("say-result")
        let saved = app.descendants(matching: .any)["workflow.say.saved"].firstMatch
        saved.tap()
        waitFor("Say in one line what the request is about, and who asks.")
        workflowShots("say-saved")
        // Open, it moves the buttons under the box.
        saved.tap()
        XCTAssertTrue(element(containing: "What Claude should write").waitForNonExistence(timeout: 10))
        tap("workflow.say.change")
        workflowField("workflow.say").typeText("Shorter")
        tap("workflow.say.send")
        waitFor("Refund asked for order 42.")
        tap("workflow.say.keep")
        XCTAssertTrue(button("workflow.say.keep").waitForNonExistence(timeout: 10))
        let new = blockOrder().filter { !before.contains($0) }
        XCTAssertEqual(new.count, 2)
        XCTAssertEqual(blockOrder().firstIndex(of: new[0]), before.firstIndex(of: "write").map { $0 + 1 }, "it goes after the block last opened")
        XCTAssertTrue(button("workflow.step." + new[0]).label.contains("Uses AI · Not tried yet"))
        XCTAssertTrue(button("workflow.step." + new[1]).label.contains("Fixed · Not tried yet"))
        workflowShots("say-kept")

        say("Tell the team in Slack")
        tap("workflow.say.send")
        waitFor("Which channel should it go to?")
        workflowShots("say-question")
        tap("#support")
        waitFor("Slack isn’t connected to this project.")
        XCTAssertEqual(workflowField("workflow.say").value as? String, "#support", "the words stay")
        tap("workflow.say.dismiss")
        let box = workflowField("workflow.say")
        box.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        box.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 8) + "Email each customer")
        tap("workflow.say.send")
        waitFor("One block can’t send each person their own email.")
        waitFor("“Email each customer”")
        workflowShots("say-cant")
        tap("workflow.say.dismiss")

        tap("workflow.save")
        XCTAssertTrue(button("workflow.confirm").waitForExistence(timeout: 20))
        app.swipeUp()
        waitFor("In your words")
        tap("workflow.confirm")
        XCTAssertTrue(app.buttons["workflow.intent.step." + new[1]].waitForExistence(timeout: 20), "saved, the workflow's own page is back with it")
        editSteps()
        XCTAssertFalse(button("workflow.step." + new[1]).label.contains("Not tried yet"))
        block(new[1]).tap()
        waitFor("In your words")
        waitFor("Tell the team what came in")

        app.terminate()
        launchLocked(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        openLeadTab()
        openWorkflow("Customer replies")
        say("Tell the team what came in")
        tap("workflow.say.send")
        XCTAssertTrue(button("workflow.say.keep").waitForExistence(timeout: 20))
        workflowShots("say-largest")
        tap("workflow.say.keep")
        XCTAssertTrue(button("workflow.say.keep").waitForNonExistence(timeout: 10))
    }

    private func sendDirectJourney(_ text: String, action: String = "Send") {
        let field = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        field.tap()
        field.typeText(text)
        tap(action)
    }

    private func startExportChat(systemSheet: Bool = false, launching extra: [String] = []) {
        launchLocked((systemSheet ? ["--soft-passkey-sheet"] : []) + extra)
        askForExportChat(systemSheet: systemSheet)
    }

    private func askForExportChat(systemSheet: Bool) {
        openLeadTab()
        sendDirectJourney("Ask Codex to check exports.")
        reveal("Start a chat with Codex", timeout: 45)
        tap("direct.prompt.more")
        waitFor("Explain any rounding differences.")
        shot("46-direct-card")
        tap("Start chat")
        if systemSheet { answerPasskeySheet() }
        waitFor("I checked the rows.", timeout: 30)
    }

    private var passkeySheet: XCUIElement { XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Cancel"] }

    /// iOS's own alert, standing in for the passkey sheet: it leaves the app inactive, and the passkey answers as it goes.
    private func answerPasskeySheet() {
        let answer = passkeySheet
        XCTAssertTrue(answer.waitForExistence(timeout: 20))
        XCTAssertTrue(answer.wait(for: \.isHittable, toEqual: true, timeout: 10))
        answer.tap()
        // A tap while the alert is still arriving is lost.
        if !answer.waitForNonExistence(timeout: 5) { answer.tap() }
        XCTAssertTrue(answer.waitForNonExistence(timeout: 10))
    }

    /// The typed value survives the passkey sheet, which leaves the app inactive, and never survives leaving the app.
    func testDirectSecretCard() throws {
        startExportChat(systemSheet: true)
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        sendDirectJourney("How is the export check going? Check payments too.")
        waitFor("Codex finished")
        // Threads kept this conversation open. A row in the Lead chat moves as messages arrive.
        app.tabBars.buttons["Threads"].tap()
        let field = app.secureTextFields["Payments key"], save = button("Save securely")
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        XCTAssertTrue(field.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        XCTAssertFalse(save.isEnabled)
        XCTAssertFalse(element(containing: "Open this chat on the web").exists)
        workflowShots("synthetic-secret-request")

        field.tap()
        field.typeText(UUID().uuidString)
        XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        // Leaving wipes the field, and locks approvals on the Mac.
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        XCTAssertTrue(field.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        XCTAssertFalse(save.isEnabled, "what was typed is gone after leaving the app")

        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Destination'")).firstMatch.tap()
        tap("This run only")
        field.tap()
        field.typeText(UUID().uuidString)
        XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        save.tap()
        answerPasskeySheet()
        waitFor("PAYMENTS_KEY · This run only", timeout: 30)
        waitFor("Checking refunds now.")
        XCTAssertFalse(field.exists)
        workflowShots("synthetic-secret-receipt")
    }

    /// 1Password's own words and names reach the phone, its value never does. The Mac's stand-in answers in this order:
    /// signed out, waiting, the items, an item that is gone, its fields, the items and fields again, waiting, locked, the value.
    func testOnePasswordItem() throws {
        startExportChat()
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        sendDirectJourney("How is the export check going? Check payments too, with 1Password.")
        waitFor("Codex finished")
        app.tabBars.buttons["Threads"].tap()
        let field = app.secureTextFields["Payments key"], use = button("Use 1Password")
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        XCTAssertTrue(use.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        use.tap()
        waitFor("In the 1Password app on your Mac, open Settings", timeout: 30)
        workflowShots("onepassword-not-set-up")

        use.tap()
        waitFor("Approve in 1Password on your Mac")
        workflowShots("onepassword-waiting")
        tap("Cancel")
        XCTAssertTrue(use.wait(for: \.isHittable, toEqual: true, timeout: 10))
        use.tap()
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Payments provider'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 30))
        workflowShots("onepassword-list")
        let search = app.searchFields["Search 1Password"]
        search.tap()
        search.typeText("pay")
        waitGone("Accounting")
        workflowShots("onepassword-search")

        row.tap()
        waitFor("That item is no longer in 1Password.")
        workflowShots("onepassword-item-gone")
        row.tap()
        waitFor("Live key")
        workflowShots("onepassword-fields")
        // The app switcher shows none of it, and leaving closes the list.
        let screen = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        screen.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.999))
            .press(forDuration: 0.05, thenDragTo: screen.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)), withVelocity: .slow, thenHoldForDuration: 1.5)
        shot("onepassword-app-switcher")
        app.activate()
        waitFor("Live key")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.state == .runningBackgroundSuspended)
        app.activate()
        XCTAssertTrue(use.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        waitGone("Payments provider")
        use.tap()
        XCTAssertTrue(row.waitForExistence(timeout: 30))
        row.tap()
        waitFor("Live key")
        tap("Live key")
        waitFor("Payments provider \u{00B7} Live key")
        workflowShots("onepassword-chosen")
        tap("Continue")
        waitFor("Approve in 1Password on your Mac")
        workflowShots("onepassword-answer-waiting")
        tap("Cancel")
        let go = button("Continue")
        XCTAssertTrue(go.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        go.tap()
        waitFor("1Password is locked or wasn")
        workflowShots("onepassword-failed")
        go.tap()
        waitFor("PAYMENTS_KEY \u{00B7} 1Password", timeout: 30)
        waitFor("Checking refunds now.")
        XCTAssertFalse(element(containing: "Payments provider").exists)
        workflowShots("onepassword-receipt")
    }

    /// A card this person opens themselves: named here, and with a key that was in a message.
    func testDirectSecretEntry() throws {
        // TEST_RUNNER_E2E_LARGEST=1 takes the same pictures at the largest text.
        let largest = ProcessInfo.processInfo.environment["E2E_LARGEST"] != nil
        startExportChat(launching: largest ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] : [])
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        sendDirectJourney("How is the export check going?")
        waitFor("Codex finished")
        app.tabBars.buttons["Threads"].tap()
        waitFor("matches to the cent")
        let message = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        func box(_ text: String) {
            expectation(for: NSPredicate(format: "value == %@", text), evaluatedWith: message)
            waitForExpectations(timeout: 20)
        }
        let half = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
        let typed = half + String(half.reversed()), key = ["sk", "live", typed].joined(separator: "_")

        // What follows the name is dropped before anything is sent.
        sendDirectJourney("/secret " + typed)
        let name = app.textFields["Name the secret"]
        XCTAssertTrue(name.waitForExistence(timeout: 30))
        XCTAssertFalse(message.value as? String == "/secret", "The command leaves the box once its card is there")
        // The keyboard's own tip has a Continue too, so this is the one beside the name.
        let next = app.buttons.matching(NSPredicate(format: "label == 'Continue'")).allElementsBoundByIndex.first { abs($0.frame.midY - button("Not now").frame.midY) < 4 }
        XCTAssertEqual(next?.isEnabled, false)
        workflowShots((largest ? "largest-" : "") + "secret-entry-name")
        name.tap()
        name.typeText("NODE_OPTIONS")
        tap("Continue")
        waitFor("Use a name like STRIPE_KEY")
        name.tap()
        name.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 12) + "LOYALTY_KEY")
        tap("Continue")
        let field = app.secureTextFields["Secret"], save = button("Save securely")
        XCTAssertTrue(field.waitForExistence(timeout: 30))
        waitFor("LOYALTY_KEY")
        tap("Not now")
        waitFor("LOYALTY_KEY · Declined")

        let text = "Use " + key + " to list customers \u{1F44B}"
        // Other journeys leave chats of the same name, so this one is known by the card it was asked for.
        func leaveAndReturn() {
            let back = app.navigationBars.buttons["BackButton"].firstMatch
            let rows = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label ENDSWITH %@", "Check the export totals", "finished"))
            for index in 0..<4 {
                back.tap()
                waitGone("matches to the cent")
                // Finished chats are under Recent, which starts closed.
                let settled = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Recent, ")).firstMatch
                // Clear of the tab bar: under it, the tap would land on the bar.
                let bar = app.tabBars.firstMatch.frame.minY
                for _ in 0..<12 where !(settled.exists && settled.frame.maxY < bar) && !(rows.firstMatch.exists) { app.swipeUp(velocity: .slow) }
                if settled.exists, settled.value as? String == "Collapsed" {
                    settled.tap()
                    XCTAssertTrue(rows.firstMatch.waitForExistence(timeout: 10), "Recent opens")
                }
                let row = rows.element(boundBy: index)
                for _ in 0..<12 where !(row.exists && row.isHittable) { app.swipeUp(velocity: .slow) }
                row.tap()
                XCTAssertTrue(message.waitForExistence(timeout: 20))
                if element(containing: "LOYALTY_KEY · Declined").waitForExistence(timeout: 5) { return }
            }
            XCTFail("The chat isn't in the list")
        }
        // Nothing is lost by leaving: not while the message is on its way, and not with the question open.
        sendDirectJourney(text)
        leaveAndReturn()
        box(text)
        waitFor("This looks like a key.")
        leaveAndReturn()
        box(text)
        waitFor("This looks like a key.")
        XCTAssertFalse(button("Send").isEnabled)
        workflowShots((largest ? "largest-" : "") + "secret-entry-pasted")

        // The app switcher shows the cover, not the message.
        XCUIDevice.shared.press(.home)
        let phone = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        func at(_ y: CGFloat) -> XCUICoordinate { phone.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y)) }
        at(0.999).press(forDuration: 0.1, thenDragTo: at(0.5), withVelocity: .slow, thenHoldForDuration: 1)
        shot((largest ? "largest-" : "") + "secret-entry-app-switcher")
        app.activate()
        box(text)
        waitFor("This looks like a key.")
        tap("Save it safely")
        XCTAssertTrue(field.waitForExistence(timeout: 30))
        box("Use STRIPE_KEY to list customers \u{1F44B}")
        XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 20), "The card came with the key in it")
        // iOS leaves a masked field's dots out of screenshots.
        XCTAssertEqual((field.value as? String)?.count, key.count)
        XCTAssertFalse(app.debugDescription.contains(typed), "The key is on screen")
        workflowShots((largest ? "largest-" : "") + "secret-entry-card")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Destination'")).firstMatch.tap()
        tap("This run only")
        save.tap()
        waitFor("STRIPE_KEY · This run only", timeout: 30)
        waitFor("Checking refunds now.")
        XCTAssertFalse(app.debugDescription.contains(typed), "The key is on screen")
        workflowShots((largest ? "largest-" : "") + "secret-entry-receipt")
    }

    func test11dDirectChat() throws {
        startExportChat()
        XCTAssertFalse(element(containing: "matches to the cent").exists)
        let tabs = app.tabBars.buttons
        XCTAssertTrue(tabs["Threads"].isSelected)
        waitFor("From Lead")
        waitFor("Codex has your message")
        waitFor("Compare totals")
        shot("47-direct-growing")
        let back = app.navigationBars.buttons["BackButton"].firstMatch
        XCTAssertTrue(back.label.contains("Lead"))
        back.tap()
        waitFor("1 of 2 done")
        XCTAssertTrue(tabs["Lead"].isSelected)
        let entry = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Check the export totals")).firstMatch
        let draft = "How is the export check going?"
        let field = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        field.tap()
        field.typeText(draft)
        entry.tap()
        waitFor("Compare totals")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.001, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        waitFor(draft)
        tap("Send")
        waitFor("Codex is finished")
        shot("47b-lead-finished")
        // Your message went to the top, so scroll up to the card. Under the title bar it counts as hittable, but the bar takes the tap.
        for _ in 0..<3 where entry.frame.minY < app.navigationBars.firstMatch.frame.maxY { app.swipeDown(velocity: .slow) }
        entry.tap()
        waitFor("matches to the cent")
        XCTAssertFalse(element(containing: "Compare totals").exists, "A finished turn has no active plan")
        XCTAssertTrue(tabs["Threads"].isSelected)
        tabs["Threads"].tap()
        waitGone("matches to the cent")
        XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 20))
        XCTAssertTrue(tabs["Threads"].isSelected)
        tabs["Lead"].tap()
        waitFor("Codex is finished")
        entry.tap()
        waitFor("matches to the cent")
        waitFor("Codex used your message")
        waitFor("1 file changed")
        back.tap()
        waitFor("Codex is finished")
        // You scrolled up to the card, and a message sent from there leaves you there: go back to the end first.
        let latest = app.buttons["chat.jumpToLatest"]
        XCTAssertTrue(latest.waitForExistence(timeout: 10), "the arrow is still there when you come back")
        latest.tap()
        XCTAssertTrue(latest.waitForNonExistence(timeout: 10))
        sendDirectJourney("Ask Codex about refunds in that chat.")
        XCTAssertTrue(app.staticTexts["Ask Codex about refunds in that chat."].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 10),
                      "Your own message comes into view when you send it")
        reveal("Can you check refunds separately?")
        let confirm = app.buttons.matching(NSPredicate(format: "label == 'Send' AND enabled == true")).firstMatch
        XCTAssertTrue(confirm.wait(for: \.isHittable, toEqual: true, timeout: 20))
        confirm.tap()
        waitFor("Checking refunds now.")
        waitFor("You, through Lead")
        back.tap()
        let receipt = waitFor("Codex has your message")
        XCTAssertTrue(tabs["Lead"].isSelected)
        receipt.tap()
        waitFor("Checking refunds now.")
        sendDirectJourney("Include the last two weeks.", action: "Queue message")
        XCTAssertTrue(app.staticTexts["Include the last two weeks."].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 10),
                      "Your own message comes into view in a Direct Chat too")
        waitFor("Sent to Codex")
        tap("Stop")
        waitFor("Stopped")
        waitFor("Add a message")
        shot("48-direct-stopped")
        back.tap()
        waitFor("Message on hold")
        tabs["Threads"].tap()
        waitFor("Add a message")
        tabs["Threads"].tap()
        waitFor("Needs you, ")
        XCTAssertTrue(entry.waitForExistence(timeout: 20))
        entry.tap()
        waitFor("Can you check refunds separately?")
        waitFor("Stopped")
        tap("1 file changed")
        waitFor("footer.txt").tap()
        waitFor("Export total")
        shot("49-direct-diff")
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        waitFor("Changes")
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        waitFor("1 file changed")
        tabs["For you"].tap()
        let question = "How should webhook retries back off?"
        front(question).tap()
        waitFor("Ask Lead")
        XCTAssertTrue(tabs["Threads"].isSelected)
        XCTAssertTrue(back.label.contains("For you"))
        back.tap()
        XCTAssertTrue(decision.waitForExistence(timeout: 20))
        XCTAssertTrue(tabs["For you"].isSelected)
        front(question).tap()
        waitFor("Ask Lead")
        XCTAssertTrue(tabs["Threads"].isSelected)
        tabs["Threads"].tap()
        XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 20))
        waitFor("Needs you, ")
        XCTAssertTrue(tabs["Threads"].isSelected)
        tabs["For you"].tap()
        front(question).tap()
        tap("Ask Lead")
        waitFor("Message")
        waitGone("1 file changed")
        waitFor("Choose the webhook retry policy")
    }

    /// A Direct Chat at the largest text size, scrolled both ways while its turn runs and once it is finished: the app still answers.
    func test11eDirectChatScrollsAtTheLargestText() throws {
        startExportChat(launching: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        func scrollBothWays() {
            for _ in 0..<3 {
                for _ in 0..<2 { app.swipeUp() }
                for _ in 0..<3 { app.swipeDown() }
                app.swipeUp()
            }
            // A frozen app never opens this.
            tap("Chat options")
            XCTAssertTrue(button("Copy iPhone link").waitForExistence(timeout: 10), "the app still answers after scrolling")
            tap("Copy iPhone link")
        }
        scrollBothWays()
        shot("50-direct-largest-running")
        app.swipeDown()
        let latest = app.buttons["chat.jumpToLatest"]
        XCTAssertTrue(latest.waitForExistence(timeout: 10), "the arrow shows once you scroll up")
        latest.tap()
        XCTAssertTrue(latest.waitForNonExistence(timeout: 10))
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        sendDirectJourney("How is the export check going?")
        // Threads kept this chat open.
        app.tabBars.buttons["Threads"].tap()
        // On screen, not only there: rows out of sight exist too.
        let answer = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "matches to the cent")).firstMatch
        XCTAssertTrue(answer.wait(for: \.isHittable, toEqual: true, timeout: 20), "left at the end, the chat stays there while its answer grows")
        XCTAssertFalse(latest.exists)
        scrollBothWays()
        shot("51-direct-largest-finished")
    }

    func openSettings() {
        tap("More")
        let settings = app.buttons["Settings"].firstMatch
        scrollMenu(to: settings)
        settings.tap()
        waitFor("Approvals and safety")
    }

    /// Picking a project on the Lead's settings keeps them open; a link opened there still leads where it says.
    func test12eLinkLeavesTheLeadSettings() throws {
        launchLocked()
        for (link, place) in [("toolroll://lead", "Message"), ("toolroll://task/rotate-api-keys", "Rotate the payment API keys")] {
            openLeadTab()
            openTitleMenu(expect: "Lead Model and Projects…")
            tap("Lead Model and Projects…")
            tap("models.scope")
            tap("app")
            waitFor("Using defaults")
            XCTAssertTrue(app.buttons["models.scope"].exists, "the page stays for the project's model")
            XCUIDevice.shared.system.open(URL(string: link)!)
            waitFor(place, timeout: 30)
            XCTAssertTrue(app.buttons["models.scope"].waitForNonExistence(timeout: 10), "\(link) leaves the settings")
            shot("29d-link-\(place)")
            // The task opens in Threads, and the Lead tab keeps its page. The Lead's link closes that page.
            if place == "Message" { XCTAssertTrue(app.navigationBars["Lead"].exists) }
            else { XCTAssertTrue(app.tabBars.buttons["Threads"].isSelected) }
        }
    }

    func test12cWhatsNewFromSettings() throws {
        launchLocked()
        openSettings()
        let search = app.textFields["Search Settings"]
        XCTAssertTrue(search.waitForExistence(timeout: 10))
        search.tap()
        search.typeText("new")
        tap("What's new")
        XCTAssertTrue(app.navigationBars["What's new"].waitForExistence(timeout: 10))
        let version = app.staticTexts["whatsNew.version"].firstMatch
        XCTAssertTrue(version.waitForExistence(timeout: 10))
        XCTAssertNotNil(version.label.wholeMatch(of: /[0-9]+\.[0-9]+\.[0-9]+/))
        let date = app.staticTexts["whatsNew.date"].firstMatch
        XCTAssertTrue(date.waitForExistence(timeout: 10))
        XCTAssertFalse(date.label.isEmpty)
        XCTAssertFalse(button("Try again").exists)
        shot("35-whats-new")
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(search.waitForExistence(timeout: 10))
        tap("settings.close")
    }

    /// A change made from the Lead tab is the same project override seen in Settings, including after relaunch.
    func test12bProjectLeadAndReset() throws {
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        defer { device.look(savedAppearance) }

        launchLocked()
        openLeadTab()
        openTitleMenu(expect: "Lead Model and Projects…")
        tap("Lead Model and Projects…")
        waitFor("All projects")
        shot("29b-threads")
        tap("models.scope")
        tap("app")
        waitFor("Using defaults")
        tap("models.role.lead")
        XCTAssertTrue(scrollToExist(app.buttons["model.claude-subscription.opus"]), "the lead's model list has the seeded provider")
        shot("29c-model-search")
        tap("model.claude-subscription.opus")
        tap("lead.effort")
        tap("High")
        tap("Save")
        waitGone("Using defaults")
        XCTAssertTrue(app.buttons["models.role.lead"].label.contains("High"))
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars.firstMatch.staticTexts["app"].waitForExistence(timeout: 20)
                      || app.navigationBars.firstMatch.buttons["app"].waitForExistence(timeout: 5), "the Lead title names the project")

        launchLocked()
        openSettings()
        tap("Projects")
        tap("app")
        tap("models.role.lead")
        tap("Reset to defaults")
        waitGone("Reset to defaults")
        let lead = app.buttons["models.role.lead"]
        XCTAssertTrue(lead.waitForExistence(timeout: 20))
        XCTAssertTrue(lead.label.contains("Using defaults"))

        // Prove the Agents & Models picker opens as a sheet (medium + large detents, searchable) in dark and light.
        device.look(.dark)
        tap("models.scope")
        tap("All projects")
        waitFor("Agents on ")
        let backBefore = app.navigationBars.firstMatch.buttons["BackButton"].firstMatch
        shot("agents-list")

        tap("models.role.plan")
        let sheetBar = app.navigationBars["Planning"]
        XCTAssertTrue(sheetBar.waitForExistence(timeout: 10), "model picker sheet title did not appear")
        XCTAssertGreaterThan(sheetBar.frame.minY, app.frame.height * 0.25, "model picker should open at medium detent, not squashed at the top")
        if backBefore.exists {
            XCTAssertGreaterThan(sheetBar.frame.minY, backBefore.frame.maxY, "model picker must not overlap the back button")
        }
        XCTAssertTrue(sheetBar.buttons["Cancel"].isHittable)
        shot("picker-medium-dark")

        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 10), "Agent or model search field missing")
        search.tap()
        search.typeText("sonnet")
        waitFor("Sonnet")
        shot("picker-search-typing")
        let closeSearch = app.toolbars.buttons["close"].firstMatch
        if closeSearch.exists { closeSearch.tap() }
        XCTAssertTrue(sheetBar.waitForExistence(timeout: 10), "picker navigation bar did not return after closing search")
        sheetBar.buttons["Cancel"].tap()
        XCTAssertTrue(sheetBar.waitForNonExistence(timeout: 10))

        device.look(.light)
        let planRow = app.buttons["models.role.plan"]
        XCTAssertTrue(planRow.wait(for: \.isHittable, toEqual: true, timeout: 10))
        planRow.tap()
        XCTAssertTrue(sheetBar.waitForExistence(timeout: 10))
        // Drag the sheet up from medium to large detent.
        let top = sheetBar.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
        let high = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1))
        top.press(forDuration: 0.05, thenDragTo: high)
        XCTAssertTrue(sheetBar.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertLessThan(sheetBar.frame.minY, app.frame.height * 0.25, "model picker should expand to large detent")
        shot("picker-large-light")
        sheetBar.buttons["Cancel"].tap()
        XCTAssertTrue(sheetBar.waitForNonExistence(timeout: 10))
    }

    func test12ApprovalsPolicyTightenFreelyLoosenWithPasskey() throws {
        launchLocked(["--soft-passkey-decline-first", "--soft-passkey-sheet"])
        openSettings()
        tap("Approvals and safety")
        waitFor("Actions inside the app don’t ask again.")
        XCTAssertFalse(button("Passkey prompt").exists, "per-action passkey prompt is retired")
        let unlock = app.switches.matching(NSPredicate(format: "label BEGINSWITH %@", "Unlock Toolroll with")).firstMatch
        XCTAssertTrue(unlock.waitForExistence(timeout: 10))
        XCTAssertEqual(unlock.value as? String, "0", "launchLocked starts with unlock on open off")
        unlock.switches.firstMatch.exists ? unlock.switches.firstMatch.tap() : unlock.tap()
        XCTAssertEqual(unlock.value as? String, "1", "enabling unlock on open saves locally")
        XCTAssertFalse(passkeySheet.exists, "toggling unlock on open needs no passkey")
        shot("30-unlock-on-open-enabled")
        unlock.switches.firstMatch.exists ? unlock.switches.firstMatch.tap() : unlock.tap()
        XCTAssertEqual(unlock.value as? String, "0", "disabling unlock on open saves locally")
        XCTAssertFalse(passkeySheet.exists, "disabling unlock on open needs no passkey")
        let fast = app.switches["Fast"].firstMatch
        if fast.waitForExistence(timeout: 5), fast.isEnabled {
            let before = fast.value as? String
            fast.switches.firstMatch.exists ? fast.switches.firstMatch.tap() : fast.tap()
            let flipped = expectation(for: NSPredicate(format: "value != %@", before ?? ""), evaluatedWith: fast)
            XCTAssertEqual(XCTWaiter.wait(for: [flipped], timeout: 15), .completed, "Fast toggle saves without a per-action passkey")
            XCTAssertFalse(passkeySheet.exists, "Fast toggle needs no per-action passkey")
            shot("31-fast-toggled")
            fast.switches.firstMatch.exists ? fast.switches.firstMatch.tap() : fast.tap()
            let restored = expectation(for: NSPredicate(format: "value == %@", before ?? ""), evaluatedWith: fast)
            XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 15), .completed, "Fast toggle restores cleanly")
            XCTAssertFalse(passkeySheet.exists)
        }
        shot("32-approvals-login-only")
    }

    /// One passkey opens a session for ordinary changes. This project has protected files, so a chat there still asks
    /// for its own, and so do a secret and a release.
    func test12dASessionStillAsksForSecretsAndReleases() throws {
        launch(["-approvals.unlockOnOpen.v1", "<true/>", "--soft-passkey-sheet"], on: nil)
        answerPasskeySheet()
        selectForYou()
        let session = app.descendants(matching: .any)["session.indicator"].firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 20), "the passkey opened a session")
        shot("33-session-unlocked")
        askForExportChat(systemSheet: true)
        app.navigationBars.buttons["BackButton"].firstMatch.tap()

        sendDirectJourney("How is the export check going? Check payments too.")
        waitFor("Codex finished")
        app.tabBars.buttons["Threads"].tap()
        let field = app.secureTextFields["Payments key"], save = button("Save securely")
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        XCTAssertTrue(field.wait(for: \.isEnabled, toEqual: true, timeout: 20))
        field.tap()
        field.typeText(UUID().uuidString)
        XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        save.tap()
        answerPasskeySheet()
        waitFor("PAYMENTS_KEY", timeout: 30)
        XCTAssertFalse(field.exists)

        let world = try XCTUnwrap(try E2EMac.named("a").world)
        let release = URL(fileURLWithPath: world).appendingPathComponent("toolroll/release-ready")
        try Data("1".utf8).write(to: release, options: .atomic)
        app.tabBars.buttons["For you"].tap()
        XCTAssertTrue(session.waitForExistence(timeout: 20), "the session is still open")
        openTask("Release 2.4.0")
        tap("Approve release")
        answerPasskeySheet()
        // Protected files also ask for a second person.
        waitFor("Your approval is recorded", timeout: 30)
        shot("34-release-asked-again")

        // Taken away again: it would lead For you in the journeys after this one.
        try Data("0".utf8).write(to: release, options: .atomic)
        waitUntilOff(release)

        // Without protected files, the same session covers the same start: the chat opens with nothing to confirm.
        let rules = URL(fileURLWithPath: world).appendingPathComponent("toolroll/protected")
        try Data("0".utf8).write(to: rules, options: .atomic)
        defer { try? Data("1".utf8).write(to: rules, options: .atomic) }
        waitUntilOff(rules)
        let threads = app.tabBars.buttons["Threads"]
        askForExportChat(systemSheet: false)
        XCTAssertTrue(threads.wait(for: \.isSelected, toEqual: true, timeout: 10), "the new chat opened")
        waitFor("Compare totals")
        XCTAssertFalse(passkeySheet.exists, "one passkey covers the session")
        shot("35-session-covers-the-chat")
    }

    /// The seeded Mac writes "off" once it has taken something away.
    private func waitUntilOff(_ file: URL) {
        let off = expectation(for: NSPredicate { _, _ in (try? String(contentsOf: file, encoding: .utf8)) == "off" }, evaluatedWith: nil)
        wait(for: [off], timeout: 10)
    }

    // MARK: Two Macs (scripts/companion-e2e-mac.ts "b", named "Studio B")

    /// Pairs Mac "b" next to "a": codes compared, its own passkey set up, the approvals choice kept.
    func test13PairASecondMac() throws { try pairSecondMac() }

    private func pairSecondMac() throws {
        let console = MacConsole(try E2EMac.named("b"))
        let payload = try onMac { try await console.signIn(); return try await console.startPairing() }
        launch(["--pair-payload", payload, "-approvals.unlockOnOpen.v1", "<false/>"])
        waitFor("Check the code on your Mac", timeout: 30)
        let pairing = try onMac { try await console.waitingPairing() }
        let phoneCode = element(containing: "Code:")
        XCTAssertTrue(phoneCode.waitForExistence(timeout: 10))
        XCTAssertEqual(phoneCode.label.replacingOccurrences(of: "Code:", with: "").filter { $0.isLetter || $0.isNumber }.uppercased(),
                       pairing.code.replacingOccurrences(of: "-", with: "").uppercased())
        try onMac { try await console.confirm(pairing.id) }
        waitForMac("Studio B")
        XCTAssertFalse(button("Turn on approvals").exists)
        XCTAssertFalse(app.staticTexts["How often should approvals ask?"].exists)
        shot("33-second-mac-paired")
        func checkTerminalMac(_ name: String) {
            openSettings()
            tap("Terminals")
            waitFor("All projects on \(name)")
            tap("settings.close")
            waitGone("All projects on \(name)")
        }
        checkTerminalMac("Studio B")
        // The first Mac is still paired, one tap away, and so is the way back.
        switchToMac("Studio A")
        checkTerminalMac("Studio A")
        switchToMac("Studio B")
        shot("33b-both-macs")
    }

    func switchToMac(_ name: String) {
        // A pushed page's back button says where it leads, so it goes by its identifier.
        let back = app.navigationBars.buttons["BackButton"].firstMatch
        if back.exists { back.tap() }
        if !app.navigationBars["For you"].waitForExistence(timeout: 5) { selectForYou() }
        tap("More")
        let macs = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Macs'")).firstMatch
        XCTAssertTrue(macs.waitForExistence(timeout: 10) && macs.isHittable, "Macs isn't in sight in More")
        macs.tap()
        XCTAssertTrue(app.navigationBars["Macs"].waitForExistence(timeout: 10))
        let item = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 10))
        item.tap()
        waitForMac(name)
    }

    /// An answer that needs a passkey starts on Studio B; while the passkey sheet is up (held 25 s: switching through
    /// the UI takes the runner several seconds) the person switches to Studio A. Nothing of it may reach A, and B must
    /// not take it either once B is off screen (the run script's Mac logs and databases show both).
    func test14SwitchMidActionNothingCrosses() throws {
        launchLocked(["--soft-passkey-delay", "25"])
        if !showsMac("Studio B") { switchToMac("Studio B") }
        openTask("Retire the legacy sessions table")
        waitFor("Drop the legacy sessions table?")
        tap("Drop it now")
        tap("Confirm and send")
        // B asks for approvals unlocked; the passkey is being asked for (6 s) — switch now.
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        shot("34-switch-mid-action-before")
        let switching = Date()
        switchToMac("Studio A")
        XCTAssertLessThan(Date().timeIntervalSince(switching), 20, "the switch must finish while B's passkey is still being asked for")
        RunLoop.current.run(until: switching.addingTimeInterval(30))
        shot("35-switch-mid-action-after")
        XCTAssertFalse(element(containing: "has your answer").exists)
        XCTAssertFalse(element(containing: "Answered: Drop it now").exists, "nothing about B's answer shows on A")
    }

    /// "Ask the lead" with two Macs: the app asks which Mac it's for (the one on screen first) and fills only that one.
    func test15SiriDraftGoesToTheChosenMac() throws {
        // The draft opens the Lead tab and asks at once (without opening For you).
        launch(["-approvals.unlockOnOpen.v1", "<false/>", "--siri-draft", "Check the deploy notes before Friday."])
        waitFor("Which Mac is this message for?", timeout: 30)
        shot("36-siri-which-mac")
        let onScreen = app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "(on screen)")).firstMatch
        XCTAssertTrue(onScreen.exists)
        let other = onScreen.label.hasPrefix("Studio A") ? "Studio B" : "Studio A"
        app.buttons[other].tap()
        // The Lead header names the Mac the conversation (and this draft) belongs to.
        waitForMac(other)
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        XCTAssertEqual(composer.value as? String, "Check the deploy notes before Friday.")
        shot("37-siri-draft-on-chosen-mac")
        // The Mac that was on screen got nothing.
        app.tabBars.buttons["For you"].tap()
        switchToMac(other == "Studio A" ? "Studio B" : "Studio A")
        openLeadTab()
        let composerThere = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composerThere.waitForExistence(timeout: 20))
        XCTAssertNotEqual(composerThere.value as? String, "Check the deploy notes before Friday.")
        shot("38-siri-draft-not-on-other-mac")
    }

    /// A Siri draft that doesn't fit beside the unsent draft is held for the Mac it was chosen for, says so, and Replace
    /// fills only that Mac's composer (Codex e2e review #5).
    func test15bSiriOverflowKeepsItsMac() throws {
        let unsent = String(repeating: "Keep this unsent note. ", count: 86) // ~1,980 characters
        // Typed by hand and left unsent, then the app closes.
        launch(["-approvals.unlockOnOpen.v1", "<false/>"])
        openLeadTab()
        let typing = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(typing.waitForExistence(timeout: 20))
        typing.tap()
        typing.typeText(unsent)
        shot("37a-siri-overflow-typed")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10))
        launch(["-approvals.unlockOnOpen.v1", "<false/>", "--siri-draft", "Also check the payout retries."])
        waitFor("Which Mac is this message for?", timeout: 30)
        let onScreen = app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "(on screen)")).firstMatch
        XCTAssertTrue(onScreen.exists)
        let mac = onScreen.label.hasPrefix("Studio A") ? "Studio A" : "Studio B"
        onScreen.tap()
        waitFor("Your draft is too long to add this", timeout: 20)
        waitFor("for \(mac)")
        shot("37b-siri-overflow-held-for-its-mac")
        app.buttons["Replace draft"].tap()
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        XCTAssertEqual(composer.value as? String, "Also check the payout retries.")
        waitForMac(mac)
        shot("37c-siri-overflow-replaced-on-its-mac")
    }

    func test16RemoveOneMac() throws {
        launchLocked()
        openSettings()
        tap("Macs & Pairing")
        let more = app.buttons["More for Studio B"]
        more.scrollIntoViewIfNeeded(in: app)
        XCTAssertTrue(more.waitForExistence(timeout: 10))
        more.tap()
        tap("Remove from this")
        shot("39-remove-mac-confirm")
        app.buttons.matching(NSPredicate(format: "label == %@", "Remove")).firstMatch.tap()
        waitGone("More for Studio B", timeout: 30)
        shot("40-mac-removed")
        // With one Mac left the header names the project, not the Mac, so the pairing list is the proof.
        if !button("Macs & Pairing").exists {
            if button("settings.close").exists { tap("settings.close") }
            openSettings()
            tap("Macs & Pairing")
        }
        waitFor("Studio A", timeout: 20)
        shot("41-other-mac-still-paired")
    }

    /// A result's evidence on the phone (its proof screenshots and its failed check's output, from the Mac's saved
    /// evidence), then a line comment drafted on its diff that is still there after the app is closed and opened again.
    func test17ResultEvidenceAndDraftSurvivesRestart() throws {
        launchLocked()
        openTask("Show totals in the payouts list")
        tap("Checks and screenshots")
        // The two that are compared show above; the third keeps its place in the row.
        let first = waitFor("Screenshot: Payouts empty", timeout: 30)
        XCTAssertFalse(element(containing: "Screenshot: Payouts before").exists, "a compared screenshot isn't listed again")
        // Why it failed is said once, in words, with the act that fits: Accept would only be refused.
        waitFor("1 test failed")
        XCTAssertTrue(element(containing: "the total rounds half up").exists, "the failing test is named")
        XCTAssertTrue(button("Send back to fix").exists)
        XCTAssertFalse(button("Accept result").exists, "a failed check can't be accepted")
        let check = waitFor("Project check — Failed (exit 1)")
        shot("42-result-evidence")
        check.scrollIntoViewIfNeeded(in: app)
        check.tap()
        waitFor("$ npm test")
        waitFor("Exit 1")
        waitFor("AssertionError: expected '$1,204.04' to be '$1,204.05'")
        shot("43-check-output-open")
        // Closed again: open, it pushes the screenshots under the buttons at the bottom.
        check.tap()
        first.tap()
        waitFor("Done")
        shot("44-screenshot-full-screen")
        tap("Done")

        let rates = element(containing: "rates.json")
        rates.scrollIntoViewIfNeeded(in: app)
        rates.tap()
        tap("Read full changes")
        XCTAssertTrue(app.buttons["Copy result link"].waitForExistence(timeout: 5))
        tap("Next")
        waitFor("Canadian dollars")
        tap("Done")
        app.navigationBars.buttons["BackButton"].firstMatch.tap()

        // A comment on a changed line, kept on this phone only (nothing is sent).
        let file = element(containing: "totals.ts")
        file.scrollIntoViewIfNeeded(in: app)
        file.tap()
        let line = element(containing: "Added, line 2")
        XCTAssertTrue(line.waitForExistence(timeout: 20))
        line.tap()
        let field = app.descendants(matching: .any)["Comment"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.typeText("Round each payout to cents before adding, as the test expects.")
        shot("44b-line-comment")
        tap("Save")
        waitFor("Your comment, not sent yet: Round each payout to cents")
        shot("45-draft-comment")

        // iOS closes the app; opened again, the draft is where it was.
        app.terminate()
        launchLocked()
        openTask("Show totals in the payouts list")
        // The evidence loads above the files and moves them down, under the dock.
        tap("Checks and screenshots")
        waitFor("Screenshot: Payouts empty")
        app.swipeUp()
        let again = element(containing: "totals.ts")
        again.scrollIntoViewIfNeeded(in: app)
        again.tap()
        waitFor("Your comment, not sent yet: Round each payout to cents", timeout: 20)
        shot("46-draft-after-restart")
        tap("Send back")
        let feedback = app.descendants(matching: .any)["Optional note"]
        XCTAssertTrue(feedback.waitForExistence(timeout: 10))
        tap("Edit comment")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        XCTAssertTrue((field.value as? String)?.contains("Round each payout to cents") == true)
        tap("Save")
        XCTAssertTrue(feedback.waitForExistence(timeout: 10))
        let revisionNote = "Include a half-cent example in the regression test."
        feedback.tap()
        feedback.typeText(revisionNote)
        XCTAssertEqual(feedback.value as? String, revisionNote)
        XCTAssertFalse(element(containing: "of \(4_000.formatted()) characters").exists)
        shot("46b-send-back")
        tap("Send back")
        XCTAssertTrue(feedback.waitForNonExistence(timeout: 30))
        XCTAssertTrue(app.buttons["Long lines"].waitForNonExistence(timeout: 30))
        waitFor("Show totals in the payouts list")
        shot("46c-revision")

        // A passing check (the demo result) is said once, and still opens to its command.
        launch(["--demo"])
        selectForYou()
        openTask("Cap message size and pace large replies")
        let passed = button("All 42 checks passed")
        XCTAssertTrue(passed.waitForExistence(timeout: 20), "the passed line is the check's openable row")
        passed.scrollIntoViewIfNeeded(in: app)
        passed.tap()
        waitFor("$ npm test")
        waitFor("Exit 0")
        shot("47-passed-check-open")
    }

    /// A result's before and after, from two real saved builds: After shows first, holding the picture shows Before until
    /// the finger lifts, a switch does the same without holding, the lens marks what changed, and the full screen
    /// compares three ways and moves between comparisons.
    func test17bBeforeAndAfter() throws {
        launchLocked()
        openTask("Show totals in the payouts list")
        let picture = app.descendants(matching: .any)["proof.picture"]
        XCTAssertTrue(picture.waitForExistence(timeout: 30))
        waitValue(picture, "After, build #")
        let afterBuild = picture.value as? String ?? ""
        waitFor("still fails on")
        XCTAssertFalse(element(containing: "passes on").exists, "a check that still fails never reads as fixed")
        XCTAssertTrue(app.descendants(matching: .any)["Comparison 1 of 2"].exists, "the page says there is another comparison")
        waitFor("% changed")
        clearPicture(picture)
        shot("proof-1-after")
        // Only the newest build's screen has a total under its list: told by the picture, not by what it's called.
        XCTAssertGreaterThan(dark(picture.screenshot()), 0, "After isn't the picture with the total")

        // Read while the finger is down: a press only returns once it has lifted.
        var held: [String] = []
        let watch = Timer(timeInterval: 0.25, repeats: true) { _ in
            MainActor.assumeIsolated {
                held.append(picture.value as? String ?? "")
            }
        }
        RunLoop.main.add(watch, forMode: .common)
        picture.press(forDuration: 3)
        watch.invalidate()
        XCTAssertTrue(held.contains { $0.hasPrefix("Before") }, "holding didn't show Before: \(held)")
        waitValue(picture, "After")
        XCTAssertGreaterThan(dark(picture.screenshot()), 0, "letting go didn't bring After back")

        // A tap that takes its time still opens it, and is no hold.
        let canvas = app.descendants(matching: .any)["proof.canvas"]
        picture.press(forDuration: 0.15)
        XCTAssertTrue(canvas.waitForExistence(timeout: 10), "a slow tap didn't open it")
        tap("Done")
        XCTAssertTrue(canvas.waitForNonExistence(timeout: 10))

        // A finger that rests on the picture and then drags scrolls the page, and the hold is over.
        let top = picture.frame.minY
        let middle = picture.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
        middle.press(forDuration: 0.4, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: 140)), withVelocity: .slow, thenHoldForDuration: 0.2)
        XCTAssertGreaterThan(picture.frame.minY, top + 60, "the page didn't scroll")
        waitValue(picture, "After")

        // XCTest can return the previous frame during a press. Check the pixels with Before held by the switch.
        let before = app.descendants(matching: .any)["Show before"], lens = app.descendants(matching: .any)["Diff lens"]
        clearPicture(picture)
        before.tap()
        waitValue(picture, "Before, build #")
        XCTAssertNotEqual((picture.value as? String)?.split(separator: "#").last, afterBuild.split(separator: "#").last, "each side names its own build")
        XCTAssertEqual(dark(picture.screenshot()), 0, "Show before didn't show the picture without the total")
        shot("proof-3-before-switch")
        before.tap()
        waitValue(picture, "After")
        XCTAssertGreaterThan(dark(picture.screenshot()), 0, "turning off Show before didn't bring the total back")
        lens.tap()
        XCTAssertTrue(element(containing: "% changed").isHittable, "how much changed is in view beside the lens")
        shot("proof-4-lens")

        tap("Inspect")
        XCTAssertTrue(canvas.waitForExistence(timeout: 10))
        waitValue(canvas, "Wipe, 50% before")
        shot("proof-5-wipe")
        XCTAssertEqual(darkSides(canvas).before, 0, "the wipe's left isn't Before")
        XCTAssertGreaterThan(darkSides(canvas).after, 0, "the wipe's right isn't After")
        // Two fingers zoom; only one moves the divider.
        canvas.pinch(withScale: 2, velocity: 2)
        waitValue(canvas, "Wipe, 50% before")
        shot("proof-8-zoomed")
        canvas.doubleTap()
        canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 0.05, thenDragTo: canvas.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)))
        XCTAssertFalse((canvas.value as? String ?? "").hasPrefix("Wipe, 50% before"), "the divider follows the finger")
        tap("Side by side")
        waitValue(canvas, "Side by side. Before, build #")
        shot("proof-6-side-by-side")
        XCTAssertEqual(darkSides(canvas).before, 0, "the left picture isn't Before")
        XCTAssertGreaterThan(darkSides(canvas).after, 0, "the right picture isn't After")
        app.segmentedControls.buttons["Diff"].tap()
        waitValue(canvas, "Changes highlighted on after")
        shot("proof-7-diff")

        // The page keeps its own copy of the words underneath.
        let reading = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "still fails on"))
        waitCount(reading, 2)
        XCTAssertFalse(button("Previous").isEnabled)
        tap("Next")
        waitFor("Comparison 2 of 2")
        // The build's own two pictures: no check ties them, so nothing says it failed or passed.
        waitCount(reading, 1)
        shot("proof-9-second")
        XCTAssertFalse(button("Next").isEnabled)
        tap("Previous")
        waitCount(reading, 2)
        tap("Done")
        XCTAssertTrue(canvas.waitForNonExistence(timeout: 10))
    }

    /// Each picture that can't be read says so where it goes, and trying again brings it back.
    func test17cPicturesThatDoNotLoad() throws {
        launch(["--demo", "--demo-picture-failure"])
        selectForYou()
        openTask("Cap message size and pace large replies")
        waitFor("Couldn't load the after screenshot")
        waitFor("Couldn't load the before screenshot. Try again")
        XCTAssertFalse(app.descendants(matching: .any)["proof.picture"].exists)
        let retry = app.buttons["Try again to load the after screenshot"]
        retry.scrollIntoViewIfNeeded(in: app)
        shot("proof-10-not-loaded")
        retry.tap()
        waitValue(app.descendants(matching: .any)["proof.picture"], "After, build #")
        waitGone("Couldn't load the")
        waitFor("% changed")

        launch(["--demo", "--demo-preview-refused"])
        selectForYou()
        openTask("Cap message size and pace large replies")
        waitFor("Couldn't load the after screenshot")
        tap("Inspect")
        waitValue(app.descendants(matching: .any)["proof.canvas"], "Wipe, 50% before")
    }

    /// How many points of a sample screen are as dark as its total's words, the darkest thing under its title.
    private func dark(_ screenshot: XCUIScreenshot, x: ClosedRange<Double> = 0...1, y: ClosedRange<Double> = 0...1) -> Int {
        guard let image = screenshot.image.cgImage else { return -1 }
        let width = image.width, height = image.height
        var pixels = [UInt8](repeating: 255, count: width * height)
        pixels.withUnsafeMutableBytes { bytes in
            let context = CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                                    space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
            context?.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        let columns = Int(x.lowerBound * Double(width))..<Int(x.upperBound * Double(width))
        return (Int(y.lowerBound * Double(height))..<Int(y.upperBound * Double(height))).reduce(0) { sum, row in
            sum + pixels[(row * width + columns.lowerBound)..<(row * width + columns.upperBound)].count { $0 < 50 }
        }
    }

    /// The same on each half of the full screen, below the title and clear of the divider and the lines under it.
    private func darkSides(_ canvas: XCUIElement) -> (before: Int, after: Int) {
        let screenshot = canvas.screenshot()
        return (dark(screenshot, x: 0...0.42, y: 0.55...0.85), dark(screenshot, x: 0.58...1, y: 0.55...0.85))
    }

    /// Drags the page until the picture sits just under the title, with its controls below it in view.
    private func clearPicture(_ picture: XCUIElement) {
        let middle = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        for _ in 0..<4 where abs(picture.frame.minY - 130) > 40 {
            middle.press(forDuration: 0.05, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: min(300, max(-300, 130 - picture.frame.minY)))), withVelocity: .slow, thenHoldForDuration: 0.1)
        }
    }

    private func waitCount(_ query: XCUIElementQuery, _ count: Int, file: StaticString = #filePath, line: UInt = #line) {
        let match = XCTNSPredicateExpectation(predicate: NSPredicate(format: "count == %d", count), object: query)
        XCTAssertEqual(XCTWaiter().wait(for: [match], timeout: 20), .completed, "expected \(count), found \(query.count)", file: file, line: line)
    }

    /// Waits until its value starts with these words.
    private func waitValue(_ element: XCUIElement, _ value: String, file: StaticString = #filePath, line: UInt = #line) {
        let match = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value BEGINSWITH %@", value), object: element)
        if XCTWaiter().wait(for: [match], timeout: 20) != .completed {
            dump("value-\(value.prefix(12))")
            XCTFail("expected “\(value)”, found “\(element.value as? String ?? "nothing")”", file: file, line: line)
        }
    }

    /// Decisions are a card stack on For you, with nothing to turn on: right answers after four seconds in which it can
    /// be taken back, left asks what should change, and protected work asks for the passkey first.
    func test18SwipeToDecideJourney() throws {
        launchLocked()
        // All can also show the same title in Queued after the plan is answered.
        let needsYou = app.segmentedControls.firstMatch.buttons["Needs you"]
        XCTAssertTrue(decisionCount.waitForExistence(timeout: 20))
        needsYou.tap()
        shot("48-decisions")

        // Left only opens the sheet. The note goes with the plan it was written for.
        front("Refine mobile filter chips")
        swipeDecision(right: false)
        let note = app.editableField("decision.note")
        XCTAssertTrue(note.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["decision.send"].isEnabled)
        note.tap()
        note.typeText("Keep the filter chips compact on narrow iPhones.")
        shot("49-decision-changes")
        app.buttons["decision.send"].tap()
        XCTAssertTrue(note.waitForNonExistence(timeout: 20), "the changes weren't sent")
        waitGone("Refine mobile filter chips", timeout: 20)

        // Sending the note can require its own passkey. Only the approval should be declined.
        launchLocked(["--soft-passkey-decline-first"])
        needsYou.tap()
        front("Rotate auth signing keys")
        shot("50-decision-passkey")
        swipeDecision(right: true)
        XCTAssertTrue(app.staticTexts["decisions.problem"].waitForExistence(timeout: 15), "a declined passkey says so")
        XCTAssertFalse(app.buttons["decision.undo"].exists)
        XCTAssertTrue(decision.label.contains("Rotate auth signing keys"), "a declined passkey must not approve")
        swipeDecision(right: true)
        waitGone("Rotate auth signing keys", timeout: 30)
        shot("51-decision-approved")

        // Ideas come after Needs you. Set the other decisions aside without answering them.
        let idea = "Show elapsed timer in Deck undo bar"
        func putOff() {
            let aside = app.buttons["decision.aside"].firstMatch
            clearOfDock(aside)
            aside.tap()
            tap("decision.later")
        }
        func showIdea() {
            if !decisionCount.exists { app.swipeDown(velocity: .slow) }
            let heading = decisionCount.label
            let needs = Int(heading.prefix(while: { $0.isNumber })) ?? 0
            for _ in 0..<needs {
                let previous = decision.label
                if previous.contains(idea) || previous.contains("Audit token storage boundary") { break }
                putOff()
                XCTAssertNotEqual(decision.label, previous)
            }
            front(idea)
        }
        showIdea()
        swipeDecision(right: true)
        let undo = app.buttons["decision.undo"]
        XCTAssertTrue(undo.waitForExistence(timeout: 5))
        shot("52-decision-undo")
        undo.tap()
        XCTAssertTrue(undo.waitForNonExistence(timeout: 5))
        front(idea)

        // What was put off stays put off after a restart, until it is asked for.
        let first = decision.label
        putOff()
        launchLocked()
        let later = app.buttons["decisions.later"].firstMatch
        XCTAssertTrue(later.waitForExistence(timeout: 20))
        XCTAssertFalse(decision.exists && decision.label == first, "a restart brought it back")
        XCTAssertFalse(decision.label.contains(idea))
        clearOfDock(later)
        later.tap()
        showIdea()
        clearOfDock(later)
        later.tap()
        XCTAssertFalse(later.exists)
    }

    /// Roadmap Slice 3: 3rd Roadmap tab (grouped list + board pager + quick-add + detail + promote -> TaskDetailView)
    /// and multi-Mac pre-filled Share/Intent draft disambiguation (never silent-submits).
    func test19RoadmapTabBoardQuickAddPromoteAndDraft() throws {
        launchLocked()
        // A filtered run and the Roadmap shard start with A only. test16 removes B in a single shard.
        if !showsMac("Studio A") && !showsMac("Studio B") { try pairSecondMac() }
        if !showsMac("Studio A") { switchToMac("Studio A") }
        waitForMac("Studio A")
        app.openRoadmap()
        waitFor("Show elapsed timer in Deck undo bar", timeout: 30)
        shot("54-iphone-roadmap-list")

        app.buttons["roadmap.filter.button"].tap()
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 10))
        shot("54b-display")
        app.buttons["Done"].tap()

        // Switch to horizontal Board pager.
        let boardButton = app.buttons["Board"].firstMatch
        if boardButton.waitForExistence(timeout: 5) {
            boardButton.tap()
            waitFor("Show elapsed timer in Deck undo bar", timeout: 10)
            shot("55-iphone-roadmap-board")
            let listButton = app.buttons["List"].firstMatch
            if listButton.exists { listButton.tap() }
        }

        // Quick-add composer creates a live Roadmap item on the Mac.
        let addButton = app.buttons["roadmap.add.button"]
        XCTAssertTrue(addButton.waitForExistence(timeout: 10))
        addButton.tap()
        let titleField = app.descendants(matching: .any)["roadmap.quickadd.title"]
        XCTAssertTrue(titleField.waitForExistence(timeout: 10))
        titleField.tap()
        titleField.typeText("Verify iPhone Roadmap quick add")
        shot("55b-quick-add-keyboard")
        app.buttons["roadmap.quickadd.submit"].tap()
        XCTAssertTrue(titleField.waitForNonExistence(timeout: 15))
        waitFor("Verify iPhone Roadmap quick add", timeout: 20)

        // Open item detail and promote -> opens TaskDetailView directly for Gate 2 passkey approval.
        element(containing: "Verify iPhone Roadmap quick add").tap()
        let promoteBtn = app.buttons["roadmap.detail.promote"]
        XCTAssertTrue(promoteBtn.waitForExistence(timeout: 15))
        shot("56-iphone-roadmap-detail")
        promoteBtn.tap()
        let confirmBtn = app.buttons["roadmap.promote.confirm"]
        XCTAssertTrue(confirmBtn.waitForExistence(timeout: 15))
        XCTAssertTrue(confirmBtn.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        shot("56b-promote")
        confirmBtn.tap()
        XCTAssertTrue(confirmBtn.waitForNonExistence(timeout: 15))
        waitFor("Verify iPhone Roadmap quick add", timeout: 25)
        shot("57-iphone-roadmap-promoted-task")

        // Share/Intent draft with two Macs asks which Mac and opens pre-filled composer (never silent-submits).
        launch(["-approvals.unlockOnOpen.v1", "<false/>", "--roadmap-draft", "Shared roadmap draft from Safari"])
        waitFor("Which Mac is this roadmap item for?", timeout: 25)
        shot("58-iphone-roadmap-draft-which-mac")
        let onScreen = app.buttons.matching(NSPredicate(format: "label ENDSWITH %@", "(on screen)")).firstMatch
        XCTAssertTrue(onScreen.waitForExistence(timeout: 10))
        onScreen.tap()
        let prefilled = app.descendants(matching: .any)["roadmap.quickadd.title"]
        XCTAssertTrue(prefilled.waitForExistence(timeout: 15))
        XCTAssertEqual(prefilled.value as? String, "Shared roadmap draft from Safari")
        shot("59-iphone-roadmap-draft-prefilled")
    }

    /// Clearing the stack: more cards than the six a minute that start work, each archived from its press-and-hold menu
    /// without waiting for the last. Alex moved these actions off the swipe, which now answers the card.
    func test20ClearTheListQuickly() throws {
        launchLocked()
        let refusal = app.alerts["Couldn’t change this item"]
        XCTAssertTrue(decisionCount.waitForExistence(timeout: 20))
        var cleared: [String] = []
        for n in 1 ... 20 where cleared.count < 8 {
            guard decision.waitForExistence(timeout: 10) else { break }
            let words = decision.label
            decision.press(forDuration: 0.8)
            let archive = app.buttons["Archive"].firstMatch
            if archive.waitForExistence(timeout: 3) {
                cleared.append(words)
                archive.tap()
            } else {
                // An open question still has a run, so it can't be archived.
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
                let aside = app.buttons["decision.aside"].firstMatch
                clearOfDock(aside)
                aside.tap()
                tap("decision.later")
            }
            let gone = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in !self.decision.exists || self.decision.label != words }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [gone], timeout: 5), .completed, "card \(n) stayed: \(words)")
            if refusal.exists {
                shot("60-archive-refused")
                return XCTFail("archive \(n) was refused: \(refusal.staticTexts.allElementsBoundByIndex.map(\.label))")
            }
        }
        shot("60-list-cleared")
        XCTAssertFalse(refusal.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(Set(cleared).count, 6, "cleared \(cleared)")
        for label in Set(cleared) { XCTAssertTrue(app.buttons[label].waitForNonExistence(timeout: 10), "\(label) is still there") }
    }

    /// Linked work leads For you as one item each. Approving the first, on its own page, brings the next one up.
    func test21ApproveTheFirstItemAndTheNextOneLeads() throws {
        launchLocked()
        openLeadTab()
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        composer.tap()
        composer.typeText("Plan the shop.")
        tap("Send")
        let unblock = app.buttons["lead-unblock"]
        XCTAssertTrue(unblock.waitForExistence(timeout: 60), "the Lead's card names what unblocks the rest")
        XCTAssertFalse(element(containing: "queued").exists, "work that can't start isn't queued")
        shot("61-lead-unblock")

        app.tabBars.buttons["For you"].tap()
        let first = decision
        func leads(_ title: String) -> Bool {
            let there = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in first.exists && first.label.contains(title) }, object: nil)
            return XCTWaiter.wait(for: [there], timeout: 30) == .completed
        }
        XCTAssertTrue(leads("Listing page and booking"), "the plan that holds up the most isn't first")
        XCTAssertFalse(app.buttons["work.task.listing-page"].exists, "the plan is listed once")
        let waiting = app.descendants(matching: .any)["for-you-row-service-listings"].firstMatch
        XCTAssertTrue(scrollToExist(waiting), "what it holds up is listed after it")
        XCTAssertTrue(app.staticTexts["After Listing page and booking"].exists)
        for _ in 0..<8 where !(first.exists && first.isHittable) { app.swipeDown() }
        dump("62-up-first")
        shot("62-up-first")
        for _ in 0..<4 where !first.isHittable { app.swipeDown(velocity: .slow) }
        first.tap()
        // Approved on its own page, under the words being approved.
        waitFor("Listing page and booking works in the shop")
        XCTAssertTrue(app.tabBars.buttons["Threads"].isSelected)
        let approve = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Approve'")).firstMatch
        approve.scrollIntoViewIfNeeded(in: app)
        shot("63-first-item-page")
        approve.tap()
        // The page goes on to the plan that leads next.
        waitFor("Card payments works in the shop", timeout: 30)

        app.tabBars.buttons["For you"].tap()
        XCTAssertTrue(leads("Card payments"), "the next plan doesn't lead")
        XCTAssertFalse(app.staticTexts["After Listing page and booking"].exists, "an approved plan still holds up the rest")
        shot("64-next-leads")
        // The task it holds up says so on its own page, and its link goes back to the plan.
        let held = app.buttons["for-you-row-shop-refunds"]
        XCTAssertTrue(scrollToExist(held))
        clearOfDock(held)
        held.tap()
        waitFor("Waits for Card payments")
        XCTAssertFalse(app.staticTexts["Queued"].exists)
        shot("65-waiting-task")
    }

    /// Linked work is picked like any other: two groups' first tasks, archived together on the real Mac.
    func test21bArchiveLinkedTasksTogether() throws {
        launchLocked()
        openLeadTab()
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        composer.tap()
        composer.typeText("Plan the shop catalog and billing.")
        tap("Send")
        let unblock = app.buttons.matching(NSPredicate(format: "identifier == 'lead-unblock' AND label CONTAINS 'Product catalog'")).firstMatch
        XCTAssertTrue(unblock.waitForExistence(timeout: 60))

        app.tabBars.buttons["For you"].tap()
        let elements = app.descendants(matching: .any)
        // A task a decision holds up keeps its own swipes, and doesn't open.
        let under = elements["for-you-row-catalog-search"].firstMatch
        XCTAssertTrue(front("Product catalog").exists)
        XCTAssertTrue(scrollToExist(under))
        clearOfDock(under)
        under.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: under.coordinate(withNormalizedOffset: CGVector(dx: 0.42, dy: 0.5)))
        XCTAssertTrue(app.buttons["Archive"].firstMatch.waitForExistence(timeout: 5), "it doesn't swipe")
        XCTAssertTrue(app.buttons["Delete"].firstMatch.exists)
        under.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: under.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        XCTAssertTrue(app.buttons["Archive"].firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.tabBars.buttons["For you"].isSelected)
        // The decision itself has them behind a hold: its swipes answer it.
        for _ in 0..<8 where !(decision.exists && decision.isHittable) { app.swipeDown() }
        XCTAssertTrue(decision.label.contains("Product catalog"))
        decision.press(forDuration: 0.8)
        XCTAssertTrue(app.buttons["Archive"].firstMatch.waitForExistence(timeout: 5))
        tap("Select")
        XCTAssertTrue(app.navigationBars["1 selected"].waitForExistence(timeout: 5))
        let held = app.cells.containing(.any, identifier: "work.task.shop-catalog").firstMatch
        let other = app.cells.containing(.any, identifier: "work.task.shop-billing").firstMatch
        XCTAssertTrue(held.exists)
        XCTAssertTrue(held.isSelected, "the held task isn't checked")
        for _ in 0 ..< 4 where !other.exists || other.frame.minY > app.frame.midY { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(other.exists)
        XCTAssertFalse(other.isSelected, "one hold checked two groups")
        other.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0)).withOffset(CGVector(dx: 0, dy: 24)).tap()
        XCTAssertTrue(app.navigationBars["2 selected"].waitForExistence(timeout: 5))
        XCTAssertTrue(other.isSelected)
        shot("66-linked-selected")
        app.buttons["Archive (2)"].tap()
        XCTAssertTrue(app.navigationBars["2 selected"].waitForNonExistence(timeout: 5))
        for title in ["After Product catalog", "After Subscription billing"] {
            XCTAssertTrue(app.staticTexts[title].waitForNonExistence(timeout: 20), "an archived plan still holds up the rest")
        }
        XCTAssertFalse(app.alerts.firstMatch.waitForExistence(timeout: 5), "archiving failed")
        shot("67-linked-archived")

        // The Mac filed them: a new launch reads them from Archived.
        app.terminate()
        launchLocked()
        app.buttons["More"].firstMatch.tap()
        tap("Archived")
        for task in ["shop-catalog", "shop-billing"] {
            XCTAssertTrue(elements["work.task." + task].firstMatch.waitForExistence(timeout: 20), "\(task) isn't in Archived")
        }
        shot("68-linked-in-archived")
    }

    // MARK: A day of real work, with real agents (E2E_REAL=1 and a real-agent Mac; skipped otherwise)

    /// Words on screen within `timeout`, any of them; how long they took goes to the run's timings file.
    @discardableResult
    private func realWait(_ step: String, _ texts: [String], timeout: TimeInterval, from start: Date = Date()) -> Bool {
        let deadline = start.addingTimeInterval(timeout)
        while Date() < deadline {
            if texts.contains(where: { element(containing: $0).exists }) { realTime(step, Date().timeIntervalSince(start), ok: true); return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }
        realTime(step, timeout, ok: false); dump("real-\(step)"); shot("real-\(step)-missed")
        return false
    }

    private func realTime(_ step: String, _ seconds: TimeInterval, ok: Bool) {
        guard let out = ProcessInfo.processInfo.environment["E2E_OUT"] else { return }
        let line = "\(ok ? "ok  " : "MISS") \(step) \(Int(seconds.rounded())) s\n"
        let url = URL(fileURLWithPath: out).appendingPathComponent("real-timings.txt")
        try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
        if let handle = try? FileHandle(forWritingTo: url) { handle.seekToEndOfFile(); handle.write(Data(line.utf8)); try? handle.close() }
        else { try? Data(line.utf8).write(to: url) }
    }

    /// The chat's Stop button gone: the agent has finished.
    private func realWaitDone(_ step: String, timeout: TimeInterval, from start: Date) -> Bool {
        let stop = app.buttons["Stop"].firstMatch
        _ = stop.waitForExistence(timeout: 5)
        let deadline = start.addingTimeInterval(timeout)
        while Date() < deadline {
            if !stop.exists { realTime(step, Date().timeIntervalSince(start), ok: true); return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }
        realTime(step, timeout, ok: false); dump("real-\(step)"); shot("real-\(step)-missed")
        return false
    }

    private func realSend(_ text: String) {
        let field = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"].exists ? app.textFields["Message"] : app.descendants(matching: .any)["Message"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20), "no composer")
        field.tap()
        field.typeText(text)
        // While an answer runs the button is Queue message; it turns back into Send the moment the answer ends.
        let queue = app.buttons["Queue message"].firstMatch, send = app.buttons["Send"].firstMatch
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline {
            if queue.exists && queue.isHittable { queue.tap(); return }
            if send.exists && send.isHittable && send.isEnabled { send.tap(); return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        XCTFail("neither Send nor Queue message could be tapped")
    }

    func test90RealAgentDay() throws {
        guard ProcessInfo.processInfo.environment["E2E_REAL"] == "1" else { throw XCTSkip("needs a real-agent Mac (E2E_REAL=1)") }
        launchLocked()
        openLeadTab()
        var misses = 0
        // 1. A question about the code.
        var at = Date()
        realSend("Where is sales tax worked out in this project, and what rate does it use? Give the file.")
        if !realWait("lead-code-answer", ["tax.js"], timeout: 240, from: at) { misses += 1 }
        shot("real-01-lead-code")
        // 2. A web question, and a second message while it is answering.
        at = Date()
        realSend("Look online: what is the newest version of the npm package vitest? Give the version and the page.")
        RunLoop.current.run(until: Date().addingTimeInterval(4))
        shot("real-02a-lead-working")
        realSend("Also say when that version came out.")
        if !realWait("lead-web-answer", ["npmjs", "github.com", "vitest.dev"], timeout: 300, from: at) { misses += 1 }
        shot("real-02-lead-web")
        // 3. Hand the fix to a coding agent from the Lead, then follow it in its own chat.
        at = Date()
        realSend("Start a chat with Claude in this project: one test fails, find the bug, fix it, and run the tests.")
        if !realWait("lead-offers-chat", ["Start a chat with", "Start chat"], timeout: 240, from: at) { misses += 1 }
        shot("real-03a-chat-card")
        let start = button("Start chat")
        if start.waitForExistence(timeout: 10) { start.tap() }
        at = Date()
        if !realWait("chat-first-words", ["Claude has your message"], timeout: 120, from: at) { misses += 1 }
        shot("real-03b-chat-working")
        if !realWaitDone("chat-fix-done", timeout: 420, from: at) { misses += 1 }
        shot("real-03c-chat-done")
        // 4. A follow-up in that chat, then a long job stopped, then picked up again.
        at = Date()
        realSend("In two sentences, what did you change and why?")
        if !realWait("chat-follow-up", ["qty", "quantity"], timeout: 240, from: at) || !realWaitDone("chat-follow-up-done", timeout: 240, from: at) { misses += 1 }
        shot("real-04-chat-follow-up")
        realSend("Go through every file in this project one at a time and write a long, detailed review of each.")
        RunLoop.current.run(until: Date().addingTimeInterval(10))
        let stop = app.buttons["Stop"].firstMatch
        if stop.waitForExistence(timeout: 20) { stop.tap(); at = Date()
            if !realWait("chat-stopped", ["You stopped", "Stopped", "stopped"], timeout: 60, from: at) { misses += 1 }
        } else { realTime("chat-stop-button", 20, ok: false); misses += 1 }
        shot("real-05-chat-stopped")
        at = Date()
        realSend("Keep going, but only tax.js, in one sentence.")
        if !realWait("chat-resume", ["tax"], timeout: 240, from: at) { misses += 1 }
        shot("real-06-chat-resumed")
        XCTAssertEqual(misses, 0, "real-agent steps missed: see real-timings.txt and the real-* screenshots")
    }
}

// A two-line value still fits inside the same tap target. Measure what was drawn.
private struct ModelInk {
    let image: CGImage
    let scale: CGFloat
    let dark: Bool

    struct Sample {
        var bounds = CGRect.null
        var lightest = 0
        var darkest = 255
        var shape: UInt64 = 0
    }

    func sample(_ frame: CGRect, logo: Bool = false) throws -> Sample {
        let box = frame.applying(CGAffineTransform(scaleX: scale, y: scale)).integral
        let crop = try XCTUnwrap(image.cropping(to: box))
        let w = crop.width, h = crop.height
        // Claude and Gemini contrast with the sheet in color but disappear at the text's grayscale cutoff.
        let stride = logo ? 4 : 1
        let space = logo ? CGColorSpaceCreateDeviceRGB() : CGColorSpaceCreateDeviceGray()
        let format = logo ? CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue
                          : CGImageAlphaInfo.none.rawValue
        let context = try XCTUnwrap(CGContext(data: nil, width: w, height: h, bitsPerComponent: 8,
                                              bytesPerRow: w * stride, space: space, bitmapInfo: format))
        context.draw(crop, in: CGRect(x: 0, y: 0, width: w, height: h))
        let bytes = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
        defer { withExtendedLifetime(context) {} }
        var result = Sample()
        var left = w, right = -1, top = h, bottom = -1
        for y in 0..<h {
            for x in 0..<w {
                let offset = (y * w + x) * stride
                var ink = bytes[offset]
                if logo {
                    let green = bytes[offset + 1], blue = bytes[offset + 2]
                    ink = dark ? max(ink, green, blue) : min(ink, green, blue)
                }
                result.lightest = max(result.lightest, Int(ink))
                result.darkest = min(result.darkest, Int(ink))
                guard dark ? ink > 145 : ink < 110 else { continue }
                left = min(left, x)
                right = max(right, x)
                top = min(top, y)
                bottom = max(bottom, y)
                result.shape |= 1 << ((8 * y / h) * 8 + 8 * x / w)
            }
        }
        if right >= left {
            result.bounds = CGRect(x: box.minX + CGFloat(left), y: box.minY + CGFloat(top),
                                   width: CGFloat(right - left + 1), height: CGFloat(bottom - top + 1))
                .applying(CGAffineTransform(scaleX: 1 / scale, y: 1 / scale))
        }
        return result
    }
}

final class HomeJourneyUITests: JourneyCase {
    private var taps = 0

    private func open(_ state: String, draft: Bool = false) {
        // A launch argument would fix the destination, and a tap on Task couldn't change it.
        launch(["--demo", "--debug-state", state] + (draft ? ["--screen", "home-task"] : ["-home.destination", "lead"]))
        taps = 0
    }

    private func press(_ id: String, scroll: Bool = true) {
        let control = app.buttons[id].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 10), id)
        if scroll && !control.isHittable { control.scrollIntoViewIfNeeded(in: app) }
        var previous: CGRect?
        func settled() -> Bool {
            guard control.exists, control.isEnabled, control.isHittable else { previous = nil; return false }
            let frame = control.frame
            defer { previous = frame }
            return !frame.isEmpty && previous == frame
        }
        let stable = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in settled() }, object: nil)
        guard XCTWaiter.wait(for: [stable], timeout: 10) == .completed else {
            XCTFail("Control did not settle: \(id)")
            return
        }
        control.tap()
        taps += 1
    }

    /// Each card at 390 pt and default text, before any scroll: `id` has to end above the message box.
    @discardableResult
    private func openHero(_ state: String, _ id: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        launch(["--demo", "--debug-state", state, "--home-width-390", "-home.destination", "lead",
                "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.large.rawValue])
        taps = 0
        let control = app.descendants(matching: .any)[id].firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 10), id, file: file, line: line)
        XCTAssertTrue(control.wait(for: \.isHittable, toEqual: true, timeout: 10), id, file: file, line: line)
        XCTAssertEqual(app.navigationBars["For you"].firstMatch.frame.width, 390, accuracy: 1, file: file, line: line)
        let box = min(app.editableField("work.prompt").frame.minY, app.buttons["lead.model"].firstMatch.frame.minY)
        XCTAssertLessThanOrEqual(control.frame.maxY, box, "\(id) is under the message box", file: file, line: line)
        return control
    }

    private func assertInk(_ screenshot: XCUIScreenshot, contrast: Int = 100,
                           file: StaticString = #filePath, line: UInt = #line) {
        guard let image = screenshot.image.cgImage else {
            XCTFail("Missing screenshot", file: file, line: line)
            return
        }
        let width = image.width, height = image.height
        guard width > 0, height > 0 else { return XCTFail("Empty screenshot", file: file, line: line) }
        var pixels = [UInt8](repeating: 0, count: width * height)
        pixels.withUnsafeMutableBytes { bytes in
            let context = CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                    bytesPerRow: width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
            context?.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        // An opaque toolbar can hide the label without changing its accessibility frame.
        let background = Int(pixels.sorted()[pixels.count / 2])
        let ink = pixels.count { abs(Int($0) - background) >= contrast }
        XCTAssertGreaterThan(ink, min(width, 4 * height) * height / 25, "No visible lettering", file: file, line: line)
    }

    func testDecisionHeadingClearsTheRoundedRow() {
        let row = app.cells.containing(.button, identifier: "decision.card").firstMatch
        func check(_ notice: XCUIElement? = nil, line: UInt = #line) {
            XCTAssertTrue(row.exists, line: line)
            guard let screen = app.screenshot().image.cgImage else { return XCTFail("Missing screen", line: line) }
            let scale = CGFloat(screen.width) / app.frame.width
            // Shared edges can differ in the last bits of a point. Compare the pixels the phone draws.
            func pixel(_ point: CGFloat) -> CGFloat { (point * scale).rounded() }
            let card = row.frame
            let count = decisionCount
            XCTAssertEqual(count.label, "1 needs you", line: line)
            let labels: [XCUIElement?] = [count, notice]
            for text in labels.compactMap({ $0 }) {
                // The cell clips its leading corner even when the accessibility label is complete.
                let frame = text.frame
                XCTAssertLessThanOrEqual(pixel(frame.maxY), pixel(card.minY), "Inside the rounded cell", line: line)
                XCTAssertGreaterThanOrEqual(pixel(frame.minX), pixel(card.minX), line: line)
                XCTAssertLessThanOrEqual(pixel(frame.maxX), pixel(card.maxX), line: line)
                assertInk(text.screenshot(), line: line)
            }
            if let notice { XCTAssertLessThanOrEqual(pixel(count.frame.maxY), pixel(notice.frame.minY), line: line) }
        }
        for size in [UIContentSizeCategory.large, .accessibilityExtraExtraExtraLarge] {
            launch(["--demo", "--debug-state", "replanned", "-home.destination", "lead",
                    "--scheme", size == .large ? "light" : "dark",
                    "-UIPreferredContentSizeCategoryName", size.rawValue])
            XCTAssertTrue(decision.waitForExistence(timeout: 10))
            check()
            notify_post("dev.toolroll.demo.step")
            pullToRefresh()
            let changed = app.staticTexts["decisions.changed"]
            XCTAssertTrue(changed.waitForExistence(timeout: 15))
            check(changed)
            shot("heading-changed-" + size.rawValue)

            // The middle of a large-text card can be below the screen.
            let start = decision.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0))
                .withOffset(CGVector(dx: 0, dy: 24))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 260, dy: 0)))
            XCTAssertTrue(app.buttons["decision.undo"].waitForExistence(timeout: 5))
            app.tabBars.buttons["Threads"].tap()
            app.tabBars.buttons["For you"].tap()
            let problem = app.staticTexts["decisions.problem"]
            XCTAssertTrue(problem.waitForExistence(timeout: 10))
            check(problem)
            shot("heading-problem-" + size.rawValue)
        }
    }

    func testSlimHeader() {
        for width in [390, 375, 320] {
            for size in [UIContentSizeCategory.large, .extraExtraExtraLarge, .accessibilityExtraExtraExtraLarge] {
                launch(["--demo", "--debug-state", "three", "--home-width-\(width)",
                        "-UIPreferredContentSizeCategoryName", size.rawValue])
                let place = "\(width), \(size.rawValue)"
                let bar = app.navigationBars["For you"].firstMatch
                let more = bar.buttons["More"].firstMatch
                XCTAssertTrue(more.waitForExistence(timeout: 10), place)
                XCTAssertTrue(bar.frame.contains(more.frame), place)
                XCTAssertEqual(bar.frame.width, CGFloat(width), accuracy: 1, place)
                // One standard row: scope, Needs you / All segmented control, and More live in the single bar.
                XCTAssertLessThanOrEqual(bar.frame.height, 54, place)
                let title = bar.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "For you"))
                    .allElementsBoundByIndex
                XCTAssertFalse(title.isEmpty, "VoiceOver has no name for the screen at \(place)")
                let scope = bar.descendants(matching: .any)["home.scope"].firstMatch
                XCTAssertTrue(scope.waitForExistence(timeout: 5), place)
                XCTAssertTrue(bar.frame.contains(scope.frame), place)
                assertInk(scope.screenshot(), contrast: 50)
                let filter = bar.segmentedControls.firstMatch
                XCTAssertTrue(filter.waitForExistence(timeout: 5), place)
                assertInk(filter.screenshot(), contrast: 50)
                XCTAssertGreaterThanOrEqual(filter.frame.minX, scope.frame.maxX - 2, place)
                XCTAssertLessThanOrEqual(filter.frame.maxX, more.frame.minX + 2, place)

                let hero = decisionCount
                XCTAssertTrue(hero.waitForExistence(timeout: 10), place)
                XCTAssertGreaterThanOrEqual(hero.frame.minY, bar.frame.maxY, place)
                XCTAssertLessThanOrEqual(hero.frame.minY - bar.frame.maxY, 36, "Empty space over the first card at \(place)")
                if width == 390 && size == .large {
                    more.tap()
                    XCTAssertTrue(app.buttons["Pages"].firstMatch.waitForExistence(timeout: 5), "Pages missing from More menu at \(place)")
                    app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.5)).tap()
                }
                shot("home-\(width)-\(size.rawValue)")
                if width == 390 {
                    app.swipeUp()
                    XCTAssertEqual(bar.frame.height, 54, accuracy: 10, "The bar stays one row while scrolling")
                    shot("home-\(width)-\(size.rawValue)-scrolled")
                }
            }
        }
    }

    /// The gray level of a control's fill, just inside its leading edge.
    private func fill(_ element: XCUIElement) -> Int {
        guard let image = element.screenshot().image.cgImage else { return -1 }
        var pixel: UInt8 = 0
        let context = CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 1,
                                space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
        let scale = CGFloat(image.width) / element.frame.width
        context?.draw(image, in: CGRect(x: -4 * scale, y: -CGFloat(image.height) / 2, width: CGFloat(image.width), height: CGFloat(image.height)))
        return Int(pixel)
    }

    func testForYouComposer() {
        // Asked of the app: the simulator doesn't always follow the test's change to dark.
        for scheme in ["light", "dark"] {
            for width in [390, 320] {
                launch(["--demo", "--debug-state", "quiet", "--home-width-\(width)", "--scheme", scheme, "-home.destination", "lead",
                        "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.large.rawValue])
                let place = "\(width), \(scheme)"
                let prompt = app.editableField("work.prompt")
                XCTAssertTrue(prompt.wait(for: \.isHittable, toEqual: true, timeout: 10))
                XCTAssertGreaterThan(prompt.frame.width, CGFloat(width) - 80, "The words don't get a line of their own at \(place)")
                let send = app.buttons["home.send"].firstMatch
                XCTAssertLessThanOrEqual(prompt.frame.maxY, send.frame.minY + 1, "Send shares the words' line at \(place)")
                if width == 390 {
                    let lead = app.buttons["home.lead"].firstMatch, task = app.buttons["home.task"].firstMatch
                    XCTAssertTrue(lead.isSelected && !task.isSelected)
                    XCTAssertTrue(app.buttons["home.workflow"].firstMatch.isHittable)
                    let paper = scheme == "dark" ? 0 : 255
                    XCTAssertGreaterThan(abs(fill(lead) - paper), abs(fill(task) - paper) + 100, "The chosen chip is not the strongest at \(place)")
                } else {
                    XCTAssertEqual(app.descendants(matching: .any)["home.mode"].firstMatch.value as? String, "Lead")
                }

                let model = app.buttons["lead.model"].firstMatch
                let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "GPT-6.3 Astra, Auto"), object: model)
                XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 10), .completed)
                XCTAssertGreaterThanOrEqual(min(model.frame.width, model.frame.height), 43)
                XCTAssertEqual(model.frame.midY, send.frame.midY, accuracy: 2)
                XCTAssertLessThanOrEqual(model.frame.maxX, send.frame.minX + 1)
                shot("composer-\(width)-\(scheme)")
            }
            launch(["--demo", "--debug-state", "three", "--scheme", scheme, "-home.destination", "lead",
                    "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.large.rawValue])
            let prompt = app.editableField("work.prompt")
            XCTAssertTrue(prompt.wait(for: \.isHittable, toEqual: true, timeout: 10))
            shot("composer-\(scheme)")
            let line = prompt.frame.height
            prompt.tap()
            prompt.typeText("Ask Codex to round refunds once per order, and test it with two gift cards")
            XCTAssertGreaterThan(prompt.frame.height, line + 10, "The box doesn't grow with the words in \(scheme)")
            let send = app.buttons["home.send"].firstMatch
            XCTAssertTrue(send.isHittable && send.isEnabled)
            let model = app.buttons["lead.model"].firstMatch
            XCTAssertLessThanOrEqual(model.frame.height, send.frame.height + 8, "The model picker covers the inbox while typing")
            shot("composer-writing-\(scheme)")
            let close = app.buttons["Dismiss keyboard"].firstMatch
            XCTAssertTrue(close.waitForExistence(timeout: 5), "Nothing closes the keyboard in \(scheme)")
            close.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        }
        for (state, id) in [("failure", "decision.main"), ("merge-ready", "decision.main"), ("plan", "decision.main")] {
            launch(["--demo", "--debug-state", state, "--home-width-390", "--scheme", "light", "-home.destination", "lead",
                    "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue])
            let prompt = app.editableField("work.prompt")
            XCTAssertTrue(prompt.wait(for: \.isHittable, toEqual: true, timeout: 10))
            let screen = app.windows.firstMatch.frame
            XCTAssertGreaterThan(prompt.frame.minY, screen.height * 0.68, "The message box takes the screen at the largest text")
            let mode = app.descendants(matching: .any)["home.mode"].firstMatch
            XCTAssertEqual(mode.value as? String, "Lead")
            XCTAssertEqual(mode.frame.midY, app.buttons["home.send"].firstMatch.frame.midY, accuracy: 4)
            shot("largest-" + state)
            let button = app.descendants(matching: .any)[id].firstMatch
            for _ in 0..<6 where !(button.exists && button.isHittable && button.frame.maxY <= prompt.frame.minY) { app.swipeUp(velocity: .slow) }
            XCTAssertTrue(button.isHittable && button.frame.maxY <= prompt.frame.minY, "\(id) cannot be reached at the largest text")
            shot("largest-" + state + "-action")
        }
    }

    private var modelRows: [XCUIElement] {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "lead.pick.")).allElementsBoundByIndex
    }

    private func openModels(_ scheme: String, lead: Bool = false, largest: Bool = false) throws {
        let size: UIContentSizeCategory = largest ? .accessibilityExtraExtraExtraLarge : .large
        let destination = lead ? ["--lead-tab"] : ["--debug-state", "quiet", "-home.destination", "lead"]
        let failOnce = lead && !largest ? ["--demo-lead-save-failure"] : []
        launch(["--demo", "--scheme", scheme, "-UIPreferredContentSizeCategoryName", size.rawValue] + destination + failOnce)
        taps = 0
        press("lead.model")
        let selected = app.buttons["lead.pick.codex-subscription.gpt-6.3-astra"].firstMatch
        XCTAssertTrue(selected.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(selected.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(selected.isSelected)
        let effort = app.buttons["lead.effort"].firstMatch
        let done = app.buttons["lead.done"].firstMatch
        XCTAssertEqual(effort.value as? String, "Auto")
        let name = (lead ? "lead-models" : "home-models") + (scheme == "dark" ? "-dark" : "") + (largest ? "-largest" : "")
        shot(name)
        let image = try XCTUnwrap(app.screenshot().image.cgImage)
        let ink = ModelInk(image: image, scale: CGFloat(image.width) / app.frame.width, dark: scheme == "dark")
        let value = try ink.sample(effort.frame).bounds
        XCTAssertFalse(value.isNull)
        XCTAssertTrue(effort.isHittable && done.isHittable)
        XCTAssertGreaterThanOrEqual(effort.frame.height, minimumTouchTarget)
        XCTAssertGreaterThanOrEqual(done.frame.height, minimumTouchTarget)
        XCTAssertGreaterThanOrEqual(done.frame.width, minimumTouchTarget)
        XCTAssertFalse(modelRows.contains { $0.label.contains("$") })
        if largest {
            XCTAssertGreaterThan(value.height, 23)
            XCTAssertGreaterThanOrEqual(effort.frame.minY, done.frame.maxY - 1)
            XCTAssertLessThanOrEqual(effort.frame.maxY, selected.frame.minY + 1)
            XCTAssertLessThanOrEqual(value.height, done.frame.height)
            let frame = selected.frame
            let mark = try ink.sample(CGRect(x: frame.minX, y: frame.midY - 18, width: 36, height: 36), logo: true)
            XCTAssertGreaterThan(mark.bounds.width, 10)
            XCTAssertLessThanOrEqual(mark.bounds.width, 28)
            let title = try ink.sample(CGRect(x: frame.minX + 40, y: frame.minY,
                                              width: frame.width - 112, height: frame.height)).bounds
            XCTAssertFalse(title.isNull)
            XCTAssertGreaterThan(title.minY, frame.minY + 4)
            XCTAssertLessThan(title.maxY, frame.maxY - 4)
            if frame.width < 400 { XCTAssertGreaterThan(title.height, 53, "The model name must wrap") }
            if lead {
                press("lead.effort")
                press("lead.effort.persistent")
                let persistent = effort.staticTexts["Persistent"].firstMatch
                XCTAssertTrue(persistent.waitForExistence(timeout: 5))
                XCTAssertTrue(effort.wait(for: \.isEnabled, toEqual: true, timeout: 5))
                XCTAssertTrue(effort.frame.insetBy(dx: -1, dy: -1).contains(persistent.frame))
                XCTAssertTrue(selected.isSelected)
                shot("lead-models-largest-persistent")
                press("lead.done")
                let chip = app.buttons["lead.model"].firstMatch
                XCTAssertTrue(chip.wait(for: \.isHittable, toEqual: true, timeout: 5))
                XCTAssertEqual(chip.value as? String, "GPT-6.3 Astra, Persistent")
                XCTAssertGreaterThan(chip.frame.height, 48)
                shot("lead-largest-persistent")
            }
            return
        }
        XCTAssertLessThanOrEqual(value.height, 23, "Effort wrapped")
        XCTAssertGreaterThan(value.width, 45, "The word or its arrows are clipped")
        XCTAssertGreaterThanOrEqual(value.minX - effort.frame.minX, 8)
        XCTAssertGreaterThanOrEqual(effort.frame.maxX - value.maxX, 8)
        XCTAssertGreaterThanOrEqual(effort.frame.minY, done.frame.maxY)
        XCTAssertEqual(effort.frame.maxX, done.frame.maxX, accuracy: 1)
        let heading = app.staticTexts["Lead's model"].firstMatch
        XCTAssertEqual(heading.frame.midY, done.frame.midY, accuracy: 2)
        XCTAssertGreaterThanOrEqual(selected.frame.minY - effort.frame.maxY, 20, "The list needs room below Effort")
        let more = app.buttons["lead.more"].firstMatch
        XCTAssertTrue(more.isHittable)
        XCTAssertGreaterThanOrEqual(more.frame.height, minimumTouchTarget)
        XCTAssertEqual(more.label, "More models")
        XCTAssertFalse(more.images["chevron.down"].exists)
        XCTAssertFalse(selected.images["checkmark"].exists)
        let edges = try ink.sample(more.frame).bounds
        XCTAssertEqual(try ink.sample(heading.frame).bounds.minX, edges.minX, accuracy: 2)
        XCTAssertEqual(done.frame.maxX, more.frame.maxX - 8, accuracy: 1)
        // The check mark is in the accent color, which the grayscale cutoff misses.
        XCTAssertEqual(try ink.sample(selected.frame, logo: true).bounds.maxX, edges.maxX, accuracy: 2)
        try checkModelRows(ink, column: more.frame)
    }

    private func checkModelRows(_ ink: ModelInk, column: CGRect) throws {
        let rows = modelRows
        XCTAssertEqual(rows.count, 8)
        var marks = [String: UInt64]()
        for row in rows {
            let agent = String(row.label.prefix { $0 != "," })
            let frame = row.frame
            XCTAssertTrue(row.isHittable, row.label)
            XCTAssertLessThanOrEqual(frame.height, 48, row.label)
            XCTAssertGreaterThanOrEqual(frame.height, minimumTouchTarget, row.label)
            XCTAssertEqual(frame.minX, column.minX, accuracy: 1)
            XCTAssertEqual(frame.maxX, column.maxX, accuracy: 1)
            let logo = try ink.sample(CGRect(x: frame.minX + 6, y: frame.midY - 11, width: 22, height: 22), logo: true)
            XCTAssertGreaterThan(logo.bounds.width, 8, agent)
            XCTAssertGreaterThan(logo.bounds.height, 8, agent)
            // Some vector marks have transparent tips inside the same 16-point column, 8 points into the row.
            XCTAssertEqual(logo.bounds.midX, column.minX + 16, accuracy: 1, agent)
            marks[agent] = logo.shape
            let blank = try ink.sample(CGRect(x: frame.maxX - 44, y: frame.minY + 4, width: 12, height: frame.height - 8))
            // The chosen row has a fill of its own, a step up from the sheet.
            XCTAssertTrue(ink.dark ? blank.lightest < (row.isSelected ? 64 : 50) : blank.darkest > 230, row.label)
            XCTAssertLessThanOrEqual(blank.lightest - blank.darkest, 2, "Page visible behind \(row.label)")
        }
        XCTAssertEqual(Set(marks.keys), ["Claude", "Codex", "Gemini", "Grok", "OpenRouter"])
        XCTAssertEqual(Set(marks.values).count, 5, "Expected distinct provider logos")
    }

    func testForYouModel() throws {
        try openModels("light")
        press("lead.effort")
        press("lead.effort.high")
        let menu = app.buttons["lead.model"].firstMatch
        let saved = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "GPT-6.3 Astra, High"), object: menu)
        XCTAssertEqual(XCTWaiter.wait(for: [saved], timeout: 5), .completed)
        XCTAssertEqual(taps, 3)

        press("lead.model")
        press("lead.more")
        let older = app.buttons["lead.pick.gemini-subscription.gemini-2.5-flash-lite"].firstMatch
        XCTAssertTrue(older.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertFalse(modelRows.contains { $0.label.contains("$") })
        XCTAssertFalse(app.buttons["lead.more"].exists)
        shot("home-models-open")
        try openModels("dark")
        try openModels("light", lead: true)
        press("lead.effort")
        XCTAssertEqual(app.buttons["lead.effort.auto"].label, "Auto")
        XCTAssertFalse(app.buttons["lead.effort.auto"].images["checkmark"].exists)
        press("lead.effort.persistent")
        let error = app.staticTexts["lead.failure"].firstMatch
        XCTAssertTrue(error.waitForExistence(timeout: 5))
        let original = app.buttons["lead.pick.codex-subscription.gpt-6.3-astra"].firstMatch
        XCTAssertTrue(original.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(original.isSelected)
        XCTAssertEqual(app.buttons["lead.effort"].value as? String, "Auto")
        shot("lead-models-retry")
        press("lead.pick.codex-subscription.gpt-6.1-terra")
        XCTAssertTrue(original.waitForNonExistence(timeout: 5))
        let retried = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "GPT-6.1 Terra, Auto"), object: menu)
        XCTAssertEqual(XCTWaiter.wait(for: [retried], timeout: 5), .completed)
        press("lead.model")
        XCTAssertTrue(app.buttons["lead.pick.codex-subscription.gpt-6.1-terra"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertFalse(error.exists)
        try openModels("light", largest: true)
        try openModels("dark", lead: true, largest: true)
    }

    func testForYouActions() {
        openHero("three", "decision.main")
        XCTAssertEqual(decisionCount.label, "3 need you")
        shot("home-three")
        openHero("decision", "decision.main")
        XCTAssertEqual(decisionCount.label, "1 needs you")
        shot("home-question")
        press("decision.main", scroll: false)
        waitFor("Answered: Whole order")
        XCTAssertTrue(app.staticTexts["Nothing needs you"].waitForExistence(timeout: 10))
        XCTAssertEqual(taps, 1)

        openHero("failure", "decision.main")
        XCTAssertEqual(app.buttons["decision.main"].label, "Open")
        shot("home-failure")
        openHero("quiet", "decisions.count")
        XCTAssertEqual(decisionCount.label, "Nothing needs you")
        shot("home-quiet")
        openHero("running", "agent.run-41")
        shot("home-running")

        let approve = openHero("plan", "decision.main")
        let changes = app.buttons["decision.aside"].firstMatch
        XCTAssertTrue(changes.isHittable)
        XCTAssertEqual(approve.frame.midY, changes.frame.midY, accuracy: 2)
        XCTAssertTrue(decision.label.contains("People who return after a day may need to sign in again."), "the risk isn't on the card")
        shot("home-plan")
        press("decision.main", scroll: false)
        waitFor("Plan approved")
        XCTAssertTrue(app.staticTexts["Nothing needs you"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["decision.undo"].waitForNonExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["decisions.problem"].exists)
        XCTAssertEqual(taps, 1)

        openHero("merge-ready", "decision.main")
        XCTAssertEqual(app.buttons["decision.main"].label, "Merge")
        shot("home-merge")
        // The pictures of it are a tap away, before anything is merged.
        decision.tap()
        waitFor("Before and after")
        openHero("merge-ready", "decision.main")
        press("decision.main", scroll: false)
        waitFor("Merging")
        XCTAssertTrue(app.buttons["decision.undo"].waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Nothing needs you"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["decisions.problem"].exists)
        XCTAssertEqual(taps, 1)

        for steer in [false, true] {
            open("running")
            press("agent.run-41")
            if steer {
                XCTAssertTrue(app.textFields["agent.note"].waitForExistence(timeout: 10))
                app.typeText("Check the reconnect case first.")
            }
            press(steer ? "agent.send" : "agent.stop")
            waitFor(steer ? "Note sent" : "Stop requested")
            XCTAssertEqual(taps, 2)
        }

        open("quiet", draft: true)
        waitFor("Nothing needs you")
        press("home.task")
        press("home.send")
        waitFor("Started · Open thread")
        XCTAssertTrue(app.buttons["home.receipt"].exists)
        XCTAssertEqual(taps, 2)
    }

    /// A swipe let go early changes nothing, and right after it every button works on the first press, and only that one.
    func testCardButtonsAfterASwipeLetGo() {
        let note = app.descendants(matching: .any)["decision.note"].firstMatch, undo = app.buttons["decision.undo"]
        for (state, id, result) in [
            ("plan", "decision.main", "Plan approved"), ("plan", "decision.aside", ""),
            ("decision", "decision.main", "Answered: Whole order"), ("decision", "decision.aside", ""),
            ("merge-ready", "decision.main", "Merging"), ("merge-ready", "decision.aside", ""),
            ("failure", "decision.main", "Threads"),
        ] {
            for distance in [30.0, -30.0] {
                // Let go on the words, and on the button itself.
                for touch in ["decision.card", id] {
                    let button = openHero(state, id), words = decision.label, place = decision.frame
                    let start = app.buttons[touch].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                    start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: distance, dy: 0)),
                                withVelocity: .slow, thenHoldForDuration: 0.2)
                    let name = "\(state) \(id) after \(distance) on \(touch)"
                    XCTAssertTrue(app.tabBars.buttons["For you"].isSelected && decision.exists, "\(name): the drag opened it")
                    XCTAssertEqual(decision.label, words, name)
                    XCTAssertFalse(undo.exists || note.exists || app.buttons["decision.later"].exists, "\(name): the drag pressed something")
                    XCTAssertEqual(decision.frame.minX, place.minX, accuracy: 1, "\(name): the card didn't go back")

                    button.tap()
                    if id == "decision.aside" {
                        XCTAssertTrue(app.buttons["decision.later"].waitForExistence(timeout: 5), "\(name): the press did nothing")
                        XCTAssertFalse(undo.exists, "\(name): it also answered")
                    } else if result == "Threads" {
                        XCTAssertTrue(app.tabBars.buttons[result].wait(for: \.isSelected, toEqual: true, timeout: 5), "\(name): the press did nothing")
                    } else {
                        XCTAssertTrue(element(containing: result).waitForExistence(timeout: 5), "\(name): the press did nothing")
                        XCTAssertFalse(app.buttons["decision.later"].exists, "\(name): it also opened the choices")
                        XCTAssertTrue(app.tabBars.buttons["For you"].isSelected, "\(name): it also opened the card")
                    }
                }
            }
        }
    }

    /// A drag that is short, slow or upright decides nothing.
    func testShortDragsOnADecisionDoNothing() {
        for state in ["plan", "decision", "merge-ready", "failure"] {
            openHero(state, "decision.main")
            let words = decision.label, place = decision.frame
            for right in [true, false] {
                for (distance, hold) in [(CGFloat(40), TimeInterval(0.2)), (CGFloat(72), TimeInterval(0))] {
                    let start = decision.coordinate(withNormalizedOffset: CGVector(dx: right ? 0.15 : 0.85, dy: 0.5))
                    start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: right ? distance : -distance, dy: 0)),
                                withVelocity: .slow, thenHoldForDuration: hold)
                    let back = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in self.decision.exists && abs(self.decision.frame.minX - place.minX) < 1 }, object: nil)
                    XCTAssertEqual(XCTWaiter.wait(for: [back], timeout: 5), .completed, "\(state) didn't spring back after \(Int(distance))pt drag")
                    XCTAssertEqual(decision.label, words)
                    XCTAssertFalse(app.buttons["decision.undo"].exists, "A \(Int(distance))pt slow drag answered \(state)")
                    XCTAssertFalse(app.buttons["decision.later"].exists, "A \(Int(distance))pt slow drag opened \(state)'s sheet")
                    XCTAssertTrue(app.tabBars.buttons["For you"].isSelected, "A \(Int(distance))pt slow drag opened \(state)")
                }
            }
        }
        // Scrolling that starts on a card still scrolls.
        launch(["--demo"])
        XCTAssertTrue(decision.waitForExistence(timeout: 10))
        let top = decision.frame.minY
        let start = decision.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -120)), withVelocity: .slow, thenHoldForDuration: 0.2)
        XCTAssertTrue(!decision.exists || decision.frame.minY < top - 60, "The page didn't scroll")
        XCTAssertFalse(app.buttons["decision.undo"].exists)
        XCTAssertTrue(app.tabBars.buttons["For you"].isSelected)
    }

    /// A plan, a result and a request: each decision pins, archives and deletes from its press-and-hold menu, because
    /// its swipes answer it. Alex moved them there; every other row still swipes.
    func testDecisionsPinArchiveAndDeleteBehindAHold() {
        // Every kind of card has all three, and Delete deletes.
        for state in ["plan", "decision", "merge-ready", "failure"] {
            openHero(state, "decision.main")
            decision.press(forDuration: 0.8)
            for action in ["Pin", "Archive", "Delete"] { XCTAssertTrue(app.buttons[action].firstMatch.waitForExistence(timeout: 5), "\(state) has no \(action)") }
            tap("Delete")
            let delete = app.alerts.buttons["Delete"].firstMatch
            XCTAssertTrue(delete.waitForExistence(timeout: 5), state)
            delete.tap()
            XCTAssertTrue(decision.waitForNonExistence(timeout: 5), "\(state) wasn't deleted")
            XCTAssertFalse(app.buttons["decision.undo"].exists, "Deleting \(state) answered it")
        }
        for title in ["Make the refresh cookie strict", "Cap message size and pace large replies", "Refund for order 42?"] {
            launch(["--demo"])
            front(title)
            decision.press(forDuration: 0.8)
            tap("Delete")
            let cancel = app.alerts.buttons["Cancel"].firstMatch
            XCTAssertTrue(cancel.waitForExistence(timeout: 5), title)
            cancel.tap()
            XCTAssertTrue(decision.wait(for: \.isHittable, toEqual: true, timeout: 5), title)

            decision.press(forDuration: 0.8)
            shot("decision-hold-" + title.prefix(4))
            tap("Pin")
            XCTAssertTrue(decision.wait(for: \.isHittable, toEqual: true, timeout: 5), title)
            decision.press(forDuration: 0.8)
            XCTAssertTrue(app.buttons["Unpin"].waitForExistence(timeout: 5), "\(title) isn't pinned")
            app.buttons["Archive"].firstMatch.tap()
            let gone = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in !self.decision.exists || !self.decision.label.contains(title) }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [gone], timeout: 5), .completed, "\(title) isn't archived")
            XCTAssertTrue(app.tabBars.buttons["For you"].isSelected, "A hold opened \(title)")
        }
    }

    /// Right answers, and Undo takes it back while nothing has been sent.
    func testSwipeRightApprovesAndUndoTakesItBack() {
        openHero("plan", "decision.main")
        let words = decision.label
        swipeDecision(right: true)
        let undo = app.buttons["decision.undo"]
        XCTAssertTrue(undo.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Plan approved"].exists)
        XCTAssertFalse(decision.exists)
        XCTAssertTrue(undo.isHittable)
        XCTAssertLessThanOrEqual(undo.frame.maxY, app.editableField("work.prompt").frame.minY)
        shot("decision-undo")
        undo.tap()
        XCTAssertTrue(decision.waitForExistence(timeout: 5))
        XCTAssertEqual(decision.label, words)
        XCTAssertTrue(app.buttons["decision.main"].isEnabled)
        // Longer than the time to take it back: an answer taken back is never sent.
        XCTAssertFalse(decision.waitForNonExistence(timeout: 6))

        swipeDecision(right: true)
        XCTAssertTrue(undo.waitForExistence(timeout: 5))
        XCTAssertTrue(undo.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Nothing needs you"].waitForExistence(timeout: 5))
        XCTAssertFalse(decision.exists)
        XCTAssertFalse(app.staticTexts["decisions.problem"].exists)
    }

    /// Left only opens the sheet, with everything but the main answer. A tap opens the task.
    func testSwipeLeftOpensTheChoicesAndATapOpensTheTask() {
        openHero("plan", "decision.main")
        swipeDecision(right: false)
        let note = app.editableField("decision.note")
        XCTAssertTrue(note.waitForExistence(timeout: 5))
        for words in ["Ask about it", "Use another agent", "Decide later", "Don’t do this"] { XCTAssertTrue(button(words).exists, words) }
        XCTAssertFalse(app.buttons["decision.undo"].exists)
        XCTAssertFalse(app.buttons["decision.send"].isEnabled, "Changes need words")
        shot("decision-changes")
        tap("decision.later")
        XCTAssertTrue(app.staticTexts["Nothing needs you"].waitForExistence(timeout: 5))
        let later = app.buttons["decisions.later"].firstMatch
        XCTAssertTrue(later.waitForExistence(timeout: 5))
        XCTAssertFalse(decision.exists)
        later.tap()
        XCTAssertTrue(decision.waitForExistence(timeout: 5))
        decision.tap()
        XCTAssertTrue(app.tabBars.buttons["Threads"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        waitFor("Approve and build")
    }

    /// The count lists every decision, and a tap puts one on top without answering anything. One put off leaves the line
    /// and the tab's number together.
    func testTheCountListsTheDecisionsAndBringsOneForward() {
        openHero("three", "decision.main")
        let tab = app.tabBars.buttons["For you"], rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'decisions.row.'"))
        XCTAssertEqual(decisionCount.label, "3 need you")
        XCTAssertEqual(tab.value as? String, "3 unread")
        let first = decision.label
        decisionCount.tap()
        XCTAssertTrue(rows.firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(rows.count, 3)
        shot("decision-list")
        rows.element(boundBy: 2).tap()
        XCTAssertTrue(rows.firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertNotEqual(decision.label, first)
        XCTAssertFalse(app.buttons["decision.undo"].exists)
        XCTAssertEqual(decisionCount.label, "3 need you")

        press("decision.aside", scroll: false)
        tap("decision.later")
        XCTAssertTrue(decisionCount.wait(for: \.label, toEqual: "2 need you", timeout: 5))
        XCTAssertEqual(decision.label, first)
        XCTAssertEqual(tab.value as? String, "2 unread")
        app.buttons["decisions.later"].firstMatch.tap()
        XCTAssertTrue(decisionCount.wait(for: \.label, toEqual: "3 need you", timeout: 5))
        XCTAssertEqual(tab.value as? String, "3 unread")
    }

    /// With no recommended answer, right opens the choices instead of picking one.
    func testSwipeRightWithoutARecommendationAsks() {
        openHero("no-pick", "decision.main")
        XCTAssertEqual(app.buttons["decision.main"].label, "Choose")
        swipeDecision(right: true)
        let answer = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'decision.answer.'"))
        XCTAssertTrue(answer.firstMatch.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(answer.count, 1)
        XCTAssertFalse(app.buttons["decision.undo"].exists)
        shot("decision-choices")
        answer.firstMatch.tap()
        waitFor("Answered: ")
    }

    /// A chat's step is readable on its card, and only the button allows it: a swipe never does.
    func testAStepIsAllowedByItsButtonOnly() {
        launch(["--demo"])
        front("Allow this step?")
        XCTAssertTrue(element(containing: "git push origin checkout").exists)
        shot("decision-step")
        swipeDecision(right: true)
        XCTAssertFalse(app.buttons["decision.undo"].waitForExistence(timeout: 3), "a swipe allowed a step")
        if app.navigationBars.buttons["Back"].exists { app.navigationBars.buttons["Back"].tap() }
        if !app.tabBars.buttons["For you"].isSelected { app.tabBars.buttons["For you"].tap() }
        front("Allow this step?")
        press("decision.main")
        waitFor("Allowed once")
        XCTAssertTrue(app.buttons["decision.undo"].exists)
    }

    /// An answer is never sent while Undo can't be seen: another tab takes it back, and the card stays.
    func testLeavingForYouTakesAnAnswerBack() {
        openHero("plan", "decision.main")
        let words = decision.label
        press("decision.main", scroll: false)
        XCTAssertTrue(app.buttons["decision.undo"].waitForExistence(timeout: 5))
        // Straight there and back: how long it was away doesn't matter.
        app.tabBars.buttons["Threads"].tap()
        app.tabBars.buttons["For you"].tap()
        XCTAssertTrue(app.staticTexts["decisions.problem"].waitForExistence(timeout: 10), "nothing said it wasn't sent")
        XCTAssertEqual(decision.label, words)
        XCTAssertTrue(app.buttons["decision.main"].isEnabled)
    }

    /// A card that changes while its answer can still be taken back is asked again, never sent.
    func testForYouReadsChangedTerms() {
        openHero("replanned", "decision.main")
        XCTAssertTrue(decision.label.contains("after a day may need"))
        XCTAssertTrue(decision.label.contains("Claude Opus 5.5 builds · Up to $2.00"))
        let changed = app.staticTexts["decisions.changed"]
        XCTAssertFalse(changed.exists)
        notify_post("dev.toolroll.demo.step")
        pullToRefresh()
        XCTAssertTrue(changed.waitForExistence(timeout: 15), "nothing said it changed")
        XCTAssertEqual(changed.label, "The plan changed. Review it again.")
        XCTAssertTrue(decision.label.contains("after two days may need"))
        XCTAssertFalse(decision.label.contains("after a day may need"))
        shot("home-replanned")
        // The first swipe after it counts for the new words.
        swipeDecision(right: true)
        XCTAssertTrue(app.buttons["decision.undo"].waitForExistence(timeout: 5))
        XCTAssertFalse(changed.exists)
        let undo = app.buttons["decision.undo"]
        XCTAssertTrue(undo.isHittable)
        undo.tap()
        XCTAssertTrue(decision.waitForExistence(timeout: 5))
        XCTAssertFalse(undo.exists)
        XCTAssertTrue(decision.label.contains("after two days may need"))
        XCTAssertTrue(app.buttons["decision.main"].isEnabled)
    }

    /// What a person commits to is on the card, whole, and its button is reached without scrolling.
    func testCardsSayWhatTheyCommitTo() {
        for (state, words) in [("plan", "Claude Opus 5.5 builds · Up to $2.00"), ("merge", "Squash-merges into main · 3f2a1c9"), ("decision", "")] {
            for protected in [false, true] {
                launch(["--demo", "--debug-state", state, "-home.destination", "lead",
                        "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.large.rawValue] + (protected ? ["--protected-project"] : []))
                XCTAssertTrue(decision.waitForExistence(timeout: 30), state)
                XCTAssertTrue(words.isEmpty || decision.label.contains(words), "\(state): \(decision.label)")
                let why = app.staticTexts["decision.passkey"]
                XCTAssertEqual(why.exists, protected, state)
                if protected { XCTAssertTrue(why.label.hasSuffix(": protected project"), why.label) }
                let main = app.buttons["decision.main"]
                XCTAssertTrue(main.isHittable, "\(state): its button is below the screen")
                shot("commits-\(state)\(protected ? "-protected" : "")")
            }
        }
    }

    func testAHeldAnswerStopsWhenApprovalsLock() {
        // Unlocked for three seconds after a touch, while an answer can be taken back for ten.
        openHero("replanned,unlocked,idle:3", "decision.main")
        let session = app.buttons["session.indicator"]
        XCTAssertTrue(session.exists)
        let words = decision.label
        swipeDecision(right: true)
        XCTAssertTrue(app.buttons["decision.undo"].waitForExistence(timeout: 3))
        let problem = app.staticTexts["decisions.problem"]
        XCTAssertTrue(problem.waitForExistence(timeout: 8), "nothing said approvals are locked")
        XCTAssertEqual(problem.label, "Approvals are locked. Nothing was sent.")
        XCTAssertFalse(session.exists)
        XCTAssertFalse(app.buttons["decision.undo"].exists)
        XCTAssertTrue(decision.waitForExistence(timeout: 5))
        XCTAssertEqual(decision.label, words)
        XCTAssertTrue(app.buttons["decision.main"].isEnabled)
        shot("decision-locked")
    }

    func testAChangedDecisionIsNotSent() {
        openHero("replanned", "decision.main")
        XCTAssertTrue(decision.label.contains("after a day may need"))
        swipeDecision(right: true)
        XCTAssertTrue(app.buttons["decision.undo"].waitForExistence(timeout: 5))
        notify_post("dev.toolroll.demo.step")
        pullToRefresh()
        XCTAssertTrue(app.staticTexts["decisions.changed"].waitForExistence(timeout: 15), "nothing said it changed")
        XCTAssertTrue(decision.waitForExistence(timeout: 5))
        XCTAssertTrue(decision.label.contains("after two days may need"))
        XCTAssertFalse(app.buttons["decision.undo"].exists)
        shot("decision-changed")
    }

    func testWorkflowSteps() {
        for (button, result) in [("step.output.t-live-watch", "Plan written"), ("step.stop.t-live-watch", "Stop requested"),
                                 ("step.retry.t-restore-wipe", "Retrying build"), ("flow.approve", "Moved to Email it")] {
            open("workflow")
            waitFor("Tests failed")
            shot("workflow-" + button)
            press(button)
            waitFor(result)
            XCTAssertEqual(taps, 1)
        }
        open("workflow-merge")
        waitFor("Squash-merges")
        let button = app.buttons["Merge pull request #42"]
        press("Merge pull request #42")
        XCTAssertTrue(button.waitForNonExistence(timeout: 10))
        XCTAssertEqual(taps, 1)
    }

    func testWorkflowStepsWithTwoResults() {
        open("workflow-two")
        // The second step answers once the first is on screen.
        waitFor("Cap message size and pace large replies")
        notify_post("dev.toolroll.demo.step")
        let merges = ["step.merge.t-frame-limits", "step.merge.t-restore-wipe"].map { app.buttons[$0].firstMatch }
        XCTAssertTrue(app.staticTexts["Read 1"].waitForExistence(timeout: 10))
        for merge in merges { XCTAssertTrue(merge.waitForExistence(timeout: 10)) }
        let again = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: app.staticTexts["Read 1"])
        again.isInverted = true
        wait(for: [again], timeout: 4)
        XCTAssertTrue(merges.allSatisfy(\.isHittable))
        shot("workflow-two")
    }

    /// Until the plan's words are read there is nothing to approve, and a refresh brings them.
    func testForYouReadsTermsAgainAfterAMiss() {
        for (state, pulls) in [("unread,connected", true), ("saved,unreachable", false)] {
            launch(["--demo", "--debug-state", state, "-home.destination", "lead"])
            let main = app.buttons["decision.main"].firstMatch
            let early = expectation(for: NSPredicate { _, _ in main.exists && main.isEnabled && main.label == "Approve" }, evaluatedWith: nil)
            early.isInverted = true
            wait(for: [early], timeout: 4)
            notify_post("dev.toolroll.demo.step")
            if pulls { pullToRefresh() } else { tap("Try again") }
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in main.exists && main.isEnabled && main.label == "Approve" }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 10), .completed, "\(state): Approve never came back")
            shot("home-" + state)
        }
    }

    func testForYouRefreshFindsAReadyMerge() {
        openHero("landing", "decision.main")
        let main = app.buttons["decision.main"].firstMatch
        XCTAssertNotEqual(main.label, "Merge")
        notify_post("dev.toolroll.demo.step")
        pullToRefresh()
        XCTAssertTrue(main.wait(for: \.label, toEqual: "Merge", timeout: 10), "Merge never came")
        shot("home-landing")
    }

    func testApprovalChoiceIsSpoken() {
        for (minutes, choice) in [(60, "Once per session"), (0, "Ask every time")] {
            launch(["--demo", "--debug-state", "connected,policy:\(minutes)", "--screen", "settings"])
            tap("Approvals and safety")
            let picker = button("Passkey prompt")
            XCTAssertTrue(picker.waitForExistence(timeout: 10))
            XCTAssertEqual(picker.value as? String, choice)
        }
    }

    private func pullToRefresh() {
        let window = app.windows.firstMatch
        window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            .press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)))
    }

    func testForYouTaskForTheLead() {
        open("lead-task", draft: true)
        press("home.task")
        XCTAssertTrue(app.buttons["home.task"].firstMatch.isSelected)
        press("home.send")
        waitFor("Sent · Open Lead")
        XCTAssertFalse(app.buttons["home.send"].firstMatch.isEnabled, "The sent words can be sent again")
        shot("home-lead-task")
        press("home.receipt")
        XCTAssertTrue(app.buttons["home.send"].firstMatch.waitForNonExistence(timeout: 10), "The Lead chat didn’t open")
    }
}
