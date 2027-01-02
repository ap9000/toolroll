import struct ToolrollShared.StepRecovery
import Foundation
import ToolrollShared

public extension SpendSummary {
    var todayLabel: String? {
        guard todayUsd > 0 else { return nil }
        let amount = todayUsd < 0.01 ? "<$0.01" : String(format: "$%.2f", todayUsd)
        return (estimated == true ? "Estimated " : "") + amount + " today"
    }
}

public typealias TaskMovedToRoadmapInfo = ToolrollShared.StepMovedToRoadmap

public struct ConnectionProfile: Codable, Sendable, Equatable, Identifiable {
    public var id: String { name }
    public var name: String
    public var origin: String
    public var account: String
    public var token: String
    public var workspaceId: String?
    public var recoveryGeneration: String?
    public var label: String?
    public var isDemo: Bool

    public init(
        name: String,
        origin: String,
        account: String,
        token: String,
        workspaceId: String? = nil,
        recoveryGeneration: String? = nil,
        label: String? = nil,
        isDemo: Bool = false
    ) {
        self.name = name
        self.origin = origin
        self.account = account
        self.token = token
        self.workspaceId = workspaceId
        self.recoveryGeneration = recoveryGeneration
        self.label = label
        self.isDemo = isDemo
    }

    public var displayTitle: String {
        if let label, !label.isEmpty { return label }
        return name
    }
}

public enum TaskStatusTone: String, Codable, Sendable, Equatable {
    case needs
    case running
    case queued
    case finished
    case failed
    case unknown

    public init(workTone tone: String, token: String) {
        switch token {
        case "cancelled", "assignment-cancelled", "complete", "assignment-complete", "archived", "moved-to-roadmap", "assignment-moved-to-roadmap": self = .finished
        case "failed", "assignment-failed": self = .failed
        default:
            switch tone {
            case "attention": self = .needs
            case "live": self = .running
            case "problem": self = .failed
            case "done": self = .finished
            case "ready": self = token == "assignment-ready-to-check" ? .needs : .queued
            case "muted", "neutral": self = .queued
            default: self = TaskStatusTone(fromWire: token)
            }
        }
    }

    public init(fromWire raw: String) {
        switch raw.lowercased() {
        case "needs", "need", "decide", "decision", "approval", "waiting-you", "needs_you", "needs-you", "ink":
            self = .needs
        case "running", "live", "active", "working", "blue", "planning", "building", "checking", "checks-running", "reviewing", "review-pending":
            self = .running
        case "queued", "waiting", "pending", "muted":
            self = .queued
        case "finished", "done", "good", "ok", "accepted", "merged", "green":
            self = .finished
        case "failed", "bad", "error", "danger", "stopped", "red":
            self = .failed
        default:
            self = TaskStatusTone(rawValue: raw.lowercased()) ?? .unknown
        }
    }

    public init(from decoder: Decoder) throws {
        if let raw = try? decoder.singleValueContainer().decode(String.self) {
            self = TaskStatusTone(fromWire: raw)
            return
        }
        if let obj = try? decoder.container(keyedBy: ObjKeys.self) {
            let token = (try? obj.decodeIfPresent(String.self, forKey: .token)) ?? ""
            let tone = (try? obj.decodeIfPresent(String.self, forKey: .tone)) ?? ""
            let label = (try? obj.decodeIfPresent(String.self, forKey: .label)) ?? ""
            let first = !tone.isEmpty ? tone : (!token.isEmpty ? token : label)
            self = TaskStatusTone(fromWire: first)
            return
        }
        self = .unknown
    }

    private enum ObjKeys: String, CodingKey {
        case label, tone, token
    }
}

public extension TaskStatusTone {
    var workTone: WorkTone {
        switch self {
        case .needs: .needs
        case .running: .live
        case .finished: .done
        case .failed: .failed
        case .queued, .unknown: .neutral
        }
    }
}

public struct QuestionOption: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let consequence: String
    public let recommended: Bool
    public let reversible: Bool

    public init(id: String, label: String, consequence: String = "", recommended: Bool = false, reversible: Bool = true) {
        self.id = id
        self.label = label
        self.consequence = consequence
        self.recommended = recommended
        self.reversible = reversible
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, consequence, recommended, reversible
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = try c.decode(String.self, forKey: .label)
        consequence = (try? c.decodeIfPresent(String.self, forKey: .consequence)) ?? ""
        recommended = (try? c.decodeIfPresent(Bool.self, forKey: .recommended)) ?? false
        reversible = (try? c.decodeIfPresent(Bool.self, forKey: .reversible)) ?? true
    }
}

public struct TaskQuestion: Codable, Sendable, Equatable, Identifiable {
    public let id: Int
    public let text: String
    public let recap: String
    public let agent: String?
    public let options: [QuestionOption]

    public init(id: Int, text: String, recap: String = "", agent: String? = nil, options: [QuestionOption] = []) {
        self.id = id
        self.text = text
        self.recap = recap
        self.agent = agent
        self.options = options
    }
}

public struct NeedRow: Codable, Sendable, Equatable {
    public let id: String
    public var title: String? = nil
    public var project: String? = nil
    public var age: String? = nil
    public var action: NeedAction? = nil
    public var href: String? = nil

    public var turboThreadId: String? {
        let prefix = "/direct-chats/"
        guard id.hasPrefix("turbo:"), let path = action?.href ?? href, path.hasPrefix(prefix) else { return nil }
        let thread = String(path.dropFirst(prefix.count))
        return ToolrollClient.isHex32ThreadId(thread) ? thread : nil
    }
    public var at: String? = nil
    public let state: String
    public let ask: String?
    public let reason: String?
    public let line: String?
    public let question: TaskQuestion?
    public var agentQuote: AgentReportQuote? = nil

    public init(id: String, title: String? = nil, state: String = "", ask: String? = nil, reason: String? = nil, line: String? = nil, question: TaskQuestion? = nil, agentQuote: AgentReportQuote? = nil) {
        self.id = id
        self.title = title
        self.state = state
        self.ask = ask
        self.reason = reason
        self.line = line
        self.question = question
        self.agentQuote = agentQuote
    }
}

public struct WorkRow: Codable, Sendable, Equatable, Identifiable {
    public private(set) var seen: Bool?
    public let provider: String?
    public let id: String
    public let title: String
    public let href: String
    public let project: String?
    public let age: String
    public let status: TaskStatusTone
    public let word: String
    public let ask: String?
    public let chip: String?
    public let group: String
    public let rank: Int
    public let detail: String?
    public let problem: String?
    public let need: NeedRow?
    public private(set) var fileOverlap: String?
    public let archived: WorkRowArchived?
    public let waitsFor: [LinkedWords]?
    public let check: WorkCheck?
    public let movedToRoadmap: WorkRowMovedToRoadmap?
    public let host: String?

    public init(
        id: String,
        title: String,
        href: String = "",
        project: String? = nil,
        age: String = "",
        status: TaskStatusTone,
        word: String,
        ask: String? = nil,
        chip: String? = nil,
        group: String = "",
        rank: Int = 0,
        detail: String? = nil,
        problem: String? = nil,
        need: NeedRow? = nil,
        archived: WorkRowArchived? = nil,
        check: WorkCheck? = nil,
        movedToRoadmap: WorkRowMovedToRoadmap? = nil,
        waitsFor: [LinkedWords]? = nil,
        host: String? = nil,
        seen: Bool? = nil,
        provider: String? = nil
    ) {
        self.seen = seen
        self.provider = provider
        self.id = id
        self.title = title
        self.href = href
        self.project = project
        self.age = age
        self.status = status
        self.word = word
        self.ask = ask
        self.chip = chip
        self.group = group
        self.rank = rank
        self.detail = detail
        self.problem = problem
        self.need = need
        self.archived = archived
        self.check = check
        self.movedToRoadmap = movedToRoadmap
        self.waitsFor = waitsFor
        self.host = host
    }

    private struct WireWord: Decodable {
        let word: String
        let tone: String?
    }

    private struct WireStatus: Decodable {
        let label: String
        let tone: String
        let token: String?
    }

    enum CodingKeys: String, CodingKey {
        case seen, provider
        case id, title, href, project, age, status, word, ask, chip, group, rank, detail, problem, need, archived, fileOverlap, check, movedToRoadmap, waitsFor, host, computer, runnerHost
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(provider, forKey: .provider)
        try c.encodeIfPresent(seen, forKey: .seen)
        try c.encode(id, forKey: .id)
        try c.encode(title, forKey: .title)
        try c.encode(href, forKey: .href)
        try c.encodeIfPresent(project, forKey: .project)
        try c.encode(age, forKey: .age)
        try c.encode(status, forKey: .status)
        try c.encode(word, forKey: .word)
        try c.encodeIfPresent(ask, forKey: .ask)
        try c.encodeIfPresent(chip, forKey: .chip)
        try c.encode(group, forKey: .group)
        try c.encode(rank, forKey: .rank)
        try c.encodeIfPresent(detail, forKey: .detail)
        try c.encodeIfPresent(problem, forKey: .problem)
        try c.encodeIfPresent(need, forKey: .need)
        try c.encodeIfPresent(archived, forKey: .archived)
        try c.encodeIfPresent(fileOverlap, forKey: .fileOverlap)
        try c.encodeIfPresent(check, forKey: .check)
        try c.encodeIfPresent(movedToRoadmap, forKey: .movedToRoadmap)
        try c.encodeIfPresent(waitsFor, forKey: .waitsFor)
        try c.encodeIfPresent(host, forKey: .host)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        provider = try c.decodeIfPresent(String.self, forKey: .provider)
        seen = try c.decodeIfPresent(Bool.self, forKey: .seen)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? id
        href = try c.decodeIfPresent(String.self, forKey: .href) ?? "/t/\(id)"
        project = try c.decodeIfPresent(String.self, forKey: .project)
        age = try c.decodeIfPresent(String.self, forKey: .age) ?? ""
        group = try c.decodeIfPresent(String.self, forKey: .group) ?? ""
        rank = try c.decodeIfPresent(Int.self, forKey: .rank) ?? 0
        ask = try c.decodeIfPresent(String.self, forKey: .ask)
        chip = try c.decodeIfPresent(String.self, forKey: .chip)
        detail = try c.decodeIfPresent(String.self, forKey: .detail)
        problem = try c.decodeIfPresent(String.self, forKey: .problem)
        need = try? c.decodeIfPresent(NeedRow.self, forKey: .need)
        fileOverlap = try c.decodeIfPresent(String.self, forKey: .fileOverlap)
        archived = try? c.decodeIfPresent(WorkRowArchived.self, forKey: .archived)
        check = try c.decodeIfPresent(WorkCheck.self, forKey: .check)
        movedToRoadmap = try? c.decodeIfPresent(WorkRowMovedToRoadmap.self, forKey: .movedToRoadmap)
        waitsFor = try? c.decodeIfPresent([LinkedWords].self, forKey: .waitsFor)
        host = (try? c.decodeIfPresent(String.self, forKey: .host))
            ?? (try? c.decodeIfPresent(String.self, forKey: .computer))
            ?? (try? c.decodeIfPresent(String.self, forKey: .runnerHost))

        let wire = try? c.decode(WireStatus.self, forKey: .status)
        if let sObj = wire {
            status = TaskStatusTone(workTone: sObj.tone, token: sObj.token ?? group)
        } else if let sStr = try? c.decode(String.self, forKey: .status) {
            status = TaskStatusTone(fromWire: sStr)
        } else {
            status = TaskStatusTone(fromWire: group)
        }

        if let wObj = try? c.decode(WireWord.self, forKey: .word) {
            word = wObj.word
        } else if let wStr = try? c.decode(String.self, forKey: .word) {
            word = wStr
        } else {
            word = wire?.label ?? ""
        }
    }
}

public extension ProviderLimit {
    init(provider: String, plan: String? = nil, window: String, usedPercent: Double, reached: Bool, resetsAt: String? = nil) {
        self.init(provider: provider, plan: plan, window: window, usedPercent: usedPercent, reached: reached, resetsAt: resetsAt, observedAt: "")
    }

    var providerLabel: String {
        switch provider.lowercased() {
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "gemini": return "Gemini"
        default: return provider.prefix(1).uppercased() + provider.dropFirst()
        }
    }

