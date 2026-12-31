import XCTest
@testable import ToolrollSharedUI

final class ReviewRecommendationTests: XCTestCase {
    func testBlockedRequirementsRecommendsRequestChangesAndExtractsTags() {
        let blockers = [
            "2 requirements aren't met yet (visual-polish, gemini-art). Send it back, or accept the result with a reason."
        ]
        let rec = DecisionRecommendation.forResultReview(
            blockers: blockers,
            risks: ["Browser review still needed."],
            diffFileCount: 12
        )

        XCTAssertEqual(rec.statusTitle, "Needs changes")
        XCTAssertEqual(rec.action, .requestChanges)
        XCTAssertEqual(rec.headline, "Recommended: Request changes")
        XCTAssertEqual(rec.tone, .warning)
        XCTAssertEqual(rec.unmetTags, ["visual-polish", "gemini-art"])
        XCTAssertTrue(rec.rationale.contains("2 requirements"))
    }

    func testCleanResultRecommendsAcceptWithFileCount() {
        let rec = DecisionRecommendation.forResultReview(
            blockers: [],
            diffFileCount: 4
        )

        XCTAssertEqual(rec.statusTitle, "Ready to accept")
        XCTAssertEqual(rec.action, .accept)
        XCTAssertEqual(rec.headline, "Recommended: Accept")
        XCTAssertEqual(rec.tone, .positive)
        XCTAssertTrue(rec.rationale.contains("4 files"))
    }

    func testCaveatsSurfaceTopRiskBeforeAccept() {
        let rec = DecisionRecommendation.forResultReview(
            blockers: [],
            risks: ["Visual layout still requires browser review."],
            notDone: ["Before/after screenshots missing."],
            mergeLabel: "Merge PR"
        )

        XCTAssertEqual(rec.statusTitle, "Review caveats")
        XCTAssertEqual(rec.action, .merge)
        XCTAssertEqual(rec.headline, "Recommended: Check caveats, then Merge PR")
        XCTAssertEqual(rec.tone, .caution)
        XCTAssertTrue(rec.rationale.contains("2 caveats"))
        XCTAssertTrue(rec.rationale.contains("Visual layout"))
    }

    func testDeduplicatedCheckLabelSuppressesBlockerDuplicate() {
        let blocker = "2 requirements aren't met yet (visual-polish, gemini-art). Send it back, or accept the result with a reason."
        XCTAssertNil(DecisionRecommendation.deduplicatedCheckLabel(blocker, blockers: [blocker]))
        XCTAssertEqual(
            DecisionRecommendation.deduplicatedCheckLabel("Checks passed", blockers: [blocker]),
            "Checks passed"
        )
    }

    func testPlanApprovalRecommendationSurfacesWarnings() {
        let clean = DecisionRecommendation.forPlanApproval(warnings: [], checkCount: 3)
        XCTAssertEqual(clean.action, .approve)
        XCTAssertEqual(clean.tone, .positive)

        let warned = DecisionRecommendation.forPlanApproval(
            warnings: ["Requests network access to api.example.com", "Modifies CI workflow"],
            checkCount: 2
        )
        XCTAssertEqual(warned.action, .reviewWarnings)
        XCTAssertEqual(warned.tone, .warning)
        XCTAssertTrue(warned.rationale.contains("api.example.com"))
        XCTAssertTrue(warned.rationale.contains("+1 more"))
    }

    func testFailureRecommendationSwitchesToInspectLiveOnRepeats() {
        let first = DecisionRecommendation.forFailure(failedInARow: 1, canRetry: true)
        XCTAssertEqual(first.action, .retry)
        XCTAssertEqual(first.headline, "Recommended: Retry")

        let repeated = DecisionRecommendation.forFailure(failedInARow: 3, canRetry: true)
        XCTAssertEqual(repeated.action, .inspectLive)
        XCTAssertEqual(repeated.headline, "Recommended: Open Live output")
    }

    func testAuthAndBrowserSandboxBlockerRecommendsUnblockingBeforeRetry() {
        let blockers = [
            "2 requirements aren't met yet (visual-polish, gemini-art). Send it back, or accept the result with a reason."
        ]
        let notDone = [
            "Before/after screenshots at requested sizes: Vite listen EPERM and Chrome socket-directory startup failure.",
            "Original Gemini artwork: CLI 0.72.0 requested authentication and no API key variables were present."
        ]
        let rec = DecisionRecommendation.forResultReview(
            blockers: blockers,
            notDone: notDone,
            summary: "Browser socket restrictions blocked screenshots; Gemini prompted for authentication."
        )
        XCTAssertEqual(rec.statusTitle, "Blocked — needs setup")
        XCTAssertEqual(rec.unblockKind, .both)
        XCTAssertEqual(rec.action, .unblockAgents)
        XCTAssertEqual(rec.unmetTags, ["visual-polish", "gemini-art"])
        XCTAssertTrue(rec.rationale.contains("same wall"))
    }
}
