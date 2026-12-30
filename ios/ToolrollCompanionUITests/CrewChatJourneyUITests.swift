import XCTest

@MainActor
final class CrewChatJourneyUITests: JourneyCase {
    private var taps = 0

    private func open(_ state: String = "crew", _ extra: [String] = []) {
        launch(["--demo", "--lead-tab", "--shelf-seen", "--debug-state", state] + extra)
        XCTAssertTrue(state == "crew-finished" ? app.staticTexts["Finished"].firstMatch.waitForExistence(timeout: 10)
                                               : find("crew.pile").waitForExistence(timeout: 10))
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
        XCTAssertFalse(find("crew.pile").exists)
        lead.tap()
        XCTAssertTrue(find("crew.pile").waitForExistence(timeout: 10))
        XCTAssertTrue(find("crew.post.4").waitForExistence(timeout: 5))

        launch(["--demo", "--lead-tab", "--shelf-seen", "--debug-state", "crew-card"])
        let turnOn = app.buttons["Turn on: Turn on crew chat for List redraw?"].firstMatch
        XCTAssertTrue(turnOn.waitForExistence(timeout: 10))
        XCTAssertFalse(find("crew.pile").exists)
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
        XCTAssertTrue(find("crew.pile").waitForExistence(timeout: 10))
        XCTAssertTrue(find("crew.post.1").waitForExistence(timeout: 5))
        XCTAssertFalse(turnOn.exists)
        shot("crew-card-on")
    }

