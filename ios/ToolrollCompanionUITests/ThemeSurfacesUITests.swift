import XCTest

/// Verifies consistent themed surfaces across For you, Task Detail, Lead (incl. composer band), Roadmap,
/// Terminals, Settings, and sheets in dark and light mode for every built-in theme (demo mode).
@MainActor
final class ThemeSurfacesUITests: JourneyCase {
    private static let themes = [
        "system",
        "catppuccin",
        "tokyo-night",
        "rose-pine",
        "flexoki",
        "night-ferry",
        "fern-print",
        "salt-air",
        "violet-index",
    ]

    private func captureCoreScreens(theme: String, mode: String, extras: Bool = false) {
        launch(["--demo", "--theme", theme])
        XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 20), "\(theme) \(mode): For you never appeared")
        XCTAssertTrue(decision.waitForExistence(timeout: 10))
        shot("\(theme)-work-\(mode)")

        // Activity sheet
        tap("More")
        tap("Activity")
        XCTAssertTrue(app.navigationBars["Activity"].waitForExistence(timeout: 10), "\(theme) \(mode): Activity sheet missing")
        let activityRow = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "activity.task.")).firstMatch
        XCTAssertTrue(activityRow.waitForExistence(timeout: 10), "\(theme) \(mode): Activity rows missing")
        shot("\(theme)-activity-\(mode)")
        app.navigationBars["Activity"].buttons["Done"].tap()
        XCTAssertTrue(app.navigationBars["Activity"].waitForNonExistence(timeout: 5))

        // Terminals list
        tap("More")
        tap("Terminals")
        waitFor("Shell 7A31")
        shot("\(theme)-terminals-\(mode)")
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 10))

        // Task detail
        front("Cap message size and pace large replies").tap()
        XCTAssertTrue(app.buttons["Review diff"].waitForExistence(timeout: 10))
        shot("\(theme)-task-\(mode)")
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(app.tabBars.firstMatch.waitForExistence(timeout: 10))

        // Settings sheet (plus Appearance sub-page when extras enabled)
        tap("More")
        tap("Settings")
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
        shot("\(theme)-settings-\(mode)")
        if extras {
            let appearanceRow = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Appearance")).firstMatch
            XCTAssertTrue(appearanceRow.waitForExistence(timeout: 5))
            appearanceRow.tap()
            XCTAssertTrue(app.navigationBars["Appearance"].waitForExistence(timeout: 10))
            shot("\(theme)-appearance-\(mode)")
        }
        let closeSettings = app.buttons["settings.close"].firstMatch
        XCTAssertTrue(closeSettings.waitForExistence(timeout: 5))
        closeSettings.tap()
        XCTAssertTrue(app.tabBars.firstMatch.waitForExistence(timeout: 10))

        // Threads tab (themed grouped surface + badges + toolbar)
        app.tabBars.buttons["Threads"].tap()
        if !app.navigationBars["Threads"].waitForExistence(timeout: 3) {
            app.tabBars.buttons["Threads"].tap()
        }
        XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 10), "\(theme) \(mode): Threads nav bar missing")
        let needsHeading = app.staticTexts["Needs you"].firstMatch
        XCTAssertTrue(needsHeading.waitForExistence(timeout: 10), "\(theme) \(mode): Needs you section missing on Threads")
        shot("\(theme)-threads-\(mode)")

        // Lead tab (messages + composer band)
        app.tabBars.buttons["Lead"].tap()
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        let field = composer.waitForExistence(timeout: 15) ? composer : app.descendants(matching: .any)["Message"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "\(theme) \(mode): Lead composer missing")
        let newestCard = app.buttons.matching(NSPredicate(format: "label == %@", "More: Stop task")).firstMatch
        _ = newestCard.waitForExistence(timeout: 10)
        shot("\(theme)-lead-\(mode)")

        if extras {
            let convButton = app.navigationBars.buttons["Conversations"].firstMatch
            if convButton.waitForExistence(timeout: 5) {
                convButton.tap()
                XCTAssertTrue(app.navigationBars["Conversations"].waitForExistence(timeout: 10))
                shot("\(theme)-conversations-\(mode)")
                app.navigationBars["Conversations"].buttons["Done"].tap()
                XCTAssertTrue(app.navigationBars["Conversations"].waitForNonExistence(timeout: 5))
            }
        }

        // Roadmap from For you
        app.openRoadmap()
        let firstRoadmap = app.descendants(matching: .any)["roadmap.row.rm_demo_2"].firstMatch
        XCTAssertTrue(firstRoadmap.waitForExistence(timeout: 15), "\(theme) \(mode): Roadmap rows missing")
        shot("\(theme)-roadmap-\(mode)")

        if extras {
            // Empty Lead thread (direct 1:1 check against owner report screenshot)
            launch(["--demo", "--theme", theme, "--lead-tab", "--lead-task", "t-auth-refresh"])
            XCTAssertTrue(app.staticTexts["Ask the lead about this task."].waitForExistence(timeout: 15))
            shot("\(theme)-lead-empty-\(mode)")
        }
    }

    func testLeadKeyboardTokyoNightDark() {
        launch(["--demo", "--theme", "tokyo-night", "--scheme", "dark"])
        let prompt = app.descendants(matching: .any)["work.prompt"].firstMatch
        XCTAssertTrue(prompt.wait(for: \.isHittable, toEqual: true, timeout: 15))
        prompt.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        shot("tokyo-night-work-keyboard-dark")

        launch(["--demo", "--theme", "tokyo-night", "--scheme", "dark", "--lead-tab"])
        let field = app.descendants(matching: .any)["Message"].firstMatch
        XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 15))
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        shot("tokyo-night-lead-keyboard-dark")
    }

    func testAllThemesDark() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone theming") }
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.look(saved) }
        device.look(.dark)

        for theme in Self.themes {
            captureCoreScreens(theme: theme, mode: "dark", extras: theme == "night-ferry" || theme == "system")
        }
    }

    func testNightFerryAndSystemLight() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone theming") }
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.look(saved) }
        device.look(.light)

        for theme in Self.themes {
            captureCoreScreens(theme: theme, mode: "light", extras: theme == "night-ferry" || theme == "system")
        }
    }

    /// Proves switching themes live through Settings → Appearance updates every tab without relaunching.
    func testLiveSwitchViaSettingsAppearance() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone theming") }
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.look(saved) }
        device.look(.dark)

        launch(["--demo"])
        XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 20))
        tap("More")
        tap("Settings")
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
        let appearanceRow = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Appearance")).firstMatch
        XCTAssertTrue(appearanceRow.waitForExistence(timeout: 5))
        appearanceRow.tap()
        XCTAssertTrue(app.navigationBars["Appearance"].waitForExistence(timeout: 10))

        let nightFerry = app.buttons["Night Ferry"].firstMatch
        if !nightFerry.isHittable { app.swipeUp() }
        XCTAssertTrue(nightFerry.wait(for: \.isHittable, toEqual: true, timeout: 10))
        nightFerry.tap()
        XCTAssertTrue(app.navigationBars["Appearance"].exists, "Selecting a theme must keep Appearance pushed")
        XCTAssertTrue(nightFerry.wait(for: \.isSelected, toEqual: true, timeout: 5))
        shot("live-switch-appearance-dark")

        // Navigate back to Settings root and verify value label updated
        app.navigationBars["Appearance"].buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Night Ferry"].waitForExistence(timeout: 5))
        shot("live-switch-settings-dark")

        let closeSettings = app.buttons["settings.close"].firstMatch
        XCTAssertTrue(closeSettings.waitForExistence(timeout: 5))
        closeSettings.tap()
        XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 10))
        shot("live-switch-work-dark")

        app.tabBars.buttons["Threads"].tap()
        XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 10))
        shot("live-switch-threads-dark")

        app.tabBars.buttons["Lead"].tap()
        let newestCard = app.buttons.matching(NSPredicate(format: "label == %@", "More: Stop task")).firstMatch
        XCTAssertTrue(newestCard.waitForExistence(timeout: 15))
        shot("live-switch-lead-dark")
    }
}
