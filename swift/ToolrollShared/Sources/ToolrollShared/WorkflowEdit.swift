import Foundation

public enum WorkflowValue: Codable, Equatable, Sendable {
    case null, bool(Bool), number(Decimal), string(String), array([Self]), object([String: Self])

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let flag = try? value.decode(Bool.self) { self = .bool(flag) }
        else if let words = try? value.decode(String.self) { self = .string(words) }
        else if let number = try? value.decode(Decimal.self) { self = .number(number) }
        else if let list = try? value.decode([Self].self) { self = .array(list) }
        else { self = .object(try value.decode([String: Self].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .null: try value.encodeNil()
        case .bool(let flag): try value.encode(flag)
        case .number(let number): try value.encode(number)
        case .string(let words): try value.encode(words)
        case .array(let list): try value.encode(list)
        case .object(let fields): try value.encode(fields)
        }
    }

    public var text: String {
        switch self {
        case .string(let words): words
        case .null: ""
        default: (try? JSONEncoder().encode(self)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        }
    }

    public var list: [Self] {
        if case .array(let items) = self { return items }
        return []
    }

    public subscript(_ path: String) -> Self? {
        get {
            path.split(separator: ".").reduce(Optional(self)) { value, key in
                switch value {
                case .object(let fields): fields[String(key)]
                case .array(let items): Int(key).flatMap { items.indices.contains($0) ? items[$0] : nil }
                default: nil
                }
            }
        }
        set {
            let parts = path.split(separator: ".", maxSplits: 1)
            guard let first = parts.first else { self = newValue ?? .null; return }
            let key = String(first)
            func changed(_ current: Self?) -> Self? {
                if parts.count == 1 { return newValue }
                if current == nil && newValue == nil { return nil }
                var child = current ?? .object([:])
                child[String(parts[1])] = newValue
                return child
            }
            switch self {
            case .array(var items):
                guard let index = Int(key), items.indices.contains(index) else { return }
                items[index] = changed(items[index]) ?? .null
                self = .array(items)
            case .object(var fields):
                fields[key] = changed(fields[key])
                self = .object(fields)
            default:
                if let value = changed(nil) { self = .object([key: value]) }
            }
        }
    }

    public mutating func patch(_ values: [String: Self]) {
        for (key, value) in values { self[key] = value == .null ? nil : value }
    }

    /// What a step gives its script, whichever script that is.
    public var scriptGets: [(path: String, said: String, take: String)] {
        let names = (self["secrets"]?.list ?? []).map(\.text).filter { !$0.isEmpty }
        return (names.isEmpty ? [] : [("secrets", "It gets \(names.formatted(.list(type: .and).locale(Locale(identifier: "en")))).", "Take the secrets away")])
            + (self["browser"] == .bool(true) ? [("browser", "It may start a browser.", "Take the browser away")] : [])
    }

    public var id: String { self["id"]?.text ?? "" }
    public var title: String { self["title"]?.text ?? id }
    public var next: String? {
        guard case .string(let id) = self["next"], !id.isEmpty else { return nil }
        return id
    }

    public var branches: [(path: String, answer: String, target: String)] {
        var links: [(String, String, String)] = []
        for path in ["options", "routes", "sort.answers"] {
            for (index, item) in (self[path]?.list ?? []).enumerated() {
                let answer = item["answer"]?.text ?? item["label"]?.text ?? ""
                links.append(("\(path).\(index).to", answer, item["to"]?.text ?? ""))
            }
        }
        return links
    }

    /// Its first answer, and each other one that leads nowhere yet, goes on to this step.
    fileprivate mutating func lead(to next: String) {
        for (index, branch) in branches.enumerated() where index == 0 || branch.target.isEmpty {
            self[branch.path] = .string(next)
        }
    }

    /// The step a way on names, if it names one. A choice's "end" closes the request, whatever a step may be called.
    func target(_ path: String) -> String? {
        guard case .string(let id) = self[path], !id.isEmpty, id != "end" || !path.hasPrefix("options.") else { return nil }
        return id
    }

    var links: [String] {
        ["next"] + branches.map(\.path) + ["onFail", "limit.to"]
    }
}

public struct WorkflowEdit: Decodable, Sendable {
    public struct Owner: Decodable, Sendable {
        public let value, label: String
    }
    public struct StartStep: Decodable, Sendable {
        public let step, name: String
    }
    public struct Group: Decodable, Sendable {
        public let id, label: String
    }
    public struct Kind: Decodable, Sendable {
        public let kind, label, about, symbol: String
        public let group, needs: String?
        public let defaults: WorkflowValue
        public let fields: [Field]
        /// Missing from an older Toolroll, whose steps read by their labels.
        public let block: Block?
        public var name: String { block?.name ?? label }
        public var acceptsNext: Bool { fields.contains { $0.path == "next" } }
    }
    public struct Spot: Identifiable, Hashable, Sendable {
        public let after: String?
        public let link, label: String
        public var id: String { (after ?? "") + "/" + link }
        /// The same place whatever it is called.
        public static func == (a: Self, b: Self) -> Bool { a.id == b.id }
        public func hash(into hasher: inout Hasher) { hasher.combine(id) }
    }
    public struct Field: Decodable, Sendable {
        public struct Condition: Decodable, Sendable {
            public let path: String
            public let `is`: [WorkflowValue]
        }
        public struct Option: Decodable, Sendable {
            public let label: String
            public let say: String?
            public let set: [String: WorkflowValue]
            public func matches(_ item: WorkflowValue) -> Bool {
                func value(_ raw: WorkflowValue?) -> WorkflowValue { raw == .bool(false) ? .null : raw ?? .null }
                return set.allSatisfy { value(item[$0.key]) == value($0.value) }
            }
        }
        public let path, label, input: String
        public let hint, empty, add: String?
        public let when: Condition?
        public let options: [Option]?
        public let item: [Field]?
        public let min, max: Int?
        public let advanced: Bool?
        public var isAdvanced: Bool { advanced == true }

        public func visible(in value: WorkflowValue) -> Bool {
            guard let when else { return true }
            return when.is.contains(value[when.path] ?? .null)
        }
    }

    public let id, project, projectName, name, owner, starts, button, start: String
    public private(set) var revision: Int
    public let template: Bool
    public let readOnly: String?
    public let owners: [Owner]
    public let kinds: [Kind]
    public let groups: [Group]?
    public let stages: [WorkflowValue]
    /// Missing from an older Toolroll, which refuses on Save instead.
    public let startSteps: [StartStep]?
    public let begins: [Begin]?
    public let blockGroups: [Group]?
    /// Whether this Toolroll turns words into a step. The iPhone hears it from the Mac's features instead.
    public let says: Bool?
    /// Only for an iPhone, and only from a Toolroll that has it. Without it, the steps open as they always have.
    public private(set) var intent: WorkflowIntent?

    public func with(_ intent: WorkflowIntent, revision: Int) -> Self {
        var edit = self
        (edit.intent, edit.revision) = (intent, revision)
        return edit
    }

    public func refusal(deleting id: String) -> String? {
        startSteps?.first { $0.step == id }.map { $0.name + " starts here. On the web, remove it or have it start in another step first." }
    }

    public func kind(of step: WorkflowValue) -> Kind? {
        kinds.first { $0.kind == step["kind"]?.text }
    }

    public func summary(of step: WorkflowValue) -> String {
        for path in ["instructions", "message"] {
            for line in (step[path]?.text ?? "").split(whereSeparator: \.isNewline) {
                let words = line.replacing(/\{\{[^}]*\}\}/, with: "")
                if words.contains(where: \.isLetter) { return String(line) }
            }
        }
        return kind(of: step)?.about ?? ""
    }

    public func spots(in draft: Draft) -> [Spot] {
        [Spot(after: nil, link: "next", label: "First")] + draft.ordered.flatMap { step in
            let branches = step.branches
            return (takes("next", step) ? [Spot(after: step.id, link: "next", label: "After " + step.title)] : []) + branches.map {
                Spot(after: step.id, link: $0.path, label: "After " + step.title + " · " + $0.answer)
            }
        }
    }

    public func spot(after id: String?, in draft: Draft) -> Spot? {
        let spots = spots(in: draft)
        guard let id else {
            var seen = Set<String>(), end = spots.last
            var here = draft.step(draft.start)
            while let step = here, seen.insert(step.id).inserted {
                if let spot = spots.first(where: { $0.after == step.id }) { end = spot }
                here = draft.step(step.next ?? step.branches.first?.target ?? "")
            }
            return end
        }
        return spots.first { $0.after == id } ?? spots.last { spot in
            spot.after.flatMap { draft.step($0) }?[spot.link] == .string(id)
        } ?? spots.last
    }

    public func replacingKind(of step: WorkflowValue, with kind: Kind) -> WorkflowValue {
        guard let old = self.kind(of: step), old.kind != kind.kind else { return step }
        var result = step
        let keep = Set(kind.fields.map(\.path) + ["id", "title", "kind"])
        for field in old.fields where !keep.contains(field.path) {
            result[field.path] = nil
        }
        if case .object(let defaults) = kind.defaults {
            for (key, value) in defaults where result[key] == nil || result[key] == .null {
                result[key] = value
            }
        }
        result["kind"] = .string(kind.kind)
        if !isNamed(step) { result["title"] = .string(kind.name) }
        if result["limit.to"] != nil, kind.fields.first(where: { $0.path == "limit" })?.empty == nil {
            result["limit.to"] = .null
        }
        if !kind.acceptsNext, let next = step.next { result.lead(to: next) }
        return result
    }

    public var draft: Draft { Draft(name: name, owner: owner, start: start, stages: stages) }

    public struct Draft: Codable, Equatable, Sendable {
        public var name, owner, start: String
        public var stages: [WorkflowValue]
        /// Only in a change the server drew. The editor leaves options out, and the workflow keeps its own.
        public private(set) var options: [WorkflowValue]?

        public init(name: String, owner: String, start: String, stages: [WorkflowValue]) {
            (self.name, self.owner, self.start, self.stages) = (name, owner, start, stages)
        }

        public func step(_ id: String) -> WorkflowValue? { stages.first { $0.id == id } }

        public var ordered: [WorkflowValue] {
            var seen = Set<String>()
            var result: [WorkflowValue] = []
            func visit(_ id: String) {
                guard seen.insert(id).inserted, let value = step(id) else { return }
                result.append(value)
                for destination in value.links.compactMap(value.target) { visit(destination) }
            }
            visit(start)
            for stage in stages { visit(stage.id) }
            return result
        }

        /// `WorkflowOutline.fits` says whether it may go here.
        /// `said`: the step as Toolroll wrote it from someone's words, in place of the kind's own start.
        @discardableResult public mutating func add(_ kind: Kind, id: String, after previous: String?, link: String = "next", said: WorkflowValue? = nil) -> Bool {
            guard !id.isEmpty, step(id) == nil else { return false }
            var value = said ?? kind.defaults
            // As the engine tried it: a said button nothing follows closes the request.
            func close(_ value: inout WorkflowValue) {
                for branch in value.branches where said != nil && branch.target.isEmpty && branch.path.hasPrefix("options.") { value[branch.path] = .string("end") }
            }
            value["id"] = .string(id)
            value["kind"] = .string(kind.kind)
            if value.title.isEmpty || value["title"] == nil { value["title"] = .string(kind.name) }
            if let previous, let index = stages.firstIndex(where: { $0.id == previous }) {
                let next = stages[index].target(link)
                if kind.acceptsNext { value["next"] = next.map(WorkflowValue.string) ?? .null }
                else if let next, !value.branches.isEmpty { value.lead(to: next) }
                close(&value)
                stages[index][link] = .string(id)
                stages.insert(value, at: index + 1)
            } else {
                if !kind.acceptsNext, !value.branches.isEmpty {
                    if !start.isEmpty { value.lead(to: start) }
                } else if kind.acceptsNext { value["next"] = start.isEmpty ? .null : .string(start) }
                close(&value)
                start = id
                stages.insert(value, at: 0)
            }
            return true
        }

        /// A sort or a choice keeps its own answers, so nothing leads to its copy until someone points an answer there.
        public mutating func copy(_ original: String, id: String) {
            guard !id.isEmpty, step(id) == nil, let index = stages.firstIndex(where: { $0.id == original }) else { return }
            var value = stages[index], title = value.title
            while title.utf16.count > 55 { title.removeLast() }
            value["id"] = .string(id)
            value["title"] = .string(title + " copy")
            // The engine places a step that has no spot, as it does an added one, so the copy doesn't cover the original.
            value["zone"] = value["zone.color"].map { .object(["color": $0]) }
            if [value["options"], value["sort"]].allSatisfy({ $0 == nil || $0 == .null }) { stages[index]["next"] = .string(id) }
            stages.insert(value, at: index + 1)
        }

        public mutating func delete(_ id: String) {
            guard let removed = step(id) else { return }
            stages.removeAll { $0.id == id }
            let next = removed.next.flatMap { step($0)?.id }
            if start == id { start = next ?? stages.first?.id ?? "" }
            for index in stages.indices {
                let target = next == stages[index].id ? nil : next
                for path in stages[index].links where stages[index].target(path) == id {
                    stages[index][path] = target.map(WorkflowValue.string) ?? (path.hasPrefix("options.") ? .string("end") : .null)
                }
            }
        }
    }
}

public struct WorkflowEditError: Decodable, Error, Sendable {
    public let step, path: String?
    public let said: String
    public var onMac = false

