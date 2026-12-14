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
            if id == "t-frame-limits" {
                let next = app.buttons["Next card"]
                XCTAssertTrue(next.wait(for: \.isHittable, toEqual: true, timeout: 5))
                next.tap()
                XCTAssertTrue(elements["work.task.t-auth-refresh"].waitForNonExistence(timeout: 5))
            }
            let task = elements["work.task.\(id)"]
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
}
