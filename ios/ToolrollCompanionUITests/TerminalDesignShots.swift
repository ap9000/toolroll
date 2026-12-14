import XCTest

/// Design prototype screenshot walker for the interactive iPhone terminal (design.md §2–§4, demo mode only).
@MainActor
final class TerminalDesignShots: JourneyCase {
    /// Use XCUIScreen.main.screenshot() so landscape captures retain the full rotated framebuffer.
    override func shot(_ name: String) {
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let out = ProcessInfo.processInfo.environment["E2E_OUT"] {
            try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).png"))
        }
    }

    private func setAppearance(_ appearance: XCUIDevice.Appearance) {
        XCUIDevice.shared.appearance = appearance
    }

    private func waitForSurfaceText(_ text: String, timeout: TimeInterval = 15, file: StaticString = #filePath, line: UInt = #line) {
        let surface = app.descendants(matching: .any)["terminal.surface"].firstMatch
        XCTAssertTrue(surface.waitForExistence(timeout: timeout), "terminal surface did not appear", file: file, line: line)
        let pred = NSPredicate(format: "value CONTAINS[c] %@", text)
        let exp = XCTNSPredicateExpectation(predicate: pred, object: surface)
        if XCTWaiter().wait(for: [exp], timeout: timeout) != .completed {
            dump("missing-surface-\(text.prefix(20))")
            XCTFail("terminal surface never showed “\(text)” (actual: \(surface.value ?? "nil"))", file: file, line: line)
        }
    }

    private func waitForLandscape(timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        let pred = NSPredicate { _, _ in
            let frame = self.app.windows.firstMatch.frame
            return frame.width > frame.height
        }
        let exp = XCTNSPredicateExpectation(predicate: pred, object: app)
        if XCTWaiter().wait(for: [exp], timeout: timeout) != .completed {
            XCTFail("app never rotated to landscape", file: file, line: line)
        }
    }

    private func waitForPortrait(timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        let pred = NSPredicate { _, _ in
            let frame = self.app.windows.firstMatch.frame
            return frame.height > frame.width
        }
        let exp = XCTNSPredicateExpectation(predicate: pred, object: app)
        if XCTWaiter().wait(for: [exp], timeout: timeout) != .completed {
            XCTFail("app never rotated to portrait", file: file, line: line)
        }
    }

    /// 1. Work → More → Terminals list (light + dark), New shell project picker + task review, and Task → Terminal row.
    func test01ListsAndTaskEntry() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal prototype") }
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        let savedOrientation = device.orientation
        defer {
            device.appearance = savedAppearance
            device.orientation = savedOrientation
        }
        device.orientation = .portrait

        // Real Work → More → Terminals entry (Light)
        setAppearance(.light)
        launch(["--demo"])
        XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 20))
        tap("More")
        tap("Terminals")
        waitFor("Shell 7A31")
        waitFor("Codex 56BD")
        waitFor("Shell 9FB2")
        shot("01-terminals-list-light")

        // New shell project picker from +
        let plus = app.buttons["terminals.newShell"].firstMatch
        XCTAssertTrue(plus.waitForExistence(timeout: 5))
        plus.tap()
        waitFor("New shell")
        XCTAssertTrue(app.buttons["newShell.project.Atlas"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["newShell.project.Orchard"].exists)
        shot("11-new-shell-projects-light")
        let sheetCancel = app.navigationBars["New shell"].buttons["Cancel"].firstMatch
        XCTAssertTrue(sheetCancel.waitForExistence(timeout: 5))
        sheetCancel.tap()
        XCTAssertTrue(app.buttons["newShell.project.Atlas"].waitForNonExistence(timeout: 5))

        // Same list in Dark
        setAppearance(.dark)
        waitFor("Shell 7A31")
        shot("02-terminals-list-dark")

        // Back to Work → Task → Terminal row entry
        setAppearance(.light)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 10))
        let taskRow = app.descendants(matching: .any)["work.task.t-frame-limits"].firstMatch
        if !taskRow.isHittable { app.swipeUp() }
        XCTAssertTrue(taskRow.wait(for: \.isHittable, toEqual: true, timeout: 10))
        taskRow.tap()
        let terminalRow = app.descendants(matching: .any)["task.terminal.row"].firstMatch
        XCTAssertTrue(scrollToExist(terminalRow, swipes: 6))
        clearOfDock(terminalRow)
        shot("03-task-terminal-entry-light")
        terminalRow.tap()
        waitForSurfaceText("git status")
        waitFor("Another device has control.")

        // Task-specific empty state & task-bound New shell review (Light + Dark)
        launch(["--demo", "--screen", "terminal:task-empty"])
        waitFor("No terminal for run 18")
        tap("New shell")
        waitFor("Result commit")
        waitFor("Opens a separate copy.")
        waitFor("Start shell")
        shot("12-new-shell-review-light")

        setAppearance(.dark)
        waitFor("Result commit")
        shot("13-new-shell-review-dark")
    }

    /// 2. Watching (Direction A light + dark), alternate screen (htop), Direction B comparison, and Take control sheet.
    func test02WatchingAndDirectionB() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal prototype") }
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        let savedOrientation = device.orientation
        defer {
            device.appearance = savedAppearance
            device.orientation = savedOrientation
        }
        device.orientation = .portrait

        // Direction A Watching (Light + Dark) + Take control sheet (Light + Dark)
        setAppearance(.light)
        launch(["--demo", "--screen", "terminal:watch"])
        waitForSurfaceText("git status")
        waitFor("Another device has control.")
        shot("04-watching-light")

        tap("Take control")
        waitFor("Take control?")
        waitFor("The other device will lose control.")
        shot("09-take-control-sheet-light")

        setAppearance(.dark)
        waitFor("Take control?")
        shot("10-take-control-sheet-dark")

        tap("Cancel")
        waitGone("Take control?")
        waitForSurfaceText("git status")
        shot("05-watching-dark")

        // Alternate screen fixture (htop-like TUI)
        launch(["--demo", "--screen", "terminal:alt"])
        waitForSurfaceText("toolroll-worker")
        waitFor("Another device has control.")
        shot("06-watching-altscreen-dark")

        // Direction B ("Inset workspace") comparison — Light + Dark
        setAppearance(.light)
        launch(["--demo", "--screen", "terminal:watch-b"])
        waitForSurfaceText("git status")
        waitFor("Another device has control.")
        shot("07-watching-direction-b-light")

        setAppearance(.dark)
        waitForSurfaceText("git status")
        shot("08-watching-direction-b-dark")
    }

    /// 3. Writing screen with software keyboard up, 8-key accessory row, Ctrl armed state, portrait and landscape.
    func test03WritingAccessoryAndLandscape() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal prototype") }
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        let savedOrientation = device.orientation
        defer {
            device.orientation = .portrait
            device.appearance = savedAppearance
            if savedOrientation != .unknown { device.orientation = savedOrientation }
        }
        device.orientation = .portrait

        for (appearance, mode) in [(XCUIDevice.Appearance.light, "light"), (.dark, "dark")] {
            device.orientation = .portrait
            setAppearance(appearance)
            launch(["--demo", "--screen", "terminal:writing"])
            waitForSurfaceText("git diff --stat")

            let keyboard = app.keyboards.firstMatch
            let surface = app.descendants(matching: .any)["terminal.surface"].firstMatch
            if !keyboard.waitForExistence(timeout: 6) {
                surface.tap()
                XCTAssertTrue(keyboard.waitForExistence(timeout: 8), "Software keyboard must appear when writing (ensure Connect Hardware Keyboard is off in Simulator)")
            }

            let esc = app.buttons["terminal.key.esc"].firstMatch
            let ctrl = app.buttons["terminal.key.ctrl"].firstMatch
            let rightArrow = app.buttons["terminal.key.right"].firstMatch
            XCTAssertTrue(esc.waitForExistence(timeout: 5))
            XCTAssertTrue(ctrl.waitForExistence(timeout: 5))
            XCTAssertTrue(rightArrow.waitForExistence(timeout: 5))

            // Verify real local demo echo on typing.
            surface.typeText("git log -1")
            waitForSurfaceText("git log -1")
            shot(mode == "light" ? "14-writing-portrait-light" : "15-writing-portrait-dark")

            // Verify Ctrl armed state (tint + semibold + 2 pt underline on flat raised fill).
            ctrl.tap()
            let armedPred = NSPredicate(format: "value == %@", "On for next key")
            let armedExp = XCTNSPredicateExpectation(predicate: armedPred, object: ctrl)
            XCTAssertEqual(XCTWaiter().wait(for: [armedExp], timeout: 5), .completed)
            shot(mode == "light" ? "17-writing-ctrl-armed-light" : "16-writing-ctrl-armed-dark")

            // Disarm Ctrl before rotating to landscape.
            ctrl.tap()
            let offPred = NSPredicate(format: "value == %@", "Off")
            let offExp = XCTNSPredicateExpectation(predicate: offPred, object: ctrl)
            XCTAssertEqual(XCTWaiter().wait(for: [offExp], timeout: 5), .completed)

            // Landscape writing with split-thumb 4+4 accessory row and collapsed subtitle.
            device.orientation = .landscapeLeft
            waitForLandscape()
            XCTAssertTrue(ctrl.waitForExistence(timeout: 5))
            XCTAssertTrue(app.buttons["terminal.hideKeyboard"].firstMatch.waitForExistence(timeout: 5))
            waitForSurfaceText("git log -1")
            shot(mode == "light" ? "19-writing-landscape-light" : "18-writing-landscape-dark")

            device.orientation = .portrait
            waitForPortrait()
        }
    }

    /// 4. More menu, Details sheet, Find, Text size (sheet + pinch), and Latest output when scrolled up.
    func test04MoreDetailsFindTextSizeAndLatestOutput() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal prototype") }
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        let savedOrientation = device.orientation
        defer {
            device.appearance = savedAppearance
            device.orientation = savedOrientation
        }
        device.orientation = .portrait

        // Watching: scroll up into git diff scrollback → Latest output in toolbar
        setAppearance(.dark)
        launch(["--demo", "--screen", "terminal:watch"])
        waitForSurfaceText("swift test")
        let surface = app.descendants(matching: .any)["terminal.surface"].firstMatch
        let latest = app.buttons["terminal.latestOutput"].firstMatch
        for _ in 0..<4 {
            if latest.exists { break }
            let start = surface.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            let end = surface.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85))
            start.press(forDuration: 0.05, thenDragTo: end)
        }
        XCTAssertTrue(latest.waitForExistence(timeout: 5), "Latest output button should appear when scrolled up")
        shot("28-latest-output-scrolled-dark")
        latest.tap()
        XCTAssertTrue(app.buttons["terminal.find"].firstMatch.waitForExistence(timeout: 5))

        // Find (Light + Dark)
        setAppearance(.light)
        app.buttons["terminal.find"].firstMatch.tap()
        let findField = app.textFields["terminal.find.field"].firstMatch
        XCTAssertTrue(findField.waitForExistence(timeout: 5))
        findField.typeText("Export")
        let findCount = app.staticTexts["terminal.find.count"].firstMatch
        XCTAssertTrue(findCount.waitForExistence(timeout: 10))
        let nextMatch = app.buttons["terminal.find.next"].firstMatch
        XCTAssertTrue(nextMatch.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        nextMatch.tap()
        shot("24-find-light")

        setAppearance(.dark)
        XCTAssertTrue(findCount.waitForExistence(timeout: 5))
        shot("25-find-dark")
        app.buttons["terminal.find.done"].firstMatch.tap()
        XCTAssertTrue(app.buttons["terminal.more"].firstMatch.waitForExistence(timeout: 5))

        // More menu (Watching Light) + Details sheet (Light) + Text size sheet + zoomed grid
        setAppearance(.light)
        app.buttons["terminal.more"].firstMatch.tap()
        waitFor("Details")
        waitFor("Text size")
        shot("20-more-menu-light")
        tap("Details")
        waitFor("Screen size")
        waitFor("columns")
        shot("22-details-sheet-light")
        tap("Done")
        waitGone("Screen size")

        // Text size sheet -> Larger x2 -> verify 15 pt -> zoomed grid -> pinch check -> reset default
        app.buttons["terminal.more"].firstMatch.tap()
        tap("Text size")
        let larger = app.buttons["terminal.textSize.larger"].firstMatch
        XCTAssertTrue(larger.waitForExistence(timeout: 5))
        larger.tap()
        larger.tap()
        let sizeValue = app.staticTexts["terminal.textSize.value"].firstMatch
        let pred15 = NSPredicate(format: "label == %@", "15 pt")
        let exp15 = XCTNSPredicateExpectation(predicate: pred15, object: sizeValue)
        XCTAssertEqual(XCTWaiter().wait(for: [exp15], timeout: 5), .completed)
        shot("26-text-size-sheet-light")
        tap("Done")
        waitGone("Use default")
        shot("27-text-size-zoomed-light")

        // Pinch gesture sanity check, then restore default 13 pt
        surface.pinch(withScale: 0.85, velocity: -0.8)
        app.buttons["terminal.more"].firstMatch.tap()
        tap("Text size")
        let useDefault = app.buttons["terminal.textSize.default"].firstMatch
        if useDefault.waitForExistence(timeout: 5) && useDefault.isEnabled {
            useDefault.tap()
        }
        tap("Done")

        // Writing mode: More menu (Dark) showing Paste & Release control, plus Details showing Locks at
        setAppearance(.dark)
        launch(["--demo", "--screen", "terminal:writing"])
        waitForSurfaceText("git diff --stat")
        let more = app.buttons["terminal.more"].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 10))
        more.tap()
        waitFor("Release control")
        waitFor("Paste")
        shot("21-more-menu-dark")
        tap("Details")
        waitFor("This iPhone")
        waitFor("Locks at")
        shot("23-details-sheet-dark")
        tap("Done")
    }

    /// 5. Connection states: reconnecting, connection lost with typed input warning, ended (exit 42), empty list.
    func test05ConnectionAndEmptyStates() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal prototype") }
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        let savedOrientation = device.orientation
        defer {
            device.appearance = savedAppearance
            device.orientation = savedOrientation
        }
        device.orientation = .portrait

        // Reconnecting (Dark)
        setAppearance(.dark)
        launch(["--demo", "--screen", "terminal:reconnecting"])
        waitForSurfaceText("git status")
        waitFor("Reconnecting…")
        shot("29-reconnecting-dark")

        // Connection lost with typed input warning (Dark + Light)
        launch(["--demo", "--screen", "terminal:input-stopped"])
        waitForSurfaceText("git push origin")
        waitFor("Input stopped. Check what arrived.")
        waitFor("Review output")
        shot("30-input-stopped-dark")

        setAppearance(.light)
        waitFor("Input stopped. Check what arrived.")
        shot("31-input-stopped-light")

        // Ended with exit code 42 (Dark + Light)
        setAppearance(.dark)
        launch(["--demo", "--screen", "terminal:ended"])
        waitForSurfaceText("exit 42")
        waitFor("Shell exited with code 42.")
        waitFor("New shell")
        shot("32-ended-exit42-dark")

        setAppearance(.light)
        waitFor("Shell exited with code 42.")
        shot("33-ended-exit42-light")

        // Empty list (Light + Dark), verify + is suppressed when empty state offers New shell
        launch(["--demo", "--screen", "terminal:empty"])
        waitFor("No open terminals")
        waitFor("New shell")
        XCTAssertFalse(app.buttons["terminals.newShell"].exists, "Plus button should be suppressed when empty state already offers New shell")
        shot("34-empty-list-light")

        setAppearance(.dark)
        waitFor("No open terminals")
        shot("35-empty-list-dark")
    }
}
