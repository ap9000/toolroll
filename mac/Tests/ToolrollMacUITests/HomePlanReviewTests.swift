import Testing
import ToolrollCore
@testable import ToolrollApp

@Test("Needs you keeps the reviewed plan until its own approval can start")
func homePlanReview() throws {
    let terms = [ApprovalTerm(label: "Goal", words: "Check the daily balance.")]
    func plan(_ problem: String? = nil) -> ApprovalCard {
        ApprovalCard(task: "balance", digest: "daily", nonce: "once", terms: terms, problem: problem)
    }
    let setup = plan("Set a password to approve this.")
    var review = HomePlanReview(card: setup)
    #expect(review.needsSetup)
    let refusal = review.begin(setup, current: true, busy: false)
    #expect(refusal == setup.problem)
    #expect(review.card == setup)

    let ready = plan("Enter your password to approve.")
    review.card = ready
    #expect(!review.needsSetup)
    for (card, current, busy) in [(ready, true, true), (ready, false, false), (plan(), true, false)] {
        let error = review.begin(card, current: current, busy: busy)
        let message = try #require(error)
        #expect(!message.isEmpty && message != "Cancelled.")
        #expect(review.card == ready)
    }
    let accepted = review.begin(ready, current: true, busy: false)
    #expect(accepted == nil)
    #expect(review.card == nil)
    let duplicate = review.begin(ready, current: true, busy: false)
    #expect(duplicate != nil)
    review.card = ApprovalCard(task: ready.task, digest: "weekly", nonce: "again",
                               terms: [.init(label: "Goal", words: "Check the weekly balance.")])
    #expect(review.replaced && review.changed == ["goal"])
    #expect(review.begin(ready, current: true, busy: false) != nil)
    #expect(review.card?.digest == "weekly")
}
