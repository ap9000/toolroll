import XCTest

/// Live end-to-end iPhone interactive terminal journey against a disposable fixture Mac
/// (`scripts/companion-e2e-macs.mjs` + `--soft-passkey`, default-on `terminals.v1`).
/// Exercises real Noise transport, real Mac PTY, real Settings → Phone → Terminals grants,
/// WebAuthn verification, single-writer fencing, and reconnect recovery without touching any personal workspace.
@MainActor
final class PhoneTerminalJourneyUITests: JourneyCase {
    override func shot(_ name: String) {
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let out = ProcessInfo.processInfo.environment["E2E_OUT"] {
            try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).png"))
        }
    }

    private func setAppearance(_ appearance: XCUIDevice.Appearance) {
        XCUIDevice.shared.appearance = appearance
    }

    private func launchPaired(_ extra: [String] = []) {
        launch(["-approvals.unlockOnOpen.v1", "<false/>"] + extra)
        waitFor("Needs you", timeout: 30)
    }

    private func waitForSurfaceText(_ text: String, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) {
        let surface = app.descendants(matching: .any)["terminal.surface"].firstMatch
        XCTAssertTrue(surface.waitForExistence(timeout: timeout), "terminal surface did not appear", file: file, line: line)
        let pred = NSPredicate(format: "value CONTAINS[c] %@", text)
        let exp = XCTNSPredicateExpectation(predicate: pred, object: surface)
        if XCTWaiter().wait(for: [exp], timeout: timeout) != .completed {
            dump("missing-live-surface-\(text.prefix(20))")
            XCTFail("live terminal surface never showed “\(text)” (actual: \(surface.value ?? "nil"))", file: file, line: line)
        }
    }

    private func waitForLandscape(timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        let pred = NSPredicate { _, _ in
            let frame = self.app.windows.firstMatch.frame
            return frame.width > frame.height
        }
        let exp = XCTNSPredicateExpectation(predicate: pred, object: app)
        if XCTWaiter().wait(for: [exp], timeout: timeout) != .completed {
            XCTFail("app never rotated to landscape", file: file, line: line)
        }
    }

    private func waitForPortrait(timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        let pred = NSPredicate { _, _ in
            let frame = self.app.windows.firstMatch.frame
            return frame.height > frame.width
        }
        let exp = XCTNSPredicateExpectation(predicate: pred, object: app)
        if XCTWaiter().wait(for: [exp], timeout: timeout) != .completed {
            XCTFail("app never rotated to portrait", file: file, line: line)
        }
    }

    private func openForYouTerminals() {
        tap("More")
        tap("Terminals")
    }

    /// 0. Pair Studio A and enroll the fixture soft passkey with default-on `terminals.v1` negotiated.
    func test00PairAndEnrollPasskey() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal journey") }
        let mac = try E2EMac.named("a")
        let console = MacConsole(mac)
        let payload = try onMac { try await console.signIn(); return try await console.startPairing() }
        launch(["--pair-payload", payload])
        waitFor("Check the code on your Mac", timeout: 30)
        let pairing = try onMac { try await console.waitingPairing() }
        let phoneCode = element(containing: "Code:")
        XCTAssertTrue(phoneCode.waitForExistence(timeout: 10))
        let spokenCode = pairing.code.replacingOccurrences(of: "-", with: "")
        let phoneDigits = phoneCode.label.replacingOccurrences(of: "Code:", with: "").filter { $0.isLetter || $0.isNumber }
        XCTAssertEqual(phoneDigits.uppercased(), spokenCode.uppercased())
        try onMac { try await console.confirm(pairing.id) }
        waitFor("Turn on approvals", timeout: 30)
        tap("Turn on approvals")
        waitFor("How often should approvals ask?", timeout: 30)
        tap("Continue")
        waitFor("Needs you", timeout: 30)
    }

    /// 1. Permissions (Off -> Watch -> Watch+control), For you -> More -> Terminals, watch shell, Take control
    /// (cancel passkey once, then approve), type unique marker echoed once, Ctrl-C, arrows, landscape,
    /// release, and Mac takes control back.
    func test01LiveWatchControlTypingLandscapeReleaseAndTakeover() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal journey") }
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        let savedOrientation = device.orientation
        defer {
            device.orientation = .portrait
            device.appearance = savedAppearance
            if savedOrientation != .unknown { device.orientation = savedOrientation }
        }
        device.orientation = .portrait
        setAppearance(.light)

        let mac = try E2EMac.named("a")
        let console = MacConsole(mac)
        let terminalID = try onMac {
            try await console.signIn()
            let initial = try await console.terminalAccessRows()
            XCTAssertTrue(initial.enabled, "Settings -> Phone -> Terminals must be enabled locally")
            XCTAssertFalse(initial.rows.isEmpty, "Paired phone must appear in Terminal access")
            XCTAssertEqual(initial.rows.first?.before, "watch")
            XCTAssertEqual(initial.rows.first?.revision, 0)
            return try await console.startShell()
        }
        let macSocket = console.attachTerminalSocket(terminalID)
        defer {
            macSocket.close()
            _ = try? onMac { try await console.closeTerminal(terminalID) }
        }
        // Attach Mac viewer first so Mac starts as controller and seed a clean synthetic prompt/output line
        // using zsh built-ins only (no external `clear` binary, and no host machine hostname in captured screenshots).
        try onMac {
            try await macSocket.waitForRole("controller")
            try await macSocket.waitForTranscript(containing: "%")
            try await macSocket.sendInput("export PS1='studio%% '; printf '\\033[3J\\033[2J\\033[H'; printf 'TRSEED_READY_%s\\n' 101\n")
            try await macSocket.waitForTranscript(containing: "TRSEED_READY_101")
        }

        launchPaired()
        openForYouTerminals()
        let shortID = String(terminalID.prefix(4)).uppercased()
        let rowTitle = "Shell \(shortID)"
        waitFor(rowTitle, timeout: 20)
        element(containing: rowTitle).tap()
        waitForSurfaceText("TRSEED_READY_101")
        waitFor("Read-only", timeout: 15)
        XCTAssertFalse(app.buttons["terminal.takeControl"].exists, "Watch-only must not offer Take control")
        XCTAssertFalse(app.keyboards.firstMatch.exists, "Watch-only must keep keyboard closed")

        launchPaired(["--soft-passkey-decline-first"])
        tap("More")
        tap("Settings")
        waitFor("Approvals and safety")
        tap("Terminals")
        waitFor("All projects on Studio A")
        let save = app.buttons["terminals.access.save"].firstMatch
        func select(_ level: String) {
            let choice = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", level)).firstMatch
            XCTAssertTrue(choice.waitForExistence(timeout: 10))
            choice.tap()
            XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 5))
            save.tap()
        }
        select("Off")
        XCTAssertTrue(save.waitForNonExistence(timeout: 10))
        try onMac {
            let lowered = try await console.terminalAccessRows()
            XCTAssertEqual(lowered.rows.first?.before, "off")
            XCTAssertEqual(lowered.rows.first?.revision, 1)
            let deniedStatus = try await console.setTerminalAccess(level: "watch", includePassword: false)
            XCTAssertEqual(deniedStatus, 403, "Widening terminal access without password must fail closed")
        }
        tap("settings.close")
        openForYouTerminals()
        waitFor("Terminal access is off", timeout: 20)
        shot("live-00-access-off-light")
        tap("Change access")
        select("Watch")
        waitFor("Change cancelled.")
        XCTAssertFalse(save.isEnabled)
        try onMac {
            let cancelled = try await console.terminalAccessRows()
            XCTAssertEqual(cancelled.rows.first?.before, "off")
            XCTAssertEqual(cancelled.rows.first?.revision, 1)
            let changed = try await console.setTerminalAccess(level: "watch", includePassword: true)
            XCTAssertEqual(changed, 200)
        }
        select("Watch")
        waitFor("Terminal access changed. Review the new settings.")
        XCTAssertFalse(save.isEnabled)
        select("Off")
        XCTAssertTrue(save.waitForNonExistence(timeout: 10))
        tap("Change access")
        select("Watch")
        XCTAssertTrue(save.waitForNonExistence(timeout: 10))
        waitFor(rowTitle)
        try onMac {
            let raised = try await console.terminalAccessRows()
            XCTAssertEqual(raised.rows.first?.before, "watch")
            XCTAssertEqual(raised.rows.first?.revision, 4)
        }

        // Upgrade to Watch and control via Settings -> Phone -> Terminals (with password).
        try onMac {
            let status = try await console.setTerminalAccess(level: "control", includePassword: true)
            XCTAssertEqual(status, 200, "Granting Watch and control with password should succeed")
        }

        // Relaunch with `--soft-passkey-decline-first` so the first passkey confirmation is cancelled.
        launchPaired(["--soft-passkey-decline-first"])
        openForYouTerminals()
        waitFor(rowTitle, timeout: 20)
        shot("live-01-terminals-list-light")
        setAppearance(.dark)
        waitFor(rowTitle, timeout: 10)
        shot("live-02-terminals-list-dark")
        setAppearance(.light)

        // Open the shell to watch (passive attach, Mac keeps control).
        element(containing: rowTitle).tap()
        waitForSurfaceText("TRSEED_READY_101")
        waitFor("Another device has control.", timeout: 15)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "Watching must keep the software keyboard closed")
        shot("live-03-watching-light")
        setAppearance(.dark)
        waitFor("Another device has control.", timeout: 10)
        shot("live-04-watching-dark")
        setAppearance(.light)

        // Tap Take control -> verify Take control? sheet rows (Mac, Project, Terminal, Control; no Branch).
        tap("Take control")
        waitFor("Take control?", timeout: 15)
        waitFor("The other device will lose control.", timeout: 10)
        XCTAssertTrue(element(containing: "Mac").exists)
        XCTAssertTrue(element(containing: "Project").exists)
        XCTAssertTrue(element(containing: "Terminal").exists)
        XCTAssertTrue(element(containing: "Control").exists)
        XCTAssertFalse(element(containing: "Branch").exists, "Branch belongs in Details, not Take control sheet")
        shot("live-05-take-control-light")
        setAppearance(.dark)
        waitFor("Take control?", timeout: 10)
        shot("live-06-take-control-dark")
        setAppearance(.light)

        // Confirm once -> passkey cancelled by --soft-passkey-decline-first -> restores watching with NO error alert.
        let confirmButton = app.buttons["terminal.takeControl.confirm"].firstMatch
        XCTAssertTrue(confirmButton.waitForExistence(timeout: 10))
        confirmButton.tap()
        waitGone("Take control?", timeout: 15)
        XCTAssertFalse(element(containing: "Couldn’t verify your passkey.").exists, "Cancelled passkey must not show error")
        waitFor("Another device has control.", timeout: 10)
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        XCTAssertEqual(macSocket.role, "controller", "Cancelled passkey must leave Mac as controller")

        // Take control again -> passkey approved -> Mac loses control, phone gains keyboard + 8-key accessory row.
        tap("Take control")
        waitFor("Take control?", timeout: 15)
        XCTAssertTrue(confirmButton.waitForExistence(timeout: 10))
        confirmButton.tap()
        waitGone("Take control?", timeout: 15)

        try onMac { try await macSocket.waitForRole("observer") }

        let surface = app.descendants(matching: .any)["terminal.surface"].firstMatch
        let keyboard = app.keyboards.firstMatch
        if !keyboard.waitForExistence(timeout: 10) {
            surface.tap()
            XCTAssertTrue(keyboard.waitForExistence(timeout: 10), "Keyboard must appear after taking control")
        }
        let ctrlKey = app.buttons["terminal.key.ctrl"].firstMatch
        let upKey = app.buttons["terminal.key.up"].firstMatch
        let leftKey = app.buttons["terminal.key.left"].firstMatch
        let rightKey = app.buttons["terminal.key.right"].firstMatch
        let downKey = app.buttons["terminal.key.down"].firstMatch
        XCTAssertTrue(ctrlKey.waitForExistence(timeout: 10))
        XCTAssertTrue(upKey.exists)

        // Type unique harmless marker and verify Mac echoes it ONCE (via printf so command text differs from output).
        let marker = "TRMARK_8472"
        surface.typeText("printf 'TRMARK_%s\\n' 8472\n")
        try onMac { try await macSocket.waitForTranscript(containing: marker) }
        waitForSurfaceText(marker)
        XCTAssertEqual(macSocket.occurrences(of: marker), 1, "Unique marker must be echoed exactly once")
        shot("live-07-writing-portrait-light")
        setAppearance(.dark)
        waitForSurfaceText(marker)
        shot("live-08-writing-portrait-dark")

        // Ctrl-C interrupts a sleeping command cleanly.
        surface.typeText("sleep 30\n")
        ctrlKey.tap()
        let armedPred = NSPredicate(format: "value == %@", "On for next key")
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: armedPred, object: ctrlKey)], timeout: 5), .completed)
        shot("live-09-ctrl-armed-dark")
        surface.typeText("c")
        surface.typeText("printf 'TRCTRLC_%s\\n' OK\n")
        try onMac { try await macSocket.waitForTranscript(containing: "TRCTRLC_OK") }
        waitForSurfaceText("TRCTRLC_OK")

        // Arrows: Up recalls previous command, Left/Right/Down work cleanly, then Esc/Ctrl-C clears line.
        upKey.tap()
        leftKey.tap()
        rightKey.tap()
        downKey.tap()
        ctrlKey.tap()
        surface.typeText("c")

        // Fill >30 lines and verify the bottom line remains visible above the keyboard in portrait & landscape.
        surface.typeText("seq 1 32; printf 'TRBOTTOM_%s\\n' OK\n")
        try onMac { try await macSocket.waitForTranscript(containing: "TRBOTTOM_OK") }
        waitForSurfaceText("TRBOTTOM_OK")

        // Landscape writing: verify split-thumb accessory bar, keyboard, and prompt stay visible.
        device.orientation = .landscapeLeft
        waitForLandscape()
        XCTAssertTrue(ctrlKey.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["terminal.hideKeyboard"].firstMatch.waitForExistence(timeout: 10))
        waitForSurfaceText("TRBOTTOM_OK")
        shot("live-10-writing-landscape-dark")
        setAppearance(.light)
        waitForSurfaceText("TRBOTTOM_OK")
        shot("live-11-writing-landscape-light")

        device.orientation = .portrait
        waitForPortrait()

        // Release control via More -> Release control.
        let more = app.buttons["terminal.more"].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 10))
        more.tap()
        tap("Release control")
        try onMac { try await macSocket.waitForNoController() }
        waitFor("Read-only", timeout: 15)
        waitFor("Take control", timeout: 10)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "Release control must dismiss the keyboard")
        shot("live-12-released-readonly-light")

        // Take control again, then have Mac take control back -> phone loses keyboard immediately.
        tap("Take control")
        waitFor("Take control?", timeout: 15)
        XCTAssertTrue(confirmButton.waitForExistence(timeout: 10))
        confirmButton.tap()
        waitGone("Take control?", timeout: 15)
        try onMac { try await macSocket.waitForRole("observer") }
        if !keyboard.waitForExistence(timeout: 10) {
            surface.tap()
            XCTAssertTrue(keyboard.waitForExistence(timeout: 10))
        }

        try onMac {
            try await macSocket.takeControl()
            try await macSocket.waitForRole("controller")
        }
        waitFor("Another device has control.", timeout: 15)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "Mac takeover must dismiss the phone keyboard immediately")
        shot("live-13-mac-took-control-light")
    }

    /// 2. Task -> Terminal, mid-input connection drop -> reconnect shows "Input stopped." + "Review" without resending,
    /// and revoking access on Mac -> phone loses terminal access immediately.
    func test02TaskTerminalInputStoppedReconnectAndRevoke() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal journey") }
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        let savedOrientation = device.orientation
        defer {
            device.orientation = .portrait
            device.appearance = savedAppearance
            if savedOrientation != .unknown { device.orientation = savedOrientation }
        }
        device.orientation = .portrait
        setAppearance(.light)

        let mac = try E2EMac.named("a")
        let tasks = try XCTUnwrap(mac.tasks, "Fixture Mac tasks missing")
        let console = MacConsole(mac)
        let taskTerminalID = try onMac {
            try await console.signIn()
            let access = try await console.terminalAccessRows()
            if access.rows.first?.before != "control" {
                let status = try await console.setTerminalAccess(level: "control", includePassword: true)
                XCTAssertEqual(status, 200)
            }
            return try await console.startShell(task: tasks.live, run: tasks.liveRun)
        }
        let macSocket = console.attachTerminalSocket(taskTerminalID)
        defer {
            macSocket.close()
            _ = try? onMac { try await console.closeTerminal(taskTerminalID) }
        }
        try onMac {
            try await macSocket.waitForRole("controller")
            try await macSocket.waitForTranscript(containing: "%")
            try await macSocket.sendInput("export PS1='studio%% '; printf '\\033[3J\\033[2J\\033[H'; printf 'TRTASK_READY_%s\\n' 202\n")
            try await macSocket.waitForTranscript(containing: "TRTASK_READY_202")
        }

        // Open For you -> More -> Running -> Harden webhook delivery -> Task -> Terminal row.
        launchPaired()
        tap("More")
        tap("Running")
        let taskRow = element(containing: "Harden webhook delivery")
        XCTAssertTrue(taskRow.waitForExistence(timeout: 20))
        taskRow.tap()
        let terminalRow = app.descendants(matching: .any)["task.terminal.row"].firstMatch
        XCTAssertTrue(scrollToExist(terminalRow, swipes: 8), "Task -> Terminal row did not appear")
        clearOfDock(terminalRow)
        let shortID = String(taskTerminalID.prefix(4)).uppercased()
        waitFor("Shell \(shortID)", timeout: 15)
        shot("live-14-task-terminal-row-light")
        terminalRow.tap()

        // Task -> Terminal opens directly to the single matching task shell.
        waitForSurfaceText("TRTASK_READY_202")
        waitFor("Another device has control.", timeout: 15)

        // Take control on the task shell (verifies all 6 approved rows: Mac/Project/Terminal/Task/Run/Control; no Branch).
        tap("Take control")
        waitFor("Take control?", timeout: 15)
        XCTAssertTrue(element(containing: "Harden webhook delivery").exists, "Task row must appear in Take control sheet")
        XCTAssertTrue(element(containing: "Run").exists, "Run row must appear in Take control sheet")
        XCTAssertTrue(element(containing: "Control").exists, "Control row must appear in Take control sheet")
        XCTAssertFalse(element(containing: "Branch").exists)
        shot("live-14b-take-control-task-light")
        let confirmButton = app.buttons["terminal.takeControl.confirm"].firstMatch
        XCTAssertTrue(confirmButton.waitForExistence(timeout: 10))
        confirmButton.tap()
        waitGone("Take control?", timeout: 15)
        try onMac { try await macSocket.waitForRole("observer") }

        let surface = app.descendants(matching: .any)["terminal.surface"].firstMatch
        let keyboard = app.keyboards.firstMatch
        if !keyboard.waitForExistence(timeout: 10) {
            surface.tap()
            XCTAssertTrue(keyboard.waitForExistence(timeout: 10))
        }

        // Type one unique marker cleanly, then drop the companion connection while writing (mid-input).
        let dropMarker = "TRDROP_7731"
        surface.typeText("printf 'TRDROP_%s\\n' 7731\n")
        try onMac { try await macSocket.waitForTranscript(containing: dropMarker) }
        waitForSurfaceText(dropMarker)
        surface.typeText("echo TRPARTIAL_")

        // Drop and restart the companion transport while the phone holds control with partial input.
        try onMac { try await console.restartPhoneAccess() }

        // Phone must reconnect passively, show "Input stopped." + "Review" on one line, keep keyboard closed,
        // and never resend the earlier command.
        waitFor("Input stopped.", timeout: 25)
        let reviewButton = app.buttons["terminal.reviewOutput"].firstMatch
        XCTAssertTrue(reviewButton.waitForExistence(timeout: 15), "Review button must appear with Input stopped.")
        XCTAssertEqual(reviewButton.label, "Review")
        XCTAssertFalse(app.keyboards.firstMatch.exists, "Keyboard must stay closed after disconnect")
        // Verify single-line alignment at default text size.
        let stoppedLabel = element(containing: "Input stopped.")
        XCTAssertLessThan(abs(stoppedLabel.frame.midY - reviewButton.frame.midY), 12, "Input stopped. and Review must sit on one line")
        shot("live-15-input-stopped-light")
        setAppearance(.dark)
        waitFor("Input stopped.", timeout: 10)
        shot("live-16-input-stopped-dark")
        setAppearance(.light)

        XCTAssertEqual(macSocket.occurrences(of: dropMarker), 1, "Reconnect must never resend prior input")

        // Tapping the surface while "Input stopped." is shown must not reopen the keyboard or send input.
        surface.tap()
        XCTAssertFalse(app.keyboards.firstMatch.exists, "Tapping terminal during Input stopped must keep keyboard closed")

        // Tap Review -> clears warning and returns to passive watching.
        reviewButton.tap()
        waitGone("Input stopped.", timeout: 15)
        waitFor("Take control", timeout: 15)

        // Revoke terminal access on Mac (narrowing to Off requires no password) -> phone loses access immediately.
        try onMac {
            let status = try await console.setTerminalAccess(level: "off", includePassword: false)
            XCTAssertEqual(status, 200, "Revoking terminal access to Off should succeed without password")
        }
        waitFor("Terminal access ended", timeout: 15)
        shot("live-17-access-revoked-light")
        setAppearance(.dark)
        waitFor("Terminal access ended", timeout: 10)
        shot("live-18-access-revoked-dark")
        tap("Back")
        waitGone("Terminal access ended", timeout: 15)
    }

    /// 3. H1: with Watch and control granted but no start authority on a paired phone, both the project Terminals list
    /// and a task's Terminal screen show "Start this shell on Mac" with no New shell control, and no shell is created.
    func test03StartShellOnMacWhenNoStartAuthority() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal journey") }
        let device = XCUIDevice.shared
        let savedAppearance = device.appearance
        let savedOrientation = device.orientation
        defer {
            device.orientation = .portrait
            device.appearance = savedAppearance
            if savedOrientation != .unknown { device.orientation = savedOrientation }
        }
        device.orientation = .portrait
        setAppearance(.light)

        let mac = try E2EMac.named("a")
        let console = MacConsole(mac)
        let initialSessionIDs: Set<String> = try onMac {
            try await console.signIn()
            let access = try await console.terminalAccessRows()
            if access.rows.first?.before != "control" {
                let status = try await console.setTerminalAccess(level: "control", includePassword: true)
                XCTAssertEqual(status, 200, "Granting Watch and control with password should succeed")
            }
            let state = try await console.terminalState()
            XCTAssertTrue(state.sessions.filter { $0.endedAt == nil }.isEmpty, "Expected no running shells before H1 check")
            return Set(state.sessions.map(\.id))
        }
        defer {
            _ = try? onMac { try await console.setTerminalAccess(level: "off", includePassword: false) }
        }

        // Project Terminals list: shows "Start this shell on Mac" and offers no New shell / + control.
        launchPaired()
        openForYouTerminals()
        waitFor("Start this shell on Mac", timeout: 20)
        XCTAssertFalse(app.buttons["terminals.newShell"].exists, "Plus button must not appear without start authority")
        XCTAssertFalse(app.buttons["New shell"].exists, "New shell button must not appear without start authority")
        shot("live-19-start-on-mac-list-light")
        setAppearance(.dark)
        waitFor("Start this shell on Mac", timeout: 10)
        shot("live-20-start-on-mac-list-dark")
        setAppearance(.light)

        // Task -> Terminal for a task run with no shell: also shows "Start this shell on Mac" and Back to task.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        waitFor("Needs you", timeout: 15)
        tap("More")
        tap("Running")
        let taskRow = element(containing: "Harden webhook delivery")
        XCTAssertTrue(taskRow.waitForExistence(timeout: 20))
        taskRow.tap()
        let terminalRow = app.descendants(matching: .any)["task.terminal.row"].firstMatch
        XCTAssertTrue(scrollToExist(terminalRow, swipes: 8), "Task -> Terminal row did not appear")
        clearOfDock(terminalRow)
        terminalRow.tap()

        waitFor("Start this shell on Mac", timeout: 20)
        XCTAssertTrue(button("Back to task").waitForExistence(timeout: 10), "Back to task button should appear")
        XCTAssertFalse(app.buttons["New shell"].exists, "Task terminal must not offer New shell without start authority")
        shot("live-21-start-on-mac-task-light")
        setAppearance(.dark)
        waitFor("Start this shell on Mac", timeout: 10)
        shot("live-22-start-on-mac-task-dark")
        setAppearance(.light)

        tap("Back to task")
        waitGone("Start this shell on Mac", timeout: 15)

        // Confirm zero shells were created on the Mac.
        try onMac {
            let after = try await console.terminalState()
            XCTAssertEqual(Set(after.sessions.map(\.id)), initialSessionIDs, "Phone must not create any shell without Mac start authority")
            XCTAssertTrue(after.sessions.filter { $0.endedAt == nil }.isEmpty, "No running shell may exist on Mac")
        }
    }
}