    var windowLabel: String {
        switch window.lowercased() {
        case "seven_day", "weekly", "week": return "Weekly"
        case "five_hour", "5h": return "5-hour"
        case "five_hour_partner": return "5-hour (Claude & GPT via Antigravity)"
        case "seven_day_partner": return "Weekly (Claude & GPT via Antigravity)"
        case "one_day", "daily", "day": return "Daily"
        case "monthly", "month", "thirty_day": return "Monthly"
        default:
            let words = window.replacingOccurrences(of: "_", with: " ")
            return words.prefix(1).uppercased() + words.dropFirst()
        }
    }

    var planLabel: String? {
        guard let plan, !plan.isEmpty else { return nil }
        return plan.prefix(1).uppercased() + plan.dropFirst()
    }

    enum ResetState: Equatable, Sendable {
        case upcoming(Date)
        case passed(Date)
        case unknown
    }

    func resetState(now: Date = Date()) -> ResetState {
        guard let resetsAt, let date = RelativeTime.date(resetsAt) else { return .unknown }
        return date > now ? .upcoming(date) : .passed(date)
    }

    func isReachedNow(now: Date = Date()) -> Bool {
        guard reached else { return false }
        if case .passed = resetState(now: now) { return false }
        return true
    }

    var observedDate: Date? { RelativeTime.date(observedAt) }

    static func tightestPerProvider(_ all: [ProviderLimit]) -> [ProviderLimit] {
        var best: [String: ProviderLimit] = [:]
        for one in all {
            if one.provider == "gemini", one.window.hasSuffix("_partner") { continue }
            if let current = best[one.provider], (current.reached ? 101 : current.usedPercent) >= (one.reached ? 101 : one.usedPercent) { continue }
            best[one.provider] = one
        }
        return best.values.sorted { $0.provider < $1.provider }
    }
}

public struct AutomationTrigger: Codable, Sendable, Equatable, Identifiable {
    public let id: Int
    public let kind: String
    public let words: String
    public let state: String
    public let nextAt: String?
    public let lastAt: String?
    public let lastOutcome: String?
    public let failures: Int
    public let canPress: Bool
    public let canCheck: Bool
    public let label: String?
    public let questions: [String]?
    public let resumeRunsNow: Bool?

    public var isPaused: Bool { state == "paused" }
}

public struct Automation: Codable, Sendable, Equatable, Identifiable {
    public let id: Int
    public let name: String
    public let project: String?
    public let group: String
    public let starts: String
    public let nextAt: String?
    public let waiting: Int
    public let inProgress: Int
    public let trouble: String?
    public let triggers: [AutomationTrigger]

    public var runNowTrigger: AutomationTrigger? {
        triggers.first { $0.canCheck && !$0.isPaused }
    }

    public var resumeRunsNow: Bool { triggers.contains { $0.isPaused && ($0.resumeRunsNow ?? false) } }
    public var isPaused: Bool { !triggers.isEmpty && triggers.allSatisfy(\.isPaused) }
}

public struct AutomationsResponse: Codable, Sendable, Equatable {
    public let version: Int
    public let canAct: Bool
    public let automations: [Automation]

    public init(version: Int = 1, canAct: Bool = false, automations: [Automation] = []) {
        self.version = version
        self.canAct = canAct
        self.automations = automations
    }

    public static let demo = AutomationsResponse(automations: [
        Automation(id: 1, name: "Review returns", project: "Shop", group: "on", starts: "When you start it", nextAt: nil,
                   waiting: 0, inProgress: 0, trouble: nil, triggers: []),
    ])
}

public struct WorkGroupSummary: Codable, Sendable, Equatable {
    public let key: String
    public let label: String
    public let count: Int
}

public struct WorkNeedGroup: Codable, Sendable, Equatable {
    public let key: String
    public let label: String
    public let count: Int
    public let rows: [NeedRow]
}

public struct WorkRowsResponse: Codable, Sendable, Equatable {
    public let version: Int
    public let project: String?
    public let projectName: String
    public let needsCount: Int
    public let rows: [WorkRow]
    public let room: String
    public let spend: SpendSummary?
    public var groups: [WorkGroupSummary]? = nil
    public var needs: [WorkNeedGroup] = []
    public var next: String? = nil
    public var limits: [ProviderLimit]? = nil
    public var alerts: [Int]?
    public var alertBadge: Int? = nil
    public var forYou: ForYou? = nil

    enum CodingKeys: String, CodingKey {
        case version
        case project
        case projectName = "project_name"
        case needsCount = "needs_count"
        case rows
        case room
        case spend
        case groups, needs, next, limits, forYou, alertBadge, alerts
    }

    public init(
        version: Int = 1,
        project: String? = nil,
        projectName: String = "All projects",
        needsCount: Int = 0,
        rows: [WorkRow] = [],
        room: String = "home",
        spend: SpendSummary? = nil
    ) {
        self.version = version
        self.project = project
        self.projectName = projectName
        self.needsCount = needsCount
        self.rows = rows
        self.room = room
        self.spend = spend
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alt = try decoder.container(keyedBy: CamelKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        project = try c.decodeIfPresent(String.self, forKey: .project)
        projectName = (try? c.decodeIfPresent(String.self, forKey: .projectName))
            ?? (try? alt.decodeIfPresent(String.self, forKey: .projectName))
            ?? "All projects"
        needsCount = (try? c.decodeIfPresent(Int.self, forKey: .needsCount))
            ?? (try? alt.decodeIfPresent(Int.self, forKey: .needsCount))
            ?? 0
        rows = try c.decodeIfPresent([WorkRow].self, forKey: .rows) ?? []
        room = try c.decodeIfPresent(String.self, forKey: .room) ?? "home"
        spend = try c.decodeIfPresent(SpendSummary.self, forKey: .spend)
        groups = try? c.decodeIfPresent([WorkGroupSummary].self, forKey: .groups)
        needs = (try? c.decodeIfPresent([WorkNeedGroup].self, forKey: .needs)) ?? []
        next = try? c.decodeIfPresent(String.self, forKey: .next)
        limits = try? c.decodeIfPresent([ProviderLimit].self, forKey: .limits)
        alerts = try? c.decodeIfPresent([Int].self, forKey: .alerts)
        alertBadge = try c.decodeIfPresent(Int.self, forKey: .alertBadge)
        forYou = try? c.decodeIfPresent(ForYou.self, forKey: .forYou)
    }

    private enum CamelKeys: String, CodingKey {
        case projectName
        case needsCount
    }
}

public extension StepAgent {
    var displayLabel: String {
        if let model = modelChange ?? model, !model.isEmpty {
            return "\(provider) · \(model)"
        }
        return provider
    }
}

public extension StepModel {
    var displayLabel: String { "\(provider) · \(model)" }
}

extension TaskAgentChoice: @retroactive Hashable {
    public func hash(into hasher: inout Hasher) {
        hasher.combine(provider)
        hasher.combine(model)
    }

    public var formValue: String { "\(provider)|\(model)" }
}

public extension TaskAgentChoices {
    func forRole(_ role: String) -> [TaskAgentChoice] {
        switch role {
        case "plan": return plan
        case "build": return build
        default: return plan.filter { build.contains($0) }
        }
    }
}

public struct StepTermsRow: Codable, Sendable, Equatable {
    public let label: String
    public let words: String
    public let lines: [String]
}

public struct StepTerms: Codable, Sendable, Equatable {
    public let key: String
    public let revision: String?
    public let summary: String?
    public let rows: [StepTermsRow]
    public let warnings: [String]

    public init(key: String, revision: String? = nil, summary: String? = nil, rows: [StepTermsRow] = [], warnings: [String] = []) {
        self.key = key
        self.revision = revision
        self.summary = summary
        self.rows = rows
        self.warnings = warnings
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decodeIfPresent(String.self, forKey: .key) ?? ""
        revision = try c.decodeIfPresent(String.self, forKey: .revision)
        rows = try c.decodeIfPresent([StepTermsRow].self, forKey: .rows) ?? []
        warnings = try c.decodeIfPresent([String].self, forKey: .warnings) ?? []
        if let explicit = try c.decodeIfPresent(String.self, forKey: .summary), !explicit.isEmpty {
            summary = explicit
        } else if !rows.isEmpty {
            summary = rows.map { "\($0.label): \($0.words)" }.joined(separator: " · ")
        } else {
            summary = nil
        }
    }
}

public struct StepCard: Codable, Sendable, Equatable, Identifiable {
    public var id: String { key }
    public let key: String
    public let label: String
    public let state: String
    public let mark: String
    public let sentence: String
    public let at: String?
    public let needsYou: Bool
    public let inChain: Bool
    public let agent: StepAgent?
    public let costUsd: Double?
    public let runs: [Int]
    public let terms: StepTerms?

    public init(
        key: String,
        label: String,
        state: String,
        mark: String,
        sentence: String,
        at: String? = nil,
        needsYou: Bool = false,
        inChain: Bool = true,
        agent: StepAgent? = nil,
        costUsd: Double? = nil,
        runs: [Int] = [],
        terms: StepTerms? = nil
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
        self.costUsd = costUsd
        self.runs = runs
        self.terms = terms
    }

    enum CodingKeys: String, CodingKey {
        case key, label, state, mark, sentence, at, agent, runs, terms
        case needsYou = "needs_you"
        case inChain = "in_chain"
        case costUsd = "cost_usd"
    }

    private enum CamelKeys: String, CodingKey {
        case needsYou, inChain, costUsd
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alt = try decoder.container(keyedBy: CamelKeys.self)
        key = try c.decode(String.self, forKey: .key)
        label = try c.decode(String.self, forKey: .label)
        state = try c.decode(String.self, forKey: .state)
        mark = try c.decodeIfPresent(String.self, forKey: .mark) ?? ""
        sentence = try c.decodeIfPresent(String.self, forKey: .sentence) ?? ""
        at = try c.decodeIfPresent(String.self, forKey: .at)
        needsYou = (try? c.decodeIfPresent(Bool.self, forKey: .needsYou))
            ?? (try? alt.decodeIfPresent(Bool.self, forKey: .needsYou))
            ?? false
        inChain = (try? c.decodeIfPresent(Bool.self, forKey: .inChain))
            ?? (try? alt.decodeIfPresent(Bool.self, forKey: .inChain))
            ?? true
        agent = try c.decodeIfPresent(StepAgent.self, forKey: .agent)
        costUsd = (try? c.decodeIfPresent(Double.self, forKey: .costUsd))
            ?? (try? alt.decodeIfPresent(Double.self, forKey: .costUsd))
        runs = try c.decodeIfPresent([Int].self, forKey: .runs) ?? []
        terms = try c.decodeIfPresent(StepTerms.self, forKey: .terms)
    }
}

public struct StepTaskSummary: Codable, Sendable, Equatable {
    public let id: String
    public var root: String? = nil
    public let title: String
    public let project: String?
    public let state: String?
}

public struct ApprovalPlanDigest: Sendable, Equatable {
    public struct CheckItem: Sendable, Equatable, Identifiable {
        public var id: String { text }
        public let text: String
        public let badge: String?

        public init(text: String, badge: String? = nil) {
            self.text = text
            self.badge = badge
        }
    }

    public let goal: String?
    public let revision: String?
    public let addedFiles: [String]
    public let removedFiles: [String]
    public let changedFallback: String?
    public let agent: String?
    public let files: [String]
    public let checks: [CheckItem]
    public let wontTouch: String?
    public let extraTerms: [ApprovalTerm]

    public static func parse(from terms: [ApprovalTerm]) -> ApprovalPlanDigest {
        var goal: String?
        var revision: String?
        var addedFiles: [String] = []
        var removedFiles: [String] = []
        var changedFallback: String?
        var agent: String?
        var files: [String] = []
        var checks: [CheckItem] = []
        var wontTouch: String?
        var extraTerms: [ApprovalTerm] = []

        for term in terms {
            let key = term.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let val = term.words.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !val.isEmpty else { continue }

            switch key {
            case "goal":
                goal = val
            case "revision":
                revision = val
            case "changed":
                if let diff = parseFileDelta(val) {
                    addedFiles = diff.added
                    removedFiles = diff.removed
                } else {
                    changedFallback = val
                }
            case "agent":
                agent = val
            case "files":
                files = splitFileList(val)
            case "done when":
                checks = parseChecks(val)
            case "won't touch", "wont touch", "not", "boundaries":
                wontTouch = val
            default:
                extraTerms.append(term)
            }
        }

        return ApprovalPlanDigest(
            goal: goal,
            revision: revision,
            addedFiles: addedFiles,
            removedFiles: removedFiles,
            changedFallback: changedFallback,
            agent: agent,
            files: files,
            checks: checks,
            wontTouch: wontTouch,
            extraTerms: extraTerms
        )
    }

