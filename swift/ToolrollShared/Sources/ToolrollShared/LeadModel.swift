public struct LeadModel: Codable, Identifiable, Equatable, Sendable {
    public var id: String { value }
    public let label, value: String
    public let efforts: [String]?

    public init(label: String, value: String, efforts: [String]? = nil) {
        self.label = label
        self.value = value
        self.efforts = efforts
    }

    public static let sample = LeadModel(label: "GPT-6.3 Astra", value: "gpt-6.3-astra",
                                         efforts: ["low", "medium", "high", "xhigh", "ultra", "persistent"])
    public static let warning = "Works longer and looks for follow-ups. Uses more of your plan."
    public static let unavailable = "The saved effort is unavailable. Using Auto."

    public static func label(for effort: String) -> String {
        effort == "xhigh" ? "Extra high" : effort.prefix(1).uppercased() + effort.dropFirst()
    }
}

public struct LeadSelection: Equatable, Sendable {
    public private(set) var provider, model: String
    public var effort: String

    public init(provider: String?, model: String?, effort: String?) {
        self.provider = provider ?? ""
        self.model = model ?? ""
        self.effort = effort ?? "auto"
    }

    public mutating func select(_ provider: String, _ option: LeadModel) {
        self.provider = provider
        model = option.value
        if option.efforts?.contains(effort) != true { effort = "auto" }
    }
}

@MainActor public final class LeadSettingsCache<Value: Sendable> {
    private var entries: [String: Task<Value, Error>] = [:]

    public init() {}

    public func clear() {
        entries.removeAll()
    }

    public func remember(_ value: Value, scope: String) {
        entries[scope] = Task { value }
    }

    public func read(_ scope: String, load: @escaping @MainActor () async throws -> Value) async throws -> Value {
        let task = entries[scope] ?? Task { try await load() }
        entries[scope] = task
        do {
            let value = try await task.value
            guard entries[scope] == task else {
                guard let newer = entries[scope] else { throw CancellationError() }
                return try await newer.value
            }
            return value
        } catch {
            if entries[scope] == task { entries[scope] = nil }
            throw error
        }
    }
}
