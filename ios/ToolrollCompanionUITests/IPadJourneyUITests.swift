import XCTest

/// The iPad layout against a seeded Mac ("a"), run on an iPad Simulator (ios/scripts/run-ui-journeys.sh <iPad udid>
/// ToolrollCompanionUITests/IPadJourneyUITests). Landscape and portrait are real rotations; Split View, Slide Over
/// and Stage Manager windows can't be made from a UI test, so the compact layout they fall back to is the iPhone's
/// (CompanionJourneyUITests runs it at compact width on an iPhone).
final class IPadJourneyUITests: JourneyCase {
    override func setUp() async throws {
        try await super.setUp()
        guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("Run on an iPad Simulator.") }
    }

    func test01PairInLandscapeWithIPadWords() throws {
        XCUIDevice.shared.orientation = .landscapeLeft
        let console = MacConsole(try E2EMac.named("a"))
        let payload = try onMac { try await console.signIn(); return try await console.startPairing() }
        launch(["--pair-payload", payload])
        waitFor("Check the code on your Mac", timeout: 30)
        let pairing = try onMac { try await console.waitingPairing() }
        let phoneCode = element(containing: "Code:")
        XCTAssertTrue(phoneCode.waitForExistence(timeout: 10))
        XCTAssertEqual(phoneCode.label.replacingOccurrences(of: "Code:", with: "").filter { $0.isLetter || $0.isNumber }.uppercased(),
                       pairing.code.replacingOccurrences(of: "-", with: "").uppercased())
        shot("ipad-01-pair-codes-landscape")
        try onMac { try await console.confirm(pairing.id) }
        waitFor("Turn on approvals", timeout: 30)
        // The device's own words: "this iPad", never "this iPhone".
        waitFor("Save a passkey on this iPad")
        XCTAssertFalse(element(containing: "this iPhone").exists)
        shot("ipad-02-turn-on-approvals-landscape")
        tap("Turn on approvals")
        waitFor("approvals on this iPad can stay unlocked", timeout: 30)
        shot("ipad-03-policy-choice-landscape")
        tap("Continue")
        waitFor("Connected", timeout: 30)
        shot("ipad-04-work-landscape")
        dump("ipad-04-work-landscape")
    }

    func test02AnswerInLandscapeThenRotate() throws {
        XCUIDevice.shared.orientation = .landscapeLeft
        launch(["-approvals.unlockOnOpen.v1", "<false/>"])
        waitFor("Connected", timeout: 30)
        element(containing: "Choose the webhook retry policy").tap()
        waitFor("How should webhook retries back off?")
        shot("ipad-05-task-beside-sidebar-landscape")
        tap("Fixed 5-minute retries")
        tap("question.submit") // "Save & next"
        // Answered, the page moves on (a refused answer keeps the question on screen).
        waitGone("How should webhook retries back off?", timeout: 20)
        XCUIDevice.shared.orientation = .portrait
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        shot("ipad-06-task-portrait")
        dump("ipad-06-task-portrait")
        XCUIDevice.shared.orientation = .landscapeRight
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        shot("ipad-07-landscape-right")
    }

    func test03LeadBesideSidebarAndSiriWithOneMac() throws {
        XCUIDevice.shared.orientation = .landscapeLeft
        // One Mac paired: an "Ask the lead" draft goes straight to its conversation (nothing to choose).
        launch(["-approvals.unlockOnOpen.v1", "<false/>", "--siri-draft", "What is blocking the billing export?"])
        let composer = app.textViews["Message"].exists ? app.textViews["Message"] : app.textFields["Message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 30))
        XCTAssertFalse(element(containing: "Which Mac is this message for?").exists)
        XCTAssertEqual(composer.value as? String, "What is blocking the billing export?")
        shot("ipad-08-lead-with-siri-draft-landscape")
        dump("ipad-08-lead")
        reveal("Approve with passkey: Approve work", timeout: 30)
        shot("ipad-09-lead-cards-landscape")
        XCUIDevice.shared.orientation = .portrait
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        shot("ipad-10-lead-portrait")
    }

    func test04SettingsSaysIPad() throws {
        launch(["-approvals.unlockOnOpen.v1", "<false/>"])
        waitFor("Connected", timeout: 30)
        tap("Settings")
        tap("Approvals & Passkey")
        waitFor("Always ask on this iPad")
        XCTAssertTrue(element(containing: "Always ask on this iPad").exists)
        XCTAssertFalse(element(containing: "this iPhone").exists)
        shot("ipad-11-settings")
    }

    func test05RoadmapBoardAndDetailInLandscape() throws {
        XCUIDevice.shared.orientation = .landscapeLeft
        launch(["-approvals.unlockOnOpen.v1", "<false/>"])
        waitFor("Connected", timeout: 30)
        let sidebarRoadmap = app.buttons["ipad.sidebar.roadmap"]
        XCTAssertTrue(sidebarRoadmap.waitForExistence(timeout: 15))
        sidebarRoadmap.tap()
        waitFor("Show elapsed timer in Deck undo bar", timeout: 25)
        shot("ipad-12-roadmap-board-landscape")

        element(containing: "Show elapsed timer in Deck undo bar").tap()
        XCTAssertTrue(app.buttons["roadmap.detail.promote"].waitForExistence(timeout: 15))
        shot("ipad-13-roadmap-inspector-landscape")

        let listToggle = app.buttons["List"].firstMatch
        if listToggle.exists {
            listToggle.tap()
            RunLoop.current.run(until: Date().addingTimeInterval(0.8))
            shot("ipad-14-roadmap-list-landscape")
        }

        XCUIDevice.shared.orientation = .portrait
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        shot("ipad-15-roadmap-portrait")
    }
}