    private static func splitFileList(_ raw: String) -> [String] {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.lowercased().hasPrefix("only ") {
            cleaned = String(cleaned.dropFirst(5))
        }
        return cleaned
            .components(separatedBy: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private static func parseFileDelta(_ raw: String) -> (added: [String], removed: [String])? {
        let lower = raw.lowercased()
        guard let wasRange = lower.range(of: "was "),
              let nowRange = lower.range(of: ", now ", range: wasRange.upperBound..<lower.endIndex)
        else { return nil }
        let beforeStr = String(raw[wasRange.upperBound..<nowRange.lowerBound])
        let afterStr = String(raw[nowRange.upperBound...])
        let beforeList = splitFileList(beforeStr)
        let afterList = splitFileList(afterStr)
        guard !beforeList.isEmpty || !afterList.isEmpty else { return nil }
        let beforeSet = Set(beforeList)
        let afterSet = Set(afterList)
        let added = afterList.filter { !beforeSet.contains($0) }
        let removed = beforeList.filter { !afterSet.contains($0) }
        guard !added.isEmpty || !removed.isEmpty else { return nil }
        return (added, removed)
    }

    private static func parseChecks(_ raw: String) -> [CheckItem] {
        let lines = raw
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return lines.map { line in
            var text = line
            var badge: String? = nil
            let tagMap: [(suffix: String, badge: String)] = [
                ("(runs automatically)", "Auto"),
                ("(shown in a screenshot)", "Visual"),
                ("(seen in the changed files)", "Diff"),
                ("(checked manually)", "Manual"),
            ]
            for item in tagMap {
                if text.lowercased().hasSuffix(item.suffix) {
                    text = String(text.dropLast(item.suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                    badge = item.badge
                    break
                }
            }
            return CheckItem(text: Self.cleanCheckText(text), badge: badge)
        }
    }

    public static func cleanCheckText(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let range = text.range(of: #"^c\d+\s*[:\-\u{2014}]\s*"#, options: .regularExpression) {
            text = String(text[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return cleanFaceText(text)
    }

    public static func cleanFaceText(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let strippedPatterns = [
            #"--dangerously-skip-permissions"#,
            #"--approval-mode\s+\S+"#,
            #"\bworkspace-write\b"#,
            #"\bacceptEdits\b"#,
            #"Anthropic'?s sandbox runtime"#,
            #"/Users/[^\s,;)\]]+"#,
        ]
        for pattern in strippedPatterns {
            text = text.replacingOccurrences(of: pattern, with: "", options: [.regularExpression, .caseInsensitive])
        }
        text = text.replacingOccurrences(of: #"\s{2,}"#, with: " ", options: .regularExpression)
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var plainGoal: String? {
        guard let goal else { return nil }
        let cleaned = Self.cleanFaceText(goal)
        return cleaned.isEmpty ? nil : cleaned
    }

    public var elevatedScopeLine: String? {
        let joined = ([agent ?? ""] + extraTerms.map { "\($0.label) \($0.words)" }).joined(separator: " ").lowercased()
        let hasFullPermissions = joined.contains("full permissions")
            || joined.contains("dangerously-skip-permissions")
            || joined.contains("yolo")
            || joined.contains("without approval")
        let hasExtraNetwork = joined.contains("extra host")
            || joined.contains("open network")
            || joined.contains("any host")
            || joined.contains("local services allowed")
        if hasFullPermissions && hasExtraNetwork {
            return "Can run commands and reach extra hosts in this project copy"
        }
        if hasFullPermissions {
            return "Can run commands in this project copy"
        }
        if hasExtraNetwork {
            return "Can reach approved network hosts during this build"
        }
        return nil
    }
}

public struct TaskReviewAccept: Codable, Sendable, Equatable {
    public let owed: String?
    public let blockers: [String]
    public let needs: String?

    public init(owed: String? = nil, blockers: [String] = [], needs: String? = nil) {
        self.owed = owed
        self.blockers = blockers
        self.needs = needs
    }
}

public struct TaskReview: Codable, Sendable, Equatable {
    public let run: Int
    public let receipt: String
    public let source: String
    public let accept: TaskReviewAccept

    public init(run: Int, receipt: String, source: String, accept: TaskReviewAccept = TaskReviewAccept()) {
        self.run = run
        self.receipt = receipt
        self.source = source
        self.accept = accept
    }
}

public struct TaskFailure: Codable, Sendable, Equatable {
    public let line: String
    public let failedInARow: Int
    public let suggestion: String?
    public let agentSaid: [String]?

    enum CodingKeys: String, CodingKey {
        case line, suggestion
        case failedInARow = "failedInARow"
        case agentSaid = "agentSaid"
    }

    public init(line: String, failedInARow: Int = 1, suggestion: String? = nil, agentSaid: [String]? = nil) {
        self.line = line
        self.failedInARow = failedInARow
        self.suggestion = suggestion
        self.agentSaid = agentSaid
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        line = try c.decodeIfPresent(String.self, forKey: .line) ?? ""
        failedInARow = try c.decodeIfPresent(Int.self, forKey: .failedInARow) ?? 1
        suggestion = try c.decodeIfPresent(String.self, forKey: .suggestion)
        agentSaid = try c.decodeIfPresent([String].self, forKey: .agentSaid)
    }
}

public struct PlanStopped: Codable, Sendable, Equatable {
    public let incident: Int
    public let kind: String
    public let line: String
    public let problems: [String]?
    public let agentSaid: [String]?
    public let again: PlanAsk?

    public init(incident: Int, kind: String = "plan", line: String, problems: [String]? = nil, agentSaid: [String]? = nil, again: PlanAsk? = nil) {
        self.incident = incident
        self.kind = kind
        self.line = line
        self.problems = problems
        self.agentSaid = agentSaid
        self.again = again
    }
}

public struct StepCardsResponse: Codable, Sendable, Equatable {
    public var liveControls: LiveControls? {
        liveRun.map { LiveControls(run: $0, steer: steer, changes: liveProgress?.changes) }
    }

    public private(set) var opening: String?
    public let version: Int
    public private(set) var fileOverlap: String?
    public private(set) var setup: ChosenSetup?
    public var leadAnswers: [LeadAnswered]?
    public private(set) var waitsFor: [LinkedWords]?
    public let task: StepTaskSummary
    public let headline: String?
    public let liveRun: Int?
    public let liveProgress: StepLiveProgress?
    public let steer: StepSteer?
    public let latestRun: Int?
    public let models: [TaskStepModel]?
    public let scopeDigest: String?
    public let agentChoices: TaskAgentChoices?
    public let pendingAgentChange: PendingAgentChange?
    public let cards: [StepCard]
    public let review: TaskReview?
    public private(set) var finish: StepFinish? = nil
    public let failure: TaskFailure?
    public let planStopped: PlanStopped?
    public let plan: PlanAsk?
    public private(set) var recovery: StepRecovery?
    public let retry: RetryPins?
    public let held: TaskHold?
    public let question: TaskQuestion?
    public let check: WorkCheck?
    public let movedToRoadmap: StepMovedToRoadmap?

    enum CodingKeys: String, CodingKey {
        case opening
        case leadAnswers, recovery, version, task, headline, cards, review, finish, fileOverlap, setup, failure, plan, retry, held, question, models, scopeDigest, agentChoices, pendingAgentChange, check, movedToRoadmap, waitsFor
        case liveProgress, steer
        case liveRun = "live_run"
        case latestRun = "latest_run"
        case planStopped = "plan_stopped"
    }

    private enum CamelKeys: String, CodingKey { case liveRun, latestRun, planStopped }

    public init(
        version: Int = 1,
        task: StepTaskSummary,
        headline: String? = nil,
        liveRun: Int? = nil,
        liveProgress: StepLiveProgress? = nil,
        steer: StepSteer? = nil,
        latestRun: Int? = nil,
        models: [TaskStepModel]? = nil,
        scopeDigest: String? = nil,
        agentChoices: TaskAgentChoices? = nil,
        pendingAgentChange: PendingAgentChange? = nil,
        cards: [StepCard] = [],
        review: TaskReview? = nil,
        failure: TaskFailure? = nil,
        planStopped: PlanStopped? = nil,
        plan: PlanAsk? = nil,
        retry: RetryPins? = nil,
        held: TaskHold? = nil,
        question: TaskQuestion? = nil,
        check: WorkCheck? = nil,
        movedToRoadmap: StepMovedToRoadmap? = nil,
        waitsFor: [LinkedWords]? = nil
    ) {
        self.version = version
        self.task = task
        self.headline = headline
        self.liveRun = liveRun
        self.liveProgress = liveProgress
        self.steer = steer
        self.latestRun = latestRun
        self.models = models
        self.scopeDigest = scopeDigest
        self.agentChoices = agentChoices
        self.pendingAgentChange = pendingAgentChange
        self.cards = cards
        self.review = review
        self.failure = failure
        self.planStopped = planStopped
        self.plan = plan
        self.retry = retry
        self.held = held
        self.question = question
        self.check = check
        self.movedToRoadmap = movedToRoadmap
        self.waitsFor = waitsFor
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        recovery = try c.decodeIfPresent(StepRecovery.self, forKey: .recovery)
        opening = try c.decodeIfPresent(String.self, forKey: .opening)
        let alt = try decoder.container(keyedBy: CamelKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        task = try c.decode(StepTaskSummary.self, forKey: .task)
        headline = try c.decodeIfPresent(String.self, forKey: .headline)
        fileOverlap = try c.decodeIfPresent(String.self, forKey: .fileOverlap)
        liveProgress = try c.decodeIfPresent(StepLiveProgress.self, forKey: .liveProgress)
        steer = try c.decodeIfPresent(StepSteer.self, forKey: .steer)
        setup = try c.decodeIfPresent(ChosenSetup.self, forKey: .setup)
        leadAnswers = try? c.decodeIfPresent([LeadAnswered].self, forKey: .leadAnswers)
        liveRun = (try? c.decodeIfPresent(Int.self, forKey: .liveRun))
            ?? (try? alt.decodeIfPresent(Int.self, forKey: .liveRun))
        latestRun = (try? c.decodeIfPresent(Int.self, forKey: .latestRun))
            ?? (try? alt.decodeIfPresent(Int.self, forKey: .latestRun))
        models = try? c.decodeIfPresent([TaskStepModel].self, forKey: .models)
        scopeDigest = try? c.decodeIfPresent(String.self, forKey: .scopeDigest)
        agentChoices = try? c.decodeIfPresent(TaskAgentChoices.self, forKey: .agentChoices)
        pendingAgentChange = try? c.decodeIfPresent(PendingAgentChange.self, forKey: .pendingAgentChange)
        cards = (try? c.decodeIfPresent([StepCard].self, forKey: .cards)) ?? []
        review = try? c.decodeIfPresent(TaskReview.self, forKey: .review)
        finish = try? c.decodeIfPresent(StepFinish.self, forKey: .finish)
        failure = try? c.decodeIfPresent(TaskFailure.self, forKey: .failure)
        planStopped = (try? c.decodeIfPresent(PlanStopped.self, forKey: .planStopped))
            ?? (try? alt.decodeIfPresent(PlanStopped.self, forKey: .planStopped))
        plan = try? c.decodeIfPresent(PlanAsk.self, forKey: .plan)
        retry = try? c.decodeIfPresent(RetryPins.self, forKey: .retry)
        held = try? c.decodeIfPresent(TaskHold.self, forKey: .held)
        question = try? c.decodeIfPresent(TaskQuestion.self, forKey: .question)
        check = try c.decodeIfPresent(WorkCheck.self, forKey: .check)
        movedToRoadmap = try? c.decodeIfPresent(StepMovedToRoadmap.self, forKey: .movedToRoadmap)
        waitsFor = try? c.decodeIfPresent([LinkedWords].self, forKey: .waitsFor)
    }

    public func modelLabel(forPhase phase: String) -> String? {
        models?.first { $0.phase == phase }?.displayLabel
    }

    public var shownRunForCancel: Int? {
        latestRun ?? (cards.flatMap(\.runs) + [liveRun].compactMap { $0 }).max()
    }
}

public extension StepCard {
    var displayTone: TaskStatusTone {
        if mark == "stuck" || mark == "failed" || state == "failed" { return .failed }
        if needsYou || mark == "needs" { return .needs }
        if mark == "wait" || mark == "todo" { return .queued }
        switch state {
        case "done" where mark == "done": return .finished
        case "running", "working": return .running
        case "current" where mark == "live": return .running
        case "stuck": return .failed
        default: return .unknown
        }
    }
}

public extension WorkRow {
    var displayTone: TaskStatusTone {
        if status == .failed || check == .failed { return .failed }
        if check != nil { return .unknown }
        return status
    }

    func homeSummary(preview: String?) -> String? {
        if let question = need?.question?.text { return question }
        if check != nil || status == .failed { return problem }
        return problem ?? preview ?? need?.line ?? need?.reason ?? detail
    }

    func checkSummary(steps: StepCardsResponse?) -> (tone: TaskStatusTone, label: String) {
        let card = steps?.cards.first { $0.key == "checks" }
        if check == .failed || steps?.check == .failed || (card?.state == "stuck" && card?.mark == "stuck") {
            if let card, card.state == "stuck", card.sentence.contains(" failed · ") { return (.failed, card.sentence) }
            return (.failed, "Checks failed")
        }
        switch check ?? steps?.check {
        case .stale: return (.unknown, "Checks are out of date")
        case .unreadable: return (.unknown, "Checks couldn’t be read")
        case .some: return (.unknown, "Check status unknown")
        case nil: break
        }
        if let blocker = steps?.review?.accept.blockers.first { return (.needs, blocker) }
        guard let card, card.state == "done", card.mark == "done" else {
            return (.unknown, "Check status unknown")
        }
        guard let label = WorkCheck.passedLabel(card.sentence) else {
            return (.unknown, card.sentence.isEmpty ? "Check status unknown" : card.sentence)
        }
        return (.finished, label)
    }
}

public struct TaskPresence: Codable, Sendable, Equatable {
    public let viewers: [String]
    public let terminalController: String?
    public let terminalProgram: String?
    public let terminalViewers: Int

    public init(
        viewers: [String] = [],
        terminalController: String? = nil,
        terminalProgram: String? = nil,
        terminalViewers: Int = 0
    ) {
        self.viewers = viewers
        self.terminalController = terminalController
        self.terminalProgram = terminalProgram
        self.terminalViewers = terminalViewers
    }

    public var summary: String? {
        var parts: [String] = []
        if let ctrl = terminalController, !ctrl.isEmpty {
            let prog = terminalProgram ?? "terminal"
            parts.append("\(ctrl) typing in \(prog)")
        }
        if viewers.count == 1 {
            parts.append("\(viewers[0]) viewing")
        } else if viewers.count > 1 {
            parts.append("\(viewers[0]) +\(viewers.count - 1) viewing")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

public struct PresenceSnapshot: Codable, Sendable, Equatable {
    public let me: String
    public let tasks: [String: TaskPresence]
    public let owners: [String: String?]
    public let accounts: [String]

    public init(
        me: String = "",
        tasks: [String: TaskPresence] = [:],
        owners: [String: String?] = [:],
        accounts: [String] = []
    ) {
        self.me = me
        self.tasks = tasks
        self.owners = owners
        self.accounts = accounts
    }

    public var teammates: [String] {
        accounts.filter { $0 != me }
    }
}

public struct CandidatePublication: Codable, Sendable, Equatable {
    public let id: Int
    public let state: String
    public let prNumber: Int?
    public let prUrl: String?

    public init(id: Int, state: String, prNumber: Int? = nil, prUrl: String? = nil) {
        self.id = id
        self.state = state
        self.prNumber = prNumber
        self.prUrl = prUrl
    }
}

public struct HandoffCandidate: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let author: String
    public let createdAt: String
    public let files: [String]
    public let note: String
    public let stale: Bool
    public let promotedAt: String?
    public let promotedBy: String?
    public let runId: Int?
    public let branch: String?
    public let headCommit: String?
    public let checkStatus: String?
    public let liveCheckState: String?
    public let publication: CandidatePublication?
    public let canOpenPr: Bool

    public init(
        id: String,
        author: String,
        createdAt: String,
        files: [String] = [],
        note: String = "",
        stale: Bool = false,
        promotedAt: String? = nil,
        promotedBy: String? = nil,
        runId: Int? = nil,
        branch: String? = nil,
        headCommit: String? = nil,
        checkStatus: String? = nil,
        liveCheckState: String? = nil,
        publication: CandidatePublication? = nil,
        canOpenPr: Bool = false
    ) {
        self.id = id
        self.author = author
        self.createdAt = createdAt
        self.files = files
        self.note = note
        self.stale = stale
        self.promotedAt = promotedAt
        self.promotedBy = promotedBy
        self.runId = runId
        self.branch = branch
        self.headCommit = headCommit
        self.checkStatus = checkStatus
        self.liveCheckState = liveCheckState
        self.publication = publication
        self.canOpenPr = canOpenPr
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        author = try c.decode(String.self, forKey: .author)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        files = try c.decodeIfPresent([String].self, forKey: .files) ?? []
        note = try c.decodeIfPresent(String.self, forKey: .note) ?? ""
        stale = try c.decodeIfPresent(Bool.self, forKey: .stale) ?? false
        promotedAt = try c.decodeIfPresent(String.self, forKey: .promotedAt)
        promotedBy = try c.decodeIfPresent(String.self, forKey: .promotedBy)
        runId = try c.decodeIfPresent(Int.self, forKey: .runId)
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        headCommit = try c.decodeIfPresent(String.self, forKey: .headCommit)
        checkStatus = try c.decodeIfPresent(String.self, forKey: .checkStatus)
        liveCheckState = try c.decodeIfPresent(String.self, forKey: .liveCheckState)
        publication = try c.decodeIfPresent(CandidatePublication.self, forKey: .publication)
        canOpenPr = try c.decodeIfPresent(Bool.self, forKey: .canOpenPr) ?? false
    }
}

public struct CandidatesListResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let taskId: String
    public let currentBaseCommit: String?
    public let candidates: [HandoffCandidate]

    public init(ok: Bool = true, taskId: String, currentBaseCommit: String? = nil, candidates: [HandoffCandidate] = []) {
        self.ok = ok
        self.taskId = taskId
        self.currentBaseCommit = currentBaseCommit
        self.candidates = candidates
    }
}

public struct PromoteCandidateResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let taskId: String
    public let candidateId: String
    public let runId: Int?
    public let branch: String?
    public let headCommit: String?
}

public struct OpenCandidatePrResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let taskId: String
    public let candidateId: String
    public let runId: Int
    public let publication: CandidatePublication
}

public struct AssignPersonResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let taskId: String
    public let person: String
    public let warning: String?
}

public struct DiffTotals: Codable, Sendable, Equatable {
    public let files: Int
    public let added: Int
    public let removed: Int

    public init(files: Int, added: Int, removed: Int) {
        self.files = files
        self.added = added
        self.removed = removed
    }

    enum CodingKeys: String, CodingKey {
        case files, added, removed, additions, insertions, deletions
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        files = try c.decodeIfPresent(Int.self, forKey: .files) ?? 0
        added = (try? c.decodeIfPresent(Int.self, forKey: .additions))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .insertions))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .added))
            ?? 0
        removed = (try? c.decodeIfPresent(Int.self, forKey: .deletions))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .removed))
            ?? 0
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(files, forKey: .files)
        try c.encode(added, forKey: .additions)
        try c.encode(removed, forKey: .deletions)
    }
}

public struct DiffFileEntry: Codable, Sendable, Equatable, Identifiable {
    public var id: String { path }
    public let fileIndex: Int
    public let path: String
    public let added: Int?
    public let removed: Int?
    public let status: String?

    public init(fileIndex: Int = 0, path: String, added: Int? = nil, removed: Int? = nil, status: String? = nil) {
        self.fileIndex = fileIndex
        self.path = path
        self.added = added
        self.removed = removed
        self.status = status
    }

    enum CodingKeys: String, CodingKey {
        case file, path, added, removed, additions, insertions, deletions, status
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        fileIndex = try c.decodeIfPresent(Int.self, forKey: .file) ?? 0
        path = try c.decode(String.self, forKey: .path)
        added = (try? c.decodeIfPresent(Int.self, forKey: .additions))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .insertions))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .added))
        removed = (try? c.decodeIfPresent(Int.self, forKey: .deletions))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .removed))
        status = try c.decodeIfPresent(String.self, forKey: .status)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(fileIndex, forKey: .file)
        try c.encode(path, forKey: .path)
        try c.encodeIfPresent(added, forKey: .additions)
        try c.encodeIfPresent(removed, forKey: .deletions)
        try c.encodeIfPresent(status, forKey: .status)
    }
}