    func testTurnOffWhatTheLeadTurnedOnInOneTap() {
        launch(["--demo", "--lead-tab", "--shelf-seen", "--debug-state", "crew-line"])
        XCTAssertTrue(app.staticTexts["Turned on crew chat for 3 agents."].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(find("crew.pile").waitForExistence(timeout: 5))
        let off = app.buttons["Turn off crew chat"].firstMatch
        XCTAssertGreaterThanOrEqual(off.frame.height, minimumTouchTarget)
        shot("crew-line")
        off.tap()
        XCTAssertTrue(find("crew.pile").waitForNonExistence(timeout: 5))
        XCTAssertFalse(off.exists)
        shot("crew-line-off")
    }

    func testSeeWhatTheLeadPassedOn() {
        launch(["--demo", "--lead-tab", "--shelf-seen", "--debug-state", "crew-line"])
        let told = app.buttons["lead.sent.161"].firstMatch, asked = app.buttons["lead.sent.162"].firstMatch
        XCTAssertTrue(told.waitForExistence(timeout: 10))
        let pile = app.navigationBars.buttons["crew.pile"].firstMatch
        XCTAssertTrue(pile.wait(for: \.label, toEqual: "Crew, 2 agents working, Codex has a problem", timeout: 5))
        XCTAssertTrue(told.label.hasPrefix("Told Codex, Read, Keep the row heights"), told.label)
        XCTAssertTrue(asked.label.hasPrefix("Asked Gemini, Not read"), asked.label)
        for row in [told, asked] { XCTAssertGreaterThanOrEqual(row.frame.height, minimumTouchTarget) }
        XCTAssertFalse(find("lead.sent.open.161").exists)
        shot("lead-sent")
        told.tap()
        XCTAssertTrue(find("lead.sent.open.161").waitForExistence(timeout: 5))
        XCTAssertTrue(find("lead.sent.change.161").exists)
        shot("lead-sent-open")
        let resend = app.buttons["lead.sent.again.162"].firstMatch
        checkResendPosition(resend)
        app.buttons["lead.sent.change.161"].firstMatch.tap()
        let input = app.editableField("crew.input")
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(input.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        checkResendPosition(resend)
        shot("lead-sent-cancelled")
        resend.tap()
        XCTAssertTrue(app.staticTexts["Sent again"].firstMatch.waitForExistence(timeout: 5))
        find("lead.sent.163").tap()
        XCTAssertEqual(find("lead.sent.open.163").label, "Start again")
        find("lead.sent.open.163").tap()
        XCTAssertTrue(told.waitForNonExistence(timeout: 5))
        shot("lead-sent-agent")
    }

    private func checkResendPosition(_ button: XCUIElement) {
        XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(button.isEnabled)
        XCTAssertGreaterThanOrEqual(button.frame.minY, app.navigationBars.firstMatch.frame.maxY - 1)
        XCTAssertLessThanOrEqual(button.frame.maxY, app.buttons["shelf.summary"].firstMatch.frame.minY + 1)
    }

    private func tapAnswer(_ id: String) {
        let item = find(id)
        XCTAssertTrue(item.waitForExistence(timeout: 5), id)
        if !item.isHittable {
            // A full-screen swipe up starts on the live shelf and opens it over the answer.
            let top = app.navigationBars.firstMatch.frame.maxY
            let shelf = find("shelf.summary")
            let bottom = shelf.exists ? shelf.frame.minY : app.frame.maxY
            let height = bottom - top
            let origin = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0))
            // At the largest text the answer can be many screens away: go on while the page still moves.
            var before = CGFloat.infinity
            while !item.isHittable, item.frame.midY != before {
                before = item.frame.midY
                let delta = (top + bottom) / 2 - item.frame.midY
                if delta > height {
                    app.swipeDown()
                    continue
                }
                let distance = min(abs(delta), height * 0.7)
                let start = origin.withOffset(CGVector(dx: 0, dy: delta > 0 ? top + height * 0.15 : bottom - height * 0.15))
                let end = start.withOffset(CGVector(dx: 0, dy: delta > 0 ? distance : -distance))
                start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0)
            }
        }
        XCTAssertTrue(item.isHittable, id)
        item.tap()
    }

    private func checkAnswerSheet(_ answer: String, capture: Bool = false) {
        let input = app.editableField("lead.answer.input")
        let send = app.buttons["lead.answer.send"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertTrue(input.waitForKeyboardFocus())
        XCTAssertTrue(send.exists)
        XCTAssertFalse(send.isEnabled)
        input.typeText(answer)
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(send.isHittable)
        if capture { shot("lead-answer-change") }
        send.tap()
        XCTAssertTrue(input.waitForNonExistence(timeout: 5))
    }

    func testChangeAnAnswerTheLeadGave() {
        launch(["--demo", "--lead-tab", "--shelf-seen", "--debug-state", "crew-answers", "--scheme", "light"])
        let card = find("lead.answer.164"), change = find("lead.answer.change.164")
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(card.label.hasPrefix("Answered by the Lead, Read, Codex asked: Should the thread list"), card.label)
        XCTAssertTrue(app.staticTexts["From: The approved plan"].firstMatch.exists)
        XCTAssertGreaterThanOrEqual(change.frame.height, minimumTouchTarget)
        XCTAssertFalse(find("lead.answer.change.165").exists)
        shot("lead-answer")
        tapAnswer("lead.answer.change.164")
        checkAnswerSheet("Give the thread list its own heights.", capture: true)
        XCTAssertTrue(change.waitForNonExistence(timeout: 5))
        XCTAssertTrue(card.label.contains("Answer changed"), card.label)
        XCTAssertTrue(card.label.contains("Give the thread list its own heights."), card.label)
        shot("lead-answer-changed")
        tapAnswer("lead.answer.back.166")
        let field = NSPredicate(format: "elementType IN %@ AND value CONTAINS %@",
                                [XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue] as NSArray,
                                "Keep the session for a week.")
        XCTAssertTrue(app.descendants(matching: .any).matching(field).firstMatch.waitForExistence(timeout: 10))
        shot("lead-answer-send-back")
    }

    func testSeeTheLeadsAnswerOnTheTask() {
        launch(["--demo", "--lead-tab", "--shelf-seen", "--debug-state", "crew-answers", "--scheme", "light"])
        XCTAssertTrue(find("lead.sent.open.164").waitForExistence(timeout: 10))
        tapAnswer("lead.sent.open.164")
        XCTAssertTrue(find("task.title").waitForExistence(timeout: 10))
        XCTAssertTrue(find("lead.answer.change.164").waitForExistence(timeout: 5))
        XCTAssertFalse(find("lead.sent.open.164").exists)
        shot("task-answer")
        tapAnswer("lead.answer.change.164")
        checkAnswerSheet("Give it its own heights.")
        XCTAssertTrue(find("lead.answer.change.164").waitForNonExistence(timeout: 5))
        XCTAssertTrue(find("lead.answer.164").label.contains("Give it its own heights."))
    }

    func testAnswerInDarkModeAndAtLargestText() {
        for largest in [false, true] {
            let size = largest ? ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] : []
            launch(["--demo", "--lead-tab", "--shelf-seen", "--debug-state", "crew-answers", "--scheme", "dark"] + size)
            let suffix = largest ? "largest" : "dark"
            tapAnswer("lead.answer.164")
            shot("lead-answer-\(suffix)")
            tapAnswer("lead.sent.open.164")
            XCTAssertTrue(find("task.title").waitForExistence(timeout: 10))
            tapAnswer("lead.answer.164")
            shot("task-answer-\(suffix)")
            tapAnswer("lead.answer.change.164")
            checkAnswerSheet("Give it its own heights.")
            XCTAssertTrue(find("lead.answer.change.164").waitForNonExistence(timeout: 5))
            XCTAssertTrue(find("lead.answer.164").label.contains("Give it its own heights."))
        }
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
        tap("crew.pile")
        tap("crew.stop.1")
        XCTAssertEqual(taps, 2)
        XCTAssertTrue(find("crew.stop.1").waitForNonExistence(timeout: 5))
        waitFor("Stop requested")
        tap("crew.fan.close")
        let pile = app.navigationBars.buttons["crew.pile"].firstMatch
        XCTAssertTrue(pile.waitForExistence(timeout: 5))
        XCTAssertTrue(pile.wait(for: \.label, toEqual: "Crew, 2 agents working", timeout: 5))
        waitFor("Plans only")
        XCTAssertFalse(find("shelf.project.toolroll").exists)
        XCTAssertEqual(app.buttons["shelf.summary"].firstMatch.label, "3 live · 1 needs you")
        show("All messages")
        waitFor("2 working")
    }

    private func compose(_ command: String, _ text: String) {
        taps = 0
        tap("crew.actions.4")
        let choice = command == "Reply" ? "crew.reply.4" : "crew.redirect.4"
        if find(choice).waitForExistence(timeout: 1) { tap(choice) }
        else { tap(command) }
        XCTAssertLessThanOrEqual(taps, 2)
        let input = app.editableField("crew.input")
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        shot("crew-\(command)")
        let send = app.buttons["crew.send"].firstMatch
        XCTAssertTrue(send.exists)
        XCTAssertFalse(send.isEnabled)
        XCTAssertTrue(input.waitForKeyboardFocus())
        input.typeText(text)
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        send.tap()
    }

    private func checkRedirectSent() {
        // The three-second subtitle can disappear while XCTest waits for the composer to reset.
        let notice = element(containing: "Redirect sent")
        XCTAssertTrue(notice.exists || notice.waitForExistence(timeout: 5), "Redirect sent")
    }

    func testReplyRetryAndRedirect() {
        open("crew-failed")
        show("Problems")
        compose("Reply", "Keep the selection visible.")
        XCTAssertTrue(find("crew.retry").waitForExistence(timeout: 5))
        shot("crew-failed")
        tap("crew.retry")
        waitFor("Message sent")
        let pile = app.navigationBars.buttons["crew.pile"].firstMatch
        XCTAssertTrue(pile.wait(for: \.label, toEqual: "Crew, 3 agents working", timeout: 5))
        tap("crew.thread.4")
        waitFor("Keep the selection visible.")
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", "Keep the selection visible.")).count, 1)
        tap("crew.close")
        compose("Redirect Codex", "Test the narrowest phone.")
        checkRedirectSent()

        open("crew-failed")
        show("Problems")
        tap("crew.pile")
        XCTAssertTrue(find("crew.agent.1").waitForExistence(timeout: 5))
        // The agents scroll sideways, under the close button's edge.
        let row = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 230, dy: find("crew.agent.1").frame.midY))
        for _ in 0..<4 where !find("crew.agent.3").isHittable {
            row.press(forDuration: 0.05, thenDragTo: row.withOffset(CGVector(dx: -190, dy: 0)))
        }
        tap("crew.agent.3")
        let field = app.editableField("Message")
        XCTAssertTrue(field.waitForKeyboardFocus())
        let words = "Check the largest text size."
        field.typeText(words)
        app.buttons.matching(NSPredicate(format: "label IN {'Send', 'Queue message'}")).firstMatch.tap()
        XCTAssertTrue(find("crew.retry").waitForExistence(timeout: 5))
        compose("Redirect Codex", words)
        XCTAssertTrue(find("crew.input").waitForNonExistence(timeout: 5))
        XCTAssertEqual(find("crew.to").label, "To Claude")
        XCTAssertEqual(field.value as? String, words)
    }

    func testComposerClearance() {
        let large = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        let xxx = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryXXXL"]
        for (width, scheme, size) in [(390, "light", []), (390, "dark", []), (320, "light", []), (320, "dark", []),
                                      (320, "light", xxx), (390, "light", xxx), (320, "light", large)] {
            open("crew", ["--crew-width", "\(width)", "--scheme", scheme] + size)
            let name = "crew-\(width)-\(size.isEmpty ? scheme : size == xxx ? "xxx" : "large")"
            let field = app.editableField("Message")
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            XCTAssertTrue(find("crew.post.4").waitForExistence(timeout: 5))
            shot(name)
            let edge = (app.frame.width - CGFloat(width)) / 2
            let area = CGRect(x: edge - 1, y: 0, width: CGFloat(width) + 2, height: field.frame.minY)
            XCTAssertFalse(find("shelf.project.toolroll").exists)
            if size.isEmpty {
                for id in ["crew.actions.4", "crew.post.4", "crew.thread.4"] {
                    let item = find(id)
                    XCTAssertTrue(area.contains(item.frame), "\(id) \(item.frame) in \(area)")
                    if id != "crew.post.4" { XCTAssertGreaterThanOrEqual(item.frame.height, minimumTouchTarget, id) }
                }
                XCTAssertLessThanOrEqual(find("crew.thread.4").frame.maxY, find("crew.thread.6").frame.minY, name)
                XCTAssertEqual(whole([1, 2, 3, 4]).suffix(width == 390 ? 3 : 2), width == 390 ? [2, 3, 4] : [3, 4], name)
                for id in ["crew.thread.4", "crew.thread.6"] { XCTAssertTrue(find(id).isHittable, "\(name) \(id)") }
            }
            let shelf = find("shelf.summary").frame, model = find("lead.model").frame, box = find("composer.box").frame
            XCTAssertEqual(shelf.minX, box.minX, accuracy: 0.5, name)
            XCTAssertEqual(model.maxX, box.maxX, accuracy: 0.5, name)
            XCTAssertLessThanOrEqual(max(shelf.maxY, model.maxY), box.minY + 1, name)
            XCTAssertEqual(shelf.height, model.height, accuracy: 1, name)
            XCTAssertGreaterThanOrEqual(model.height, minimumTouchTarget, name)
            if size.isEmpty && width > 320 {
                XCTAssertEqual(shelf.midY, model.midY, accuracy: 1, name)
                XCTAssertEqual(shelf.width / model.width, 2, accuracy: 0.1, name)
                XCTAssertLessThanOrEqual(find("crew.thread.6").frame.maxY, shelf.minY + 1, name)
            } else {
                XCTAssertLessThanOrEqual(shelf.maxY, model.minY + 1, name)
                XCTAssertEqual(shelf.width, box.width, accuracy: 1, name)
                XCTAssertEqual(model.width, box.width, accuracy: 1, name)
            }
        }
    }

    /// The header keeps everything at this phone's own width. Run it on the narrowest one too.
    func testThePileOpensInTheHeader() {
        let narrow = ["--crew-width", "320"]
        let largest = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        for look in [[], ["--scheme", "dark"], narrow, narrow + ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryXXXL"], largest] {
            open("crew", look + ["--demo-lead-save-failure"])
            let name = "crew-header-" + (look.last ?? "light")
            let bar = app.navigationBars.firstMatch
            if look.contains("320") { XCTAssertEqual(bar.frame.width, 320, accuracy: 1) }
            waitFor("1 problem")
            for id in ["Conversations", "crew.pile", "crew.moreMenu"] {
                let control = bar.buttons[id].firstMatch
                XCTAssertTrue(control.isHittable, "\(name) \(id)")
                XCTAssertGreaterThanOrEqual(control.frame.height, minimumTouchTarget, "\(name) \(id)")
                XCTAssertGreaterThanOrEqual(control.frame.width, minimumTouchTarget, "\(name) \(id)")
            }
            let title = bar.descendants(matching: .any)["Lead"].firstMatch.frame
            XCTAssertLessThanOrEqual(bar.buttons["Conversations"].firstMatch.frame.maxX, title.minX + 1, name)
            XCTAssertLessThanOrEqual(title.maxX, bar.buttons["crew.pile"].firstMatch.frame.minX + 1, name)
            XCTAssertEqual(find("crew.pile").label, "Crew, 3 agents working, Codex has a problem")
            XCTAssertFalse(find("crew.fan").exists)
            XCTAssertFalse(find("crew.stop.1").exists)
            let shelf = find("shelf.summary")
            XCTAssertEqual(shelf.label, "3 live · 1 needs you")
            XCTAssertFalse(find("shelf.project.toolroll").exists)
            shot("\(name)-closed")
            let height = bar.frame.maxY, post = find("crew.post.4").frame
            tap("crew.pile")
            let close = bar.buttons["crew.fan.close"].firstMatch
            XCTAssertTrue(close.waitForExistence(timeout: 5))
            XCTAssertTrue(find("crew.stop.1").wait(for: \.isHittable, toEqual: true, timeout: 5), name)
            let agent = find("crew.agent.1")
            XCTAssertGreaterThanOrEqual(min(agent.frame.height, agent.frame.width), minimumTouchTarget)
            XCTAssertTrue(agent.label.contains("Codex") && agent.label.contains("problem"), agent.label)
            XCTAssertTrue(find("crew.stop.1").label.contains("Stop Codex"))
            XCTAssertGreaterThanOrEqual(find("crew.stop.1").frame.height, minimumTouchTarget)
            XCTAssertGreaterThanOrEqual(close.frame.width, minimumTouchTarget)
            XCTAssertGreaterThanOrEqual(close.frame.height, minimumTouchTarget)
            XCTAssertFalse(find("crew.pile").exists)
            XCTAssertFalse(find("crew.moreMenu").exists)
            XCTAssertEqual(bar.frame.maxY, height, accuracy: 1, name)
            XCTAssertEqual(find("crew.post.4").frame, post, name)
            shot("\(name)-open")
            for _ in 0..<4 where !(find("crew.cost").isHittable && find("crew.cost").frame.maxX <= close.frame.minX) {
                find("crew.fan").swipeLeft(velocity: .slow)
            }
            XCTAssertTrue(find("crew.cost").isHittable, name)
            let cost = find("crew.cost").frame
            XCTAssertGreaterThanOrEqual(min(cost.height, cost.width), minimumTouchTarget)
            XCTAssertLessThanOrEqual(find("crew.cost").frame.maxX, close.frame.minX + 1)
            XCTAssertTrue(find("crew.cost").label.contains("1.84"))
            shot("\(name)-end")
            tap("crew.post.4")
            XCTAssertTrue(find("crew.pile").waitForExistence(timeout: 5), "A tap on the chat closes it")
            XCTAssertFalse(find("crew.fan.close").exists)
            XCTAssertEqual(shelf.label, "3 live · 1 needs you")
            XCTAssertFalse(find("shelf.project.toolroll").exists)
        }
        let model = find("lead.model")
        let height = model.frame.height
        tap("lead.model")
        XCTAssertTrue(app.staticTexts["Lead's model"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(find("lead.pick.codex-subscription.gpt-6.3-astra").waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label IN %@", ["Lead's model", "Lead’s model"] as NSArray)).count, 1)
        tap("lead.effort")
        XCTAssertTrue(find("lead.effort.high").waitForExistence(timeout: 5))
        shot("crew-model-largest")
        tap("lead.effort.high")
        let failure = find("lead.failure")
        XCTAssertTrue(failure.waitForExistence(timeout: 5))
        let message = failure.label
        XCTAssertFalse(message.isEmpty)
        tap("lead.done")
        XCTAssertTrue(model.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue((model.value as? String)?.contains(message) == true)
        XCTAssertEqual(model.frame.height, height, accuracy: 1)
        tap("lead.model")
        XCTAssertTrue(failure.waitForExistence(timeout: 5))
        XCTAssertEqual(failure.label, message)
        tap("lead.done")
        XCTAssertTrue(find("crew.pile").waitForExistence(timeout: 5))
        tap("crew.moreMenu")
        XCTAssertTrue(app.buttons["Pages"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Workflows"].firstMatch.exists)
        XCTAssertEqual(app.buttons.matching(identifier: "Workflows").count, 1)
        XCTAssertEqual(app.buttons.matching(identifier: "Pages").count, 1)
    }

    /// The box says who gets the message: everyone at first, one agent or the Lead with two taps, then everyone again.
    func testMessageEveryoneOneAgentOrTheLead() {
        open()
        let field = app.editableField("Message")
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.label, "Message everyone")
        XCTAssertFalse(find("crew.to").exists)
        shot("crew-to-everyone")
        XCTAssertTrue(field.isHittable)
        field.tap()
        XCTAssertTrue(field.waitForKeyboardFocus())
        field.typeText("Dark mode comes first.")
        app.buttons.matching(NSPredicate(format: "label IN {'Send', 'Queue message'}")).firstMatch.tap()
        XCTAssertTrue(app.staticTexts["To everyone on List redraw"].firstMatch.waitForExistence(timeout: 5))
        shot("crew-to-everyone-sent")

        tap("crew.pile")
        taps = 1
        tap("crew.agent.1")
        XCTAssertEqual(taps, 2)
        XCTAssertTrue(find("crew.to").waitForExistence(timeout: 5))
        XCTAssertEqual(find("crew.to").label, "To Codex")
        XCTAssertTrue(field.wait(for: \.label, toEqual: "Message Codex", timeout: 5))
        XCTAssertTrue(field.waitForKeyboardFocus())
        XCTAssertFalse(find("lead.model").exists, "The Lead's model doesn't matter to Codex")
        XCTAssertGreaterThanOrEqual(find("crew.to.clear").frame.height, minimumTouchTarget)
        shot("crew-to-codex")
        field.typeText("Test the narrowest phone.")
        app.buttons.matching(NSPredicate(format: "label IN {'Send', 'Queue message'}")).firstMatch.tap()
        checkRedirectSent()
        XCTAssertTrue(find("crew.to").waitForNonExistence(timeout: 5))
        XCTAssertTrue(find("lead.model").waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", "To everyone on List redraw")).count, 1)
        XCTAssertTrue(field.wait(for: \.label, toEqual: "Message everyone", timeout: 5), "Sent, so the box is back to everyone")

        tap("crew.pile")
        tap("crew.lead")
        XCTAssertEqual(find("crew.to").label, "To the Lead only")
        XCTAssertTrue(field.wait(for: \.label, toEqual: "Message Lead", timeout: 5))
        XCTAssertTrue(find("lead.model").exists)
        tap("crew.to.clear")
        XCTAssertTrue(field.wait(for: \.label, toEqual: "Message everyone", timeout: 5))

        open("crew-two")
        XCTAssertEqual(find("crew.to").label, "To everyone on Empty states")
        XCTAssertEqual(field.label, "Message everyone on Empty states")
        tap("crew.to")
        tap("Everyone on List redraw", timeout: 5)
        waitFor("To everyone on List redraw")
        XCTAssertTrue(field.wait(for: \.label, toEqual: "Message everyone on List redraw", timeout: 5))
        shot("crew-to-second-job")
    }

    /// The smallest iPhone the app runs on is 375 by 667 points. This passes on that one too, and says what shows there.
    func testTheNewestMessageShowsWholeAboveTheKeyboard() {
        open()
        XCTAssertTrue(find("crew.post.4").waitForExistence(timeout: 5))
        shot("crew-keyboard-closed")
        let closed = whole([1, 2, 3, 4])
        let input = app.editableField("Message")
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        let box = find("composer.box")
        let padding = CGVector(dx: input.frame.midX - box.frame.minX, dy: 4)
        box.coordinate(withNormalizedOffset: .zero).withOffset(padding).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let settled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in self.find("crew.thread.6").isHittable }, object: nil)
        let result = XCTWaiter.wait(for: [settled], timeout: 5)
        shot("crew-keyboard-open")
        let model = app.buttons["lead.model"].firstMatch, keys = app.keyboards.firstMatch.frame
        XCTContext.runActivity(named: "\(Int(app.frame.width)) by \(Int(app.frame.height)): whole \(closed), with the keyboard \(whole([1, 2, 3, 4]))") { _ in }
        XCTAssertEqual(result, .completed)
        XCTAssertTrue(whole([4]) == [4], "The newest message is cut: \(find("crew.post.4").frame)")
        XCTAssertTrue(model.isHittable)
        XCTAssertLessThanOrEqual(model.frame.maxY, input.frame.minY + 1)
        XCTAssertLessThanOrEqual(box.frame.maxY, keys.minY + 1)
        XCTAssertLessThanOrEqual(input.frame.maxY, keys.minY + 1)
    }

    /// Which of these posts show whole, name and words, between the header and the live shelf of an 844 pt tall phone,
    /// whose bar starts 47 points down. The list ends at the bottom, so a taller screen only adds room at the top.
    private func whole(_ posts: [Int]) -> [Int] {
        // The first 18 points under the header fade out.
        let top = app.navigationBars.firstMatch.frame.maxY + 18
            + max(0, app.frame.height - app.navigationBars.firstMatch.frame.minY - (844 - 47))
        let end = find("shelf.summary").frame.minY
        return posts.filter { id in
            let post = find("crew.post.\(id)")
            return post.exists && post.frame.minY - 24 >= top && post.frame.maxY <= end
        }
    }

    func testRoomToRead() {
        for (width, least) in [(390, 5), (320, 3)] {
            open("crew-earlier", ["--crew-width", "\(width)"])
            XCTAssertTrue(find("crew.post.506").waitForExistence(timeout: 5))
            XCTAssertGreaterThanOrEqual(whole(Array(495...506)).count, least)
            shot("crew-room-\(width)")
        }
        app.swipeDown()
        app.swipeDown()
        XCTAssertTrue(find("crew.pile").isHittable)
        // A whole post: the button of one half under the closed live panel opens the panel.
        guard let post = whole(Array(487...506)).last else { return XCTFail("No whole post") }
        tap("crew.actions.\(post)")
        XCTAssertTrue(button("Stop Gemini").waitForExistence(timeout: 5))
        button("Stop Gemini").tap()
        tap("chat.jumpToLatest")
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
            if state == "crew-finished" {
                XCTAssertTrue(find("crew.cost").waitForExistence(timeout: 5))
                XCTAssertTrue(find("crew.cost").label.contains("1.84"))
            }
            show("Problems")
            XCTAssertTrue(find("crew.post.4").waitForExistence(timeout: 5))
            XCTAssertFalse(find("crew.actions.4").exists)
            XCTAssertFalse(find("crew.stop.1").exists)
        }
    }
}
