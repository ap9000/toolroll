import XCTest
import notify

@MainActor
private func composerTop(in app: XCUIApplication) -> CGFloat {
    let agents = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'agent.'")).firstMatch
    if agents.exists { return agents.frame.minY }
    let prompt = app.descendants(matching: .any)["work.prompt"].firstMatch
    return prompt.exists ? prompt.frame.minY : app.frame.maxY
}

@MainActor
private func scrollInbox(to element: XCUIElement, in app: XCUIApplication, up: Bool = true, pageWhenMissing: Bool = false) {
    let top = app.navigationBars.firstMatch.frame.maxY
    let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
    for _ in 0..<8 {
        let frame = element.exists ? element.frame : .zero
        if frame.isEmpty && pageWhenMissing {
            app.swipeUp()
            continue
        }
        let bottom = composerTop(in: app)
        if !frame.isEmpty, element.isHittable, frame.minY >= top, frame.maxY <= bottom { return }
        let wanted = frame.isEmpty ? (up ? -240 : 240) : (top + bottom) / 2 - frame.midY
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: min(240, max(-240, wanted)))),
                    withVelocity: .default, thenHoldForDuration: 0.1)
    }
}

/// The demo workspace opens on For you without a Mac.
@MainActor
final class SmokeUITests: XCTestCase {
    func testReadPlanBeforeApproval() {
        continueAfterFailure = false
        for scheme in ["light", "dark"] {
            for largest in [false, true] {
                let app = XCUIApplication()
                app.launchArguments = ["--demo", "--screen", "task:t-auth-refresh", "--scheme", scheme]
                if largest { app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] }
                app.launch(on: "For you")
                let name = "fixture-plan-" + scheme + (largest ? "-largest" : "")
                let title = app.staticTexts["Keep sign-ins private to this site"].firstMatch
                XCTAssertTrue(title.waitForExistence(timeout: 15))
                XCTAssertTrue(title.isHittable)
                keep(app, name + "-top")
                func text(_ words: String) -> XCUIElement {
                    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
                }
                @discardableResult
                func reveal(_ row: XCUIElement) -> XCUIElement {
                    for _ in 0..<14 {
                        let y = row.exists ? row.frame.minY : -1
                        if row.isHittable && y <= app.frame.height * 0.45 { break }
                        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.62))
                        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: largest ? 0.24 : 0.4))
                        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0)
                        if row.isHittable && abs(row.frame.minY - y) < 1 { break }
                    }
                    XCTAssertTrue(row.isHittable)
                    return row
                }
                func button(_ key: String) -> XCUIElement { app.buttons["plan." + key].firstMatch }
                reveal(text("Before you approve"))
                let done = reveal(button("Done when"))
                XCTAssertTrue(done.label.contains("8 checks"))
                done.tap()
                reveal(text("You check"))
                reveal(text("Your phone stays signed in"))
                XCTAssertTrue(text("A signed-in phone can reopen the app after the change without a password.").exists)
                keep(app, name + "-checks")
                for group in ["Shown in pictures", "Runs automatically", "Seen in the changed files"] { reveal(text(group)) }
                let steps = reveal(button("Steps"))
                XCTAssertTrue(steps.label.contains("11 steps"))
                steps.tap()
                reveal(button("step-1")).tap()
                reveal(text("Accept an older cookie for one day"))
                keep(app, name + "-steps")
                reveal(button("more")).tap()
                reveal(button("step-10"))
                let full = reveal(button("Full plan"))
                full.tap()
                reveal(full)
                XCTAssertTrue(text("Make the refresh cookie strict without").exists)
                keep(app, name + "-full")
                full.tap()
                let approve = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Approve and build")).firstMatch
                if !approve.isHittable { reveal(approve) }
                XCTAssertTrue(approve.isHittable && app.frame.contains(approve.frame))
                app.terminate()
            }
        }
    }

    func testCommandSettings() {
        continueAfterFailure = false
        for scheme in ["light", "dark"] {
            for state in ["commands-off", "commands-on"] {
                let app = XCUIApplication()
                app.launchArguments = ["--demo", "--debug-state", state, "--screen", "settings", "--scheme", scheme,
                                       "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
                app.launch(on: "For you")
                let toggle = app.switches["settings.commands"].firstMatch
                XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 15))
                if !toggle.isHittable { app.swipeUp() }
                XCTAssertTrue(toggle.wait(for: \.isHittable, toEqual: true, timeout: 5))
                XCTAssertEqual(toggle.value as? String, state == "commands-on" ? "1" : "0")
                keep(app, "fixture-" + state + "-" + scheme + "-largest")
                if state == "commands-on" {
                    let override = app.buttons["settings.commands.shop"].firstMatch
                    XCTAssertTrue(override.waitForExistence(timeout: 5))
                    // The middle of the row is its label, which doesn't flip a switch.
                    toggle.switches.firstMatch.tap()
                    XCTAssertTrue(app.switches.matching(NSPredicate(format: "identifier == %@ AND value == '0'", "settings.commands")).firstMatch.waitForExistence(timeout: 5))
                    for _ in 0..<6 where override.frame.midY > app.frame.height * 0.7 {
                        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.65))
                            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)),
                                   withVelocity: .slow, thenHoldForDuration: 0.1)
                    }
                    override.tap()
                    let reset = "Use the default (off)"
                    let option = app.menuItems[reset].exists ? app.menuItems[reset] : app.buttons[reset].firstMatch
                    XCTAssertTrue(option.waitForExistence(timeout: 5))
                    option.tap()
                    XCTAssertTrue(override.waitForNonExistence(timeout: 5))
                }
                app.terminate()
            }
        }
    }

    func testResultDecisionsAndPictures() {
        continueAfterFailure = false
        for scheme in ["light", "dark"] {
            for state in ["decide-finding", "two-findings", "gone-finding", "review-running", "slow-pictures"] {
                let app = XCUIApplication()
                app.launchArguments = ["--demo", "--debug-state", state, "--screen", "task:t-frame-limits", "--scheme", scheme]
                let refused = state == "slow-pictures" && scheme == "dark"
                if refused { app.launchArguments.append("--demo-preview-refused") }
                app.launch(on: "For you")
                if state == "slow-pictures" {
                    let shot = app.buttons["Screenshot: Sample screen 1"].firstMatch
                    XCTAssertTrue(shot.waitForExistence(timeout: 15))
                    if !shot.isHittable { app.swipeUp() }
                    XCTAssertTrue(shot.wait(for: \.isHittable, toEqual: true, timeout: 5))
                    let loaded = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Loaded"), object: shot)
                    XCTAssertEqual(XCTWaiter.wait(for: [loaded], timeout: 5), .completed)
                    keep(app, "fixture-previews-" + scheme)
                    if refused {
                        let failed = app.buttons["Screenshot: Sample screen 2"].firstMatch
                        let unavailable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Unavailable"), object: failed)
                        XCTAssertEqual(XCTWaiter.wait(for: [unavailable], timeout: 5), .completed)
                        failed.tap()
                    } else { shot.tap() }
                    XCTAssertTrue(app.descendants(matching: .any)["picture.full"].firstMatch.waitForExistence(timeout: 5))
                } else {
                    XCTAssertTrue(app.staticTexts["result.ask"].firstMatch.waitForExistence(timeout: 15))
                    XCTAssertFalse(app.buttons["task.complete"].exists)
                    if state != "review-running" {
                        app.buttons["Review issue"].firstMatch.tap()
                        XCTAssertTrue(app.buttons["Send back to fix"].firstMatch.waitForExistence(timeout: 5))
                        if state == "two-findings" {
                            XCTAssertTrue(app.navigationBars["Decision 1 of 2"].exists)
                            let reason = app.descendants(matching: .any)["finding.reason"].firstMatch
                            reason.tap()
                            reason.typeText("Messages still arrive during a long reply.")
                            app.buttons["Waive issue"].tap()
                            XCTAssertTrue(app.navigationBars["Decision 2 of 2"].waitForExistence(timeout: 5))
                        } else if state == "gone-finding" {
                            XCTAssertTrue(app.buttons["Close as outdated"].isEnabled)
                        }
                    } else { XCTAssertFalse(app.buttons["Review issue"].exists) }
                }
                keep(app, "fixture-" + state + "-" + scheme)
                if state == "decide-finding" {
                    app.buttons["Send back to fix"].tap()
                    XCTAssertTrue(app.buttons["Send back"].firstMatch.waitForExistence(timeout: 5))
                }
                app.terminate()
            }
        }
    }

    func testLeadEffort() {
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--lead-tab"]
        app.launch(on: "For you")
        var taps = CountedTaps(app: app)
        let menu = app.descendants(matching: .any)["lead.model"].firstMatch
        taps.tap(menu)
        let row = app.buttons["lead.pick.codex-subscription.gpt-6.3-astra"]
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(row.isSelected)
        XCTAssertTrue(row.label.contains("Codex") && !row.label.contains("$"))
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "lead.pick.codex-subscription.gpt-6.3-astra")).count, 1)
        taps.tap(app.buttons["lead.effort"].firstMatch)
        taps.tap(app.buttons["lead.effort.high"].firstMatch)
        let saved = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "GPT-6.3 Astra, High"), object: menu)
        XCTAssertEqual(XCTWaiter.wait(for: [saved], timeout: 5), .completed)
        taps.checkScreen()
        XCTAssertEqual(taps.count, 3)
        taps.tap(menu)
        taps.tap(app.buttons["lead.more"])
        taps.tap(app.buttons["lead.pick.codex-subscription.default"])
        XCTAssertTrue(app.staticTexts["The saved effort is unavailable. Using Auto."].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["lead.pick.codex-subscription.default"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(app.buttons["lead.pick.codex-subscription.default"].isSelected)
        XCTAssertFalse(app.buttons["lead.effort"].exists)
        taps.tap(app.buttons["lead.done"])
        taps.tap(menu)
        XCTAssertTrue(app.buttons["lead.pick.codex-subscription.default"].waitForExistence(timeout: 5))
        taps.tap(row)
        XCTAssertTrue(row.waitForNonExistence(timeout: 5))
        taps.tap(menu)
        taps.tap(app.buttons["lead.effort"])
        taps.tap(app.buttons["lead.effort.persistent"])
        XCTAssertTrue(app.staticTexts["Works longer and looks for follow-ups. Uses more of your plan."].waitForExistence(timeout: 5))
        taps.tap(app.buttons["lead.done"])
    }

    func testLandCheckedOutBranchInThreeTaps() {
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--debug-state", "checked-out", "--screen", "task:t-restore-wipe"]
        app.launch(on: "For you")
        var taps = CountedTaps(app: app)
        taps.tap(app.buttons["Land on main"].firstMatch)
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "clean project folder")).firstMatch.waitForExistence(timeout: 5))
        taps.tap(app.buttons["finish.confirm"].firstMatch)
        XCTAssertTrue(app.staticTexts["Landed on main · 3f2a1c9"].firstMatch.waitForExistence(timeout: 10))
        taps.checkScreen()
        XCTAssertLessThanOrEqual(taps.count, 3)
    }

    func testNewTaskWorkflows() {
        let app = XCUIApplication()
        for scheme in ["light", "dark"] {
            for screen in ["new-task", "several", "missing"] {
                app.launchArguments = ["--demo", "--screen", "skill:" + screen, "--scheme", scheme, "--new-task-draft"]
                app.launch(on: "For you")
                let chooser = app.buttons["newTask.workflow"].firstMatch
                XCTAssertTrue(chooser.waitForExistence(timeout: 10))
                if !chooser.isHittable { app.swipeUp() }
                XCTAssertTrue(chooser.isHittable)
                keep(app, "new-task-" + screen + "-" + scheme)
                if screen == "missing" {
                    XCTAssertFalse(app.buttons["File task"].isEnabled)
                    app.buttons["workflow.pick.bug-fix"].tap()
                    XCTAssertTrue(app.buttons["Start workflow"].isEnabled)
                } else if screen == "several" {
                    XCTAssertTrue(chooser.label.contains("No approval step"))
                } else {
                    chooser.tap()
                    app.buttons["Choose what’s offered…"].tap()
                    XCTAssertTrue(app.buttons["newTask.new-feature"].waitForExistence(timeout: 5))
                    keep(app, "new-task-settings-" + scheme)
                    app.buttons["newTask.single"].tap()
                    app.buttons["Save"].tap()
                    XCTAssertTrue(chooser.wait(for: \.isHittable, toEqual: true, timeout: 5))
                    XCTAssertTrue(app.staticTexts["Show tax on the checkout total"].exists ||
                        app.descendants(matching: .any).matching(NSPredicate(format: "value == %@", "Show tax on the checkout total")).firstMatch.exists)
                }
                app.terminate()
            }
        }
    }

    func testNewTaskReloads() {
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--screen", "skill:reload"]
        app.launch(on: "For you")
        let retry = app.buttons["Try again"]
        XCTAssertTrue(retry.waitForExistence(timeout: 5))
        retry.tap()
        XCTAssertTrue(app.descendants(matching: .any)["preset.pipeline.new-feature"].waitForExistence(timeout: 5))
        let settings = app.buttons["New task"]
        settings.tap()
        XCTAssertTrue(app.buttons["newTask.new-feature"].waitForExistence(timeout: 5))
        app.buttons["Cancel"].tap()
        XCTAssertTrue(settings.wait(for: \.isHittable, toEqual: true, timeout: 5))
        settings.tap()
        XCTAssertTrue(app.staticTexts["Add a project first."].waitForExistence(timeout: 5))
    }

    func testCommandConfirmation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--debug-state", "commands-off", "--screen", "settings"]
        app.launch(on: "For you")
        let search = app.textFields["Search Settings"]
        XCTAssertTrue(search.waitForExistence(timeout: 15))
        search.tap()
        search.typeText("show commands \n")
        let toggle = app.switches["settings.commands"].firstMatch
        let words = "All projects: show commands and output for new runs"
        let banner = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
        let refusal = app.staticTexts["The default changed. Choose again."].firstMatch
        for answer in ["Cancel", "Refuse", "Confirm"] {
            XCTAssertTrue(toggle.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertEqual(toggle.value as? String, "0")
            toggle.switches.firstMatch.tap()
            XCTAssertTrue(banner.waitForExistence(timeout: 5))
            app.buttons[answer].firstMatch.tap()
            XCTAssertTrue(banner.waitForNonExistence(timeout: 5))
            if answer == "Refuse" { XCTAssertTrue(refusal.waitForExistence(timeout: 5)) }
            else { XCTAssertFalse(refusal.exists) }
        }
        XCTAssertEqual(toggle.value as? String, "1")
        app.buttons["Clear search"].tap()
        let projects = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Projects'")).firstMatch
        XCTAssertTrue(projects.waitForExistence(timeout: 5))
        projects.tap()
        let group = app.buttons["Show agents' commands"].firstMatch
        XCTAssertTrue(group.waitForExistence(timeout: 5))
        group.tap()
        let project = app.buttons["settings.commands.p0000000000000001"].firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        project.tap()
        let hide = app.menuItems["Off"].exists ? app.menuItems["Off"] : app.buttons["Off"].firstMatch
        XCTAssertTrue(hide.waitForExistence(timeout: 5))
        hide.tap()
        let navigation = app.navigationBars["Projects"]
        let back = navigation.buttons["Settings"].exists ? navigation.buttons["Settings"] : navigation.buttons["Back"]
        back.tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        XCTAssertFalse(banner.exists)
    }

    func testTaskQuestionsAndHold() {
        continueAfterFailure = false
        for scheme in ["light", "dark"] {
            for (state, task, button) in [
                ("live-question", "t-live-watch", "question.submit"),
                ("closed-question", "t-frame-limits", "Send back with an answer"),
                ("closed-question,unsent-answer", "t-frame-limits", "Use in send back"),
                ("held-task", "t-auth-refresh", "Release hold")
            ] {
                let app = XCUIApplication()
                app.launchArguments = ["--demo", "--debug-state", state, "--screen", "task:" + task, "--scheme", scheme]
                app.launch(on: "For you")
                let action = app.buttons[button].firstMatch
                XCTAssertTrue(action.waitForExistence(timeout: 15))
                if !action.wait(for: \.isHittable, toEqual: true, timeout: 5) { app.swipeUp() }
                XCTAssertTrue(action.wait(for: \.isHittable, toEqual: true, timeout: 5))
                keep(app, "fixture-" + state + "-" + scheme)
                if state == "live-question" {
                    XCTAssertFalse(action.isEnabled)
                    let field = app.descendants(matching: .any)["question.answer"].firstMatch
                    field.tap()
                    field.typeText("Keep the lock until we verify the new permissions.")
                    XCTAssertTrue(action.isEnabled)
                }
                if state.hasPrefix("closed-question") {
                    if state.contains("unsent-answer") {
                        XCTAssertTrue(app.buttons["Copy"].firstMatch.exists)
                        XCTAssertTrue(app.buttons["Dismiss"].firstMatch.exists)
                    }
                    action.tap()
                    XCTAssertTrue(app.buttons["Send back"].firstMatch.waitForExistence(timeout: 5))
                } else {
                    action.tap()
                    let notice = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "This is a demo")).firstMatch
                    XCTAssertTrue(notice.waitForExistence(timeout: 5))
                    keep(app, "fixture-" + state + "-refusal-" + scheme)
                }
                app.terminate()
            }
        }
    }

    func testDemoAlertOpensWorkflowDecision() {
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--demo-alert"]
        app.launch(on: "For you")
        XCTAssertTrue(app.buttons["flow.approve"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Hi Priya'")).firstMatch.exists)
        keep(app, "demo-alert-decision")
    }

    func testSavePersistentLead() {
        let device = XCUIDevice.shared
        let original = device.appearance
        defer { device.look(original) }
        for appearance in [XCUIDevice.Appearance.light, .dark] {
            device.look(appearance)
            let name = appearance == .dark ? "dark" : "light"
            let app = XCUIApplication()
            app.launchArguments = ["--demo", "--screen", "settings"]
            app.launch(on: "For you")
            let home = app.tabBars.buttons["For you"]
            XCTAssertTrue(home.waitForExistence(timeout: 10))
            if home.isHittable, !home.isSelected { home.tap() }
            XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
            // Settings covers the tab bar, which has a Lead button of its own.
            let lead = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Lead'")).allElementsBoundByIndex.first { $0.isHittable }
            XCTAssertNotNil(lead)
            lead?.tap()
            let failed = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'read_project_file'")).firstMatch
            XCTAssertTrue(failed.waitForExistence(timeout: 5))
            failed.tap()
            XCTAssertTrue(app.staticTexts["The project folder was busy. Try again in a moment."].waitForExistence(timeout: 5))
            keep(app, "demo-tool-diagnostics-" + name)
            failed.tap()
            let role = app.buttons["models.role.lead"].firstMatch
            XCTAssertTrue(role.waitForExistence(timeout: 5))
            role.tap()
            let picker = app.descendants(matching: .any)["lead.effort"].firstMatch
            XCTAssertTrue(picker.waitForExistence(timeout: 5))
            picker.tap()
            app.buttons["Persistent"].firstMatch.tap()
            XCTAssertTrue(app.staticTexts["Works longer and looks for follow-ups. Uses more of your plan."].waitForExistence(timeout: 5))
            keep(app, "demo-lead-effort-" + name)
            app.buttons["Save"].firstMatch.tap()
            XCTAssertTrue(role.waitForExistence(timeout: 5))
            XCTAssertTrue(role.label.contains("Persistent"))
            keep(app, "demo-lead-saved-" + name)
            app.terminate()
        }
    }

    func testAgentSignInShowsItsCode() {
        for mode in ["light", "dark"] {
            let app = XCUIApplication()
            app.launchArguments = ["--demo", "--screen", "agent-signin", "--scheme", mode]
            app.launch(on: "For you")
            let code = app.descendants(matching: .any)["signin.code"].firstMatch
            XCTAssertTrue(code.waitForExistence(timeout: 20))
            XCTAssertTrue(app.buttons["signin.open"].firstMatch.isHittable)
            app.buttons["signin.copy"].firstMatch.tap()
            keep(app, "agent-signin-code-" + mode)
            XCTAssertTrue(app.buttons["Done"].firstMatch.waitForExistence(timeout: 30))
            XCTAssertFalse(code.exists)
            keep(app, "agent-signin-done-" + mode)
            app.terminate()
        }
    }

    func testClaudeSignInTakesACode() {
        for mode in ["light", "dark"] {
            let app = XCUIApplication()
            app.launchArguments = ["--demo", "--screen", "agent-signin-claude", "--scheme", mode]
            app.launch(on: "For you")
            let field = app.textFields["signin.paste"].firstMatch
            XCTAssertTrue(field.waitForExistence(timeout: 20))
            XCTAssertTrue(app.buttons["signin.open"].firstMatch.isHittable)
            XCTAssertFalse(app.buttons["signin.continue"].firstMatch.isEnabled)
            keep(app, "claude-signin-link-" + mode)
            field.tap()
            field.typeText("made-up_code#its-state")
            keep(app, "claude-signin-code-" + mode)
            app.buttons["signin.continue"].firstMatch.tap()
            XCTAssertTrue(app.buttons["Done"].firstMatch.waitForExistence(timeout: 30))
            XCTAssertFalse(field.exists)
            keep(app, "claude-signin-done-" + mode)
            app.terminate()
        }
    }

    func testDemoOpensOnForYou() {
        let app = XCUIApplication()
        app.launchArguments = ["--demo"]
        app.launch(on: "For you")
        if UIDevice.current.userInterfaceIdiom == .phone {
            XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 20))
        } else {
            XCTAssertTrue(app.staticTexts["Needs you"].firstMatch.waitForExistence(timeout: 20) || app.buttons["Needs you"].firstMatch.waitForExistence(timeout: 5))
        }
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "demo-work"
        shot.lifetime = .keepAlways
        add(shot)
        if UIDevice.current.userInterfaceIdiom == .phone { checkPhoneForYou(app) }
    }

    func testPhoneSessionIndicator() {
        continueAfterFailure = false
        for mode in ["light", "dark"] {
            for large in [false, true] {
                let name = mode + (large ? "-largest" : "")
                let app = XCUIApplication()
                app.launchArguments = ["--demo", "--screen", "unlocked", "--scheme", mode]
                if large { app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] }
                app.launch(on: "For you")
                let button = app.buttons["session.indicator"].firstMatch
                XCTAssertTrue(button.waitForExistence(timeout: 10))
                keep(app, "session-" + name)
                button.tap()
                let lock = app.buttons["Lock now"].firstMatch
                XCTAssertTrue(lock.waitForExistence(timeout: 5))
                keep(app, "session-menu-" + name)
                lock.tap()
                XCTAssertTrue(button.waitForNonExistence(timeout: 5))
                keep(app, "session-locked-" + name)
                app.terminate()
            }
        }
    }

    /// Touches must keep the session open past its original expiry, without ever reopening a locked session.
    func testPhoneSessionStaysOpenOnlyWhileTouched() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--screen", "unlocked:45"]
        app.launch(on: "For you")
        let session = app.buttons["session.indicator"].firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 10))
        let place = app.staticTexts["home.scope"].exists ? app.staticTexts["home.scope"].firstMatch : app.tabBars.buttons["For you"].firstMatch
        let opened = Date()
        while Date().timeIntervalSince(opened) < 75 {
            place.tap()
            XCTAssertTrue(session.exists, "The session locked while the app was in use")
        }
        XCTAssertTrue(session.waitForNonExistence(timeout: 75), "The session stayed open with no touches")
        place.tap()
        XCTAssertFalse(session.waitForExistence(timeout: 3), "A touch opened a locked session")
    }

    func testPhoneTaskDetailUnlockedSessionIndicator() {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--screen", "unlocked"]
        app.launch(on: "For you")
        let homeSession = app.buttons["session.indicator"].firstMatch
        XCTAssertTrue(homeSession.waitForExistence(timeout: 10), "For you must show unlocked approvals indicator")
        let card = app.buttons["decision.card"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        card.tap()
        let approve = app.buttons["task.approve"].firstMatch
        XCTAssertTrue(approve.waitForExistence(timeout: 15))
        let detailSession = app.buttons["session.indicator"].firstMatch
        XCTAssertTrue(detailSession.waitForExistence(timeout: 10), "Task detail must show unlocked approvals indicator")
        keep(app, "task-detail-session-unlocked")
        detailSession.tap()
        let lock = app.buttons["Lock now"].firstMatch
        XCTAssertTrue(lock.waitForExistence(timeout: 5))
        lock.tap()
        XCTAssertTrue(detailSession.waitForNonExistence(timeout: 5), "Lock now must lock approvals from task detail")
    }

    func testPhoneTerminalAccessAndEmptyStates() {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        continueAfterFailure = false
        let device = XCUIDevice.shared
        let original = device.appearance
        defer { device.look(original) }
        for appearance in [XCUIDevice.Appearance.light, .dark] {
            device.look(appearance)
            let mode = appearance == .dark ? "dark" : "light"
            let app = XCUIApplication()
            app.launchArguments = ["--demo", "--screen", "terminal:off", "--scheme", mode]
            app.launch(on: "For you")
            let change = app.buttons["Change access"].firstMatch
            XCTAssertTrue(change.waitForExistence(timeout: 20))
            keep(app, "terminal-off-" + mode)
            change.tap()
            let save = app.buttons["terminals.access.save"].firstMatch
            XCTAssertTrue(save.waitForExistence(timeout: 10))
            XCTAssertFalse(save.isEnabled)
            let watch = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Watch'")).firstMatch
            XCTAssertTrue(watch.waitForExistence(timeout: 10))
            watch.tap()
            XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 5))
            keep(app, "terminal-settings-" + mode)
            save.tap()
            XCTAssertTrue(app.staticTexts["No open terminals"].waitForExistence(timeout: 10))
            XCTAssertTrue(app.buttons["Refresh"].exists)
            keep(app, "terminal-empty-" + mode)
            app.terminate()

            app.launchArguments = ["--demo", "--screen", "terminal:unreachable", "--scheme", mode]
            app.launch(on: "For you")
            XCTAssertTrue(app.buttons["Retry"].waitForExistence(timeout: 20))
            keep(app, "terminal-unreachable-" + mode)
            app.terminate()
        }
    }

    /// A plan, a result, a question from a workflow and running work as rows: each pins, archives and deletes by swipe, and
    /// none of it opens the row. What waits is a row when the Mac sends no cards.
    func testPhoneSwipesOnEveryKindOfRow() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone row gestures") }
        continueAfterFailure = false
        for title in ["Make the refresh cookie strict", "Cap message size and pace large replies", "Refund for order 42?", "LIVE"] {
            let app = XCUIApplication()
            app.launchArguments = ["--demo", "--no-decision-cards"]
            app.launch(on: "For you")
            let home = app.tabBars.buttons["For you"]
            let byTitle = NSPredicate(format: "label CONTAINS %@", title)
            let row = title == "LIVE" ? app.descendants(matching: .any)["work.task.t-live-watch"].firstMatch
                : app.buttons.matching(byTitle).firstMatch
            func drag(from: CGFloat, to: CGFloat) {
                reveal(row, in: app)
                XCTAssertLessThanOrEqual(row.frame.maxY, composerTop(in: app), title)
                let start = row.coordinate(withNormalizedOffset: CGVector(dx: from, dy: 0.5))
                start.press(forDuration: 0.05, thenDragTo: row.coordinate(withNormalizedOffset: CGVector(dx: to, dy: 0.5)))
            }
            XCTAssertTrue(home.waitForExistence(timeout: 15))
            XCTAssertTrue(row.waitForExistence(timeout: 10), title)
            XCTAssertFalse(app.buttons["decision.card"].exists)
            drag(from: 0.88, to: 0.42)
            let delete = app.buttons["Delete"].firstMatch
            XCTAssertTrue(delete.waitForExistence(timeout: 5), title)
            XCTAssertTrue(app.buttons["Archive"].firstMatch.exists, title)
            keep(app, "row-swipe-" + title.prefix(4))
            delete.tap()
            let cancel = app.alerts.buttons["Cancel"].firstMatch
            XCTAssertTrue(cancel.waitForExistence(timeout: 5), title)
            cancel.tap()
            XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 5), title)

            drag(from: 0.05, to: 0.95)
            // Pinned, it's now the first row.
            reveal(row, in: app, up: false)
            row.press(forDuration: 0.8)
            XCTAssertTrue(app.navigationBars["1 selected"].waitForExistence(timeout: 5), title)
            app.buttons["More"].firstMatch.tap()
            XCTAssertTrue(app.buttons["Unpin"].waitForExistence(timeout: 5), "\(title) isn't pinned")
            app.buttons["Unpin"].tap()
            let done = app.navigationBars.buttons["Cancel"].firstMatch
            if done.exists { done.tap() }

            drag(from: 0.95, to: 0.05)
            XCTAssertTrue(row.waitForNonExistence(timeout: 5), "\(title) isn't archived")
            XCTAssertTrue(home.isSelected, "A swipe opened \(title)")
            app.terminate()
        }
    }

    func testPhonePinArchiveRestoreAndCancelDelete() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone row gestures") }
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--demo"]
        app.launch(on: "For you")
        let elements = app.descendants(matching: .any)
        let task = elements["work.task.t-restore-wipe"].firstMatch
        let count = elements["decisions.count"].firstMatch
        XCTAssertTrue(count.waitForExistence(timeout: 15))
        openSettled(app)
        reveal(task, in: app)

        func swipe(_ element: XCUIElement, right: Bool) {
            let left = element.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5))
            let end = element.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5))
            (right ? left : end).press(forDuration: 0.05, thenDragTo: right ? end : left)
        }
        swipe(task, right: true)
        let pinned = app.staticTexts["Pinned"].firstMatch
        // Pinned, it's further up than it was.
        reveal(task, in: app, up: false)
        XCTAssertTrue(pinned.waitForExistence(timeout: 5))
        XCTAssertTrue(!count.exists || count.frame.maxY < pinned.frame.minY, "decisions come first")
        XCTAssertLessThanOrEqual(pinned.frame.maxY, task.frame.minY)
        keep(app, "demo-work-pinned")
        keep(app, "swipe-right-pinned")
        task.press(forDuration: 0.8)
        XCTAssertTrue(app.navigationBars["1 selected"].waitForExistence(timeout: 5))
        app.buttons["More"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Unpin"].waitForExistence(timeout: 5))
        keep(app, "long-press-menu")
        app.buttons["Delete"].firstMatch.tap()
        let cancel = app.buttons["Cancel"].firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        keep(app, "delete-confirm")
        cancel.tap()
        // Leaving selection can move the pinned row behind the floating agents.
        scrollInbox(to: task, in: app)
        XCTAssertTrue(task.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertGreaterThanOrEqual(task.frame.minY, app.navigationBars.firstMatch.frame.maxY)
        XCTAssertLessThanOrEqual(task.frame.maxY, composerTop(in: app))

        // Partial swipe left reveals Archive and Delete; Delete confirms and moves to Archived → Deleted.
        let rightStart = task.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.5))
        let midStop = task.coordinate(withNormalizedOffset: CGVector(dx: 0.42, dy: 0.5))
        rightStart.press(forDuration: 0.05, thenDragTo: midStop)
        XCTAssertTrue(app.buttons["Archive"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Delete"].firstMatch.waitForExistence(timeout: 5))
        keep(app, "swipe-left")
        app.buttons["Delete"].firstMatch.tap()
        let confirmDelete = app.alerts.buttons["Delete"].firstMatch
        XCTAssertTrue(confirmDelete.waitForExistence(timeout: 5))
        confirmDelete.tap()
        XCTAssertTrue(task.waitForNonExistence(timeout: 5))

        app.buttons["More"].firstMatch.tap()
        let archived = app.menuItems["Archived"].exists ? app.menuItems["Archived"] : app.buttons["Archived"].firstMatch
        XCTAssertTrue(archived.waitForExistence(timeout: 5))
        archived.tap()
        XCTAssertTrue(app.staticTexts["Deleted"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(task.wait(for: \.isHittable, toEqual: true, timeout: 5))
        keep(app, "archived-restore")
        swipe(task, right: false)
        XCTAssertFalse(app.buttons["decision.later"].exists)
        XCTAssertFalse(app.buttons["decision.undo"].exists)
        XCTAssertTrue(app.staticTexts["Nothing archived"].waitForExistence(timeout: 5))
        app.buttons["Show all"].firstMatch.tap()
        XCTAssertTrue(app.segmentedControls.firstMatch.buttons["All"].isSelected)
        XCTAssertTrue(count.waitForExistence(timeout: 5))

        // Full swipe left archives directly, then Archived → full swipe left restores.
        reveal(task, in: app)
        swipe(task, right: false)
        XCTAssertTrue(task.waitForNonExistence(timeout: 5))
        app.buttons["More"].firstMatch.tap()
        let archivedAgain = app.menuItems["Archived"].exists ? app.menuItems["Archived"] : app.buttons["Archived"].firstMatch
        XCTAssertTrue(archivedAgain.waitForExistence(timeout: 5))
        archivedAgain.tap()
        XCTAssertTrue(task.wait(for: \.isHittable, toEqual: true, timeout: 5))
        swipe(task, right: false)
        XCTAssertTrue(app.staticTexts["Nothing archived"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["decision.later"].exists)
        XCTAssertFalse(app.buttons["decision.undo"].exists)
        app.buttons["Show all"].firstMatch.tap()
        reveal(task, in: app)
    }

    func testPhoneSelectionKeepsScrolledRowAndPicksRequest() {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--demo"]
        app.launch(on: "For you")
        let all = app.segmentedControls.firstMatch.buttons["All"]
        XCTAssertTrue(all.waitForExistence(timeout: 15))
        all.tap()
        let elements = app.descendants(matching: .any)
        let row = elements["work.task.t-restore-wipe"].firstMatch
        openSettled(app)
        reveal(row, in: app)
        let selected = app.navigationBars["1 selected"]
        let height = row.frame.midY
        func checkPosition() {
            XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 5), "the held row left the screen")
            XCTAssertEqual(row.frame.midY, height, accuracy: 44)
        }
        row.press(forDuration: 0.8)
        XCTAssertTrue(selected.waitForExistence(timeout: 5))
        checkPosition()
        keep(app, "select-scrolled")
        app.navigationBars.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(selected.waitForNonExistence(timeout: 5))
        checkPosition()
        keep(app, "select-cancelled")

        row.press(forDuration: 0.8)
        XCTAssertTrue(selected.waitForExistence(timeout: 5))
        row.tap()
        XCTAssertTrue(app.navigationBars["Select threads"].waitForExistence(timeout: 5))
        let request = elements["work.request.flow:6"].firstMatch
        reveal(request, in: app, up: false)
        XCTAssertTrue(request.wait(for: \.isHittable, toEqual: true, timeout: 5))
        request.tap()
        XCTAssertTrue(selected.waitForExistence(timeout: 5))
        app.buttons["More"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Open"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Pin"].firstMatch.exists)
    }

    func testPhoneArchiveSeveralThreads() {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        continueAfterFailure = false
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.look(saved) }
        for appearance in [XCUIDevice.Appearance.light, .dark] {
            device.look(appearance)
            let suffix = appearance == .dark ? "-dark" : "-light"
            let app = XCUIApplication()
            let elements = app.descendants(matching: .any)
            let decision = app.buttons["decision.card"].firstMatch
            let first = elements["work.task.t-auth-refresh"].firstMatch
            let second = elements["work.task.t-frame-limits"].firstMatch
            let tabs = app.tabBars.firstMatch
            func tap(_ label: String) {
                let button = app.buttons[label].firstMatch
                XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 5))
                button.tap()
            }
            func menu(_ label: String) {
                tap("More")
                if app.menuItems[label].exists { app.menuItems[label].tap() } else { tap(label) }
            }
            func selected(_ count: Int) {
                XCTAssertTrue(app.navigationBars["\(count) selected"].waitForExistence(timeout: 5))
            }
            func start() {
                app.launch(on: "For you")
                XCTAssertTrue(tabs.waitForExistence(timeout: 15))
                if !tabs.buttons["For you"].isSelected { tabs.buttons["For you"].tap() }
                XCTAssertTrue(decision.wait(for: \.isHittable, toEqual: true, timeout: 15))
                XCTAssertTrue(decision.label.contains("Make the refresh cookie strict"))
                decision.press(forDuration: 0.8)
                tap("Select")
                selected(1)
                // Decisions are rows while several are picked.
                XCTAssertTrue(first.waitForExistence(timeout: 5))
                if !second.isHittable { app.swipeUp() }
                XCTAssertTrue(second.wait(for: \.isHittable, toEqual: true, timeout: 5))
                second.tap()
                selected(2)
            }
            app.launchArguments = ["--demo"]
            start()
            keep(app, "select-foryou" + suffix)
            second.tap()
            selected(1)
            tap("Select All")
            tap("Deselect All")
            let archive = app.buttons["Archive (0)"]
            XCTAssertTrue(archive.waitForExistence(timeout: 5))
            XCTAssertFalse(archive.isEnabled)
            XCTAssertGreaterThan(archive.frame.width, 60)
            keep(app, "select-none" + suffix)
            if !first.isHittable { app.swipeDown() }
            first.tap()
            selected(1)
            if !second.isHittable { app.swipeUp() }
            second.tap()
            selected(2)
            let two = app.buttons.matching(NSPredicate(format: "label == %@", "Archive (2)")).firstMatch
            XCTAssertTrue(two.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertEqual(two.label, "Archive (2)")
            // The icon-only toolbar item has the same accessibility label but a single icon's width.
            XCTAssertGreaterThan(two.frame.width, 60)
            two.tap()
            XCTAssertTrue(tabs.waitForExistence(timeout: 5))
            XCTAssertTrue(first.waitForNonExistence(timeout: 5))
            XCTAssertTrue(second.waitForNonExistence(timeout: 5))
            menu("Archived")
            XCTAssertTrue(first.waitForExistence(timeout: 5))
            XCTAssertTrue(second.waitForExistence(timeout: 5))

            tabs.buttons["Threads"].tap()
            let settled = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Recent,")).firstMatch
            XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 5))
            let asking = elements["direct:deca0000000000000000000000000001"].firstMatch
            XCTAssertTrue(asking.wait(for: \.isHittable, toEqual: true, timeout: 10))
            keep(app, "threads" + suffix)
            tap("Select")
            let none = app.navigationBars["Select threads"]
            XCTAssertTrue(none.waitForExistence(timeout: 5))
            asking.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            XCTAssertTrue(none.exists)
            XCTAssertFalse(app.buttons["Archive (0)"].isEnabled)
            tap("Select All")
            selected(1)
            tap("Cancel")
            if !settled.isHittable { app.swipeUp() }
            XCTAssertTrue(settled.wait(for: \.isHittable, toEqual: true, timeout: 10))
            settled.tap()
            let chat = elements["direct:c1d2e3f4a5b6c1d2e3f4a5b6c1d2e3f4"].firstMatch
            if !chat.isHittable { app.swipeUp() }
            XCTAssertTrue(chat.wait(for: \.isHittable, toEqual: true, timeout: 5))
            chat.press(forDuration: 0.8)
            selected(1)
            keep(app, "select-threads" + suffix)
            tap("Archive (1)")
            XCTAssertTrue(chat.waitForNonExistence(timeout: 5))
            menu("Show archived")
            XCTAssertTrue(chat.wait(for: \.isHittable, toEqual: true, timeout: 5))
            let right = chat.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5))
            right.press(forDuration: 0.05, thenDragTo: chat.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5)))
            XCTAssertTrue(app.staticTexts["No archived chats"].waitForExistence(timeout: 5))
            tap("Done")
            XCTAssertTrue(chat.waitForExistence(timeout: 5))
            app.terminate()

            app.launchArguments = ["--demo", "--fail-one-archive"]
            start()
            tap("Archive (2)")
            XCTAssertTrue(app.alerts["Couldn’t archive 1 of 2"].waitForExistence(timeout: 5))
            keep(app, "select-failed" + suffix)
            tap("Try again")
            XCTAssertTrue(first.waitForNonExistence(timeout: 5))
            XCTAssertTrue(second.waitForNonExistence(timeout: 5))
            app.terminate()
        }
    }

    /// The dock is back on For you after every way out of a task.
    func testPhoneDockReturnsAfterMovingBetweenPages() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone dock") }
        let app = XCUIApplication()
        app.launchArguments = ["--demo"]
        app.launch(on: "For you")
        let all = app.segmentedControls.firstMatch.buttons["All"]
        XCTAssertTrue(all.waitForExistence(timeout: 15))
        all.tap()
        let tabs = app.tabBars.firstMatch
        let prompt = app.descendants(matching: .any)["work.prompt"].firstMatch
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'work.task.'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        var lost: [String] = []
        func check(_ way: String) {
            guard !(all.wait(for: \.isHittable, toEqual: true, timeout: 5) && tabs.wait(for: \.isHittable, toEqual: true, timeout: 3)) else { return }
            lost.append(way)
            keep(app, "dock-lost-" + way)
            app.terminate(); app.launch(on: "For you")
            _ = all.waitForExistence(timeout: 15); all.tap()
            _ = row.waitForExistence(timeout: 5)
        }
        func open() { row.tap(); _ = all.wait(for: \.isHittable, toEqual: false, timeout: 5) }
        func back() { app.navigationBars.buttons["BackButton"].firstMatch.tap() }
        func edge(_ far: CGFloat, _ speed: XCUIGestureVelocity) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.0, dy: 0.5))
                .press(forDuration: 0.02, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: far, dy: 0.5)), withVelocity: speed, thenHoldForDuration: 0.1)
        }
        for _ in 0..<3 { open(); back() }
        check("back")
        open(); edge(0.25, .slow); edge(0.9, .fast)
        check("swipe-cancelled-then-done")
        for _ in 0..<3 { open(); edge(0.9, .fast) }
        check("swipes")
        row.tap(); back()
        check("back-at-once")
        open(); XCUIDevice.shared.press(.home); app.activate(); back()
        check("left-the-app")
        prompt.tap(); _ = tabs.waitForNonExistence(timeout: 5); open(); back()
        check("keyboard-up")
        prompt.tap(); XCUIDevice.shared.press(.home); app.activate()
        if app.buttons["Dismiss keyboard"].exists { app.buttons["Dismiss keyboard"].tap() }
        check("keyboard-up-left-the-app")
        for name in ["Threads", "Lead"] where tabs.buttons[name].exists {
            tabs.buttons[name].tap(); tabs.buttons["For you"].tap(); row.tap(); back()
        }
        check("tabs-then-task")
        XCTAssertEqual(lost, [], "The dock did not come back")
    }

    /// A thread left open in Threads can't hide the dock on another tab.
    func testPhoneDockStaysWhenLeavingAnOpenThread() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone dock") }
        let app = XCUIApplication()
        app.launchArguments = ["--demo"]
        app.launch(on: "For you")
        let tabs = app.tabBars.firstMatch
        XCTAssertTrue(tabs.waitForExistence(timeout: 15))
        app.segmentedControls.firstMatch.buttons["All"].tap()
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'work.task.'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.tap()
        XCTAssertTrue(tabs.buttons["Threads"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertFalse(tabs.buttons["Roadmap"].exists)
        app.openRoadmap()
        let back = app.buttons["Back to For you"]
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        back.tap()
        XCTAssertTrue(tabs.buttons["For you"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        for name in ["For you", "Lead", "For you"] {
            tabs.buttons[name].tap()
            XCTAssertTrue(tabs.buttons[name].wait(for: \.isSelected, toEqual: true, timeout: 5), name)
            // Long enough for a late change from the thread behind to land.
            XCTAssertFalse(tabs.waitForNonExistence(timeout: 2), "The dock left on " + name)
            keep(app, "dock-" + name.replacingOccurrences(of: " ", with: "-").lowercased())
            tabs.buttons["Threads"].tap()
            XCTAssertTrue(tabs.buttons["Threads"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        }
    }

    func testPhoneForYouComposerWhileScrollingAndEditing() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone composer") }
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.look(saved) }
        for appearance in [XCUIDevice.Appearance.light, .dark] {
            device.look(appearance)
            let app = XCUIApplication()
            app.launchArguments = ["--demo"]
            app.launch(on: "For you")
            let all = app.segmentedControls.firstMatch.buttons["All"]
            XCTAssertTrue(all.waitForExistence(timeout: 15))
            all.tap()
            let prompt = app.descendants(matching: .any)["work.prompt"].firstMatch
            XCTAssertTrue(prompt.wait(for: \.isHittable, toEqual: true, timeout: 5))
            let tabs = app.tabBars.firstMatch
            XCTAssertLessThan(prompt.frame.maxY, tabs.frame.minY)
            let name = appearance == .dark ? "dark" : "light"
            keep(app, "demo-work-edge-" + name)
            keep(app, "composer-" + name)
            // Controlled scroll so the top row crosses into the navigation bar's top scroll edge.
            let dragStart = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.55))
            let dragEnd = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.40))
            dragStart.press(forDuration: 0.05, thenDragTo: dragEnd)
            keep(app, "scrolled-top-" + name)
            openSettled(app)
            let last = app.descendants(matching: .any)["work.task.t-restore-wipe"].firstMatch
            reveal(last, in: app)
            XCTAssertTrue(last.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertLessThanOrEqual(last.frame.maxY, prompt.frame.minY)
            prompt.tap()
            XCTAssertTrue(tabs.waitForNonExistence(timeout: 5))
            let draft = "Review the changes to sign-in and check whether a returning customer can still finish checkout after refreshing the page."
            prompt.typeText(draft)
            if let keyboard = app.keyboards.allElementsBoundByIndex.first {
                XCTAssertLessThanOrEqual(prompt.frame.maxY, keyboard.frame.minY)
            }
            keep(app, "demo-work-draft-" + name)
            app.buttons["Dismiss keyboard"].tap()
            XCTAssertTrue(tabs.waitForExistence(timeout: 5))
            XCTAssertEqual(prompt.value as? String, draft)
            XCTAssertLessThan(prompt.frame.maxY, tabs.frame.minY)
            app.terminate()
        }
    }

    func testPhoneLeadAndRoadmapQuickActions() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone Lead and Roadmap quick actions") }
        continueAfterFailure = false
        let device = XCUIDevice.shared
        let saved = device.appearance
        defer { device.look(saved) }

        func swipe(_ element: XCUIElement, right: Bool) {
            let left = element.coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.5))
            let end = element.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5))
            (right ? left : end).press(forDuration: 0.05, thenDragTo: right ? end : left)
        }

        for appearance in [XCUIDevice.Appearance.light, .dark] {
            device.look(appearance)
            let name = appearance == .dark ? "dark" : "light"
            let app = XCUIApplication()
            app.launchArguments = ["--demo"]
            app.launch(on: "For you")
            XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 15))

            // Lead Conversations quick actions: pin, archive, restore.
            app.tabBars.buttons["Lead"].tap()
            let convButton = app.navigationBars.buttons["Conversations"].firstMatch
            XCTAssertTrue(convButton.waitForExistence(timeout: 10))
            convButton.tap()
            let leadRow = app.descendants(matching: .any)["lead.conversation.lead"].firstMatch
            let earlierRow = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Plan the release notes")).firstMatch
            XCTAssertTrue(leadRow.waitForExistence(timeout: 5))
            XCTAssertTrue(earlierRow.wait(for: \.isHittable, toEqual: true, timeout: 5))
            swipe(earlierRow, right: true)
            XCTAssertLessThan(earlierRow.frame.minY, leadRow.frame.minY)
            keep(app, "lead-conversations-" + name)
            swipe(earlierRow, right: false)
            XCTAssertTrue(earlierRow.waitForNonExistence(timeout: 5))
            app.segmentedControls.firstMatch.buttons["Archived"].tap()
            XCTAssertTrue(earlierRow.wait(for: \.isHittable, toEqual: true, timeout: 5))
            swipe(earlierRow, right: false)
            XCTAssertTrue(app.staticTexts["Nothing archived"].waitForExistence(timeout: 5))
            app.segmentedControls.firstMatch.buttons["Conversations"].tap()
            XCTAssertTrue(earlierRow.waitForExistence(timeout: 5))
            app.navigationBars["Conversations"].buttons["Done"].tap()

            // Roadmap list quick actions: pin order, long-press menu, archive, Show archived, restore.
            app.openRoadmap()
            let elements = app.descendants(matching: .any)
            let second = elements["roadmap.row.rm_demo_3"].firstMatch
            let first = elements["roadmap.row.rm_demo_2"].firstMatch
            XCTAssertTrue(first.waitForExistence(timeout: 10))
            if !second.isHittable { app.swipeUp() }
            XCTAssertTrue(second.wait(for: \.isHittable, toEqual: true, timeout: 5))
            swipe(second, right: true)
            XCTAssertLessThan(second.frame.minY, first.frame.minY)
            second.press(forDuration: 0.8)
            XCTAssertTrue(app.buttons["Unpin"].waitForExistence(timeout: 5))
            XCTAssertTrue(app.buttons["Archive"].exists)
            XCTAssertTrue(app.buttons["Delete"].exists)
            keep(app, "roadmap-actions-" + name)
            app.buttons["Archive"].firstMatch.tap()
            XCTAssertTrue(second.waitForNonExistence(timeout: 5))

            let display = app.buttons["Display and filter"].firstMatch
            XCTAssertTrue(display.waitForExistence(timeout: 5))
            display.tap()
            let showArchived = app.switches["Show archived"].firstMatch
            XCTAssertTrue(showArchived.waitForExistence(timeout: 5))
            showArchived.tap()
            app.buttons["Done"].firstMatch.tap()
            XCTAssertTrue(second.wait(for: \.isHittable, toEqual: true, timeout: 5))
            swipe(second, right: false)
            display.tap()
            XCTAssertTrue(showArchived.waitForExistence(timeout: 5))
            showArchived.tap()
            app.buttons["Done"].firstMatch.tap()
            XCTAssertTrue(second.wait(for: \.isHittable, toEqual: true, timeout: 5))
            app.terminate()
        }
    }

    /// Demo Lead: the title menu offers New Conversation and New Lead…; New Conversation moves the conversation to
    /// Earlier at once, it opens read only, and Back returns to the empty current one.
    func testDemoNewConversationAndEarlier() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone title menu") }
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--lead-tab"]
        app.launch(on: "For you")
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        let title = app.navigationBars.firstMatch.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Lead'")).firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        title.tap()
        let new = app.buttons["New Conversation"]
        if !new.waitForExistence(timeout: 3) { title.press(forDuration: 0.8) }
        XCTAssertTrue(new.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["New Lead…"].exists)
        keep(app, "iphone-title-menu")
        new.tap()
        title.tap()
        let earlier = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'What needs me'")).firstMatch
        if !earlier.waitForExistence(timeout: 3) { title.press(forDuration: 0.8) }
        XCTAssertTrue(earlier.waitForExistence(timeout: 5), "the conversation just moved is listed under Earlier")
        keep(app, "iphone-title-menu-earlier")
        earlier.tap()
        let back = app.buttons["Back to Current Conversation"]
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        XCTAssertFalse(composer.exists, "an earlier conversation has no composer")
        keep(app, "iphone-earlier-after-new")
        back.tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
    }

    func testLeadNeedsOpenForReview() {
        continueAfterFailure = false
        for (sample, scheme, large) in [("61", "light", false), ("62", "dark", false), ("61", "dark", true), ("list", "light", false), ("63", "light", false), ("repeat", "light", false)] {
            let app = XCUIApplication()
            app.launchArguments = ["--demo", "--lead-tab", "--sample-needs", "--sample-" + sample, "--scheme", scheme]
            if large { app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] }
            app.launch(on: "For you")
            let button = app.buttons["lead.task." + (["list", "repeat"].contains(sample) ? "61" : sample)].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 20))
            XCTAssertTrue(button.label.hasPrefix("Needs you, "))
            let name = "lead-need-" + sample + "-" + (large ? "large" : scheme)
            keep(app, name)
            if sample == "list" {
                XCTAssertLessThan(button.frame.minY, app.buttons["lead.task.64"].firstMatch.frame.minY)
            } else {
                if sample == "repeat" {
                    let old = app.buttons["lead.task.60"].firstMatch
                    XCTAssertTrue(old.exists)
                    XCTAssertFalse(old.label.hasPrefix("Needs you, "))
                }
                if sample == "61" || sample == "repeat" {
                    // Question choices render directly inside the Lead card — no extra hop required.
                    let inlineSubmit = app.buttons["question.submit"].firstMatch
                    XCTAssertTrue(inlineSubmit.waitForExistence(timeout: 10))
                    XCTAssertTrue(app.staticTexts["Should refunds round each item or the whole order?"].firstMatch.exists)
                    if large {
                        // At accessibility sizes, the inline submit control must be reachable above the live shelf.
                        if !inlineSubmit.isHittable { app.swipeUp() }
                        XCTAssertTrue(inlineSubmit.wait(for: \.isHittable, toEqual: true, timeout: 5))
                        let shelf = app.buttons["shelf.summary"].firstMatch
                        if shelf.exists {
                            XCTAssertLessThanOrEqual(inlineSubmit.frame.maxY, shelf.frame.minY + 4)
                        }
                    }
                    if sample == "repeat" {
                        inlineSubmit.tap()
                        XCTAssertTrue(inlineSubmit.waitForNonExistence(timeout: 10))
                        XCTAssertTrue(button.wait(for: \.label, toEqual: "Apply the checkout rounding rule to refunds on orders paid with more than one gift card, Building", timeout: 10))
                    } else {
                        // Tapping the card header still opens the full task page with the docked QuestionDockTray.
                        if !button.isHittable { app.swipeDown() }
                        button.tap()
                        XCTAssertTrue(app.staticTexts["Should refunds round each item or the whole order?"].firstMatch.waitForExistence(timeout: 10))
                        XCTAssertTrue(app.buttons["question.submit"].firstMatch.waitForExistence(timeout: 10))
                    }
                    keep(app, name + "-opened")
                } else {
                    button.tap()
                    if sample == "63" {
                        XCTAssertTrue(app.buttons["Review diff"].firstMatch.waitForExistence(timeout: 10))
                    } else {
                        let approve = app.buttons["task.approve"].firstMatch
                        XCTAssertTrue(approve.waitForExistence(timeout: 10))
                        XCTAssertTrue(app.staticTexts["Plan ready"].firstMatch.exists)
                        XCTAssertTrue(app.staticTexts["Make the refresh cookie strict"].firstMatch.waitForExistence(timeout: 5))
                        XCTAssertTrue(approve.wait(for: \.isHittable, toEqual: true, timeout: 5))
                        XCTAssertTrue(approve.isEnabled && approve.label.hasPrefix("Approve and build"))
                        XCTAssertFalse(app.staticTexts["Plan approved"].exists)
                    }
                    keep(app, name + "-opened")
                }
            }
            app.terminate()
        }
    }

    /// Demo Lead: a sent message goes to the top and stays put while the answer grows below it: one live row, a group that
    /// opens in place and is still open once the answer is saved, and a failed step in plain sight.
    func testDemoLeadAnswerShowsItsWork() throws {
        try leadAnswer("lead-light", ["--scheme", "light"])
    }

    func testDemoLeadAnswerAtTheLargestText() throws {
        try leadAnswer("lead-largest", ["--scheme", "dark", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
    }

    /// A message sent while the lead works waits under the live row and says so, then joins the answer at its next step;
    /// Stop stays beside Send, and there is one live row, last again once the message has joined.
    func testDemoLeadMessageSentMeanwhileWaits() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--lead-tab", "--lead-long-answer", "--lead-hold-steps-after", "--scheme", "light", "--lead-send", "What is still open?"]
        app.launch(on: "For you")
        let elements = app.descendants(matching: .any)
        let live = elements.matching(identifier: "lead.live")
        XCTAssertTrue(live.firstMatch.waitForExistence(timeout: 20))
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        composer.tap()
        composer.typeText("And the release?")
        XCTAssertTrue(app.buttons["Stop"].exists, "Stop stays while the next message is written")
        // The step lasts until the cue below.
        XCTAssertTrue(live.firstMatch.wait(for: \.label, toEqual: "Reading 2 tasks", timeout: 10))
        app.buttons["Queue message"].tap()
        let waiting = elements.matching(NSPredicate(format: "label CONTAINS 'Will be read next'")).firstMatch
        XCTAssertTrue(waiting.waitForExistence(timeout: 5))
        keep(app, "lead-waiting")
        XCTAssertEqual(live.count, 1)
        XCTAssertGreaterThan(waiting.frame.minY, live.firstMatch.frame.minY)
        notify_post("dev.toolroll.demo.step")
        XCTAssertTrue(waiting.waitForNonExistence(timeout: 30), "its turn comes")
        let joined = elements.matching(NSPredicate(format: "identifier BEGINSWITH 'chat.joined.' AND label == 'You said: And the release?'"))
        XCTAssertTrue(joined.firstMatch.waitForExistence(timeout: 5), "it joins the answer")
        keep(app, "lead-waiting-next")
        XCTAssertEqual(joined.count, 1)
        XCTAssertEqual(live.count, 1)
        XCTAssertGreaterThan(live.firstMatch.frame.minY, joined.firstMatch.frame.minY)
    }

    private func leadAnswer(_ name: String, _ arguments: [String]) throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        continueAfterFailure = false
        let largest = name == "lead-largest"
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "--lead-tab", "--lead-long-answer"] + arguments
        app.launch(on: "For you")
        let elements = app.descendants(matching: .any)
        let labelled = { (text: String) in elements.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch }
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 20))
        let routine = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Tidy the footer links'")).firstMatch
        XCTAssertTrue(routine.waitForExistence(timeout: 10))
        keep(app, "\(name)-1-routine")
        routine.tap()
        XCTAssertTrue(labelled("Its checks passed").waitForExistence(timeout: 5))
        keep(app, "\(name)-2-routine-open")
        // That row is far above the end, and sending never pulls anyone away from what they are reading.
        let jump = app.buttons["chat.jumpToLatest"].firstMatch
        XCTAssertTrue(jump.waitForExistence(timeout: 5))
        jump.tap()
        XCTAssertTrue(jump.waitForNonExistence(timeout: 10))

        composer.tap()
        composer.typeText("What is still open?")
        app.buttons["Send"].tap()
        let live = elements.matching(identifier: "lead.live")
        XCTAssertTrue(live.firstMatch.waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["Stop"].exists)
        XCTAssertTrue(app.buttons["Queue message"].exists)
        let group = app.buttons["Read 2 tasks"]
        XCTAssertTrue(group.waitForExistence(timeout: 15))
        let asked = labelled("You said: What is still open?")
        let top = asked.frame.minY
        XCTAssertLessThan(top, app.frame.height / 4, "a sent message goes to the top")
        keep(app, "\(name)-3-working")
        XCTAssertFalse(app.buttons["New reply"].exists, "it follows the answer")
        XCTAssertEqual(live.count, 1)
        XCTAssertGreaterThan(live.firstMatch.frame.minY, group.frame.minY)
        let line = group.frame.minY
        group.tap()
        XCTAssertTrue(labelled("ready to check").waitForExistence(timeout: 3))
        keep(app, "\(name)-4-working-open")
        if !largest { XCTAssertEqual(group.frame.minY, line, accuracy: 2, "a row opens in place") }
        let reading = labelled("ready to check").frame.minY
        XCTAssertTrue(live.firstMatch.waitForNonExistence(timeout: 30))
        if largest {
            // It no longer follows the end, so finishing leaves the words being read where they are.
            XCTAssertEqual(labelled("ready to check").frame.minY, reading, accuracy: 2)
            app.buttons["New reply"].tap()
        }
        XCTAssertFalse(app.buttons["Stop"].exists)
        keep(app, "\(name)-5-finished")
        let failed = labelled("Had trouble reading a task")
        // Small drags up through the conversation, until a row's top is on screen.
        func up(to element: XCUIElement) {
            for _ in 0..<30 where !(element.exists && (100...500).contains(element.frame.minY)) {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
                    .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)),
                           withVelocity: .slow, thenHoldForDuration: 0.1)
            }
        }
        if largest {
            up(to: failed)
            keep(app, "\(name)-6-failed-step")
            XCTAssertTrue((100...500).contains(failed.frame.minY), "\(failed.frame)")
            up(to: group)
            keep(app, "\(name)-7-group-open")
            XCTAssertTrue((100...500).contains(group.frame.minY), "\(group.frame)")
        }
        XCTAssertTrue(failed.exists, "a failed step shows without opening anything")
        guard !largest else { return }
        XCTAssertTrue(labelled("ready to check").exists, "the group is still open once the answer is saved")
        // Taller than the screen by now, so it follows the end; closed and opened again, the row stays under the finger.
        group.tap()
        XCTAssertTrue(labelled("ready to check").waitForNonExistence(timeout: 3))
        let closed = group.frame.minY
        group.tap()
        XCTAssertTrue(labelled("ready to check").waitForExistence(timeout: 3))
        XCTAssertEqual(group.frame.minY, closed, accuracy: 2, "a row opens in place at the end too")
        // Back to the start of the conversation: the list must settle all the way up (the next read waits for that).
        let first = labelled("You said: What needs me")
        up(to: first)
        keep(app, "\(name)-6-start")
        XCTAssertTrue((100...500).contains(first.frame.minY), "\(first.frame)")
    }

    func testDemoWatchHelpers() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let elements = app.descendants(matching: .any)
        let summary = app.buttons["helpers.summary"]
        let row = app.buttons["helpers.row.1"]
        let field = elements["Guide this agent…"].firstMatch
        func checkControls(keyboard: Bool = false) {
            let pause = app.buttons["Pause"]
            let stop = app.buttons["Stop"]
            for control in [pause, stop, field] {
                XCTAssertTrue(control.wait(for: \.isHittable, toEqual: true, timeout: 5))
                XCTAssertGreaterThanOrEqual(control.frame.width, control == field ? 112 : minimumTouchTarget)
                if keyboard { XCTAssertLessThanOrEqual(control.frame.maxY, app.keyboards.firstMatch.frame.minY) }
            }
            XCTAssertFalse(pause.frame.intersects(stop.frame))
            XCTAssertFalse(stop.frame.intersects(field.frame))
        }
        func open(_ scheme: String, _ extra: [String] = []) {
            app.terminate()
            let tablet = UIDevice.current.userInterfaceIdiom == .pad
            app.launchArguments = ["--demo", "--scheme", scheme, "--screen", (tablet ? "task:" : "live:") + "t-live-watch"] + extra
            app.launch(on: "For you")
            if tablet {
                let watch = elements.matching(NSPredicate(format: "label == 'Watch live output'")).firstMatch
                XCTAssertTrue(watch.waitForExistence(timeout: 10))
                watch.tap()
            }
            if extra.contains("--watch-empty") {
                XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 10))
                XCTAssertFalse(summary.exists)
                return
            }
            XCTAssertTrue(summary.wait(for: \.isHittable, toEqual: true, timeout: 10))
            if extra.contains(where: { $0.hasPrefix("--watch-") }) {
                let finished = elements.matching(NSPredicate(format: "label CONTAINS 'Run #41 finished'")).firstMatch
                XCTAssertTrue(finished.waitForExistence(timeout: 5))
            } else {
                XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 5))
            }
            XCTAssertGreaterThanOrEqual(summary.frame.height, minimumTouchTarget)
        }
        open("light")
        XCTAssertEqual(summary.label, "2 helpers working")
        checkControls()
        keep(app, "helpers-folded-light")
        summary.tap()
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 5))
        keep(app, "helpers-open-light")
        row.tap()
        let back = app.buttons["helpers.back"]
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        let step = elements.matching(NSPredicate(format: "label CONTAINS 'swift test --filter LiveFleet'")).firstMatch
        XCTAssertTrue(step.wait(for: \.isHittable, toEqual: true, timeout: 5))
        keep(app, "helpers-steps-light")
        back.tap()
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 5))
        app.segmentedControls.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Changes'")).firstMatch.tap()
        XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(row.isHittable)
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(row.waitForNonExistence(timeout: 5))
        checkControls(keyboard: true)
        keep(app, "helpers-keyboard-light")
        summary.tap()
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 5))
        open("dark", ["--watch-finished"])
        XCTAssertEqual(summary.label, "2 helpers finished")
        XCTAssertEqual(summary.value as? String ?? "", "")
        let lastStep = elements.matching(NSPredicate(format: "label CONTAINS 'Run the tests' AND value == 'Last in progress'")).firstMatch
        XCTAssertTrue(lastStep.waitForExistence(timeout: 5))
        XCTAssertFalse(app.activityIndicators.firstMatch.exists)
        keep(app, "helpers-finished-dark")
        open("dark", ["--watch-failed"])
        XCTAssertEqual(summary.label, "1 helper failed")
        XCTAssertEqual(summary.value as? String, "Check edge cases")
        keep(app, "helpers-failed-dark")
        open("light", ["--watch-stopped"])
        XCTAssertEqual(summary.label, "2 helpers stopped")
        XCTAssertFalse(field.exists)
        keep(app, "helpers-stopped-light")
        open("light", ["--watch-empty"])
        keep(app, "helpers-empty-light")
        open("dark", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        summary.tap()
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertGreaterThan(summary.frame.minY - app.segmentedControls.firstMatch.frame.maxY, minimumTouchTarget)
        checkControls()
        keep(app, "helpers-largest-dark")
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(row.waitForNonExistence(timeout: 5))
        XCTAssertTrue(summary.isHittable)
        checkControls(keyboard: true)
        keep(app, "helpers-largest-keyboard-dark")
    }

    private func keep(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
        if let out = ProcessInfo.processInfo.environment["SHOTS_OUT"] {
            try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).png"))
        }
    }

    /// Scrolls the list until the element is clear of the bar above it and the message box below it.
    private func reveal(_ element: XCUIElement, in app: XCUIApplication, up: Bool = true) {
        scrollInbox(to: element, in: app, up: up)
        XCTAssertTrue(element.wait(for: \.isHittable, toEqual: true, timeout: 5))
    }

    /// Settled starts closed.
    private func openSettled(_ app: XCUIApplication) {
        let settled = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Settled,")).firstMatch
        reveal(settled, in: app)
        settled.tap()
    }

    private func checkPhoneForYou(_ app: XCUIApplication) {
        let scope = app.segmentedControls.firstMatch
        let elements = app.descendants(matching: .any)
        let tabs = app.tabBars.firstMatch
        XCTAssertTrue(tabs.waitForExistence(timeout: 5))
        XCTAssertTrue(tabs.buttons["For you"].isSelected)
        XCTAssertTrue(tabs.buttons["Threads"].exists)
        app.buttons["More"].firstMatch.tap()
        let activityBtn = app.buttons["Activity"].firstMatch
        XCTAssertTrue(activityBtn.waitForExistence(timeout: 5))
        activityBtn.tap()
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
        openSettled(app)
        XCTAssertTrue(finished.waitForExistence(timeout: 10))
        reveal(finished, in: app)
        XCTAssertTrue(finished.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertLessThan(finished.frame.maxY, prompt.frame.minY)
        XCTAssertLessThan(prompt.frame.maxY, tabs.frame.minY)
        prompt.tap()
        XCTAssertTrue(tabs.waitForNonExistence(timeout: 5))
        prompt.typeText("Check the last row on a small phone.")
        XCTAssertTrue(prompt.isHittable)
        app.buttons["Dismiss keyboard"].tap()
        XCTAssertTrue(tabs.waitForExistence(timeout: 5))
        reveal(scope, in: app, up: false)
        app.buttons["More"].firstMatch.tap()
        let running = app.menuItems["Running"].exists ? app.menuItems["Running"] : app.buttons["Running"].firstMatch
        running.tap()
        XCTAssertTrue(finished.waitForNonExistence(timeout: 10))
        XCTAssertTrue(elements["work.task.t-live-watch"].waitForExistence(timeout: 10))
        reveal(scope, in: app, up: false)
        scope.buttons["Needs you"].tap()

        for (id, action) in [("t-auth-refresh", "Approve and build"), ("t-frame-limits", "Accept result")] {
            let card = app.buttons["decision.card"].firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 10))
            if id == "t-frame-limits" {
                app.buttons["decision.aside"].firstMatch.tap()
                let later = app.buttons["decision.later"].firstMatch
                XCTAssertTrue(later.waitForExistence(timeout: 5))
                later.tap()
                XCTAssertTrue(later.waitForNonExistence(timeout: 5))
            }
            XCTAssertTrue(card.wait(for: \.isHittable, toEqual: true, timeout: 5))
            card.tap()
            let primary = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", action)).firstMatch
            // A task opens in Threads, which keeps the tab bar below its actions.
            XCTAssertTrue(tabs.buttons["Threads"].wait(for: \.isSelected, toEqual: true, timeout: 5))
            XCTAssertTrue(primary.waitForExistence(timeout: 10))
            XCTAssertTrue(primary.isHittable)
            XCTAssertTrue(app.frame.contains(primary.frame))
            XCTAssertLessThanOrEqual(primary.frame.maxY, tabs.frame.minY)
            if id == "t-frame-limits" {
                let more = app.buttons["More choices"]
                XCTAssertTrue(more.wait(for: \.isHittable, toEqual: true, timeout: 5))
                more.tap()
                let sendBack = app.buttons["Send back"]
                XCTAssertTrue(sendBack.waitForExistence(timeout: 5))
                // Dismiss the choices menu cleanly before checking the caption and opening the diff.
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)).tap()
                XCTAssertTrue(sendBack.waitForNonExistence(timeout: 5))
                let caption = elements["review.effect"]
                XCTAssertTrue(caption.exists && app.frame.contains(caption.frame))
                let diff = app.buttons["Review diff"]
                XCTAssertTrue(diff.wait(for: \.isEnabled, toEqual: true, timeout: 10))
                diff.tap()
                XCTAssertTrue(app.buttons["Long lines"].waitForExistence(timeout: 10))
                XCTAssertTrue(tabs.buttons["Threads"].isSelected)
                app.navigationBars.buttons["BackButton"].firstMatch.tap()
                XCTAssertTrue(primary.waitForExistence(timeout: 10))
            } else {
                let note = elements["decision.note"]
                XCTAssertTrue(note.isHittable && app.frame.contains(note.frame))
                let place = NSPredicate(format: "label CONTAINS 'api-gateway' AND label CONTAINS '#36'")
                XCTAssertTrue(app.navigationBars.firstMatch.descendants(matching: .any).matching(place).firstMatch.waitForExistence(timeout: 5))
            }
            app.navigationBars.buttons["BackButton"].firstMatch.tap()
            XCTAssertTrue(tabs.buttons["For you"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        }
    }

    /// Lead with the software keyboard up (the Simulator shows it when no hardware keyboard is connected): the composer
    /// sits right above the keyboard, the conversation (or its start hint) stays visible above it, and a tap on the
    /// conversation puts the keyboard away. With a hardware keyboard connected there is no keyboard to check.
    func testLeadComposerSitsAboveTheKeyboard() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        var sawKeyboard = false
        for (name, extra) in [("messages", [String]()), ("empty", ["--lead-task", "t-auth-refresh"])] {
            let app = XCUIApplication()
            app.launchArguments = ["--demo", "--lead-tab"] + extra
            app.launch(on: "For you")
            let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
            let field = composer.waitForExistence(timeout: 20) ? composer : app.descendants(matching: .any)["Message"].firstMatch
            XCTAssertTrue(field.waitForExistence(timeout: 10), "\(name): composer")
            if name == "empty" { XCTAssertTrue(app.staticTexts["Ask the lead about this task."].waitForExistence(timeout: 10)) }
            save(app, "\(name)-keyboard-down")
            field.tap()
            let keyboard = app.keyboards.firstMatch
            guard keyboard.waitForExistence(timeout: 5) else { continue }
            sawKeyboard = true
            RunLoop.current.run(until: Date().addingTimeInterval(1))
            save(app, "\(name)-keyboard-up")
            XCTAssertTrue(field.isHittable, "\(name): composer under the keyboard")
            XCTAssertLessThanOrEqual(field.frame.maxY, keyboard.frame.minY + 1, "\(name): composer under the keyboard")
            XCTAssertGreaterThan(field.frame.minY, app.frame.height * 0.25, "\(name): composer jumped to the top")
            if name == "empty" {
                let hint = app.staticTexts["Ask the lead about this task."]
                let top = app.navigationBars.firstMatch.frame.maxY
                XCTAssertTrue(hint.frame.maxY > top && hint.frame.minY < field.frame.minY, "empty: start hint hidden with the keyboard up")
            } else {
                // The newest message stays in view above the composer (the conversation is never a blank pane).
                let last = app.buttons["lead.page.3"].firstMatch
                XCTAssertTrue(last.frame.minY > app.navigationBars.firstMatch.frame.maxY && last.frame.maxY <= app.buttons["shelf.summary"].firstMatch.frame.minY,
                              "messages: the newest message isn't in view above the composer")
            }
            field.typeText("Hello")
            // A tap on the conversation's words puts the keyboard away: the live work and the model menu sit right above the composer.
            app.staticTexts[name == "empty" ? "Ask the lead about this task." : "I added the refund calculation to both options."].firstMatch.tap()
            XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5), "\(name): tapping the conversation keeps the keyboard up")
            save(app, "\(name)-after-tap")
            if name == "messages" {
                // The title is the conversation menu: the lead, projects, tasks, and the lead's settings.
                let title = app.navigationBars.firstMatch.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Lead")).firstMatch
                XCTAssertTrue(title.waitForExistence(timeout: 5), "no conversation title menu")
                title.tap()
                if !app.buttons["All projects"].waitForExistence(timeout: 2) { title.press(forDuration: 0.8) }
                XCTAssertTrue(app.buttons["All projects"].waitForExistence(timeout: 5))
                XCTAssertTrue(app.buttons["Lead Model and Projects…"].exists)
                save(app, "title-menu")
            }
            app.terminate()
        }
        if !sawKeyboard { throw XCTSkip("a hardware keyboard is connected: no software keyboard to check") }
    }

    private func save(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
        if let dir = ProcessInfo.processInfo.environment["LEAD_SHOTS"] {
            try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}

/// Uses the built-in streaming fixture on an isolated iPhone simulator.
@MainActor
final class WatchOutputUITests: JourneyCase {
    func testDemoOutput() {
        let device = XCUIDevice.shared
        let original = device.appearance
        defer { device.look(original) }
        device.look(.light)
        launch(["--demo"])
        tap("All")
        tap("More")
        tap("Running")
        let task = app.descendants(matching: .any)["work.task.t-live-watch"].firstMatch
        XCTAssertTrue(task.wait(for: \.isHittable, toEqual: true, timeout: 10))
        task.tap()
        let live = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'An agent is running the tests'")).firstMatch
        XCTAssertTrue(live.wait(for: \.isHittable, toEqual: true, timeout: 10))
        live.tap()
        tap("Output")

        let surface = app.descendants(matching: .any)["watch.output"].firstMatch
        XCTAssertTrue(surface.wait(for: \.isHittable, toEqual: true, timeout: 10))
        waitFor("Reading the task")
        shot("09-demo-output-light")
        surface.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 18, dy: 9)).doubleTap()
        waitFor("Copy")
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        XCTAssertFalse(app.menuItems["Paste"].exists)
        shot("09-demo-copy")
        tap("Copy")

        tap("Find in output")
        let field = app.textFields["Find in output"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText("Reading")
        let next = app.buttons["Next match"]
        XCTAssertTrue(next.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        next.tap()
        shot("09-demo-find")
        tap("Close Find")
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        app.segmentedControls.buttons["Activity"].firstMatch.tap()
        waitFor("Running the tests")
        device.look(.dark)
        tap("Output")
        XCTAssertTrue(surface.waitForExistence(timeout: 10))
        waitFor("swift test")
        shot("09-demo-output-dark")
        tap("Done")
        XCTAssertTrue(live.wait(for: \.isHittable, toEqual: true, timeout: 10))
    }
}

@MainActor
final class NeedWalkTests: JourneyCase {
    func testNeedsYou() throws {
        continueAfterFailure = true
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appendingPathComponent("evidence/needs/phone.json"))
        let cases = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: [String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for size in ["L", "AccessibilityXXXL"] {
            for reason in cases.keys.sorted() {
                let fixture = try XCTUnwrap(cases[reason])
                let id = try XCTUnwrap(fixture["id"] as? String)
                let control = try XCTUnwrap(fixture["control"] as? String)
                let missing = try XCTUnwrap(fixture["missing"] as? Bool)
                let screen: String
                switch reason {
                case "harness": screen = "walk-harness"
                case "permission": screen = "direct:deca0000000000000000000000000001"
                case "card": screen = "walk-" + id
                default: screen = "task:" + id
                }
                let name = "phone-\(reason)-\(size)"
                let json = try JSONSerialization.data(withJSONObject: fixture)
                app.launchEnvironment["TOOLROLL_NEED_READ"] = String(decoding: json, as: UTF8.self)
                launch(["--demo", "--screen", screen, "--scheme", "light",
                        "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategory" + size])
                // A stopped build's page has its own button for this, known by its words.
                let button = app.buttons[control == "task.recheck" ? "Check again" : control].firstMatch
                if missing {
                    let row = try XCTUnwrap(fixture["row"] as? [String: Any])
                    let title = try XCTUnwrap(row["title"] as? String)
                    XCTAssertTrue(element(containing: title).waitForExistence(timeout: 15), name)
                } else if reason == "agent-question" {
                    let input = app.descendants(matching: .any)["question.answer"].firstMatch
                    XCTAssertTrue(input.waitForExistence(timeout: 15), name)
                    input.tap()
                    input.typeText("Include shipping.")
                }
                let inList = reason == "harness" && !missing
                if inList { scrollInbox(to: button, in: app, pageWhenMissing: true) }
                if !missing { XCTAssertTrue(button.waitForExistence(timeout: 15), name) }
                if inList {
                    XCTAssertGreaterThanOrEqual(button.frame.minY, app.navigationBars.firstMatch.frame.maxY, name)
                    XCTAssertLessThanOrEqual(button.frame.maxY, composerTop(in: app), name)
                } else {
                    for _ in 0..<8 {
                        if button.isHittable || (missing && !button.exists) { break }
                        if app.keyboards.firstMatch.exists {
                            // The keyboard takes the lower half, so drag the page above it.
                            let page = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.38))
                            page.press(forDuration: 0.05, thenDragTo: page.withOffset(CGVector(dx: 0, dy: -200)))
                        } else {
                            app.swipeUp()
                        }
                    }
                }
                shot(name)
                XCTAssertEqual(button.exists, !missing, name)
                if !missing { XCTAssertTrue(button.isEnabled && button.isHittable, name) }
            }
        }
    }

    func testSubagentsInspectorAndTerminalAccessoryBar() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone only") }
        launch(["--demo"])
        XCTAssertTrue(app.tabBars.buttons["Threads"].waitForExistence(timeout: 20))
        app.tabBars.buttons["Threads"].tap()
        XCTAssertTrue(app.navigationBars["Threads"].waitForExistence(timeout: 10))

        // Open Subagents inspector directly from Threads and verify spawned helpers + dismiss.
        let subagentsPill = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Inspect ")).firstMatch
        XCTAssertTrue(subagentsPill.waitForExistence(timeout: 10), "Subagents pill missing on Threads")
        subagentsPill.tap()
        XCTAssertTrue(app.buttons["subagents.watchRun"].waitForExistence(timeout: 10), "Subagents inspector never opened")
        XCTAssertTrue(app.buttons["subagents.openThread"].exists)
        shot("subagents-inspector")
        app.navigationBars.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(app.buttons["subagents.watchRun"].waitForNonExistence(timeout: 5))

        // Open a read-only demo terminal: verify watch mode keeps keyboard closed,
        // then take control and verify >= 44 pt Copy, Paste, and quick-keys accessory targets.
        launch(["--demo", "--screen", "terminal:watch"])
        waitFor("Another device has control.", timeout: 15)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "Read-only terminal must not present keyboard")
        shot("terminal-readonly-watch")

        // Take control in demo mode and verify 44 pt accessory utility targets + quick-key toggle.
        tap("Take control")
        let confirm = app.buttons["terminal.takeControl.confirm"].firstMatch
        if confirm.waitForExistence(timeout: 5) { confirm.tap() }
        let copyKey = app.buttons["terminal.key.copy"].firstMatch
        if !copyKey.waitForExistence(timeout: 10) {
            app.descendants(matching: .any)["terminal.surface"].firstMatch.tap()
        }
        XCTAssertTrue(copyKey.waitForExistence(timeout: 10), "Copy accessory key missing")
        let pasteKey = app.buttons["terminal.key.paste"].firstMatch
        let moreKey = app.buttons["terminal.key.more"].firstMatch
        XCTAssertTrue(pasteKey.exists && moreKey.exists)
        XCTAssertGreaterThanOrEqual(copyKey.frame.width, 43.5)
        XCTAssertGreaterThanOrEqual(copyKey.frame.height, 43.5)
        XCTAssertGreaterThanOrEqual(pasteKey.frame.width, 43.5)
        XCTAssertGreaterThanOrEqual(moreKey.frame.width, 43.5)
        shot("terminal-accessory-bar")
        moreKey.tap()
        copyKey.tap()
    }
}
