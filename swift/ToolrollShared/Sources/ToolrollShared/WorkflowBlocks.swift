import Foundation

extension WorkflowEdit {
    /// A kind of step in plain words, written by the engine for every app (src/workflow-blocks.ts).
    public struct Block: Decodable, Sendable {
        public struct Say: Decodable, Sendable {
            public let text: String
            public let when: Field.Condition?
            public let gives: String?
        }
        public let name, does, group, symbol, color: String
        public let how, gives, named, own: String?
        /// What later steps can use of what this one made: itself, and these parts of it. Missing when it hands nothing on.
        public let hands: [String]?
        public let say: [Say]
    }

    /// One thing that sets the workflow off.
    public struct Begin: Decodable, Sendable {
        public let say, symbol, gives: String
        public let step: String?
        public let paused: Bool?
        public var words: String { say + (paused == true ? " (paused)" : "") }
    }

    /// Those that start at the first step. Any other is named where it comes in.
    public var firstBegins: [Begin] {
        let first = (begins ?? []).filter { $0.step == nil || $0.step == start }
        return first.isEmpty ? [Begin(say: begins != nil && startSteps?.isEmpty == false ? "When you start it" : starts,
                                       symbol: "play.fill", gives: "Request", step: nil, paused: nil)] : first
    }
}

/// A block's sentence. The parts with a path can be changed.
public struct WorkflowSentence: Equatable, Sendable {
    public struct Part: Equatable, Sendable {
        public var text: String
        public var path: String?
        public init(text: String, path: String? = nil) {
            self.text = text
            self.path = path
        }
    }
    public var parts: [Part]
    /// The step's own name, where the sentence doesn't already say it.
    public var name: String?
    public var gives: String?
    public var text: String { parts.map(\.text).joined() }

    public init(parts: [Part], name: String? = nil, gives: String? = nil) {
        self.parts = parts
        self.gives = gives
        self.name = name.flatMap { name in parts.map(\.text).joined().localizedCaseInsensitiveContains(name) ? nil : name }
    }
}

extension WorkflowEdit {
    public func isNamed(_ step: WorkflowValue) -> Bool {
        let kind = kind(of: step)
        return !["", kind?.label, kind?.name].contains(step["title"]?.text ?? "")
    }

    private func say(_ block: Block, _ step: WorkflowValue) -> Block.Say? {
        block.say.first { say in say.when.map { $0.is.contains(step[$0.path] ?? .null) } ?? true } ?? block.say.last
    }

    func gives(_ step: WorkflowValue) -> String? {
        kind(of: step)?.block.flatMap { say($0, step)?.gives ?? $0.gives }
    }

