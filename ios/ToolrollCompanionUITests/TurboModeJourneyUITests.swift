import XCTest

@MainActor
final class TurboModeJourneyUITests: JourneyCase {
    func testTurboModeAsksBeforeARiskyStep() {
        for scheme in ["light", "dark"] {
            XCTContext.runActivity(named: "Turbo mode asks before a risky step (\(scheme))") { _ in
                app.terminate()
                app.launchArguments = ["--demo", "--scheme", scheme]
                app.launch()
                let tabs = app.tabBars.firstMatch
                XCTAssertTrue(tabs.waitForExistence(timeout: 20))
                tabs.buttons[scheme == "light" ? "For you" : "Threads"].tap()
                let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@",
                                                            "Allow this step?", "Check checkout totals")).firstMatch
                XCTAssertTrue(row.waitForExistence(timeout: 15))
                if !row.isHittable { row.scrollIntoViewIfNeeded(in: app) }
                row.tap()
                waitFor("Turbo mode on")
                waitFor("1 of 3")
                waitFor("git push origin checkout")
                shot("turbo-\(scheme)-status")
                let field = app.textFields["Message"].firstMatch.exists ? app.textFields["Message"].firstMatch : app.textViews.firstMatch
                XCTAssertTrue(field.waitForExistence(timeout: 10))
                field.tap()
                field.typeText("Keep the changes local")
                XCTAssertTrue(button("Allow once").isHittable)
                XCTAssertTrue(button("Don't allow").isHittable)
                for label in ["Allow once", "Don't allow"] {
                    XCTAssertGreaterThanOrEqual(button(label).frame.height, 44)
                }
                shot("turbo-\(scheme)-card")

                tap("Turbo mode on")
                waitFor("Runs on its own")
                waitFor("Always asks")
                waitFor("Automatic releases")
                waitFor("Activity")
                waitFor("3 automatic")
                shot("turbo-\(scheme)-details")
                tap("turbo.activity")
                waitFor("Ran npm test")
                shot("turbo-\(scheme)-activity")
                app.navigationBars["Activity"].buttons.firstMatch.tap()
                tap("Pause")
                waitFor("Every step asks until you resume.")
                waitFor("Resume")
                waitFor("Runs on its own when resumed")
                for label in ["Read files", "Edit files", "Run tests and builds", "Local git", "Always asks"] {
                    waitFor(label)
                }
                waitGone("Inactive")
                let paused = NSPredicate(format: "label CONTAINS %@ OR value == %@", "Paused", "Paused")
                XCTAssertTrue(app.descendants(matching: .any).matching(paused).firstMatch.exists)
                shot("turbo-\(scheme)-paused")
                tap("Done")
                tap("Turbo mode paused")
                tap("Resume")
                waitFor("Runs on its own")
                tap("Done")
                waitFor("Turbo mode on")
                waitFor("Keep the changes local")

                answer("Don't allow")
                waitFor("1 of 2")
                tap("Show all")
                waitFor("legacy-receipt.json")
                XCTAssertTrue(app.staticTexts["This would delete work."].firstMatch.isHittable)
                shot("turbo-\(scheme)-long")
                tap("Show less")
                tap("Show all")
                let viewport = app.scrollViews["turbo.command"].firstMatch
                let command = viewport.descendants(matching: .any).matching(
                    NSPredicate(format: "label CONTAINS %@", "legacy-receipt.json")
                ).firstMatch
                let more = button("More below")
                XCTAssertTrue(more.waitForExistence(timeout: 10))
                XCTAssertTrue(command.exists)
                XCTAssertGreaterThan(command.frame.height, 2 * viewport.frame.height)
                while more.exists {
                    let before = command.frame.minY - viewport.frame.minY
                    let height = viewport.frame.height
                    more.tap()
                    let moved = before - (command.frame.minY - viewport.frame.minY)
                    XCTAssertGreaterThan(moved, 0)
                    XCTAssertLessThan(moved, height)
                }
                waitGone("More below")
                XCTAssertLessThanOrEqual(command.frame.maxY, viewport.frame.maxY)
                answer("Allow once")
                waitFor("The input may contain a secret.")
                waitGone("Allow once")
                shot("turbo-\(scheme)-hidden")
                answer("Don't allow")
                waitGone("Allow this step?")
                waitFor("Keep the changes local")
            }
        }
    }

    private func answer(_ title: String) {
        let target = button(title)
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == true AND enabled == true AND hittable == true"), object: target)
        XCTAssertEqual(XCTWaiter().wait(for: [ready], timeout: 10), .completed)
        target.tap()
    }
}
