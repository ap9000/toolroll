import XCTest

@MainActor
struct CountedTaps {
    let app: XCUIApplication
    private(set) var count = 0

    func checkScreen() {
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Open on your Mac")).firstMatch.exists)
    }

    mutating func typeTitle(_ title: String, in field: XCUIElement) {
        // `hasFocus` stays false for a text field on iOS 27, with the keyboard open in it.
        func typing() -> Bool {
            let focus = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: field)
            return XCTWaiter.wait(for: [focus], timeout: 5) == .completed
        }
        if !typing() { tap(field) }
        XCTAssertTrue(typing())
        app.typeText(title)
        XCTAssertEqual(field.value as? String, title)
    }

    mutating func tap(_ target: XCUIElement) {
        XCTAssertTrue(target.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertTrue(target.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        checkScreen()
        count += 1
        target.tap()
    }
}

/// What every journey shares: launching the app with its DEBUG test hooks, waiting for words on screen, and keeping a
/// screenshot (and the accessibility tree) of each step. `E2E_OUT` (from `TEST_RUNNER_E2E_OUT`) names a folder on this
/// Mac to write them to as well; the result bundle keeps them either way.
@MainActor
class JourneyCase: XCTestCase {
    let app = XCUIApplication()

    override func setUp() async throws {
        continueAfterFailure = false
    }

    /// Launch with the software passkey (DEBUG only: the Simulator has no passkey sheet for toolroll.dev).
    func launch(_ extra: [String] = []) {
        app.terminate()
        app.launchArguments = ["--soft-passkey"] + extra
        app.launch()
    }

    func shot(_ name: String) {
        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let out = ProcessInfo.processInfo.environment["E2E_OUT"] {
            try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).png"))
        }
    }

    func dump(_ name: String) {
        // A name can carry a path ("missing-evidence/payouts…"): keep it one file.
        let name = name.replacingOccurrences(of: "/", with: "-")
        let tree = app.debugDescription
        let attachment = XCTAttachment(string: tree)
        attachment.name = "\(name).txt"
        attachment.lifetime = .keepAlways
        add(attachment)
        if let out = ProcessInfo.processInfo.environment["E2E_OUT"] {
            try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            try? tree.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).txt"), atomically: true, encoding: .utf8)
        }
    }

    /// Every failed journey leaves the screen it failed on, whatever step failed.
    override func tearDown() async throws {
        if (testRun?.totalFailureCount ?? 0) > 0 { dump("failed-\(name.replacingOccurrences(of: " ", with: "-"))") }
        try await super.tearDown()
    }

    /// Any element whose label (or value) contains `text`.
    func element(containing text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@ OR value CONTAINS[c] %@", text, text)).firstMatch
    }

    @discardableResult
    func waitFor(_ text: String, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let found = element(containing: text)
        if !found.waitForExistence(timeout: timeout) {
            dump("missing-\(text.prefix(24).replacingOccurrences(of: " ", with: "-"))")
            XCTFail("“\(text)” never appeared", file: file, line: line)
        }
        return found
    }

    /// Scrolls a long conversation back (swiping down) until `text` is on screen.
    @discardableResult
    func reveal(_ text: String, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let target = element(containing: text)
        let deadline = Date().addingTimeInterval(timeout)
        var swipes = 0
        while Date() < deadline {
            if target.exists && target.isHittable { return target }
            if target.exists || swipes > 12 { RunLoop.current.run(until: Date().addingTimeInterval(0.5)) } else { app.swipeDown(); swipes += 1 }
            if swipes > 12 && !target.exists { swipes = 0; for _ in 0..<12 { app.swipeUp() } }
        }
        if !target.exists { dump("unrevealed-\(text.prefix(24).replacingOccurrences(of: " ", with: "-"))"); XCTFail("“\(text)” never appeared", file: file, line: line) }
        return target
    }

    func waitGone(_ text: String, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) {
        let gone = NSPredicate(format: "exists == false")
        let expectation = XCTNSPredicateExpectation(predicate: gone, object: element(containing: text))
        if XCTWaiter().wait(for: [expectation], timeout: timeout) != .completed {
            XCTFail("“\(text)” is still on screen", file: file, line: line)
        }
    }

    /// A button, or a menu's item (an iOS 26 title menu lists its items as menu items, not buttons), by identifier or
    /// label: an exact match first, then one whose label contains `label`.
    func button(_ label: String) -> XCUIElement {
        for query in [app.buttons, app.menuItems] {
            let exact = query[label]
            if exact.exists { return exact.firstMatch }
        }
        // One lazy query over both kinds, so waiting for it works whether a button or a menu item appears.
        let either = NSPredicate(format: "(elementType == %d OR elementType == %d) AND (identifier == %@ OR label CONTAINS[c] %@)",
                                 XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.menuItem.rawValue, label, label)
        return app.descendants(matching: .any).matching(either).firstMatch
    }

    func showsMac(_ name: String) -> Bool {
        let bar = app.navigationBars.firstMatch
        let scope = app.staticTexts["home.scope"].firstMatch
        return (scope.exists && scope.label.contains(name)) || bar.identifier.contains(name)
            || bar.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch.exists
    }

    func waitForMac(_ name: String, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline, !showsMac(name) { RunLoop.current.run(until: Date().addingTimeInterval(0.5)) }
        if !showsMac(name) { dump("mac-\(name.replacingOccurrences(of: " ", with: "-"))"); XCTFail("\(name) isn't the Mac on screen", file: file, line: line) }
    }

    /// Swipes up until `element` exists: a lazy list (a half-height sheet's especially) makes rows below the fold only
    /// when they scroll into view.
    @discardableResult
    func scrollToExist(_ element: XCUIElement, swipes: Int = 8) -> Bool {
        var tries = 0
        while !element.waitForExistence(timeout: tries == 0 ? 5 : 1) && tries < swipes {
            app.swipeUp()
            tries += 1
        }
        return element.exists
    }

    /// Settles `element` between the navigation bar and the bottom dock (the composer and tab bar float over the
    /// list's last rows; the bar covers its first), with short drags, so a tap lands on it and not on either.
    func clearOfDock(_ element: XCUIElement) {
        let window = app.windows.firstMatch.frame
        let top = max(app.navigationBars.firstMatch.frame.maxY, window.minY + 120) + 12
        let bottom = window.maxY - 220
        let middle = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        var tries = 0
        while element.exists && tries < 10 && (element.frame.maxY > bottom || element.frame.minY < top) {
            let up = element.frame.maxY > bottom
            middle.press(forDuration: 0.05, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: up ? -160 : 160)))
            tries += 1
        }
    }

    /// Turns a switch on by tapping the switch itself (on iOS 26 the middle of a toggle's row is its label, which doesn't
    /// flip it), then checks it is on.
    func turnOn(_ toggle: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        if (toggle.value as? String) == "1" { return }
        toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap()
        let on = NSPredicate(format: "value == '1'")
        if XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: on, object: toggle)], timeout: 5) != .completed {
            toggle.switches.firstMatch.tap()
        }
        XCTAssertEqual(toggle.value as? String, "1", "the switch didn't turn on", file: file, line: line)
    }

    /// Opens a finished thread from Threads, whose Settled section starts closed.
    func openSettledThread(_ title: String, file: StaticString = #filePath, line: UInt = #line) {
        let row = element(containing: title)
        let settled = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Settled'")).firstMatch
        XCTAssertTrue(settled.waitForExistence(timeout: 20), "no Settled section", file: file, line: line)
        if !row.exists { settled.tap() }
        XCTAssertTrue(row.waitForExistence(timeout: 10), title, file: file, line: line)
        row.tap()
    }

    /// Opens the title's menu: Work's (projects, and the Macs when there are several) or Lead's (conversations and the
    /// lead's settings). The title is the bar's one button that isn't a toolbar control.
    /// `expect`: an item the open menu shows (iOS 26 lists some menu items as buttons, not menu items).
    func openTitleMenu(expect: String? = nil, file: StaticString = #filePath, line: UInt = #line) {
        if app.navigationBars["For you"].exists {
            tap("More", file: file, line: line)
            if let expect { scrollMenu(to: app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", expect)).firstMatch) }
            return
        }
        let toolbar = ["Activity", "Conversations", "Workflows", "Pages", "More", "Settings", "Back", "Done", "Cancel"]
        let title = app.navigationBars.firstMatch.buttons.matching(NSPredicate(format: "NOT (label IN %@) AND label != ''", toolbar)).firstMatch
        if !title.waitForExistence(timeout: 10) { dump("no-title-menu"); XCTFail("no title menu", file: file, line: line); return }
        // A title menu opened through accessibility sometimes needs a press rather than a tap.
        title.tap()
        let opened = expect.map { name in
            let begins = NSPredicate(format: "label BEGINSWITH %@", name)
            return app.buttons.matching(begins).firstMatch.waitForExistence(timeout: 2) || app.menuItems.matching(begins).firstMatch.exists
        }
            ?? app.menuItems.firstMatch.waitForExistence(timeout: 2)
        if !opened { title.press(forDuration: 0.8) }
    }

    /// More holds projects and Macs too, so what a journey wants can start below the menu's edge.
    func scrollMenu(to item: XCUIElement) {
        guard !item.waitForExistence(timeout: 3) || !item.isHittable else { return }
        shot("more-menu")
        for _ in 0..<5 where !(item.exists && item.isHittable) {
            let menu = app.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.6))
            menu.press(forDuration: 0.05, thenDragTo: menu.withOffset(CGVector(dx: 0, dy: -250)))
        }
    }

    func tap(_ label: String, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) {
        let target = button(label)
        if !target.waitForExistence(timeout: timeout) {
            dump("no-button-\(label.prefix(24).replacingOccurrences(of: " ", with: "-"))")
            XCTFail("no “\(label)” button", file: file, line: line)
            return
        }
        if !target.isHittable { target.scrollIntoViewIfNeeded(in: app) }
        target.tap()
    }

    /// Runs async work (the Mac's console) from a synchronous step.
    func onMac<T: Sendable>(_ work: @escaping @Sendable () async throws -> T, file: StaticString = #filePath, line: UInt = #line) throws -> T {
        let box = ResultBox<T>()
        let done = expectation(description: "mac")
        Task.detached { box.result = await captured(work); done.fulfill() }
        wait(for: [done], timeout: 60)
        return try box.result!.get()
    }
}

final class ResultBox<T>: @unchecked Sendable { var result: Result<T, Error>? }

func captured<T>(_ body: () async throws -> T) async -> Result<T, Error> {
    do { return .success(try await body()) } catch { return .failure(error) }
}

extension XCUIElement {
    func scrollIntoViewIfNeeded(in app: XCUIApplication) {
        var tries = 0
        while !isHittable && tries < 8 {
            app.swipeUp()
            tries += 1
        }
    }
}
