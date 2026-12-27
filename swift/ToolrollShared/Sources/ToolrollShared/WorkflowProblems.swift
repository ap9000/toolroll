import Foundation

extension WorkflowEdit {
    /// Something wrong with a chain as it stands, at the step where it can be put right.
    public struct Problem: Hashable, Sendable {
        public enum What: Hashable, Sendable {
            /// No start and no other step gets a request here.
            case unreached
            /// However a request goes on from here, it never comes to an end.
            case endless
            /// An approval goes to this step whether it is approved or sent back.
            case sameAnswer(String)
            /// A fill-in, as it is named between its braces, that is left empty.
            case empty(String, Empty)
        }
        public enum Empty: Int, Sendable {
            /// On some ways here, or the first time round, its step hasn't run.
            case sometimes
            case before, nothing, gone
        }
        public let step: String
        public let what: What
    }

    /// The settings Toolroll fills in when the step runs.
    public static let filled: Set = ["instructions", "message", "request.url", "request.headers", "request.body", "email.to", "email.subject", "email.body", "tool.args"]
}

/// What there is to know about one step on its own. Read once, and kept for as long as the step stays the same.
struct WorkflowSketch: Sendable {
    let step: WorkflowValue
    /// Where a request goes on to. An empty one is an end.
    let on: [String]
    /// Where it goes when things go otherwise.
    let aside: [String]
    /// Going otherwise is a matter of course here: no reply came or one did, it wasn't sure, the script said no, nobody
    /// picked it up. Any other step only does when something breaks, or a person turns it down.
    let either: Bool
    let sameAnswer: String?
    /// What a later step can use of it. Nothing when this Toolroll doesn't say.
    let hands: Set<String>?
    let uses: [(name: String, source: String)]

    nonisolated(unsafe) private static let source = /\{\{\s*(stage\.([a-z0-9\-]+)(?:\.(?:items|report))?)\s*\}\}/

    init(_ step: WorkflowValue, _ kind: WorkflowEdit.Kind?) {
        self.step = step
        let id = step.id, name = step["kind"]?.text ?? "", branches = step.branches.map { step.target($0.path) ?? "" }
        // A way its kind doesn't have, left from before it was changed, is never taken.
        let fails = kind?.fields.contains { $0.path == "onFail" && $0.visible(in: step) } ?? true
        let goesOn = kind?.acceptsNext ?? branches.isEmpty
        on = (goesOn ? [step.next ?? ""] : []) + branches
        aside = [fails ? step.target("onFail") : nil, step.target("limit.to")].compactMap { $0 }
        either = ["wait", "sort", "check", "inbox", "choose"].contains(name)
        sameAnswer = name == "approval" ? step.next.flatMap { $0 == step.target("onFail") ? $0 : nil } : nil
        hands = kind?.block.map { block in Set(block.hands.map { [""] + $0 } ?? []) }
        var uses: [(name: String, source: String)] = []
        for path in WorkflowEdit.filled.sorted() {
            let texts: [String] = switch step[path] {
            case .string(let text): [text]
            case .object(let fields): fields.keys.sorted().compactMap { fields[$0]?.text }
            default: []
            }
            for text in texts where text.contains("{{") {
                for match in text.matches(of: Self.source) where !uses.contains(where: { $0.name == match.1 }) {
                    uses.append((String(match.1), String(match.2)))
                }
            }
        }
        self.uses = uses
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
        let ids = stages.map(\.id), place = Dictionary(zip(ids, ids.indices)) { first, _ in first }
        var ends = steps.map { step in step.on.isEmpty || step.on.contains { place[$0] == nil } }
        let leads = steps.map { ($0.on + $0.aside).compactMap { place[$0] } }

        func reach(_ from: [Int], without: Int? = nil) -> [Bool] {
            var seen = Array(repeating: false, count: ids.count), left = from
            while let next = left.popLast() {
                guard next != without, !seen[next] else { continue }
                seen[next] = true
                left += leads[next]
            }
            return seen
        }
        var back = Array(repeating: [Int](), count: ids.count)
        for (index, step) in steps.enumerated() {
            for to in (step.either ? step.on + step.aside : step.on).compactMap({ place[$0] }) { back[to].append(index) }
        }
        var left = ids.indices.filter { ends[$0] }
        while let next = left.popLast() {
            for before in back[next] where !ends[before] { ends[before] = true; left.append(before) }
        }

        let starts = edit.beginSteps.union([start]).compactMap { place[$0] }, reached = reach(starts)
        var ways: [Int: (without: [Bool], after: [Bool])] = [:]
        func empty(_ name: String, _ source: String, at index: Int) -> WorkflowEdit.Problem.Empty? {
            guard let made = place[source] else { return .gone }
            let part = name.dropFirst("stage.".count + source.count + 1)
            if let hands = steps[made].hands, !hands.contains(String(part)) { return .nothing }
            guard reached[index] else { return nil }
            let way = ways[made] ?? (reach(starts, without: made), reached[made] ? reach(leads[made]) : reach([]))
            ways[made] = way
            if !way.after[index] { return .before }
            return made == index || way.without[index] ? .sometimes : nil
        }

        var problems: [WorkflowEdit.Problem] = []
        for (index, step) in steps.enumerated() {
            func add(_ what: WorkflowEdit.Problem.What) { problems.append(.init(step: ids[index], what: what)) }
            if !reached[index] { add(.unreached) }
            if !ends[index] { add(.endless) }
            if let same = step.sameAnswer, place[same] != nil { add(.sameAnswer(same)) }
            for use in step.uses { if let why = empty(use.name, use.source, at: index) { add(.empty(use.name, why)) } }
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
                    if case .empty(let name, let was) = one.what, case .empty(name, let now) = what { return was == now || was.rawValue >= 1 }
                    return one.what == what
                }
            }
            if had(problem.step, problem.what) { return false }
            guard problem.step == new else { return true }
            if let copy { return !had(copy, problem.what) }
            return ![.unreached, .endless].contains(problem.what) || !beside.contains { had($0, problem.what) }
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
            case .sameAnswer(let id):
                said.append("\(names([problem.step])) will go to \(names([id])) both when it is approved and when it is sent back.")
            case .empty(let name, let why):
                let what = edit.words(for: name, in: draft) ?? edit.words(for: name, in: new) ?? "what an earlier block made"
                said.append("\(names([problem.step])) uses \(what), which will \(why == .sometimes ? "sometimes " : "")be missing.")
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
            guard let step = draft.step(id) else { return false }
            return step.links.compactMap(step.target).contains { endless.contains($0) && place[$0, default: 0] <= place[id, default: 0] }
        }
        var notes: [String: [String]] = [:]
        for problem in problems where problem.what != .unreached && (problem.what != .endless || closes(problem.step)) {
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
        case .sameAnswer(let id): "This goes to \(draft.step(id).map(quoted) ?? "one step") both when it is approved and when it is sent back."
        case .empty(let name, let why):
            switch why {
            case .gone: "This takes words from a block that is gone, so they will be missing."
            case .nothing: "This takes words from \(source(name, in: draft)), which makes none, so they will be missing."
            case .before: "This uses \(words(for: name, in: draft) ?? "words") before it is made, so it will be missing."
            case .sometimes: "This uses \(words(for: name, in: draft) ?? "words"), which isn’t made on every way here, so it can be missing."
            }
        }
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