    /// Made once: a long workflow reads many sentences for every letter typed.
    nonisolated(unsafe) private static let changeable = /\{([a-zA-Z.]+)(?:([=?])([^}]*))?\}/
    nonisolated(unsafe) private static let ending = /[.:;!?](?=\s)/
    nonisolated(unsafe) private static let opening = /^(\p{Lu}\p{Ll}+) (?=\S+ \S)/
    nonisolated(unsafe) private static let site = /^https?:\/\/([^\/?#]*)/

    /// "ai" or "fixed". Nothing where a person or a clock decides.
    public func how(_ step: WorkflowValue) -> String? {
        guard let block = kind(of: step)?.block else { return nil }
        return block.how ?? (step["subagent"]?.text.isEmpty == false ? "ai" : nil)
    }

    public func sentence(of step: WorkflowValue, in draft: Draft) -> WorkflowSentence {
        guard let block = kind(of: step)?.block else {
            let title = step["title"]?.text ?? ""
            return .init(parts: [.init(text: title.isEmpty ? kind(of: step)?.label ?? "Step" : title)])
        }
        let named = isNamed(step)
        let say = say(block, step), gives = gives(step)
        if let own = block.own, let parts = Self.ownWords(step[own]?.text ?? "", own, draft, self) {
            return .init(parts: parts, name: named ? step.title : nil, gives: gives)
        }
        let text = named ? block.named ?? say?.text ?? block.name : say?.text ?? block.name
        var parts: [WorkflowSentence.Part] = []
        var rest = Substring(text)
        while let match = rest.firstMatch(of: Self.changeable) {
            if match.range.lowerBound > rest.startIndex { parts.append(.init(text: String(rest[..<match.range.lowerBound]))) }
            let path = String(match.1), said = match.3.map(String.init) ?? ""
            let now = match.2 == "=" ? said : word(path, of: step, in: draft)
            parts.append(.init(text: now.isEmpty ? said.isEmpty ? "…" : said : now, path: path))
            rest = rest[match.range.upperBound...]
        }
        if !rest.isEmpty { parts.append(.init(text: String(rest))) }
        return .init(parts: parts, name: named ? step.title : nil, gives: gives)
    }

    /// "Check the receipt and note what is missing" reads as "Check" and the rest, which can be changed.
    private static func ownWords(_ text: String, _ path: String, _ draft: Draft, _ edit: WorkflowEdit) -> [WorkflowSentence.Part]? {
        guard let line = text.split(whereSeparator: \.isNewline).first(where: { !$0.allSatisfy(\.isWhitespace) }),
              Self.withoutFillIns(String(line)).contains(where: \.isLetter) else { return nil }
        let words = edit.plain(firstSentence(String(line)), draft)
        if let match = words.firstMatch(of: opening) {
            return [.init(text: String(match.1) + " "), .init(text: String(words[match.range.upperBound...]), path: path)]
        }
        return [.init(text: words, path: path)]
    }

    private static func firstSentence(_ line: String) -> String {
        let line = line.trimmingCharacters(in: .whitespaces)
        var end = line.endIndex
        for match in line.matches(of: ending) where line[..<match.range.lowerBound].split(separator: " ").count > 2 {
            end = line[match.range] == "?" ? match.range.upperBound : match.range.lowerBound
            break
        }
        let sentence = line[..<end]
        return String(end == line.endIndex && sentence.last.map { ".:;".contains($0) } == true ? sentence.dropLast() : sentence)
    }

    /// What a setting says now, as it reads in a sentence. Empty when nothing is set.
    private func word(_ path: String, of step: WorkflowValue, in draft: Draft) -> String {
        if path == "title" { return step.title }
        let fields = (kind(of: step)?.fields ?? []).filter { $0.path == path }
        let field = fields.first { $0.visible(in: step) } ?? fields.first
        let now = step[path]
        switch field?.input {
        case "choice":
            let choice = field?.options?.first { $0.matches(step) }
            return Self.spoken(choice?.say ?? choice?.label ?? now?.text ?? "", path)
        case "duration":
            guard case .number(let minutes) = now else { return "" }
            return Self.length(NSDecimalNumber(decimal: minutes).intValue)
        case "time":
            let text = now?.text ?? ""
            return text.hasPrefix("0") ? String(text.dropFirst()) : text
        case "step":
            return draft.step(now?.text ?? "")?.title ?? ""
        case "list":
            let names = (now?.list ?? []).map { $0["label"]?.text ?? $0["answer"]?.text ?? "" }.filter { !$0.isEmpty }
            let shown = names.count > 4 ? Array(names.prefix(3)) + ["\(names.count - 3) more"] : names
            return shown.count > 1 ? shown.dropLast().joined(separator: ", ") + (names.count > 4 ? " and " : " or ") + shown.last! : shown.first ?? ""
        default:
            let text = now?.text ?? ""
            if text.hasPrefix("http"), let match = text.firstMatch(of: Self.site) { return String(match.1) }
            // Instructions are long. A sentence says what they open with.
            let said = path == "instructions" ? text.split(whereSeparator: \.isNewline).first.map(String.init) ?? "" : text
            return Self.spoken(plain(said, draft), path)
        }
    }

    /// The names of tools and scripts are written for a computer: "create_page" is "create page".
    private static func spoken(_ name: String, _ path: String) -> String {
        guard ["tool.name", "script"].contains(path) else { return name }
        return name.replacing(/([a-z])([A-Z])/) { $0.1 + " " + $0.2.lowercased() }.replacing(/[_-]+/, with: " ")
    }

    public static func length(_ minutes: Int) -> String {
        guard minutes > 0 else { return "" }
        let length = WorkflowLength(minutes: minutes)
        let unit = length.unit == 1_440 ? "day" : length.unit == 60 ? "hour" : "minute"
        return length.amount + " " + unit + (length.amount == "1" ? "" : "s")
    }
}

/// The draft as chains of blocks, the way both apps draw it. Every step is in it exactly once. A way that leads to a step
/// already drawn is said in words where it leaves.
public struct WorkflowOutline: Sendable {
    public struct Chain: Identifiable, Sendable {
        public let id: String
        public let label: String?
        /// What fills the space before its first block. A chain nothing leads to has none.
        public let spot: WorkflowEdit.Spot?
        public fileprivate(set) var links: [Link] = []
        /// Whether it ends, or one of the ways it parts into does, where a block can still be added.
        public var takesMore: Bool { end == .open || links.last?.ways.contains(where: \.takesMore) == true }
        public fileprivate(set) var end = End.open
    }
    public struct Link: Identifiable, Sendable {
        public let id: String
        /// Right after this block. A block that parts into ways has none.
        public fileprivate(set) var spot: WorkflowEdit.Spot?
        public fileprivate(set) var asides: [Aside] = []
        public fileprivate(set) var ways: [Chain] = []
    }
    public struct Aside: Identifiable, Sendable {
        /// The setting that says where it leads.
        public let id: String
        public let label: String
        public let target: String
        public let back: Bool
    }
    public enum End: Equatable, Sendable {
        /// Something can still be added here.
        case open
        case finished, closed
        case joins(String), back(String)
    }

    public private(set) var main: Chain
    /// Where a step goes when it fails or runs late, if that is somewhere the main chain never gets to.
    public private(set) var detours: [Chain] = []
    public private(set) var loose: [Chain] = []

    private let edit: WorkflowEdit
    private let draft: WorkflowEdit.Draft
    private var drawn = Set<String>()
    /// Where the answers above lead first. Each is drawn under its own answer, not somewhere down another's chain.
    private var awaited = Set<String>()
    private var places: [String: WorkflowEdit.Spot] = [:]
    private var later: [(spot: WorkflowEdit.Spot, target: String, label: String)] = []

    public init(_ edit: WorkflowEdit, _ draft: WorkflowEdit.Draft) {
        self.edit = edit
        self.draft = draft
        let first = WorkflowEdit.Spot(after: nil, link: "next", label: "First")
        main = Chain(id: first.id, label: nil, spot: first)
        // A phone's summary names the steps and leaves out where they lead, so nothing is said about that.
        guard !edit.kinds.isEmpty else {
            main = Chain(id: first.id, label: nil, spot: nil, links: draft.stages.map { Link(id: $0.id) }, end: .finished)
            return
        }
        main = chain(nil, first, draft.start, [])
        drawDetours()
        let left = draft.stages.map(\.id).filter { !drawn.contains($0) }
        let ledTo = Set(left.flatMap { id in (draft.step(id)?.links ?? []).compactMap { draft.step(id)?[$0]?.text }.filter { $0 != id } })
        for id in left.filter({ !ledTo.contains($0) }) + left where !drawn.contains(id) {
            let begins = edit.begins?.filter { $0.step == id }.map(\.words) ?? []
            let names = begins.isEmpty ? edit.startSteps?.filter { $0.step == id }.map(\.name) ?? [] : begins
            loose.append(chain(names.isEmpty ? "Nothing leads here yet" : names.joined(separator: "\n"), nil, id, []))
            drawDetours()
        }
    }

    private mutating func drawDetours() {
        while !later.isEmpty {
            let next = later.removeFirst()
            if !drawn.contains(next.target) { detours.append(chain(next.label, next.spot, next.target, [])) }
        }
    }

    private mutating func chain(_ label: String?, _ spot: WorkflowEdit.Spot?, _ target: String, _ trail: Set<String>) -> Chain {
        var chain = Chain(id: spot?.id ?? "loose/" + target, label: label, spot: spot)
        guard let step = draft.step(target) else {
            chain.end = target == "end" && spot?.link.hasPrefix("options.") == true ? .closed : .open
            return chain
        }
        guard !awaited.contains(target), drawn.insert(target).inserted else {
            chain.end = trail.contains(target) ? .back(target) : .joins(target)
            return chain
        }
        places[target] = spot
        let trail = trail.union([target])
        let kind = edit.kind(of: step), title = step.title
        func after(_ link: String, _ answer: String? = nil) -> WorkflowEdit.Spot {
            .init(after: target, link: link, label: "After " + title + (answer.map { " · " + $0 } ?? ""))
        }
        var link = Link(id: target)
        let goesOn = kind?.acceptsNext ?? step.branches.isEmpty
        let first = Set(step.branches.map(\.target)).subtracting(drawn).subtracting(awaited)
        awaited.formUnion(first)
        for branch in step.branches {
            if first.contains(branch.target) { awaited.remove(branch.target) }
            link.ways.append(self.chain(branch.answer.isEmpty ? "No answer yet" : branch.answer, after(branch.path, branch.answer), branch.target, trail))
        }
        func text(_ path: String) -> String { step[path]?.text ?? "" }
        var rest: Chain?
        if goesOn {
            let asks = step["kind"] == .string("approval") && draft.step(text("onFail")) != nil
            let label = !step.branches.isEmpty ? "Otherwise" : asks ? "Approved" : nil
            let on = self.chain(label, after("next", label), text("next"), trail)
            if !step.branches.isEmpty { link.ways.append(on) }
            else if asks, !drawn.contains(text("onFail")), !awaited.contains(text("onFail")) {
                link.ways = [on, self.chain("Sent back", after("onFail", "Sent back"), text("onFail"), trail)]
            } else {
                link.spot = after("next")
                rest = on
            }
        }
        for path in ["onFail", "limit.to"] where draft.step(text(path)) != nil {
            let field = kind?.fields.first { $0.path == path && $0.visible(in: step) }
            guard path == "limit.to" || field != nil, !link.ways.contains(where: { $0.spot?.link == path }) else { continue }
            var minutes = 0
            if case .number(let value) = step["limit.minutes"] { minutes = NSDecimalNumber(decimal: value).intValue }
            let label = field?.label ?? "After " + WorkflowEdit.length(minutes)
            link.asides.append(.init(id: path, label: label, target: text(path), back: trail.contains(text(path))))
            later.append((after(path, label), text(path), title + " · " + label))
        }
        chain.links = [link] + (rest?.links ?? [])
        chain.end = rest?.end ?? .finished
        return chain
    }

    /// Every step in the order it is read.
    public var order: [String] {
        func steps(_ chain: Chain) -> [String] { chain.links.flatMap { [$0.id] + $0.ways.flatMap(steps) } }
        return ([main] + detours + loose).flatMap(steps)
    }

    /// Every place a block can go, in the order it is read.
    public var spots: [WorkflowEdit.Spot] {
        func spots(_ chain: Chain) -> [WorkflowEdit.Spot] {
            (chain.spot.map { [$0] } ?? []) + chain.links.flatMap { link in
                (link.spot.map { [$0] } ?? []) + link.ways.flatMap(spots)
            }
        }
        return ([main] + detours + loose).flatMap(spots)
    }

    /// The place this block fills now. A way back to it is not one.
    public func place(of id: String) -> WorkflowEdit.Spot? { places[id] }

    /// The draft with a block moved to this place, or nothing when it can't go there. Every way of moving one asks here.
    public func moving(_ id: String, to spot: WorkflowEdit.Spot) -> WorkflowEdit.Draft? {
        guard draft.step(id).map(edit.canMove) == true else { return nil }
        var moved = draft
        return moved.move(id, from: places[id], to: spot, begins: edit.beginSteps) ? moved : nil
    }

    /// Every other place this block can go, in the order they are read.
    public func places(moving id: String) -> [WorkflowEdit.Spot] { spots.filter { moving(id, to: $0) != nil } }

    /// The nearest place it can go above or below where it is.
    public func place(moving id: String, by offset: Int) -> WorkflowEdit.Spot? {
        let spots = spots
        guard let here = places[id].flatMap({ place in spots.firstIndex(of: place) }) else { return nil }
        let there = offset < 0 ? Array(spots[..<here].reversed()) : Array(spots[(here + 1)...])
        return there.first { moving(id, to: $0) != nil }
    }
}

extension WorkflowEdit {
    /// A block with ways of its own stays where they part.
    public func canMove(_ step: WorkflowValue) -> Bool {
        readOnly == nil && kind(of: step)?.acceptsNext == true && step.branches.isEmpty
    }

    /// Steps something else sets off, besides the first.
    var beginSteps: Set<String> { Set((begins ?? []).compactMap(\.step) + (startSteps ?? []).map(\.step)) }

    /// Where a block picked without a place goes: after the chosen one, or first. One that ends its chain goes to an end
    /// that is still open, and nowhere when there is none.
    public func place(for kind: Kind, after id: String?, in draft: Draft) -> Spot? {
        let outline = WorkflowOutline(self, draft)
        let first = id == nil && (kind.acceptsNext || !kind.defaults.branches.isEmpty) ? outline.main.spot : spot(after: id, in: draft)
        return ([first, spot(after: nil, in: draft)].compactMap { $0 } + outline.spots).first { draft.takes(kind, at: $0) }
    }
}

extension WorkflowEdit.Draft {
    /// Takes a block out of its place and locks it in at another. What came before and after it meet, and every way back
    /// to it still leads to it. Where that would leave a step nothing leads to any more, nothing changes: a place only the
    /// block itself leads to can't be reached once it is lifted out.
    mutating func move(_ id: String, from place: WorkflowEdit.Spot?, to spot: WorkflowEdit.Spot, begins: Set<String>) -> Bool {
        guard let index = stages.firstIndex(where: { $0.id == id }), spot.after != id, spot != place else { return false }
        let before = self, next = stages[index].next
        if let place { lead(place, to: next == place.after ? nil : next) }
        let target = spot.after.map { step($0)?[spot.link]?.text ?? "" } ?? start
        let onward = target == id ? next : target.isEmpty || target == "end" && step("end") == nil ? nil : target
        stages[index]["next"] = onward.map(WorkflowValue.string) ?? .null
        lead(spot, to: id)
        let moved = stages.remove(at: index)
        stages.insert(moved, at: spot.after.flatMap { after in stages.firstIndex { $0.id == after } }.map { $0 + 1 } ?? 0)
        guard self != before, reached(begins).isSuperset(of: before.reached(begins)) else { self = before; return false }
        return true
    }

    /// Whether a block can go here without cutting off what comes after. Only one that ends its chain can't always.
    public func takes(_ kind: WorkflowEdit.Kind, at spot: WorkflowEdit.Spot) -> Bool {
        kind.acceptsNext || !kind.defaults.branches.isEmpty || step(spot.after.map { step($0)?[spot.link]?.text ?? "" } ?? start) == nil
    }

    /// Every step a request can get to.
    func reached(_ begins: Set<String>) -> Set<String> {
        let steps = Dictionary(stages.map { ($0.id, $0) }) { first, _ in first }
        var seen = Set<String>(), left = [start] + begins
        while let id = left.popLast() {
            guard let step = steps[id], seen.insert(id).inserted else { continue }
            left += step.links.compactMap { step[$0]?.text }
        }
        return seen
    }

    private mutating func lead(_ spot: WorkflowEdit.Spot, to id: String?) {
        guard let after = spot.after else {
            start = id ?? stages.first { $0.id != start }?.id ?? ""
            return
        }
        guard let index = stages.firstIndex(where: { $0.id == after }) else { return }
        stages[index][spot.link] = id.map(WorkflowValue.string) ?? (spot.link.hasPrefix("options.") ? .string("end") : .null)
    }
}
