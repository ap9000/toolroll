import XCTest

/// iPhone end-to-end UI journey for Requirement 8 (One session, two views) on Direct Chats:
/// - Chat-only Direct Chat (Codex): Terminal button is absent in the navigation bar.
/// - Dual-view Direct Chat (Claude): opens chat, writes a half-written draft, switches to Terminal,
///   verifies the phone 8-key accessory row, types a message in the terminal, switches back via Chat
///   button and verifies the draft survived, the terminal stayed running, and both messages appear
///   once and in order; verifies pendingPrompt ("Answer in terminal" + "Needs you" under its Needs you heading),
///   waiting message sent from Chat while busy, answering in terminal, and explicit End terminal.
/// - Saves Light and Dark screenshots when `E2E_OUT` is set.
@MainActor
final class DirectChatTerminalJourneyUITests: JourneyCase {
    override func shot(_ name: String) {
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let out = ProcessInfo.processInfo.environment["E2E_OUT"], !out.isEmpty {
            try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).png"))
        }
    }

    private func setAppearance(_ appearance: XCUIDevice.Appearance) {
        XCUIDevice.shared.look(appearance)
    }

    private func waitForSurfaceText(_ text: String, timeout: TimeInterval = 15, file: StaticString = #filePath, line: UInt = #line) {
        let surface = app.descendants(matching: .any)["terminal.surface"].firstMatch
        XCTAssertTrue(surface.waitForExistence(timeout: timeout), "terminal surface did not appear", file: file, line: line)
        let pred = NSPredicate(format: "value CONTAINS[c] %@", text)
        let exp = XCTNSPredicateExpectation(predicate: pred, object: surface)
        if XCTWaiter().wait(for: [exp], timeout: timeout) != .completed {
            XCTFail("terminal surface never showed “\(text)” (actual: \(surface.value ?? "nil"))", file: file, line: line)
        }
    }

    private func captureBothAppearances(_ stem: String) {
        setAppearance(.light)
        _ = app.windows.firstMatch.waitForExistence(timeout: 2)
        shot("\(stem)-light")
        setAppearance(.dark)
        _ = app.windows.firstMatch.waitForExistence(timeout: 2)
        shot("\(stem)-dark")
        setAppearance(.light)
    }

    func testCanvasPageEditing() throws {
        for mode in ["light", "dark"] {
            launch(["--demo", "--scheme", mode])
            let threads = app.tabBars.buttons["Threads"].firstMatch
            XCTAssertTrue(threads.waitForExistence(timeout: 20))
            threads.tap()
            openSettledThread("Check the discount helper")
            let open = app.buttons["Open in Canvas"].firstMatch
            XCTAssertTrue(open.waitForExistence(timeout: 10))
            open.tap()
            let edit = app.buttons["Edit"].firstMatch
            XCTAssertTrue(edit.waitForExistence(timeout: 10))
            edit.tap()
            let body = app.textViews["Markdown"].firstMatch
            XCTAssertTrue(body.waitForExistence(timeout: 10))
            body.tap()
            body.typeText("\n\nKeep the tax line separate.\n\n")
            shot("canvas-edit-\(mode)")
            app.buttons["Preview"].firstMatch.tap()
            shot("canvas-preview-\(mode)")
            app.navigationBars.buttons["Save"].firstMatch.tap()
            XCTAssertTrue(edit.waitForExistence(timeout: 10))
            app.segmentedControls.buttons["Changes"].firstMatch.tap()
            XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Keep the tax line separate.'"))
                .firstMatch.waitForExistence(timeout: 10))
            shot("canvas-saved-\(mode)")
            app.terminate()
        }
    }

    func testLeadReplyPagesAndTasks() throws {
        for mode in ["light", "dark"] {
            launch(["--demo", "--scheme", mode])
            let lead = app.tabBars.buttons["Lead"].firstMatch
            XCTAssertTrue(lead.waitForExistence(timeout: 20))
            lead.tap()
            let card = app.buttons["lead.page.3"].firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 10))
            let position = card.frame.midY
            shot("lead-pages-\(mode)")
            card.tap()
            XCTAssertTrue(app.segmentedControls.buttons["B"].firstMatch.waitForExistence(timeout: 10))
            XCTAssertTrue(app.buttons["Edit"].firstMatch.exists)
            shot("lead-page-open-\(mode)")
            app.buttons["Done"].firstMatch.tap()
            XCTAssertTrue(card.waitForExistence(timeout: 10))
            XCTAssertEqual(position, card.frame.midY, accuracy: 2)
            let undo = app.buttons["lead.undo.3"].firstMatch
            XCTAssertTrue(undo.waitForExistence(timeout: 10))
            undo.tap()
            XCTAssertTrue(app.staticTexts["Undone"].firstMatch.waitForExistence(timeout: 10))
            card.tap()
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Check the receipt before launch.")).firstMatch.waitForExistence(timeout: 10))
            app.buttons["Done"].firstMatch.tap()
            XCTAssertTrue(card.waitForExistence(timeout: 10))
            for status in ["Done", "Stopped", "Failed", "Ready", "Needs you", "Building", "Waiting", "Planning", "Queued"] {
                let task = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", status)).firstMatch
                if !task.exists { app.swipeDown() }
                XCTAssertTrue(task.waitForExistence(timeout: 10), status)
            }
            shot("lead-task-states-\(mode)")
            app.terminate()
        }
    }

    func testCanvasPagePreservesThreadAndAppendsChoice() throws {
        for mode in ["light", "dark"] { try checkCanvasPage(mode) }
    }

    private func checkCanvasPage(_ mode: String) throws {
        launch(["--demo", "--scheme", mode])
        let threads = app.tabBars.buttons["Threads"].firstMatch
        XCTAssertTrue(threads.waitForExistence(timeout: 20))
        threads.tap()
        openSettledThread("Check the discount helper")
        let open = app.buttons["Open in Canvas"].firstMatch
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        let composer = app.textFields["Message"].firstMatch.exists ? app.textFields["Message"].firstMatch : app.textViews.firstMatch
        let draft = "Please check the receipt totals."
        composer.tap()
        composer.typeText(draft)
        let position = open.frame.midY
        shot("canvas-card-\(mode)")
        open.tap()
        let option = app.segmentedControls.buttons["B"].firstMatch
        XCTAssertTrue(option.waitForExistence(timeout: 10))
        option.tap()
        shot("canvas-page-\(mode)")
        var left: CGFloat?
        for (label, title) in [("rounding checks", "Checks passed"), ("Build", "Round discounts at checkout"),
                               ("Project checks", "Checks passed"), ("Checkout.swift", "cart/Checkout.swift"),
                               ("Pull request", "example/shop #17")] {
            let inline = label == "rounding checks"
            let link = inline ? app.links[label].firstMatch : app.buttons[label].firstMatch
            XCTAssertTrue(link.waitForExistence(timeout: 10))
            // An inline link keeps the text's spacing; its target reaches past its words (the tap below is outside them).
            if inline { XCTAssertLessThan(link.frame.height, 30) }
            else { XCTAssertGreaterThanOrEqual(link.frame.height, minimumTouchTarget) }
            if !inline {
                if let left { XCTAssertEqual(link.frame.minX, left, accuracy: 1) }
                else { left = link.frame.minX }
            }
            let y = link.frame.midY
            if inline { link.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).withOffset(CGVector(dx: 0, dy: 14)).tap() }
            else { link.tap() }
            waitFor(title)
            switch label {
            case "Build":
                waitFor("Build finished")
                waitFor("12 min")
                waitFor("Open task")
            case "Checkout.swift":
                waitFor("Removed round(item)")
                waitFor("Added round(total)")
            case "Pull request":
                waitFor("Merged")
                waitFor("Open on GitHub")
            default:
                waitFor("swift test")
                XCTAssertFalse(element(containing: "Exit code").exists)
            }
            waitFor("Details").tap()
            waitFor("12abc34")
            shot("canvas-evidence-\(label)-\(mode)")
            app.navigationBars["Evidence"].buttons["BackButton"].firstMatch.tap()
            XCTAssertTrue(link.waitForExistence(timeout: 10))
            XCTAssertEqual(link.frame.midY, y, accuracy: 1)
            XCTAssertTrue(option.isSelected)
        }
        let row = button("Make the refresh cookie strict")
        XCTAssertTrue(scrollToExist(row))
        XCTAssertTrue(scrollToExist(element(containing: "Receipt discounts")))
        waitFor("Next up")
        XCTAssertTrue(element(containing: "Receipt discounts").label.contains("Next up"))
        let refresh = app.buttons["Refresh"].firstMatch
        XCTAssertTrue(refresh.waitForExistence(timeout: 10))
        XCTAssertGreaterThanOrEqual(refresh.frame.height, minimumTouchTarget)
        refresh.tap()
        waitFor("Updated ")
        shot("canvas-live-\(mode)")
        clearOfDock(row)
        let y = row.frame.midY
        row.tap()
        waitFor("Plan ready")
        waitFor("Make the refresh cookie strict")
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertEqual(row.frame.midY, y, accuracy: 1)
        let changes = app.segmentedControls.buttons["Changes"].firstMatch
        changes.tap()
        waitFor("Added Add the discounts first")
        app.segmentedControls.buttons["A"].firstMatch.tap()
        waitFor("No changes since the last commit.")
        option.tap()
        waitFor("Added Add the discounts first")
        shot("canvas-changes-\(mode)")
        app.buttons["More"].firstMatch.tap()
        app.buttons["History"].firstMatch.tap()
        func choose(_ version: String, in name: String) {
            let menu = app.buttons[name].firstMatch
            XCTAssertTrue(menu.waitForExistence(timeout: 10))
            XCTAssertGreaterThanOrEqual(menu.frame.height, minimumTouchTarget)
            menu.tap()
            let row = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", version)).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 10))
            row.tap()
            let chosen = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value CONTAINS %@", version), object: menu)
            XCTAssertEqual(XCTWaiter().wait(for: [chosen], timeout: 10), .completed)
        }
        waitFor("Removed Checkout")
        choose("aaaa1111", in: "From version")
        waitFor("Removed First receipt")
        choose("bbbb2222", in: "Compare with")
        waitFor("Added Discount totals")
        waitFor("Added Show savings beside each item.")
        shot("canvas-history-\(mode)")
        app.navigationBars["History"].buttons["BackButton"].firstMatch.tap()
        waitFor("Added Add the discounts first")
        let bar = app.navigationBars["How should we round discounts?"].firstMatch
        XCTAssertTrue(bar.exists)
        if UIDevice.current.userInterfaceIdiom == .pad { bar.buttons["Done"].tap() }
        else {
            // The whole way down: a swipe inside the bar's own height can be too short to close a sheet.
            bar.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)))
        }
        XCTAssertTrue(bar.waitForNonExistence(timeout: 10))
        XCTAssertEqual(composer.value as? String, draft)
        let samePosition = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated { abs(open.frame.midY - position) < 2 }
        }, object: open)
        wait(for: [samePosition], timeout: 5)
        open.tap()
        tap("Apply B to thread")
        let expected = draft + "\nGo with option B: Round the total (docs/pages/discounts.md)."
        let appended = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", expected), object: composer)
        wait(for: [appended], timeout: 10)
        XCTAssertTrue(app.buttons["Send"].firstMatch.isEnabled)
        shot("canvas-applied-\(mode)")
    }

    func test01DirectChatTerminalSwitchOrderPendingPromptAndEnd() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone Direct Chat ⇄ Terminal journey") }
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        let savedOrientation = device.orientation
        defer {
            device.orientation = savedOrientation
            device.look(savedAppearance)
        }
        device.orientation = .portrait
        setAppearance(.light)

        launch(["--demo"])
        let tabs = app.tabBars.firstMatch
        XCTAssertTrue(tabs.waitForExistence(timeout: 20))

        // Open Threads tab and verify both Direct Chats are listed.
        tabs.buttons["Threads"].tap()
        openSettledThread("Summarize the readme")

        // 1. Chat-only Direct Chat (Codex): Terminal button must be completely absent.
        waitFor("README describes the Shop pricing helpers.", timeout: 10)
        XCTAssertFalse(app.buttons["direct.terminal"].exists, "Terminal button must be absent for chat-only Direct Chat")
        app.navigationBars.buttons["BackButton"].firstMatch.tap()

        // 2. Dual-view Direct Chat (Claude): open chat, verify Turn 1, write a draft to preserve.
        let claudeRow = element(containing: "Check the discount helper")
        XCTAssertTrue(claudeRow.waitForExistence(timeout: 10))
        claudeRow.tap()
        waitFor("Chat answer: priceWithDiscount lives in src/price.js.", timeout: 10)

        let terminalButton = app.buttons["direct.terminal"].firstMatch
        XCTAssertTrue(terminalButton.waitForExistence(timeout: 10))

        let composerField = app.textFields["Message"].firstMatch.exists
            ? app.textFields["Message"].firstMatch
            : (app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch)
        XCTAssertTrue(composerField.waitForExistence(timeout: 10))
        let draftText = "Half-written phone note"
        composerField.tap()
        composerField.typeText(draftText)

        // 3. Switch to Terminal on the SAME session via the confirmation sheet.
        terminalButton.tap()
        let confirmStart = app.buttons["direct.terminal.confirmStart"].firstMatch
        XCTAssertTrue(confirmStart.waitForExistence(timeout: 10))
        confirmStart.tap()

        waitForSurfaceText("Claude Code (fake) session", timeout: 15)
        let chatBackButton = app.buttons["terminal.returnToChat"].firstMatch
        XCTAssertTrue(chatBackButton.waitForExistence(timeout: 10))

        // Verify the phone's 8-key accessory row is present on the small screen.
        let surface = app.descendants(matching: .any)["terminal.surface"].firstMatch
        surface.tap()
        let escKey = app.buttons["terminal.key.esc"].firstMatch
        XCTAssertTrue(escKey.waitForExistence(timeout: 8), "Phone terminal must keep its keys row")
        XCTAssertTrue(app.buttons["terminal.key.ctrl"].exists)
        XCTAssertTrue(app.buttons["terminal.key.right"].exists)
        captureBothAppearances("ios-terminal")

        // 4. Type message 2 directly in the terminal.
        let msg2 = "Add a note from phone terminal"
        surface.typeText("\(msg2)\n")
        waitForSurfaceText("Echo(1): \(msg2)", timeout: 15)

        // 5. Switch back to Chat: draft preserved, both messages appear once and in order.
        chatBackButton.tap()
        waitFor("Echo(1): \(msg2)", timeout: 15)

        let msg1Prompt = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "You said: Check the discount helper"))
        let msg2Prompt = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "You said: \(msg2)"))
        let msg2Reply = app.staticTexts.matching(NSPredicate(format: "label == %@", "Echo(1): \(msg2)"))
        XCTAssertEqual(msg1Prompt.count, 1, "Message 1 must appear once in Chat")
        XCTAssertEqual(msg2Prompt.count, 1, "Message typed in terminal must appear once in Chat")
        XCTAssertEqual(msg2Reply.count, 1, "Terminal reply must appear once in Chat")
        // Turn 1's answer appears above Turn 2's prompt in vertical screen coordinates.
        let turn1Reply = element(containing: "Chat answer: priceWithDiscount")
        XCTAssertTrue(turn1Reply.waitForExistence(timeout: 5))
        XCTAssertLessThan(turn1Reply.frame.minY, msg2Prompt.firstMatch.frame.minY, "Turn 1 must appear before Turn 2")

        // Half-written draft must survive the switch.
        let preservedDraft = (composerField.value as? String) ?? ""
        XCTAssertEqual(preservedDraft, draftText, "Half-written draft must survive switching to Terminal and back")
        captureBothAppearances("ios-chat")

        // 6. Switch back to Terminal instantaneously (no start confirmation sheet: terminal stayed running!).
        terminalButton.tap()
        XCTAssertFalse(app.buttons["direct.terminal.confirmStart"].exists, "Returning to Chat must leave the terminal running")
        waitForSurfaceText("Echo(1): \(msg2)", timeout: 10)

        // 7. Trigger pendingPrompt in terminal, return to Chat, verify single "Answer in terminal" row & Threads "Needs you".
        surface.tap()
        surface.typeText("ask permission\n")
        waitForSurfaceText("Permission required", timeout: 10)
        chatBackButton.tap()

        let promptRow = app.descendants(matching: .any)["direct.pendingPrompt"].firstMatch
        XCTAssertTrue(promptRow.waitForExistence(timeout: 10))
        waitFor("Claude is asking for permission", timeout: 10)
        let answerInTerminal = app.buttons["direct.pendingPrompt.answer"].firstMatch
        XCTAssertTrue(answerInTerminal.waitForExistence(timeout: 5))
        captureBothAppearances("ios-pending-prompt")

        // Check Threads list shows "Needs you" / "Claude · Needs you".
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        let waiting = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Check the discount helper' AND label CONTAINS 'Claude · Needs you · Claude is asking for permission'")).firstMatch
        XCTAssertTrue(waiting.waitForExistence(timeout: 10))
        // The list keeps its place, and the chat moved up into the first group: its title can be above the screen.
        app.swipeDown()
        let group = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Needs you, '")).firstMatch
        XCTAssertTrue(group.waitForExistence(timeout: 10))
        XCTAssertLessThan(group.frame.minY, waiting.frame.minY)

        // Re-open chat, tap "Answer in terminal", answer "1" in terminal, return to Chat -> prompt cleared.
        element(containing: "Check the discount helper").tap()
        XCTAssertTrue(answerInTerminal.waitForExistence(timeout: 10))
        answerInTerminal.tap()
        waitForSurfaceText("Permission required", timeout: 10)
        surface.tap()
        surface.typeText("1\n")
        waitForSurfaceText("Allowed once.", timeout: 10)
        chatBackButton.tap()
        XCTAssertTrue(promptRow.waitForNonExistence(timeout: 10))

        // 8. End terminal explicitly via More -> End terminal.
        terminalButton.tap()
        waitForSurfaceText("Allowed once.", timeout: 10)
        let moreButton = app.buttons["terminal.more"].firstMatch
        XCTAssertTrue(moreButton.waitForExistence(timeout: 5))
        moreButton.tap()
        let endMenuItem = app.buttons["End terminal"].firstMatch
        XCTAssertTrue(endMenuItem.waitForExistence(timeout: 5))
        endMenuItem.tap()
        let alertConfirm = app.alerts["End this terminal?"].buttons["End terminal"].firstMatch
        XCTAssertTrue(alertConfirm.waitForExistence(timeout: 5))
        alertConfirm.tap()

        // Back in Chat; tapping Terminal again now asks to open a fresh session.
        XCTAssertTrue(terminalButton.waitForExistence(timeout: 10))
        terminalButton.tap()
        XCTAssertTrue(confirmStart.waitForExistence(timeout: 10), "End terminal must end the terminal session")
        app.navigationBars["Open terminal"].buttons["Cancel"].firstMatch.tap()
    }
}
