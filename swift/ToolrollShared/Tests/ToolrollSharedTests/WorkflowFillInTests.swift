import Foundation
import Testing
@testable import ToolrollShared

struct WorkflowFillInTests {
    private let edit: WorkflowEdit
    init() throws { edit = try JSONDecoder().decode(WorkflowEdit.self, from: engineFixture("../workflow-edit")) }

    private func draft(_ steps: String, start: String = "a") throws -> WorkflowEdit.Draft {
        try JSONDecoder().decode(WorkflowEdit.Draft.self, from: Data(#"{"name":"Returns","owner":"sam","start":"\#(start)","stages":[\#(steps)]}"#.utf8))
    }

    private func flow() throws -> WorkflowEdit.Draft {
        try draft(#"""
        {"id":"a","kind":"report","title":"Look something up","next":"b"},
        {"id":"b","kind":"draft","title":"Write the reply","next":"c"},
        {"id":"c","kind":"approval","title":"Ask someone","next":"d","onFail":"b"},
        {"id":"d","kind":"notify","title":"Send a message","next":"e"},
        {"id":"e","kind":"task","title":"Build something","next":null},
        {"id":"loose","kind":"draft","title":"Alone"}
        """#)
    }

    /// Fill-ins in square brackets.
    private func shown(_ text: String, _ draft: WorkflowEdit.Draft) -> String {
        edit.pieces(of: text, in: draft).map { piece in
            switch piece {
            case .text(let text): text
            case .fillIn(let fillIn): "[" + fillIn.words + "]"
            }
        }.joined()
    }

    @Test func everyFillInReadsAsWordsAndSavesAsItWas() throws {
        let flow = try flow()
        let cases = [
            ("{{card.title}}", "[the request]"),
            ("{{ card.title }}", "[the request]"),
            ("{{\ncard.title\t}}", "[the request]"),
            ("{{card.description}}", "[the request’s details]"),
            ("{{card.email}}", "[the address in the request]"),
            ("{{card.source}}", "[where the request came from]"),
            ("{{note}}", "[the latest note]"),
            ("{{stage.b}}", "[the draft from Write the reply]"),
            ("{{stage.a}}", "[the report]"),
            ("{{stage.a.items}}", "[the findings]"),
            ("{{stage.a.report}}", "[the whole report]"),
            ("{{card.title}}\nA reply is ready.\n\n{{stage.b}}\n", "[the request]\nA reply is ready.\n\n[the draft from Write the reply]\n"),
            ("{{card.title}}{{note}}", "[the request][the latest note]"),
            ("👩‍👩‍👧 {{card.title}} 🇫🇷\r\ncafe\u{301} {{note}}\u{301}", "👩‍👩‍👧 [the request] 🇫🇷\r\ncafe\u{301} [the latest note]\u{301}"),
        ]
        for (raw, words) in cases {
            #expect(shown(raw, flow) == words)
            #expect(Array(edit.pieces(of: raw, in: flow).map(\.raw).joined().utf8) == Array(raw.utf8), "\(words)")
        }
    }

    @Test func anythingElseInBracesStaysAsItWasWritten() throws {
        let flow = try flow()
        for raw in ["{{card.titel}}", "{{Card.title}}", "{{stage.gone}}", "{{stage.a.all}}", "{{stage.b.items}}", "{{secret.shop}}", "{{secret.SHOP_KEY}}", "{{stage.c}}", "{{param.name}}",
                    "{{}}", "{{ }}", "{{card.title}", "{card.title}}", "{{card title}}", "{{\n\n", "}}{{", "{\"a\": {\"b\": {}}}", "\u{FFFC}", ""] {
            #expect(shown(raw, flow) == raw)
            #expect(Array(edit.pieces(of: raw, in: flow).map(\.raw).joined().utf8) == Array(raw.utf8))
        }
        #expect(shown("{{{card.title}}} {{card.titel}}{{note}}", flow) == "{[the request]} {{card.titel}}[the latest note]")
    }

    @Test func insertOffersWhatExistsAtThatStep() throws {
        let flow = try flow()
        let request = ["the request", "the request’s details", "the address in the request", "the latest note"]
        func offered(_ id: String) -> [String] { edit.fillIns(at: id, in: flow).map(\.words) }
        #expect(offered("a") == request)
        #expect(offered("loose") == request)
        // The nearest first. A step that hands nothing on isn't offered.
        #expect(offered("b") == request + ["the report", "the findings", "the whole report"])
        #expect(offered("e") == request + ["the draft from Write the reply", "the report", "the findings", "the whole report"])
        for id in flow.stages.map(\.id) {
            for fillIn in edit.fillIns(at: id, in: flow) { #expect(edit.pieces(of: fillIn.raw, in: flow) == [.fillIn(fillIn)]) }
        }
    }

    @Test func twoBlocksOfOneKindAreToldApart() throws {
        let flow = try draft(#"""
        {"id":"x","kind":"draft","title":"Write something","next":"end"},
        {"id":"a","kind":"draft","title":"Write something","next":"x"},
        {"id":"end","kind":"notify","title":"Send a message"}
        """#)
        #expect(shown("{{stage.a}} {{stage.x}}", flow) == "[the first draft] [the second draft]")
        #expect(edit.fillIns(at: "end", in: flow).map(\.words).suffix(2) == ["the second draft", "the first draft"])
        #expect(edit.plain("Send {{stage.x}}", flow) == "Send the second draft")
    }

    @Test func aSentenceKeepsWordsApart() throws {
        let flow = try flow()
        for (raw, said) in [
            ("{{card.title}}\nA reply is ready.", "the request… A reply is ready."),
            ("{{card.title}}\n{{note}}\nwaits for you.", "the request, the latest note, waits for you."),
            ("Two lines.\nNo mark: \n{{note}}\nand one", "Two lines. No mark: the latest note, and one"),
            ("Wrapped by\nhand", "Wrapped by hand"),
            ("{{card.title}}A reply", "the request A reply"),
            ("Re:{{card.title}}", "Re: the request"), ("See{{card.title}}{{note}}", "See the request, the latest note"),
            ("({{card.title}}), “{{note}}”", "(the request), “the latest note”"),
        ] { #expect(edit.plain(raw, flow) == said) }
        var step = flow
        step.stages[3]["message"] = .string("{{card.title}}\nA reply is ready.")
        #expect(edit.sentence(of: step.stages[3], in: step).text == "Post “the request… A reply is ready.” to the project’s chat")
    }

    @Test func typingNeverLosesALineBreak() {
        let lines = "{{card.title}}\n\nA reply is ready.\r\nThanks"
        #expect(WorkflowTyping.kept(lines + "!", was: lines, long: false) == lines + "!")
        #expect(WorkflowTyping.kept(lines, was: "", long: true) == lines)
        // A one-line setting takes a pasted text of several lines as one, with its words apart.
        #expect(WorkflowTyping.kept("Re: Order\n12\n", was: "Re: ", long: false) == "Re: Order 12")
        #expect(WorkflowTyping.kept("Sub\nject", was: "Subject", long: false) == "Subject", "Return only ends the typing")
    }
}
