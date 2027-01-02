import XCTest
import ToolrollShared
@testable import ToolrollSharedUI

final class ReviewRecommendationTests: XCTestCase {
    func testBlockedRequirementsRecommendsRequestChangesAndExtractsTags() {
        let blockers = [
            "2 requirements aren't met yet (visual-polish, gemini-art). Send it back, or accept the result with a reason."
        ]
        let rec = DecisionRecommendation.forResultReview(
            blockers: blockers,
            checkStatus: .unavailable
        )

        XCTAssertEqual(rec.statusTitle, "Needs changes")
        XCTAssertEqual(rec.action, .reviewError)
        XCTAssertEqual(rec.headline, "Recommended: Review error")
        XCTAssertEqual(rec.tone, .warning)
        XCTAssertEqual(rec.unmetTags, ["visual-polish", "gemini-art"])
        XCTAssertTrue(rec.rationale.contains("2 requirements"))
    }

    func testCheckEvidenceBeforeAccepting() {
        typealias Status = DecisionRecommendation.CheckStatus
        let evidence: [(WorkCheck?, WorkCheck?, String?, String?, String?, Status)] = [
            (nil, nil, "done", "done", "Quick checks passed", .passed),
            (.failed, .stale, "done", "done", "Checks passed", .failed),
            (nil, nil, "stuck", "stuck", nil, .failed),
            (nil, nil, "current", "live", nil, .running),
            (nil, nil, "skipped", "skipped", nil, .notRun),
            (nil, .stale, "done", "done", "Checks passed", .outOfDate),
            (.unreadable, nil, "done", "done", "Checks passed", .unavailable),
            (nil, nil, "done", "done", "No checks configured", .unavailable),
            (nil, nil, nil, nil, nil, .unavailable),
        ]
        for (row, steps, state, mark, sentence, expected) in evidence {
            let status = Status(row: row, steps: steps, state: state, mark: mark, sentence: sentence)
            XCTAssertEqual(status, expected)
            for risks in [[], ["Review the screenshot"]] {
                let rec = DecisionRecommendation.forResultReview(blockers: [], checkStatus: status, risks: risks)
                XCTAssertEqual(rec.rationale.contains("passed"), expected == .passed)
                XCTAssertEqual(rec.action == .accept, expected == .passed)
            }
        }
    }

    func testCaveatsSurfaceTopRiskBeforeAccept() {
        let rec = DecisionRecommendation.forResultReview(
            blockers: [],
            checkStatus: .passed,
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

    func testFreeTextCannotRecommendChangingPermissions() {
        let blockers = [
            "2 requirements aren't met yet (visual-polish, gemini-art). Send it back, or accept the result with a reason."
        ]
        let notDone = [
            "Before/after screenshots at requested sizes: Vite listen EPERM and Chrome socket-directory startup failure.",
            "Original Gemini artwork: CLI 0.72.0 requested authentication and no API key variables were present."
        ]
        let rec = DecisionRecommendation.forResultReview(
            blockers: blockers,
            checkStatus: .unavailable,
            notDone: notDone
        )
        XCTAssertEqual(rec.action, .reviewError)
        XCTAssertEqual(rec.actionLabel, "Review error")
        XCTAssertEqual(rec.unmetTags, ["visual-polish", "gemini-art"])
    }
}