public struct ResultDiffResponse: Codable, Sendable, Equatable {
    public let version: Int
    public let task: String
    public let run: Int?
    public let totals: DiffTotals?
    public let files: [DiffFileEntry]
    public let problem: String?
    public let live: Bool?
    public private(set) var current: Bool? = nil

    public func homeChanges(task: String, run: Int) -> HomeChanges? {
        guard current != false, problem == nil, live != true else { return nil }
        return HomeChanges(task: task, expectedRun: run, sourceTask: self.task, run: self.run,
                           added: totals?.added, removed: totals?.removed)
    }

    enum CodingKeys: String, CodingKey {
        case version, task, run, totals, files, problem, live, current
    }

    public init(
        version: Int = 1,
        task: String,
        run: Int? = nil,
        totals: DiffTotals? = nil,
        files: [DiffFileEntry] = [],
        problem: String? = nil,
        live: Bool? = nil
    ) {
        self.version = version
        self.task = task
        self.run = run
        self.totals = totals
        self.files = files
        self.problem = problem
        self.live = live
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        task = try c.decodeIfPresent(String.self, forKey: .task) ?? ""
        run = try c.decodeIfPresent(Int.self, forKey: .run)
        totals = try c.decodeIfPresent(DiffTotals.self, forKey: .totals)
        files = try c.decodeIfPresent([DiffFileEntry].self, forKey: .files) ?? []
        problem = try c.decodeIfPresent(String.self, forKey: .problem)
        current = try c.decodeIfPresent(Bool.self, forKey: .current)
        live = try c.decodeIfPresent(Bool.self, forKey: .live)
    }
}

public typealias DiffResponse = ResultDiffResponse

public struct ResultDiffFileResponse: Codable, Sendable, Equatable {
    public let path: String
    public let hunks: [DiffHunk]

    public private(set) var lineCount: Int?
    public private(set) var linesTruncated = false
    public private(set) var meta: [String] = []

    public init(path: String, hunks: [DiffHunk] = []) {
        self.path = path
        self.hunks = hunks
    }

    private struct NestedFile: Decodable {
        let lineCount: Int?
        let meta: [String]?
        let path: String
        let hunks: [DiffHunk]
    }

    enum CodingKeys: String, CodingKey {
        case path, hunks, file, lineCount, linesTruncated, meta
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        linesTruncated = try c.decodeIfPresent(Bool.self, forKey: .linesTruncated) ?? false
        if let nested = try? c.decode(NestedFile.self, forKey: .file) {
            lineCount = nested.lineCount
            meta = nested.meta ?? []
            path = nested.path
            hunks = nested.hunks
        } else {
            lineCount = try c.decodeIfPresent(Int.self, forKey: .lineCount)
            meta = try c.decodeIfPresent([String].self, forKey: .meta) ?? []
            path = try c.decodeIfPresent(String.self, forKey: .path) ?? ""
            hunks = try c.decodeIfPresent([DiffHunk].self, forKey: .hunks) ?? []
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(lineCount, forKey: .lineCount)
        if linesTruncated { try c.encode(true, forKey: .linesTruncated) }
        if !meta.isEmpty { try c.encode(meta, forKey: .meta) }
        try c.encode(path, forKey: .path)
        try c.encode(hunks, forKey: .hunks)
    }
}

public struct StartRemoteTerminalResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let id: String
    public let branch: String
    public let program: String
    public let reused: Bool
    public let scratch: Bool?
    public let note: String?

    public init(ok: Bool, id: String, branch: String, program: String, reused: Bool, scratch: Bool? = nil, note: String? = nil) {
        self.ok = ok
        self.id = id
        self.branch = branch
        self.program = program
        self.reused = reused
        self.scratch = scratch
        self.note = note
    }
}

