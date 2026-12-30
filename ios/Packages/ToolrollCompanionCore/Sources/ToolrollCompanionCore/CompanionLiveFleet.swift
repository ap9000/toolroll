import Foundation
import ToolrollShared

/// Which live output stream to read or watch (`file: "main" | "sub"`).
public enum LiveStreamFile: String, Codable, Equatable, Hashable, Sendable {
    case main
    case sub
}

/// Concise live status summary shown in Running fleet cards and Long-Press Peek previews.
public struct PeekSummary: Equatable, Sendable {
    public let title: String
    public let state: String
    public let role: String
    public let agentLine: String?
    public let now: String?
    public let subagentCount: Int
    public let changedFiles: Int
    public let insertions: Int?
    public let deletions: Int?
    public let startedAt: String?

    public init(
        title: String,
        state: String,
        role: String,
        agentLine: String?,
        now: String?,
        subagentCount: Int,
        changedFiles: Int,
        insertions: Int? = nil,
        deletions: Int? = nil,
        startedAt: String? = nil
    ) {
        self.title = title
        self.state = state
        self.role = role
        self.agentLine = agentLine
        self.now = now
        self.subagentCount = subagentCount
        self.changedFiles = changedFiles
        self.insertions = insertions
        self.deletions = deletions
        self.startedAt = startedAt
    }

    public var helperPillText: String? {
        guard subagentCount > 0 else { return nil }
        return subagentCount == 1 ? "1 helper" : "\(subagentCount) helpers"
    }

    public var filesPillText: String? {
        guard changedFiles > 0 else { return nil }
        return changedFiles == 1 ? "+1 file" : "+\(changedFiles) files"
    }
}

public struct LivePlan: Codable, Hashable, Sendable {
    public struct Item: Codable, Hashable, Sendable {
        public let text: String
        public let status: String
    }
    public let summary: String?
    public let items: [Item]
}

/// One live or recently ended agent from `agents.live` (`GET /agents/live`).
/// Defensively decoded so older Macs or extra future fields never fail decoding.
public struct LiveFleetTile: Codable, Equatable, Hashable, Sendable, Identifiable {
    public var id: String { runId > 0 ? "run-\(runId)" : "task-\(taskId)" }

    public let runId: Int
    public let taskId: String
    public let title: String
    public let project: String?
    public let role: String
    public let provider: String
    public let model: String?
    public let modelChange: String?
    public let seen: Bool?
    public let rootId: String?
    public private(set) var activeStepAt: String?
    public let state: String
    public private(set) var now: String?
    public private(set) var fileOverlap: String?
    public let plan: LivePlan?
    public private(set) var subagentCount: Int
    public private(set) var usage: SessionUsage?
    public var withoutUsage: Self {
        var copy = self
        copy.usage = nil
        return copy
    }
    public private(set) var changedFiles: Int
    public private(set) var insertions: Int?
    public private(set) var deletions: Int?
    public let startedAt: String?
    public let endedAt: String?
    public let why: String?
    public let stuckWhy: String?
    public private(set) var stepStates: [String]?
    public private(set) var signalAt: String?
    public private(set) var activity: String?
    public let quietSince: String?
    public private(set) var pause: Bool?
    public private(set) var canSteer: Bool?
    public private(set) var stopRun: Int?
    public let local: Bool?
    public let parentRun: Int?
    public let taskHref: String?

    var excludingProgress: Self {
        guard state == "working", !isQuietOrOffline else { return self }
        var copy = self
        copy.activeStepAt = nil
        copy.now = nil
        copy.signalAt = nil
        copy.activity = nil
        copy.subagentCount = 0
        copy.changedFiles = 0
        copy.insertions = nil
        copy.deletions = nil
        if stepStates?.allSatisfy({ ["pending", "in_progress", "completed"].contains($0) }) == true {
            copy.stepStates = nil
        }
        return copy
    }

