import Foundation

public struct JobSetup: Codable, Equatable, Sendable {
    public var planning: String
    public var communication: String
    public init(planning: String = "auto", communication: String = "auto") {
        self.planning = planning
        self.communication = communication
    }
    public var label: String {
        [Self.plan(planning), Self.chat(communication)].joined(separator: " · ")
    }
    /// The person's own choice, in the words they picked it by. Nil when they left everything to the Lead.
    public var chosen: String? {
        if let pick = SendSetup.allCases.first(where: { $0.setup == self }) {
            return pick == .automatic ? nil : pick == .both ? "Drafted workflow · Crew chat" : pick.label
        }
        return [planning == "auto" ? nil : Self.plan(planning), communication == "auto" ? nil : Self.chat(communication)]
            .compactMap { $0 }.joined(separator: " · ")
    }
    public static func plan(_ value: String) -> String {
        switch value { case "dynamic": "Drafted workflow"; case "preset": "Preset"; default: "Auto" }
    }
    public static func chat(_ value: String) -> String {
        switch value { case "isolated": "Separate work"; case "crew": "Crew chat"; default: "Auto" }
    }
}

public enum SendSetup: String, CaseIterable, Identifiable, Sendable, Codable {
    case automatic, crew, drafted, both
    public var id: String { rawValue }
    public var label: String {
        switch self {
        case .automatic: "Let the Lead choose"
        case .crew: "Crew chat"
        case .drafted: "Drafted workflow"
        case .both: "Both"
        }
    }
    public var detail: String {
        switch self {
        case .automatic: "Picks what fits the work"
        case .crew: "A saved plan, with agents sharing notes"
        case .drafted: "Steps drafted for you to approve"
        case .both: "Drafted steps, with agents sharing notes"
        }
    }
    public var setup: JobSetup {
        switch self {
        case .automatic: JobSetup()
        case .crew: JobSetup(planning: "preset", communication: "crew")
        case .drafted: JobSetup(planning: "dynamic", communication: "isolated")
        case .both: JobSetup(planning: "dynamic", communication: "crew")
        }
    }
}

public extension JobSetup {
    /// Shown on the message it was sent with.
    var receipt: String? { chosen.map { $0 + " · Your choice" } }
}

public extension ChosenSetup {
    /// Shown on the task, whoever is reading.
    var receipt: String? {
        JobSetup(planning: planning, communication: communication).chosen.map { $0 + (you ? " · Your choice" : " · Chosen by " + by) }
    }
}

public struct ReviewCursor: Codable, Sendable, Equatable {
    public let page: Int
    public let key: String
}

public struct ProposalDrawing: Codable, Sendable, Equatable {
    public struct Caps: Codable, Sendable, Equatable {
        public let steps, parallel, items, rounds, runs, spendMicrousd, minutes: Int
    }
    public struct Work: Codable, Sendable, Equatable {
        public let kind, agent, model: String
        public var prompt: String
    }
    public struct Route: Codable, Sendable, Equatable {
        public let label, goesTo: String
    }
    public struct Sharing: Codable, Sendable, Equatable {
        public var post: Bool?
        public var read, waitMinutes: Int?
        public var isOn: Bool { post == true || read != nil || waitMinutes != nil }
    }
    public struct Step: Codable, Sendable, Equatable, Identifiable {
        public let id, kind: String
        public var title: String
        public let agent, model, goesTo, from, until: String?
        public var prompt: String?
        public var jobs: [Work]?
        public var job: Work?
        public var crew: Sharing?
        public let options: [Route]?
        init(id: String, kind: String, title: String, agent: String, model: String, goesTo: String? = nil, prompt: String, crew: Sharing) {
            self.id = id
            self.kind = kind
            self.title = title
            self.agent = agent
            self.model = model
            self.goesTo = goesTo
            self.prompt = prompt
            self.crew = crew
            from = nil
            until = nil
            options = nil
        }
        public var agents: [String] {
            if let agent, let model { return [ProposalDrawing.name(agent) + " · " + model] }
            return (jobs ?? job.map { [$0] } ?? []).map { ProposalDrawing.name($0.agent) + " · " + $0.model }
        }
        public var prompts: [String] {
            if let prompt { return [prompt] }
            return (jobs ?? job.map { [$0] } ?? []).map(\.prompt)
        }
        public mutating func setPrompt(_ text: String, index: Int) {
            if prompt != nil { prompt = text }
            else if job != nil { job?.prompt = text }
            else if jobs?.indices.contains(index) == true { jobs?[index].prompt = text }
        }
        public mutating func share(_ enabled: Bool) {
            crew = enabled ? (crew ?? Sharing(post: true, read: 5)) : nil
        }
    }
    public static func name(_ agent: String) -> String {
        switch agent {
        case "openrouter": "OpenRouter"
        case "opencode": "OpenCode"
        default: agent.prefix(1).uppercased() + agent.dropFirst()
        }
    }
    public let preset: String
    public let caps: Caps
    public var steps: [Step]
}

