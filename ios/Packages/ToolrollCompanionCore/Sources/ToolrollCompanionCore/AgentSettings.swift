import Foundation
import ToolrollShared

/// A snapshot for one project or the installation. Project IDs are opaque and specific to the paired Mac.
public struct AgentSettings: Decodable, Sendable {
    public struct Project: Decodable, Sendable, Identifiable {
        public let id, name: String
    }

    public struct Agent: Decodable, Sendable, Identifiable {
        public let id, name, logo, state: String
        /// "code" when this Mac can sign the agent in with a one-time code from here.
        public var signIn: String?
    }

    public struct Choice: Decodable, Sendable, Identifiable {
        public var id: String { role }
        public let role: String
        public let provider, model: String?
        public let overridden: Bool
        public var effort: String?
        public var effortUnavailable: Bool?
        public var selection: LeadSelection { LeadSelection(provider: provider, model: model, effort: effort) }
    }

    public struct Group: Decodable, Sendable, Identifiable {
        public typealias Option = LeadModel
        public var id: String { provider }
        public let provider, label, logo: String
        public let roles: [String]
        public let options: [Option]
    }

    public struct Routing: Decodable, Sendable {
        public struct Change: Identifiable, Decodable, Sendable {
            public let digest, role, model, terms: String
            public var id: String { digest }
        }
        public let changes: [Change]
        public let status: [String]
    }
    public private(set) var routing: Routing?
    public let version: Int
    public let project, digest: String
    public let projects: [Project]
    public let agents: [Agent]
    public let canChange: Bool
    public let reviewSuggestion: ToolrollShared.ReviewSuggestion?
    public let roles: [Choice]
    public let catalog: [Group]
    public let notice: String?
    public let checkedAt: String?
    public var toolDiagnostics: [ToolDiagnostic]?

    public var offersLeadEffort: Bool {
        catalog.contains { $0.roles.contains("lead") && $0.options.contains { $0.efforts != nil } }
    }

    public func leadModel(_ selection: LeadSelection) -> LeadModel? {
        catalog.first { $0.provider == selection.provider && $0.roles.contains("lead") }?.options.first { $0.value == selection.model }
    }

    public var scopeLabel: String? {
        project == "all" ? "All projects" : projects.first { $0.id == project }?.name
    }

    /// Search only within the choices this Mac offered for this role.
    public func groups(for role: String, search: String) -> [Group] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return catalog.compactMap { group in
            guard group.roles.contains(role) else { return nil }
            let all = query.isEmpty || group.label.localizedCaseInsensitiveContains(query)
            let matches = group.options.filter { all || $0.label.localizedCaseInsensitiveContains(query) || $0.value.localizedCaseInsensitiveContains(query) }
            guard !matches.isEmpty else { return nil }
            return Group(provider: group.provider, label: group.label, logo: group.logo, roles: group.roles, options: matches)
        }
    }

    func validate(project expected: String) throws {
        guard version == 1, project == expected, !digest.isEmpty,
              scopeLabel != nil else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Reload the project’s settings.")
        }
    }
}

public struct RepairChange: Codable, Equatable, Sendable {
    public enum Tier: String, Codable, Sendable { case routine, strong }
    public let tier: Tier
    public let clear: Bool
    public let provider: String
    public let model: String?

    public var summary: String {
        let role = tier == .strong ? "Strong repair" : "Routine repair"
        return "\(role) will \(clear ? "reset to" : "use") \(provider) · \(model ?? "default")."
    }
}

/// The reviewed selection carries the Mac's dependent changes through the passkey prompt and write.
public struct ModelChange: Sendable {
    public let project, digest, role: String
    private let title: String?
    private let ruleTerms: String?

    public init(settings: AgentSettings, rule: AgentSettings.Routing.Change) {
        project = settings.project
        title = settings.scopeLabel
        digest = rule.digest
        role = rule.role
        model = rule.model
        provider = nil
        ruleTerms = rule.terms
        effort = nil
    }
    public private(set) var repairFollowed: [RepairChange] = []
    public let provider, model: String?

    public let effort: String?

    public init(settings: AgentSettings, role: String, provider: String?, model: String?, effort: String? = nil) {
        self.effort = effort
        ruleTerms = nil
        self.project = settings.project
        self.title = settings.scopeLabel
        self.digest = settings.digest
        self.role = role
        self.provider = provider
        self.model = model
    }

    struct Params: Encodable, Sendable {
        let verb, action: String?
        let project, digest, role: String
        let provider, model: String?
        let effort: String?
        let clear: Bool?
        let challenge: String?
        let assertion: WebAuthnAssertion?
        let repairFollowed: [RepairChange]?
    }

    func params(challenge: String? = nil, assertion: WebAuthnAssertion? = nil) -> Params {
        Params(verb: challenge == nil ? "policy" : nil, action: ruleTerms == nil ? (challenge == nil ? "models" : nil) : "routing",
               project: project, digest: digest, role: role, provider: provider, model: model,
               effort: effort, clear: provider == nil && ruleTerms == nil ? true : nil, challenge: challenge, assertion: assertion,
               repairFollowed: challenge == nil || repairFollowed.isEmpty ? nil : repairFollowed)
    }

    public func reviewing(_ response: ApprovalChallengeResponse) -> Self? {
        if ruleTerms != nil { return matches(response) ? self : nil }
        guard let rows = response.binding?.repairFollowed, rows.count <= 2,
              Set(rows.map(\.tier)).count == rows.count, role != "lead" || rows.isEmpty else { return nil }
        var reviewed = self
        reviewed.repairFollowed = rows
        return reviewed.matches(response) ? reviewed : nil
    }