    public init(
        runId: Int,
        taskId: String,
        title: String = "",
        project: String? = nil,
        role: String = "builder",
        provider: String = "",
        model: String? = nil,
        seen: Bool? = nil,
        rootId: String? = nil,
        activeStepAt: String? = nil,
        state: String = "working",
        now: String? = nil,
        plan: LivePlan? = nil,
        subagentCount: Int = 0,
        changedFiles: Int = 0,
        insertions: Int? = nil,
        deletions: Int? = nil,
        startedAt: String? = nil,
        endedAt: String? = nil,
        why: String? = nil,
        stuckWhy: String? = nil,
        stepStates: [String]? = nil,
        signalAt: String? = nil,
        activity: String? = nil,
        quietSince: String? = nil,
        local: Bool? = nil,
        parentRun: Int? = nil,
        taskHref: String? = nil
    ) {
        self.runId = runId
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
        self.plan = plan
        self.subagentCount = subagentCount
        self.changedFiles = changedFiles
        self.insertions = insertions
        self.deletions = deletions
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.why = why
        self.stuckWhy = stuckWhy
        self.stepStates = stepStates
        self.signalAt = signalAt
        self.activity = activity
        self.quietSince = quietSince
        self.local = local
        self.parentRun = parentRun
        self.taskHref = taskHref
    }

    private enum CodingKeys: String, CodingKey {
        case signalAt, activity, stepStates, fileOverlap
        case seen, rootId, activeStepAt, runId, id, taskId, title, project, role, provider, agent, model, modelChange, state, now, current, plan
        case subagentCount, changedFiles, insertions, deletions
        case startedAt, endedAt, why, stuckWhy, quietSince, local, parentRun, taskHref, pause, canSteer, stopRun
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        seen = try c.decodeIfPresent(Bool.self, forKey: .seen)
        if let r = try c.decodeIfPresent(Int.self, forKey: .runId) {
            runId = r
        } else if let r = try c.decodeIfPresent(Int.self, forKey: .id) {
            runId = r
        } else if let s = try c.decodeIfPresent(String.self, forKey: .runId), let r = Int(s) {
            runId = r
        } else if let s = try c.decodeIfPresent(String.self, forKey: .id), let r = Int(s) {
            runId = r
        } else {
            runId = 0
        }
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        project = try c.decodeIfPresent(String.self, forKey: .project)
        role = try c.decodeIfPresent(String.self, forKey: .role) ?? "builder"
        provider = try c.decodeIfPresent(String.self, forKey: .provider)
            ?? (try c.decodeIfPresent(String.self, forKey: .agent))
            ?? ""
        model = try c.decodeIfPresent(String.self, forKey: .model)
        modelChange = try c.decodeIfPresent(String.self, forKey: .modelChange)
        rootId = try c.decodeIfPresent(String.self, forKey: .rootId)
        activeStepAt = try c.decodeIfPresent(String.self, forKey: .activeStepAt)
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "working"
        fileOverlap = try c.decodeIfPresent(String.self, forKey: .fileOverlap)
        plan = try? c.decode(LivePlan.self, forKey: .plan)
        struct Current: Decodable { let text: String }
        now = try (try? c.decode(Current.self, forKey: .current))?.text ?? c.decodeIfPresent(String.self, forKey: .now)
        subagentCount = max(0, try c.decodeIfPresent(Int.self, forKey: .subagentCount) ?? 0)
        usage = try? SessionUsage(from: decoder)
        changedFiles = max(0, try c.decodeIfPresent(Int.self, forKey: .changedFiles) ?? 0)
        insertions = try c.decodeIfPresent(Int.self, forKey: .insertions)
        deletions = try c.decodeIfPresent(Int.self, forKey: .deletions)
        startedAt = try c.decodeIfPresent(String.self, forKey: .startedAt)
        endedAt = try c.decodeIfPresent(String.self, forKey: .endedAt)
        why = try c.decodeIfPresent(String.self, forKey: .why)
        stuckWhy = try c.decodeIfPresent(String.self, forKey: .stuckWhy)
        stepStates = try c.decodeIfPresent([String].self, forKey: .stepStates)
        activity = try c.decodeIfPresent(String.self, forKey: .activity)
        signalAt = try c.decodeIfPresent(String.self, forKey: .signalAt)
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
        try c.encode(runId, forKey: .runId)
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
        try c.encodeIfPresent(now, forKey: .now)
        try c.encodeIfPresent(fileOverlap, forKey: .fileOverlap)
        try c.encodeIfPresent(plan, forKey: .plan)
        try c.encode(subagentCount, forKey: .subagentCount)
        try c.encode(changedFiles, forKey: .changedFiles)
        try c.encodeIfPresent(insertions, forKey: .insertions)
        try c.encodeIfPresent(deletions, forKey: .deletions)
        try c.encodeIfPresent(startedAt, forKey: .startedAt)
        try c.encodeIfPresent(endedAt, forKey: .endedAt)
        try c.encodeIfPresent(why, forKey: .why)
        try c.encodeIfPresent(stuckWhy, forKey: .stuckWhy)
        try c.encodeIfPresent(stepStates, forKey: .stepStates)
        try c.encodeIfPresent(activity, forKey: .activity)
        try c.encodeIfPresent(signalAt, forKey: .signalAt)
        try c.encodeIfPresent(quietSince, forKey: .quietSince)
        try c.encodeIfPresent(pause, forKey: .pause)
        try c.encodeIfPresent(canSteer, forKey: .canSteer)
        try c.encodeIfPresent(stopRun, forKey: .stopRun)
        try c.encodeIfPresent(local, forKey: .local)
        try c.encodeIfPresent(parentRun, forKey: .parentRun)
        try c.encodeIfPresent(taskHref, forKey: .taskHref)
    }

