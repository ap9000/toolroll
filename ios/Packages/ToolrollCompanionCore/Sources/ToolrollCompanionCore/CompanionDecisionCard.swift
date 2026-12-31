import struct ToolrollShared.StepRecovery
import Foundation
import ToolrollShared

// MARK: - Decision card contract (optional `decision` on `ApprovalTerms`)

public enum DecisionRiskLevel: String, Codable, Equatable, Hashable, Sendable {
    case low
    case medium
    case high
    case other

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = DecisionRiskLevel(rawValue: raw) ?? .other
    }

    public var spokenWord: String {
        switch self {
        case .low: return "low"
        case .medium: return "medium"
        case .other: return "unknown"
        case .high: return "high"
        }
    }
}

public enum DecisionRecommendation: String, Codable, Equatable, Hashable, Sendable {
    case approve
    case replan
    case other

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = DecisionRecommendation(rawValue: raw) ?? .other
    }
}

public struct ApprovalDecision: Codable, Equatable, Sendable {
    public struct Agents: Codable, Equatable, Sendable {
        public let plan: String?
        public let build: String?
        public let review: String?

        public init(plan: String? = nil, build: String? = nil, review: String? = nil) {
            self.plan = plan
            self.build = build
            self.review = review
        }
    }

    public struct Risk: Codable, Equatable, Sendable {
        public let reach: DecisionRiskLevel
        public let undo: DecisionRiskLevel
        public let proof: DecisionRiskLevel
        public let secrets: DecisionRiskLevel

        /// Unknown levels need the same visibility as other non-routine terms.
        public var notable: [(label: String, level: DecisionRiskLevel)] {
            [
                ("Change scope", reach),
                ("Rollback risk", undo),
                ("Verification risk", proof),
                ("Sensitive access", secrets),
            ].filter { $0.1 != .low }
        }

        public init(
            reach: DecisionRiskLevel,
            undo: DecisionRiskLevel,
            proof: DecisionRiskLevel,
            secrets: DecisionRiskLevel
        ) {
            self.reach = reach
            self.undo = undo
            self.proof = proof
            self.secrets = secrets
        }
    }

    public struct Waiting: Codable, Equatable, Sendable {
        public let index: Int
        public let total: Int

        public init(index: Int, total: Int) {
            self.index = index
            self.total = total
        }
    }

    public let question: String
    public let from: String?
    public let summary: [String]
    public let planSteps: Int?
    public let planFiles: Int?
    public let agents: Agents
    public let estimateMinutes: Int?
    public let risk: Risk
    public let unusual: [String]
    public let recommended: DecisionRecommendation
    public let waiting: Waiting?

    private enum CodingKeys: String, CodingKey {
        case question, from, summary, planSteps, planFiles, agents, estimateMinutes, risk, unusual, recommended, waiting
    }

    public init(
        question: String,
        from: String? = nil,
        summary: [String] = [],
        planSteps: Int? = nil,
        planFiles: Int? = nil,
        agents: Agents = Agents(),
        estimateMinutes: Int? = nil,
        risk: Risk,
        unusual: [String] = [],
        recommended: DecisionRecommendation = .approve,
        waiting: Waiting? = nil
    ) {
        self.question = question
        self.from = from
        self.summary = summary
        self.planSteps = planSteps
        self.planFiles = planFiles
        self.agents = agents
        self.estimateMinutes = estimateMinutes
        self.risk = risk
        self.unusual = unusual
        self.recommended = recommended
        self.waiting = waiting
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        question = try c.decode(String.self, forKey: .question)
        from = try c.decodeIfPresent(String.self, forKey: .from)
        summary = try c.decodeIfPresent([String].self, forKey: .summary) ?? []
        planSteps = try c.decodeIfPresent(Int.self, forKey: .planSteps)
        planFiles = try c.decodeIfPresent(Int.self, forKey: .planFiles)
        agents = try c.decodeIfPresent(Agents.self, forKey: .agents) ?? Agents()
        estimateMinutes = try c.decodeIfPresent(Int.self, forKey: .estimateMinutes)
        risk = try c.decode(Risk.self, forKey: .risk)
        unusual = try c.decodeIfPresent([String].self, forKey: .unusual) ?? []
        recommended = try c.decodeIfPresent(DecisionRecommendation.self, forKey: .recommended) ?? .approve
        waiting = try c.decodeIfPresent(Waiting.self, forKey: .waiting)
    }

    /// `"from <planner>"`, or `nil` when no planner ran.
    public var fromLine: String? {
        guard let trimmed = from?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        return "from \(trimmed)"
    }

    /// Up to 3 non-empty summary bullets.
    public var summaryBullets: [String] {
        Array(
            summary
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .prefix(3)
        )
    }

