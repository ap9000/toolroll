import Foundation
import ToolrollShared

public struct AgentChatProvider: RawRepresentable, Codable, Hashable, Identifiable, Sendable {
    public let rawValue: String

    public init(rawValue: String) { self.rawValue = rawValue }

    public init(from decoder: Decoder) throws {
        rawValue = try decoder.singleValueContainer().decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }

    public static let claude = AgentChatProvider(rawValue: "claude")
    public static let codex = AgentChatProvider(rawValue: "codex")
    public static let gemini = AgentChatProvider(rawValue: "gemini")
    public static let pi = AgentChatProvider(rawValue: "pi")

    public static let allCases: [AgentChatProvider] = [.claude, .codex, .gemini, .pi]

    public var id: String { rawValue }

    public var isBuiltIn: Bool { Self.allCases.contains(self) }

    public var displayName: String {
        switch self {
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .gemini: return "Gemini"
        case .pi: return "Pi"
        default: return rawValue.prefix(1).uppercased() + rawValue.dropFirst()
        }
    }

    public func displayName(serverLabel: String?) -> String {
        if isBuiltIn { return displayName }
        if let serverLabel, !serverLabel.isEmpty { return serverLabel }
        return displayName
    }

    public var shortBadge: String {
        switch self {
        case .claude: return "CL"
        case .codex: return "CX"
        case .gemini: return "GM"
        case .pi: return "PI"
        default: return String(rawValue.prefix(2)).uppercased()
        }
    }

    public var defaultModelId: String {
        switch self {
        case .claude: return "claude-opus-5-6"
        case .codex: return "gpt-6.3-astra"
        case .gemini: return "gemini-4-neon-high"
        case .pi: return "default"
        default: return ""
        }
    }

    public var presets: [(id: String, label: String)] {
        switch self {
        case .claude, .codex:
            return Self.fallbackCatalogModels.filter { $0.provider == self }.map { ($0.modelId, $0.label) }
        case .gemini:
            return [
                ("gemini-4-neon-high", "Gemini 4 Neon"),
                ("gemini-4-carbon-high", "Gemini 4 Carbon"),
                ("gemini-3.8-flash-high", "Gemini 3.8 Flash"),
            ]
        case .pi:
            return [
                ("default", "Pi Default"),
            ]
        default:
            return []
        }
    }

    public func label(for modelId: String) -> String {
        if let found = presets.first(where: { $0.id == modelId }) {
            return found.label
        }
        if let found = Self.fallbackCatalogModels.first(where: { $0.provider == self && $0.modelId == modelId }) {
            return found.label
        }
        return modelId
    }