    public var shelfLane: LiveShelfModel.Lane? {
        .init(thread: .task(rootId ?? taskId), run: runId > 0 ? runId : nil, task: taskId, provider: provider, title: title, project: project,
              state: state, seen: seen, quiet: isQuietOrOffline, now: now,
              steps: plan?.items.map { .init($0.text, $0.status) } ?? [],
              startedAt: startedAt, activeStepAt: activeStepAt, signalAt: signalAt, endedAt: endedAt)
    }

    public var isQuietOrOffline: Bool {
        why == "quiet" || stuckWhy == "quiet" || watchLine?.hasPrefix("Quiet ·") == true || watchLine?.hasPrefix("Worker offline") == true
    }

    public var watchLine: String? {
        guard let line = now?.trimmingCharacters(in: .whitespacesAndNewlines), !line.isEmpty,
              !["working", "work in progress", "building"].contains(line.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".…"))) else { return nil }
        return line
    }

    public var isPaused: Bool { state == "paused" || state == "parked" }
    public var isActive: Bool { state == "working" || state == "needs-you" || state == "paused" }

    public var agentLabel: String? {
        let parts = [provider, modelChange ?? model].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: " / ")
    }

    public var peekSummary: PeekSummary {
        PeekSummary(
            title: title,
            state: state,
            role: role,
            agentLine: agentLabel,
            now: watchLine ?? stuckWhy ?? why,
            subagentCount: subagentCount,
            changedFiles: changedFiles,
            insertions: insertions,
            deletions: deletions,
            startedAt: startedAt
        )
    }
}

/// Response from Companion RPC `agents.live`.
public struct LiveFleetResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let tiles: [LiveFleetTile]

    public init(version: Int = 1, tiles: [LiveFleetTile] = []) {
        self.version = version
        self.tiles = tiles
    }

    private enum CodingKeys: String, CodingKey { case version, tiles }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        tiles = try c.decodeIfPresent([LiveFleetTile].self, forKey: .tiles) ?? []
    }
}

/// Response from Companion RPC `run.diff` without a `file` parameter.
/// Matches `ResultDiff` plus optional `live: Bool`.
public struct LiveRunDiff: Codable, Equatable, Sendable {
    public let version: Int
    public let task: String
    public let run: Int?
    public private(set) var totals: ResultDiffTotals?
    public private(set) var files: [ResultDiffEntry]
    public var excludingProgress: Self {
        guard live, problem == nil else { return self }
        var copy = self
        copy.totals = nil
        copy.files = []
        return copy
    }
    public let patchTruncated: Bool
    public let problem: String?
    public let live: Bool

    public init(
        version: Int = 1,
        task: String,
        run: Int? = nil,
        totals: ResultDiffTotals? = nil,
        files: [ResultDiffEntry] = [],
        patchTruncated: Bool = false,
        problem: String? = nil,
        live: Bool = true
    ) {
        self.version = version
        self.task = task
        self.run = run
        self.totals = totals
        self.files = files
        self.patchTruncated = patchTruncated
        self.problem = problem
        self.live = live
    }