public struct LeadChatCard: Codable, Sendable, Equatable, Identifiable {
    public var workflowDraft: LeadWorkflowDraft?
    public let workflow: Bool?
    public let id: Int
    public let taskHeadline: String?
    public let taskCurrent: String?
    public let taskNeed: LeadTaskNeed?
    public let kind: String
    public let label: String
    public let state: String
    public let data: Bool
    public let card: ChatCard?
    public let lines: [String]
    public let setup: LeadSetup?
    public let crew: LeadCrewChange?
    public let sent: LeadSent?
    public let said: String?
    public let note: String?
    public let primary: LeadCardPrimary?
    public let dismissable: Bool
    public let links: [LeadChatLink]

    public init(
        id: Int,
        kind: String,
        label: String,
        state: String = "pending",
        data: Bool = false,
        lines: [String] = [],
        said: String? = nil,
        note: String? = nil,
        primary: LeadCardPrimary? = nil,
        dismissable: Bool = false,
        links: [LeadChatLink] = [], taskHeadline: String? = nil, taskCurrent: String? = nil, taskNeed: LeadTaskNeed? = nil, workflow: Bool? = nil,
        workflowDraft: LeadWorkflowDraft? = nil, setup: LeadSetup? = nil, crew: LeadCrewChange? = nil, sent: LeadSent? = nil
    ) {
        self.setup = setup
        self.crew = crew
        self.sent = sent
        self.workflowDraft = workflowDraft
        self.workflow = workflow
        self.id = id
        self.taskHeadline = taskHeadline
        self.taskCurrent = taskCurrent
        self.taskNeed = taskNeed
        self.kind = kind
        self.label = label
        self.state = state
        self.data = data
        self.card = nil
        self.lines = lines
        self.said = said
        self.note = note
        self.primary = primary
        self.dismissable = dismissable
        self.links = links
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        workflowDraft = try c.decodeIfPresent(LeadWorkflowDraft.self, forKey: .workflowDraft)
        workflow = try? c.decodeIfPresent(Bool.self, forKey: .workflow)
        setup = try? c.decodeIfPresent(LeadSetup.self, forKey: .setup)
        crew = try? c.decodeIfPresent(LeadCrewChange.self, forKey: .crew)
        sent = try? c.decodeIfPresent(LeadSent.self, forKey: .sent)
        taskHeadline = try? c.decodeIfPresent(String.self, forKey: .taskHeadline)
        taskCurrent = try? c.decodeIfPresent(String.self, forKey: .taskCurrent)
        taskNeed = try? c.decodeIfPresent(LeadTaskNeed.self, forKey: .taskNeed)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "card"
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? ""
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "pending"
        data = try c.decodeIfPresent(Bool.self, forKey: .data) ?? false
        card = data ? try? c.decodeIfPresent(ChatCard.self, forKey: .card) : nil
        lines = (try? c.decodeIfPresent([String].self, forKey: .lines)) ?? []
        said = try? c.decodeIfPresent(String.self, forKey: .said)
        note = try? c.decodeIfPresent(String.self, forKey: .note)
        primary = try? c.decodeIfPresent(LeadCardPrimary.self, forKey: .primary)
        dismissable = try c.decodeIfPresent(Bool.self, forKey: .dismissable) ?? false
        links = (try? c.decodeIfPresent([LeadChatLink].self, forKey: .links)) ?? []
    }
}

public struct LeadMessage: Codable, Sendable, Equatable, Identifiable {
    public let updateTitle: String?
    public let earlierUpdate: Bool?
    public let automatic: Bool?
    public private(set) var setup: JobSetup?
    public private(set) var crew: LeadMessageCrew?
    public let id: Int
    public let role: String
    public let text: String
    public let at: String?
    public let activity: String?
    public let work: LeadWork?
    public let pageRefs: [LeadPageRef]?
    public let cards: [LeadChatCard]
    public let ask: LeadChatAsk?

    enum CodingKeys: String, CodingKey {
        case setup, crew, pageRefs, id, role, text, at, createdAt, activity, work, cards, ask, automatic, updateTitle, earlierUpdate
    }

    public init(
        id: Int,
        role: String,
        text: String,
        at: String? = nil,
        activity: String? = nil,
        work: LeadWork? = nil,
        automatic: Bool? = nil, updateTitle: String? = nil, earlierUpdate: Bool? = nil,
        cards: [LeadChatCard] = [],
        ask: LeadChatAsk? = nil, pageRefs: [LeadPageRef]? = nil, setup: JobSetup? = nil, crew: LeadMessageCrew? = nil
    ) {
        self.setup = setup
        self.crew = crew
        self.id = id
        self.role = role
        self.text = text
        self.at = at
        self.activity = activity
        self.work = work
        self.automatic = automatic
        self.updateTitle = updateTitle
        self.earlierUpdate = earlierUpdate
        self.pageRefs = pageRefs
        self.cards = cards
        self.ask = ask
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        role = try c.decode(String.self, forKey: .role)
        setup = try? c.decodeIfPresent(JobSetup.self, forKey: .setup)
        crew = try? c.decodeIfPresent(LeadMessageCrew.self, forKey: .crew)
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        at = (try? c.decodeIfPresent(String.self, forKey: .at))
            ?? (try? c.decodeIfPresent(String.self, forKey: .createdAt))
        activity = try? c.decodeIfPresent(String.self, forKey: .activity)
        work = (try? c.decodeIfPresent(LeadWork.self, forKey: .work))?.readable
        updateTitle = try? c.decodeIfPresent(String.self, forKey: .updateTitle)
        earlierUpdate = try? c.decodeIfPresent(Bool.self, forKey: .earlierUpdate)
        automatic = try? c.decodeIfPresent(Bool.self, forKey: .automatic)
        pageRefs = try? c.decodeIfPresent([LeadPageRef].self, forKey: .pageRefs)
        cards = (try? c.decodeIfPresent([LeadChatCard].self, forKey: .cards)) ?? []
        ask = try? c.decodeIfPresent(LeadChatAsk.self, forKey: .ask)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(role, forKey: .role)
        try c.encodeIfPresent(setup, forKey: .setup)
        try c.encodeIfPresent(crew, forKey: .crew)
        try c.encode(text, forKey: .text)
        try c.encodeIfPresent(at, forKey: .at)
        try c.encodeIfPresent(activity, forKey: .activity)
        try c.encodeIfPresent(work, forKey: .work)
        try c.encodeIfPresent(automatic, forKey: .automatic)
        try c.encodeIfPresent(updateTitle, forKey: .updateTitle)
        try c.encodeIfPresent(earlierUpdate, forKey: .earlierUpdate)
        try c.encodeIfPresent(pageRefs, forKey: .pageRefs)
        if !cards.isEmpty { try c.encode(cards, forKey: .cards) }
        try c.encodeIfPresent(ask, forKey: .ask)
    }

    public var isOperator: Bool { role == "operator" || role == "user" }

    public static let takeBackWindowSeconds: TimeInterval = 60

    public var createdDate: Date? {
        guard let raw = at, !raw.isEmpty else { return nil }
        if raw == "now" { return Date() }
        let isoWithFraction = ISO8601DateFormatter()
        isoWithFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let parsed = isoWithFraction.date(from: raw) {
            return parsed
        }
        let isoPlain = ISO8601DateFormatter()
        isoPlain.formatOptions = [.withInternetDateTime]
        return isoPlain.date(from: raw)
    }

    public func takeBackRemainingSeconds(now: Date = Date()) -> Int {
        guard let sent = createdDate else { return 0 }
        let elapsed = now.timeIntervalSince(sent)
        if elapsed > Self.takeBackWindowSeconds { return 0 }
        if elapsed < 0 { return Int(Self.takeBackWindowSeconds) }
        return max(0, Int(ceil(Self.takeBackWindowSeconds - elapsed)))
    }
}

public struct LeadTakeBackResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let messageId: Int?
    public let restoredText: String?
    public let attachmentIds: [String]?
    public let said: String?
    public let error: String?

    public init(
        ok: Bool,
        messageId: Int? = nil,
        restoredText: String? = nil,
        attachmentIds: [String]? = nil,
        said: String? = nil,
        error: String? = nil
    ) {
        self.ok = ok
        self.messageId = messageId
        self.restoredText = restoredText
        self.attachmentIds = attachmentIds
        self.said = said
        self.error = error
    }
}

public struct LeadChatResponse: Codable, Sendable, Equatable {
    public private(set) var leadId: String?
    public private(set) var crew: LeadCrew?
    public private(set) var opening: String?
    public let version: Int
    public let room: String
    public let leadName: String
    public let canSend: Bool
    public let recovery: String?
    public let problem: String?
    public let busy: Bool
    public let pendingProposals: Int
    public let queued: [LeadQueuedMessage]
    public let messages: [LeadMessage]
    public let session: Int?
    public let earlier: [LeadEarlierConversation]
    public let past: LeadPastConversation?

    enum CodingKeys: String, CodingKey {
        case crew, leadId
        case opening
        case version, room, busy, messages, problem, recovery, session, queued, earlier, past
        case leadName = "lead_name"
        case canSend = "can_send"
        case pendingProposals = "pending_proposals"
    }

    private enum CamelKeys: String, CodingKey { case leadName, canSend, pendingProposals }

    public init(
        version: Int = 1,
        room: String = "chat",
        leadName: String = "Lead",
        canSend: Bool = true,
        recovery: String? = nil,
        problem: String? = nil,
        busy: Bool = false,
        pendingProposals: Int = 0,
        queued: [LeadQueuedMessage] = [],
        messages: [LeadMessage] = [],
        session: Int? = nil,
        earlier: [LeadEarlierConversation] = [],
        past: LeadPastConversation? = nil
    ) {
        self.session = session
        self.earlier = earlier
        self.past = past
        self.version = version
        self.room = room
        self.leadName = leadName
        self.canSend = canSend
        self.recovery = recovery
        self.problem = problem
        self.busy = busy
        self.pendingProposals = pendingProposals
        self.queued = queued
        self.messages = messages
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        leadId = try c.decodeIfPresent(String.self, forKey: .leadId)
        crew = try c.decodeIfPresent(LeadCrew.self, forKey: .crew)
        opening = try c.decodeIfPresent(String.self, forKey: .opening)
        let alt = try decoder.container(keyedBy: CamelKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        room = try c.decodeIfPresent(String.self, forKey: .room) ?? "chat"
        leadName = (try? c.decodeIfPresent(String.self, forKey: .leadName))
            ?? (try? alt.decodeIfPresent(String.self, forKey: .leadName))
            ?? "Lead"
        recovery = try? c.decodeIfPresent(String.self, forKey: .recovery)
        canSend = (try? c.decodeIfPresent(Bool.self, forKey: .canSend))
            ?? (try? alt.decodeIfPresent(Bool.self, forKey: .canSend))
            ?? false
        problem = try c.decodeIfPresent(String.self, forKey: .problem)
        busy = try c.decodeIfPresent(Bool.self, forKey: .busy) ?? false
        pendingProposals = (try? c.decodeIfPresent(Int.self, forKey: .pendingProposals))
            ?? (try? alt.decodeIfPresent(Int.self, forKey: .pendingProposals))
            ?? 0
        queued = (try? c.decodeIfPresent([LeadQueuedMessage].self, forKey: .queued)) ?? []
        messages = try c.decodeIfPresent([LeadMessage].self, forKey: .messages) ?? []
        session = try? c.decodeIfPresent(Int.self, forKey: .session)
        earlier = (try? c.decodeIfPresent([LeadEarlierConversation].self, forKey: .earlier)) ?? []
        past = try? c.decodeIfPresent(LeadPastConversation.self, forKey: .past)
    }
}

public struct LeadEarlierConversation: Codable, Sendable, Equatable, Identifiable {
    public let id: Int
    public let title: String
    public let place: String?
    public let at: String

    public init(id: Int, title: String, place: String? = nil, at: String) {
        self.id = id
        self.title = title
        self.place = place
        self.at = at
    }
}

public struct LeadPastConversation: Codable, Sendable, Equatable {
    public let id: Int
    public let title: String
    public let endedAt: String

    enum CodingKeys: String, CodingKey { case id, title, endedAt }
    private enum SnakeKeys: String, CodingKey { case endedAt = "ended_at" }

