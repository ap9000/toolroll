import Foundation

public struct LeadModel: Codable, Identifiable, Equatable, Sendable {
    public var id: String { value }
    public let label, value: String
    public let efforts: [String]?
    public let name: String?
    public let earlier: Bool?
    public var title: String { name ?? Self.shortName(label) }

    public static func shortName(_ label: String) -> String {
        var parts = label.components(separatedBy: " · ")
        if parts.count > 1, parts.last == "New" { parts.removeLast() }
        if parts.count > 1, let tail = parts.last,
           tail.hasPrefix("$") || tail == "free" || tail.hasPrefix("free / ") ||
           tail == "price not listed" || tail.hasPrefix("price not listed / ") {
            parts.removeLast()
        }
        return parts.joined(separator: " · ")
    }

    public static func logo(for provider: String) -> String {
        var key = provider.lowercased()
        for suffix in ["-subscription", "-api"] where key.hasSuffix(suffix) {
            key.removeLast(suffix.count)
        }
        switch key {
        case "anthropic": return "claude"
        case "openai": return "codex"
        case "google": return "gemini"
        default: return key
        }
    }

    public static func titles(_ models: [LeadModel], showPrices: Bool = false) -> [String] {
        let names = models.map(\.title)
        var ids = [String: Set<String>]()
        for (model, name) in zip(models, names) { ids[name, default: []].insert(model.value) }
        return zip(models, names).map { model, name in
            let title = showPrices ? model.label : name
            return (ids[name]?.count ?? 0) > 1 ? "\(title) (\(model.value))" : title
        }
    }

    public init(label: String, value: String, efforts: [String]? = nil, name: String? = nil, earlier: Bool? = nil) {
        self.label = label
        self.value = value
        self.efforts = efforts
        self.name = name
        self.earlier = earlier
    }

    public static let sample = LeadModel(label: "GPT-6.3 Astra", value: "gpt-6.3-astra",
                                         efforts: ["low", "medium", "high", "xhigh", "ultra", "persistent"])
    public static let warning = "Works longer and looks for follow-ups. Uses more of your plan."
    public static let unavailable = "The saved effort is unavailable. Using Auto."

    /// "Astra" for "GPT-6.3 Astra": enough beside its provider's logo. The whole name when nothing shorter says it.
    public static func short(_ label: String) -> String {
        let words = label.prefix { $0 != "(" }.split(separator: " ").filter { word in
            !word.contains(where: \.isNumber) && !["GPT", "Claude", "Gemini", "Grok"].contains(String(word))
        }
        return words.first.map(String.init) ?? label
    }

    public static func label(for effort: String) -> String {
        effort == "xhigh" ? "Extra high" : effort.prefix(1).uppercased() + effort.dropFirst()
    }
}

public struct LeadSelection: Hashable, Sendable {
    public private(set) var provider, model: String
    public var effort: String

    public init(provider: String?, model: String?, effort: String?) {
        self.provider = provider ?? ""
        self.model = model ?? ""
        self.effort = effort ?? "auto"
    }

    public func notice(previous: LeadSelection?) -> String? {
        if effort == "persistent" { return LeadModel.warning }
        guard let previous, previous.effort != "auto", effort == "auto",
              previous.provider != provider || previous.model != model else { return nil }
        return LeadModel.unavailable
    }

    public mutating func select(_ provider: String, _ option: LeadModel) {
        self.provider = provider
        model = option.value
        if option.efforts?.contains(effort) != true { effort = "auto" }
    }
}

public struct LeadModelGroup: Equatable, Sendable {
    public let provider, label: String
    public let options: [LeadModel]

    public init(_ provider: String, _ label: String, _ options: [LeadModel]) {
        self.provider = provider
        self.label = label
        self.options = options
    }
}

public struct LeadModelList: Sendable {
    public struct Row: Identifiable, Sendable {
        public var id: String { provider + "|" + model.value }
        public let provider, agent: String
        public let model: LeadModel
        public let selected, saving, available: Bool
        public fileprivate(set) var title: String
        public var spoken: String { agent + ", " + title }
    }

    public let rows: [Row]
    public let more: Bool

