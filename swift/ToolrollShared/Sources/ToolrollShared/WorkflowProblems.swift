import Foundation

extension WorkflowEdit {
    /// Something wrong with a chain as it stands, at the step where it can be put right.
    public struct Problem: Hashable, Sendable {
        public enum What: Hashable, Sendable {
            /// No start and no other step gets a request here.
            case unreached
            /// However a request goes on from here, it never comes to an end.
            case endless
            /// Where it goes when this doesn't work leads straight back here, with nothing on the way that takes its time.
            case again
            /// An approval goes to this step whether it is approved or sent back.
            case sameAnswer(String)
            /// A fill-in, as it is named between its braces, that is left empty.
            case empty(String, Empty)
        }
        public enum Empty: Int, Sendable {
            /// The text says whichever ran, or what the last time round said. It is empty at times, and meant to be.
            case perhaps
            /// On some ways here its step hasn't made it.
            case sometimes
            /// Its step came before, and went on in a way that doesn't make it.
            case otherwise
            case before, nothing, gone
        }
        public let step: String
        public let what: What
    }

    /// The settings Toolroll fills in when the step runs.
    public static let filled: Set = ["instructions", "message", "request.url", "request.headers", "request.body", "email.to", "email.subject", "email.body", "skill.inputs", "tool.args"]
}

/// What there is to know about one step on its own. Read once, and kept for as long as the step stays the same.
struct WorkflowSketch: Sendable {
    let step: WorkflowValue
    let ways: WorkflowWays
    let sameAnswer: String?
    /// What a later step can use of it. Nothing when this Toolroll doesn't say.
    let hands: Set<String>?
    /// The fill-ins in each of its texts.
    let uses: [[(name: String, source: String)]]

    nonisolated(unsafe) private static let source = /\{\{\s*(stage\.([a-z0-9\-]+)(?:\.(?:items|report|brief|decisions|chosenOption|canvasPage|findings|verdict|approvalDigest|artifact))?)\s*\}\}/

    init(_ step: WorkflowValue, _ kind: WorkflowEdit.Kind?) {
        self.step = step
        ways = WorkflowWays(step, kind)
        sameAnswer = step["kind"] == .string("approval") ? step.next.flatMap { $0 == step.target("onFail") ? $0 : nil } : nil
        hands = kind?.block.map { block in Set(block.hands.map { [""] + $0 } ?? []) }
        uses = WorkflowEdit.filled.sorted().flatMap { path -> [String] in
            switch step[path] {
            case .string(let text): [text]
            case .object(let fields): fields.keys.sorted().compactMap { fields[$0]?.text }
            default: []
            }
        }.compactMap { text in
            guard text.contains("{{") else { return nil }
            let uses = text.matches(of: Self.source).map { (name: String($0.1), source: String($0.2)) }
            return uses.isEmpty ? nil : uses
        }
    }
}

/// The steps by number, and where a request can get to between them.
struct WorkflowPaths {
    let steps: [WorkflowSketch]
    let place: [String: Int]
    private let on: [[(to: Int, way: WorkflowWays.On)]]
    private let starts: [Int]
    /// Everywhere a request gets to at all.
    let reached: [Bool]
    /// Whether a request comes to an end from here, as a matter of course.
    let ends: [Bool]
    private var after: [Int: [Bool]] = [:]

    init(_ steps: [WorkflowSketch], from starts: some Sequence<String>) {
        self.steps = steps
        let place = Dictionary(zip(steps.map(\.step.id), steps.indices)) { first, _ in first }
        let on = steps.map { step in step.ways.on.compactMap { way in place[way.to].map { (to: $0, way: way) } } }
        let begin = starts.compactMap { place[$0] }
        // A way to a step that is gone leads nowhere.
        var ends = steps.map { step in step.ways.ends || step.ways.on.contains { $0.usual && place[$0.to] == nil } }
        var back = Array(repeating: [Int](), count: steps.count)
        for (index, ways) in on.enumerated() { for one in ways where one.way.usual { back[one.to].append(index) } }
        var left = steps.indices.filter { ends[$0] }
        while let next = left.popLast() {
            for before in back[next] where !ends[before] { ends[before] = true; left.append(before) }
        }
        (self.place, self.on, self.starts, self.ends) = (place, on, begin, ends)
        reached = Self.reach(begin, on) { _, _ in true }
    }

