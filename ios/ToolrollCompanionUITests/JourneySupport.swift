import UIKit
import XCTest

// Accessibility frames can report a 44-point target as 43.99999999999983 after scrolling.
let minimumTouchTarget: CGFloat = 44 - 0.1

@MainActor
struct CountedTaps {
    let app: XCUIApplication
    private(set) var count = 0

    func checkScreen() {
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Open on your Mac")).firstMatch.exists)
    }

    mutating func typeTitle(_ title: String, in field: XCUIElement) {
        if !field.waitForKeyboardFocus() { tap(field) }
        XCTAssertTrue(field.waitForKeyboardFocus())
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
    func launch(_ extra: [String] = [], on tab: String? = "For you", taskAlert: String? = nil, file: StaticString = #filePath, line: UInt = #line) {
        app.terminate()
        app.launchArguments = ["--soft-passkey"] + extra
        if let taskAlert { app.launchArguments += ["--task-alert", taskAlert] }
        app.launch(on: taskAlert == nil ? tab : nil, file: file, line: line)
    }

    func shot(_ name: String) {
        let screenshot = app.screenshot()
        if name == "76-chat-log-end-largest" {
            checkLighting(screenshot, scheme: "dark")
        } else if name.hasPrefix("p-"), let scheme = name.split(separator: "-").last, scheme == "light" || scheme == "dark" {
            checkLighting(screenshot, scheme: String(scheme))
        }
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let out = ProcessInfo.processInfo.environment["E2E_OUT"] {
            try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).png"))
        }
    }

    private func checkLighting(_ shot: XCUIScreenshot, scheme: String) {
        let args = app.launchArguments
        guard let index = args.firstIndex(of: "--scheme"), args.indices.contains(index + 1) else {
            XCTFail("The picture needs an explicit appearance at launch")
            return
        }
        XCTAssertEqual(args[index + 1], scheme)
        // The margin next to the status bar is the page background, even with the keyboard open.
        guard let image = shot.image.cgImage,
              let sample = image.cropping(to: CGRect(x: image.width / 25, y: image.height / 40, width: 1, height: 1)),
              let pixel = CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 1,
                                    space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
              let data = pixel.data else {
            XCTFail("Couldn’t read the picture’s background")
            return
        }
        pixel.draw(sample, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        XCTAssertEqual(data.load(as: UInt8.self) < 128, scheme == "dark", "The picture doesn’t match the requested appearance")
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

    /// Settles `element` between the navigation bar and the bottom dock (the running agents, a message box and the tab bar
    /// float over the list's last rows; the bar covers its first), with short drags, so a tap lands on it and not on
    /// either. Under them it counts as hittable all the same, and a tap at the top sends the list back to its start.
    func clearOfDock(_ element: XCUIElement) {
        let window = app.windows.firstMatch.frame
        let top = max(app.navigationBars.firstMatch.frame.maxY, window.minY + 120) + 12
        let agents = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'agent.'")).firstMatch
        let dock = [app.tabBars.firstMatch, app.textFields["work.prompt"], app.textViews["work.prompt"], app.textFields["workflow.adjust"], app.textViews["workflow.adjust"], agents].filter(\.exists).map(\.frame.minY)
        let bottom = min(window.maxY - 220, (dock.min() ?? window.maxY) - 12)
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

    /// Opens a finished thread from Threads, whose Recent section starts closed.
    func openSettledThread(_ title: String, file: StaticString = #filePath, line: UInt = #line) {
        let row = element(containing: title)
        let settled = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Recent'")).firstMatch
        XCTAssertTrue(settled.waitForExistence(timeout: 20), "no Recent section", file: file, line: line)
        if !row.exists { settled.tap() }
        XCTAssertTrue(row.waitForExistence(timeout: 10), title, file: file, line: line)
        row.tap()
    }

    /// Opens the menu of the Lead's title. The title's button carries the bar's own name, whatever conversation that is.
    /// `expect`: an item the open menu shows (iOS 26 lists some menu items as buttons, not menu items).
    func openTitleMenu(expect name: String, file: StaticString = #filePath, line: UInt = #line) {
        let bar = app.navigationBars.firstMatch
        XCTAssertTrue(bar.waitForExistence(timeout: 10), file: file, line: line)
        let title = bar.buttons[bar.identifier].firstMatch
        if !title.waitForExistence(timeout: 10) { dump("no-title-menu"); XCTFail("no title menu", file: file, line: line); return }
        title.tap()
        let begins = NSPredicate(format: "label BEGINSWITH %@", name)
        let opened = app.buttons.matching(begins).firstMatch.waitForExistence(timeout: 2) || app.menuItems.matching(begins).firstMatch.exists
        // A title menu opened through accessibility sometimes needs a press rather than a tap.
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

    // MARK: The decisions on For you

    /// The first card's words. Its two buttons are `decision.aside` and `decision.main`.
    var decision: XCUIElement { app.buttons["decision.card"].firstMatch }

    /// The line over the cards: a button once there are several to list.
    var decisionCount: XCUIElement { app.descendants(matching: .any)["decisions.count"].firstMatch }

    /// Brings a decision to the front from the list behind the count. Nothing is answered or put off.
    @discardableResult
    func front(_ title: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let back = app.buttons["decisions.later"].firstMatch
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in self.decision.exists || back.exists }, object: nil)
        _ = XCTWaiter.wait(for: [ready], timeout: 30)
        let onTop = { self.decision.exists && self.decision.label.localizedCaseInsensitiveContains(title) }
        let rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'decisions.row.'"))
        let named = rows.matching(NSPredicate(format: "label CONTAINS[c] %@", title)).firstMatch
        for round in 0..<2 {
            if round == 1 { if back.exists { back.tap() } else { break } }
            if onTop() { return decision }
            guard decisionCount.elementType == .button else { break }
            decisionCount.tap()
            XCTAssertTrue(rows.firstMatch.waitForExistence(timeout: 5), "the count didn't open the list", file: file, line: line)
            // The half sheet creates only the visible rows. Closing it resets the scroll position.
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.84))
            for _ in 0..<40 {
                if named.exists, named.isHittable {
                    named.tap()
                    XCTAssertTrue(rows.firstMatch.waitForNonExistence(timeout: 5), "the list stayed open", file: file, line: line)
                    XCTAssertTrue(onTop(), "Picking “\(title)” brought up a different card", file: file, line: line)
                    return decision
                }
                let last = rows.allElementsBoundByIndex.last
                let previous = last?.identifier
                let bottom = last?.frame.maxY
                start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -app.frame.height * 0.32)),
                            withVelocity: .slow, thenHoldForDuration: 0)
                if !named.exists, let end = rows.allElementsBoundByIndex.last,
                   end.identifier == previous, end.frame.maxY == bottom { break }
            }
            app.swipeDown(velocity: .fast)
        }
        dump("no-decision-\(title.prefix(24))")
        XCTFail("“\(title)” isn't among the decisions", file: file, line: line)
        return decision
    }

    /// Drags the first card sideways, far and fast enough to count unless told otherwise.
    func swipeDecision(right: Bool, by distance: CGFloat = 260, slow: Bool = false) {
        let start = decision.coordinate(withNormalizedOffset: CGVector(dx: right ? 0.15 : 0.85, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: right ? distance : -distance, dy: 0)),
                    withVelocity: slow ? .slow : .default, thenHoldForDuration: slow ? 0.2 : 0)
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