    public init(id: Int, title: String, endedAt: String) {
        self.id = id
        self.title = title
        self.endedAt = endedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alt = try decoder.container(keyedBy: SnakeKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? "Earlier conversation"
        endedAt = (try? c.decodeIfPresent(String.self, forKey: .endedAt)) ?? (try? alt.decodeIfPresent(String.self, forKey: .endedAt)) ?? ""
    }
}

public struct TeamLeadSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let projects: [String]
}

public struct LeadStarter: Decodable, Sendable, Equatable, Identifiable {
    public let name, domainSummary, instructions, firstRunPrompt: String
    public var id: String { name }
}

public struct TeamLeadsRead: Sendable, Equatable {
    public let starters: [LeadStarter]
    public let leads: [TeamLeadSummary]
    public let canCreateLead: Bool
    public let projects: [String]

    public init(leads: [TeamLeadSummary] = [], canCreateLead: Bool = false, projects: [String] = [], starters: [LeadStarter] = []) {
        self.starters = starters
        self.leads = leads
        self.canCreateLead = canCreateLead
        self.projects = projects
    }
}

public struct DevicePairStartResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let pairId: String
    public let userCode: String
    public let pollSecret: String
    public let verifyPath: String
    public let expiresAt: String
}

public struct DevicePairPollResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let status: String
    public let account: String?
    public let token: String?
    public let workspaceId: String?
    public let recoveryGeneration: String?
    public let label: String?
}

public struct AgentSetup: Codable, Sendable, Equatable {
    public let install: String?
    public let canInstall: Bool
    public let signIn: String?
    public let canSignIn: Bool
    public let key: String?
    public let note: String?

    public init(
        install: String? = nil,
        canInstall: Bool = false,
        signIn: String? = nil,
        canSignIn: Bool = false,
        key: String? = nil,
        note: String? = nil
    ) {
        self.install = install
        self.canInstall = canInstall
        self.signIn = signIn
        self.canSignIn = canSignIn
        self.key = key
        self.note = note
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        install = try c.decodeIfPresent(String.self, forKey: .install)
        canInstall = try c.decodeIfPresent(Bool.self, forKey: .canInstall) ?? false
        signIn = try c.decodeIfPresent(String.self, forKey: .signIn)
        canSignIn = try c.decodeIfPresent(Bool.self, forKey: .canSignIn) ?? false
        key = try c.decodeIfPresent(String.self, forKey: .key)
        note = try c.decodeIfPresent(String.self, forKey: .note)
    }
}

public struct AgentRow: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let state: String
    public let how: String?
    public let signIn: String?
    public let ready: Bool
    public let next: String?
    public let setup: AgentSetup
    public let chat: AgentUse?
    public let build: AgentBuildUse?

    public init(
        id: String,
        name: String,
        state: String,
        how: String? = nil,
        signIn: String? = nil,
        ready: Bool = false,
        next: String? = nil,
        setup: AgentSetup = AgentSetup(),
        chat: AgentUse? = nil,
        build: AgentBuildUse? = nil
    ) {
        self.id = id
        self.name = name
        self.state = state
        self.how = how
        self.signIn = signIn
        self.ready = ready
        self.next = next
        self.setup = setup
        self.chat = chat
        self.build = build
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? id
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "unknown"
        how = try c.decodeIfPresent(String.self, forKey: .how)
        signIn = try c.decodeIfPresent(String.self, forKey: .signIn)
        ready = try c.decodeIfPresent(Bool.self, forKey: .ready) ?? false
        next = try c.decodeIfPresent(String.self, forKey: .next)
        setup = (try? c.decodeIfPresent(AgentSetup.self, forKey: .setup)) ?? AgentSetup()
        chat = try? c.decodeIfPresent(AgentUse.self, forKey: .chat)
        build = try? c.decodeIfPresent(AgentBuildUse.self, forKey: .build)
    }
}

public struct AgentChatOffer: Identifiable, Equatable, Sendable {
    public let provider: AgentChatProvider
    public let label: String
    public let ready: Bool
    public let mark: String?
    public let reason: String?
    public let fix: String?

    public var id: String { provider.rawValue }

    public func selectableModels(_ models: [DirectChatModelOption]) -> [DirectChatModelOption] {
        ready ? models.filter { $0.provider == provider } : []
    }

    public var title: String {
        guard let mark, !mark.isEmpty else { return label }
        return "\(label) (\(mark))"
    }
}

public extension AgentsReadResponse {
    var chatOffers: [AgentChatOffer] {
        guard agents.contains(where: { $0.chat != nil }) else {
            return AgentChatProvider.allCases.map {
                AgentChatOffer(provider: $0, label: $0.displayName, ready: true, mark: nil, reason: nil, fix: nil)
            }
        }
        return agents.compactMap { row in
            guard let chat = row.chat, chat.supported else { return nil }
            let provider = AgentChatProvider(rawValue: row.id)
            return AgentChatOffer(
                provider: provider,
                label: provider.displayName(serverLabel: row.name),
                ready: chat.ready,
                mark: chat.mark,
                reason: chat.reason,
                fix: chat.fix
            )
        }
    }

    func chatOffer(for provider: AgentChatProvider) -> AgentChatOffer? {
        chatOffers.first { $0.provider == provider }
    }

    func offersBuild(provider: String, roleKey: String) -> Bool {
        guard let row = agents.first(where: { $0.id == provider }), let build = row.build else { return true }
        guard build.supported else { return false }
        let role: String
        switch roleKey {
        case "plan", "review", "repair": role = roleKey
        default: role = "build"
        }
        return build.roles.contains(role)
    }
}

public struct AgentsReadResponse: Codable, Sendable, Equatable {
    public let version: Int
    public let checkedAt: String?
    public let agents: [AgentRow]
    public let firstTask: FirstTaskAgent?
    public let lines: [String]
    public let toolDiagnostics: [ToolDiagnostic]?

    public init(version: Int = 1, checkedAt: String? = nil, agents: [AgentRow] = [], firstTask: FirstTaskAgent? = nil, lines: [String] = []) {
        self.version = version
        self.checkedAt = checkedAt
        self.agents = agents
        self.firstTask = firstTask
        self.lines = lines
        toolDiagnostics = nil
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        checkedAt = try c.decodeIfPresent(String.self, forKey: .checkedAt)
        agents = try c.decodeIfPresent([AgentRow].self, forKey: .agents) ?? []
        firstTask = try c.decodeIfPresent(FirstTaskAgent.self, forKey: .firstTask)
        lines = try c.decodeIfPresent([String].self, forKey: .lines) ?? []
        toolDiagnostics = try c.decodeIfPresent([ToolDiagnostic].self, forKey: .toolDiagnostics)
    }
}

extension ModelOption: @retroactive Identifiable {
    public func title(showPrices: Bool) -> String { showPrices ? label : name ?? LeadModel.shortName(label) }
    public var id: String { value }

    public func formValue(forProvider provider: String) -> String {
        value.contains("|") ? value : "\(provider)|\(value)"
    }
}

public extension ModelChoice {
    func titles(showPrices: Bool) -> [String] {
        let prefix = provider + "|"
        return LeadModel.titles(models.map { option in
            let id = option.value.hasPrefix(prefix) ? String(option.value.dropFirst(prefix.count)) : option.value
            return LeadModel(label: option.label, value: id, name: option.name)
        }, showPrices: showPrices)
    }
}

public struct ModelRoleSummary: Codable, Sendable, Equatable, Identifiable {
    public var id: String { key }
    public let key: String
    public let label: String
    public let current: String
    public let words: String
    public let choices: [ModelChoice]

    public init(key: String, label: String, current: String, words: String, choices: [ModelChoice] = []) {
        self.key = key
        self.label = label
        self.current = current
        self.words = words
        self.choices = choices
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? key
        current = try c.decodeIfPresent(String.self, forKey: .current) ?? ""
        words = try c.decodeIfPresent(String.self, forKey: .words) ?? ""
        choices = try c.decodeIfPresent([ModelChoice].self, forKey: .choices) ?? []
    }
}

public struct LeadSettings: Decodable, Sendable {
    public struct Project: Decodable, Identifiable, Sendable {
        public let id, name: String
    }
    public struct Agent: Decodable, Identifiable, Sendable {
        public var id: String { provider }
        public let provider, label: String
        public let options: [ToolrollShared.LeadModel]
    }
    public let scope, digest: String
    public let provider, model, effort: String?
    public let effortUnavailable: Bool?
    public let overridden: Bool
    public let projects: [Project]
    public let catalog: [Agent]
    public var selection: ToolrollShared.LeadSelection { .init(provider: provider, model: model, effort: effort) }

    public static func sample(_ effort: String?) -> Self {
        .init(scope: "installation", digest: "demo", provider: "codex-subscription",
              model: ToolrollShared.LeadModel.sample.value, effort: effort, effortUnavailable: false,
              overridden: false, projects: [], catalog: [.init(provider: "codex-subscription", label: "Codex", options: [.sample])])
    }
}

public struct CLIRuntime: Codable, Sendable, Equatable, Identifiable {
    public let tool: String
    public let name, installed, latest, checkedAt, problem, instructions, status, updateHint: String?
    public let behind: Bool?
    public let updateCommand: [String]?
    public var id: String { tool }
    public var outdated: Bool { behind == true || status == "outdated" }
    public var needsAttention: Bool {
        if outdated || status == "stale" || problem != nil || installed == nil || latest == nil { return true }
        guard let checkedAt else { return false }
        let date = (try? Date(checkedAt, strategy: .iso8601.time(includingFractionalSeconds: true))) ??
            (try? Date(checkedAt, strategy: .iso8601))
        return date.map { Date.now.timeIntervalSince($0) >= 6 * 3600 } ?? true
    }
    public var guidance: String {
        if outdated, let updateCommand, !updateCommand.isEmpty { return updateCommand.joined(separator: " ") }
        if !outdated { return problem ?? updateHint ?? "Refresh to check the installed version." }
        return updateHint ?? instructions ?? problem ?? "Check installed agents and models again."
    }
}

public struct ModelsReadResponse: Codable, Sendable, Equatable {
    public var runtimes: [CLIRuntime]?
    public let version: Int
    public let canChange: Bool
    public let reviewSuggestion: ToolrollShared.ReviewSuggestion?
    public let digest: String
    public let problem: String?
    public let defaultAgent: String?
    public let roles: [ModelRoleSummary]
    public let presets: [AgentPreset]

    public init(
        version: Int = 1,
        canChange: Bool = true,
        digest: String = "",
        problem: String? = nil,
        defaultAgent: String? = nil,
        roles: [ModelRoleSummary] = [],
        presets: [AgentPreset] = []
    ) {
        self.version = version
        self.canChange = canChange
        self.digest = digest
        self.problem = problem
        self.defaultAgent = defaultAgent
        self.reviewSuggestion = nil
        self.roles = roles
        self.presets = presets
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        canChange = try c.decodeIfPresent(Bool.self, forKey: .canChange) ?? false
        digest = try c.decodeIfPresent(String.self, forKey: .digest) ?? ""
        problem = try c.decodeIfPresent(String.self, forKey: .problem)
        defaultAgent = try c.decodeIfPresent(String.self, forKey: .defaultAgent)
        runtimes = try c.decodeIfPresent([CLIRuntime].self, forKey: .runtimes)
        reviewSuggestion = try c.decodeIfPresent(ToolrollShared.ReviewSuggestion.self, forKey: .reviewSuggestion)
        roles = try c.decodeIfPresent([ModelRoleSummary].self, forKey: .roles) ?? []
        presets = try c.decodeIfPresent([AgentPreset].self, forKey: .presets) ?? []
    }
}

public struct LiveAgentRecord: Codable, Sendable, Equatable, Identifiable {
    public let id = UUID()
    public let k: String
    public let at: String?
    public let detail: String?
    public let textLines: [String]
    public let stepId: String?
    public let kind: String?
    public let target: String?
    public let once: Bool?
    public let ok: Bool?
    public let out: [String]
    public let desc: String?
    public let subIndex: Int?
    public let via: Int?
    public let parent: String?

    enum CodingKeys: String, CodingKey {
        case k, at, detail, kind, target, once, ok, out, desc, via, parent
        case textLines = "t"
        case stepId = "id"
        case subIndex = "s"
    }