    private static func reach(_ from: [Int], _ on: [[(to: Int, way: WorkflowWays.On)]], _ takes: (Int, WorkflowWays.On) -> Bool) -> [Bool] {
        var seen = Array(repeating: false, count: on.count), left = from
        while let next = left.popLast() {
            guard !seen[next] else { continue }
            seen[next] = true
            for one in on[next] where !seen[one.to] && takes(next, one.way) { left.append(one.to) }
        }
        return seen
    }

    /// Everywhere a request gets to once this step has made its words.
    mutating func after(_ made: Int) -> [Bool] {
        if let known = after[made] { return known }
        let found = Self.reach(on[made].filter(\.way.made).map(\.to), on) { _, _ in true }
        after[made] = found
        return found
    }

    /// Whether a request can get here though none of these has made its words.
    private func misses(_ sources: Set<Int>, at index: Int) -> Bool {
        Self.reach(starts, on) { !sources.contains($0) || !$1.made }[index]
    }

    /// Whether not working leads back here at once, over steps that none of them wait for a person, a clock or an agent.
    func comesBack(_ index: Int) -> Bool {
        let fails = on[index].filter { $0.way.path == "onFail" && !$0.way.rests }.map(\.to)
        return !fails.isEmpty && Self.reach(fails, on) { !$1.rests }[index]
    }

    /// Why a fill-in in a text is empty when a request gets here, if it is. `text` is every source in it.
    mutating func empty(_ name: String, _ source: String, in text: [String], at index: Int) -> WorkflowEdit.Problem.Empty? {
        guard let made = place[source] else { return .gone }
        let part = name.dropFirst("stage.".count + source.count + 1)
        if let hands = steps[made].hands, !hands.contains(String(part)) { return .nothing }
        guard reached[index] else { return nil }
        guard reached[made], after(made)[index] else {
            return reached[made] && Self.reach(on[made].map(\.to), on) { _, _ in true }[index] ? .otherwise : .before
        }
        guard misses([made], at: index) else { return nil }
        // Something in the text is always there, or what it asks for only ever comes after this step has run once.
        let always = !misses(Set(text.compactMap { place[$0] }), at: index)
        let later = made == index || !Self.reach(starts.filter { $0 != index }, on.enumerated().map { $0 == index ? [] : $1 }) { _, _ in true }[made]
        return always || later ? .perhaps : .sometimes
    }
}

extension WorkflowEdit.Draft {
    func sketches(_ edit: WorkflowEdit, known: [String: WorkflowSketch] = [:]) -> [WorkflowSketch] {
        stages.map { step in known[step.id].flatMap { $0.step == step ? $0 : nil } ?? WorkflowSketch(step, edit.kind(of: step)) }
    }

    /// What is wrong with the chain as it stands, step by step. Every edit is held against this, and nothing else is.
    public func problems(_ edit: WorkflowEdit) -> [WorkflowEdit.Problem] { problems(edit, sketches(edit)) }

    func problems(_ edit: WorkflowEdit, _ steps: [WorkflowSketch]) -> [WorkflowEdit.Problem] {
        // A phone's summary leaves out where steps lead.
        guard !edit.kinds.isEmpty else { return [] }
        var paths = WorkflowPaths(steps, from: edit.beginSteps.union([start])), problems: [WorkflowEdit.Problem] = []
        for (index, step) in steps.enumerated() {
            func add(_ what: WorkflowEdit.Problem.What) { problems.append(.init(step: step.step.id, what: what)) }
            if !paths.reached[index] { add(.unreached) }
            if !paths.ends[index] { add(.endless) }
            if paths.comesBack(index) { add(.again) }
            if let same = step.sameAnswer, paths.place[same] != nil { add(.sameAnswer(same)) }
            var worst: [(name: String, why: WorkflowEdit.Problem.Empty)] = []
            for text in step.uses {
                for use in text {
                    guard let why = paths.empty(use.name, use.source, in: text.map(\.source), at: index) else { continue }
                    if let known = worst.firstIndex(where: { $0.name == use.name }) {
                        if worst[known].why.rawValue < why.rawValue { worst[known].why = why }
                    } else { worst.append((use.name, why)) }
                }
            }
            for one in worst { add(.empty(one.name, one.why)) }
        }
        return problems
    }