    private enum CodingKeys: String, CodingKey {
        case version, task, run, totals, files, patchTruncated, problem, live
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        task = try c.decodeIfPresent(String.self, forKey: .task) ?? ""
        run = try c.decodeIfPresent(Int.self, forKey: .run)
        totals = try c.decodeIfPresent(ResultDiffTotals.self, forKey: .totals)
        files = try c.decodeIfPresent([ResultDiffEntry].self, forKey: .files) ?? []
        patchTruncated = try c.decodeIfPresent(Bool.self, forKey: .patchTruncated) ?? false
        problem = try c.decodeIfPresent(String.self, forKey: .problem)
        live = try c.decodeIfPresent(Bool.self, forKey: .live) ?? true
    }

    public var asResultDiff: ResultDiff {
        ResultDiff(
            version: version,
            task: task,
            run: run,
            totals: totals,
            files: files,
            patchTruncated: patchTruncated,
            problem: problem,
            source: nil,
            current: false
        )
    }
}

/// Response from Companion RPC `run.diff` with `{ run, file }`.
/// Matches `ResultDiffFile` plus optional `live: Bool`.
public struct LiveRunDiffFile: Codable, Equatable, Sendable {
    public let version: Int
    public let task: String
    public let run: Int
    public let file: ResultDiffFileBody
    public let linesTruncated: Bool
    public let live: Bool

    public init(
        version: Int = 1,
        task: String,
        run: Int,
        file: ResultDiffFileBody,
        linesTruncated: Bool = false,
        live: Bool = true
    ) {
        self.version = version
        self.task = task
        self.run = run
        self.file = file
        self.linesTruncated = linesTruncated
        self.live = live
    }

    private enum CodingKeys: String, CodingKey {
        case version, task, run, file, linesTruncated, live
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        task = try c.decodeIfPresent(String.self, forKey: .task) ?? ""
        run = try c.decodeIfPresent(Int.self, forKey: .run) ?? 0
        file = try c.decode(ResultDiffFileBody.self, forKey: .file)
        linesTruncated = try c.decodeIfPresent(Bool.self, forKey: .linesTruncated) ?? false
        live = try c.decodeIfPresent(Bool.self, forKey: .live) ?? true
    }

    public var asResultDiffFile: ResultDiffFile {
        ResultDiffFile(
            version: version,
            task: task,
            run: run,
            file: file,
            linesTruncated: linesTruncated
        )
    }
}

/// Defensive response for `task.pause` / `task.resume` (`{ id }`).
public struct TaskPauseResumeResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let id: String?
    public let paused: Bool?
    public let resumed: Bool?

    public init(ok: Bool = true, id: String? = nil, paused: Bool? = nil, resumed: Bool? = nil) {
        self.ok = ok
        self.id = id
        self.paused = paused
        self.resumed = resumed
    }

    private enum CodingKeys: String, CodingKey { case ok, id, task, paused, resumed }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        id = try c.decodeIfPresent(String.self, forKey: .id)
            ?? (try c.decodeIfPresent(String.self, forKey: .task))
        paused = try c.decodeIfPresent(Bool.self, forKey: .paused)
        resumed = try c.decodeIfPresent(Bool.self, forKey: .resumed)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(ok, forKey: .ok)
        try c.encodeIfPresent(id, forKey: .id)
        try c.encodeIfPresent(paused, forKey: .paused)
        try c.encodeIfPresent(resumed, forKey: .resumed)
    }
}

public extension DirectChatSummary {
    func shelfLane(turboPending: Bool = false, detail: DirectChatSummary? = nil) -> LiveShelfModel.Lane? {
        guard turboPending || sessionView?.needsAnswer == true || live?.status == .asking || live?.status == .working else { return nil }
        let card = ThreadCard(self, turboPending: turboPending)
        guard card.status == .asking || card.status == .working else { return nil }
        let matching = detail?.id == id && detail?.live?.signalAt == live?.signalAt && detail?.live?.startedAt == live?.startedAt
        let titles = matching && detail?.live?.steps?.map(\.state) == card.steps.map(\.state) ? detail?.live?.steps : nil
        let steps = card.steps.enumerated().map { index, step in
            let active = step.state == "in_progress"
            let title = titles?[index].title ?? step.title ?? (active ? card.activity : nil) ?? "Step \(index + 1)"
            return LiveShelfModel.Step(title, active ? "active" : step.state == "completed" ? "done" : step.state)
        }
        return .init(thread: .direct(id), provider: agent, title: title, project: project, state: card.status == .asking ? "needs-you" : "working",
                     now: card.activity ?? live?.activity, steps: steps, startedAt: live?.startedAt, signalAt: live?.signalAt)
    }
}
