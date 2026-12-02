import XCTest

/// The app opens in its demo workspace (no Mac) and shows Work: proves the UI test runner can drive the app.
@MainActor
final class SmokeUITests: XCTestCase {
    func testDemoOpensOnWork() {
        let app = XCUIApplication()
        app.launchArguments = ["--demo"]
        app.launch()
        XCTAssertTrue(app.staticTexts["Needs you"].firstMatch.waitForExistence(timeout: 20) || app.buttons["Needs you"].firstMatch.waitForExistence(timeout: 5))
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "demo-work"
        shot.lifetime = .keepAlways
        add(shot)
    }
}
