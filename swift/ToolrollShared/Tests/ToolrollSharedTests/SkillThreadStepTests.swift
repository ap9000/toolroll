import Foundation
import Testing
@testable import ToolrollShared

@Suite("Skill steps and workflow presets")
struct SkillThreadStepTests {
    @Test("A step reads as the server sends it: nothing chosen, and what was removed is left out")
    func serverSession() throws {
        let json = #"""
        {"session":{"version":1,"flowId":3,"cardId":9,"stageId":"mock-abc","entry":2,"revision":1,"stepTitle":"Mock A / B / C",
         "stepIndex":3,"stepCount":5,"skillName":"mock-abc","skillVersion":"builtin:0123456789abcdef","status":"waiting",
         "primitives":["ab-picker","approval-gate"],"nextStepTitle":"Build","updatedAt":"2026-12-27T10:00:00Z",
         "abPicker":{"title":"Options","prompt":"Choose","selectedOptionId":null,"locked":false,"options":[
           {"id":"A","badge":"Option A","title":"One","summary":"First","pros":[],"cons":[],"recommended":true},
           {"id":"B","badge":"Option B","title":"Two","summary":"Second","pros":[],"cons":[]}]},
         "approvalGate":{"approved":true},"model":"old"}}
        """#
        let session = try #require(try JSONDecoder().decode(SkillStepReadResponse.self, from: Data(json.utf8)).session)
        #expect(session.abPicker?.selectedOptionId == nil)
        #expect(session.primitives == [.abPicker, .unknown("approval-gate")])
        let kept = String(decoding: try JSONEncoder().encode(session), as: UTF8.self)
        #expect(!kept.contains("approvalGate") && !kept.contains("model"))
        #expect(try JSONDecoder().decode(SkillStepReadResponse.self, from: Data(#"{"session":null}"#.utf8)).session == nil)
    }

    @Test("Each action is sent in the server's words", arguments: [
        (SkillStepAction.answerQuestion(expectedRevision: 2, questionId: "q1", choiceId: "c1", customText: nil, decideForMe: false),
         #"{"action":"answer-question","choiceId":"c1","expectedRevision":2,"questionId":"q1"}"#),
        (.approveSpec(expectedRevision: 3), #"{"action":"approve-spec","expectedRevision":3}"#),
        (.selectOption(expectedRevision: 1, optionId: "B", lockAndContinue: true),
         #"{"action":"select-option","expectedRevision":1,"lockAndContinue":true,"optionId":"B"}"#),
    ])
    func actions(action: SkillStepAction, sent: String) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        #expect(String(decoding: try encoder.encode(action), as: UTF8.self) == sent)
    }

    @Test("The brief can be approved only once every question is answered")
    func approveAfterAnswers() async {
        let demo = DemoSkillSteps()
        for id in ["q2", "q3"] {
            let session = await demo.session
            #expect(!session.canApproveBrief)
            _ = await demo.act(.answerQuestion(expectedRevision: session.revision, questionId: id, choiceId: nil, customText: nil, decideForMe: true))
        }
        #expect(await demo.session.canApproveBrief)
        let done = await demo.act(.approveSpec(expectedRevision: 4))
        #expect(done.session.status == .handedOff && !done.session.canApproveBrief)
        #expect(await demo.session.abPicker?.selectedOptionId == nil)
    }

    @Test("A preset says which saved workflow it uses, or that there is none")
    func presetWorkflow() throws {
        func workflow(_ value: String) throws -> String? {
            let json = #"{"id":"bug-fix","templateId":"t-bug-fix","name":"Bug Fix","tagline":"","about":"","symbol":"ladybug","steps":[]\#(value)}"#
            return try JSONDecoder().decode(WorkflowPresetSummary.self, from: Data(json.utf8)).workflow
        }
        #expect(try workflow(#","workflow":"12""#) == "12")
        #expect(try workflow(#","workflow":null"#) == nil)
        #expect(try workflow("") == nil)
    }

    @Test("The demo opens each preset with its own steps")
    func presetExamples() throws {
        for preset in WorkflowPresetSummary.builtInPresets {
            let edit = try WorkflowEdit.example(preset.templateId)
            #expect(edit.name == preset.name)
            #expect(edit.draft.ordered.map(\.title) == preset.steps.map(\.title) + ["Done"])
        }
        let edit = try WorkflowEdit.example("t-new-feature")
        let plain = edit.plain("Build using {{stage.grill-me.brief}} and {{stage.mock-abc.chosenOption}}", edit.draft)
        #expect(plain.contains("the brief from Grill Me") && plain.contains("the chosen option from Mock A / B / C"))
    }
}
