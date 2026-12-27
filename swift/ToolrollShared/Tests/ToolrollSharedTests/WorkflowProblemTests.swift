import Foundation
import Testing
@testable import ToolrollShared

struct WorkflowProblemTests {
    private let edit: WorkflowEdit
    init() throws { edit = try JSONDecoder().decode(WorkflowEdit.self, from: engineFixture("../workflow-edit")) }

    private func draft(_ steps: String, start: String) throws -> WorkflowEdit.Draft {
        try JSONDecoder().decode(WorkflowEdit.Draft.self, from: Data(#"{"name":"Orders","owner":"sam","start":"\#(start)","stages":[\#(steps)]}"#.utf8))
    }

    @Test func aMoveNeverMakesAnEndlessLoop() throws {
        let flow = try draft("""
        {"id":"sort","kind":"sort","title":"Sort","sort":{"question":"?","answers":[{"answer":"Damaged","to":"tell"},{"answer":"Late","to":"sorry"}]}},
        {"id":"tell","kind":"notify","title":"Tell team","next":"end"},
        {"id":"end","kind":"done","title":"Finish"},
        {"id":"sorry","kind":"draft","title":"Write apology","next":"tell"}
        """, start: "sort")
        let outline = WorkflowOutline(edit, flow)
        #expect(outline.place(moving: "tell", by: 1)?.id != "sort/sort.answers.1.to")
        #expect(!outline.places(moving: "tell").contains { $0.id == "sort/sort.answers.1.to" })
    }

    @Test func aMoveNeverTakesASourceBelowWhatUsesIt() throws {
        let flow = try draft("""
        {"id":"write","kind":"draft","title":"Write something","next":"mail"},
        {"id":"mail","kind":"email","title":"Send an email","email":{"to":"a@b.co","subject":"Hi","body":"{{stage.write}}"},"next":null}
        """, start: "write")
        #expect(WorkflowOutline(edit, flow).place(moving: "write", by: 1) == nil)
        #expect(WorkflowOutline(edit, flow).place(moving: "mail", by: -1) == nil)
    }

    @Test func aMoveNeverMakesSendingBackTheSameAsApproving() throws {
        let flow = try draft("""
        {"id":"write","kind":"draft","title":"Draft","next":"ask"},
        {"id":"ask","kind":"approval","title":"Approve","next":"send","onFail":"write"},
        {"id":"send","kind":"notify","title":"Send","next":null}
        """, start: "write")
        #expect(!WorkflowOutline(edit, flow).places(moving: "write").contains { $0.id == "ask/next" })
    }

    @Test func onlyWhatIsFilledInReadsAsAUnit() throws {
        let flow = try draft("""
        {"id":"ask","kind":"approval","title":"Approve","next":"send"},{"id":"send","kind":"notify","title":"Send","next":null}
        """, start: "ask")
        for raw in ["{{secret.SHOP}}", "{{stage.ask}}"] { #expect(edit.pieces(of: raw, in: flow) == [.text(raw)], "\(raw)") }
        #expect(edit.plain("Key {{secret.SHOP}}", flow) == "Key {{secret.SHOP}}")
    }

    @Test func aStartIsSaidWhereItComesIn() throws {
        var reply = try JSONDecoder().decode(WorkflowValue.self, from: engineFixture("../workflow-edit"))
        reply["begins"] = .array([.object(["say": .string("When a card is added"), "symbol": .string("tray.fill"), "gives": .string("Request")]),
                                  .object(["say": .string("Every weekday"), "symbol": .string("alarm.fill"), "gives": .string("Request"), "step": .string("send")])])
        let edit = try JSONDecoder().decode(WorkflowEdit.self, from: JSONEncoder().encode(reply))
        let flow = try draft("""
        {"id":"ask","kind":"approval","title":"Approve","next":"send"},{"id":"send","kind":"notify","title":"Send","next":null}
        """, start: "ask")
        let outline = WorkflowOutline(edit, flow)
        #expect(outline.main.links.map(\.begins) == [[], ["Every weekday"]] && edit.firstBegins(in: flow).map(\.words) == ["When a card is added"])
        // It stays with its step when that becomes the first, and when nothing else leads there.
        let first = try #require(outline.moving("send", to: outline.spots[0]))
        #expect(edit.firstBegins(in: first).map(\.words) == ["When a card is added", "Every weekday"])
        #expect(WorkflowOutline(edit, first).main.links.flatMap(\.begins).isEmpty)
        var apart = flow
        apart.stages[0]["next"] = .null
        #expect(WorkflowOutline(edit, apart).loose.map(\.label) == ["Every weekday"] && WorkflowOutline(edit, apart).loose[0].links[0].begins.isEmpty)
        #expect(WorkflowOutline(edit, apart).problems.isEmpty)
    }

    @Test func aSummaryKeepsLinesApart() throws {
        let flow = try draft(#"{"id":"write","kind":"draft","title":"Write something","next":null}"#, start: "write")
        #expect(edit.plain("{{card.title}}\n\n{{stage.write}}\nWho can take these?", flow) == "the request, the draft… Who can take these?")
    }

    private func kind(_ name: String) throws -> WorkflowEdit.Kind { try #require(edit.kinds.first { $0.kind == name }) }

    @Test func whatIsWrongIsSaidOnItsOwnBlock() throws {
        let loop = try draft("""
        {"id":"sort","kind":"sort","title":"Sort","sort":{"question":"?","answers":[{"answer":"Damaged","to":"end"},{"answer":"Late","to":"tell"}]}},
        {"id":"tell","kind":"notify","title":"Tell team","message":"{{stage.sorry}}","next":"sorry"},{"id":"sorry","kind":"draft","title":"Write apology","next":"tell"},
        {"id":"end","kind":"done","title":"Finish"},{"id":"alone","kind":"notify","title":"Alone","next":null}
        """, start: "sort")
        let outline = WorkflowOutline(edit, loop)
        #expect(outline.notes == ["tell": ["This uses the draft from Write apology, which isn’t made on every way here, so it can be missing."],
                                  "sorry": ["This goes round and never reaches an end. Choose another step to go on to."]])
        #expect(outline.warning == """
        “Tell team”: This uses the draft from Write apology, which isn’t made on every way here, so it can be missing.

        “Write apology”: This goes round and never reaches an end. Choose another step to go on to.

        “Alone”: Nothing leads here yet.
        """)
        #expect(outline.loose.map(\.label) == ["Nothing leads here yet"])
        let rest = try draft("""
        {"id":"ask","kind":"approval","title":"Ask someone","message":null,"next":"tell","onFail":"tell"},
        {"id":"tell","kind":"notify","title":"Tell","message":"{{stage.ask}} {{stage.gone}} {{stage.late}}","next":"late"},{"id":"late","kind":"draft","title":"Write something","next":null}
        """, start: "ask")
        #expect(WorkflowOutline(edit, rest).notes == [
            "ask": ["This goes to “Tell” both when it is approved and when it is sent back."],
            "tell": ["This takes words from “Ask someone”, which makes none, so they will be missing.", "This takes words from a block that is gone, so they will be missing.",
                     "This uses the draft before it is made, so it will be missing."],
        ])
        #expect(WorkflowOutline(edit, edit.draft).notes.isEmpty && WorkflowOutline(edit, edit.draft).warning == nil)
    }

    @Test func anEditSaysWhatItWouldMakeWrong() throws {
        let flow = try draft("""
        {"id":"write","kind":"draft","title":"Write something","next":"ask"},
        {"id":"ask","kind":"approval","title":"Ask someone","next":"mail","onFail":"write"},
        {"id":"mail","kind":"email","title":"Send an email","email":{"to":"a@b.co","subject":"Hi","body":"{{stage.write}}"},"next":"sort"},
        {"id":"sort","kind":"sort","title":"Which kind?","sort":{"question":"?","answers":[{"answer":"One","to":"tell"},{"answer":"Two","to":"last"}]}},
        {"id":"tell","kind":"notify","title":"Tell","next":null},{"id":"last","kind":"done","title":"Finish"}
        """, start: "write")
        let outline = WorkflowOutline(edit, flow)
        func said(_ change: (inout WorkflowEdit.Draft) -> Void) -> String? {
            var new = flow
            change(&new)
            return outline.consequence(of: new)
        }
        #expect(said { $0.delete("write") } == "“Send an email” uses the draft, which will be missing.")
        #expect(said { $0.delete("sort") } == "Nothing will lead to “Tell” and “Finish”.")
        #expect(said { $0.delete("tell") } == nil && said { $0.delete("mail") } == nil)
        #expect(said { $0.stages[1]["onFail"] = .string("mail") } == "“Ask someone” will go to “Send an email” both when it is approved and when it is sent back.")
        #expect(said { $0.stages[2]["next"] = .string("ask") } == "Nothing will lead to “Which kind?”, “Tell” and “Finish”. “Write something”, “Ask someone” and “Send an email” will go round and never reach an end.")
        #expect(said { $0.start = "ask" } == "“Send an email” uses the draft, which will sometimes be missing.")
        let message = try kind("notify")
        #expect(said { $0.replace(edit.replacingKind(of: flow.stages[0], with: message)) } == "“Send an email” uses the draft, which will be missing.")
        var copy = flow
        copy.copy("sort", id: "new")
        #expect(outline.consequence(of: copy, copying: ("sort", "new")) == "Nothing will lead to “Which kind? copy”.")
        copy = flow
        copy.copy("mail", id: "new")
        #expect(outline.consequence(of: copy, copying: ("mail", "new")) == nil)
    }

    @Test func finishIsNotOfferedWhereOthersFollow() throws {
        let flow = try draft("""
        {"id":"look","kind":"report","title":"Look","next":"hold"},{"id":"hold","kind":"inbox","title":"Hold","next":null}
        """, start: "look")
        let outline = WorkflowOutline(edit, flow), finish = try kind("done")
        #expect(!outline.offers(finish, for: flow.stages[0]) && outline.offers(finish, for: flow.stages[1]))
        #expect(edit.kinds.filter { $0.kind != "done" }.allSatisfy { kind in flow.stages.allSatisfy { outline.offers(kind, for: $0) } })
    }

    @Test func aWorkflowThatIsAlreadyWrongCanStillBeEdited() throws {
        let flow = try draft("""
        {"id":"a","kind":"notify","title":"A","message":"{{stage.gone}}","next":"b"},{"id":"b","kind":"notify","title":"B","next":"c"},{"id":"c","kind":"notify","title":"C","next":"a"}
        """, start: "a")
        let outline = WorkflowOutline(edit, flow)
        #expect(outline.problems.count == 4 && outline.notes.keys.sorted() == ["a", "c"])
        let message = try kind("notify")
        #expect(!outline.places(moving: "a").isEmpty && outline.spots.allSatisfy { outline.fits(message, at: $0) })
        var new = flow
        new.delete("b")
        #expect(outline.consequence(of: new) == nil)
        new.stages[1]["next"] = .null
        #expect(outline.consequence(of: new) == nil && WorkflowOutline(edit, new).notes.keys.sorted() == ["a"])
    }

    @Test func aStepCalledEndIsNotWhereAChoiceCloses() throws {
        let flow = try draft("""
        {"id":"pick","kind":"choose","title":"Pick","options":[{"label":"Go","to":"tell"},{"label":"Ignore","to":"end"}]},
        {"id":"tell","kind":"notify","title":"Tell","next":"end"},{"id":"end","kind":"notify","title":"End","next":null}
        """, start: "pick")
        let outline = WorkflowOutline(edit, flow)
        #expect(outline.main.links[0].ways.map(\.end) == [.open, .closed] && outline.main.links[0].ways.map { $0.links.map(\.id) } == [["tell", "end"], []])
        var new = flow
        new.delete("end")
        #expect(new.step("pick")?["options.1.to"] == .string("end") && new.step("tell")?.next == nil)
    }
}