    /// What an edit would make wrong that wasn't. A step put in beside others, or copied from one, shares what was already
    /// wrong with those.
    func problems(notIn outline: WorkflowOutline, beside: [String] = [], copy: String? = nil, new: String? = nil) -> [WorkflowEdit.Problem] {
        let old = outline.problems
        return problems(outline.edit, sketches(outline.edit, known: outline.sketches)).filter { problem in
            func had(_ step: String, _ what: WorkflowEdit.Problem.What) -> Bool {
                old.contains { one in
                    guard one.step == step else { return false }
                    if case .empty(let name, let was) = one.what, case .empty(name, let now) = what { return was.rawValue >= min(now.rawValue, WorkflowEdit.Problem.Empty.otherwise.rawValue) }
                    return one.what == what
                }
            }
            if had(problem.step, problem.what) { return false }
            guard problem.step == new else { return true }
            if let copy { return !had(copy, problem.what) }
            return ![.unreached, .endless, .again].contains(problem.what) || !beside.contains { had($0, problem.what) }
        }
    }
}

extension WorkflowOutline {
    /// Whether a block fits here. One that would cut something off, or send a request round without an end, doesn't.
    public func fits(_ kind: WorkflowEdit.Kind, at spot: WorkflowEdit.Spot) -> Bool {
        var trial = draft
        let new = "/new", target = spot.after.map { draft.step($0)?.target(spot.link) } ?? draft.start
        trial.add(kind, id: new, after: spot.after, link: spot.link)
        return trial.problems(notIn: self, beside: [spot.after, target].compactMap { $0 }, new: new).isEmpty
    }

    /// Whether a step can become this kind. Finish can't where others follow. Any other can, and says what it changes.
    public func offers(_ kind: WorkflowEdit.Kind, for step: WorkflowValue) -> Bool {
        if kind.acceptsNext || !kind.defaults.branches.isEmpty || kind.kind == step["kind"]?.text { return true }
        var trial = draft
        trial.replace(edit.replacingKind(of: step, with: kind))
        return consequence(of: trial) == nil
    }

    /// What an edit makes wrong that wasn't, in plain words. Nothing when it makes nothing wrong.
    public func consequence(of new: WorkflowEdit.Draft, copying: (step: String, to: String)? = nil) -> String? {
        guard draft != new else { return nil }
        let added = new.problems(notIn: self, copy: copying?.step, new: copying?.to)
        func names(_ ids: [String]) -> String {
            var seen = Set<String>()
            let names = ids.compactMap { new.step($0) }.map(edit.quoted).filter { seen.insert($0).inserted }
            let shown = names.count > 3 ? Array(names.prefix(2)) + ["\(names.count - 2) more"] : names
            return shown.count > 1 ? shown.dropLast().joined(separator: ", ") + " and " + shown.last! : shown.first ?? ""
        }
        let lost = added.filter { $0.what == .unreached }.map(\.step), round = added.filter { $0.what == .endless }.map(\.step)
        var said: [String] = []
        if !lost.isEmpty { said.append("Nothing will lead to \(names(lost)).") }
        if !round.isEmpty { said.append("\(names(round)) will go round and never reach an end.") }
        for problem in added {
            switch problem.what {
            case .unreached, .endless: break
            case .again where round.contains(problem.step): break
            case .again: said.append("\(edit.whenItFails(new.step(problem.step))), \(names([problem.step])) will go round and come straight back, again and again.")
            case .sameAnswer(let id):
                said.append("\(names([problem.step])) will go to \(names([id])) both when it is approved and when it is sent back.")
            case .empty(let name, let why):
                let what = edit.words(for: name, in: draft) ?? edit.words(for: name, in: new) ?? "what an earlier block made"
                said.append("\(names([problem.step])) uses \(what), which will \([.sometimes, .perhaps].contains(why) ? "sometimes " : "")be missing.")
            }
        }
        guard !said.isEmpty else { return nil }
        return (said.count > 3 ? Array(said.prefix(2)) + ["\(said.count - 2) more things will need putting right."] : said).joined(separator: " ")
    }