public enum ProposalProblem: Error, LocalizedError {
    case changed, unavailable
    public var errorDescription: String? {
        switch self {
        case .changed: "The draft changed or expired. Refresh to see the latest version."
        case .unavailable: "The full review is unavailable. Reconnect and try again."
        }
    }
}

public struct ProposalReview: Sendable {
    public let review: WorkflowReview
    public let drawing: ProposalDrawing
    public let summary: LeadWorkflowDraft
    public let terms: [String]
    public let stamp: String

    @MainActor public static func load(_ input: WorkflowInput,
        fetch: @MainActor (WorkflowInput) async throws -> WorkflowReview) async throws -> Self {
        let first = try await fetch(input)
        guard let summary = first.workflowDraft, let stamp = first.stamp, !stamp.isEmpty, !first.digest.isEmpty else {
            throw ProposalProblem.changed
        }
        var page = first, source = "", terms = [String](), index = 0
        while true {
            try Task.checkCancellation()
            guard page.digest == first.digest, page.stamp == stamp, let part = page.source else { throw ProposalProblem.changed }
            terms += page.lines
            source += part
            guard let cursor = page.next else { break }
            index += 1
            guard index <= 128, cursor.page == index, !cursor.key.isEmpty, page.nonce.isEmpty else { throw ProposalProblem.unavailable }
            var next = input
            next.cursor = cursor
            page = try await fetch(next)
        }
        guard !page.nonce.isEmpty,
              let drawing = try? JSONDecoder().decode(ProposalDrawing.self, from: Data(source.utf8)) else { throw ProposalProblem.unavailable }
        return Self(review: page, drawing: drawing, summary: summary, terms: terms, stamp: stamp)
    }
}

public extension LeadWorkflowDraft {
    /// The setup and who it came from, in one line. A choice the Lead made for itself is named without a source.
    var setupLine: String {
        func from(_ by: String) -> String {
            switch by { case "person": ", your choice"; case "project": ", project default"; default: "" }
        }
        let plan = JobSetup.plan(planning), chat = JobSetup.chat(communication), shared = from(planningBy)
        var parts: [String]
        if planningBy == communicationBy, !shared.isEmpty {
            parts = [plan + " and " + chat.lowercased() + shared]
        } else {
            parts = [chat + from(communicationBy)]
            if !shared.isEmpty { parts.append(plan + shared) }
            else if planning == "preset", planningBy == "lead" { parts.append(plan) }
        }
        if planningBy == "workflow" || communicationBy == "workflow" {
            parts.append("From " + (setupFrom ?? requested?.from ?? "saved workflow"))
        }
        return parts.joined(separator: " · ")
    }

    var evidence: [String] {
        (signals ?? []).map {
            switch $0 {
            case "shared-files": "Shared files"
            case "unclear-scope": "Unclear scope"
            case "list": "A list to divide among agents"
            default: "Other task details"
            }
        }
    }

    static func dollars(_ value: Double?) -> String {
        guard let value, value.isFinite, value >= 0 else { return "Cost unknown" }
        if value > 0 && value < 10_000 { return "Under $0.01" }
        return (value / 1_000_000).formatted(.currency(code: "USD").locale(Locale(identifier: "en_US")))
    }

    /// What it may cost, and where it stops. A draft with no estimate of its own says so: its range is only its limit.
    func price(cap: Int?) -> (amount: String, estimated: Bool, stop: String?) {
        if let change { return (Self.dollars(change.estimateMicrousd), change.estimateMicrousd != nil, nil) }
        let limit = cap.map(Double.init) ?? (costRange.minMicrousd <= 0 ? costRange.maxMicrousd : nil)
        let stop = limit.map { "Stops at " + Self.dollars($0) }
        let unlimited = steps.contains { !($0.uncappedAgents ?? []).isEmpty }
        if unlimited || costRange.minMicrousd <= 0 { return (Self.dollars(nil), false, stop) }
        return (Self.dollars(costRange.minMicrousd) + "–" + Self.dollars(costRange.maxMicrousd), true, stop)
    }
}