    private enum CodingKeys: String, CodingKey { case step, path, said }

    public init(step: String? = nil, path: String? = nil, said: String, onMac: Bool = false) {
        self.onMac = onMac
        self.step = step
        self.path = path
        self.said = said
    }
}

extension WorkflowEdit {
    public static func example(_ id: String) throws -> Self {
        var value = try SharedDemoFixtures.decode("workflow-edit", as: WorkflowValue.self)
        value["id"] = .string(id)
        if id.hasPrefix("t-") {
            value["template"] = .bool(true)
            value["intent"] = nil
            value["button"] = .string("Create workflow")
            value["name"] = .string("Return requests")
        }
        if let preset = WorkflowPresetSummary.builtInPresets.first(where: { $0.templateId == id }) {
            value["name"] = .string(preset.name)
            value["start"] = .string(preset.steps[0].id)
            value["stages"] = .array(preset.steps.enumerated().map { at, step in
                var stage: [String: WorkflowValue] = [
                    "id": .string(step.id), "kind": .string(step.kind), "title": .string(step.title),
                    "next": .string(preset.steps.indices.contains(at + 1) ? preset.steps[at + 1].id : "done"),
                ]
                if let name = step.skillName { stage["skill"] = .object(["name": .string(name)]) }
                return .object(stage)
            } + [.object(["id": .string("done"), "kind": .string("done"), "title": .string("Done")])])
        }
        return try JSONDecoder().decode(Self.self, from: JSONEncoder().encode(value))
    }

