import XCTest

/// The app opens in its demo workspace (no Mac) and shows Work: proves the UI test runner can drive the app.
@MainActor
final class SmokeUITests: XCTestCase {
    func testDemoOpensOnWork() {
        let app = XCUIApplication()
        app.launchArguments = ["--demo"]
        app.launch()
        if UIDevice.current.userInterfaceIdiom == .phone {
            XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 20))
        } else {
            XCTAssertTrue(app.staticTexts["Needs you"].firstMatch.waitForExistence(timeout: 20) || app.buttons["Needs you"].firstMatch.waitForExistence(timeout: 5))
        }
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "demo-work"
        shot.lifetime = .keepAlways
        add(shot)
        if UIDevice.current.userInterfaceIdiom == .phone { checkPhoneWork(app) }
    }

    func testPhonePinArchiveRestoreAndCancelDelete() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone row gestures") }
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--demo"]
        app.launch()
        let elements = app.descendants(matching: .any)
        let task = elements["work.task.t-frame-limits"].firstMatch
        let first = elements["work.task.t-auth-refresh"].firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 15))
        if !task.isHittable { app.swipeUp() }
        XCTAssertTrue(task.wait(for: \.isHittable, toEqual: true, timeout: 5))

        func swipe(_ element: XCUIElement, right: Bool) {
            let left = element.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5))
            let end = element.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5))
            (right ? left : end).press(forDuration: 0.05, thenDragTo: right ? end : left)
        }
        swipe(task, right: true)
        XCTAssertTrue(app.staticTexts["Pinned"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertLessThan(task.frame.minY, first.frame.minY)
        keep(app, "demo-work-pinned")
        task.press(forDuration: 0.8)
        XCTAssertTrue(app.buttons["Unpin"].waitForExistence(timeout: 5))
        app.buttons["Delete"].firstMatch.tap()
        let cancel = app.buttons["Cancel"].firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        cancel.tap()
        XCTAssertTrue(task.wait(for: \.isHittable, toEqual: true, timeout: 5))
        swipe(task, right: false)
        XCTAssertTrue(task.waitForNonExistence(timeout: 5))
        app.buttons["More"].firstMatch.tap()
        let archived = app.menuItems["Archived"].exists ? app.menuItems["Archived"] : app.buttons["Archived"].firstMatch
        XCTAssertTrue(archived.waitForExistence(timeout: 5))
        archived.tap()
        XCTAssertTrue(task.wait(for: \.isHittable, toEqual: true, timeout: 5))
        swipe(task, right: false)
        XCTAssertTrue(app.staticTexts["Nothing archived"].waitForExistence(timeout: 5))
        app.segmentedControls.firstMatch.buttons["Needs you"].tap()
        XCTAssertTrue(task.waitForExistence(timeout: 5))
    }

    func testPhoneWorkComposerWhileScrollingAndEditing() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone composer") }
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.appearance = saved }
        for appearance in [XCUIDevice.Appearance.light, .dark] {
            device.appearance = appearance
            let app = XCUIApplication()
            app.launchArguments = ["--demo"]
            app.launch()
            let all = app.segmentedControls.firstMatch.buttons["All"]
            XCTAssertTrue(all.waitForExistence(timeout: 15))
            all.tap()
            let prompt = app.descendants(matching: .any)["work.prompt"].firstMatch
            XCTAssertTrue(prompt.wait(for: \.isHittable, toEqual: true, timeout: 5))
            let tabs = app.tabBars.firstMatch
            XCTAssertLessThan(prompt.frame.maxY, tabs.frame.minY)
            let name = appearance == .dark ? "dark" : "light"
            keep(app, "demo-work-edge-" + name)
            app.swipeUp()
            let last = app.descendants(matching: .any)["work.task.t-restore-wipe"].firstMatch
            XCTAssertTrue(last.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertLessThanOrEqual(last.frame.maxY, prompt.frame.minY)
            prompt.tap()
            XCTAssertTrue(tabs.waitForNonExistence(timeout: 5))
            let draft = "Review the changes to sign-in and check whether a returning customer can still finish checkout after refreshing the page."
            prompt.typeText(draft)
            if let keyboard = app.keyboards.allElementsBoundByIndex.first {
                XCTAssertLessThanOrEqual(prompt.frame.maxY, keyboard.frame.minY)
            }
            keep(app, "demo-work-draft-" + name)
            app.buttons["Dismiss keyboard"].tap()
            XCTAssertTrue(tabs.waitForExistence(timeout: 5))
            XCTAssertEqual(prompt.value as? String, draft)
            XCTAssertLessThan(prompt.frame.maxY, tabs.frame.minY)
            app.terminate()
        }
    }

    /// Demo Lead: the title menu offers New Conversation and New Lead…; New Conversation moves the conversation to
    /// Earlier at once, it opens read only, and Back returns to the empty current one.
    func testDemoNewConversationAndEarlier() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone title menu") }
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--lead-tab"]
        app.launch()
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        let title = app.navigationBars.firstMatch.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Lead'")).firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        title.tap()
        let new = app.buttons["New Conversation"]
        if !new.waitForExistence(timeout: 3) { title.press(forDuration: 0.8) }
        XCTAssertTrue(new.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["New Lead…"].exists)
        keep(app, "iphone-title-menu")
        new.tap()
        title.tap()
        let earlier = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'What needs me'")).firstMatch
        if !earlier.waitForExistence(timeout: 3) { title.press(forDuration: 0.8) }
        XCTAssertTrue(earlier.waitForExistence(timeout: 5), "the conversation just moved is listed under Earlier")
        keep(app, "iphone-title-menu-earlier")
        earlier.tap()
        let back = app.buttons["Back to Current Conversation"]
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        XCTAssertFalse(composer.exists, "an earlier conversation has no composer")
        keep(app, "iphone-earlier-after-new")
        back.tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
    }

    private func keep(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
        if let out = ProcessInfo.processInfo.environment["SHOTS_OUT"] {
            try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).png"))
        }
    }

    private func checkPhoneWork(_ app: XCUIApplication) {
        let scope = app.segmentedControls.firstMatch
        let elements = app.descendants(matching: .any)
        let tabs = app.tabBars.firstMatch
        XCTAssertTrue(tabs.waitForExistence(timeout: 5))
        app.buttons["Activity"].tap()
        let activity = app.navigationBars["Activity"]
        XCTAssertTrue(activity.waitForExistence(timeout: 5))
        XCTAssertTrue(elements["activity.task.t-live-watch"].waitForExistence(timeout: 5))
        activity.buttons["Done"].tap()
        XCTAssertTrue(activity.waitForNonExistence(timeout: 5))
        scope.buttons["All"].tap()
        let finished = elements["work.task.t-restore-wipe"]
        XCTAssertTrue(scope.buttons["All"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        let prompt = elements["work.prompt"]
        XCTAssertTrue(prompt.wait(for: \.isHittable, toEqual: true, timeout: 5))
        app.swipeUp()
        XCTAssertTrue(finished.waitForExistence(timeout: 10))
        XCTAssertTrue(finished.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertLessThan(finished.frame.maxY, prompt.frame.minY)
        XCTAssertLessThan(prompt.frame.maxY, tabs.frame.minY)
        prompt.tap()
        XCTAssertTrue(tabs.waitForNonExistence(timeout: 5))
        prompt.typeText("Check the last row on a small phone.")
        XCTAssertTrue(prompt.isHittable)
        app.buttons["Dismiss keyboard"].tap()
        XCTAssertTrue(tabs.waitForExistence(timeout: 5))
        app.swipeDown()
        XCTAssertTrue(scope.wait(for: \.isHittable, toEqual: true, timeout: 5))
        app.buttons["More"].firstMatch.tap()
        let running = app.menuItems["Running"].exists ? app.menuItems["Running"] : app.buttons["Running"].firstMatch
        running.tap()
        XCTAssertTrue(finished.waitForNonExistence(timeout: 10))
        XCTAssertTrue(elements["work.task.t-live-watch"].waitForExistence(timeout: 10))
        scope.buttons["Needs you"].tap()

        for (id, action) in [("t-auth-refresh", "Approve and build"), ("t-frame-limits", "Accept result")] {
            let task = elements["work.task.\(id)"]
            if !task.isHittable { app.swipeUp() }
            XCTAssertTrue(task.wait(for: \.isHittable, toEqual: true, timeout: 10))
            task.tap()
            let primary = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", action)).firstMatch
            XCTAssertTrue(primary.waitForExistence(timeout: 10))
            XCTAssertTrue(tabs.waitForNonExistence(timeout: 5))
            XCTAssertTrue(primary.isHittable)
            XCTAssertTrue(app.frame.contains(primary.frame))
            if id == "t-frame-limits" {
                XCTAssertTrue(app.buttons["Send back"].isHittable)
                let caption = elements["review.effect"]
                XCTAssertTrue(caption.exists && app.frame.contains(caption.frame))
                let diff = app.buttons["Review diff"]
                XCTAssertTrue(diff.wait(for: \.isEnabled, toEqual: true, timeout: 10))
                diff.tap()
                XCTAssertTrue(app.buttons["Long lines"].waitForExistence(timeout: 10))
                XCTAssertFalse(tabs.exists)
                app.navigationBars.buttons.element(boundBy: 0).tap()
                XCTAssertTrue(primary.waitForExistence(timeout: 10))
            } else {
                let note = elements["decision.note"]
                XCTAssertTrue(note.isHittable && app.frame.contains(note.frame))
                XCTAssertTrue(app.navigationBars["api-gateway · #36"].waitForExistence(timeout: 5))
            }
            app.navigationBars.buttons.element(boundBy: 0).tap()
            XCTAssertTrue(tabs.waitForExistence(timeout: 5))
        }
    }

    /// Lead with the software keyboard up (the Simulator shows it when no hardware keyboard is connected): the composer
    /// sits right above the keyboard, the conversation (or its start hint) stays visible above it, and a tap on the
    /// conversation puts the keyboard away. With a hardware keyboard connected there is no keyboard to check.
    func testLeadComposerSitsAboveTheKeyboard() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        var sawKeyboard = false
        for (name, extra) in [("messages", [String]()), ("empty", ["--lead-task", "t-auth-refresh"])] {
            let app = XCUIApplication()
            app.launchArguments = ["--demo", "--lead-tab"] + extra
            app.launch()
            let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
            let field = composer.waitForExistence(timeout: 20) ? composer : app.descendants(matching: .any)["Message"].firstMatch
            XCTAssertTrue(field.waitForExistence(timeout: 10), "\(name): composer")
            if name == "empty" { XCTAssertTrue(app.staticTexts["Ask the lead about this task."].waitForExistence(timeout: 10)) }
            save(app, "\(name)-keyboard-down")
            field.tap()
            let keyboard = app.keyboards.firstMatch
            guard keyboard.waitForExistence(timeout: 5) else { continue }
            sawKeyboard = true
            RunLoop.current.run(until: Date().addingTimeInterval(1))
            save(app, "\(name)-keyboard-up")
            XCTAssertTrue(field.isHittable, "\(name): composer under the keyboard")
            XCTAssertLessThanOrEqual(field.frame.maxY, keyboard.frame.minY + 1, "\(name): composer under the keyboard")
            XCTAssertGreaterThan(field.frame.minY, app.frame.height * 0.25, "\(name): composer jumped to the top")
            if name == "empty" {
                let hint = app.staticTexts["Ask the lead about this task."]
                let top = app.navigationBars.firstMatch.frame.maxY
                XCTAssertTrue(hint.frame.maxY > top && hint.frame.minY < field.frame.minY, "empty: start hint hidden with the keyboard up")
            } else {
                // The newest message stays in view above the composer (the conversation is never a blank pane).
                let last = app.buttons.matching(NSPredicate(format: "label == %@", "More: Plan change")).firstMatch
                XCTAssertTrue(last.frame.minY > app.navigationBars.firstMatch.frame.maxY && last.frame.maxY <= field.frame.minY,
                              "messages: the newest message isn't in view above the composer")
            }
            field.typeText("Hello")
            // A tap on the conversation, clear of the header, the cards' buttons and the composer, puts the keyboard away.
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0)).withOffset(CGVector(dx: 0, dy: field.frame.minY - 40)).tap()
            XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5), "\(name): tapping the conversation keeps the keyboard up")
            save(app, "\(name)-after-tap")
            if name == "messages" {
                // The title is the conversation menu: the lead, projects, tasks, and the lead's settings.
                let title = app.navigationBars.firstMatch.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Lead")).firstMatch
                XCTAssertTrue(title.waitForExistence(timeout: 5), "no conversation title menu")
                title.tap()
                if !app.buttons["All projects"].waitForExistence(timeout: 2) { title.press(forDuration: 0.8) }
                XCTAssertTrue(app.buttons["All projects"].waitForExistence(timeout: 5))
                XCTAssertTrue(app.buttons["Lead Model and Projects…"].exists)
                save(app, "title-menu")
            }
            app.terminate()
        }
        if !sawKeyboard { throw XCTSkip("a hardware keyboard is connected: no software keyboard to check") }
    }

    private func save(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
        if let dir = ProcessInfo.processInfo.environment["LEAD_SHOTS"] {
            try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}

/// Uses the built-in streaming fixture on an isolated iPhone simulator.
@MainActor
final class WatchOutputUITests: JourneyCase {
    func testDemoOutput() {
        let device = XCUIDevice.shared
        let original = device.appearance
        defer { device.appearance = original }
        device.appearance = .light
        launch(["--demo"])
        tap("All")
        tap("More")
        tap("Running")
        let task = app.descendants(matching: .any)["work.task.t-live-watch"].firstMatch
        XCTAssertTrue(task.wait(for: \.isHittable, toEqual: true, timeout: 10))
        task.tap()
        tap("Watch live output")
        tap("Output")

        let surface = app.descendants(matching: .any)["watch.output"].firstMatch
        XCTAssertTrue(surface.wait(for: \.isHittable, toEqual: true, timeout: 10))
        waitFor("Reading the task")
        shot("09-demo-output-light")
        surface.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 18, dy: 9)).doubleTap()
        waitFor("Copy")
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        XCTAssertFalse(app.menuItems["Paste"].exists)
        shot("09-demo-copy")
        tap("Copy")

        tap("Find in output")
        let field = app.textFields["Find in output"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText("Reading")
        let next = app.buttons["Next match"]
        XCTAssertTrue(next.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        next.tap()
        shot("09-demo-find")
        tap("Close Find")
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        app.segmentedControls.buttons["Activity"].firstMatch.tap()
        waitFor("Running the tests")
        device.appearance = .dark
        tap("Output")
        XCTAssertTrue(surface.waitForExistence(timeout: 10))
        waitFor("swift test")
        shot("09-demo-output-dark")
        tap("Done")
        waitFor("Watch live output")
    }
}
