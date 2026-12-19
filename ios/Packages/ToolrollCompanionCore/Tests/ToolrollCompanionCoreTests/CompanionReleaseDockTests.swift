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

@Test("A refused card whose newer read failed offers Try again; offline it keeps its reason")
func releaseDockRefusedThenFailed() {
    let refused = card(refusal: "GitHub CI failed.")
    #expect(dock(refused, failure: ReleaseApprovalCopy.loadFailed) == .tryAgain(ReleaseApprovalCopy.loadFailed))
    #expect(dock(refused, offline: true, failure: ReleaseApprovalCopy.loadFailed) == .settled)
}

@Test("A slow older read never replaces a newer one, and a failed read keeps the last card")
func releaseReadsKeepTheNewest() {
    var releases = ReleaseCards()
    let older = releases.begin("r"), newer = releases.begin("r")
    releases.finish("r", read: newer, card: card())
    releases.finish("r", read: older, card: card(refusal: "GitHub CI failed."))
    releases.fail("r", read: older, message: "late")
    #expect(releases.cards["r"]?.canApprove == true)
    #expect(releases.failures["r"] == nil)
    let last = releases.begin("r")
    releases.fail("r", read: last, message: ReleaseApprovalCopy.loadFailed)
    #expect(releases.cards["r"]?.canApprove == true)
    #expect(releases.failures["r"] == ReleaseApprovalCopy.loadFailed)
}

@Test("A release in a project that protects all its work still opens the release card")
func protectedReleaseIsARelease() throws {
    let plan = try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.decideTask)
    #expect(plan.waitingTerms != nil)
    #expect(!plan.approvesRelease)
    let both = StepCards(task: plan.task, chain: plan.chain, cards: plan.cards, passkey: StepPasskeyHints(protectedWork: true, release: true))
    #expect(both.approvesRelease)
    #expect(!both.planApproved)
}