    /// What is wrong already, by the block it is said on. A loop is said where it closes, and a chain nothing leads to has
    /// a heading that says so.
    public var notes: [String: [String]] {
        guard !problems.isEmpty else { return [:] }
        let endless = Set(problems.filter { $0.what == .endless }.map(\.step))
        let place = Dictionary(uniqueKeysWithValues: order.enumerated().map { ($1, $0) })
        func closes(_ id: String) -> Bool {
            sketches[id]?.ways.on.contains { endless.contains($0.to) && place[$0.to, default: 0] <= place[id, default: 0] } == true
        }
        var notes: [String: [String]] = [:]
        for problem in problems where problem.what != .unreached && (problem.what != .endless || closes(problem.step)) {
            if case .empty(_, .perhaps) = problem.what { continue }
            if problem.what == .again, endless.contains(problem.step) { continue }
            notes[problem.step, default: []].append(edit.words(problem, in: draft))
        }
        return notes
    }

    /// What to say before a workflow with something wrong is saved.
    public var warning: String? {
        let notes = notes
        var lines = order.flatMap { id in (notes[id] ?? []).map { (draft.step(id).map(edit.quoted) ?? "") + ": " + $0 } }
        let lost = loose.compactMap { $0.starts ? nil : $0.links.first?.id }.compactMap(draft.step).map(edit.quoted)
        lines += lost.map { $0 + ": Nothing leads here yet." }
        guard !lines.isEmpty else { return nil }
        return (lines.count > 3 ? Array(lines.prefix(2)) + ["\(lines.count - 2) more need putting right."] : lines).joined(separator: "\n\n")
    }
}

extension WorkflowEdit {
    /// A problem on its own block.
    fileprivate func words(_ problem: Problem, in draft: Draft) -> String {
        switch problem.what {
        case .unreached: "Nothing leads here yet."
        case .endless: "This goes round and never reaches an end. Choose another step to go on to."
        case .again: "\(whenItFails(draft.step(problem.step))), this goes round and comes straight back, again and again. Put a wait or a person on the way."
        case .sameAnswer(let id): "This goes to \(draft.step(id).map(quoted) ?? "one step") both when it is approved and when it is sent back."
        case .empty(let name, let why):
            switch why {
            case .gone: "This takes words from a block that is gone, so they will be missing."
            case .nothing: "This takes words from \(source(name, in: draft)), which makes none, so they will be missing."
            case .before: "This uses \(words(for: name, in: draft) ?? "words") before it is made, so it will be missing."
            case .otherwise: "This uses \(words(for: name, in: draft) ?? "words"), which isn’t made on the way here, so it will be missing."
            case .sometimes, .perhaps: "This uses \(words(for: name, in: draft) ?? "words"), which isn’t made on every way here, so it can be missing."
            }
        }
    }

    /// "If it fails", in the words of the setting.
    fileprivate func whenItFails(_ step: WorkflowValue?) -> String {
        step.flatMap(kind)?.fields.first { $0.path == "onFail" }?.label ?? "If it fails"
    }

    fileprivate func quoted(_ step: WorkflowValue) -> String { "“" + (isNamed(step) ? step.title : kind(of: step)?.name ?? step.title) + "”" }

    private func source(_ name: String, in draft: Draft) -> String {
        let parts = name.split(separator: ".")
        return parts.count > 1 ? draft.step(String(parts[1])).map(quoted) ?? "a block" : "a block"
    }
}

extension WorkflowEdit.Draft {
    public mutating func replace(_ step: WorkflowValue) {
        if let index = stages.firstIndex(where: { $0.id == step.id }) { stages[index] = step }
    }
}
