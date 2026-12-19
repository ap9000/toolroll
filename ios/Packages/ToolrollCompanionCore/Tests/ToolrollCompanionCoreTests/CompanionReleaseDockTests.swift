import Foundation
import Testing
@testable import ToolrollCompanionCore

private func card(refusal: String? = nil, approved: ReleaseCard.Approved? = nil) -> ReleaseCard {
    ReleaseCard(taskId: "release-1.2.3", version: "1.2.3", pr: 7, branch: "release-1.2.3", commit: String(repeating: "a", count: 40),
                ci: .init(words: "GitHub CI passed.", state: "passed"), changes: .init(heading: "What changed", commits: nil), consequence: [],
                stopped: nil, refusal: refusal, approved: approved, digest: String(repeating: "b", count: 64))
}

private func dock(_ card: ReleaseCard?, features: [String]? = [ReleaseApprovalCopy.feature], offline: Bool = false, needsPasskey: Bool = false,
                  failure: String? = nil) -> ReleaseDock {
    .from(card: card, features: features, offline: offline, needsPasskey: needsPasskey, failure: failure)
}

@Test("A release that can be approved offers Approve")
func releaseDockApproves() {
    #expect(dock(card()) == .approve(card()))
}

@Test("A release that failed to load offers Try again, and Approve once it loads")
func releaseDockTriesAgain() {
    #expect(dock(nil, failure: ReleaseApprovalCopy.loadFailed) == .tryAgain(ReleaseApprovalCopy.loadFailed))
    #expect(dock(card(), failure: ReleaseApprovalCopy.loadFailed) == .approve(card()))
}

@Test("Before the Mac says what it serves the release is loading, never refused")
func releaseDockWaitsForTheMac() {
    #expect(dock(nil, features: nil) == .loading)
    #expect(dock(card(), features: nil) == .loading)
    #expect(dock(nil) == .loading)
}

@Test("Only a Mac that answered without release.v1 asks for an update")
func releaseDockAsksForAnUpdate() {
    #expect(dock(nil, features: ["chat.v1"]) == .updateMac)
    #expect(dock(nil, features: [], offline: true) == .paused)
}

@Test("No passkey opens setup; a settled release offers nothing")
func releaseDockSetupAndSettled() {
    #expect(dock(card(), needsPasskey: true) == .setUpPasskey)
    #expect(dock(card(refusal: "GitHub CI failed.")) == .settled)
    #expect(dock(card(approved: .init(by: "alex", at: "2026-12-18T00:00:00Z")), offline: true) == .settled)
}

@Test("A failed read says so in plain words, and never sends the person to the Mac to approve")
func releaseReadFailureWords() {
    let dropped = ApprovalCopy.readFailure(CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "deadline"))
    #expect(dropped == ReleaseApprovalCopy.loadFailed)
    #expect(ApprovalCopy.readFailure(CompanionRPCError(code: ApprovalCopy.notFound, message: "")).contains("isn't on your Mac anymore"))
    for words in [dropped, ReleaseApprovalCopy.updateMac] { #expect(!words.localizedCaseInsensitiveContains("approve this release on your mac")) }
}