    public static func exampleReview(_ input: WorkflowInput, draft: Draft) -> WorkflowReview {
        let original = try? example(input.id ?? "returns")
        var rows: [WorkflowReview.Row] = []
        for step in draft.ordered {
            let old = original?.draft.step(step.id)
            if old != step || original?.template == true {
                rows.append(.init(kind: "fact", label: old == nil || original?.template == true ? "Added" : "Changed", text: step.title))
            }
        }
        for step in original?.stages ?? [] where draft.step(step.id) == nil {
            rows.append(.init(kind: "fact", label: "Removed", text: step.title))
        }
        for step in draft.ordered {
            let routes = step.branches.map { WorkflowReview.Route(answer: $0.answer, destination: draft.step($0.target)?.title ?? "End", meaning: nil) }
            let after = step.next.flatMap { draft.step($0) }.map { "Then → " + $0.title } ?? ""
            rows.append(.init(kind: routes.isEmpty ? "step" : "branch", label: step.title,
                              text: step["instructions"]?.text ?? "", routes: routes.isEmpty ? nil : routes, after: after))
        }
        return .init(rows: rows, title: draft.name, project: "Shop", button: original?.button ?? "Save",
                     digest: "demo", nonce: "demo", lines: rows.map { $0.label + " · " + $0.text })
    }
}
