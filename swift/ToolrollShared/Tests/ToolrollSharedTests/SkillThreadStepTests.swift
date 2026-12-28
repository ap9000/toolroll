import Foundation
import Testing
@testable import ToolrollShared

@Suite("Modular Skill Thread Step & Presets")
struct SkillThreadStepTests {
    @Test("All 7 standard UI primitives round-trip and unknown future primitives decode safely")
    func primitiveCodableRoundTrip() throws {
        let all: [SkillUIPrimitive] = SkillUIPrimitive.allStandard + [.unknown("future-canvas-grid")]
        let data = try JSONEncoder().encode(all)
        let decoded = try JSONDecoder().decode([SkillUIPrimitive].self, from: data)
        #expect(decoded == all)
        #expect(decoded.last?.rawValue == "future-canvas-grid")
    }

    @Test("Flagship grill-me interrogation updates live brief and locks on Approve & Continue")
    func grillMeLifecycle() throws {
        var session = SkillStepSession.grillMeExample()
        #expect(session.primitives == [.questionCard, .liveSpec])
        #expect(session.questionCard?.answeredCount == 1)
        #expect(session.status == .waiting)

        // Answer Q2 with Decide for me
        session = session.applying(.answerQuestion(
            expectedRevision: session.revision,
            questionId: "surfaces",
            choiceId: nil,
            customText: nil,
            decideForMe: true
        ))
        #expect(session.questionCard?.answeredCount == 2)
        #expect(session.liveSpec?.markdown.contains("Recommended default") == true)

        // Answer Q3 with custom reply
        session = session.applying(.answerQuestion(
            expectedRevision: session.revision,
            questionId: "guardrails",
            choiceId: nil,
            customText: "Require Touch ID on Mac and Face ID on iPhone.",
            decideForMe: false
        ))
        #expect(session.questionCard?.allAnswered == true)
        #expect(session.status == .ready)

        // Approve & Continue locks the brief
        session = session.applying(.approveSpec(expectedRevision: session.revision))
        #expect(session.liveSpec?.locked == true)
        #expect(session.liveSpec?.digest != nil)
        #expect(session.status == .handedOff)
        #expect(session.lockedOutputs?["brief"]?.contains("Require Touch ID") == true)

        // Full session round-trips through Codable
        let encoded = try JSONEncoder().encode(session)
        let decoded = try JSONDecoder().decode(SkillStepSession.self, from: encoded)
        #expect(decoded == session)
    }

    @Test("Mock A/B/C picker, Review triage, and Launch approval gate enforce transitions")
    func mockReviewLaunchTransitions() {
        let mock = SkillStepSession.mockABCExample()
            .applying(.selectOption(expectedRevision: 1, optionId: "B", lockAndContinue: true))
        #expect(mock.abPicker?.locked == true)
        #expect(mock.status == .handedOff)
        #expect(mock.lockedOutputs?["chosenOption"]?.contains("Option B") == true)

        var review = SkillStepSession.reviewAndLaunchExample()
        review = review.applying(.triageFinding(expectedRevision: review.revision, findingId: "f2", decision: .fix))
        #expect(review.diffTriage?.fixCount == 1)
        #expect(review.status == .ready)

        // Wrong digest must not approve gate
        let rejected = review.applying(.approveGate(expectedRevision: review.revision, confirmationDigest: "wrong"))
        #expect(rejected.approvalGate?.approved == false)

        // Exact digest approves gate
        let approved = review.applying(.approveGate(
            expectedRevision: review.revision,
            confirmationDigest: review.approvalGate!.digest
        ))
        #expect(approved.approvalGate?.approved == true)
        #expect(approved.status == .handedOff)
    }

    @Test("New Feature preset has 6 modular steps, live model options, and advanced field markers")
    func newFeaturePresetAndAdvancedFields() {
        let presets = WorkflowPresetSummary.builtInPresets
        #expect(presets.map(\.id) == ["new-feature", "bug-fix", "refactor"])
        #expect(presets[0].steps.map(\.title) == ["Research", "Grill Me", "Mock A / B / C", "Build", "Review", "Launch"])

        let edit = WorkflowEdit.newFeatureExample()
        #expect(edit.draft.ordered.map(\.title) == ["Research", "Grill Me", "Mock A / B / C", "Build", "Review", "Launch", "Done"])

        let skillKind = edit.kinds.first { $0.kind == "skill" }
        #expect(skillKind != nil)
        #expect(skillKind?.fields.contains { $0.path == "model" } == true)

        let requestKind = edit.kinds.first { $0.kind == "request" }
        let headersField = requestKind?.fields.first { $0.path == "request.headers" }
        #expect(headersField?.isAdvanced == true)
    }

    @Test("Preset examples load each preset individually with block metadata and plain-English skill fill-ins")
    func presetExamplesPerType() {
        let newFeature = WorkflowEdit.presetExample(for: "new-feature")
        #expect(newFeature.name == "New Feature")
        #expect(newFeature.start == "research")
        #expect(newFeature.stages.map(\.id) == ["research", "grill-me", "mock-abc", "build", "review", "launch", "done"])
        #expect(newFeature.kinds.first { $0.kind == "skill" }?.block?.name == "Run a skill")

        let bugFix = WorkflowEdit.presetExample(for: "bug-fix")
        #expect(bugFix.name == "Bug Fix")
        #expect(bugFix.start == "reproduce")
        #expect(bugFix.stages.map(\.id) == ["reproduce", "fix", "review", "launch", "done"])

        let refactor = WorkflowEdit.presetExample(for: "refactor")
        #expect(refactor.name == "Refactor")
        #expect(refactor.start == "grill-me")
        #expect(refactor.stages.map(\.id) == ["grill-me", "refactor", "review", "launch", "done"])

        let plain = newFeature.plain("Build using {{stage.grill-me.brief}} and {{stage.mock-abc.chosenOption}}", newFeature.draft)
        #expect(plain.contains("the brief from Grill Me"))
        #expect(plain.contains("the chosen option from Mock A / B / C"))
    }
}