    public func matches(_ response: ApprovalChallengeResponse) -> Bool {
        guard response.verb == "policy", response.userVerification == "required", !response.challenge.isEmpty,
              let binding = response.binding, binding.verb == "policy", binding.action == (ruleTerms == nil ? "models" : "routing"),
              binding.terms == ruleTerms, response.freshApproved != true else { return false }
        return title != nil && binding.title == title && binding.project == project
            && binding.digest == digest && binding.role == role
            && binding.provider == provider && binding.model == model && binding.effort == effort
            && (binding.repairFollowed ?? []) == repairFollowed
    }
}

public extension LiveCompanionSource {
    func agentSettings(project: String, check: Bool) async throws -> AgentSettings {
        let result: AgentSettings = try await client.call(check ? "agents.check.v1" : "models.read.v1", params: ["project": project])
        try result.validate(project: project)
        return result
    }

    func modelChallenge(_ change: ModelChange) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: change.params())
    }

    func setModel(_ change: ModelChange, challenge: String, assertion: WebAuthnAssertion) async throws -> AgentSettings {
        let result: AgentSettings = try await client.call("models.set.v1", params: change.params(challenge: challenge, assertion: assertion))
        try result.validate(project: change.project)
        return result
    }
}

public extension CompanionDataSource {
    private var unsupportedModels: CompanionRPCError {
        CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to manage agents.")
    }
    func agentSettings(project: String, check: Bool) async throws -> AgentSettings { throw unsupportedModels }
    func modelChallenge(_ change: ModelChange) async throws -> ApprovalChallengeResponse { throw unsupportedModels }
    func setModel(_ change: ModelChange, challenge: String, assertion: WebAuthnAssertion) async throws -> AgentSettings { throw unsupportedModels }
}

actor DemoLeadChoices {
    private var choices: [String: ModelChange] = [:]

    func update(_ change: ModelChange) {
        choices[change.project] = change.provider == nil ? nil : change
    }

    func choice(_ project: String) -> AgentSettings.Choice {
        let saved = choices[project] ?? choices["all"]
        return .init(role: "lead", provider: saved?.provider ?? "codex-subscription", model: saved?.model ?? LeadModel.sample.value,
                     overridden: project != "all" && choices[project] != nil, effort: saved?.effort == "auto" ? nil : saved?.effort)
    }
}

extension DemoCompanionSource {
    private static let sampleCatalog: [AgentSettings.Group] = [
        .init(provider: "claude-subscription", label: "Claude", logo: "claude", roles: ["lead"], options: [
            .init(label: "Claude Opus 5.6", value: "claude-opus-5-6", efforts: ["low", "medium", "high"], name: "Opus 5.6"),
            .init(label: "Claude Sonnet 5.6", value: "claude-sonnet-5-6", efforts: ["low", "medium", "high"], name: "Sonnet 5.6"),
            .init(label: "Claude Haiku 5.5", value: "claude-haiku-5-5", name: "Haiku 5.5"),
            .init(label: "Claude Opus 5.5", value: "claude-opus-5-5", name: "Opus 5.5", earlier: true)
        ]),
        .init(provider: "codex-subscription", label: "Codex", logo: "codex", roles: ["lead"], options: [
            .sample,
            .init(label: "GPT-6.1 Terra", value: "gpt-6.1-terra", efforts: ["low", "medium", "high", "xhigh"]),
            .init(label: "Default", value: "default", efforts: [], earlier: true)
        ]),
        .init(provider: "gemini-subscription", label: "Gemini", logo: "gemini", roles: ["lead"], options: [
            .init(label: "Gemini Helium · $1.5 / $7.5 per 1M tokens", value: "gemini-helium",
                  efforts: ["low", "medium", "high", "xhigh"], name: "Gemini Helium"),
            .init(label: "Gemini 2.5 Flash Lite · $0.1 / $0.4 per 1M tokens", value: "gemini-2.5-flash-lite",
                  name: "Gemini 2.5 Flash Lite", earlier: true)
        ]),
        .init(provider: "grok-subscription", label: "Grok", logo: "grok", roles: ["lead"], options: [
            .init(label: "Grok 5", value: "grok-5")
        ]),
        .init(provider: "openrouter-api", label: "OpenRouter", logo: "openrouter", roles: ["lead"], options: [
            .init(label: "DeepSeek V4 · $0.3 / $1.2 per 1M tokens", value: "deepseek/deepseek-v4", name: "DeepSeek V4")
        ])
    ]

    public func saveSampleLead(_ change: ModelChange) async throws -> AgentSettings {
        await sampleLead.update(change)
        return try await agentSettings(project: change.project, check: false)
    }

    public func agentSettings(project: String, check: Bool) async throws -> AgentSettings {
        guard !check else { throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Checks need a paired Mac.") }
        let projects = try await workProjects().projects.map { AgentSettings.Project(id: $0.id, name: $0.name) }
        var settings = AgentSettings(version: 1, project: project, digest: "demo", projects: projects, agents: [], canChange: false, reviewSuggestion: nil,
            roles: [
                .init(role: "plan", provider: "claude", model: "Opus", overridden: false),
                .init(role: "build", provider: "codex", model: nil, overridden: false),
                .init(role: "review", provider: "claude", model: "Sonnet", overridden: false),
                await sampleLead.choice(project)
            ], catalog: Self.sampleCatalog,
            notice: "Sample Lead changes stay in this demo.", checkedAt: nil)
        settings.toolDiagnostics = [ToolDiagnostic(id: 1, tool: "read_project_file", source: "Lead chat", error: "The project folder was busy. Try again in a moment.", count: 3)]
        try settings.validate(project: project)
        return settings
    }
}