/// One drafted workflow for the demo and pictures, in each state a card can be in.
public struct DemoProposal: Sendable {
    public static let id = 155
    public static let title = "Offline mode"
    public let state: String
    private var saved: ProposalDrawing?

    public init(state: String = "draft") { self.state = state }

    private var drawing: ProposalDrawing {
        saved ?? ProposalDrawing(preset: "new-feature",
            caps: .init(steps: 4, parallel: 2, items: 12, rounds: 2, runs: 6, spendMicrousd: 10_000_000, minutes: 60),
            steps: [
                state == "replan"
                    ? .init(id: "conflicts", kind: "report", title: "Check for conflicts", agent: "claude", model: "Sonnet", goesTo: "sync",
                            prompt: "List edits made on two devices.", crew: .init(post: true))
                    : .init(id: "plan", kind: "report", title: "Plan the sync", agent: "claude", model: "Sonnet", goesTo: "sync",
                            prompt: "Identify offline edits and conflicts.", crew: .init(post: true)),
                .init(id: "sync", kind: "task", title: "Sync offline changes", agent: "codex", model: "Terra",
                      prompt: "Queue edits until the connection returns.", crew: .init(read: 5)),
            ])
    }

    public var summary: LeadWorkflowDraft { summary(drawing) }

    private func summary(_ drawing: ProposalDrawing) -> LeadWorkflowDraft {
        let written = ["Written by the Lead. It may include text from outside Toolroll."]
        if state == "chat" {
            return LeadWorkflowDraft(signals: ["shared-files"],
                alternatives: [.init(planning: "dynamic", communication: "isolated", estimateMicrousd: 4_500_000)],
                change: .init(card: 18, enabled: true, revision: 0, button: "Turn on", from: "isolated", to: "crew", estimateMicrousd: 400_000),
                kind: "setup", preset: "new-feature", planning: "dynamic", communication: "crew",
                planningBy: "lead", communicationBy: "lead", reason: "Both agents now edit the same sync code.",
                costRange: .init(minMicrousd: 0, maxMicrousd: 10_000_000), outside: written)
        }
        let replan = state == "replan"
        return LeadWorkflowDraft(setupFrom: "Offline support", signals: ["shared-files", "list"],
            alternatives: [
                .init(planning: "preset", communication: "isolated", estimateMicrousd: 4_500_000),
                .init(planning: "dynamic", communication: "isolated"),
                .init(planning: "preset", communication: "crew", estimateMicrousd: 5_000_000),
            ], kind: replan ? "replan" : "draft", replaces: replan ? 18 : nil,
            preset: "new-feature", planning: "dynamic", communication: "crew",
            planningBy: "workflow", communicationBy: "person",
            reason: replan ? "Check for sync conflicts before retrying the upload." : "Both agents work on the same sync code.",
            costRange: .init(minMicrousd: 3_000_000, maxMicrousd: 7_500_000),
            steps: drawing.steps.map {
                .init(id: $0.id, title: $0.title, kind: $0.kind, uncappedAgents: state == "unknown" && $0.id == "sync" ? ["codex"] : nil,
                      change: !replan ? nil : $0.id == "sync" ? "changed" : "new")
            } + [.init(id: "accept", title: "Accept result", kind: "approval")],
            removed: replan ? ["Plan the sync"] : nil,
            outside: written
                + (state == "outside" ? ["From Issue #42 on acme/lists (read from GitHub) · github.com/acme/lists/issues/42."] : []))
    }

    public func preview(_ input: WorkflowInput) -> WorkflowReview {
        let drawing = input.replace ?? drawing, draft = summary(drawing), cap = drawing.caps
        return WorkflowReview(stamp: "demo", source: (try? JSONEncoder().encode(drawing)).map { String(decoding: $0, as: UTF8.self) },
            workflowDraft: draft, rows: [], title: Self.title, project: "Shopping list", button: draft.change?.button ?? "Approve",
            digest: "demo", nonce: "demo", lines: drawing.steps.flatMap { [$0.title] + $0.agents + $0.prompts } + [
                "Post the plan and read up to five recent messages before syncing.",
                "Up to \(cap.steps) steps, \(cap.parallel) in parallel, \(cap.items) items, \(cap.rounds) rounds and \(cap.runs) agent runs.",
                "Up to \(cap.minutes) minutes and \(LeadWorkflowDraft.dollars(Double(cap.spendMicrousd))).",
            ])
    }

    public mutating func confirm(_ input: WorkflowInput) -> WorkflowResult {
        if let change = input.replace { saved = change; return .init(said: "Draft saved.") }
        return .init(said: state == "chat" ? "Crew chat is on." : "Workflow approved.")
    }
}
