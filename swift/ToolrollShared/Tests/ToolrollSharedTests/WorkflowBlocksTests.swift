import Foundation
import Testing
@testable import ToolrollShared

struct WorkflowBlocksTests {
    private func engine(_ change: (inout WorkflowValue) -> Void = { _ in }) throws -> WorkflowEdit {
        var reply = try JSONDecoder().decode(WorkflowValue.self, from: engineFixture("../workflow-edit"))
        change(&reply)
        return try JSONDecoder().decode(WorkflowEdit.self, from: JSONEncoder().encode(reply))
    }

    private func draft(_ steps: String) throws -> WorkflowEdit.Draft {
        try JSONDecoder().decode(WorkflowEdit.Draft.self, from: Data(#"{"name":"Returns","owner":"sam","start":"a","stages":[\#(steps)]}"#.utf8))
    }

    /// Stars round what can be changed, as the drawings do.
    private func starred(_ sentence: WorkflowSentence) -> String {
        sentence.parts.map { $0.path == nil ? $0.text : "*" + $0.text + "*" }.joined()
    }

    @Test func eachBlockIsOnePlainSentence() throws {
        let edit = try engine()
        let earlier = #"{"id":"look","title":"Triage","kind":"report","instructions":"x"}"#
        let cases: [(String, String, String?, String?)] = [
            (#""kind":"report","title":"First look","instructions":"Investigate this request in the repository and write a short triage: what, where.""#,
             "Investigate *this request in the repository and write a short triage*", "First look", "Report"),
            (#""kind":"task","title":"Build","instructions":"{{card.title}}\n\nNotes:\n{{stage.look}}""#, "Build *the request*", nil, "Result"),
            (#""kind":"task","title":"Fix it","instructions":"""#, "Build *something*", "Fix it", "Result"),
            (#""kind":"draft","title":"Write something","instructions":"Sum up {{stage.look}} for the team.""#, "Sum *up the report from Triage for the team*", nil, "Draft"),
            (#""kind":"approval","title":"Go ahead?","approver":null,"toOwner":true"#, "Ask *the owner*: *Go ahead?*", nil, "Approval"),
            (#""kind":"approval","title":"Ask someone","approver":null"#, "Ask *anyone who can approve* to approve", nil, "Approval"),
            (#""kind":"choose","title":"Person chooses","options":[{"label":"Refund","to":"end"},{"label":"Ask","to":"end"}]"#, "Ask the owner to choose *Refund or Ask*", nil, "Answer"),
            (#""kind":"sort","title":"Sort","sort":{"question":"Is it damaged?","answers":[]}"#, "Decide: *Is it damaged?*", nil, "Answer"),
            (#""kind":"wait","title":"Wait","wait":{"for":"reply","minutes":4320}"#, "Wait up to *3 days* for *a reply*", nil, "Reply"),
            (#""kind":"wait","title":"Wait","wait":{"for":"time","minutes":90}"#, "Wait *90 minutes*", nil, "Request"),
            (#""kind":"wait","title":"Night","wait":{"for":"hours","minutes":0,"from":"22:00","to":"06:00"}"#, "Wait until it’s between *22:00* and *6:00*", "Night", "Request"),
            (#""kind":"notify","title":"Tell the team","message":"Shipped: {{card.title}}""#, "Post “*Shipped: the request*” to the project’s chat", "Tell the team", "Message"),
            (#""kind":"email","title":"Send email","email":{"to":"{{card.email}}","subject":"Re: {{card.title}}","body":"Hi"}"#,
             "Email *the address in the request*: “*Re: the request*”", nil, "Email"),
            (#""kind":"request","title":"Web request","request":{"method":"POST","url":"https://api.example.com/v1/orders?id={{card.title}}","headers":{},"body":"{}"}"#,
             "Send the details to *api.example.com*", nil, "Answer"),
            (#""kind":"request","title":"Web request","request":{"method":"GET","url":"https://"}"#, "Get what’s at *a web address*", nil, "Answer"),
            (#""kind":"tool","title":"Use a tool","tool":{"server":"Notion","name":"create_page","args":"{}"}"#, "Use *Notion* to *create page*", nil, "Answer"),
            (#""kind":"check","title":"Run a script","script":"check-stock""#, "Run the *check stock* script", nil, "Result"),
            (#""kind":"update","title":"Reply","message":"Done: {{card.title}}","close":false"#, "Reply where it came from: “*Done: the request*” and *leave it open*", nil, "Reply"),
            (#""kind":"pull-request","title":"Pull request","merge":"squash""#, "Open a pull request and *merge it* when its checks pass", nil, "Pull request"),
            (#""kind":"done","title":"Done""#, "Finish", nil, nil),
        ]
        for (step, said, name, gives) in cases {
            let flow = try draft(#"{"id":"a",\#(step)},\#(earlier)"#)
            let sentence = edit.sentence(of: flow.stages[0], in: flow)
            #expect(starred(sentence) == said)
            #expect(sentence.name == name, "\(said)")
            #expect(sentence.gives == gives, "\(said)")
        }
    }

    @Test func everyKindReadsPlainlyAndSoDoesOneItDoesNotKnow() throws {
        let edit = try engine { reply in
            reply["kinds"] = .array(reply["kinds"]!.list + [try! JSONDecoder().decode(WorkflowValue.self, from: Data(#"""
            {"kind":"orbit","label":"Send to orbit","about":"Leaves for good.","symbol":"no.such.symbol","group":"agents","defaults":{"orbit":{"speed":"fast"}},
             "fields":[{"path":"orbit.speed","label":"Speed","input":"text"},{"path":"next","label":"Then","input":"step"}]}
            """#.utf8))])
        }
        let groups = Set(try #require(edit.blockGroups).map(\.id))
        for kind in edit.kinds {
            var flow = edit.draft
            flow.add(kind, id: "new", after: edit.stages[0].id)
            let sentence = edit.sentence(of: try #require(flow.step("new")), in: flow)
            #expect(!sentence.text.isEmpty && !sentence.text.contains("{") && !sentence.text.contains("…"), "\(sentence.text)")
            guard let block = kind.block else {
                #expect(kind.kind == "orbit" && kind.name == "Send to orbit" && sentence.text == "Send to orbit" && sentence.gives == nil)
                #expect(kind.fields.allSatisfy { !$0.isAdvanced }, "Its settings are all in sight")
                #expect(WorkflowOutline(edit, flow).main.links.contains { $0.id == "new" && $0.spot != nil })
                continue
            }
            #expect(groups.contains(block.group) && !block.say.isEmpty)
            for text in block.say.map(\.text) + [block.named ?? ""] {
                for match in text.matches(of: /\{([a-zA-Z.]+)/) where match.1 != "title" {
                    #expect(kind.fields.contains { $0.path == match.1 && !$0.isAdvanced }, "\(kind.kind) can change \(match.1)")
                }
            }
        }
        // An agent does these. Each of the others runs the same way each time, or is left to a person or a clock.
        #expect(Set(edit.kinds.filter { $0.block?.how == "ai" }.map(\.kind)) == ["task", "report", "draft", "subagent", "sort"])
        #expect(Set(edit.kinds.filter { $0.block?.how == nil }.map(\.kind)) == ["approval", "choose", "wait", "inbox", "done", "orbit"])
        let old = try engine { reply in
            for index in reply["kinds"]!.list.indices { reply["kinds.\(index).block"] = nil }
            reply["blockGroups"] = nil
            reply["begins"] = nil
        }
        #expect(old.sentence(of: old.stages[1], in: old.draft).text == "Triage")
        #expect(old.firstBegins.map(\.say) == [old.starts])
    }

    /// Indented lines for the ways out of the block above them.
    private func read(_ outline: WorkflowOutline) -> [String] {
        func lines(_ chain: WorkflowOutline.Chain, _ indent: String) -> [String] {
            let end: String = switch chain.end {
            case .open: "+"
            case .finished: ""
            case .closed: "ends"
            case .joins(let id): "joins " + id
            case .back(let id): "back to " + id
            }
            var result = chain.label.map { [indent + $0 + ":"] } ?? []
            for link in chain.links {
                result.append(indent + link.id + link.asides.map { " (" + $0.label + ($0.back ? " back to " : " to ") + $0.target + ")" }.joined())
                for way in link.ways { result += lines(way, indent + "  ") }
            }
            return result + (end.isEmpty ? [] : [indent + end])
        }
        return ([outline.main] + outline.detours + outline.loose).flatMap { lines($0, "") }
    }

    @Test func answersBecomeChainsAndWaysBackAreSaid() throws {
        let edit = try engine()
        #expect(read(WorkflowOutline(edit, edit.draft))
            == ["inbox", "triage", "go-ahead (If sent back back to inbox)", "build", "review (If sent back back to build)", "announce", "done"])
        let flow = try draft("""
        {"id":"a","title":"Sort","kind":"sort","next":null,"onFail":"ask","sort":{"answers":[
          {"answer":"Late","to":"tell"},{"answer":"Damaged","to":"ask"},{"answer":"Other","to":""}]}},
        {"id":"tell","title":"Tell","kind":"notify","next":"done"},
        {"id":"ask","title":"OK?","kind":"approval","next":"tell","onFail":"later","limit":{"minutes":1440,"to":"nag"}},
        {"id":"later","title":"Later","kind":"inbox","next":"a"},
        {"id":"nag","title":"Nag","kind":"notify","next":null},
        {"id":"done","title":"Done","kind":"done","next":null},
        {"id":"alone","title":"Alone","kind":"notify","next":"done"}
        """)
        #expect(read(WorkflowOutline(edit, flow)) == [
            "a (If it isn't sure to ask)",
            "  Late:", "  tell", "  done",
            "  Damaged:", "  ask (After 1 day to nag)",
            "    Approved:", "    joins tell",
            "    Sent back:", "    later", "    back to a",
            "  Other:", "  +",
            "OK? · After 1 day:", "nag", "+",
            "Nothing leads here yet:", "alone", "joins done",
        ])
        let shared = try draft("""
        {"id":"a","title":"A","kind":"sort","sort":{"answers":[{"answer":"One","to":"b"},{"answer":"Two","to":"c"}]}},
        {"id":"b","title":"B","kind":"notify","next":"c"},{"id":"c","title":"C","kind":"done","next":null}
        """)
        #expect(read(WorkflowOutline(edit, shared)) == ["a", "  One:", "  b", "  joins c", "  Two:", "  c"], "Each answer's first step is under it")
        let begins = try engine { reply in
            reply["begins"] = .array([.object(["say": .string("Every weekday at 9:00"), "symbol": .string("alarm.fill"), "gives": .string("Orders")]),
                                      .object(["say": .string("When someone presses “Again”"), "symbol": .string("hand.tap.fill"), "gives": .string("Request"),
                                               "step": .string("alone"), "paused": .bool(true)])])
        }
        #expect(begins.firstBegins.map(\.words) == ["Every weekday at 9:00"])
        #expect(WorkflowOutline(begins, flow).loose.map(\.label) == ["When someone presses “Again” (paused)"])
    }

    @Test func aSummaryListsItsStepsAndSaysNothingAboutWhereTheyLead() throws {
        let edit = try engine { reply in
            for key in ["groups", "kinds", "begins"] { reply[key] = .array([]) }
            reply["stages"] = .array(reply["stages"]!.list.map { .object(["id": $0["id"]!, "kind": $0["kind"]!, "title": $0["title"]!]) })
        }
        let outline = WorkflowOutline(edit, edit.draft)
        #expect(outline.main.links.map(\.id) == edit.stages.map(\.id))
        #expect(outline.detours.isEmpty && outline.loose.isEmpty && outline.spots.isEmpty)
        #expect(edit.stages.map { edit.sentence(of: $0, in: edit.draft).text } == edit.stages.map(\.title))
    }

    @Test func aMovedBlockTakesItsNewPlaceAndNothingIsLost() throws {
        let edit = try engine()
        for step in edit.stages where edit.canMove(step) {
            for spot in WorkflowOutline(edit, edit.draft).spots {
                var flow = edit.draft
                flow.move(step.id, from: WorkflowOutline(edit, flow).place(of: step.id), to: spot)
                let after = WorkflowOutline(edit, flow), what: Comment = "\(step.id) to \(spot.label)"
                #expect(after.loose.isEmpty, what)
                #expect(Set(flow.stages.map(\.id)) == Set(edit.stages.map(\.id)), what)
                for one in flow.stages { #expect(one.next != one.id, what) }
                if spot.after == step.id { #expect(flow == edit.draft, what) }
                else { #expect(after.place(of: step.id)?.id == spot.id, what) }
            }
        }
        var flow = edit.draft
        let outline = WorkflowOutline(edit, flow)
        #expect(outline.place(moving: "inbox", by: -1) == nil && outline.place(moving: "announce", by: 1) == nil)
        flow.move("build", from: outline.place(of: "build"), to: try #require(outline.place(moving: "build", by: 1)))
        #expect(read(WorkflowOutline(edit, flow))
            == ["inbox", "triage", "go-ahead (If sent back back to inbox)", "review (If sent back to build)", "build", "announce", "done"])
        // An answer that led nowhere is filled by moving a block into it.
        flow = try draft("""
        {"id":"a","kind":"notify","title":"A","next":"b"},
        {"id":"b","kind":"choose","title":"B","next":null,"options":[{"label":"Yes","to":"end"},{"label":"No","to":"end"}]}
        """)
        let choice = WorkflowOutline(edit, flow)
        flow.move("a", from: choice.place(of: "a"), to: try #require(choice.spots.last))
        #expect(flow.start == "b" && flow.step("b")?["options.1.to"] == .string("a") && flow.step("a")?["next"] == .null)
        #expect(!edit.canMove(try #require(flow.step("b"))))
        // A loop keeps going round.
        flow = try draft(#"{"id":"a","kind":"notify","title":"A","next":"b"},{"id":"b","kind":"notify","title":"B","next":"a"}"#)
        let loop = WorkflowOutline(edit, flow)
        flow.move("a", from: loop.place(of: "a"), to: try #require(loop.spots.last))
        #expect(flow.start == "b" && flow.step("b")?.next == "a" && flow.step("a")?.next == "b")
    }
}