    public init(_ groups: [LeadModelGroup], current savedChoice: LeadSelection?, pending: LeadSelection? = nil,
                expanded: Bool = false, limit: Int = .max) {
        let current = pending ?? savedChoice
        let active = groups.filter { $0.provider == current?.provider }
        let ordered = active + groups.filter { $0.provider != current?.provider }
        var choices = [Row]()
        var seen = Set<String>()
        if let current, !current.provider.isEmpty, !current.model.isEmpty {
            let offered = active.lazy.flatMap(\.options).first { $0.value == current.model }
            let model = offered ?? LeadModel(label: current.model, value: current.model)
            let saved = Row(provider: current.provider, agent: active.first?.label ?? current.provider,
                            model: model, selected: pending == nil, saving: pending != nil, available: offered != nil, title: model.title)
            choices.append(saved)
            seen.insert(saved.id)
        }
        for group in ordered {
            for model in group.options {
                let row = Row(provider: group.provider, agent: group.label, model: model, selected: false, saving: false, available: true, title: model.title)
                if seen.insert(row.id).inserted { choices.append(row) }
            }
        }
        for indices in Dictionary(grouping: choices.indices, by: { choices[$0].provider }).values {
            let titles = LeadModel.titles(indices.map { choices[$0].model })
            for (index, title) in zip(indices, titles) { choices[index].title = title }
        }
        // A catalog without visibility hints comes from an older server. Keep all of its choices.
        if expanded || !choices.contains(where: { $0.model.earlier != nil }) {
            rows = choices
        } else {
            let visible = choices.filter { $0.selected || $0.saving || $0.model.earlier != true }
            let capacity = max(1, limit)
            rows = choices.count > capacity ? Array(visible.prefix(max(1, capacity - 1))) : visible
        }
        more = rows.count < choices.count
    }
}

public struct LeadPickerState<Value: Sendable>: Sendable {
    public private(set) var read: Value?
    public private(set) var pending: LeadSelection?
    public private(set) var problem: String?
    public private(set) var loading = false
    private var revision: Int?
    public var needsReload: Bool { revision == nil && problem != nil }

    public init() {}

    public func ready(_ current: Int) -> Bool {
        !loading && pending == nil && revision == current && read != nil
    }

    public mutating func beginSave(_ choice: LeadSelection, revision: Int) -> Bool {
        guard ready(revision) else { return false }
        pending = choice
        problem = nil
        return true
    }

    public mutating func connectionLost() {
        guard pending != nil else { return }
        failed("Connection lost. Check the model after reconnecting.")
    }

    public mutating func refreshing(failure: String? = nil) {
        problem = failure
        loading = true
    }

    public mutating func loaded(_ value: Value, revision: Int, failure: String? = nil) {
        read = value
        self.revision = revision
        pending = nil
        problem = failure
        loading = false
    }

    public mutating func failed(_ message: String) {
        revision = nil
        pending = nil
        problem = message
        loading = false
    }
}

@MainActor public final class LeadSettingsCache<Value: Sendable> {
    private var entries: [String: Task<Value, Error>] = [:]
    private var readers: [Task<Value, Error>: Set<UUID>] = [:]

    public init() {}

    public func clear() {
        entries.removeAll()
    }

    public func invalidate(_ scope: String) {
        entries[scope] = nil
    }

    public func remember(_ value: Value, scope: String) {
        entries[scope] = Task { value }
    }

    public func read(_ scope: String, load: @escaping @MainActor () async throws -> Value) async throws -> Value {
        try Task.checkCancellation()
        let task = entries[scope] ?? Task { try await load() }
        entries[scope] = task
        let id = UUID()
        readers[task, default: []].insert(id)
        defer { release(id, task: task, scope: scope, cancelled: Task.isCancelled) }
        let result = await withTaskCancellationHandler {
            await task.result
        } onCancel: {
            Task { @MainActor in self.release(id, task: task, scope: scope, cancelled: true) }
        }
        try Task.checkCancellation()
        if case .failure(let error) = result {
            if entries[scope] == task { entries[scope] = nil }
            throw error
        }
        guard entries[scope] == task else {
            guard entries[scope] != nil else { throw CancellationError() }
            return try await read(scope, load: load)
        }
        return try result.get()
    }

    private func release(_ id: UUID, task: Task<Value, Error>, scope: String, cancelled: Bool) {
        guard readers[task]?.remove(id) != nil, readers[task]?.isEmpty == true else { return }
        readers[task] = nil
        if cancelled {
            task.cancel()
            if entries[scope] == task { entries[scope] = nil }
        }
    }
}
