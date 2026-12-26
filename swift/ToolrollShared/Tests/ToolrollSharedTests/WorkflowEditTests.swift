import Foundation
import Testing
@testable import ToolrollShared

struct WorkflowEditTests {
    private func draft(_ steps: String) throws -> WorkflowEdit.Draft {
        try JSONDecoder().decode(WorkflowEdit.Draft.self, from: Data("""
        {"name":"Returns","owner":"shop","start":"a","stages":[\(steps)]}
        """.utf8))
    }

    @Test func opaqueStepsAndSelection() throws {
        let edit = try WorkflowEdit.example("returns")
        var change = try draft("""
        {"id":"a","zone":{"x":133,"color":"blue"},"email":{"to":"team","other":[null,false,9007199254740993]},
        "old":true,"future":0.125}
        """)
        let before = change.stages[0]
        let field = try JSONDecoder().decode(WorkflowEdit.Field.self, from: Data("""
        {"label":"Delivery","path":"email.to","input":"choice","when":{"path":"nested.flag","is":[true]},
         "options":[{"label":"Support","set":{"email.to":"support","old":null,"nested.flag":true}}]}
        """.utf8))
        let option = try #require(field.options?.first)
        #expect(!field.visible(in: before))
        change.stages[0].patch(option.set)
        #expect(field.visible(in: change.stages[0]))
        #expect(option.matches(change.stages[0]))
        let input = WorkflowInput(edit, draft: change)
        let data = try JSONEncoder().encode(input)
        let wire = try JSONDecoder().decode(WorkflowValue.self, from: data)
        #expect(wire["answers"] == nil && wire["proposal"] == nil)
        #expect(wire["id"] == .string(edit.id))
        #expect(wire["edit.stages.0.email.to"] == .string("support"))
        #expect(wire["edit.stages.0.old"] == nil)
        #expect(wire["edit.stages.0.nested.flag"] == .bool(true))
        #expect(wire["edit.stages.0.email.other.2"] == .number(9007199254740993))
        for key in ["zone", "email.other", "future"] {
            #expect(wire["edit.stages.0." + key] == before[key])
        }
        #expect(try JSONDecoder().decode(WorkflowInput.self, from: data) == input)
    }

    @Test func branchesAndLoopBack() throws {
        var flow = try draft("""
        {"id":"a","options":[{"label":"Yes","to":"b"},{"label":"No","to":"end"}],"next":null},
        {"id":"b","next":"c"},
        {"id":"c","next":"a","onFail":"b","limit":{"minutes":60,"to":"b"},
         "sort":{"answers":[{"to":"b"}]},"routes":[{"to":"b"}],"email":{"to":"b"}}
        """)
        #expect(flow.ordered.map(\.id) == ["a", "b", "c"])
        #expect(!flow.canMove("b", by: -1))
        #expect(!flow.canMove("b", by: 1))
        let kind = try #require(try WorkflowEdit.example("returns").kinds.first)
        flow.add(kind, id: "d", after: "a", link: "options.0.to")
        #expect(flow.step("a")?["options.0.to"] == .string("d"))
        #expect(flow.step("d")?.next == "b")
        flow.delete("d")
        flow.delete("b")
        #expect(flow.stages[0]["options.0.to"] == .string("c"))
        #expect(flow.stages[0]["options.1.to"] == .string("end"))
        for path in ["onFail", "limit.to", "sort.answers.0.to", "routes.0.to"] {
            #expect(flow.stages[1][path] == .null)
        }
        #expect(flow.stages[1]["email.to"] == .string("b"))
        #expect(flow.stages[1]["next"] == .string("a"))
    }

