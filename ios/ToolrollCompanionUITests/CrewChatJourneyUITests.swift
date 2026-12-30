import XCTest

@MainActor
final class CrewChatJourneyUITests: JourneyCase {
    private var taps = 0

    private func open(_ state: String = "crew", _ extra: [String] = []) {
        launch(["--demo", "--lead-tab", "--shelf-seen", "--debug-state", state] + extra)
        XCTAssertTrue(find("crew.cost").waitForExistence(timeout: 10))
        taps = 0
    }

    private func find(_ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id].firstMatch
    }

    private func tap(_ id: String) {
        let item = find(id)
        XCTAssertTrue(item.waitForExistence(timeout: 5), id)
        if !item.isHittable {
            for _ in 0..<5 where !item.isHittable {
                if item.frame.midY < app.frame.midY { app.swipeDown() }
                else { app.swipeUp() }
            }
        }
        XCTAssertTrue(item.isHittable, id)
        item.tap()
        taps += 1
    }

    private func show(_ filter: String) {
        let title = app.navigationBars.firstMatch.descendants(matching: .any)["Lead"].firstMatch
        title.tap()
        let choice = button(filter)
        if !choice.waitForExistence(timeout: 3) { title.press(forDuration: 0.8) }
        XCTAssertTrue(choice.waitForExistence(timeout: 5), filter)
        if filter == "Problems" { shot("crew-filter") }
        choice.tap()
        XCTAssertTrue(button("Lead Model and Projects…").waitForNonExistence(timeout: 5), filter)
        if filter != "All messages" { waitFor("\(filter) only", timeout: 5) }
        taps += 2
    }

    func testOpenFromAnotherTabAndTurnOnFromTheCard() {
        launch(["--demo", "--debug-state", "crew"])
        let lead = app.tabBars.buttons["Lead"].firstMatch
        XCTAssertTrue(lead.waitForExistence(timeout: 10))
        XCTAssertFalse(find("crew.cost").exists)
        lead.tap()
        XCTAssertTrue(find("crew.cost").waitForExistence(timeout: 10))
        XCTAssertTrue(find("crew.post.4").waitForExistence(timeout: 5))

        launch(["--demo", "--lead-tab", "--shelf-seen", "--debug-state", "crew-card"])
        let turnOn = app.buttons["Turn on: Turn on crew chat for List redraw?"].firstMatch
        XCTAssertTrue(turnOn.waitForExistence(timeout: 10))
        XCTAssertFalse(find("crew.cost").exists)
        for line in ["Two agents edit the same file.", "They share one chat, and you can read all of it.", "Estimated cost $2.40"] {
            XCTAssertTrue(app.staticTexts[line].exists, line)
        }
        let rest = app.staticTexts["Work and approvals stay the same."].firstMatch
        XCTAssertFalse(rest.exists)
        shot("crew-card")
        app.buttons["More: Turn on crew chat for List redraw?"].firstMatch.tap()
        tap("Show details", timeout: 5)
        XCTAssertTrue(rest.waitForExistence(timeout: 5))
        shot("crew-card-details")
        turnOn.tap()
        XCTAssertTrue(find("crew.cost").waitForExistence(timeout: 10))
        XCTAssertTrue(find("crew.post.1").waitForExistence(timeout: 5))
        XCTAssertFalse(turnOn.exists)
        shot("crew-card-on")
    }

    func testReadFilterAndOpenConversations() {
        open()
        show("Decisions")
        XCTAssertTrue(find("crew.post.1").waitForExistence(timeout: 5))
        XCTAssertFalse(find("crew.post.4").exists)
        show("Problems")
        tap("crew.thread.4")
        waitFor("Use the message ID")
        shot("crew-thread")
        tap("crew.close")
        show("All messages")
        XCTAssertFalse(find("crew.post.6").exists)
        tap("crew.thread.6")
        waitFor("Can you check this on a small phone?")
        tap("crew.close")
    }

    func testResolveAndStop() {
        open()
        show("Plans")
        taps = 0
        tap("crew.first.3")
        XCTAssertEqual(taps, 1)
        waitFor("Decision sent")
        XCTAssertTrue(find("crew.first.3").waitForNonExistence(timeout: 5))
        taps = 0
        tap("crew.stop.1")
        XCTAssertEqual(taps, 1)
        waitFor("Stop requested")
        XCTAssertTrue(find("crew.stop.1").waitForNonExistence(timeout: 5))
    }

    private func compose(_ command: String, _ text: String) {
        taps = 0
        tap("crew.actions.4")
        let choice = command == "Reply" ? "crew.reply.4" : "crew.redirect.4"
        if find(choice).waitForExistence(timeout: 1) { tap(choice) }
        else { tap(command) }
        XCTAssertLessThanOrEqual(taps, 2)
        XCTAssertTrue(find("crew.input").waitForExistence(timeout: 5))
        shot("crew-\(command)")
        find("crew.input").typeText(text)
        tap("crew.send")
    }

    func testReplyRetryAndRedirect() {
        open("crew-failed")
        show("Problems")
        compose("Reply", "Keep the selection visible.")
        XCTAssertTrue(find("crew.retry").waitForExistence(timeout: 5))
        shot("crew-failed")
        tap("crew.retry")
        waitFor("Message sent")
        tap("crew.thread.4")
        waitFor("Keep the selection visible.")
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", "Keep the selection visible.")).count, 1)
        tap("crew.close")
        compose("Redirect Codex", "Test the narrowest phone.")
        waitFor("Redirect sent")
    }

    func testComposerClearance() {
        let large = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
        for (width, scheme, size) in [(390, "light", []), (390, "dark", []), (320, "light", []), (320, "dark", []), (320, "light", large)] {
            open("crew", ["--crew-width", "\(width)", "--scheme", scheme] + size)
            let name = "crew-\(width)-\(size.isEmpty ? scheme : "large")"
            let field = find("Message")
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            XCTAssertTrue(find("crew.post.4").waitForExistence(timeout: 5))
            shot(name)
            let edge = (app.frame.width - CGFloat(width)) / 2
            let area = CGRect(x: edge - 1, y: 0, width: CGFloat(width) + 2, height: field.frame.minY)
            let bar = find("crew.viewport")
            XCTAssertFalse(find("shelf.project.toolroll").exists)
            for id in ["crew.cost", "crew.viewport"] + (size.isEmpty ? ["crew.stop.1", "crew.actions.4", "crew.post.4", "crew.thread.4"] : []) {
                let item = find(id)
                XCTAssertTrue(item.waitForExistence(timeout: 5), id)
                XCTAssertTrue(area.contains(item.frame), "\(id) \(item.frame) in \(area)")
                if id != "crew.post.4" { XCTAssertGreaterThanOrEqual(item.frame.height, 44, id) }
            }
            if size.isEmpty {
                XCTAssertEqual(bar.frame.height, 44, accuracy: 1)
                // With the model row above the message box, the latest messages show whole and both their threads can be tapped.
                XCTAssertEqual(whole([1, 2, 3, 4]).suffix(width == 390 ? 3 : 2), width == 390 ? [2, 3, 4] : [3, 4], name)
                for id in ["crew.thread.4", "crew.thread.6"] { XCTAssertTrue(find(id).isHittable, "\(name) \(id)") }
            }
            // Top to bottom, none over another: the last thread, live work, the model, the message box.
            let stack = (size.isEmpty ? ["crew.thread.6"] : []) + ["shelf.summary", "lead.model"]
            for (upper, lower) in zip(stack.map(find), stack.dropFirst().map(find) + [field]) {
                XCTAssertLessThanOrEqual(upper.frame.maxY, lower.frame.minY + 1, "\(name) \(upper.identifier)")
            }
            taps = 0
            tap("crew.cost")
            let stop = button("Stop Claude")
            XCTAssertTrue(stop.waitForExistence(timeout: 5))
            if width == 320 { shot("\(name)-cost") }
            stop.tap()
            taps += 1
            XCTAssertEqual(taps, 2)
            waitFor("Stop requested")
            // The menu holds a Stop for every agent, so no notice may take its place.
            XCTAssertTrue(find("crew.cost").isHittable, name)
            XCTAssertTrue(area.contains(find("crew.cost").frame), name)
            if width == 320 { shot("\(name)-notice") }
            XCTAssertTrue(find("crew.stop.3").waitForNonExistence(timeout: 5))
        }
    }

    /// The smallest iPhone the app runs on is 375 by 667 points. This passes on that one too, and says what shows there.
    func testTheNewestMessageShowsWholeAboveTheKeyboard() {
        open()
        XCTAssertTrue(find("crew.post.4").waitForExistence(timeout: 5))
        shot("crew-keyboard-closed")
        let closed = whole([1, 2, 3, 4])
        find("Message").tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let settled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in self.find("crew.thread.6").isHittable }, object: nil)
        let result = XCTWaiter.wait(for: [settled], timeout: 5)
        shot("crew-keyboard-open")
        let model = find("lead.model"), field = find("Message"), keys = app.keyboards.firstMatch.frame
        XCTContext.runActivity(named: "\(Int(app.frame.width)) by \(Int(app.frame.height)): whole \(closed), with the keyboard \(whole([1, 2, 3, 4]))") { _ in }
        XCTAssertEqual(result, .completed)
        XCTAssertTrue(whole([4]) == [4], "The newest message is cut: \(find("crew.post.4").frame)")
        XCTAssertTrue(model.isHittable)
        XCTAssertLessThanOrEqual(model.frame.maxY, field.frame.minY + 1)
        XCTAssertLessThanOrEqual(field.frame.maxY, keys.minY + 1)
    }

    /// Which of these posts show whole, name and words, between the crew line and the live shelf of an 844 pt tall phone,
    /// whose bar starts 47 points down. The list ends at the bottom, so a taller screen only adds room at the top.
    private func whole(_ posts: [Int]) -> [Int] {
        // The first 18 points under the line fade out.
        let top = find("crew.viewport").frame.maxY + 18
            + max(0, app.frame.height - app.navigationBars.firstMatch.frame.minY - (844 - 47))
        let end = find("shelf.summary").frame.minY
        return posts.filter { id in
            let post = find("crew.post.\(id)")
            return post.exists && post.frame.minY - 24 >= top && post.frame.maxY <= end
        }
    }

    func testRoomToReadAndTheLineThatFolds() {
        for (width, least) in [(390, 5), (320, 3)] {
            open("crew-earlier", ["--crew-width", "\(width)"])
            XCTAssertTrue(find("crew.post.506").waitForExistence(timeout: 5))
            XCTAssertGreaterThanOrEqual(whole(Array(495...506)).count, least)
            shot("crew-room-\(width)")
        }
        app.swipeDown()
        app.swipeDown()
        XCTAssertTrue(find("crew.cost").waitForNonExistence(timeout: 5))
        shot("crew-folded")
        tap("crew.actions.500")
        XCTAssertTrue(button("Stop Gemini").waitForExistence(timeout: 5))
        button("Stop Gemini").tap()
        tap("chat.jumpToLatest")
        XCTAssertTrue(find("crew.cost").waitForExistence(timeout: 5))
        XCTAssertTrue(find("crew.post.506").isHittable)
    }

    func testLongThreadAndReadOnly() {
        open("crew-long")
        show("Problems")
        tap("crew.thread.4")
        waitFor("Use the message ID")
        XCTAssertFalse(find("crew.post.26").exists)
        let more = find("crew.replies.more")
        for _ in 0..<15 where !more.isHittable { app.swipeUp() }
        tap("crew.replies.more")
        for _ in 0..<4 where !find("crew.post.26").exists { app.swipeUp() }
        XCTAssertTrue(find("crew.post.26").exists)
        for state in ["crew-finished", "crew-viewer"] {
            open(state)
            show("Problems")
            XCTAssertTrue(find("crew.post.4").waitForExistence(timeout: 5))
            XCTAssertFalse(find("crew.actions.4").exists)
            XCTAssertFalse(find("crew.stop.1").exists)
        }
    }
}
