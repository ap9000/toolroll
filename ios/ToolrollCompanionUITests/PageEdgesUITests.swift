import UIKit
import XCTest

/// Every page has one side margin: its text, cards, live panel and dock start and end at the same two lines.
final class PageEdgesUITests: JourneyCase {
    private let gutter: CGFloat = 16
    private let inset: CGFloat = 16
    private let large = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"]
    private let largest = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]

    private func find(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    /// 320 and 390 are drawn inside the Simulator's own width; `nil` is that width itself, 430 on a Plus.
    private func eachLook(_ arguments: [String], _ check: (ClosedRange<CGFloat>, String) -> Void) {
        let looks: [(Int?, String, [String])] = [
            (320, "light", []), (390, "light", []), (nil, "light", []), (nil, "dark", []),
            (320, "light", large), (320, "light", largest)
        ]
        for (width, scheme, size) in looks {
            launch(["--demo", "--scheme", scheme] + (width.map { ["--page-width", "\($0)"] } ?? []) + arguments + size)
            let window = app.windows.firstMatch.frame
            let page = width.map { CGFloat($0) } ?? window.width
            let suffix = size.isEmpty ? "" : size == largest ? "-largest" : "-large"
            check((window.midX - page / 2 + gutter)...(window.midX + page / 2 - gutter), "\(width ?? Int(window.width))-\(scheme)\(suffix)")
        }
    }

    private func starts(_ id: String, at x: CGFloat, _ look: String) {
        let element = find(id)
        XCTAssertTrue(element.waitForExistence(timeout: 20), "\(id) \(look)")
        XCTAssertEqual(element.frame.minX, x, accuracy: 0.5, "\(id) starts, \(look)")
    }

    private func ends(_ id: String, at x: CGFloat, _ look: String) {
        XCTAssertTrue(find(id).waitForExistence(timeout: 5), look)
        XCTAssertEqual(find(id).frame.maxX, x, accuracy: 0.5, "\(id) ends, \(look)")
    }

    private func spans(_ ids: [String], _ edges: ClosedRange<CGFloat>, _ look: String) {
        for id in ids {
            starts(id, at: edges.lowerBound, look)
            ends(id, at: edges.upperBound, look)
        }
    }

    func testTaskPage() {
        eachLook(["--screen", "task:t-frame-limits"]) { edges, look in
            starts("task.title", at: edges.lowerBound, look)
            spans(["result.changed", "shelf.summary"], edges, look)
            let toggle = app.switches["Show before"].firstMatch
            XCTAssertTrue(toggle.waitForExistence(timeout: 5), look)
            XCTAssertGreaterThanOrEqual(toggle.frame.minX, edges.lowerBound - 0.5, look)
            XCTAssertLessThanOrEqual(toggle.frame.maxX, edges.upperBound + 0.5, look)
            shot("task-\(look)")
            find("Review diff").scrollIntoViewIfNeeded(in: app)
            XCTAssertTrue(find("Review diff").isHittable, look)
            starts("Review diff", at: edges.lowerBound, look)
            ends("More choices", at: edges.upperBound, look)
            XCTAssertEqual(find("shelf.summary").value as? String ?? "", "", look)
            if look.contains("-large") { shot("actions-\(look)") }
            tapShelf(edges, look)
            shot("task-open-\(look)")
        }
    }

    /// The open panel's words start where a card's words do, and its rows end in one line of arrows.
    private func tapShelf(_ edges: ClosedRange<CGFloat>, _ look: String) {
        find("shelf.summary").tap()
        let project = app.buttons["shelf.project.cadence"].firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 5), look)
        XCTAssertTrue(project.label.contains("Check the build"))
        XCTAssertEqual(project.frame.minX, edges.lowerBound + inset, accuracy: 0.5, "shelf row, \(look)")
        XCTAssertEqual(project.frame.maxX, edges.upperBound - inset, accuracy: 0.5, "shelf arrow, \(look)")
    }

    func testLead() {
        eachLook([]) { edges, look in
            let lead = app.tabBars.buttons["Lead"].firstMatch
            XCTAssertTrue(lead.waitForExistence(timeout: 20), look)
            lead.tap()
            spans(["composer.box"], edges, look)
            starts("shelf.summary", at: edges.lowerBound, look)
            ends("lead.model", at: edges.upperBound, look)
            shot("lead-\(look)")
        }
    }

    func testDirectChat() {
        eachLook(["--screen", "direct"]) { edges, look in
            spans(["shelf.summary", "composer.box"], edges, look)
            shot("direct-\(look)")
        }
    }

    func testLists() {
        eachLook([]) { edges, look in
            spans(["composer.box"], edges, look)
            cards(edges, "for-you-\(look)")
            app.tabBars.buttons["Threads"].tap()
            // A flat list: its rows run from side to side, and what they say keeps the page's margin.
            let heading = app.staticTexts["Needs you"].firstMatch
            XCTAssertTrue(heading.waitForExistence(timeout: 20), look)
            XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 5), look)
            shot("threads-\(look)")
            XCTAssertEqual(heading.frame.minX, edges.lowerBound, accuracy: 0.5, look)
            // At the accessibility sizes it stands under the project, at the same margin as every other word.
            if look.contains("-large") { starts("Select", at: edges.lowerBound, look) } else { ends("Select", at: edges.upperBound, look) }
        }
    }

    private func cards(_ edges: ClosedRange<CGFloat>, _ look: String) {
        let row = app.collectionViews.firstMatch.cells.element(boundBy: 1)
        XCTAssertTrue(row.waitForExistence(timeout: 20), look)
        shot(look)
        XCTAssertEqual(row.frame.minX, edges.lowerBound, accuracy: 0.5, look)
        XCTAssertEqual(row.frame.maxX, edges.upperBound, accuracy: 0.5, look)
    }
}