extension XCUIApplication {
    func openRoadmap() {
        tabBars.buttons["For you"].tap()
        navigationBars.buttons["More"].firstMatch.tap()
        buttons["Roadmap"].firstMatch.tap()
    }

    func editableField(_ identifier: String) -> XCUIElement {
        let types = [XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue]
        let editable = NSPredicate(format: "identifier == %@ AND elementType IN %@", identifier, types as NSArray)
        return descendants(matching: .any).matching(editable).firstMatch
    }

    /// Launch options that open a screen themselves.
    private static let opening = ["--screen", "--lead-tab", "--pair-payload", "--siri-draft", "--roadmap-draft", "--demo-alert", "--bench-terminal"]

    /// The app opens on the tab it was last on, which is whatever the test before left. So a test starts on `tab`, unless
    /// one of its launch options opens a screen. nil: the test looks at how the app opens. The iPad has no tabs.
    func launch(on tab: String?, file: StaticString = #filePath, line: UInt = #line) {
        launch()
        guard let tab, UIDevice.current.userInterfaceIdiom == .phone, !launchArguments.contains(where: Self.opening.contains) else { return }
        let button = tabBars.buttons[tab]
        XCTAssertTrue(button.waitForExistence(timeout: 30), "no \(tab) tab to start on", file: file, line: line)
        if !button.isSelected { button.tap() }
        XCTAssertTrue(button.wait(for: \.isSelected, toEqual: true, timeout: 5), "\(tab) didn't open", file: file, line: line)
    }
}

extension XCUIDevice {
    /// Switches between light and dark, and comes back once the Simulator has. It answers before it's done.
    func look(_ wanted: Appearance, file: StaticString = #filePath, line: UInt = #line) {
        appearance = wanted
        let deadline = Date().addingTimeInterval(10)
        while appearance != wanted, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
        XCTAssertEqual(appearance, wanted, "the Simulator didn't switch its appearance", file: file, line: line)
    }
}

extension XCUIElement {
    // `hasFocus` stays false for a text field on iOS 27, with the keyboard open in it.
    func waitForKeyboardFocus() -> Bool {
        let focus = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: self)
        return XCTWaiter.wait(for: [focus], timeout: 5) == .completed
    }

    func scrollIntoViewIfNeeded(in app: XCUIApplication) {
        var tries = 0
        while !isHittable && tries < 8 {
            app.swipeUp()
            tries += 1
        }
    }
}