    public init(
        k: String,
        at: String? = nil,
        detail: String? = nil,
        textLines: [String] = [],
        stepId: String? = nil,
        kind: String? = nil,
        target: String? = nil,
        once: Bool? = nil,
        ok: Bool? = nil,
        out: [String] = [],
        desc: String? = nil,
        subIndex: Int? = nil,
        via: Int? = nil,
        parent: String? = nil
    ) {
        self.k = k
        self.at = at
        self.detail = detail
        self.textLines = textLines
        self.stepId = stepId
        self.kind = kind
        self.target = target
        self.once = once
        self.ok = ok
        self.out = out
        self.desc = desc
        self.subIndex = subIndex
        self.via = via
        self.parent = parent
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        k = try c.decodeIfPresent(String.self, forKey: .k) ?? ""
        at = try c.decodeIfPresent(String.self, forKey: .at)
        detail = try c.decodeIfPresent(String.self, forKey: .detail)
        textLines = (try? c.decodeIfPresent([String].self, forKey: .textLines)) ?? []
        stepId = try c.decodeIfPresent(String.self, forKey: .stepId)
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
        target = try c.decodeIfPresent(String.self, forKey: .target)
        once = try c.decodeIfPresent(Bool.self, forKey: .once)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok)
        out = (try? c.decodeIfPresent([String].self, forKey: .out)) ?? []
        desc = try c.decodeIfPresent(String.self, forKey: .desc)
        subIndex = try c.decodeIfPresent(Int.self, forKey: .subIndex)
        via = try c.decodeIfPresent(Int.self, forKey: .via)
        parent = try c.decodeIfPresent(String.self, forKey: .parent)
    }
}

public struct LiveRunWindowResponse: Codable, Sendable, Equatable {
    public let version: Int
    public let live: Bool
    public let records: [LiveAgentRecord]
    public let cursor: String?
    public let restarted: Bool

    private struct WindowInner: Decodable {
        let ok: Bool?
        let records: [LiveAgentRecord]?
        let cursor: String?
        let restarted: Bool?
    }

    enum CodingKeys: String, CodingKey {
        case version, live, window, records, cursor, restarted
    }

    public init(
        version: Int = 1,
        live: Bool = false,
        records: [LiveAgentRecord] = [],
        cursor: String? = nil,
        restarted: Bool = false
    ) {
        self.version = version
        self.live = live
        self.records = records
        self.cursor = cursor
        self.restarted = restarted
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        live = try c.decodeIfPresent(Bool.self, forKey: .live) ?? false
        if let inner = try? c.decode(WindowInner.self, forKey: .window) {
            records = inner.records ?? []
            cursor = inner.cursor
            restarted = inner.restarted ?? false
        } else {
            records = (try? c.decodeIfPresent([LiveAgentRecord].self, forKey: .records)) ?? []
            cursor = try c.decodeIfPresent(String.self, forKey: .cursor)
            restarted = (try? c.decodeIfPresent(Bool.self, forKey: .restarted)) ?? false
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(version, forKey: .version)
        try c.encode(live, forKey: .live)
        try c.encode(records, forKey: .records)
        try c.encodeIfPresent(cursor, forKey: .cursor)
        try c.encode(restarted, forKey: .restarted)
    }
}

public struct LiveLeadToolCall: Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let state: String
    public let reason: String?

    public init(id: String, label: String, state: String, reason: String? = nil) {
        self.id = id
        self.label = label
        self.state = state
        self.reason = reason
    }
}

public struct LiveLeadTurn: Sendable, Equatable {
    public let stepStartedAt: Double?
    public let startedAt: Double?
    public let room: String
    public let turnId: Int?
    public let status: String
    public let text: String
    public let tools: [LiveLeadToolCall]
    public let work: LeadWorkNow?
    public let done: Bool
    public let ok: Bool

    public init(
        room: String,
        turnId: Int? = nil,
        stepStartedAt: Double? = nil,
        startedAt: Double? = nil,
        status: String = "",
        text: String = "",
        tools: [LiveLeadToolCall] = [],
        work: LeadWorkNow? = nil,
        done: Bool = false,
        ok: Bool = false
    ) {
        self.room = room
        self.turnId = turnId
        self.stepStartedAt = stepStartedAt
        self.startedAt = startedAt
        self.status = status
        self.text = text
        self.tools = tools
        self.work = work
        self.done = done
        self.ok = ok
    }
}

public enum LiveSignal: Sendable, Equatable {
    case change(room: String)
    case turn(room: String)
    case leadTurn(room: String, turn: LiveLeadTurn)
    case gone(room: String)
    case hello
    case tick
    case reload
    case ended
}

public enum LiveRoomRoute: Sendable, Equatable, Hashable {
    case workList
    case task(String)
    case run(Int)
    case leadChat
    case fleet
    case directChat(String)
    case roadmap(String)
    case everything

    public static func of(_ signal: LiveSignal) -> LiveRoomRoute? {
        switch signal {
        case .change(let room), .turn(let room), .gone(let room): return of(room: room)
        case .reload: return .everything
        case .leadTurn, .hello, .tick, .ended: return nil
        }
    }

    public static func of(room: String) -> LiveRoomRoute? {
        if room == "workspace" || room == "home" { return .workList }
        if room == "agents-live" { return .fleet }
        if room == "chat" || room.hasPrefix("chat?") { return .leadChat }
        if room.hasPrefix("agent:") { return Int(room.dropFirst("agent:".count)).map { .run($0) } }
        if room.hasPrefix("direct-chat:") { return .directChat(String(room.dropFirst("direct-chat:".count))) }
        if room == "roadmap" { return .roadmap("global") }
        if room.hasPrefix("roadmap:") { return .roadmap(String(room.dropFirst("roadmap:".count))) }
        if room.hasPrefix("task:") { return .task(String(room.dropFirst("task:".count))) }
        return nil
    }
}

public enum LiveStreamPolicy {
    public static let workbenchRooms = ["workspace", "chat", "agents-live"]
    public static let tickTimeout: TimeInterval = 45
    public static let leadBusyFallback: Duration = .seconds(10)
    public static let agentRequestFallback: Duration = .seconds(10)
}

extension NamedPath: @retroactive Identifiable, @retroactive Hashable {
    public var id: String { path }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(name)
        hasher.combine(path)
    }
}

extension WorkRowsResponse {
    public func withRows(_ rows: [WorkRow]) -> WorkRowsResponse {
        var copy = WorkRowsResponse(version: version, project: project, projectName: projectName, needsCount: needsCount, rows: rows, room: room, spend: spend)
        copy.groups = groups
        copy.needs = needs
        copy.next = next
        copy.limits = limits
        copy.alertBadge = alertBadge
        copy.alerts = alerts
        copy.forYou = forYou
        return copy
    }
}

public struct LiveFleetTile: Codable, Sendable, Equatable, Identifiable {
    public let runId: Int?
    public let tileId: String?
    public let taskId: String
    public let title: String
    public let project: String?
    public let role: String
    public let provider: String
    public let model: String?
    public let modelChange: String?
    public let seen: Bool?
    public let rootId: String?
    public let activeStepAt: String?
    public let state: String
    public let now: String?
    public let current: TaskNow?
    public let plan: OverviewChecklist?
    public let subagentCount: Int?
    public private(set) var usage: SessionUsage?
    public var withoutUsage: Self {
        var copy = self
        copy.usage = nil
        return copy
    }
    public let changedFiles: Int?
    public let insertions: Int?
    public let deletions: Int?
    public let startedAt: String?
    public let endedAt: String?
    public let why: String?
    public let quietSince: String?
    public private(set) var pause: Bool?
    public private(set) var canSteer: Bool?
    public private(set) var stopRun: Int?
    public let local: Bool?
    public let parentRun: Int?
    public let taskHref: String?

    public var id: String {
        if let tileId, !tileId.isEmpty { return tileId }
        if let runId { return "run-\(runId)" }
        return "task-\(taskId)-\(role)"
    }

    public var activityText: String? {
        guard let line = (current?.text ?? now)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !line.isEmpty, !["working", "building", "work in progress"].contains(line.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".…"))) else { return nil }
        return line
    }

    public var statusLabel: String? {
        if why == "quiet" { return activityText == nil ? "Quiet" : nil }
        switch state {
        case "working": return activityText == nil ? "Task running" : nil
        case "needs-you":
            return why == "question" ? "Needs answer" : (activityText == nil ? "Needs you" : nil)
        default: return state.capitalized
        }
    }

    public var statusTone: TaskStatusTone {
        if why == "quiet" { return .unknown }
        switch state {
        case "paused", "needs-you": return .needs
        case "working": return .running
        case "done": return .finished
        case "failed": return .failed
        default: return .unknown
        }
    }

    public var isWorking: Bool { state == "working" }
    public var isPaused: Bool { state == "paused" }
    public var isNeedsYou: Bool { state == "needs-you" && why != "quiet" }
    public var isActive: Bool {
        state == "working" || state == "paused" || state == "needs-you"
    }

    public var displayAgentLabel: String {
        if let model = modelChange ?? model, !model.isEmpty {
            if !provider.isEmpty, !model.lowercased().contains(provider.lowercased()) {
                return "\(provider) · \(model)"
            }
            return model
        }
        return provider.isEmpty ? "Agent" : provider
    }

    enum CodingKeys: String, CodingKey {
        case seen, rootId, activeStepAt, runId, id, taskId, title, project, role, provider, agent, model, modelChange, state
        case now, current, plan, subagentCount, changedFiles, insertions, deletions
        case startedAt, endedAt, why, stuckWhy, quietSince, local, parentRun, taskHref, pause, canSteer, stopRun
    }

    public init(
        runId: Int? = nil,
        tileId: String? = nil,
        taskId: String,
        title: String,
        project: String? = nil,
        role: String = "builder",
        provider: String = "",
        model: String? = nil,
        seen: Bool? = nil,
        rootId: String? = nil,
        activeStepAt: String? = nil,
        state: String = "working",
        now: String? = nil,
        current: TaskNow? = nil,
        subagentCount: Int? = nil,
        changedFiles: Int? = nil,
        insertions: Int? = nil,
        deletions: Int? = nil,
        startedAt: String? = nil,
        endedAt: String? = nil,
        why: String? = nil,
        quietSince: String? = nil,
        local: Bool? = nil,
        parentRun: Int? = nil,
        taskHref: String? = nil
    ) {
        self.runId = runId
        self.tileId = tileId
        self.taskId = taskId
        self.title = title
        self.project = project
        self.role = role
        self.provider = provider
        self.model = model
        self.modelChange = nil
        self.seen = seen
        self.rootId = rootId
        self.activeStepAt = activeStepAt
        self.state = state
        self.now = now
        self.current = current
        self.plan = current?.plan
        self.subagentCount = subagentCount
        self.changedFiles = changedFiles
        self.insertions = insertions
        self.deletions = deletions
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.why = why
        self.quietSince = quietSince
        self.local = local
        self.parentRun = parentRun
        self.taskHref = taskHref
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        seen = try c.decodeIfPresent(Bool.self, forKey: .seen)
        let explicitRunId = try? c.decodeIfPresent(Int.self, forKey: .runId)
        let idAsInt = try? c.decodeIfPresent(Int.self, forKey: .id)
        let idAsString = try? c.decodeIfPresent(String.self, forKey: .id)
        runId = explicitRunId ?? idAsInt
        tileId = idAsString
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        project = try c.decodeIfPresent(String.self, forKey: .project)
        role = try c.decodeIfPresent(String.self, forKey: .role) ?? "builder"
        let prov = try c.decodeIfPresent(String.self, forKey: .provider)
        let ag = try c.decodeIfPresent(String.self, forKey: .agent)
        provider = prov ?? ag ?? ""
        model = try c.decodeIfPresent(String.self, forKey: .model)
        modelChange = try c.decodeIfPresent(String.self, forKey: .modelChange)
        rootId = try c.decodeIfPresent(String.self, forKey: .rootId)
        activeStepAt = try c.decodeIfPresent(String.self, forKey: .activeStepAt)
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "working"
        current = try? c.decode(TaskNow.self, forKey: .current)
        plan = current?.plan ?? (try? c.decode(OverviewChecklist.self, forKey: .plan))
        now = try c.decodeIfPresent(String.self, forKey: .now)
        subagentCount = try c.decodeIfPresent(Int.self, forKey: .subagentCount)
        usage = try? SessionUsage(from: decoder)
        changedFiles = try c.decodeIfPresent(Int.self, forKey: .changedFiles)
        insertions = try c.decodeIfPresent(Int.self, forKey: .insertions)
        deletions = try c.decodeIfPresent(Int.self, forKey: .deletions)
        startedAt = try c.decodeIfPresent(String.self, forKey: .startedAt)
        endedAt = try c.decodeIfPresent(String.self, forKey: .endedAt)
        let rawWhy = try c.decodeIfPresent(String.self, forKey: .why)
        let rawStuck = try c.decodeIfPresent(String.self, forKey: .stuckWhy)
        why = rawWhy ?? rawStuck
        quietSince = try c.decodeIfPresent(String.self, forKey: .quietSince)
        pause = try c.decodeIfPresent(Bool.self, forKey: .pause)
        canSteer = try c.decodeIfPresent(Bool.self, forKey: .canSteer)
        stopRun = try c.decodeIfPresent(Int.self, forKey: .stopRun)
        local = try c.decodeIfPresent(Bool.self, forKey: .local)
        parentRun = try c.decodeIfPresent(Int.self, forKey: .parentRun)
        taskHref = try c.decodeIfPresent(String.self, forKey: .taskHref)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(seen, forKey: .seen)
        try usage?.encode(to: encoder)
        try c.encodeIfPresent(runId, forKey: .runId)
        try c.encodeIfPresent(tileId, forKey: .id)
        try c.encode(taskId, forKey: .taskId)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(project, forKey: .project)
        try c.encode(role, forKey: .role)
        try c.encode(provider, forKey: .provider)
        try c.encodeIfPresent(model, forKey: .model)
        try c.encodeIfPresent(modelChange, forKey: .modelChange)
        try c.encodeIfPresent(rootId, forKey: .rootId)
        try c.encodeIfPresent(activeStepAt, forKey: .activeStepAt)
        try c.encode(state, forKey: .state)
        try c.encodeIfPresent(current, forKey: .current)
        if current?.plan == nil { try c.encodeIfPresent(plan, forKey: .plan) }
        try c.encodeIfPresent(now, forKey: .now)
        try c.encodeIfPresent(subagentCount, forKey: .subagentCount)
        try c.encodeIfPresent(changedFiles, forKey: .changedFiles)
        try c.encodeIfPresent(insertions, forKey: .insertions)
        try c.encodeIfPresent(deletions, forKey: .deletions)
        try c.encodeIfPresent(startedAt, forKey: .startedAt)
        try c.encodeIfPresent(endedAt, forKey: .endedAt)
        try c.encodeIfPresent(why, forKey: .why)
        try c.encodeIfPresent(quietSince, forKey: .quietSince)
        try c.encodeIfPresent(pause, forKey: .pause)
        try c.encodeIfPresent(canSteer, forKey: .canSteer)
        try c.encodeIfPresent(stopRun, forKey: .stopRun)
        try c.encodeIfPresent(local, forKey: .local)
        try c.encodeIfPresent(parentRun, forKey: .parentRun)
        try c.encodeIfPresent(taskHref, forKey: .taskHref)
    }
}

