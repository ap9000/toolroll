import XCTest
@testable import ToolrollShared

final class WorkflowProposalTests: XCTestCase {
    private let source = """
    {"preset":"bug-fix","caps":{"steps":4,"parallel":2,"items":4,"rounds":2,"runs":6,"spendMicrousd":9000000,"minutes":45},
    "steps":[{"id":"check","kind":"parallel","title":"Check both paths","jobs":[
    {"kind":"report","agent":"claude","model":"Sonnet","prompt":"Check uploads."},
    {"kind":"task","agent":"codex","model":"small","prompt":"Check retries."}]}]}
    """

    func testSetupPrecedenceLabelsAndUnpricedSteps() throws {
        XCTAssertEqual(SendSetup.allCases.map(\.setup), [
            .init(), .init(planning: "preset", communication: "crew"),
            .init(planning: "dynamic", communication: "isolated"), .init(planning: "dynamic", communication: "crew")
        ])
        let draft = LeadWorkflowDraft(setupFrom: "Verify retries", signals: ["shared-files", "list"],
            kind: "replan", replaces: 24, preset: "bug-fix", planning: "dynamic", communication: "crew",
            planningBy: "workflow", communicationBy: "person", reason: "Both steps use the uploader.",
            costRange: .init(minMicrousd: 0, maxMicrousd: 9_000_000),
            steps: [.init(id: "check", title: "Check both paths", kind: "parallel", uncappedAgents: ["codex"])])
        XCTAssertEqual(draft.setupLine, "Crew chat, your choice · From Verify retries")
        func line(_ planning: String, _ planningBy: String, _ communication: String, _ communicationBy: String) -> String {
            LeadWorkflowDraft(kind: "draft", preset: "bug-fix", planning: planning, communication: communication, planningBy: planningBy,
                              communicationBy: communicationBy, reason: "Fits.", costRange: .init(minMicrousd: 0, maxMicrousd: 1)).setupLine
        }
        XCTAssertEqual(line("dynamic", "lead", "crew", "lead"), "Crew chat")
        XCTAssertEqual(line("preset", "lead", "isolated", "lead"), "Separate work · Preset")
        XCTAssertEqual(line("dynamic", "person", "crew", "person"), "Drafted workflow and crew chat, your choice")
        XCTAssertEqual(line("dynamic", "person", "isolated", "lead"), "Separate work · Drafted workflow, your choice")
        XCTAssertEqual(line("dynamic", "lead", "crew", "project"), "Crew chat, project default")
        XCTAssertEqual(draft.evidence.count, 2)
        XCTAssertTrue(draft.price(cap: 9_000_000) == ("Cost unknown", false, "Stops at $9.00"))
        XCTAssertEqual(LeadWorkflowDraft.dollars(nil), "Cost unknown")
        let capped = LeadWorkflowDraft(kind: "draft", preset: "bug-fix", planning: "dynamic", communication: "isolated",
            planningBy: "lead", communicationBy: "lead", reason: "Fits.", costRange: .init(minMicrousd: 0, maxMicrousd: 9_000_000))
        // The server sends no estimate of its own, only the limit, so the cost is unknown and says where it stops.
        XCTAssertTrue(capped.price(cap: nil) == ("Cost unknown", false, "Stops at $9.00"))
        let demo = DemoProposal()
        XCTAssertTrue(demo.summary.price(cap: 10_000_000) == ("$3.00–$7.50", true, "Stops at $10.00"))
        XCTAssertTrue(DemoProposal(state: "chat").summary.price(cap: 10_000_000) == ("$0.40", true, nil))
        let replan = DemoProposal(state: "replan").summary
        XCTAssertEqual(replan.steps.map(\.change), ["new", "changed", nil])
        XCTAssertEqual(replan.removed, ["Plan the sync"])
        XCTAssertEqual(SendSetup.allCases.map(\.setup.receipt), [nil, "Crew chat · Your choice", "Drafted workflow · Your choice",
                                                                 "Drafted workflow · Crew chat · Your choice"])
        XCTAssertEqual(JobSetup(planning: "preset").receipt, "Preset · Your choice")
        XCTAssertEqual(ChosenSetup(planning: "dynamic", communication: "auto", by: "sam", you: false).receipt, "Drafted workflow · Chosen by sam")
        XCTAssertNil(ChosenSetup(planning: "auto", communication: "auto", by: "sam", you: true).receipt)
        let legacy = try JSONDecoder().decode(WorkflowInput.self, from: Data(#"{"proposal":3}"#.utf8))
        XCTAssertNil(legacy.replace)
        XCTAssertNil(legacy.cursor)
    }

    @MainActor func testReviewPagesAndEditStayBoundToOneDraft() async throws {
        let summary = LeadWorkflowDraft(kind: "draft", preset: "bug-fix", planning: "dynamic", communication: "isolated",
            planningBy: "lead", communicationBy: "lead", reason: "Check both paths.", costRange: .init(minMicrousd: 0, maxMicrousd: 9_000_000))
        let input = WorkflowInput(proposal: 17)
        func page(_ n: Int, digest: String = "same") -> WorkflowReview {
            WorkflowReview(stamp: "version", source: n == 0 ? String(source.prefix(72)) : String(source.dropFirst(72)),
                next: n == 0 ? .init(page: 1, key: "key") : nil, workflowDraft: n == 0 ? summary : nil,
                rows: [], title: "Uploads", project: "Shop", button: "Approve", digest: digest,
                nonce: n == 0 ? "" : "last", lines: ["Part \(n)"])
        }
        let read = try await ProposalReview.load(input) { request in
            XCTAssertEqual(request.proposal, 17)
            if let cursor = request.cursor { XCTAssertEqual(cursor.key, "key") }
            return page(request.cursor?.page ?? 0)
        }
        XCTAssertEqual(read.terms, ["Part 0", "Part 1"])
        XCTAssertEqual(read.review.nonce, "last")
        var revised = read.drawing
        XCTAssertEqual(revised.steps[0].agents, ["Claude · Sonnet", "Codex · small"])
        revised.steps[0].setPrompt("Retry once.", index: 1)
        revised.steps[0].share(true)
        let edit = WorkflowInput(proposal: 17, stamp: read.stamp, replace: revised)
        XCTAssertEqual(edit.replace?.steps[0].prompts, ["Check uploads.", "Retry once."])
        XCTAssertEqual(edit.replace?.caps, read.drawing.caps)
        XCTAssertEqual(edit.stamp, "version")
        XCTAssertNil(edit.cursor)
        XCTAssertEqual(try JSONDecoder().decode(WorkflowInput.self, from: JSONEncoder().encode(edit)), edit)
        do {
            _ = try await ProposalReview.load(input) { $0.cursor == nil ? page(0) : page(1, digest: "changed") }
            XCTFail("Mixed versions must not supply an approval.")
        } catch ProposalProblem.changed {}
        do {
            _ = try await ProposalReview.load(input) { _ in page(0) }
            XCTFail("A repeated cursor must stop the review.")
        } catch ProposalProblem.unavailable {}
    }
}