    @Test func straightPathAndEndpoints() throws {
        var flow = try draft(#"{"id":"a","next":"b"},{"id":"b","next":"c"},{"id":"c","next":null}"#)
        let kind = try #require(try WorkflowEdit.example("returns").kinds.first)
        flow.add(kind, id: "d", after: "a")
        #expect(flow.ordered.map(\.id) == ["a", "d", "b", "c"])
        flow.move("d", by: -1)
        #expect(flow.start == "d")
        #expect(flow.ordered.map(\.id) == ["d", "a", "b", "c"])
        flow.move("b", by: 1)
        #expect(flow.ordered.map(\.id) == ["d", "a", "c", "b"])
        #expect(flow.ordered.last?["next"] == .null)
        flow.delete("d")
        flow.delete("b")
        #expect(flow.start == "a")
        #expect(flow.ordered.map(\.id) == ["a", "c"])
        #expect(flow.ordered.last?["next"] == .null)
        flow.delete("a")
        flow.delete("c")
        #expect(flow.start.isEmpty && flow.stages.isEmpty)
        flow.add(kind, id: "e", after: nil)
        #expect(flow.start == "e")
    }

    @Test func addingAStepWhereChosen() throws {
        let edit = try WorkflowEdit.example("returns")
        var flow = edit.draft
        #expect(edit.spots(in: flow).map(\.label) == [
            "First", "After Check the receipt", "After Approve a refund? · Refund",
            "After Approve a refund? · Ask for details", "After Draft a reply", "After Tell the team", "After Request more details",
        ])
        let spot = try #require(edit.spot(after: "decision", in: flow))
        #expect(spot.after == "decision" && spot.link == "options.0.to")
        #expect(edit.spot(after: nil, in: flow)?.after == "tell")
        let kind = try #require(edit.kinds.first { $0.kind == "notify" })
        flow.add(kind, id: "label", after: spot.after, link: spot.link)
        #expect(flow.step("decision")?["options.0.to"] == .string("label"))
        #expect(flow.step("decision")?["options.1.to"] == .string("details"))
        #expect(flow.step("label")?.next == "reply")
        #expect(flow.step("label")?.title == kind.label && flow.step("label")?["message"] == kind.defaults["message"])
        let choose = try #require(edit.kinds.first { $0.kind == "choose" })
        flow.add(choose, id: "first", after: nil)
        #expect(flow.start == "first" && flow.step("first")?["options.0.to"] == .string("receipt"))
        flow.stages.append(.object(["id": .string("done"), "kind": .string("done"), "title": .string("Done")]))
        flow.stages[flow.stages.firstIndex { $0.id == "tell" }!]["next"] = .string("done")
        #expect(edit.spot(after: "done", in: flow)?.after == "tell")
    }

    @Test func choicesReadLeftOutSettingsAsOff() throws {
        let edit = try WorkflowEdit.example("returns")
        let field = try #require(edit.kinds.first { $0.kind == "approval" }?.fields.first { $0.path == "approver" })
        let options = try #require(field.options)
        func chosen(_ json: String) throws -> String? {
            let step = try JSONDecoder().decode(WorkflowValue.self, from: Data(json.utf8))
            return options.first { $0.matches(step) }?.label
        }
        #expect(try chosen(#"{"approver":null,"toOwner":true}"#) == options[0].label)
        #expect(try chosen(#"{"approver":null}"#) == options[1].label)
        #expect(try chosen(#"{"approver":"shop"}"#) == options[2].label)
        let step = try JSONDecoder().decode(WorkflowValue.self, from: Data(#"{"id":"a","kind":"task","instructions":"{{card.title}}\n\n{{note}}"}"#.utf8))
        #expect(edit.summary(of: step) == edit.kind(of: step)?.about)
        var inbox = step
        inbox["kind"] = .string("inbox")
        inbox["limit"] = .object(["minutes": .number(60), "to": .string("b")])
        let report = try #require(edit.kinds.first { $0.kind == "report" })
        let changed = edit.replacingKind(of: inbox, with: report)
        #expect(changed["limit.minutes"] == .number(60) && changed["limit.to"] == .null)
    }

    private func engineReply() throws -> WorkflowEdit {
        try JSONDecoder().decode(WorkflowEdit.self, from: engineFixture("../workflow-edit"))
    }

    @Test func engineReplyIsUnderstood() throws {
        let edit = try engineReply()
        let groups = try #require(edit.groups)
        #expect(!groups.isEmpty && !edit.stages.isEmpty && edit.readOnly == nil)
        #expect(edit.stages.allSatisfy { edit.kind(of: $0) != nil })
        let inputs: Set = ["text", "longText", "choice", "toggle", "step", "duration", "limit", "time", "percent", "list"]
        func check(_ fields: [WorkflowEdit.Field], _ blank: WorkflowValue) throws {
            for field in fields {
                #expect(inputs.contains(field.input), "\(field.label) is a \(field.input)")
                if field.input == "list" { try check(try #require(field.item), .object([:])) }
                for option in field.options ?? [] {
                    var step = blank
                    step.patch(option.set)
                    #expect(option.matches(step), "\(field.label): \(option.label)")
                }
                if let when = field.when {
                    #expect(!when.is.isEmpty)
                    for value in when.is {
                        var step = blank
                        step[when.path] = value
                        #expect(field.visible(in: step))
                    }
                    var step = blank
                    step[when.path] = .string("something else")
                    #expect(!field.visible(in: step))
                }
            }
        }
        for kind in edit.kinds {
            #expect(kind.kind == "done" ? kind.group == nil : groups.contains { $0.id == kind.group })
            var flow = edit.draft
            flow.add(kind, id: "new", after: edit.stages[0].id)
            let step = try #require(flow.step("new"))
            #expect(step.title == kind.label && step["kind"] == .string(kind.kind))
            try check(kind.fields, step)
        }
    }

    @Test func anUnknownKindOfStepIsSavedUnchanged() throws {
        var reply = try JSONDecoder().decode(WorkflowValue.self, from: engineFixture("../workflow-edit"))
        let start = try #require(reply["stages.0.id"])
        let unknown = try JSONDecoder().decode(WorkflowValue.self, from: Data(#"""
        {"id":"later","title":"From a newer engine","kind":"orbit","next":null,"x":412.5,
         "orbit":{"when":[1,null,false,{"deep":"{{card.title}}"}],"big":9007199254740993},"empty":{},"none":[]}
        """#.utf8))
        reply["stages"] = .array(reply["stages"]!.list + [unknown])
        let edit = try JSONDecoder().decode(WorkflowEdit.self, from: JSONEncoder().encode(reply))
        #expect(edit.kind(of: unknown) == nil && edit.summary(of: unknown).isEmpty)
        var draft = edit.draft
        draft.name = "Renamed"
        draft.stages[0]["title"] = .string("Changed")
        let sent = try JSONDecoder().decode(WorkflowValue.self, from: JSONEncoder().encode(WorkflowInput(edit, draft: draft)))
        #expect(sent["edit.stages"]?.list.last == unknown)
        #expect(sent["edit.stages.0.title"] == .string("Changed") && sent["edit.stages.0.id"] == start)
        #expect(sent["edit.stages"]?.list.dropFirst().dropLast() == reply["stages"]?.list.dropFirst().dropLast())
    }

    @Test func aDurationSavesWhatItShows() {
        var length = WorkflowLength(minutes: 1_440)
        #expect(length.amount == "1" && length.unit == 1_440)
        for (typed, unit) in [("60", 1_440), ("3000", 60), ("99999", 1), ("9999999999999999", 1_440), ("99999999999999999999999", 60), ("12", 60), ("", 1)] {
            length.choose(unit)
            length.enter(typed)
            #expect(length.minutes == (Int(length.amount) ?? 0) * unit, "\(typed) × \(unit)")
            #expect(length.minutes <= 43_200 && (length.minutes > 0) == !typed.isEmpty)
        }
        length = WorkflowLength(minutes: 1_440)
        length.reload(90)
        #expect(length.minutes == 90 && length.amount == "90" && length.unit == 1)
        length.enter(length.amount)
        #expect(length.minutes == 90)
        length = WorkflowLength(minutes: 50_000)
        #expect(length.minutes == 50_000 && length.amount == "50000")
    }

    @Test func removingAPairRemovesItFromWhatIsSaved() {
        var pairs = WorkflowPairs(.object(["Accept": .string("json"), "X-Shop": .string("returns")]))
        pairs.remove(0)
        #expect(pairs.value == .object(["X-Shop": .string("returns")]))
        pairs.remove(0)
        #expect(pairs.rows.isEmpty && pairs.value == .object([:]))
        pairs.add()
        #expect(pairs.rows.count == 1 && pairs.value == .object([:]))
        pairs.set("Accept", row: 0, part: 0)
        pairs.set("json", row: 0, part: 1)
        #expect(pairs.value == .object(["Accept": .string("json")]))
    }

    @Test func deletingAStepNeverLinksAStepToItselfOrToAMissingStep() throws {
        var flow = try draft("""
        {"id":"a","options":[{"label":"Yes","to":"b"},{"label":"No","to":"end"}],"next":"b","onFail":"b","limit":{"minutes":60,"to":"b"}},
        {"id":"b","next":"a"},
        {"id":"c","next":"b","routes":[{"to":"b"}]}
        """)
        flow.delete("b")
        let a = try #require(flow.step("a")), c = try #require(flow.step("c"))
        #expect(a["options.0.to"] == .string("end") && a["next"] == .null && a["onFail"] == .null && a["limit.to"] == .null)
        #expect(c["next"] == .string("a") && c["routes.0.to"] == .string("a"))
        flow = try draft(#"{"id":"a","next":"gone"},{"id":"b","next":"a","options":[{"label":"Yes","to":"a"}]}"#)
        flow.delete("a")
        #expect(flow.start == "b")
        #expect(flow.step("b")?["next"] == .null && flow.step("b")?["options.0.to"] == .string("end"))
    }
}