    public static var fallbackCatalogModels: [DirectChatModelOption] {
        [
            DirectChatModelOption(provider: .claude, id: "claude-opus-5-6", label: "Claude Opus 5.6", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .claude, id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .claude, id: "opus", label: "Claude Opus (CLI default)", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .claude, id: "sonnet", label: "Claude Sonnet (CLI default)", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .claude, id: "haiku", label: "Claude Haiku (CLI default)", efforts: ["low", "medium", "high"], defaultEffort: "medium", contextWindow: 200_000),
            DirectChatModelOption(provider: .claude, id: "fable", label: "Claude Fable", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .claude, id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .claude, id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .codex, id: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "high", contextWindow: 272_000),
            DirectChatModelOption(provider: .codex, id: "gpt-6.2-sol", label: "GPT-6.2 Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "high", contextWindow: 500_000),
            DirectChatModelOption(provider: .codex, id: "gpt-6.2-astra", label: "GPT-6.2 Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "high", contextWindow: 272_000),
            DirectChatModelOption(provider: .codex, id: "gpt-6-astra", label: "GPT-6 Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "high", contextWindow: 272_000),
            DirectChatModelOption(provider: .codex, id: "gpt-6-sol", label: "GPT-6 Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "high", contextWindow: 272_000),
            DirectChatModelOption(provider: .codex, id: "gpt-6-luna", label: "GPT-6 Luna", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", contextWindow: 272_000),
            DirectChatModelOption(provider: .gemini, id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .gemini, id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .gemini, id: "gemini-4-argon", label: "Gemini 4 Argon", efforts: ["low", "medium", "high"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .gemini, id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", contextWindow: 1_000_000),
            DirectChatModelOption(provider: .gemini, id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", efforts: ["low", "medium", "high"], defaultEffort: "high", contextWindow: 1_000_000),
        ]
    }
}

public enum DirectChatEffortDisplay {
    public static func label(for effort: String) -> String {
        LeadModel.label(for: effort.lowercased())
    }

    public static func formatTokens(_ count: Int) -> String {
        if count >= 1_000_000 {
            let val = Double(count) / 1_000_000.0
            return val.truncatingRemainder(dividingBy: 1) == 0
                ? String(format: "%.0fM", val)
                : String(format: "%.1fM", val)
        }
        if count >= 1_000 {
            let val = Double(count) / 1_000.0
            return val >= 100
                ? String(format: "%.0fk", val)
                : String(format: "%.1fk", val)
        }
        return "\(count)"
    }
}

public extension DirectChatUsage {
    init() {
        self.init(
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            thinkingTokens: 0,
            contextTokens: 0,
            contextWindow: nil,
            costUsd: nil
        )
    }

    var contextFraction: Double? {
        guard let window = contextWindow, window > 0, contextTokens > 0 else { return nil }
        return min(1.0, Double(contextTokens) / Double(window))
    }

    var totalTokens: Int {
        inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens
    }

    var compactContextLabel: String {
        let used = contextTokens > 0 ? contextTokens : totalTokens
        if let window = contextWindow, window > 0 {
            let pct = Int((Double(used) / Double(window) * 100.0).rounded())
            return "\(DirectChatEffortDisplay.formatTokens(used)) / \(DirectChatEffortDisplay.formatTokens(window)) (\(pct)%)"
        }
        return "\(DirectChatEffortDisplay.formatTokens(used)) tok"
    }
}

public struct DirectChatModelOption: Codable, Equatable, Identifiable, Sendable {
    public var id: String { "\(provider.rawValue):\(modelId)" }
    public let provider: AgentChatProvider
    public let modelId: String
    public let label: String
    public let efforts: [String]
    public let defaultEffort: String?
    public let contextWindow: Int?

    enum CodingKeys: String, CodingKey {
        case provider
        case modelId = "id"
        case label
        case efforts
        case defaultEffort
        case contextWindow
    }

    public init(
        provider: AgentChatProvider,
        id: String,
        label: String,
        efforts: [String] = [],
        defaultEffort: String? = nil,
        contextWindow: Int? = nil
    ) {
        self.provider = provider
        self.modelId = id
        self.label = label
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.contextWindow = contextWindow
    }

    public var menuTitle: String {
        let label = LeadModel.shortName(label)
        guard let ctx = contextWindow, ctx > 0 else { return label }
        return "\(label)  ·  \(DirectChatEffortDisplay.formatTokens(ctx))"
    }
}

public extension DirectChatPosture {
    static func defaultFor(_ provider: AgentChatProvider) -> DirectChatPosture {
        let access = "The agent can use this computer and the network. It can’t access Toolroll’s own data."
        return DirectChatPosture(
            summary: "Runs commands without asking",
            detail: provider == .gemini ? access + " Project tools aren’t available in this chat." : access,
            sandboxed: false
        )
    }
}

public struct AgentChatToolEvent: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let ordinal: Int?
    public let name: String
    public let detail: String
    public var status: String
    public let updatedAt: String?

    public init(
        id: String = UUID().uuidString,
        ordinal: Int? = nil,
        name: String,
        detail: String,
        status: String = "done",
        updatedAt: String? = nil
    ) {
        self.id = id
        self.ordinal = ordinal
        self.name = name
        self.detail = detail
        self.status = status
        self.updatedAt = updatedAt
    }
}

public extension DirectChatArtifact {
    var isImage: Bool {
        mimeType.lowercased().hasPrefix("image/")
    }
}

public struct DirectChatShipSummary: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let seq: Int
    public let mode: String
    public let branch: String
    public let candidateSha: String
    public let state: String
    public let taskId: String?
    public let prUrl: String?
    public let detail: String?
    public let createdAt: String
    public let stateAt: String

    public init(
        id: String,
        seq: Int,
        mode: String,
        branch: String,
        candidateSha: String,
        state: String,
        taskId: String? = nil,
        prUrl: String? = nil,
        detail: String? = nil,
        createdAt: String,
        stateAt: String
    ) {
        self.id = id
        self.seq = seq
        self.mode = mode
        self.branch = branch
        self.candidateSha = candidateSha
        self.state = state
        self.taskId = taskId
        self.prUrl = prUrl
        self.detail = detail
        self.createdAt = createdAt
        self.stateAt = stateAt
    }

    public var canCancel: Bool {
        state == "armed" || state == "completed"
    }

    public var shortSha: String {
        String(candidateSha.prefix(8))
    }

    public var statusLabel: String {
        switch state {
        case "kept": return "Saved branch"
        case "imported": return "Imported"
        case "armed": return "Verifying checks"
        case "completed": return "Checks passed — opening PR"
        case "merging": return "Merging PR"
        case "merged": return "Merged"
        case "cancelled": return "Cancelled"
        case "failed": return "Failed"
        default: return state.capitalized
        }
    }
}

public struct DirectChatTurnDTO: Codable, Equatable, Identifiable, Sendable {
    public let secretCard: DirectChatSecretCard?
    public let id: String
    public let seq: Int
    public let userPrompt: String
    public let switchedFromProvider: AgentChatProvider?
    public let status: String
    public let assistantText: String
    public let errorText: String?
    public let failedPatch: String?
    public let createdAt: String
    public let finishedAt: String?
    public let usage: DirectChatUsage?
    public let tools: [AgentChatToolEvent]
    public let artifacts: [DirectChatArtifact]

    public init(
        id: String,
        seq: Int,
        userPrompt: String,
        secretCard: DirectChatSecretCard? = nil,
        switchedFromProvider: AgentChatProvider? = nil,
        status: String,
        assistantText: String,
        errorText: String? = nil,
        failedPatch: String? = nil,
        createdAt: String,
        finishedAt: String? = nil,
        usage: DirectChatUsage? = nil,
        tools: [AgentChatToolEvent] = [],
        artifacts: [DirectChatArtifact] = []
    ) {
        self.id = id
        self.seq = seq
        self.userPrompt = userPrompt
        self.secretCard = secretCard
        self.switchedFromProvider = switchedFromProvider
        self.status = status
        self.assistantText = assistantText
        self.errorText = errorText
        self.failedPatch = failedPatch
        self.createdAt = createdAt
        self.finishedAt = finishedAt
        self.usage = usage
        self.tools = tools
        self.artifacts = artifacts
    }
}

public struct DirectChatSummaryDTO: Codable, Equatable, Identifiable, Sendable {
    public private(set) var moveSaved: Bool?
    public private(set) var moveHeld: String?
    public private(set) var seen: Bool?
    public let id: String
    public let title: String
    public let project: String
    public let branch: String
    public let provider: AgentChatProvider
    public let modelId: String
    public let effort: String?
    public let providerLabel: String?
    public let pickerProvider: AgentChatProvider?
    public let posture: DirectChatPosture
    public let running: Bool
    public let lastStatus: String?
    public let changedFilesCount: Int
    public let mainDirtyFiles: [String]
    public let usage: DirectChatUsage?
    public let createdAt: String
    public let updatedAt: String
    public let sessionView: SessionView?

    public init(
        id: String,
        title: String,
        project: String,
        branch: String,
        provider: AgentChatProvider,
        modelId: String,
        effort: String? = nil,
        providerLabel: String? = nil,
        pickerProvider: AgentChatProvider? = nil,
        posture: DirectChatPosture,
        running: Bool,
        lastStatus: String? = nil,
        changedFilesCount: Int = 0,
        mainDirtyFiles: [String] = [],
        usage: DirectChatUsage? = nil,
        createdAt: String,
        updatedAt: String,
        sessionView: SessionView? = nil
    ) {
        self.id = id
        self.title = title
        self.project = project
        self.branch = branch
        self.provider = provider
        self.modelId = modelId
        self.effort = effort
        self.providerLabel = providerLabel
        self.pickerProvider = pickerProvider
        self.posture = posture
        self.running = running
        self.lastStatus = lastStatus
        self.changedFilesCount = changedFilesCount
        self.mainDirtyFiles = mainDirtyFiles
        self.usage = usage
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.sessionView = sessionView
    }
}

public extension DirectChatDiff {
    init(changedFiles: [String] = [], diffText: String = "", dirty: Bool = false) {
        self.init(changedFiles: changedFiles, diffText: diffText, dirty: dirty, unread: nil)
    }
}

public struct DirectChatsListResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let available: Bool
    public let problem: String?
    public let backgroundOn: Bool
    public let models: [DirectChatModelOption]
    public let threads: [DirectChatSummaryDTO]

    public init(
        version: Int = 1,
        available: Bool = true,
        problem: String? = nil,
        backgroundOn: Bool = false,
        models: [DirectChatModelOption] = [],
        threads: [DirectChatSummaryDTO] = []
    ) {
        self.version = version
        self.available = available
        self.problem = problem
        self.backgroundOn = backgroundOn
        self.models = models
        self.threads = threads
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        available = try c.decodeIfPresent(Bool.self, forKey: .available) ?? true
        problem = try c.decodeIfPresent(String.self, forKey: .problem)
        backgroundOn = try c.decodeIfPresent(Bool.self, forKey: .backgroundOn) ?? false
        models = try c.decodeIfPresent([DirectChatModelOption].self, forKey: .models) ?? []
        threads = try c.decode([DirectChatSummaryDTO].self, forKey: .threads)
    }
}

public struct DirectChatDetailResponse: Codable, Equatable, Sendable {
    public private(set) var opening: String?
    public struct QueueStatus: Codable, Equatable, Sendable {
        public let requestId: String?
        public let prompt: String?
        public let queuedAt: String?
        public let held: String?

        public init(requestId: String? = nil, prompt: String? = nil, queuedAt: String? = nil, held: String? = nil) {
            self.requestId = requestId
            self.prompt = prompt
            self.queuedAt = queuedAt
            self.held = held
        }
    }
    public let guardrails: DirectChatGuardrails?
    public let queuedSwitch: QueueStatus?
    public let queuedFollowUp: QueueStatus?
    public let version: Int
    public let room: String
    public let thread: DirectChatSummaryDTO
    public let turns: [DirectChatTurnDTO]
    public let attachments: [DirectChatArtifact]
    public let ships: [DirectChatShipSummary]
    public let diff: DirectChatDiffDTO
    public let sessionView: SessionView?
    public struct SlashCommand: Codable, Equatable, Sendable {
        public let name: String?
        public let usage: String?
        public let description: String?
        public let kind: String?
        public let opensInTerminal: Bool?
        public let argsHint: String?

        public init(
            name: String?,
            usage: String? = nil,
            description: String? = nil,
            kind: String? = nil,
            opensInTerminal: Bool? = nil,
            argsHint: String? = nil
        ) {
            self.name = name
            self.usage = usage
            self.description = description
            self.kind = kind
            self.opensInTerminal = opensInTerminal
            self.argsHint = argsHint
        }
    }
    public let slashCommands: [SlashCommand]?

    public init(
        version: Int = 1,
        room: String,
        thread: DirectChatSummaryDTO,
        turns: [DirectChatTurnDTO] = [],
        attachments: [DirectChatArtifact] = [],
        ships: [DirectChatShipSummary] = [],
        diff: DirectChatDiffDTO = DirectChatDiffDTO(),
        guardrails: DirectChatGuardrails? = nil,
        queuedSwitch: QueueStatus? = nil,
        queuedFollowUp: QueueStatus? = nil,
        sessionView: SessionView? = nil,
        slashCommands: [SlashCommand]? = nil
    ) {
        self.slashCommands = slashCommands
        self.guardrails = guardrails
        self.queuedSwitch = queuedSwitch
        self.queuedFollowUp = queuedFollowUp
        self.version = version
        self.room = room
        self.thread = thread
        self.turns = turns
        self.attachments = attachments
        self.ships = ships
        self.diff = diff
        self.sessionView = sessionView
    }
}

public struct DirectChatMessageReply: Codable, Equatable, Sendable {
    public struct QueuedFollowUp: Codable, Equatable, Sendable {
        public let requestId: String
        public let prompt: String
        public let queuedAt: String?

        public init(requestId: String, prompt: String, queuedAt: String? = nil) {
            self.requestId = requestId
            self.prompt = prompt
            self.queuedAt = queuedAt
        }
    }

    public let ok: Bool
    public let threadId: String?
    public let turnId: String?
    public let queued: Bool?
    public let queuedFollowUp: QueuedFollowUp?
    public let slashCommand: DirectChatSlashReceipt?
    public let room: String?
    public let error: String?
    public let code: String?

    public init(
        ok: Bool,
        threadId: String? = nil,
        turnId: String? = nil,
        queued: Bool? = nil,
        queuedFollowUp: QueuedFollowUp? = nil,
        slashCommand: DirectChatSlashReceipt? = nil,
        room: String? = nil,
        error: String? = nil,
        code: String? = nil
    ) {
        self.ok = ok
        self.threadId = threadId
        self.turnId = turnId
        self.queued = queued
        self.queuedFollowUp = queuedFollowUp
        self.slashCommand = slashCommand
        self.room = room
        self.error = error
        self.code = code
    }
}

public struct DirectChatShipPreview: Codable, Equatable, Sendable {
    public let version: Int
    public let threadId: String
    public let mode: String
    public let canAutoMerge: Bool
    public let autoMergeReason: String?
    public let termsDigest: String
    public let title: String
    public let goal: String
    public let baseSha: String
    public let branch: String
    public let changedFiles: [String]
    public let checkCommand: String?
    public let githubRepo: String?
    public let githubBase: String?
    public let mergeSummary: String

    public init(
        version: Int = 1,
        threadId: String,
        mode: String,
        canAutoMerge: Bool,
        autoMergeReason: String? = nil,
        termsDigest: String,
        title: String,
        goal: String,
        baseSha: String,
        branch: String,
        changedFiles: [String],
        checkCommand: String? = nil,
        githubRepo: String? = nil,
        githubBase: String? = nil,
        mergeSummary: String
    ) {
        self.version = version
        self.threadId = threadId
        self.mode = mode
        self.canAutoMerge = canAutoMerge
        self.autoMergeReason = autoMergeReason
        self.termsDigest = termsDigest
        self.title = title
        self.goal = goal
        self.baseSha = baseSha
        self.branch = branch
        self.changedFiles = changedFiles
        self.checkCommand = checkCommand
        self.githubRepo = githubRepo
        self.githubBase = githubBase
        self.mergeSummary = mergeSummary
    }
}

public struct DirectChatShippedResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let ship: DirectChatShipSummary?
    public let said: String?
    public let error: String?
    public let code: String?
}

public enum AgentChatRole: String, Codable, Sendable {
    case user
    case assistant
}

public struct AgentChatMessage: Codable, Equatable, Identifiable, Sendable {
    public fileprivate(set) var turnID: String?
    public fileprivate(set) var secretCard: DirectChatSecretCard?
    public fileprivate(set) var failedPatch: String?
    public let id: String
    public let role: AgentChatRole
    public var text: String
    public var tools: [AgentChatToolEvent]
    public var artifacts: [DirectChatArtifact]
    public var switchedFromProvider: AgentChatProvider?
    public let timestamp: Date
    public var isStreaming: Bool
    public var isError: Bool
    public var status: String
    public var usage: DirectChatUsage?

    public init(
        id: String = UUID().uuidString,
        role: AgentChatRole,
        text: String,
        tools: [AgentChatToolEvent] = [],
        artifacts: [DirectChatArtifact] = [],
        switchedFromProvider: AgentChatProvider? = nil,
        timestamp: Date = Date(),
        isStreaming: Bool = false,
        isError: Bool = false,
        status: String = "completed",
        usage: DirectChatUsage? = nil
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.tools = tools
        self.artifacts = artifacts
        self.switchedFromProvider = switchedFromProvider
        self.timestamp = timestamp
        self.isStreaming = isStreaming
        self.isError = isError
        self.status = status
        self.usage = usage
    }
}

public struct AgentChatGitDiff: Equatable, Sendable {
    public let changedFiles: [String]
    public let diffText: String
    public let dirty: Bool

    public init(changedFiles: [String] = [], diffText: String = "", dirty: Bool = false) {
        self.changedFiles = changedFiles
        self.diffText = diffText
        self.dirty = dirty
    }

    public init(dto: DirectChatDiffDTO) {
        self.changedFiles = dto.changedFiles
        self.diffText = dto.diffText
        self.dirty = dto.dirty
    }

    public var isEmpty: Bool { changedFiles.isEmpty && diffText.isEmpty && !dirty }
}

public struct AgentChatThread: Equatable, Identifiable, Sendable {
    public private(set) var moveSaved = false
    public package(set) var moveHeld: String?
    public private(set) var seen: Bool?
    public private(set) var opening: String?
    public let id: String
    public var title: String
    public let projectName: String
    public let branch: String
    public var provider: AgentChatProvider
    public var modelId: String
    public var effort: String?
    public var providerLabel: String?
    public var pickerProvider: AgentChatProvider?
    public var guardrails: DirectChatGuardrails?
    public var pendingStep: TurboRequest? { guardrails?.governed == true ? guardrails?.pending.first : nil }
    public var posture: DirectChatPosture
    public var running: Bool
    public var lastStatus: String?
    public var changedFilesCount: Int
    public var mainDirtyFiles: [String]
    public var usage: DirectChatUsage?
    private var renderedTurns: [DirectChatTurnDTO] = []
    private var detailRevision: String?
    public var messages: [AgentChatMessage] {
        didSet {
            renderedTurns = []
            detailRevision = nil
        }
    }

    public func matchesDetail(_ summary: DirectChatSummaryDTO) -> Bool {
        id == summary.id && detailRevision == summary.updatedAt && running == summary.running
            && lastStatus == summary.lastStatus && sessionView == summary.sessionView
            && provider == summary.provider && modelId == summary.modelId
    }
    public var attachments: [DirectChatArtifact]
    public var ships: [DirectChatShipSummary]
    public var sessionView: SessionView?
    public var slashCommands: [DirectChatDetailResponse.SlashCommand]
    public let createdAt: Date
    public var updatedAt: Date

    public init(
        id: String,
        title: String,
        projectName: String,
        branch: String = "",
        provider: AgentChatProvider,
        modelId: String? = nil,
        effort: String? = nil,
        posture: DirectChatPosture? = nil,
        guardrails: DirectChatGuardrails? = nil,
        running: Bool = false,
        lastStatus: String? = nil,
        changedFilesCount: Int = 0,
        mainDirtyFiles: [String] = [],
        usage: DirectChatUsage? = nil,
        messages: [AgentChatMessage] = [],
        attachments: [DirectChatArtifact] = [],
        ships: [DirectChatShipSummary] = [],
        sessionView: SessionView? = nil,
        slashCommands: [DirectChatDetailResponse.SlashCommand] = [],
        createdAt: Date = Date(),
        updatedAt: Date = Date()
    ) {
        self.id = id
        self.title = title
        self.projectName = projectName
        self.branch = branch
        self.provider = provider
        self.modelId = modelId ?? provider.defaultModelId
        self.effort = effort
        self.guardrails = guardrails
        self.posture = posture ?? DirectChatPosture.defaultFor(provider)
        self.running = running
        self.lastStatus = lastStatus
        self.changedFilesCount = changedFilesCount
        self.mainDirtyFiles = mainDirtyFiles
        self.usage = usage
        self.messages = messages
        self.attachments = attachments
        self.ships = ships
        self.sessionView = sessionView
        self.slashCommands = slashCommands
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(summary: DirectChatSummaryDTO, preserving existing: AgentChatThread? = nil) {
        self.moveSaved = summary.moveSaved == true
        self.moveHeld = summary.moveHeld
        self.seen = summary.seen
        self.opening = existing?.opening
        self.id = summary.id
        self.title = summary.title
        self.projectName = summary.project
        self.branch = summary.branch
        self.provider = summary.provider
        self.modelId = summary.modelId
        self.effort = summary.effort
        self.providerLabel = summary.providerLabel
        self.pickerProvider = summary.pickerProvider
        self.guardrails = existing?.provider == summary.provider ? existing?.guardrails : nil
        self.posture = summary.posture
        self.running = summary.running
        self.lastStatus = summary.lastStatus
        self.changedFilesCount = summary.changedFilesCount
        self.mainDirtyFiles = summary.mainDirtyFiles
        self.usage = summary.usage ?? existing?.usage
        self.messages = existing?.messages ?? []
        self.renderedTurns = existing?.renderedTurns ?? []
        self.detailRevision = existing?.detailRevision
        self.attachments = existing?.attachments ?? []
        self.ships = existing?.ships ?? []
        self.sessionView = summary.sessionView ?? existing?.sessionView
        self.slashCommands = existing?.slashCommands ?? []
        self.createdAt = DirectChatDateParser.parse(summary.createdAt) ?? existing?.createdAt ?? Date()
        self.updatedAt = DirectChatDateParser.parse(summary.updatedAt) ?? existing?.updatedAt ?? Date()
    }

    public init(detail: DirectChatDetailResponse, preserving existing: AgentChatThread? = nil) {
        self.seen = detail.thread.seen
        self.opening = detail.opening
        self.id = detail.thread.id
        self.title = detail.thread.title
        self.projectName = detail.thread.project
        self.branch = detail.thread.branch
        self.provider = detail.thread.provider
        self.modelId = detail.thread.modelId
        self.effort = detail.thread.effort
        self.providerLabel = detail.thread.providerLabel
        self.pickerProvider = detail.thread.pickerProvider
        self.guardrails = detail.guardrails
        self.posture = detail.thread.posture
        self.running = detail.thread.running
        self.lastStatus = detail.thread.lastStatus
        self.moveSaved = detail.thread.moveSaved == true
        self.moveHeld = detail.thread.moveHeld
        self.changedFilesCount = max(detail.thread.changedFilesCount, detail.diff.changedFiles.count)
        self.mainDirtyFiles = detail.thread.mainDirtyFiles
        self.usage = detail.thread.usage
        self.messages = Self.messagesFromTurns(detail.turns, preserving: existing?.id == detail.thread.id ? existing : nil)
        self.renderedTurns = detail.turns
        self.detailRevision = detail.thread.updatedAt
        self.attachments = detail.attachments
        self.ships = detail.ships
        self.sessionView = detail.sessionView
        self.slashCommands = detail.slashCommands ?? []
        self.createdAt = DirectChatDateParser.parse(detail.thread.createdAt) ?? Date()
        self.updatedAt = DirectChatDateParser.parse(detail.thread.updatedAt) ?? Date()
    }

    public var header: Self {
        var copy = self
        copy.messages = []
        return copy
    }

    public var unloaded: Self {
        var copy = header
        copy.attachments = []
        copy.ships = []
        copy.slashCommands = []
        copy.opening = nil
        return copy
    }

    public var detailBytes: Int {
        var bytes = messages.count * MemoryLayout<AgentChatMessage>.stride
        for message in messages {
            bytes += message.text.utf8.count
            for tool in message.tools { bytes += tool.detail.utf8.count + tool.name.utf8.count + 128 }
            bytes += message.artifacts.count * 256
        }
        for turn in renderedTurns { bytes += (turn.failedPatch?.utf8.count ?? 0) + 256 }
        return bytes + attachments.count * 256 + ships.count * 512 + slashCommands.count * 128
    }

    public var room: String { "direct-chat:\(id)" }

    public var agentName: String { providerLabel.flatMap { $0.isEmpty ? nil : $0 } ?? provider.displayName }

    public var pickerChoice: AgentChatProvider { pickerProvider ?? provider }

    public var relativeAge: String { Self.relativeAge(since: updatedAt) }

    public static func relativeAge(since updatedAt: Date) -> String {
        let secs = max(0, Int(Date().timeIntervalSince(updatedAt)))
        if secs < 60 { return "now" }
        if secs < 3600 { return "\(secs / 60)m" }
        if secs < 86_400 { return "\(secs / 3600)h" }
        return "\(secs / 86_400)d"
    }

    public static func messagesFromTurns(_ turns: [DirectChatTurnDTO], preserving existing: AgentChatThread? = nil) -> [AgentChatMessage] {
        let previous = existing?.renderedTurns ?? []
        var prefix = 0
        while prefix < min(previous.count, turns.count), previous[prefix] == turns[prefix] { prefix += 1 }
        if prefix == turns.count, prefix == previous.count, prefix > 0, let existing { return existing.messages }
        var out = prefix == 0 ? [] : existing?.messages ?? []
        if out.count > prefix * 2 { out.removeLast(out.count - prefix * 2) }
        out.reserveCapacity(turns.count * 2)
        let remaining = Dictionary(previous.indices.dropFirst(prefix).map { (previous[$0].id, $0) },
                                   uniquingKeysWith: { first, _ in first })
        for turn in turns.dropFirst(prefix) {
            if let index = remaining[turn.id], previous[index] == turn, let existing {
                out.append(existing.messages[index * 2])
                out.append(existing.messages[index * 2 + 1])
                continue
            }
            let created = DirectChatDateParser.parse(turn.createdAt) ?? Date()
            let finished = turn.finishedAt.flatMap(DirectChatDateParser.parse) ?? created
            out.append(AgentChatMessage(
                id: "\(turn.id)-user",
                role: .user,
                text: turn.userPrompt,
                switchedFromProvider: turn.switchedFromProvider,
                timestamp: created,
                isStreaming: false,
                isError: false,
                status: turn.status
            ))
            let isRunning = turn.status == "running"
            let isError = turn.status == "failed" || (turn.status == "interrupted" && turn.assistantText.isEmpty && (turn.errorText?.isEmpty == false))
            let displayText: String
            if !turn.assistantText.isEmpty {
                if let err = turn.errorText, !err.isEmpty, turn.status == "failed" {
                    displayText = "\(turn.assistantText)\n\n\(err)"
                } else {
                    displayText = turn.assistantText
                }
            } else if let err = turn.errorText, !err.isEmpty {
                displayText = err
            } else if turn.status == "failed", turn.failedPatch != nil {
                displayText = "The agent stopped before it could finish."
            } else {
                displayText = ""
            }
            var assistant = AgentChatMessage(
                id: "\(turn.id)-assistant",
                role: .assistant,
                text: displayText,
                tools: turn.tools,
                artifacts: turn.artifacts,
                switchedFromProvider: turn.switchedFromProvider,
                timestamp: finished,
                isStreaming: isRunning,
                isError: isError,
                status: turn.status,
                usage: turn.usage
            )
            assistant.turnID = turn.id
            assistant.secretCard = turn.secretCard
            assistant.failedPatch = turn.failedPatch
            out.append(assistant)
        }
        return out
    }
}

public enum DirectChatDateParser {
    private static let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let plain = Date.ISO8601FormatStyle()

    public static func parse(_ iso: String) -> Date? {
        try? (iso.contains(".") ? fractional : plain).parse(iso)
    }

    public static func makeHex32RequestId() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }
}

public enum TurboDecision: String, Sendable { case allow, deny }
public enum TurboAction: String, Sendable { case pause, resume }

public extension ToolrollClient {
    private func turboPath(_ threadId: String) throws -> String {
        guard transport.isLocalSession, Self.isHex32ThreadId(threadId) else {
            throw ToolrollClientError.refused("Open this chat on the local Mac.")
        }
        return "/engine/direct-chats/\(threadId)"
    }

    func fetchDirectChatSteps(threadId: String, before: Int? = nil) async throws -> DirectChatStepsResponse {
        let path = try turboPath(threadId) + "/steps" + (before.map { "?before=\($0)" } ?? "")
        return try await send(makeRequest(path: path), as: DirectChatStepsResponse.self, allowRedirects: false)
    }

    func decideDirectChatStep(threadId: String, step: TurboRequest, decision: TurboDecision) async throws {
        guard step.id > 0, !step.digest.isEmpty, decision == .deny || TurboStepText(step).canAllow else {
            throw ToolrollClientError.refused("Toolroll can’t show the full input. Only Don’t allow is available.")
        }
        try await postTurbo(path: turboPath(threadId) + "/steps/\(step.id)",
                            fields: [("decision", decision.rawValue), ("digest", step.digest)])
    }

    func changeDirectChatTurbo(threadId: String, action: TurboAction) async throws {
        try await postTurbo(path: turboPath(threadId) + "/turbo", fields: [("action", action.rawValue)])
    }

    private func postTurbo(path: String, fields: [(String, String)]) async throws {
        guard case .localSession(let local) = transport else { throw ToolrollClientError.unauthenticated }
        let body = Self.formEncoded([("csrf", local.csrf)] + fields)
        let request = try makeRequest(path: path, method: "POST", body: Data(body.utf8), contentType: "application/x-www-form-urlencoded")
        let reply = try await send(request, as: DirectChatMutatedResponse.self, allowRedirects: false)
        guard reply.ok else { throw ToolrollClientError.refused(reply.error ?? "Toolroll couldn’t confirm the change.") }
    }
}