public struct LiveFleetResponse: Codable, Sendable, Equatable {
    public let version: Int
    public let tiles: [LiveFleetTile]

    enum CodingKeys: String, CodingKey {
        case version, tiles
    }

    public init(version: Int = 1, tiles: [LiveFleetTile] = []) {
        self.version = version
        self.tiles = tiles
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        tiles = (try? c.decodeIfPresent([LiveFleetTile].self, forKey: .tiles)) ?? []
    }
}

public struct LeadAttachmentMeta: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let filename: String
    public let mime: String
    public let bytes: Int

    public init(id: String, filename: String, mime: String, bytes: Int) {
        self.id = id
        self.filename = filename
        self.mime = mime
        self.bytes = bytes
    }
}

public struct LeadAttachmentUploadResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let attachment: LeadAttachmentMeta?
    public let error: String?
    public let problem: String?

    enum CodingKeys: String, CodingKey {
        case ok, attachment, error, problem
    }

    public init(ok: Bool, attachment: LeadAttachmentMeta? = nil, error: String? = nil, problem: String? = nil) {
        self.ok = ok
        self.attachment = attachment
        self.error = error
        self.problem = problem
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        attachment = try c.decodeIfPresent(LeadAttachmentMeta.self, forKey: .attachment)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        problem = try c.decodeIfPresent(String.self, forKey: .problem)
    }
}

public struct OverviewNowDoing: Codable, Sendable, Equatable {
    public let phase: String
    public let label: String
    public let detail: String?
    public let agent: String?
    public let model: String?
    public let startedAt: String?
    public let elapsedSec: Int?
    public let filesEdited: Int
    public let activeStep: String?

    enum CodingKeys: String, CodingKey {
        case phase, label, detail, agent, model, startedAt, elapsedSec, filesEdited, activeStep
    }

    public init(
        phase: String,
        label: String,
        detail: String? = nil,
        agent: String? = nil,
        model: String? = nil,
        startedAt: String? = nil,
        elapsedSec: Int? = nil,
        filesEdited: Int = 0,
        activeStep: String? = nil
    ) {
        self.phase = phase
        self.label = label
        self.detail = detail
        self.agent = agent
        self.model = model
        self.startedAt = startedAt
        self.elapsedSec = elapsedSec
        self.filesEdited = filesEdited
        self.activeStep = activeStep
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        phase = try c.decodeIfPresent(String.self, forKey: .phase) ?? ""
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? ""
        detail = try c.decodeIfPresent(String.self, forKey: .detail)
        agent = try c.decodeIfPresent(String.self, forKey: .agent)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        startedAt = try c.decodeIfPresent(String.self, forKey: .startedAt)
        elapsedSec = try c.decodeIfPresent(Int.self, forKey: .elapsedSec)
        filesEdited = try c.decodeIfPresent(Int.self, forKey: .filesEdited) ?? 0
        activeStep = try c.decodeIfPresent(String.self, forKey: .activeStep)
    }
}

public struct OverviewChecklistItem: Codable, Sendable, Equatable {
    public let text: String
    public let status: String

    public init(text: String, status: String) {
        self.text = text
        self.status = status
    }
}

public struct OverviewChecklist: Codable, Sendable, Equatable {
    public let summary: String?
    public let done: Int
    public let total: Int
    public let items: [OverviewChecklistItem]

    enum CodingKeys: String, CodingKey {
        case done, total, items, summary
    }

    public init(done: Int = 0, total: Int = 0, items: [OverviewChecklistItem] = [], summary: String? = nil) {
        self.summary = summary
        self.done = done
        self.total = total
        self.items = items
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        items = try c.decodeIfPresent([OverviewChecklistItem].self, forKey: .items) ?? []
        done = try c.decodeIfPresent(Int.self, forKey: .done) ?? items.filter { $0.status == "done" }.count
        total = try c.decodeIfPresent(Int.self, forKey: .total) ?? items.count
    }
}

public struct OverviewSummary: Codable, Sendable, Equatable {
    public let headline: String
    public let shippedBullets: [String]
    public let verificationLine: String?
    public let sourceFilesCount: Int
    public let additions: Int
    public let deletions: Int
    public let hiddenBloatCount: Int

    enum CodingKeys: String, CodingKey {
        case headline, shippedBullets, verificationLine, sourceFilesCount, additions, deletions, hiddenBloatCount
    }

    public init(
        headline: String,
        shippedBullets: [String] = [],
        verificationLine: String? = nil,
        sourceFilesCount: Int = 0,
        additions: Int = 0,
        deletions: Int = 0,
        hiddenBloatCount: Int = 0
    ) {
        self.headline = headline
        self.shippedBullets = shippedBullets
        self.verificationLine = verificationLine
        self.sourceFilesCount = sourceFilesCount
        self.additions = additions
        self.deletions = deletions
        self.hiddenBloatCount = hiddenBloatCount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        headline = try c.decodeIfPresent(String.self, forKey: .headline) ?? ""
        shippedBullets = try c.decodeIfPresent([String].self, forKey: .shippedBullets) ?? []
        verificationLine = try c.decodeIfPresent(String.self, forKey: .verificationLine)
        sourceFilesCount = try c.decodeIfPresent(Int.self, forKey: .sourceFilesCount) ?? 0
        additions = try c.decodeIfPresent(Int.self, forKey: .additions) ?? 0
        deletions = try c.decodeIfPresent(Int.self, forKey: .deletions) ?? 0
        hiddenBloatCount = try c.decodeIfPresent(Int.self, forKey: .hiddenBloatCount) ?? 0
    }
}

public struct OverviewSnag: Codable, Sendable, Equatable {
    public let kind: String
    public let title: String
    public let detail: String
    public let rawRequirement: String?

    enum CodingKeys: String, CodingKey {
        case kind, title, detail, rawRequirement
    }

    public init(kind: String, title: String, detail: String, rawRequirement: String? = nil) {
        self.kind = kind
        self.title = title
        self.detail = detail
        self.rawRequirement = rawRequirement
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "other"
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? ""
        rawRequirement = try c.decodeIfPresent(String.self, forKey: .rawRequirement)
    }
}

public struct OverviewNextStep: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let description: String
    public let kind: String
    public let primary: Bool
    public let prefill: String?

    enum CodingKeys: String, CodingKey {
        case id, label, description, kind, primary, prefill
    }

    public init(
        id: String,
        label: String,
        description: String = "",
        kind: String,
        primary: Bool = false,
        prefill: String? = nil
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.kind = kind
        self.primary = primary
        self.prefill = prefill
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? ""
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? ""
        primary = try c.decodeIfPresent(Bool.self, forKey: .primary) ?? false
        prefill = try c.decodeIfPresent(String.self, forKey: .prefill)
    }
}

public struct TaskNow: Codable, Sendable, Equatable {
    public var lastSignalAt: String? = nil
    public var fileOverlap: String? = nil
    public let text: String
    public let tone: String?
    public let plan: OverviewChecklist?
}

public struct TaskOverviewResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let version: Int
    public let taskId: String
    public let title: String
    public let project: String?
    public let state: String
    public let runId: Int?
    public let now: TaskNow?
    public let nowDoing: OverviewNowDoing?
    public let checklist: OverviewChecklist?
    public let summary: OverviewSummary?
    public let snags: [OverviewSnag]
    public let nextSteps: [OverviewNextStep]

    enum CodingKeys: String, CodingKey {
        case ok, version, taskId, title, project, state, runId, now, nowDoing, checklist, summary, snags, nextSteps
    }

    public init(
        ok: Bool = true,
        version: Int = 1,
        taskId: String,
        title: String,
        project: String? = nil,
        state: String,
        runId: Int? = nil,
        now: TaskNow? = nil,
        nowDoing: OverviewNowDoing? = nil,
        checklist: OverviewChecklist? = nil,
        summary: OverviewSummary? = nil,
        snags: [OverviewSnag] = [],
        nextSteps: [OverviewNextStep] = []
    ) {
        self.ok = ok
        self.version = version
        self.taskId = taskId
        self.title = title
        self.project = project
        self.state = state
        self.runId = runId
        self.now = now
        self.nowDoing = nowDoing
        self.checklist = checklist
        self.summary = summary
        self.snags = snags
        self.nextSteps = nextSteps
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        taskId = try c.decode(String.self, forKey: .taskId)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? taskId
        project = try c.decodeIfPresent(String.self, forKey: .project)
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? ""
        runId = try c.decodeIfPresent(Int.self, forKey: .runId)
        now = try? c.decode(TaskNow.self, forKey: .now)
        nowDoing = try c.decodeIfPresent(OverviewNowDoing.self, forKey: .nowDoing)
        checklist = try c.decodeIfPresent(OverviewChecklist.self, forKey: .checklist)
        summary = try c.decodeIfPresent(OverviewSummary.self, forKey: .summary)
        snags = try c.decodeIfPresent([OverviewSnag].self, forKey: .snags) ?? []
        nextSteps = try c.decodeIfPresent([OverviewNextStep].self, forKey: .nextSteps) ?? []
    }
}

public extension LiveFleetTile {
    func homeChanges(for row: WorkRow) -> HomeChanges? {
        guard isActive, row.status == .running || isNeedsYou else { return nil }
        return HomeChanges(task: row.id, expectedRun: nil, sourceTask: taskId, run: runId,
                           added: insertions, removed: deletions)
    }
}
