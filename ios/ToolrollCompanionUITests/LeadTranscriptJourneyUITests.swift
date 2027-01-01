import XCTest
import notify

/// Verifies Lead transcript improvements in light and dark mode on the demo conversation:
/// joined mid-answer messages, waiting messages after the live row, stopped answers keeping work,
/// opened long work rows, "New reply" clear of text with a 44 pt target, and readable top fade.
@MainActor
final class LeadTranscriptJourneyUITests: JourneyCase {
    func testLeadCardOpensProjects() {
        launch(["--demo", "--lead-tab", "--sample-project-card"])
        let card = app.buttons["chat.destination.155"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertGreaterThanOrEqual(card.frame.height, minimumTouchTarget)
        waitFor("Manage Slack")
        XCTAssertFalse(app.buttons["Open settings"].exists)
        if !card.isHittable { app.swipeDown() }
        card.tap()
        let project = app.buttons["api-gateway"].firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        XCTAssertTrue(project.isHittable)
        shot("lead-projects-demo")
        app.buttons["settings.close"].tap()
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        let name = app.buttons["chat.destination.158"].firstMatch
        if !name.isHittable { name.scrollIntoViewIfNeeded(in: app) }
        name.tap()
        let draft = app.editableField("Message")
        XCTAssertTrue((draft.value as? String)?.contains("Change your name to") == true)
        draft.tap()
        draft.typeText("Sam")
        if !name.isHittable { name.scrollIntoViewIfNeeded(in: app) }
        name.tap()
        XCTAssertTrue((draft.value as? String)?.contains("Sam") == true)
        let result = app.buttons["chat.destination.157"].firstMatch
        if !result.isHittable { result.scrollIntoViewIfNeeded(in: app) }
        result.tap()
        tap("Ask Lead")
        waitGone("Ask Lead")
        waitFor("Cap message size and pace large replies")
        XCTAssertTrue(app.editableField("Message").waitForExistence(timeout: 10))
        XCTAssertTrue(app.editableField("Message").isHittable)
    }

    func testReviewAdviceRequest() {
        launch(["--demo", "--lead-tab"])
        tap("Conversations")
        tap("advice.requests")
        waitFor("Booking experience")
        shot("advice-request-demo")
        tap("Review shared details")
        waitFor("Reference · booking/checkout")
        let send = app.buttons["advice.send"].firstMatch
        if !send.isHittable { send.scrollIntoViewIfNeeded(in: app) }
        send.tap()
        waitFor("Request sent.")
        XCTAssertFalse(send.exists)
    }

    func testBuildersAndProjects() {
        for mode in ["light", "dark"] {
            launch(["--demo", "--lead-tab", "--sample-builders", "--scheme", mode, "--lead-scroll-message", "56"])
            let first = waitFor("Design Studio, 3 of 8 running")
            if !first.isHittable { app.swipeDown() }
            XCTAssertTrue(first.isHittable)
            XCTAssertTrue(waitFor("Office Mini, 0 of 4 running").isHittable)
            waitFor("3 running")
            waitFor("1 failed · 4 queued")
            waitFor("2 running, 1 queued")
            XCTAssertFalse(element(containing: "Automatic approvals").exists)
            XCTAssertFalse(app.staticTexts["Builders"].exists)
            XCTAssertFalse(app.staticTexts["Projects"].exists)
            XCTAssertFalse(element(containing: "Customer support and order history").exists)
            XCTAssertFalse(button("Open on Mac").exists)
            XCTAssertFalse(button("More: Builders").exists)
            shot("lead-builders-\(mode)")
            let expand = button("5 more")
            if !expand.isHittable { expand.scrollIntoViewIfNeeded(in: app) }
            XCTAssertGreaterThanOrEqual(expand.frame.height, minimumTouchTarget)
            expand.tap()
            let last = waitFor("Customer support and order history")
            last.scrollIntoViewIfNeeded(in: app)
            XCTAssertTrue(last.isHittable)
            expand.scrollIntoViewIfNeeded(in: app)
            expand.tap()
            waitGone("Customer support and order history")

            launch(["--demo", "--lead-tab", "--sample-quiet", "--scheme", mode, "--lead-scroll-message", "56"])
            waitFor("0 running")
            waitFor("16 queued")
            waitFor("Mac Studio, 0 of 8 running")
            XCTAssertFalse(element(containing: "0 failed").exists)
            shot("lead-quiet-\(mode)")
            let more = button("8 more")
            XCTAssertGreaterThanOrEqual(more.frame.height, minimumTouchTarget)
            more.tap()
            waitFor("Inventory")
        }
    }

    func testLiveShelf() {
        for mode in ["light", "dark"] {
            launch(["--demo", "--lead-tab", "--scheme", mode])
            let field = app.editableField("Message")
            let bar = app.buttons["shelf.summary"].firstMatch
            let project = app.buttons["shelf.project.toolroll"].firstMatch
            let last = element(containing: "I added the refund calculation")
            func checkDock(_ header: XCUIElement) {
                XCTAssertTrue(header.isHittable && field.isHittable && last.isHittable)
                XCTAssertLessThanOrEqual(last.frame.maxY, header.frame.minY + 1)
                XCTAssertLessThan(header.frame.maxY, field.frame.minY)
                XCTAssertGreaterThanOrEqual(header.frame.height, minimumTouchTarget)
                XCTAssertFalse(app.buttons["chat.jumpToLatest"].firstMatch.exists)
            }
            XCTAssertTrue(last.waitForExistence(timeout: 20))
            XCTAssertTrue(bar.waitForExistence(timeout: 10))
            // Closed until someone opens it. What waits stands in the row itself.
            XCTAssertEqual(bar.label, "3 live · 1 needs you")
            XCTAssertFalse(project.exists)
            checkDock(bar)
            shot("shelf-\(mode)-collapsed")
            bar.tap()
            XCTAssertTrue(project.waitForExistence(timeout: 10))
            XCTAssertTrue(app.buttons["shelf.project.agent-clubhouse"].label.contains("1 waiting"))
            checkDock(bar)
            shot("shelf-\(mode)-projects")
            project.tap()
            let back = app.buttons["shelf.back"].firstMatch
            XCTAssertTrue(back.waitForExistence(timeout: 10))
            XCTAssertEqual(back.value as? String, "4/6 steps")
            checkDock(back)
            shot("shelf-\(mode)-steps")
            button("#784 Release CI").tap()
            waitFor("Check the release package")
            checkDock(back)
            back.tap()
            XCTAssertTrue(project.waitForExistence(timeout: 10))
            checkDock(bar)
            bar.tap()
            XCTAssertTrue(project.waitForNonExistence(timeout: 10))
            checkDock(bar)

            let earlier = element(containing: "I drafted the policy and added a discount example")
            let jump = app.buttons["chat.jumpToLatest"].firstMatch
            XCTAssertTrue(earlier.waitForExistence(timeout: 10))
            scrollIntoView(earlier, targetY: app.windows.firstMatch.frame.height * 0.25)
            XCTAssertTrue(jump.waitForExistence(timeout: 10))
            XCTAssertTrue(earlier.isHittable, "the test never scrolled to the message")
            let readingY = earlier.frame.minY
            func checkReadingPosition() {
                XCTAssertTrue(earlier.isHittable && jump.exists)
                XCTAssertEqual(earlier.frame.minY, readingY, accuracy: 1)
            }
            bar.tap()
            XCTAssertTrue(project.waitForExistence(timeout: 10))
            checkReadingPosition()
            project.tap()
            XCTAssertTrue(back.waitForExistence(timeout: 10))
            checkReadingPosition()
            app.buttons["shelf.fold"].firstMatch.tap()
            XCTAssertTrue(back.waitForNonExistence(timeout: 10))
            checkReadingPosition()
            jump.tap()
            XCTAssertTrue(jump.waitForNonExistence(timeout: 10))
            checkDock(bar)

            bar.tap()
            XCTAssertTrue(project.waitForExistence(timeout: 10))
            field.tap()
            field.typeText("Which tests are still running?")
            let send = app.buttons["Send"].firstMatch
            XCTAssertTrue(send.isHittable && send.isEnabled)
            if app.keyboards.firstMatch.exists {
                XCTAssertTrue(project.waitForNonExistence(timeout: 10))
                XCTAssertLessThanOrEqual(send.frame.maxY, app.keyboards.firstMatch.frame.minY + 1)
                bar.tap()
                XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 10))
                XCTAssertTrue(project.wait(for: \.isHittable, toEqual: true, timeout: 5),
                              "Dismissing the keyboard should restore the shelf opened before typing")
                field.tap()
            }
            send.tap()
            waitFor("Which tests are still running?")
            app.terminate()

            launch(["--demo", "--lead-tab", "--scheme", mode, "--shelf-seen"])
            XCTAssertTrue(bar.waitForExistence(timeout: 20))
            XCTAssertEqual(bar.label, "3 live · 1 needs you", "Opened isn't answered")
            bar.tap()
            let seen = app.buttons["shelf.project.agent-clubhouse"].firstMatch
            XCTAssertTrue(seen.waitForExistence(timeout: 10))
            XCTAssertEqual(seen.label, "Make the refresh cookie strict, agent-clubhouse · Review the plan, 1 waiting")
            shot("shelf-\(mode)-seen")
            app.buttons["shelf.project.cadence"].tap()
            XCTAssertTrue(app.buttons["shelf.lane.direct-" + String(repeating: "3", count: 32)].waitForExistence(timeout: 10))
            shot("shelf-\(mode)-one-task")
            let open = app.buttons["shelf.open.direct-" + String(repeating: "3", count: 32)].firstMatch
            XCTAssertTrue(open.waitForExistence(timeout: 10))
            XCTAssertGreaterThanOrEqual(open.frame.height, minimumTouchTarget)
            open.tap()
            waitFor("Check the build")
            XCTAssertTrue(app.tabBars.buttons["Threads"].isSelected)
            app.terminate()
        }
    }

    func testTheShelfStaysAsItWasLeftAfterARestart() {
        let bar = app.buttons["shelf.summary"].firstMatch, project = app.buttons["shelf.project.toolroll"].firstMatch
        let start = { (more: [String]) in
            self.launch(["--demo", "--lead-tab", "--shelf-remembers"] + more)
            XCTAssertTrue(bar.waitForExistence(timeout: 20))
        }
        start(["-toolroll.shelf.open", "NO"])
        XCTAssertFalse(project.exists)
        bar.swipeUp()
        XCTAssertFalse(project.exists)
        bar.tap()
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        start([])
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        start(["--debug-state", "crew"])
        XCTAssertTrue(app.buttons["crew.pile"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(project.isHittable)
        let input = app.descendants(matching: .any)["Message"].firstMatch
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(project.waitForNonExistence(timeout: 5))
        bar.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        start(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        XCTAssertEqual(bar.label, "3 live · 1 needs you")
        shot("shelf-restored-largest")
        bar.tap()
        XCTAssertTrue(project.waitForNonExistence(timeout: 10))
        start([])
        XCTAssertFalse(project.exists)
    }

    func testTheShelfStaysOutOfTheWayOnABlockedTask() {
        launch(["--demo", "--debug-state", "blocked-task", "--screen", "task:t-auth-refresh"])
        let bar = app.buttons["shelf.summary"].firstMatch
        let project = app.buttons["shelf.project.toolroll"].firstMatch
        let history = waitFor("History")
        XCTAssertTrue(app.buttons["Choose builder"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(bar.waitForExistence(timeout: 10))
        XCTAssertFalse(project.exists)
        XCTAssertLessThanOrEqual(history.frame.maxY, bar.frame.minY)
        shot("shelf-blocked-task")
        bar.tap()
        XCTAssertTrue(project.waitForExistence(timeout: 10))
    }

    /// The first screen says what the task needs. The project's page cards come after it.
    func testWhatATaskNeedsComesBeforeItsPages() {
        for (state, task, need) in [("blocked-task", "t-auth-refresh", "Choose a builder for this task."),
                                    ("live-question", "t-live-watch", "Keep the lock or re-enable recall?"),
                                    ("connected", "t-frame-limits", "What changed")] {
            launch(["--demo", "--debug-state", state, "--screen", "task:" + task])
            let asked = waitFor(need)
            let bar = app.buttons["shelf.summary"].firstMatch
            XCTAssertTrue(bar.waitForExistence(timeout: 10))
            XCTAssertLessThanOrEqual(asked.frame.maxY, bar.frame.minY, "\(state): not on the first screen")
            // Of these samples, only this task has pages.
            if task == "t-auth-refresh" {
                let page = app.buttons["Open in Canvas"].firstMatch
                XCTAssertTrue(page.waitForExistence(timeout: 10), "\(state): no page cards")
                XCTAssertLessThan(asked.frame.maxY, page.frame.minY, "\(state): under the page cards")
            }
            shot("task-needs-" + state)
        }
    }

    func testKeyboardKeepsLastRowVisible() {
        for direct in [false, true] {
            launch(["--demo", "--sample-chat-keyboard"] + (direct ? [] : ["--lead-tab"]))
            let bar = app.buttons["shelf.summary"].firstMatch
            let project = app.buttons["shelf.project.toolroll"].firstMatch
            if direct {
                let threads = app.tabBars.buttons["Threads"].firstMatch
                XCTAssertTrue(threads.waitForExistence(timeout: 20))
                threads.tap()
                openSettledThread("Check the discount helper")
                let page = app.buttons["Open in Canvas"].firstMatch
                XCTAssertTrue(page.waitForExistence(timeout: 10))
                XCTAssertTrue(bar.waitForExistence(timeout: 10))
                XCTAssertTrue(page.isHittable)
                XCTAssertLessThanOrEqual(page.frame.maxY, bar.frame.minY + 1)
                XCTAssertFalse(app.buttons["chat.jumpToLatest"].firstMatch.exists)
            } else {
                waitFor("Tidy the footer links")
                XCTAssertTrue(bar.waitForExistence(timeout: 10))
            }
            // Closed, the shelf stays still: only the keyboard moves the last row.
            XCTAssertFalse(project.exists)
            let field = app.editableField("Message")
            let samples = app.descendants(matching: .any)["chat.keyboardSamples"].firstMatch
            let jump = app.buttons["chat.jumpToLatest"].firstMatch
            XCTAssertTrue(samples.waitForExistence(timeout: 10))
            XCTAssertFalse(jump.exists)
            field.tap()
            let sampled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value != 'Ready'"), object: samples)
            XCTAssertEqual(XCTWaiter().wait(for: [sampled], timeout: 10), .completed)
            XCTAssertTrue((samples.value as? String)?.hasPrefix("Passed ") == true, "Opening samples: \(samples.value ?? "missing")")
            XCTAssertFalse(jump.exists)
            shot(direct ? "direct-keyboard" : "lead-keyboard")
            app.terminate()
        }
    }

    func testRetryPageThumbnail() {
        launch(["--demo", "--demo-page-thumbnail-failure"])
        tap("More")
        let pages = app.buttons["Pages"].firstMatch
        XCTAssertTrue(pages.waitForExistence(timeout: 20))
        pages.tap()
        waitFor("How should we round discounts?").tap()
        let screens = waitFor("Screens")
        screens.scrollIntoViewIfNeeded(in: app)
        screens.tap()
        let retry = waitFor("Try again")
        retry.scrollIntoViewIfNeeded(in: app)
        shot("synthetic-page-thumbnail-failure")
        retry.tap()
        waitGone("Try again")
        waitGone("Loading image")
        let picture = waitFor("/work")
        picture.scrollIntoViewIfNeeded(in: app)
        XCTAssertFalse(element(containing: "Image unavailable").exists)
        shot("synthetic-page-thumbnail-recovered")
        picture.tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS '/work'")).firstMatch.waitForExistence(timeout: 10))
    }

    func testPagesFromHomeAndLead() {
        for mode in ["light", "dark"] {
            launch(["--demo", "--scheme", mode, "--demo-page-save-failure"])
            tap("More")
            let pages = app.buttons["Pages"].firstMatch
            XCTAssertTrue(pages.waitForExistence(timeout: 20))
            pages.tap()
            waitFor("How should we round discounts?")
            let search = app.searchFields.firstMatch
            search.tap()
            search.typeText("payments-api")
            waitFor("Payment retries")
            XCTAssertFalse(element(containing: "round discounts").exists)
            search.buttons.firstMatch.tap()
            search.typeText("shipping")
            XCTAssertFalse(element(containing: "round discounts").exists)
            XCTAssertFalse(element(containing: "Payment retries").exists)
            shot("pages-empty-\(mode)")
            search.buttons.firstMatch.tap()
            waitFor("How should we round discounts?")
            app.buttons["Close"].firstMatch.tap()
            app.buttons["New page"].firstMatch.tap()
            let ask = app.buttons["Ask the Lead to draft it"].firstMatch
            XCTAssertTrue(ask.waitForExistence(timeout: 10))
            ask.tap()
            let field = app.editableField("Message")
            XCTAssertTrue(field.waitForExistence(timeout: 10))
            XCTAssertTrue(app.tabBars.buttons["Lead"].isSelected)
            waitFor("Shop")
            XCTAssertTrue((field.value as? String)?.contains("Draft a page about") == true)
            field.tap()
            field.typeText("refunds")
            pages.tap()
            let newPage = app.buttons["New page"].firstMatch
            XCTAssertTrue(newPage.waitForExistence(timeout: 10))
            newPage.tap()
            shot("page-types-\(mode)")
            app.buttons["Note"].firstMatch.tap()
            let title = app.descendants(matching: .any)["Title"].firstMatch
            XCTAssertTrue(title.waitForExistence(timeout: 10))
            title.tap()
            let name = "Refunds for orders paid with store credit and a second payment method"
            title.typeText(name + "\n")
            let body = app.textViews["Markdown"].firstMatch
            XCTAssertTrue(body.waitForExistence(timeout: 10))
            XCTAssertTrue((body.value as? String)?.contains("## Next steps") == true)
            let bold = app.buttons["Bold"].firstMatch
            XCTAssertTrue(bold.waitForExistence(timeout: 10))
            body.typeText("Refund credit first.")
            let original = body.value as? String
            bold.tap()
            XCTAssertTrue((body.value as? String)?.contains("**Refund credit first.**") == true)
            bold.tap()
            XCTAssertEqual(body.value as? String, original)
            body.typeText(" Then refund the card.")
            shot("page-writing-\(mode)")
            app.buttons["Hide keyboard"].firstMatch.tap()
            let save = app.navigationBars.buttons["Save"].firstMatch
            save.tap()
            waitFor("Copy your text")
            XCTAssertTrue((body.value as? String)?.contains("Refund credit first. Then refund the card.") == true)
            save.tap()
            let box = app.buttons["Follow up"].firstMatch
            XCTAssertTrue(box.waitForExistence(timeout: 10))
            let edit = app.navigationBars.buttons["Edit"].firstMatch
            box.tap()
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: edit)
            XCTAssertEqual(XCTWaiter().wait(for: [ready], timeout: 10), .completed)
            edit.tap()
            XCTAssertTrue(body.waitForExistence(timeout: 10))
            XCTAssertTrue((body.value as? String)?.contains("- [x] Follow up") == true)
            XCTAssertTrue(bold.waitForExistence(timeout: 10))
            body.typeText("Keep the receipt.\n\n")
            save.tap()
            waitFor("Keep the receipt.")
            let checked = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == 'Checked'"), object: box)
            XCTAssertEqual(XCTWaiter().wait(for: [checked], timeout: 10), .completed)
            app.navigationBars.buttons["Done"].firstMatch.tap()
            waitFor(name).tap()
            XCTAssertTrue(box.waitForExistence(timeout: 10))
            XCTAssertEqual(box.value as? String, "Checked")
            waitFor("Keep the receipt.")
            shot("page-saved-\(mode)")
            app.navigationBars.buttons["Done"].firstMatch.tap()
            app.navigationBars.buttons["Done"].firstMatch.tap()
            XCTAssertTrue((field.value as? String)?.contains("refunds") == true)
            app.terminate()
        }
    }

    private func sendInComposer(_ text: String, buttonLabel: String? = nil) {
        let field = app.editableField("Message")
        XCTAssertTrue(field.waitForExistence(timeout: 15), "Lead composer field missing")
        field.tap()
        field.typeText(text)
        let sendButton: XCUIElement
        if let buttonLabel {
            sendButton = app.buttons[buttonLabel].firstMatch
            XCTAssertTrue(sendButton.waitForExistence(timeout: 10), "Send button “\(buttonLabel)” missing")
        } else {
            let queueButton = app.buttons["Queue message"].firstMatch
            let plainSend = app.buttons["Send"].firstMatch
            if queueButton.waitForExistence(timeout: 2) {
                sendButton = queueButton
            } else {
                XCTAssertTrue(plainSend.waitForExistence(timeout: 10), "Send button missing after typing")
                sendButton = plainSend
            }
        }
        sendButton.tap()
    }

    private func scrollIntoView(_ element: XCUIElement, targetY: CGFloat? = nil) {
        let window = app.windows.firstMatch.frame
        let top = max(app.navigationBars.firstMatch.frame.maxY, window.minY + 120) + 20
        let bottom = window.maxY - 220
        let middle = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        // Held at the end: a list that coasts on goes past its target, back and forth, and never settles there.
        func drag(_ end: XCUICoordinate) { middle.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.1) }
        for _ in 0..<24 {
            let frame = element.frame
            if let targetY {
                let delta = targetY - frame.minY
                if abs(delta) < 48 { return }
                let step = min(220, max(70, abs(delta) * 0.75))
                let dragY: CGFloat = delta > 0 ? step : -step
                drag(middle.withOffset(CGVector(dx: 0, dy: dragY)))
            } else {
                if frame.minY >= top && frame.maxY <= bottom { return }
                let dragY: CGFloat = frame.minY < top ? 200 : -200
                drag(middle.withOffset(CGVector(dx: 0, dy: dragY)))
            }
        }
    }

    private func runDemoJourney(mode: String) {
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.look(saved) }
        device.look(mode == "dark" ? .dark : .light)

        launch(["--demo", "--lead-tab", "--lead-long-answer", "--lead-hold-steps", "--scheme", mode])
        XCTAssertTrue(app.editableField("Message").waitForExistence(timeout: 20), "\(mode): Lead tab never loaded")

        // 1. Inspect the joined mid-answer bubble and stopped answer with work in the demo seed.
        let joinedContainer = app.descendants(matching: .any)["chat.joined.9"].firstMatch
        XCTAssertTrue(joinedContainer.waitForExistence(timeout: 10), "\(mode): joined mid-answer container missing")
        let joinedTextCount = app.staticTexts.matching(
            NSPredicate(format: "label == %@", "Also check the recent GitHub commits for those projects.")
        ).count
        XCTAssertEqual(joinedTextCount, 1, "\(mode): joined message must appear once, never duplicated")

        let stoppedNotice = app.staticTexts["chat.stoppedNotice"].firstMatch
        XCTAssertTrue(stoppedNotice.waitForExistence(timeout: 10), "\(mode): stopped answer notice missing")
        XCTAssertEqual(stoppedNotice.label, "You stopped this answer.")
        XCTAssertFalse(element(containing: "Not sent").exists, "\(mode): stopped answer must never say Not sent")

        // Frame stopped answer + joined mid-answer together on screen.
        scrollIntoView(stoppedNotice, targetY: 235)
        shot("lead-joined-stopped-\(mode)")

        // 2. Open the long folded work row and verify every step is shown in full.
        let longRow = app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@", "Searched GitHub commits for T3 Code and Orca")
        ).firstMatch
        XCTAssertTrue(longRow.waitForExistence(timeout: 10), "\(mode): long work row missing")
        scrollIntoView(longRow, targetY: 320)
        longRow.tap()
        waitFor("Searched GitHub commits for T3 Code steering and mid-turn input")
        waitFor("14 recent commits")
        waitFor("Searched GitHub releases for Orca follow-up routing and batching")
        shot("lead-work-opened-\(mode)")

        // Return to the end via the jump button (proving it appears when off screen and has >= 44 pt target).
        let jumpButton = app.buttons["chat.jumpToLatest"].firstMatch
        XCTAssertTrue(jumpButton.waitForExistence(timeout: 10), "\(mode): jump button should show while scrolled up")
        XCTAssertGreaterThanOrEqual(jumpButton.frame.height, minimumTouchTarget, "\(mode): jump button height must be at least 44 pt")
        XCTAssertGreaterThanOrEqual(jumpButton.frame.width, minimumTouchTarget, "\(mode): jump button width must be at least 44 pt")
        jumpButton.tap()
        XCTAssertTrue(jumpButton.waitForNonExistence(timeout: 10), "\(mode): jump button should hide at the end")

        // 3. Send a message to start a slow demo answer, then send a follow-up while it works.
        sendInComposer("Check what blocks the release.", buttonLabel: "Send")
        let liveRow = app.descendants(matching: .any)["lead.live"].firstMatch
        XCTAssertTrue(liveRow.waitForExistence(timeout: 15), "\(mode): live row never appeared")

        sendInComposer("Check recent GitHub commits too.", buttonLabel: "Queue message")
        let waitingLabel = waitFor("Will be read next", timeout: 15)
        XCTAssertGreaterThanOrEqual(waitingLabel.frame.minY, liveRow.frame.maxY - 2,
                                    "\(mode): waiting message must sit after the live row")
        shot("lead-waiting-\(mode)")

        // 4. The step ends now: the waiting message joins in place and is never duplicated.
        notify_post("dev.toolroll.demo.step")
        waitGone("Will be read next", timeout: 15)
        waitFor("Check recent GitHub commits too.", timeout: 10)
        let liveJoinedCount = app.staticTexts.matching(
            NSPredicate(format: "label == %@", "Check recent GitHub commits too.")
        ).count
        XCTAssertEqual(liveJoinedCount, 1, "\(mode): live joined message must appear once")
        shot("lead-live-joined-\(mode)")

        // 5. Scroll up while the answer runs (or start a second slow answer if it finished) to capture "New reply"
        // clear of text and a bubble near the top toolbar, and verify sending while scrolled up stays put.
        if !liveRow.exists {
            sendInComposer("Summarize all recent chat fixes.", buttonLabel: "Send")
            XCTAssertTrue(liveRow.waitForExistence(timeout: 15), "\(mode): second live row never appeared")
        }
        let middle = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45))
        middle.press(forDuration: 0.05, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: 300)))
        middle.press(forDuration: 0.05, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: 300)))
        XCTAssertTrue(jumpButton.waitForExistence(timeout: 15), "\(mode): New reply / jump button never appeared")
        XCTAssertGreaterThanOrEqual(jumpButton.frame.height, minimumTouchTarget, "\(mode): New reply height must be at least 44 pt")
        XCTAssertGreaterThanOrEqual(jumpButton.frame.width, minimumTouchTarget, "\(mode): New reply width must be at least 44 pt")

        // Sending while scrolled up must NOT yank the reader away from what they were reading.
        sendInComposer("One quick note while reading.")
        XCTAssertTrue(jumpButton.exists, "\(mode): sending while scrolled up must keep the reader in place")
        // Wait for live update to turn the button into "New reply" if it hasn't yet.
        _ = app.buttons["New reply"].waitForExistence(timeout: 6)
        shot("lead-new-reply-\(mode)")

        // 6. Stop while a reply has work rows and words, then verify kept work + "You stopped this answer." (no "Not sent").
        if jumpButton.exists && jumpButton.isHittable {
            jumpButton.tap()
        }
        // Let any earlier reply from step 5 finish so we start a clean turn and stop it mid-work.
        if liveRow.exists {
            _ = liveRow.waitForNonExistence(timeout: 25)
        }
        let beforeReadRows = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Read 2 tasks")).count
        let beforeStoppedNotices = app.staticTexts.matching(identifier: "chat.stoppedNotice").count
        sendInComposer("Draft a follow-up summary of open work.", buttonLabel: "Send")
        XCTAssertTrue(liveRow.waitForExistence(timeout: 15), "\(mode): live row for stop test never appeared")
        // Wait until this live answer itself has emitted its completed work row ("Read 2 tasks") before stopping.
        let workDeadline = Date().addingTimeInterval(25)
        while Date() < workDeadline && app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Read 2 tasks")).count <= beforeReadRows {
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        XCTAssertGreaterThan(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Read 2 tasks")).count, beforeReadRows,
                             "\(mode): live work row never appeared before Stop")
        let stopButton = app.buttons["Stop"].firstMatch
        XCTAssertTrue(stopButton.waitForExistence(timeout: 5), "\(mode): Stop button missing while working")
        stopButton.tap()
        XCTAssertTrue(liveRow.waitForNonExistence(timeout: 15), "\(mode): live row did not stop")
        if jumpButton.exists && jumpButton.isHittable {
            jumpButton.tap()
        }
        let stoppedDeadline = Date().addingTimeInterval(15)
        while Date() < stoppedDeadline && app.staticTexts.matching(identifier: "chat.stoppedNotice").count <= beforeStoppedNotices {
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        XCTAssertGreaterThan(app.staticTexts.matching(identifier: "chat.stoppedNotice").count, beforeStoppedNotices,
                             "\(mode): stopped answer notice did not appear after Stop")
        XCTAssertGreaterThan(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Read 2 tasks")).count, beforeReadRows,
                             "\(mode): Stop must keep the work row done before stopping")
        XCTAssertFalse(element(containing: "Not sent").exists, "\(mode): Stop must never show Not sent")
        shot("lead-stopped-live-\(mode)")
    }

    func testWaitingMessageCanBeRemoved() throws {
        launch(["--demo", "--lead-tab", "--lead-hold-answer", "--scheme", "light"])
        XCTAssertTrue(app.editableField("Message").waitForExistence(timeout: 20), "Lead tab never loaded")
        sendInComposer("Check what blocks the release.", buttonLabel: "Send")
        let liveRow = app.descendants(matching: .any)["lead.live"].firstMatch
        XCTAssertTrue(liveRow.waitForExistence(timeout: 15), "live row never appeared")
        sendInComposer("Never mind this one.", buttonLabel: "Queue message")
        let remove = app.buttons["Remove"].firstMatch
        XCTAssertTrue(remove.waitForExistence(timeout: 10), "a waiting message must offer Remove")
        XCTAssertGreaterThanOrEqual(remove.frame.height, minimumTouchTarget, "Remove needs a 44 pt target")
        shot("lead-waiting-remove-light")
        remove.tap()
        let words = app.staticTexts.matching(NSPredicate(format: "label == %@", "Never mind this one.")).firstMatch
        XCTAssertTrue(words.waitForNonExistence(timeout: 10), "a removed message must leave the conversation")
        XCTAssertFalse(element(containing: "Not sent").exists, "removing is not a failed send")
        XCTAssertTrue(liveRow.exists, "removing a waiting message must not stop the answer")
    }

    func testLeadTranscriptLight() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone transcript journey") }
        runDemoJourney(mode: "light")
    }

    func testLeadTranscriptDark() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone transcript journey") }
        runDemoJourney(mode: "dark")
    }
}
