import XCTest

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

    func button(_ label: String) -> XCUIElement {
        let exact = app.buttons[label]
        if exact.exists { return exact.firstMatch }
        return app.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", label)).firstMatch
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
