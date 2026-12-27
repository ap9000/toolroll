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
            if kind.kind == "done" { flow.stages[0]["next"] = .null }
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
        #expect(Set(edit.kinds.filter { $0.block?.how == "ai" }.map(\.kind)) == ["task", "report", "draft", "subagent", "sort", "skill"])
        #expect(Set(edit.kinds.filter { $0.block?.how == nil }.map(\.kind)) == ["approval", "choose", "wait", "inbox", "done", "orbit"])
        let old = try engine { reply in
            for index in reply["kinds"]!.list.indices { reply["kinds.\(index).block"] = nil }
            reply["blockGroups"] = nil
            reply["begins"] = nil
        }
        #expect(old.sentence(of: old.stages[1], in: old.draft).text == "Triage")
        #expect(old.firstBegins(in: old.draft).map(\.say) == [old.starts])
        // One that starts further down doesn't hide how the first step starts.
        let targeted = try engine { reply in
            reply["begins"] = nil
            reply["starts"] = .string("Weekdays at 09:00, or a button")
            reply["startSteps"] = .array([.object(["step": .string("build"), "name": .string("A button")])])
        }
        #expect(targeted.firstBegins(in: targeted.draft).map(\.say) == ["Weekdays at 09:00, or a button"])
    }

    @Test func aSubagentThatDecidesUsesAI() throws {
        let edit = try engine()
        let flow = try draft("""
        {"id":"a","kind":"approval","title":"OK?","approver":null,"subagent":"nia"},{"id":"b","kind":"approval","title":"OK?","approver":null,"subagent":null},
        {"id":"c","kind":"notify","title":"Tell"},{"id":"d","kind":"draft","title":"Write"}
        """)
        #expect(flow.stages.map { edit.how($0) } == ["ai", nil, "fixed", "ai"])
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
        #expect(begins.firstBegins(in: flow).map(\.words) == ["Every weekday at 9:00"])
        #expect(WorkflowOutline(begins, flow).loose.map(\.label) == ["When someone presses “Again” (paused)"])
    }

    /// The web and the engine say it from src/workflow-chain.ts, held to the same table.
    @Test func theAppsSayWhatTheWebSays() throws {
        struct Table: Decodable {
            struct Sentence: Decodable { let step: WorkflowValue, said: String, name, gives: String? }
            struct Edit: Decodable { let remove, start: String?, set: [[WorkflowValue]]?, said: String? }
            struct Flow: Decodable {
                let name, start: String, stages: [WorkflowValue], begins: WorkflowValue?, outline: [String], notes: [String: [String]]
                let warning: String?, edits: [Edit]?, fillIns: [String: [String]]?, adds: [[WorkflowValue]]?
            }
            let sentences: [Sentence], workflows: [Flow]
        }
        let table = try JSONDecoder().decode(Table.self, from: engineFixture("../workflow-chain")), edit = try engine()
        for one in table.sentences {
            let look = WorkflowValue.object(["id": .string("look"), "title": .string("Triage"), "kind": .string("report"), "instructions": .string("x")])
            let sentence = edit.sentence(of: one.step, in: .init(name: "", owner: "", start: "a", stages: [one.step, look]))
            #expect(starred(sentence) == one.said && sentence.name == one.name && sentence.gives == one.gives, "\(one.said)")
        }
        for one in table.workflows {
            let edit = try engine { if let begins = one.begins { $0["begins"] = begins } }, what: Comment = "\(one.name)"
            let flow = WorkflowEdit.Draft(name: "", owner: "", start: one.start, stages: one.stages), outline = WorkflowOutline(edit, flow)
            #expect(read(outline) == one.outline, what)
            #expect(outline.notes == one.notes && outline.warning == one.warning, what)
            for change in one.edits ?? [] {
                var new = flow
                new.start = change.start ?? new.start
                new.stages.removeAll { $0.id == change.remove }
                for set in change.set ?? [] {
                    let index = try #require(new.stages.firstIndex { $0.id == set[0].text })
                    new.stages[index][set[1].text] = set[2]
                }
                #expect(outline.consequence(of: new) == change.said, what)
            }
            for add in one.adds ?? [] {
                let kind = try #require(edit.kinds.first { $0.kind == add[0].text }), spot = try #require(outline.spots.first { $0.after == add[1].text })
                #expect(outline.fits(kind, at: spot) == (add[2] == .bool(true)), "\(add)")
            }
            for (step, there) in one.fillIns ?? [:] { #expect(edit.fillIns(at: step, in: flow).map(\.words) == there, what) }
        }
        #expect(table.sentences.count > 20 && table.workflows.count > 12)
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
            let outline = WorkflowOutline(edit, edit.draft)
            for spot in outline.spots {
                let what: Comment = "\(step.id) to \(spot.label)"
                guard let flow = outline.moving(step.id, to: spot) else {
                    var tried = edit.draft
                    let moved = tried.move(step.id, from: outline.place(of: step.id), to: spot)
                    #expect(!moved || !tried.problems(notIn: outline).isEmpty, what)
                    continue
                }
                let after = WorkflowOutline(edit, flow)
                #expect(after.loose.isEmpty, what)
                #expect(Set(flow.stages.map(\.id)) == Set(edit.stages.map(\.id)), what)
                for one in flow.stages { #expect(one.next != one.id, what) }
                #expect(after.place(of: step.id)?.id == spot.id, what)
            }
        }
        var flow = edit.draft
        let outline = WorkflowOutline(edit, flow)
        #expect(outline.place(moving: "inbox", by: -1) == nil && outline.place(moving: "announce", by: 1) == nil)
        let below = try #require(outline.place(moving: "build", by: 1))
        flow = try #require(outline.moving("build", to: below))
        #expect(read(WorkflowOutline(edit, flow))
            == ["inbox", "triage", "go-ahead (If sent back back to inbox)", "review (If sent back to build)", "announce", "build", "done"],
                "Right under the review, sending back would lead where approving does")
        // An answer that led nowhere is filled by moving a block into it.
        flow = try draft("""
        {"id":"a","kind":"notify","title":"A","next":"b"},
        {"id":"b","kind":"choose","title":"B","next":null,"options":[{"label":"Yes","to":"end"},{"label":"No","to":"end"}]}
        """)
        let choice = WorkflowOutline(edit, flow)
        let no = try #require(choice.spots.last)
        flow = try #require(choice.moving("a", to: no))
        #expect(flow.start == "b" && flow.step("b")?["options.1.to"] == .string("a") && flow.step("a")?["next"] == .null)
        #expect(!edit.canMove(try #require(flow.step("b"))))
        // A loop keeps going round.
        flow = try draft(#"{"id":"a","kind":"notify","title":"A","next":"b"},{"id":"b","kind":"notify","title":"B","next":"a"}"#)
        let loop = WorkflowOutline(edit, flow)
        let end = try #require(loop.spots.last)
        flow = try #require(loop.moving("a", to: end))
        #expect(flow.start == "b" && flow.step("b")?.next == "a" && flow.step("a")?.next == "b")
    }

    @Test func aBlockIsNotMovedIntoAWayOnlyItLeadsTo() throws {
        let edit = try engine()
        for (kind, link) in [("approval", #""onFail":"c""#), ("task", #""onFail":"c""#), ("inbox", #""limit":{"minutes":60,"to":"c"}"#)] {
            let flow = try draft("""
            {"id":"a","kind":"\(kind)","title":"A","next":"b",\(link)},{"id":"b","kind":"notify","title":"B","next":null},
            {"id":"c","kind":"notify","title":"C","next":"d"},{"id":"d","kind":"notify","title":"D","next":null}
            """)
            let outline = WorkflowOutline(edit, flow)
            for spot in outline.spots where ["c", "d"].contains(spot.after) { #expect(outline.moving("a", to: spot) == nil, "\(kind) \(spot.label)") }
            let down = try #require(outline.place(moving: "a", by: 1))
            #expect(down.after == "b" && outline.places(moving: "a").map(\.id) == ["b/next"])
            let moved = try #require(outline.moving("a", to: down))
            #expect(moved.start == "b" && moved.step("b")?.next == "a" && moved.step("a")?.next == nil)
            #expect(WorkflowOutline(edit, moved).loose.isEmpty && WorkflowOutline(edit, moved).place(moving: "a", by: 1) == nil)
        }
        // The same block can go in once something else leads there too.
        let shared = try draft("""
        {"id":"a","kind":"task","title":"A","next":"b","onFail":"c"},{"id":"b","kind":"task","title":"B","next":null,"onFail":"c"},
        {"id":"c","kind":"notify","title":"C","next":null}
        """)
        let outline = WorkflowOutline(edit, shared)
        #expect(outline.places(moving: "a").contains { $0.after == "c" })
    }

    // Generated workflows

    private struct Dice {
        var state: UInt64
        mutating func roll(_ sides: Int) -> Int {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            return Int((state >> 33) % UInt64(sides))
        }
    }

    private func generated(_ seed: UInt64, edit: WorkflowEdit) throws -> WorkflowEdit.Draft {
        var dice = Dice(state: seed)
        let count = 2 + dice.roll(8)
        let ids = (0..<count).map { $0 == 3 && seed % 5 == 0 ? "end" : "s\($0)" }
        let kinds = ["notify", "notify", "draft", "task", "approval", "sort", "choose", "wait", "subagent", "done", "request", "check", "inbox"]
        // Mostly onward, sometimes back, sometimes nowhere.
        func lead(_ index: Int) -> String {
            switch dice.roll(6) {
            case 0: ""
            case 1: ids[dice.roll(count)]
            default: index + 1 < count ? ids[index + 1 + dice.roll(min(3, count - index - 1))] : ""
            }
        }
        let steps = ids.indices.map { index -> WorkflowValue in
            let kind = kinds[dice.roll(kinds.count)]
            var step = WorkflowValue.object(["id": .string(ids[index]), "kind": .string(kind), "title": .string("Step \(index)"), "next": .null, "onFail": .null])
            func link(_ to: String) -> WorkflowValue { to.isEmpty ? .null : .string(to) }
            if edit.kind(of: step)?.acceptsNext == true { step["next"] = link(lead(index)) }
            if ["task", "approval", "sort", "wait", "request", "check", "subagent", "notify"].contains(kind), dice.roll(2) == 0 { step["onFail"] = link(lead(index)) }
            if ["inbox", "approval", "choose"].contains(kind), dice.roll(2) == 0 { step["limit"] = .object(["minutes": .number(60), "to": link(lead(index))]) }
            if kind == "wait" { step["wait"] = .object(["for": .string(["reply", "reply", "time", "hours"][dice.roll(4)]), "minutes": .number(60)]) }
            if kind == "approval", dice.roll(3) == 0 { step["subagent"] = .string("maya") }
            func ways(_ label: String) -> WorkflowValue {
                .array((0..<2 + dice.roll(2)).map { way in
                    let to = lead(index)
                    return .object([label: .string("Way \(way)"), "to": .string(to.isEmpty && label == "label" ? "end" : to)])
                })
            }
            if kind == "sort" { step["sort"] = .object(["question": .string("Which?"), "answers": ways("answer")]) }
            if kind == "choose" { step["options"] = ways("label") }
            if ["subagent", "check"].contains(kind), dice.roll(2) == 0 { step["routes"] = ways("answer") }
            return step
        }
        return WorkflowEdit.Draft(name: "Generated", owner: "sam", start: ids[0], stages: steps)
    }

    private func links(_ flow: WorkflowEdit.Draft) -> [String: String] {
        var result = ["/start": flow.start]
        for step in flow.stages {
            for path in ["next", "onFail", "limit.to"] + step.branches.map(\.path) {
                let to = path.hasPrefix("options.") && step[path] == .string("end") ? "" : step[path]?.text ?? ""
                result[step.id + "/" + path] = flow.step(to) == nil ? "" : to
            }
        }
        return result
    }

    private func reached(_ flow: WorkflowEdit.Draft, _ roots: [String]) -> Set<String> {
        let ids = Set(flow.stages.map(\.id)), leads = Dictionary(uniqueKeysWithValues: flow.stages.map { ($0.id, Set(steps($0, ids).compactMap(\.to))) })
        var seen = Set([flow.start] + roots).intersection(ids), new = seen
        while !new.isEmpty {
            new = new.reduce(into: Set()) { $0.formUnion(leads[$1] ?? []) }.subtracting(seen)
            seen.formUnion(new)
        }
        return seen
    }

    @Test func noMoveOrAddInAnyWorkflowCutsOffAStep() throws {
        var moves = 0, refused = 0, adds = 0
        for seed in 1...150 as ClosedRange<UInt64> {
            let roots = seed % 3 == 0 ? ["s1"] : []
            let edit = try engine { reply in
                if !roots.isEmpty { reply["startSteps"] = .array([.object(["step": .string("s1"), "name": .string("A button")])]) }
            }
            let flow = try generated(seed, edit: edit), outline = WorkflowOutline(edit, flow)
            let before = reached(flow, roots), was = links(flow)
            for step in flow.stages where edit.canMove(step) {
                let allowed = Set(outline.places(moving: step.id).map(\.id))
                for spot in outline.spots {
                    let what: Comment = "seed \(seed): \(step.id) to \(spot.id)"
                    guard let moved = outline.moving(step.id, to: spot) else { refused += 1; #expect(!allowed.contains(spot.id), what); continue }
                    moves += 1
                    #expect(allowed.contains(spot.id), what)
                    #expect(reached(moved, roots).isSuperset(of: before), what)
                    #expect(moved.stages.count == flow.stages.count && Set(moved.stages.map(\.id)) == Set(flow.stages.map(\.id)), what)
                    let place = outline.place(of: step.id)
                    func key(_ spot: WorkflowEdit.Spot) -> String { spot.after.map { $0 + "/" + spot.link } ?? "/start" }
                    let about = Set([step.id + "/next", key(spot)] + (place.map { [key($0)] } ?? []))
                    let changed = Set(links(moved).filter { was[$0.key] != $0.value }.map(\.key))
                    #expect(changed.isSubset(of: about), "\(what) changed \(changed.subtracting(about))")
                }
                for offset in [-1, 1] {
                    if let spot = outline.place(moving: step.id, by: offset) { #expect(allowed.contains(spot.id), "seed \(seed): \(step.id) by \(offset)") }
                }
            }
            for kind in edit.kinds where ["notify", "sort", "choose", "subagent", "done"].contains(kind.kind) {
                for spot in outline.spots {
                    var added = flow
                    let what: Comment = "seed \(seed): \(kind.kind) at \(spot.id)"
                    added.add(kind, id: "new", after: spot.after, link: spot.link)
                    guard outline.fits(kind, at: spot) else { #expect(kind.kind == "done" || !added.problems(notIn: outline).isEmpty, what); continue }
                    adds += 1
                    if before.contains(spot.after ?? flow.start) || spot.after == nil { #expect(reached(added, roots).isSuperset(of: before.union(["new"])), what) }
                    #expect(added.step(spot.after ?? "")?[spot.link]?.text ?? added.start == "new", what)
                }
            }
        }
        #expect(moves > 1_000 && refused > 200 && adds > 3_000, "\(moves) moves, \(refused) refused, \(adds) added")
    }

    // What is wrong with a workflow, found by sending requests through it. All that is known of a step is what the engine
    // proved of it, in test/fixtures/workflow-ways.json. The number is how bad it is.

    private struct Row: Decodable {
        struct When: Decodable { let path: String; let `is`, not: [WorkflowValue]? }
        let way: String?, when: When?, made: String, rests: Bool, empty: String?, usual: Bool
    }
    private struct Step { let to: String?, made, rests, usual, fails, ends: Bool }
    private static let rows: [String: [Row]] = {
        struct Table: Decodable { let kinds: [String: [Row]] }
        return (try? JSONDecoder().decode(Table.self, from: engineFixture("../workflow-ways")).kinds) ?? [:]
    }()

    private func steps(_ step: WorkflowValue, _ ids: Set<String>) -> [Step] {
        var found: [Step] = []
        for row in Self.rows[step["kind"]!.text]! {
            if let when = row.when {
                let now = step[when.path] ?? .null
                guard when.is.map({ $0.contains(now) }) ?? !when.not!.contains(now) else { continue }
            }
            func go(_ to: String, answer: Bool = false) {
                let known = ids.contains(to), stops = answer || !to.isEmpty || row.empty == "closes" || row.empty == "stays" && (step["limit.to"]?.text ?? "").isEmpty
                found.append(Step(to: known ? to : nil, made: row.made != "none", rests: row.rests, usual: row.usual, fails: row.way == "onFail", ends: !known && row.usual && stops))
            }
            switch row.way {
            case nil: found.append(Step(to: nil, made: false, rests: false, usual: true, fails: false, ends: true))
            case "routes", "sort.answers", "options":
                for one in step[row.way!]?.list ?? [] { go(row.way == "options" && one["to"] == .string("end") ? "" : one["to"]?.text ?? "", answer: true) }
            case let way?: go(step[way]?.text ?? "")
            }
        }
        return found
    }

    private func wrong(_ flow: WorkflowEdit.Draft, _ roots: [String]) -> [String: Int] {
        let ids = Set(flow.stages.map(\.id)), ways = Dictionary(uniqueKeysWithValues: flow.stages.map { ($0.id, steps($0, ids)) })
        struct Request: Hashable { var at: String; var made: Set<String> }
        /// Every state a request can be in, as far as these steps' words go.
        func sent(_ from: [String], watching: Set<String> = [], stopAt: String? = nil, _ goes: (Step) -> Bool = { _ in true }) -> Set<Request> {
            var seen = Set<Request>(), left = from.filter(ids.contains).map { Request(at: $0, made: []) }
            while let one = left.popLast() {
                guard seen.insert(one).inserted, one.at != stopAt else { continue }
                for step in ways[one.at]! where goes(step) {
                    guard let to = step.to else { continue }
                    left.append(Request(at: to, made: step.made && watching.contains(one.at) ? one.made.union([one.at]) : one.made))
                }
            }
            return seen
        }
        let begin = [flow.start] + roots, live = Set(sent(begin).map(\.at))
        var wrong: [String: Int] = [:]
        for step in flow.stages {
            if !live.contains(step.id) { wrong[step.id + " unreached"] = 1 }
            if !sent([step.id], { $0.usual }).contains(where: { ways[$0.at]!.contains { $0.ends } }) { wrong[step.id + " endless"] = 1 }
            if sent(ways[step.id]!.filter { $0.fails && !$0.rests }.compactMap(\.to), { !$0.rests }).contains(where: { $0.at == step.id }) { wrong[step.id + " again"] = 1 }
            if step["kind"] == .string("approval"), let next = step["next"]?.text, ids.contains(next), next == step["onFail"]?.text { wrong[step.id + " same " + next] = 1 }
            for text in [step["instructions"]?.text, step["message"]?.text] {
                let sources = Set((text ?? "").matches(of: /\{\{stage\.([a-z0-9-]+)\}\}/).map { String($0.1) })
                for source in sources {
                    let key = step.id + " empty " + source
                    guard let made = flow.step(source), !["approval", "notify", "choose", "done", "inbox"].contains(made["kind"]!.text) else { wrong[key] = 3; continue }
                    let here = sent(begin, watching: sources).filter { $0.at == step.id }
                    guard here.contains(where: { !$0.made.contains(source) }) else { continue }
                    if !here.contains(where: { $0.made.contains(source) }) { wrong[key] = 3 }
                    else if here.allSatisfy({ !$0.made.isEmpty }) || !sent(begin, stopAt: step.id).contains(where: { $0.at == source && source != step.id }) { wrong[key] = max(1, wrong[key] ?? 0) }
                    else { wrong[key] = max(2, wrong[key] ?? 0) }
                }
            }
        }
        return wrong
    }

    private func added(_ old: [String: Int], _ new: [String: Int]) -> [String] { new.filter { $0.value > old[$0.key] ?? 0 }.map(\.key).sorted() }

    @Test func noEditAddsAProblemWithoutSayingSo() throws {
        var moves = 0, said = 0, quiet = 0, refused = 0
        let plain = try engine(), started = try engine { $0["startSteps"] = .array([.object(["step": .string("s1"), "name": .string("A button")])]) }
        for seed in 1...60 as ClosedRange<UInt64> {
            var dice = Dice(state: seed &* 7919)
            let roots = seed % 3 == 0 ? ["s1"] : [], edit = roots.isEmpty ? plain : started
            var flow = try generated(seed, edit: edit)
            for index in flow.stages.indices where dice.roll(2) == 0 {
                let path = ["notify", "update"].contains(flow.stages[index]["kind"]!.text) ? "message" : "instructions"
                let names = (0...dice.roll(2)).map { _ in "{{stage.\(flow.stages[dice.roll(flow.stages.count)].id)}}" }
                flow.stages[index][path] = .string("See " + names.joined(separator: " or ") + ".")
            }
            for turn in 0..<12 where !flow.stages.isEmpty {
                let outline = WorkflowOutline(edit, flow), before = wrong(flow, roots)
                let step = flow.stages[dice.roll(flow.stages.count)], kind = edit.kinds[dice.roll(edit.kinds.count)]
                var new = flow, copying: (step: String, to: String)?, about = ""
                switch dice.roll(5) {
                case 0:
                    guard edit.canMove(step) else { continue }
                    let places = outline.places(moving: step.id)
                    refused += outline.spots.count - places.count
                    guard !places.isEmpty else { continue }
                    let spot = places[dice.roll(places.count)]
                    new = try #require(outline.moving(step.id, to: spot))
                    #expect(added(before, wrong(new, roots)).isEmpty, "seed \(seed).\(turn): \(step.id) to \(spot.id)")
                    moves += 1
                    about = "move"
                case 1:
                    let spot = outline.spots[dice.roll(outline.spots.count)], id = "n\(turn)"
                    new.add(kind, id: id, after: spot.after, link: spot.link)
                    let after = added(before, wrong(new, roots))
                    let next = [spot.after, spot.after.map { flow.step($0)?.target(spot.link) } ?? flow.start].compactMap { $0 }
                    // A step put in where nothing leads, or in a loop, is as badly off as those beside it.
                    let its = after.filter { one in !["unreached", "endless"].contains { what in one == id + " " + what && next.contains { before[$0 + " " + what] != nil } } }
                    #expect(outline.fits(kind, at: spot) == its.isEmpty, "seed \(seed).\(turn): \(kind.kind) at \(spot.id) \(its)")
                    guard its.isEmpty else { refused += 1; continue }
                    about = "add"
                case 2:
                    guard edit.refusal(deleting: step.id) == nil, flow.stages.count > 2 else { continue }
                    new.delete(step.id)
                case 3:
                    new.replace(edit.replacingKind(of: step, with: kind))
                    let ends = !kind.acceptsNext && kind.defaults.branches.isEmpty && kind.kind != step["kind"]?.text
                    #expect(outline.offers(kind, for: step) == (!ends || added(before, wrong(new, roots)).isEmpty))
                default:
                    if dice.roll(4) == 0 {
                        copying = (step.id, "c\(turn)")
                        new.copy(step.id, id: "c\(turn)")
                    } else {
                        let links = step.links.filter { step[$0] != nil && $0 != "limit.to" }
                        guard !links.isEmpty else { continue }
                        var changed = step
                        changed[links[dice.roll(links.count)]] = .string(flow.stages[dice.roll(flow.stages.count)].id)
                        new.replace(changed)
                    }
                }
                if about.isEmpty {
                    var after = added(before, wrong(new, roots))
                    if let copying { after = after.filter { one in
                        guard one.hasPrefix(copying.to + " ") else { return true }
                        let same = copying.step + one.dropFirst(copying.to.count)
                        return before[same] == nil
                    } }
                    let words = outline.consequence(of: new, copying: copying)
                    #expect((words != nil) == !after.isEmpty, "seed \(seed).\(turn): \(after) said \(words ?? "nothing")")
                    if let words { said += 1; #expect(!words.contains("{") && words.hasSuffix(".")) } else { quiet += 1 }
                }
                #expect(new.problems(edit).count == wrong(new, roots).count, "seed \(seed).\(turn)")
                // What the drawing says nothing leads to is what has that problem.
                let lost = Set(new.problems(edit).filter { $0.what == .unreached }.map(\.step)), drawn = WorkflowOutline(edit, new)
                func steps(_ chain: WorkflowOutline.Chain) -> [String] { chain.links.flatMap { [$0.id] + $0.ways.flatMap(steps) } }
                #expect(lost.isDisjoint(with: steps(drawn.main)) && lost.isSuperset(of: drawn.loose.filter { !$0.starts }.compactMap(\.links.first?.id)))
                flow = new
            }
        }
        #expect(moves > 40 && refused > 200 && said > 60 && quiet > 60, "\(moves) moves, \(refused) refused, \(said) said, \(quiet) with nothing to say")
    }

    @Test func finishGoesWhereItWasPointedAndNeverInFrontOfAStep() throws {
        let edit = try engine()
        let finish = try #require(edit.kinds.first { $0.kind == "done" })
        var flow = try draft("""
        {"id":"s","kind":"sort","title":"Sort","next":null,"sort":{"question":"?","answers":[{"answer":"Yes","to":"a"},{"answer":"No","to":"b"}]}},
        {"id":"a","kind":"notify","title":"A","next":"f"},{"id":"f","kind":"done","title":"Finish"},{"id":"b","kind":"notify","title":"B","next":null}
        """)
        flow.start = "s"
        let no = try #require(WorkflowOutline(edit, flow).spots.first { $0.after == "b" })
        #expect(edit.place(for: finish, after: "a", in: flow) == no, "The only way still open")
        #expect(edit.place(for: finish, after: nil, in: flow) == no)
        let yes = try #require(WorkflowOutline(edit, flow).spots.first { $0.after == "a" })
        #expect(!WorkflowOutline(edit, flow).fits(finish, at: yes))
        #expect(flow.add(finish, id: "new", after: no.after, link: no.link) && flow.step("b")?.next == "new" && flow.step("a")?.next == "f")
        #expect(edit.place(for: finish, after: "b", in: flow) == nil, "Every way ends already")
        let message = try #require(edit.kinds.first { $0.kind == "notify" })
        #expect(edit.place(for: message, after: "a", in: flow)?.after == "a")
    }

    @Test func aRowToAddOneMoreShowsOnlyWhereNoneIs() throws {
        let edit = try engine()
        func more(_ yes: String, _ no: String) throws -> Bool {
            var flow = try draft("""
            {"id":"a","kind":"sort","title":"Sort","next":null,"sort":{"question":"?","answers":[{"answer":"Yes","to":"\(yes)"},{"answer":"No","to":"\(no)"}]}},
            {"id":"b","kind":"notify","title":"B","next":null},{"id":"f","kind":"done","title":"Finish"}
            """)
            flow.stages.removeAll { ![yes, no, "a"].contains($0.id) }
            return WorkflowOutline(edit, flow).main.takesMore
        }
        #expect(try more("b", "f") && more("f", "") && !more("f", "f"))
    }
}