    /// `"<build> builds → <review> reviews · ~N min"`, omitting any parts that are null or empty.
    public var executionLine: String? {
        let buildWord = agents.build?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .nonEmpty
            .map { "\($0) builds" }
        let reviewWord = agents.review?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .nonEmpty
            .map { "\($0) reviews" }
        let flow = [buildWord, reviewWord].compactMap { $0 }.joined(separator: " → ")
        let estimateWord: String? = if let minutes = estimateMinutes, minutes > 0 { "~\(minutes) min" } else { nil }
        let parts = [flow.nonEmpty, estimateWord].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// `"1 of N waiting"` when this card has a position in the waiting deck.
    public var waitingLine: String? {
        guard let waiting, waiting.index > 0, waiting.total > 0 else { return nil }
        return "\(waiting.index) of \(waiting.total) waiting"
    }

    /// Optional `"4 steps · 3 files"` summary for the collapsed full-plan disclosure.
    public var planScopeLine: String? {
        var parts: [String] = []
        if let steps = planSteps, steps > 0 {
            parts.append(steps == 1 ? "1 step" : "\(steps) steps")
        }
        if let files = planFiles, files > 0 {
            parts.append(files == 1 ? "1 file" : "\(files) files")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}

// MARK: - Companion `ApprovalTerms`, `StepCard`, `StepCards` (carrying optional `decision`)

public struct ApprovalTerms: Codable, Equatable, Sendable {
    public typealias Decision = ApprovalDecision

    public struct Row: Codable, Equatable, Sendable {
        public let label: String
        public let words: String
        public let lines: [String]

        public init(label: String, words: String, lines: [String] = []) {
            self.label = label
            self.words = words
            self.lines = lines
        }
    }

    public struct Usual: Codable, Equatable, Sendable {
        public let label: String
        public let words: String

        public init(label: String, words: String) {
            self.label = label
            self.words = words
        }
    }

    public let reading: PlanReading?
    public let key: String
    public let revision: String?
    public let rows: [ApprovalTerms.Row]
    public let warnings: [String]
    public let usualLabel: String
    public let usual: [ApprovalTerms.Usual]
    public let decision: ApprovalDecision?

    public init(
        reading: PlanReading? = nil,
        key: String,
        revision: String? = nil,
        rows: [ApprovalTerms.Row] = [],
        warnings: [String] = [],
        usualLabel: String,
        usual: [ApprovalTerms.Usual] = [],
        decision: ApprovalDecision? = nil
    ) {
        self.reading = reading
        self.key = key
        self.revision = revision
        self.rows = rows
        self.warnings = warnings
        self.usualLabel = usualLabel
        self.usual = usual
        self.decision = decision
    }

    /// Consent-critical terms that must stay visible above Approve on the iPhone Decision Card:
    /// warnings/unusual flags (deduplicated), revision/amendment notes, and every cost/access/deviation/revision-change row.
    /// Only routine settings (`usual`) and full step-by-step plan prose stay folded behind "See the full plan".
    public struct ConsentSurface: Equatable, Sendable {
        public let warnings: [String]
        public let revision: String?
        public let rows: [ApprovalTerms.Row]

        public var hasVisibleTerms: Bool {
            !warnings.isEmpty || revision != nil || !rows.isEmpty
        }
    }

    private static let summaryOnlyLabels: Set<String> = [
        "goal", "done when", "done", "verify", "agent", "why model", "sized by",
    ]

    public func consentSurface(decision: ApprovalDecision?) -> ConsentSurface {
        var combinedWarnings: [String] = []
        var seen = Set<String>()
        for line in (decision?.unusual ?? []) + warnings {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            combinedWarnings.append(trimmed)
        }
        let rev = revision?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRevision = (rev?.isEmpty == false) ? rev : nil
        let consentRows = rows.filter { row in
            let lowerLabel = row.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let lowerWords = row.words.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            // Revision limit diffs ("was …, now …") are always consent-critical regardless of label.
            if lowerWords.hasPrefix("was ") { return true }
            return !Self.summaryOnlyLabels.contains(lowerLabel)
        }
        return ConsentSurface(warnings: combinedWarnings, revision: cleanRevision, rows: consentRows)
    }
}

public struct StepCard: Codable, Equatable, Sendable, Identifiable {
    public var id: String { key.rawValue + ":" + label }
    public let key: StepKey
    public let label: String
    public let state: StepState
    public let mark: StepMark
    public let sentence: String
    public let at: String?
    public let needsYou: Bool
    public let inChain: Bool
    public let agent: StepAgent?
    public let startedAt: String?
    public let latestStartedAt: String?
    public let finishedAt: String?
    public let costUsd: Double?
    public let runs: [Int]
    public let terms: ApprovalTerms?

    public init(
        key: StepKey,
        label: String,
        state: StepState,
        mark: StepMark,
        sentence: String,
        at: String? = nil,
        needsYou: Bool,
        inChain: Bool,
        agent: StepAgent? = nil,
        startedAt: String? = nil,
        latestStartedAt: String? = nil,
        finishedAt: String? = nil,
        costUsd: Double? = nil,
        runs: [Int] = [],
        terms: ApprovalTerms? = nil
    ) {
        self.key = key
        self.label = label
        self.state = state
        self.mark = mark
        self.sentence = sentence
        self.at = at
        self.needsYou = needsYou
        self.inChain = inChain
        self.agent = agent
        self.startedAt = startedAt
        self.latestStartedAt = latestStartedAt
        self.finishedAt = finishedAt
        self.costUsd = costUsd
        self.runs = runs
        self.terms = terms
    }
}

public extension StepCard {
    enum Stage: Equatable, Sendable {
        case finished, current, paused, offline, waiting, skipped, failed, unavailable, pending
    }

    /// A check failure can arrive before an older stage snapshot is replaced.
    func stage(check: WorkCheck?, paused: Bool, offline: Bool) -> Stage {
        if key == .checks, check == .failed { return .failed }
        if key == .checks, check != nil { return .unavailable }
        if mark == .stuck { return .failed }
        if state == .skipped || mark == .skipped { return .skipped }
        if state == .done { return .finished }
        guard state == .current || state == .stuck || mark == .live else { return .pending }
        if offline { return .offline }
        if paused { return .paused }
        if needsYou || mark == .wait || mark == .needs { return .waiting }
        return .current
    }
}

public struct TaskMessage: Codable, Equatable, Sendable {
    public let answer: Bool
    public let text: String
    public let agent: String?
    public let receipt: String
}

public struct AgentQuestion: Codable, Equatable, Sendable {
    public let id: Int
    public let run: Int
    public let text: String
    public let agent: String?
    public let digest: String
    public let closed: String?
}

public struct FindingGroup: Identifiable, Sendable {
    public var id: Int { representative.id }
    public private(set) var representative: StepFinding
    public private(set) var severity: String?
    public private(set) var count = 1

    public static func groups(_ rows: [StepFinding]) -> [Self] {
        func rank(_ severity: String?) -> Int {
            ["LOW", "MEDIUM", "HIGH"].firstIndex(of: severity?.uppercased() ?? "") ?? -1
        }
        var groups = [Self]()
        var indices = [[String]: Int]()
        for one in rows {
            let key = [one.file ?? "", String(one.line ?? 0), one.summary.lowercased()]
            guard let index = indices[key] else {
                indices[key] = groups.count
                groups.append(Self(representative: one, severity: one.severity))
                continue
            }
            let shown = groups[index].representative
            if (one.state == "with-person" ? 1 : 0, rank(one.severity)) > (shown.state == "with-person" ? 1 : 0, rank(shown.severity)) {
                groups[index].representative = one
            }
            if rank(one.severity) > rank(groups[index].severity) { groups[index].severity = one.severity }
            groups[index].count += 1
        }
        return groups.sorted { $0.representative.state == "with-person" && $1.representative.state != "with-person" }
    }
}

public struct ResultAsk: Codable, Hashable, Sendable {
    public static func requiresPasskeySetup(_ act: String) -> Bool {
        ["accept", "decide", "review", "checks", "fix"].contains(act)
    }

    public let act, label, sentence: String
    public let reply, changed, head, digest: String?
    public let attempt, run: Int?
    public let source, pass: String?
}

/// Two Macs can have tasks with the same ID.
public struct AnswerToSendBack: Equatable, Sendable {
    private let scope, task: String
    public let note: String

    public init?(scope: String?, task: String, note: String) {
        guard let scope else { return nil }
        self.scope = scope
        self.task = task
        self.note = note
    }

    public func matches(scope: String?, task: String) -> Bool {
        self.scope == scope && self.task == task
    }
}

public struct StepCards: Codable, Equatable, Sendable {
    public let leadAnswers: [LeadAnswered]?
    public private(set) var resultAsk: ResultAsk?
    public private(set) var earlier: [Int]?
    public var decisions: [StepFinding] { findings?.filter { $0.state == "with-person" } ?? [] }
    public private(set) var decisionRun: Int?
    public private(set) var taskReplies: Bool?
    public private(set) var agentQuestion: AgentQuestion?
    public struct Release: Codable, Equatable, Sendable {
        public let id: Int
        public let reason: String
        public let digest: String
    }
    public private(set) var releasable: Release?
    public struct StopCheck: Codable, Equatable, Sendable {
        public let run: Int
        public let digest: String
    }
    public private(set) var recheck: StopCheck?
    public private(set) var holdReason: String?
    public private(set) var ruleProject: String?
    public private(set) var scopedHolds: Bool?
    // Older hosts also returned project deletion locks as ordinary pauses.
    public var scopedRelease: Release? { scopedHolds == true ? releasable : nil }
    public var phoneHold: StepHeld? { releasable.map { StepHeld(id: $0.id, reason: $0.reason) } ?? (taskReplies == true ? nil : held) }
    public private(set) var opening: String?
    public let version: Int
    public let task: StepTask
    public let chain: StepChain
    public internal(set) var headline: String?
    public private(set) var fileOverlap: String?
    public private(set) var setup: ChosenSetup?
    /// What holds a waiting task up, with the tasks it names as links (nil from an older Mac).
    public private(set) var waitsFor: [LinkedWords]?
    public let liveRun: Int?
    public let latestRun: Int?
    public let familyBuilds: [Int]?
    public let models: [StepModel]?
    public let cards: [StepCard]?
    public let review: StepReview?
    public let shell: StepShell?
    public let failure: StepFailure?
    public let waiting: StepWaiting?
    public let held: StepHeld?
    public private(set) var recovery: StepRecovery?
    public let retry: StepRetry?
    public let planStopped: StepPlanStopped?
    public let plan: PlanAsk?
    public let planQueued: Bool?
    public let approval: StepApproval?
    public let scopeDigest: String?
    public let agentChoices: TaskAgentChoices?
    public let pendingAgentChange: PendingAgentChange?
    public let landing: StepLanding?
    public let check: WorkCheck?
    public let runChecks: RunChecksOffer?
    public let behindMain: BehindMain?
    /// The findings sent to this task (newest first; nil from an older Mac).
    public let findings: [StepFinding]?
    /// The stopped attempt Resume names (nil: nothing stopped waits, or an older Mac).
    public let stopped: StepStopped?
    /// Present when this task was moved to the Roadmap (read-only on Mac/iOS). Absent otherwise.
    public let movedToRoadmap: StepMovedToRoadmap?
    public let room: String?
    public let passkey: StepPasskeyHints?
    public let finish: StepFinish?
    public let question: StepQuestion?
    public let messages: [TaskMessage]?
    public private(set) var liveProgress: StepLiveProgress?
    public let steer: StepSteer?

    public init(
        leadAnswers: [LeadAnswered]? = nil,
        version: Int = 1,
        task: StepTask,
        chain: StepChain,
        headline: String? = nil,
        liveRun: Int? = nil,
        latestRun: Int? = nil,
        familyBuilds: [Int]? = nil,
        models: [StepModel]? = nil,
        cards: [StepCard]? = nil,
        review: StepReview? = nil,
        shell: StepShell? = nil,
        failure: StepFailure? = nil,
        waiting: StepWaiting? = nil,
        held: StepHeld? = nil,
        retry: StepRetry? = nil,
        planStopped: StepPlanStopped? = nil,
        plan: PlanAsk? = nil,
        planQueued: Bool? = nil,
        approval: StepApproval? = nil,
        scopeDigest: String? = nil,
        agentChoices: TaskAgentChoices? = nil,
        pendingAgentChange: PendingAgentChange? = nil,
        landing: StepLanding? = nil,
        check: WorkCheck? = nil,
        runChecks: RunChecksOffer? = nil,
        behindMain: BehindMain? = nil,
        findings: [StepFinding]? = nil,
        stopped: StepStopped? = nil,
        movedToRoadmap: StepMovedToRoadmap? = nil,
        room: String? = nil,
        passkey: StepPasskeyHints? = nil,
        finish: StepFinish? = nil,
        question: StepQuestion? = nil,
        messages: [TaskMessage]? = nil,
        steer: StepSteer? = nil
    ) {
        self.leadAnswers = leadAnswers
        self.version = version
        self.task = task
        self.chain = chain
        self.headline = headline
        self.liveRun = liveRun
        self.latestRun = latestRun
        self.familyBuilds = familyBuilds
        self.models = models
        self.cards = cards
        self.review = review
        self.shell = shell
        self.failure = failure
        self.waiting = waiting
        self.held = held
        self.retry = retry
        self.planStopped = planStopped
        self.plan = plan
        self.planQueued = planQueued
        self.approval = approval
        self.scopeDigest = scopeDigest
        self.agentChoices = agentChoices
        self.pendingAgentChange = pendingAgentChange
        self.landing = landing
        self.check = check
        self.runChecks = runChecks
        self.behindMain = behindMain
        self.findings = findings
        self.stopped = stopped
        self.movedToRoadmap = movedToRoadmap
        self.room = room
        self.passkey = passkey
        self.finish = finish
        self.question = question
        self.messages = messages
        self.steer = steer
    }

    public var waitingTerms: ApprovalTerms? {
        cards?.first(where: { $0.key == .approve && $0.terms != nil })?.terms
    }
}
