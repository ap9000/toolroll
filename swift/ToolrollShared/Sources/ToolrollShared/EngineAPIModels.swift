import Foundation

public protocol OpenWireEnum: RawRepresentable, Codable, Sendable, Hashable where RawValue == String {
    static var other: Self { get }
}

extension OpenWireEnum {
    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? Self.other
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }
}

public enum EngineContractDigest {
    public static let engineContractDigest = "4af3125f1958974d200ecbb993fdff6ac5bacab189b7ae144c60cfc74b4ad4aa"
    public static let engineAPIVersion = 1
}

public enum EngineAPIConstants {
    public static let diffContextMax = 100
}

public enum FlexibleLevel: String, OpenWireEnum {
    case supervised
    case auto
    case full
    case other
}

public enum ThreadQuestionKind: String, OpenWireEnum {
    case permission
    case question
    case other
}

public enum AnswerState: String, OpenWireEnum {
    case pending
    case decided
    case sending
    case sent
    case delivered
    case notSent = "not-sent"
    case uncertain
    case withdrawn
    case other
}

public enum ThreadRuntime: String, OpenWireEnum {
    case streamJson = "stream-json"
    case interactive
    case other
}

public enum TerminalLifecycle: String, OpenWireEnum {
    case starting
    case live
    case stopping
    case exited
    case unresolved
    case other
}

public enum TerminalViewing: String, OpenWireEnum {
    case detached
    case viewing
    case other
}

public enum TerminalControl: String, OpenWireEnum {
    case none
    case thisClient = "self"
    case other
}

public enum ForYouKind: String, OpenWireEnum {
    case approve
    case answer
    case failed
    case review
    case other
}

public enum WorkStatusTone: String, OpenWireEnum {
    case attention
    case problem
    case live
    case ready
    case done
    case muted
    case neutral
    case other
}

public enum WorkWordTone: String, OpenWireEnum {
    case none = ""
    case needs
    case ask
    case live
    case done
    case failed
    case other
}

public enum WorkRowGroup: String, OpenWireEnum {
    case decide
    case review
    case unblock
    case building
    case rest
    case other
}

public enum WorkCheck: String, OpenWireEnum {
    case failed
    case stale
    case unreadable
    case other
}

public enum NeedState: String, OpenWireEnum {
    case needs
    case running
    case queued
    case done
    case other
}

public enum WorkAsk: String, OpenWireEnum {
    case release
    case approve
    case answer
    case flow
    case wrong
    case review
    case setup
    case other
}

public enum NeedGroupKey: String, OpenWireEnum {
    case decide
    case review
    case unblock
    case other
}

public enum StepChain: String, OpenWireEnum {
    case planFirst = "plan-first"
    case justCode = "just-code"
    case other
}

public enum StepKey: String, OpenWireEnum {
    case plan
    case approve
    case build
    case checks
    case review
    case ready
    case other
}

public enum StepState: String, OpenWireEnum {
    case done
    case current
    case stuck
    case skipped
    case todo
    case other
}

public enum StepMark: String, OpenWireEnum {
    case done
    case needs
    case live
    case wait
    case stuck
    case skipped
    case todo
    case other
}

public enum DiffLineKind: String, OpenWireEnum {
    case context
    case addition
    case deletion
    case meta
    case other
}

public enum InstallMode: String, OpenWireEnum {
    case solo
    case team
    case other
}

public enum DefaultChain: String, OpenWireEnum {
    case justCode = "just-code"
    case planFirst = "plan-first"
    case other
}

/// An open set of ids: one this client doesn't know keeps its raw string and is sent back unchanged.
public struct DirectChatProvider: RawRepresentable, Codable, Sendable, Hashable, ExpressibleByStringLiteral {
    public let rawValue: String

    public init(rawValue: String) { self.rawValue = rawValue }
    public init(stringLiteral value: String) { self.rawValue = value }

    public init(from decoder: Decoder) throws {
        rawValue = try decoder.singleValueContainer().decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }

    public static let claude = DirectChatProvider(rawValue: "claude")
    public static let codex = DirectChatProvider(rawValue: "codex")
    public static let openrouter = DirectChatProvider(rawValue: "openrouter")
    public static let gemini = DirectChatProvider(rawValue: "gemini")
    public static let opencode = DirectChatProvider(rawValue: "opencode")
    public static let cursor = DirectChatProvider(rawValue: "cursor")
    public static let cline = DirectChatProvider(rawValue: "cline")
    public static let qwen = DirectChatProvider(rawValue: "qwen")
    public static let goose = DirectChatProvider(rawValue: "goose")
    public static let antigravity = DirectChatProvider(rawValue: "antigravity")
    public static let grok = DirectChatProvider(rawValue: "grok")
    public static let copilot = DirectChatProvider(rawValue: "copilot")
    public static let kiro = DirectChatProvider(rawValue: "kiro")
    public static let amp = DirectChatProvider(rawValue: "amp")
    public static let droid = DirectChatProvider(rawValue: "droid")
    public static let pi = DirectChatProvider(rawValue: "pi")
    public static let known: [DirectChatProvider] = [.claude, .codex, .openrouter, .gemini, .opencode, .cursor, .cline, .qwen, .goose, .antigravity, .grok, .copilot, .kiro, .amp, .droid, .pi]
    public var isKnown: Bool { Self.known.contains(self) }
}

public enum DirectChatTurnStatus: String, OpenWireEnum {
    case running
    case completed
    case stopped
    case failed
    case interrupted
    case other
}

public enum DirectChatToolStatus: String, OpenWireEnum {
    case running
    case done
    case error
    case other
}

public enum DirectChatArtifactKind: String, OpenWireEnum {
    case output
    case attachment
    case other
}

public enum DirectChatShipMode: String, OpenWireEnum {
    case ship
    case keepBranch = "keep-branch"
    case other
}

public enum DirectChatShipState: String, OpenWireEnum {
    case kept
    case imported
    case armed
    case completed
    case merging
    case merged
    case cancelled
    case failed
    case other
}

public enum LiveRecordKind: String, OpenWireEnum {
    case `open`
    case start
    case progress
    case reviewer
    case say
    case you
    case step
    case done
    case cut
    case cap
    case child
    case end
    case over
    case other
}

public struct StepPasskeyHints: Codable, Equatable, Sendable {
    public let protectedWork: Bool?
    public let release: Bool?
    public let protectedPaths: [String]?

    public init(protectedWork: Bool? = nil, release: Bool? = nil, protectedPaths: [String]? = nil) {
        self.protectedWork = protectedWork
        self.release = release
        self.protectedPaths = protectedPaths
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        protectedWork = try? c.decodeIfPresent(Bool.self, forKey: .protectedWork)
        release = try? c.decodeIfPresent(Bool.self, forKey: .release)
        protectedPaths = try? c.decodeIfPresent([String].self, forKey: .protectedPaths)
    }
}

public struct StepFinish: Codable, Equatable, Sendable {
    public struct Kept: Codable, Equatable, Sendable {
        public let commit: String
        public let branch: String
        public let command: String?

        public init(commit: String, branch: String, command: String? = nil) {
            self.commit = commit
            self.branch = branch
            self.command = command
        }
    }

    public let step: String
    public let canAct: Bool
    public let accepted: Bool?
    public let run: Int?
    public let receipt: String?
    public let target: String?
    public let pr: Int?
    public let url: String?
    public let state: String?
    public let label: String?
    public let detail: String?
    public let method: String?
    public let base: String?
    public let canMerge: Bool?
    public let anyway: String?
    public let mergeCommit: String?
    public let branch: String?
    public let landed: String?
    public let canLand: Bool?
    public let canUndo: Bool?
    public let kept: Kept?

    public init(
        step: String, canAct: Bool, accepted: Bool? = nil, run: Int? = nil, receipt: String? = nil, target: String? = nil, pr: Int? = nil,
        url: String? = nil, state: String? = nil, label: String? = nil, detail: String? = nil, method: String? = nil, base: String? = nil,
        canMerge: Bool? = nil, anyway: String? = nil, mergeCommit: String? = nil, branch: String? = nil, landed: String? = nil,
        canLand: Bool? = nil, canUndo: Bool? = nil, kept: Kept? = nil
    ) {
        self.step = step
        self.canAct = canAct
        self.accepted = accepted
        self.run = run
        self.receipt = receipt
        self.target = target
        self.pr = pr
        self.url = url
        self.state = state
        self.label = label
        self.detail = detail
        self.method = method
        self.base = base
        self.canMerge = canMerge
        self.anyway = anyway
        self.mergeCommit = mergeCommit
        self.branch = branch
        self.landed = landed
        self.canLand = canLand
        self.canUndo = canUndo
        self.kept = kept
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        step = try c.decode(String.self, forKey: .step)
        canAct = (try? c.decodeIfPresent(Bool.self, forKey: .canAct)) ?? false
        accepted = try? c.decodeIfPresent(Bool.self, forKey: .accepted)
        run = try? c.decodeIfPresent(Int.self, forKey: .run)
        receipt = try? c.decodeIfPresent(String.self, forKey: .receipt)
        target = try? c.decodeIfPresent(String.self, forKey: .target)
        pr = try? c.decodeIfPresent(Int.self, forKey: .pr)
        url = try? c.decodeIfPresent(String.self, forKey: .url)
        state = try? c.decodeIfPresent(String.self, forKey: .state)
        label = try? c.decodeIfPresent(String.self, forKey: .label)
        detail = try? c.decodeIfPresent(String.self, forKey: .detail)
        method = try? c.decodeIfPresent(String.self, forKey: .method)
        base = try? c.decodeIfPresent(String.self, forKey: .base)
        canMerge = try? c.decodeIfPresent(Bool.self, forKey: .canMerge)
        anyway = try? c.decodeIfPresent(String.self, forKey: .anyway)
        mergeCommit = try? c.decodeIfPresent(String.self, forKey: .mergeCommit)
        branch = try? c.decodeIfPresent(String.self, forKey: .branch)
        landed = try? c.decodeIfPresent(String.self, forKey: .landed)
        canLand = try? c.decodeIfPresent(Bool.self, forKey: .canLand)
        canUndo = try? c.decodeIfPresent(Bool.self, forKey: .canUndo)
        kept = try? c.decodeIfPresent(Kept.self, forKey: .kept)
    }
}

public struct StepQuestion: Codable, Equatable, Sendable {
    public struct Option: Codable, Equatable, Sendable, Identifiable {
        public let id: String
        public let label: String
        public let consequence: String
        public let recommended: Bool
        public let reversible: Bool

        public init(id: String, label: String, consequence: String, recommended: Bool, reversible: Bool) {
            self.id = id
            self.label = label
            self.consequence = consequence
            self.recommended = recommended
            self.reversible = reversible
        }

        private enum CodingKeys: String, CodingKey { case id, label, consequence, recommended, reversible }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            label = try c.decode(String.self, forKey: .label)
            consequence = (try? c.decodeIfPresent(String.self, forKey: .consequence)) ?? ""
            recommended = (try? c.decodeIfPresent(Bool.self, forKey: .recommended)) ?? false
            reversible = (try? c.decodeIfPresent(Bool.self, forKey: .reversible)) ?? true
        }
    }

    public let id: Int
    public let text: String
    public let recap: String
    public let agent: String?
    public let options: [Option]

    public init(id: Int, text: String, recap: String, agent: String? = nil, options: [Option]) {
        self.id = id
        self.text = text
        self.recap = recap
        self.agent = agent
        self.options = options
    }
}

public enum LiveSessionId: Codable, Equatable, Sendable {
    case run(Int)
    case thread(String)

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let n = try? c.decode(Int.self) {
            self = .run(n)
        } else {
            self = .thread(try c.decode(String.self))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .run(let n): try c.encode(n)
        case .thread(let s): try c.encode(s)
        }
    }
}

public struct SessionProcess: Codable, Equatable, Sendable {
    public let pid: Int
    public let group: Bool
    public let cpuPercent: Double?
    public let rssBytes: Int?

    public init(pid: Int, group: Bool, cpuPercent: Double? = nil, rssBytes: Int? = nil) {
        self.pid = pid
        self.group = group
        self.cpuPercent = cpuPercent
        self.rssBytes = rssBytes
    }
}

public struct SessionInfo: Codable, Equatable, Sendable {
    public let version: Int
    public let run: Int?
    public let threadId: String?
    public let live: Bool
    public let provider: String?
    public let model: String?
    public let effort: String?
    public let requestedEffort: String?
    public let startedAt: String?
    public let finishedAt: String?
    public let elapsedMs: Int?
    public let latestTurnOnly: Bool?
    public let tokensIn: Int?
    public let tokensOut: Int?
    public let cacheRead: Int?
    public let cacheWrite: Int?
    public let costUsd: Double?
    public let coveredByPlan: Bool?
    public let providerSessionId: String?
    public let project: String?
    public let folder: String?
    public let branch: String?
    public let access: String?
    public let network: String?
    public let processes: [SessionProcess]?
    public let moreProcesses: Bool?

    public init(version: Int = 1, run: Int? = nil, threadId: String? = nil, live: Bool, provider: String? = nil, model: String? = nil, effort: String? = nil, requestedEffort: String? = nil, startedAt: String? = nil, finishedAt: String? = nil, elapsedMs: Int? = nil, latestTurnOnly: Bool? = nil, tokensIn: Int? = nil, tokensOut: Int? = nil, cacheRead: Int? = nil, cacheWrite: Int? = nil, costUsd: Double? = nil, coveredByPlan: Bool? = nil, providerSessionId: String? = nil, project: String? = nil, folder: String? = nil, branch: String? = nil, access: String? = nil, network: String? = nil, processes: [SessionProcess]? = nil, moreProcesses: Bool? = nil) {
        self.version = version
        self.run = run
        self.threadId = threadId
        self.live = live
        self.provider = provider
        self.model = model
        self.effort = effort
        self.requestedEffort = requestedEffort
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.elapsedMs = elapsedMs
        self.latestTurnOnly = latestTurnOnly
        self.tokensIn = tokensIn
        self.tokensOut = tokensOut
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.costUsd = costUsd
        self.coveredByPlan = coveredByPlan
        self.providerSessionId = providerSessionId
        self.project = project
        self.folder = folder
        self.branch = branch
        self.access = access
        self.network = network
        self.processes = processes
        self.moreProcesses = moreProcesses
    }
}

public struct LiveSessionRef: Codable, Equatable, Sendable {
    public let kind: String
    public let id: LiveSessionId
    public let task: String?

    public init(kind: String, id: LiveSessionId, task: String? = nil) {
        self.kind = kind
        self.id = id
        self.task = task
    }
}

public struct LiveRecord: Codable, Equatable, Sendable {
    public let kind: LiveRecordKind
    public let at: String?
    public let text: [String]?
    public let stepId: String?
    public let stepKind: String?
    public let target: String?
    public let once: Bool?
    public let ok: Bool?
    public let out: [String]?
    public let stream: Int?
    public let detail: String?
    public let parent: String?
    public let via: Int?
    public let desc: String?
    public let dropped: Int?

    enum CodingKeys: String, CodingKey {
        case k, at, t, id, kind, target, once, ok, out, s, detail, parent, via, desc, dropped
    }

    public init(
        kind: LiveRecordKind, at: String? = nil, text: [String]? = nil, stepId: String? = nil,
        stepKind: String? = nil, target: String? = nil, once: Bool? = nil, ok: Bool? = nil, out: [String]? = nil,
        stream: Int? = nil, detail: String? = nil, parent: String? = nil, via: Int? = nil, desc: String? = nil, dropped: Int? = nil
    ) {
        self.kind = kind
        self.at = at
        self.text = text
        self.stepId = stepId
        self.stepKind = stepKind
        self.target = target
        self.once = once
        self.ok = ok
        self.out = out
        self.stream = stream
        self.detail = detail
        self.parent = parent
        self.via = via
        self.desc = desc
        self.dropped = dropped
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(LiveRecordKind.self, forKey: .k)
        at = try c.decodeIfPresent(String.self, forKey: .at)
        text = try c.decodeIfPresent([String].self, forKey: .t)
        stepId = try c.decodeIfPresent(String.self, forKey: .id)
        stepKind = try c.decodeIfPresent(String.self, forKey: .kind)
        target = try c.decodeIfPresent(String.self, forKey: .target)
        once = try c.decodeIfPresent(Bool.self, forKey: .once)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok)
        out = try c.decodeIfPresent([String].self, forKey: .out)
        stream = try c.decodeIfPresent(Int.self, forKey: .s)
        detail = try c.decodeIfPresent(String.self, forKey: .detail)
        parent = try c.decodeIfPresent(String.self, forKey: .parent)
        via = try c.decodeIfPresent(Int.self, forKey: .via)
        desc = try c.decodeIfPresent(String.self, forKey: .desc)
        dropped = try c.decodeIfPresent(Int.self, forKey: .dropped)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(kind, forKey: .k)
        try c.encodeIfPresent(at, forKey: .at)
        try c.encodeIfPresent(text, forKey: .t)
        try c.encodeIfPresent(stepId, forKey: .id)
        try c.encodeIfPresent(stepKind, forKey: .kind)
        try c.encodeIfPresent(target, forKey: .target)
        try c.encodeIfPresent(once, forKey: .once)
        try c.encodeIfPresent(ok, forKey: .ok)
        try c.encodeIfPresent(out, forKey: .out)
        try c.encodeIfPresent(stream, forKey: .s)
        try c.encodeIfPresent(detail, forKey: .detail)
        try c.encodeIfPresent(parent, forKey: .parent)
        try c.encodeIfPresent(via, forKey: .via)
        try c.encodeIfPresent(desc, forKey: .desc)
        try c.encodeIfPresent(dropped, forKey: .dropped)
    }
}

public struct LiveWindow: Codable, Equatable, Sendable {
    public let ok: Bool
    public let records: [LiveRecord]?
    public let cursor: String?
    public let restarted: Bool?
    public let earlier: Bool?
    public let quarantined: Int?
    public let skipped: Int?
    public let more: Bool?
    public let reason: String?

    public init(ok: Bool, records: [LiveRecord]? = nil, cursor: String? = nil, restarted: Bool? = nil, earlier: Bool? = nil, quarantined: Int? = nil, skipped: Int? = nil, more: Bool? = nil, reason: String? = nil) {
        self.ok = ok
        self.records = records
        self.cursor = cursor
        self.restarted = restarted
        self.earlier = earlier
        self.quarantined = quarantined
        self.skipped = skipped
        self.more = more
        self.reason = reason
    }
}

public struct ThreadAgent: Codable, Equatable, Sendable {
    public let provider: String
    public let model: String

    public init(provider: String, model: String) {
        self.provider = provider
        self.model = model
    }
}

public struct ThreadTurn: Codable, Equatable, Sendable {
    public let seq: Int
    public let status: String
    public let costUsd: Double?
    public let costBasis: String?
    public let endWords: String?
    public let billing: String?

    public init(seq: Int, status: String, costUsd: Double? = nil, costBasis: String? = nil, endWords: String? = nil, billing: String? = nil) {
        self.seq = seq
        self.status = status
        self.costUsd = costUsd
        self.costBasis = costBasis
        self.endWords = endWords
        self.billing = billing
    }
}

public struct ThreadPart: Codable, Equatable, Sendable {
    public let id: String
    public let question: String
    public let options: [String]

    public init(id: String, question: String, options: [String] = []) {
        self.id = id
        self.question = question
        self.options = options
    }
}

public struct ThreadQuestion: Codable, Equatable, Sendable {
    public let request: String
    public let kind: ThreadQuestionKind
    public let title: String
    public let detail: String?
    public let tool: String?
    public let complete: Bool
    public let digest: String
    public let state: AnswerState
    public let answerable: Bool
    public let parts: [ThreadPart]

    public init(request: String, kind: ThreadQuestionKind, title: String, detail: String? = nil, tool: String? = nil, complete: Bool, digest: String, state: AnswerState, answerable: Bool, parts: [ThreadPart] = []) {
        self.request = request
        self.kind = kind
        self.title = title
        self.detail = detail
        self.tool = tool
        self.complete = complete
        self.digest = digest
        self.state = state
        self.answerable = answerable
        self.parts = parts
    }
}

public struct ThreadTerminal: Codable, Equatable, Sendable {
    public let available: Bool
    public let launch: String
    public let generation: Int
    public let lifecycle: TerminalLifecycle
    public let viewing: TerminalViewing
    public let control: TerminalControl
    public let `protocol`: Int
    public let cols: Int
    public let rows: Int

    public init(available: Bool, launch: String, generation: Int, lifecycle: TerminalLifecycle, viewing: TerminalViewing, control: TerminalControl, `protocol`: Int, cols: Int, rows: Int) {
        self.available = available
        self.launch = launch
        self.generation = generation
        self.lifecycle = lifecycle
        self.viewing = viewing
        self.control = control
        self.`protocol` = `protocol`
        self.cols = cols
        self.rows = rows
    }
}

public struct ThreadEnded: Codable, Equatable, Sendable {
    public let words: String
    public let stopPending: Bool

    public init(words: String, stopPending: Bool) {
        self.words = words
        self.stopPending = stopPending
    }
}

public struct ThreadShip: Codable, Equatable, Sendable {
    public let seq: Int
    public let state: String
    public let words: String

    public init(seq: Int, state: String, words: String) {
        self.seq = seq
        self.state = state
        self.words = words
    }
}

public struct ThreadFacts: Codable, Equatable, Sendable {
    public let version: String
    public let title: String
    public let project: String?
    public let level: FlexibleLevel?
    public let agent: ThreadAgent?
    public let turn: ThreadTurn?
    public let questions: [ThreadQuestion]
    public let runtime: ThreadRuntime?
    public let terminal: ThreadTerminal?
    public let ended: ThreadEnded?
    public let ship: ThreadShip?

    public init(version: String, title: String, project: String? = nil, level: FlexibleLevel? = nil, agent: ThreadAgent? = nil, turn: ThreadTurn? = nil, questions: [ThreadQuestion] = [], runtime: ThreadRuntime? = nil, terminal: ThreadTerminal? = nil, ended: ThreadEnded? = nil, ship: ThreadShip? = nil) {
        self.version = version
        self.title = title
        self.project = project
        self.level = level
        self.agent = agent
        self.turn = turn
        self.questions = questions
        self.runtime = runtime
        self.terminal = terminal
        self.ended = ended
        self.ship = ship
    }
}

public struct LiveSessionWindow: Codable, Equatable, Sendable {
    public let version: Int
    public let session: LiveSessionRef
    public let room: String
    public let live: Bool
    public let file: String
    public let window: LiveWindow
    public let thread: ThreadFacts?

    public init(version: Int = 1, session: LiveSessionRef, room: String, live: Bool, file: String, window: LiveWindow, thread: ThreadFacts? = nil) {
        self.version = version
        self.session = session
        self.room = room
        self.live = live
        self.file = file
        self.window = window
        self.thread = thread
    }
}

public struct ThreadRow: Codable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let project: String?
    public let level: FlexibleLevel?
    public let live: Bool
    public let waiting: Int
    public let costUsd: Double?
    public let turn: String?
    public let ended: Bool
    public let stopPending: Bool
    public let ship: String?
    public let turnSeq: Int?
    public let shipSeq: Int?

    public init(id: String, title: String, project: String? = nil, level: FlexibleLevel? = nil, live: Bool, waiting: Int, costUsd: Double? = nil, turn: String? = nil, ended: Bool, stopPending: Bool, ship: String? = nil, turnSeq: Int? = nil, shipSeq: Int? = nil) {
        self.id = id
        self.title = title
        self.project = project
        self.level = level
        self.live = live
        self.waiting = waiting
        self.costUsd = costUsd
        self.turn = turn
        self.ended = ended
        self.stopPending = stopPending
        self.ship = ship
        self.turnSeq = turnSeq
        self.shipSeq = shipSeq
    }
}

public struct LiveThreads: Codable, Equatable, Sendable {
    public let version: Int
    public let on: Bool?
    public let threads: [ThreadRow]

    public init(version: Int = 1, on: Bool? = nil, threads: [ThreadRow] = []) {
        self.version = version
        self.on = on
        self.threads = threads
    }
}

public struct ForYouLabels: Codable, Equatable, Sendable {
    public let first: String
    public let other: String

    public init(first: String, other: String) {
        self.first = first
        self.other = other
    }
}

public struct NeedAction: Codable, Equatable, Sendable {
    public let label: String
    public let href: String

    public init(label: String, href: String) {
        self.label = label
        self.href = href
    }
}

public struct ForYouBefore: Codable, Equatable, Sendable {
    public let line: String
    public let href: String?
    public let working: Bool

    public init(line: String, href: String? = nil, working: Bool) {
        self.line = line
        self.href = href
        self.working = working
    }
}

public struct ForYouWaitingLabels: Codable, Equatable, Sendable {
    public let `open`: String
    public let closed: String

    public init(`open`: String, closed: String) {
        self.`open` = `open`
        self.closed = closed
    }
}

public struct ForYouRow: Codable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let href: String
    public let line: String

    public init(id: String, title: String, href: String, line: String) {
        self.id = id
        self.title = title
        self.href = href
        self.line = line
    }
}

public struct ForYouWaiting: Codable, Equatable, Sendable {
    public let count: Int
    public let approved: Int
    public let `open`: Bool
    public let labels: ForYouWaitingLabels?
    public let first: Int
    public let seeAll: String?
    public let rows: [ForYouRow]
    public let more: NeedAction?

    public init(count: Int, approved: Int, `open`: Bool, labels: ForYouWaitingLabels? = nil, first: Int, seeAll: String? = nil, rows: [ForYouRow] = [], more: NeedAction? = nil) {
        self.count = count
        self.approved = approved
        self.`open` = `open`
        self.labels = labels
        self.first = first
        self.seeAll = seeAll
        self.rows = rows
        self.more = more
    }
}

public struct ForYouGroup: Codable, Equatable, Sendable {
    public let seen: Bool?
    public let provider: String?
    public let id: String
    public let title: String
    public let href: String
    public let project: String?
    public let at: String
    public let kind: ForYouKind
    public let sentence: String?
    public let action: NeedAction
    public let before: ForYouBefore?
    public let waiting: ForYouWaiting?

    public init(seen: Bool? = nil, provider: String? = nil, id: String, title: String, href: String, project: String? = nil, at: String, kind: ForYouKind, sentence: String? = nil, action: NeedAction, before: ForYouBefore? = nil, waiting: ForYouWaiting? = nil) {
        self.seen = seen
        self.provider = provider
        self.id = id
        self.title = title
        self.href = href
        self.project = project
        self.at = at
        self.kind = kind
        self.sentence = sentence
        self.action = action
        self.before = before
        self.waiting = waiting
    }
}

public struct ForYou: Codable, Equatable, Sendable {
    public let count: Int
    public let labels: ForYouLabels
    public let groups: [ForYouGroup]
    public let grouped: [String]

    public init(count: Int, labels: ForYouLabels, groups: [ForYouGroup] = [], grouped: [String] = []) {
        self.count = count
        self.labels = labels
        self.groups = groups
        self.grouped = grouped
    }
}

public struct WorkGroup: Codable, Equatable, Sendable {
    public let key: String
    public let label: String
    public let count: Int

    public init(key: String, label: String, count: Int) {
        self.key = key
        self.label = label
        self.count = count
    }
}

public struct WorkStatus: Codable, Equatable, Sendable {
    public let label: String
    public let tone: WorkStatusTone
    public let token: String

    public init(label: String, tone: WorkStatusTone, token: String) {
        self.label = label
        self.tone = tone
        self.token = token
    }
}

public struct WorkWord: Codable, Equatable, Sendable {
    public let word: String
    public let tone: WorkWordTone

    public init(word: String, tone: WorkWordTone) {
        self.word = word
        self.tone = tone
    }
}

public struct NeedQuestion: Codable, Equatable, Sendable {
    public struct Option: Codable, Equatable, Sendable {
        public let id: String
        public let label: String
        public let consequence: String
        public let recommended: Bool

        public init(id: String, label: String, consequence: String, recommended: Bool) {
            self.id = id
            self.label = label
            self.consequence = consequence
            self.recommended = recommended
        }
    }

    public let id: Int
    public let text: String
    public let recap: String
    public let agent: String?
    public let options: [NeedQuestion.Option]

    public init(id: Int, text: String, recap: String, agent: String? = nil, options: [NeedQuestion.Option] = []) {
        self.id = id
        self.text = text
        self.recap = recap
        self.agent = agent
        self.options = options
    }
}

public struct AgentReportQuote: Codable, Equatable, Sendable {
    public let attribution: String
    public let text: String
    public let count: Int?

    public init(attribution: String, text: String, count: Int? = nil) {
        self.attribution = attribution
        self.text = text
        self.count = count
    }
}

public struct NeedRow: Codable, Equatable, Sendable, Identifiable {
    public var familyStamp: String?
    public var restoreTask: String?
    public let id: String
    public let title: String
    public let href: String
    public let project: String?
    public let age: String
    public let at: String?
    public let state: NeedState
    public let ask: WorkAsk?
    public let group: NeedGroupKey?
    public let reason: String?
    public let line: String?
    public let action: NeedAction?
    public let question: NeedQuestion?
    public let agentQuote: AgentReportQuote?

    public init(id: String, title: String, href: String, project: String? = nil, age: String, at: String? = nil, state: NeedState, ask: WorkAsk? = nil, group: NeedGroupKey? = nil, reason: String? = nil, line: String? = nil, action: NeedAction? = nil, question: NeedQuestion? = nil, agentQuote: AgentReportQuote? = nil) {
        self.id = id
        self.title = title
        self.href = href
        self.project = project
        self.age = age
        self.at = at
        self.state = state
        self.ask = ask
        self.group = group
        self.reason = reason
        self.line = line
        self.action = action
        self.question = question
        self.agentQuote = agentQuote
    }
}

public struct WorkWaiting: Codable, Equatable, Sendable {
    public let retryAt: String?
    public let lastFailure: String?
    public let attempt: String?

    public init(retryAt: String? = nil, lastFailure: String? = nil, attempt: String? = nil) {
        self.retryAt = retryAt
        self.lastFailure = lastFailure
        self.attempt = attempt
    }
}

public struct LinkedWords: Codable, Equatable, Sendable {
    public let text: String
    public let href: String?

    public init(text: String, href: String? = nil) {
        self.text = text
        self.href = href
    }
}

public struct WorkRowArchived: Codable, Equatable, Sendable {
    public let by: String
    public let byKind: String
    public let reason: String
    public let at: String

    public init(by: String, byKind: String, reason: String, at: String) {
        self.by = by
        self.byKind = byKind
        self.reason = reason
        self.at = at
    }
}

public struct WorkRowMovedToRoadmap: Codable, Equatable, Sendable {
    public let itemId: String
    public let by: String
    public let reason: String
    public let at: String

    public init(itemId: String, by: String, reason: String, at: String) {
        self.itemId = itemId
        self.by = by
        self.reason = reason
        self.at = at
    }
}

public struct WorkRow: Codable, Equatable, Sendable, Identifiable {
    public var threadAgent: String?
    public var threadRun: Int?
    public var familyStamp: String?
    public let seen: Bool?
    public let fileOverlap: String?
    public let provider: String?
    public let id: String
    public let title: String
    public let href: String
    public let project: String?
    public var age: String
    public let status: WorkStatus
    public let word: WorkWord
    public let ask: String?
    public let chip: String?
    public let group: WorkRowGroup
    public let rank: Int?
    public let check: WorkCheck?
    public let landed: String?
    public var detail: String?
    public let problem: String?
    public let need: NeedRow?
    public let waiting: WorkWaiting?
    public let waitsFor: [LinkedWords]?
    public let archived: WorkRowArchived?
    public let movedToRoadmap: WorkRowMovedToRoadmap?

    public init(seen: Bool? = nil, fileOverlap: String? = nil, provider: String? = nil, id: String, title: String, href: String, project: String? = nil, age: String, status: WorkStatus, word: WorkWord, ask: String? = nil, chip: String? = nil, group: WorkRowGroup, rank: Int? = nil, check: WorkCheck? = nil, landed: String? = nil, detail: String? = nil, problem: String? = nil, need: NeedRow? = nil, waiting: WorkWaiting? = nil, waitsFor: [LinkedWords]? = nil, archived: WorkRowArchived? = nil, movedToRoadmap: WorkRowMovedToRoadmap? = nil) {
        self.seen = seen
        self.fileOverlap = fileOverlap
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
        self.check = check
        self.landed = landed
        self.detail = detail
        self.problem = problem
        self.need = need
        self.waiting = waiting
        self.waitsFor = waitsFor
        self.archived = archived
        self.movedToRoadmap = movedToRoadmap
    }
}

public struct NeedGroup: Codable, Equatable, Sendable {
    public let key: NeedGroupKey
    public let label: String
    public let count: Int
    public let rows: [NeedRow]

    public init(key: NeedGroupKey, label: String, count: Int, rows: [NeedRow] = []) {
        self.key = key
        self.label = label
        self.count = count
        self.rows = rows
    }
}

public struct SpendSummary: Codable, Equatable, Sendable {
    public let todayUsd: Double
    public let estimated: Bool?
    public let planPercent: Int?

    public init(todayUsd: Double, estimated: Bool? = nil, planPercent: Int? = nil) {
        self.todayUsd = todayUsd
        self.estimated = estimated
        self.planPercent = planPercent
    }
}

public struct ProviderLimit: Codable, Equatable, Sendable {
    public let provider: String
    public let plan: String?
    public let window: String
    public let usedPercent: Double
    public let reached: Bool
    public let resetsAt: String?
    public let observedAt: String

    public init(provider: String, plan: String? = nil, window: String, usedPercent: Double, reached: Bool, resetsAt: String? = nil, observedAt: String) {
        self.provider = provider
        self.plan = plan
        self.window = window
        self.usedPercent = usedPercent
        self.reached = reached
        self.resetsAt = resetsAt
        self.observedAt = observedAt
    }
}

public struct WorkRows: Codable, Equatable, Sendable {
    public let alerts: [Int]?
    public let alertBadge: Int?
    public let version: Int
    public let project: String?
    public let projectName: String
    public let needsCount: Int
    public let readyMerges: Int?
    public let forYou: ForYou?
    public let groups: [WorkGroup]?
    public let rows: [WorkRow]
    public let needs: [NeedGroup]
    public let next: String?
    public let room: String
    public let spend: SpendSummary?
    public let limits: [ProviderLimit]?

    public init(alerts: [Int]? = nil, alertBadge: Int? = nil, version: Int = 1, project: String? = nil, projectName: String, needsCount: Int, readyMerges: Int? = nil, forYou: ForYou? = nil, groups: [WorkGroup]? = nil, rows: [WorkRow] = [], needs: [NeedGroup] = [], next: String? = nil, room: String, spend: SpendSummary? = nil, limits: [ProviderLimit]? = nil) {
        self.alerts = alerts
        self.alertBadge = alertBadge
        self.version = version
        self.project = project
        self.projectName = projectName
        self.needsCount = needsCount
        self.readyMerges = readyMerges
        self.forYou = forYou
        self.groups = groups
        self.rows = rows
        self.needs = needs
        self.next = next
        self.room = room
        self.spend = spend
        self.limits = limits
    }
}

public struct LeadSentAnswer: Codable, Equatable, Sendable {
    public let asked: String
    public let from: String
    public let was: String?
    public let change: Bool?
    public let sendBack: String?

    public init(asked: String, from: String, was: String? = nil, change: Bool? = nil, sendBack: String? = nil) {
        self.asked = asked
        self.from = from
        self.was = was
        self.change = change
        self.sendBack = sendBack
    }
}

public struct LeadSent: Codable, Equatable, Sendable {
    public let act: String
    public let name: String
    public let provider: String
    public let task: String
    public let text: String
    public let status: String
    public let alert: Bool?
    public let by: String
    public let readAt: String?
    public let why: String?
    public let again: Bool?
    public let answer: LeadSentAnswer?

    public init(act: String, name: String, provider: String, task: String, text: String, status: String, alert: Bool? = nil, by: String, readAt: String? = nil, why: String? = nil, again: Bool? = nil, answer: LeadSentAnswer? = nil) {
        self.act = act
        self.name = name
        self.provider = provider
        self.task = task
        self.text = text
        self.status = status
        self.alert = alert
        self.by = by
        self.readAt = readAt
        self.why = why
        self.again = again
        self.answer = answer
    }
}

public struct LeadAnswered: Codable, Equatable, Sendable {
    public let card: Int
    public let sent: LeadSent

    public init(card: Int, sent: LeadSent) {
        self.card = card
        self.sent = sent
    }
}

public struct RecoveryChoice: Codable, Equatable, Sendable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public struct StepRecovery: Codable, Equatable, Sendable {
    public let kind: String
    public let choices: [RecoveryChoice]?
    public let target: String?
    public let task: String
    public let summary: String
    public let stamp: String?
    public let version: String?
    public let source: String?
    public let goal: String?
    public let exclusions: String?
    public let paths: String?
    public let requirements: [String]?
    public let budget: String?
    public let finding: Int?
    public let round: Int?
    public let run: Int?
    public let head: String?
    public let digest: String?

    public init(kind: String, choices: [RecoveryChoice]? = nil, target: String? = nil, task: String, summary: String, stamp: String? = nil, version: String? = nil, source: String? = nil, goal: String? = nil, exclusions: String? = nil, paths: String? = nil, requirements: [String]? = nil, budget: String? = nil, finding: Int? = nil, round: Int? = nil, run: Int? = nil, head: String? = nil, digest: String? = nil) {
        self.kind = kind
        self.choices = choices
        self.target = target
        self.task = task
        self.summary = summary
        self.stamp = stamp
        self.version = version
        self.source = source
        self.goal = goal
        self.exclusions = exclusions
        self.paths = paths
        self.requirements = requirements
        self.budget = budget
        self.finding = finding
        self.round = round
        self.run = run
        self.head = head
        self.digest = digest
    }
}

public struct ChosenSetup: Codable, Equatable, Sendable {
    public let planning: String
    public let communication: String
    public let by: String
    public let you: Bool

    public init(planning: String, communication: String, by: String, you: Bool) {
        self.planning = planning
        self.communication = communication
        self.by = by
        self.you = you
    }
}

public struct StepTask: Codable, Equatable, Sendable {
    public let id: String
    public let root: String
    public let title: String
    public let state: String
    public let project: String?

    public init(id: String, root: String, title: String, state: String, project: String? = nil) {
        self.id = id
        self.root = root
        self.title = title
        self.state = state
        self.project = project
    }
}

public struct StepLiveProgress: Codable, Equatable, Sendable {
    public let title: String
    public let detail: String
    public let startedAt: String?
    public let changes: Bool

    public init(title: String, detail: String, startedAt: String? = nil, changes: Bool) {
        self.title = title
        self.detail = detail
        self.startedAt = startedAt
        self.changes = changes
    }
}

public struct StepSteer: Codable, Equatable, Sendable {
    public let canSteer: Bool
    public let reason: String?
    public let pause: Bool?
    public let stopRun: Int?
    public let stopLabel: String?

    public init(canSteer: Bool, reason: String? = nil, pause: Bool? = nil, stopRun: Int? = nil, stopLabel: String? = nil) {
        self.canSteer = canSteer
        self.reason = reason
        self.pause = pause
        self.stopRun = stopRun
        self.stopLabel = stopLabel
    }
}

public struct StepModel: Codable, Equatable, Sendable {
    public let phase: String
    public let provider: String
    public let model: String
    public let chosen: String

    public init(phase: String, provider: String, model: String, chosen: String) {
        self.phase = phase
        self.provider = provider
        self.model = model
        self.chosen = chosen
    }
}

public struct StepAgent: Codable, Equatable, Sendable {
    public let provider: String
    public let model: String?
    public let modelChange: String?

    public init(provider: String, model: String? = nil, modelChange: String? = nil) {
        self.provider = provider
        self.model = model
        self.modelChange = modelChange
    }
}

public struct PlanBenefit: Codable, Equatable, Sendable {
    public let title: String
    public let line: String

    public init(title: String, line: String) {
        self.title = title
        self.line = line
    }
}

public struct PlanCheckName: Codable, Equatable, Sendable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct PlanBrief: Codable, Equatable, Sendable {
    public let title: String
    public let lead: String
    public let gains: [PlanBenefit]
    public let keeps: [PlanBenefit]
    public let checks: [PlanCheckName]
    public let steps: [String]

    public init(title: String, lead: String, gains: [PlanBenefit] = [], keeps: [PlanBenefit] = [], checks: [PlanCheckName] = [], steps: [String] = []) {
        self.title = title
        self.lead = lead
        self.gains = gains
        self.keeps = keeps
        self.checks = checks
        self.steps = steps
    }
}

public struct PlanCheck: Codable, Equatable, Sendable {
    public let id: String
    public let statement: String
    public let evidence: [String]

    public init(id: String, statement: String, evidence: [String] = []) {
        self.id = id
        self.statement = statement
        self.evidence = evidence
    }
}

public struct PlanReading: Codable, Equatable, Sendable {
    public let broadFiles: Bool?
    public let usualLabel: String?
    public let risky: [String]?
    public let differs: [String]?
    public let plannedAt: String?
    public let planner: String?
    public let reviewer: String?
    public let estimateMinutes: Int?
    public let latestRun: Int?
    public let brief: PlanBrief?
    public let document: String?
    public let milestones: [String]
    public let risks: [String]
    public let protectedPaths: [String]
    public let changes: [String]
    public let checks: [PlanCheck]

    public init(broadFiles: Bool? = nil, usualLabel: String? = nil, risky: [String]? = nil, differs: [String]? = nil, plannedAt: String? = nil, planner: String? = nil, reviewer: String? = nil, estimateMinutes: Int? = nil, latestRun: Int? = nil, brief: PlanBrief? = nil, document: String? = nil, milestones: [String] = [], risks: [String] = [], protectedPaths: [String] = [], changes: [String] = [], checks: [PlanCheck] = []) {
        self.broadFiles = broadFiles
        self.usualLabel = usualLabel
        self.risky = risky
        self.differs = differs
        self.plannedAt = plannedAt
        self.planner = planner
        self.reviewer = reviewer
        self.estimateMinutes = estimateMinutes
        self.latestRun = latestRun
        self.brief = brief
        self.document = document
        self.milestones = milestones
        self.risks = risks
        self.protectedPaths = protectedPaths
        self.changes = changes
        self.checks = checks
    }
}

public struct ApprovalTerms: Codable, Equatable, Sendable {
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

    public struct DecisionAgents: Codable, Equatable, Sendable {
        public let plan: String?
        public let build: String?
        public let review: String?

        public init(plan: String? = nil, build: String? = nil, review: String? = nil) {
            self.plan = plan
            self.build = build
            self.review = review
        }
    }

    public struct DecisionRisk: Codable, Equatable, Sendable {
        public let reach: String
        public let undo: String
        public let proof: String
        public let secrets: String

        public init(reach: String, undo: String, proof: String, secrets: String) {
            self.reach = reach
            self.undo = undo
            self.proof = proof
            self.secrets = secrets
        }
    }

    public struct DecisionWaiting: Codable, Equatable, Sendable {
        public let index: Int
        public let total: Int

        public init(index: Int, total: Int) {
            self.index = index
            self.total = total
        }
    }

    public struct Decision: Codable, Equatable, Sendable {
        public let question: String
        public let from: String?
        public let summary: [String]
        public let planSteps: Int?
        public let planFiles: Int?
        public let agents: ApprovalTerms.DecisionAgents
        public let estimateMinutes: Int?
        public let risk: ApprovalTerms.DecisionRisk
        public let unusual: [String]
        public let recommended: String
        public let waiting: ApprovalTerms.DecisionWaiting

        public init(question: String, from: String? = nil, summary: [String] = [], planSteps: Int? = nil, planFiles: Int? = nil, agents: ApprovalTerms.DecisionAgents, estimateMinutes: Int? = nil, risk: ApprovalTerms.DecisionRisk, unusual: [String] = [], recommended: String, waiting: ApprovalTerms.DecisionWaiting) {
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
    public let decision: ApprovalTerms.Decision?
    public let usualLabel: String
    public let usual: [ApprovalTerms.Usual]

    public init(reading: PlanReading? = nil, key: String, revision: String? = nil, rows: [ApprovalTerms.Row] = [], warnings: [String] = [], decision: ApprovalTerms.Decision? = nil, usualLabel: String, usual: [ApprovalTerms.Usual] = []) {
        self.reading = reading
        self.key = key
        self.revision = revision
        self.rows = rows
        self.warnings = warnings
        self.decision = decision
        self.usualLabel = usualLabel
        self.usual = usual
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

    public init(key: StepKey, label: String, state: StepState, mark: StepMark, sentence: String, at: String? = nil, needsYou: Bool, inChain: Bool, agent: StepAgent? = nil, startedAt: String? = nil, latestStartedAt: String? = nil, finishedAt: String? = nil, costUsd: Double? = nil, runs: [Int] = [], terms: ApprovalTerms? = nil) {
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

public struct StepReview: Codable, Equatable, Sendable {
    public struct Accept: Codable, Equatable, Sendable {
        public let owed: String?
        public let blockers: [String]
        public let needs: String?

        public init(owed: String? = nil, blockers: [String] = [], needs: String? = nil) {
            self.owed = owed
            self.blockers = blockers
            self.needs = needs
        }
    }

    public let buildNow: Bool?
    public let run: Int
    public let receipt: String
    public let source: String
    public let accept: StepReview.Accept?

    public init(buildNow: Bool? = nil, run: Int, receipt: String, source: String, accept: StepReview.Accept? = nil) {
        self.buildNow = buildNow
        self.run = run
        self.receipt = receipt
        self.source = source
        self.accept = accept
    }
}

public struct StepShell: Codable, Equatable, Sendable {
    public let run: Int
    public let why: String?

    public init(run: Int, why: String? = nil) {
        self.run = run
        self.why = why
    }
}

public struct StepFailure: Codable, Equatable, Sendable {
    public let line: String
    public let failedInARow: Int
    public let suggestion: String?
    public let agentSaid: [String]?

    public init(line: String, failedInARow: Int, suggestion: String? = nil, agentSaid: [String]? = nil) {
        self.line = line
        self.failedInARow = failedInARow
        self.suggestion = suggestion
        self.agentSaid = agentSaid
    }
}

public struct StepWaiting: Codable, Equatable, Sendable {
    public let retryAt: String?
    public let lastFailure: String?
    public let attempt: String?
    public let agentSaid: [String]?

    public init(retryAt: String? = nil, lastFailure: String? = nil, attempt: String? = nil, agentSaid: [String]? = nil) {
        self.retryAt = retryAt
        self.lastFailure = lastFailure
        self.attempt = attempt
        self.agentSaid = agentSaid
    }
}

public struct StepHeld: Codable, Equatable, Sendable {
    public let id: Int
    public let reason: String
    public let lastFailure: String?

    public init(id: Int, reason: String, lastFailure: String? = nil) {
        self.id = id
        self.reason = reason
        self.lastFailure = lastFailure
    }
}

public struct StepRetry: Codable, Equatable, Sendable {
    public let run: Int
    public let digest: String

    public init(run: Int, digest: String) {
        self.run = run
        self.digest = digest
    }
}

public struct PlanAsk: Codable, Equatable, Sendable {
    public let source: String

    public init(source: String) {
        self.source = source
    }
}

public struct StepPlanStopped: Codable, Equatable, Sendable {
    public let incident: Int
    public let kind: String
    public let line: String
    public let problems: [String]?
    public let agentSaid: [String]?
    public let again: PlanAsk?

    public init(incident: Int, kind: String, line: String, problems: [String]? = nil, agentSaid: [String]? = nil, again: PlanAsk? = nil) {
        self.incident = incident
        self.kind = kind
        self.line = line
        self.problems = problems
        self.agentSaid = agentSaid
        self.again = again
    }
}

public struct StepApproval: Codable, Equatable, Sendable {
    public let by: String
    public let you: Bool
    public let automatic: Bool

    public init(by: String, you: Bool, automatic: Bool) {
        self.by = by
        self.you = you
        self.automatic = automatic
    }
}

public struct TaskAgentChoice: Codable, Equatable, Sendable {
    public let provider: String
    public let model: String

    public init(provider: String, model: String) {
        self.provider = provider
        self.model = model
    }
}

public struct TaskAgentChoices: Codable, Equatable, Sendable {
    public let plan: [TaskAgentChoice]
    public let build: [TaskAgentChoice]

    public init(plan: [TaskAgentChoice] = [], build: [TaskAgentChoice] = []) {
        self.plan = plan
        self.build = build
    }
}

public struct PendingAgentChange: Codable, Equatable, Sendable {
    public let phase: String
    public let provider: String
    public let model: String
    public let when: String
    public let by: String
    public let at: String
    public let problem: String?

    public init(phase: String, provider: String, model: String, when: String, by: String, at: String, problem: String? = nil) {
        self.phase = phase
        self.provider = provider
        self.model = model
        self.when = when
        self.by = by
        self.at = at
        self.problem = problem
    }
}

public struct StepLanding: Codable, Equatable, Sendable {
    public let words: String
    public let reverted: Bool

    public init(words: String, reverted: Bool) {
        self.words = words
        self.reverted = reverted
    }
}

public struct RunChecksOffer: Codable, Equatable, Sendable {
    public let run: Int
    public let level: String

    public init(run: Int, level: String) {
        self.run = run
        self.level = level
    }
}

public struct BehindMain: Codable, Equatable, Sendable {
    public let run: Int
    public let receipt: String
    public let source: String
    public let main: String
    public let behind: Int
    public let note: String

    public init(run: Int, receipt: String, source: String, main: String, behind: Int, note: String) {
        self.run = run
        self.receipt = receipt
        self.source = source
        self.main = main
        self.behind = behind
        self.note = note
    }
}

public struct StepFinding: Codable, Equatable, Sendable {
    public let id: Int
    public let source: String
    public let from: String
    public let severity: String?
    public let file: String?
    public let line: Int?
    public let summary: String
    public let state: String

    public init(id: Int, source: String, from: String, severity: String? = nil, file: String? = nil, line: Int? = nil, summary: String, state: String) {
        self.id = id
        self.source = source
        self.from = from
        self.severity = severity
        self.file = file
        self.line = line
        self.summary = summary
        self.state = state
    }
}

public struct StepStopped: Codable, Equatable, Sendable {
    public let run: Int

    public init(run: Int) {
        self.run = run
    }
}

public struct StepMovedToRoadmap: Codable, Equatable, Sendable {
    public let itemId: String
    public let itemTitle: String?
    public let by: String
    public let reason: String
    public let at: String

    public init(itemId: String, itemTitle: String? = nil, by: String, reason: String, at: String) {
        self.itemId = itemId
        self.itemTitle = itemTitle
        self.by = by
        self.reason = reason
        self.at = at
    }
}

public struct StepCards: Codable, Equatable, Sendable {
    public let leadAnswers: [LeadAnswered]?
    public let recovery: StepRecovery?
    public let question: StepQuestion?
    public let opening: String?
    public let fileOverlap: String?
    public let setup: ChosenSetup?
    public let version: Int
    public let task: StepTask
    public let chain: StepChain
    public let headline: String?
    public let liveRun: Int?
    public let liveProgress: StepLiveProgress?
    public let steer: StepSteer?
    public let latestRun: Int?
    public let familyBuilds: [Int]?
    public let models: [StepModel]?
    public let cards: [StepCard]?
    public let review: StepReview?
    public let shell: StepShell?
    public let failure: StepFailure?
    public let waiting: StepWaiting?
    public let held: StepHeld?
    public let retry: StepRetry?
    public let planStopped: StepPlanStopped?
    public let plan: PlanAsk?
    public let planQueued: Bool?
    public let waitsFor: [LinkedWords]?
    public let approval: StepApproval?
    public let scopeDigest: String?
    public let agentChoices: TaskAgentChoices?
    public let pendingAgentChange: PendingAgentChange?
    public let landing: StepLanding?
    public let check: WorkCheck?
    public let runChecks: RunChecksOffer?
    public let behindMain: BehindMain?
    public let findings: [StepFinding]?
    public let stopped: StepStopped?
    public let movedToRoadmap: StepMovedToRoadmap?
    public let room: String?
    public let passkey: StepPasskeyHints?
    public let finish: StepFinish?

    public init(leadAnswers: [LeadAnswered]? = nil, recovery: StepRecovery? = nil, question: StepQuestion? = nil, opening: String? = nil, fileOverlap: String? = nil, setup: ChosenSetup? = nil, version: Int = 1, task: StepTask, chain: StepChain, headline: String? = nil, liveRun: Int? = nil, liveProgress: StepLiveProgress? = nil, steer: StepSteer? = nil, latestRun: Int? = nil, familyBuilds: [Int]? = nil, models: [StepModel]? = nil, cards: [StepCard]? = nil, review: StepReview? = nil, shell: StepShell? = nil, failure: StepFailure? = nil, waiting: StepWaiting? = nil, held: StepHeld? = nil, retry: StepRetry? = nil, planStopped: StepPlanStopped? = nil, plan: PlanAsk? = nil, planQueued: Bool? = nil, waitsFor: [LinkedWords]? = nil, approval: StepApproval? = nil, scopeDigest: String? = nil, agentChoices: TaskAgentChoices? = nil, pendingAgentChange: PendingAgentChange? = nil, landing: StepLanding? = nil, check: WorkCheck? = nil, runChecks: RunChecksOffer? = nil, behindMain: BehindMain? = nil, findings: [StepFinding]? = nil, stopped: StepStopped? = nil, movedToRoadmap: StepMovedToRoadmap? = nil, room: String? = nil, passkey: StepPasskeyHints? = nil, finish: StepFinish? = nil) {
        self.leadAnswers = leadAnswers
        self.recovery = recovery
        self.question = question
        self.opening = opening
        self.fileOverlap = fileOverlap
        self.setup = setup
        self.version = version
        self.task = task
        self.chain = chain
        self.headline = headline
        self.liveRun = liveRun
        self.liveProgress = liveProgress
        self.steer = steer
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
        self.waitsFor = waitsFor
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
    }

    public var waitingTerms: ApprovalTerms? {
        cards?.first(where: { $0.key == .approve && $0.terms != nil })?.terms
    }
}

public struct ConversationFile: Codable, Equatable, Sendable {
    public let path: String
    public let additions: Int?
    public let deletions: Int?

    public init(path: String, additions: Int? = nil, deletions: Int? = nil) {
        self.path = path
        self.additions = additions
        self.deletions = deletions
    }
}

public struct ConversationNote: Codable, Equatable, Sendable {
    public let text: String
    public let cut: Bool?
    public let path: String?
    public let line: Int?
    public let by: String
    public let mine: Bool
    public let from: String
    public let context: String?

    public init(text: String, cut: Bool? = nil, path: String? = nil, line: Int? = nil, by: String, mine: Bool, from: String, context: String? = nil) {
        self.text = text
        self.cut = cut
        self.path = path
        self.line = line
        self.by = by
        self.mine = mine
        self.from = from
        self.context = context
    }
}

public enum ConversationItem: Codable, Equatable, Sendable {
    case request(key: String, at: String, text: String, cut: Bool? = nil, by: String?, mine: Bool, from: String)
    case message(key: String, at: String, text: String, cut: Bool? = nil, by: String, mine: Bool, from: String, context: String? = nil, replyTo: String? = nil, receipt: String)
    case agent(key: String, at: String, run: Int, text: String, cut: Bool? = nil, handedIn: Bool? = nil)
    case step(key: String, at: String, run: Int, tool: String, target: String? = nil, webSearch: Bool? = nil, why: String? = nil, endedAt: String?, ok: Bool?, live: String? = nil)
    case question(key: String, at: String, run: Int, ask: String, id: Int, text: String, cut: Bool? = nil, state: String)
    case answer(key: String, at: String, id: Int, text: String, note: String? = nil, cut: Bool? = nil, by: String, mine: Bool, from: String)
    case plan(key: String, at: String, task: String, version: Int, change: String, status: String, text: String, cut: Bool? = nil)
    case files(key: String, at: String, run: Int, count: Int, additions: Int, deletions: Int, files: [ConversationFile])
    case revision(key: String, at: String, task: String, notes: [ConversationNote], more: Int)
    case started(key: String, at: String, run: Int, role: String, provider: String, agent: String, model: String?)
    case ended(key: String, at: String, run: Int, role: String, outcome: String, text: String?)
    case gone(key: String, at: String, run: Int, reason: String, computer: String? = nil)
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, key, at, text, cut, by, mine, from, context, replyTo, receipt, run, handedIn, tool, target, webSearch, why, endedAt, ok, live, ask, id, state, note, task, version, change, status, count, additions, deletions, files, notes, more, role, provider, agent, model, outcome, reason, computer }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "request":
            self = .request(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), text: try c.decode(String.self, forKey: .text), cut: try c.decodeIfPresent(Bool.self, forKey: .cut), by: try c.decodeIfPresent(String.self, forKey: .by), mine: try c.decode(Bool.self, forKey: .mine), from: try c.decode(String.self, forKey: .from))
        case "message":
            self = .message(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), text: try c.decode(String.self, forKey: .text), cut: try c.decodeIfPresent(Bool.self, forKey: .cut), by: try c.decode(String.self, forKey: .by), mine: try c.decode(Bool.self, forKey: .mine), from: try c.decode(String.self, forKey: .from), context: try c.decodeIfPresent(String.self, forKey: .context), replyTo: try c.decodeIfPresent(String.self, forKey: .replyTo), receipt: try c.decode(String.self, forKey: .receipt))
        case "agent":
            self = .agent(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), run: try c.decode(Int.self, forKey: .run), text: try c.decode(String.self, forKey: .text), cut: try c.decodeIfPresent(Bool.self, forKey: .cut), handedIn: try c.decodeIfPresent(Bool.self, forKey: .handedIn))
        case "step":
            self = .step(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), run: try c.decode(Int.self, forKey: .run), tool: try c.decode(String.self, forKey: .tool), target: try c.decodeIfPresent(String.self, forKey: .target), webSearch: try c.decodeIfPresent(Bool.self, forKey: .webSearch), why: try c.decodeIfPresent(String.self, forKey: .why), endedAt: try c.decodeIfPresent(String.self, forKey: .endedAt), ok: try c.decodeIfPresent(Bool.self, forKey: .ok), live: try c.decodeIfPresent(String.self, forKey: .live))
        case "question":
            self = .question(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), run: try c.decode(Int.self, forKey: .run), ask: try c.decode(String.self, forKey: .ask), id: try c.decode(Int.self, forKey: .id), text: try c.decode(String.self, forKey: .text), cut: try c.decodeIfPresent(Bool.self, forKey: .cut), state: try c.decode(String.self, forKey: .state))
        case "answer":
            self = .answer(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), id: try c.decode(Int.self, forKey: .id), text: try c.decode(String.self, forKey: .text), note: try c.decodeIfPresent(String.self, forKey: .note), cut: try c.decodeIfPresent(Bool.self, forKey: .cut), by: try c.decode(String.self, forKey: .by), mine: try c.decode(Bool.self, forKey: .mine), from: try c.decode(String.self, forKey: .from))
        case "plan":
            self = .plan(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), task: try c.decode(String.self, forKey: .task), version: try c.decode(Int.self, forKey: .version), change: try c.decode(String.self, forKey: .change), status: try c.decode(String.self, forKey: .status), text: try c.decode(String.self, forKey: .text), cut: try c.decodeIfPresent(Bool.self, forKey: .cut))
        case "files":
            self = .files(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), run: try c.decode(Int.self, forKey: .run), count: try c.decode(Int.self, forKey: .count), additions: try c.decode(Int.self, forKey: .additions), deletions: try c.decode(Int.self, forKey: .deletions), files: try c.decode([ConversationFile].self, forKey: .files))
        case "revision":
            self = .revision(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), task: try c.decode(String.self, forKey: .task), notes: try c.decode([ConversationNote].self, forKey: .notes), more: try c.decode(Int.self, forKey: .more))
        case "started":
            self = .started(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), run: try c.decode(Int.self, forKey: .run), role: try c.decode(String.self, forKey: .role), provider: try c.decode(String.self, forKey: .provider), agent: try c.decode(String.self, forKey: .agent), model: try c.decodeIfPresent(String.self, forKey: .model))
        case "ended":
            self = .ended(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), run: try c.decode(Int.self, forKey: .run), role: try c.decode(String.self, forKey: .role), outcome: try c.decode(String.self, forKey: .outcome), text: try c.decodeIfPresent(String.self, forKey: .text))
        case "gone":
            self = .gone(key: try c.decode(String.self, forKey: .key), at: try c.decode(String.self, forKey: .at), run: try c.decode(Int.self, forKey: .run), reason: try c.decode(String.self, forKey: .reason), computer: try c.decodeIfPresent(String.self, forKey: .computer))
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .request(let key, let at, let text, let cut, let by, let mine, let from):
            try c.encode("request", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(cut, forKey: .cut)
            try c.encodeIfPresent(by, forKey: .by)
            try c.encode(mine, forKey: .mine)
            try c.encode(from, forKey: .from)
        case .message(let key, let at, let text, let cut, let by, let mine, let from, let context, let replyTo, let receipt):
            try c.encode("message", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(cut, forKey: .cut)
            try c.encode(by, forKey: .by)
            try c.encode(mine, forKey: .mine)
            try c.encode(from, forKey: .from)
            try c.encodeIfPresent(context, forKey: .context)
            try c.encodeIfPresent(replyTo, forKey: .replyTo)
            try c.encode(receipt, forKey: .receipt)
        case .agent(let key, let at, let run, let text, let cut, let handedIn):
            try c.encode("agent", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(run, forKey: .run)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(cut, forKey: .cut)
            try c.encodeIfPresent(handedIn, forKey: .handedIn)
        case .step(let key, let at, let run, let tool, let target, let webSearch, let why, let endedAt, let ok, let live):
            try c.encode("step", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(run, forKey: .run)
            try c.encode(tool, forKey: .tool)
            try c.encodeIfPresent(target, forKey: .target)
            try c.encodeIfPresent(webSearch, forKey: .webSearch)
            try c.encodeIfPresent(why, forKey: .why)
            try c.encodeIfPresent(endedAt, forKey: .endedAt)
            try c.encodeIfPresent(ok, forKey: .ok)
            try c.encodeIfPresent(live, forKey: .live)
        case .question(let key, let at, let run, let ask, let id, let text, let cut, let state):
            try c.encode("question", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(run, forKey: .run)
            try c.encode(ask, forKey: .ask)
            try c.encode(id, forKey: .id)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(cut, forKey: .cut)
            try c.encode(state, forKey: .state)
        case .answer(let key, let at, let id, let text, let note, let cut, let by, let mine, let from):
            try c.encode("answer", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(id, forKey: .id)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(note, forKey: .note)
            try c.encodeIfPresent(cut, forKey: .cut)
            try c.encode(by, forKey: .by)
            try c.encode(mine, forKey: .mine)
            try c.encode(from, forKey: .from)
        case .plan(let key, let at, let task, let version, let change, let status, let text, let cut):
            try c.encode("plan", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(task, forKey: .task)
            try c.encode(version, forKey: .version)
            try c.encode(change, forKey: .change)
            try c.encode(status, forKey: .status)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(cut, forKey: .cut)
        case .files(let key, let at, let run, let count, let additions, let deletions, let files):
            try c.encode("files", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(run, forKey: .run)
            try c.encode(count, forKey: .count)
            try c.encode(additions, forKey: .additions)
            try c.encode(deletions, forKey: .deletions)
            try c.encode(files, forKey: .files)
        case .revision(let key, let at, let task, let notes, let more):
            try c.encode("revision", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(task, forKey: .task)
            try c.encode(notes, forKey: .notes)
            try c.encode(more, forKey: .more)
        case .started(let key, let at, let run, let role, let provider, let agent, let model):
            try c.encode("started", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(run, forKey: .run)
            try c.encode(role, forKey: .role)
            try c.encode(provider, forKey: .provider)
            try c.encode(agent, forKey: .agent)
            try c.encodeIfPresent(model, forKey: .model)
        case .ended(let key, let at, let run, let role, let outcome, let text):
            try c.encode("ended", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(run, forKey: .run)
            try c.encode(role, forKey: .role)
            try c.encode(outcome, forKey: .outcome)
            try c.encodeIfPresent(text, forKey: .text)
        case .gone(let key, let at, let run, let reason, let computer):
            try c.encode("gone", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(at, forKey: .at)
            try c.encode(run, forKey: .run)
            try c.encode(reason, forKey: .reason)
            try c.encodeIfPresent(computer, forKey: .computer)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct ConversationAgent: Codable, Equatable, Sendable {
    public let provider: String
    public let name: String
    public let model: String?

    public init(provider: String, name: String, model: String? = nil) {
        self.provider = provider
        self.name = name
        self.model = model
    }
}

public struct ConversationLive: Codable, Equatable, Sendable {
    public let run: Int
    public let cursor: String?

    public init(run: Int, cursor: String? = nil) {
        self.run = run
        self.cursor = cursor
    }
}

public struct TaskConversation: Codable, Equatable, Sendable {
    public let version: Int
    public let task: String
    public let root: String
    public let items: [ConversationItem]
    public let older: String?
    public let agent: ConversationAgent?
    public let live: ConversationLive?

    public init(version: Int = 1, task: String, root: String, items: [ConversationItem] = [], older: String? = nil, agent: ConversationAgent? = nil, live: ConversationLive? = nil) {
        self.version = version
        self.task = task
        self.root = root
        self.items = items
        self.older = older
        self.agent = agent
        self.live = live
    }
}

public struct ApprovalTerm: Codable, Equatable, Sendable, Identifiable {
    public var id: String { "\(label)-\(words)" }
    public let label: String
    public let words: String

    public init(label: String, words: String) {
        self.label = label
        self.words = words
    }
}

public struct ApprovalCard: Codable, Equatable, Sendable {
    public let reading: PlanReading?
    public let version: Int
    public let task: String
    public let key: String?
    public let digest: String?
    public let nonce: String?
    public let terms: [ApprovalTerm]
    public let problem: String?

    public init(reading: PlanReading? = nil, version: Int = 1, task: String, key: String? = nil, digest: String? = nil, nonce: String? = nil, terms: [ApprovalTerm] = [], problem: String? = nil) {
        self.reading = reading
        self.version = version
        self.task = task
        self.key = key
        self.digest = digest
        self.nonce = nonce
        self.terms = terms
        self.problem = problem
    }
}

public struct ResultDiffTotals: Codable, Equatable, Sendable {
    public let files: Int
    public let additions: Int
    public let deletions: Int
    public let binary: Int
    public let filesTruncated: Bool

    public init(files: Int, additions: Int, deletions: Int, binary: Int, filesTruncated: Bool) {
        self.files = files
        self.additions = additions
        self.deletions = deletions
        self.binary = binary
        self.filesTruncated = filesTruncated
    }
}

public struct ResultDiffEntry: Codable, Equatable, Sendable, Identifiable {
    public var id: Int { file }
    public let file: Int
    public let path: String
    public let oldPath: String?
    public let additions: Int
    public let deletions: Int
    public let binary: Bool
    public let hunks: Int

    public init(file: Int, path: String, oldPath: String? = nil, additions: Int, deletions: Int, binary: Bool, hunks: Int) {
        self.file = file
        self.path = path
        self.oldPath = oldPath
        self.additions = additions
        self.deletions = deletions
        self.binary = binary
        self.hunks = hunks
    }
}

public struct ResultDiff: Codable, Equatable, Sendable {
    public let version: Int
    public let task: String
    public let run: Int?
    public let totals: ResultDiffTotals?
    public let files: [ResultDiffEntry]
    public let patchTruncated: Bool
    public let problem: String?
    public let source: String?
    public let current: Bool?

    public init(version: Int = 1, task: String, run: Int? = nil, totals: ResultDiffTotals? = nil, files: [ResultDiffEntry] = [], patchTruncated: Bool, problem: String? = nil, source: String? = nil, current: Bool? = nil) {
        self.version = version
        self.task = task
        self.run = run
        self.totals = totals
        self.files = files
        self.patchTruncated = patchTruncated
        self.problem = problem
        self.source = source
        self.current = current
    }
}

public struct DiffLine: Codable, Equatable, Sendable, Identifiable {
    public let id = UUID()
    public let kind: DiffLineKind
    public let text: String
    public let oldLine: Int?
    public let newLine: Int?

    enum CodingKeys: String, CodingKey {
        case kind, text, oldLine, newLine
    }

    public init(kind: DiffLineKind, text: String, oldLine: Int? = nil, newLine: Int? = nil) {
        self.kind = kind
        self.text = text
        self.oldLine = oldLine
        self.newLine = newLine
    }

    public init(kind: String, text: String, oldLine: Int? = nil, newLine: Int? = nil) {
        let normalized = kind.lowercased()
        let resolved: DiffLineKind
        switch normalized {
        case "addition", "add", "+": resolved = .addition
        case "deletion", "del", "-": resolved = .deletion
        case "context", "ctx", " ": resolved = .context
        case "meta": resolved = .meta
        default: resolved = DiffLineKind(rawValue: normalized) ?? .other
        }
        self.kind = resolved
        self.text = text
        self.oldLine = oldLine
        self.newLine = newLine
    }

    public var isAddition: Bool { kind == .addition }
    public var isDeletion: Bool { kind == .deletion }
    public var isMeta: Bool { kind == .meta }

    public static func == (lhs: DiffLine, rhs: DiffLine) -> Bool {
        lhs.kind == rhs.kind && lhs.text == rhs.text && lhs.oldLine == rhs.oldLine && lhs.newLine == rhs.newLine
    }
}

public struct DiffHunk: Codable, Equatable, Sendable, Identifiable {
    public let id = UUID()
    public let header: String
    public let lines: [DiffLine]

    enum CodingKeys: String, CodingKey {
        case header, lines
    }

    public init(header: String, lines: [DiffLine]) {
        self.header = header
        self.lines = lines
    }

    public static func == (lhs: DiffHunk, rhs: DiffHunk) -> Bool {
        lhs.header == rhs.header && lhs.lines == rhs.lines
    }
}

public struct ResultDiffFileBody: Codable, Equatable, Sendable {
    public let file: Int
    public let path: String
    public let oldPath: String?
    public let meta: [String]
    public let hunks: [DiffHunk]
    public let lineCount: Int?

    public init(file: Int, path: String, oldPath: String? = nil, meta: [String] = [], hunks: [DiffHunk] = [], lineCount: Int? = nil) {
        self.file = file
        self.path = path
        self.oldPath = oldPath
        self.meta = meta
        self.hunks = hunks
        self.lineCount = lineCount
    }
}

public struct ResultDiffFile: Codable, Equatable, Sendable {
    public let version: Int
    public let task: String
    public let run: Int
    public let file: ResultDiffFileBody
    public let linesTruncated: Bool

    public init(version: Int = 1, task: String, run: Int, file: ResultDiffFileBody, linesTruncated: Bool) {
        self.version = version
        self.task = task
        self.run = run
        self.file = file
        self.linesTruncated = linesTruncated
    }
}

public struct ResultDiffContextLine: Codable, Equatable, Sendable {
    public let newLine: Int
    public let text: String

    public init(newLine: Int, text: String) {
        self.newLine = newLine
        self.text = text
    }
}

public struct ResultDiffContext: Codable, Equatable, Sendable {
    public let version: Int
    public let task: String
    public let run: Int
    public let file: Int
    public let from: Int
    public let lines: [ResultDiffContextLine]
    public let lineCount: Int?
    public let problem: String?

    public init(version: Int = 1, task: String, run: Int, file: Int, from: Int, lines: [ResultDiffContextLine] = [], lineCount: Int? = nil, problem: String? = nil) {
        self.version = version
        self.task = task
        self.run = run
        self.file = file
        self.from = from
        self.lines = lines
        self.lineCount = lineCount
        self.problem = problem
    }
}

public struct EvidenceCheckRow: Codable, Equatable, Sendable {
    public let label: String
    public let result: String
    public let artifact: Int?

    public init(label: String, result: String, artifact: Int? = nil) {
        self.label = label
        self.result = result
        self.artifact = artifact
    }
}

public struct EvidenceChecks: Codable, Equatable, Sendable {
    public let status: String
    public let level: String?
    public let exitCode: Int?
    public let logArtifactId: Int?
    public let skipped: Bool
    public let stale: Bool
    public let shortened: Bool
    public let rows: [EvidenceCheckRow]
    public let omittedRows: Int

    public init(status: String, level: String? = nil, exitCode: Int? = nil, logArtifactId: Int? = nil, skipped: Bool, stale: Bool, shortened: Bool, rows: [EvidenceCheckRow] = [], omittedRows: Int) {
        self.status = status
        self.level = level
        self.exitCode = exitCode
        self.logArtifactId = logArtifactId
        self.skipped = skipped
        self.stale = stale
        self.shortened = shortened
        self.rows = rows
        self.omittedRows = omittedRows
    }
}

public struct EvidenceScreenshot: Codable, Equatable, Sendable {
    public let artifact: Int
    public let caption: String
    public let side: String

    public init(artifact: Int, caption: String, side: String) {
        self.artifact = artifact
        self.caption = caption
        self.side = side
    }
}

public struct EvidenceHunk: Codable, Equatable, Sendable {
    public let file: Int
    public let header: String
    public let lines: [String]

    public init(file: Int, header: String, lines: [String] = []) {
        self.file = file
        self.header = header
        self.lines = lines
    }
}

public struct ResultEvidenceSummary: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int
    public let commit: String
    public let receipt: String
    public let checks: EvidenceChecks
    public let screenshots: [EvidenceScreenshot]
    public let omittedScreenshots: Int
    public let unavailableScreens: Int
    public let files: [ResultDiffEntry]
    public let hunks: [EvidenceHunk]
    public let omittedFiles: Int
    public let omittedHunks: Int
    public let omittedLines: Int
    public let shortenedLines: Int
    public let patchTruncated: Bool
    public let problem: String?

    public init(task: String, run: Int, commit: String, receipt: String, checks: EvidenceChecks, screenshots: [EvidenceScreenshot] = [], omittedScreenshots: Int, unavailableScreens: Int, files: [ResultDiffEntry] = [], hunks: [EvidenceHunk] = [], omittedFiles: Int, omittedHunks: Int, omittedLines: Int, shortenedLines: Int, patchTruncated: Bool, problem: String? = nil) {
        self.task = task
        self.run = run
        self.commit = commit
        self.receipt = receipt
        self.checks = checks
        self.screenshots = screenshots
        self.omittedScreenshots = omittedScreenshots
        self.unavailableScreens = unavailableScreens
        self.files = files
        self.hunks = hunks
        self.omittedFiles = omittedFiles
        self.omittedHunks = omittedHunks
        self.omittedLines = omittedLines
        self.shortenedLines = shortenedLines
        self.patchTruncated = patchTruncated
        self.problem = problem
    }
}

public struct TaskResultReportItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String { "\(title)-\(url)" }
    public let title: String
    public let why: String
    public let url: String
    public let image: String?

    public init(title: String, why: String, url: String, image: String? = nil) {
        self.title = title
        self.why = why
        self.url = url
        self.image = image
    }
}

public struct TaskResultReportFollowUp: Codable, Equatable, Sendable, Identifiable {
    public var id: String { title }
    public let title: String
    public let goal: String

    public init(title: String, goal: String) {
        self.title = title
        self.goal = goal
    }
}

public struct TaskResultReportShot: Codable, Equatable, Sendable, Identifiable {
    public var id: String { file }
    public let file: String
    public let caption: String
    public let url: String
    public let artifactUrl: String?
    public let problem: String?

    public init(file: String, caption: String, url: String, artifactUrl: String? = nil, problem: String? = nil) {
        self.file = file
        self.caption = caption
        self.url = url
        self.artifactUrl = artifactUrl
        self.problem = problem
    }
}

public struct TaskResultReport: Codable, Equatable, Sendable {
    public let ok: Bool
    public let title: String?
    public let summary: String?
    public let document: String?
    public let truncated: Bool
    public let items: [TaskResultReportItem]
    public let followUps: [TaskResultReportFollowUp]
    public let shots: [TaskResultReportShot]
    public let problem: String?

    public init(ok: Bool, title: String? = nil, summary: String? = nil, document: String? = nil, truncated: Bool = false, items: [TaskResultReportItem] = [], followUps: [TaskResultReportFollowUp] = [], shots: [TaskResultReportShot] = [], problem: String? = nil) {
        self.ok = ok
        self.title = title
        self.summary = summary
        self.document = document
        self.truncated = truncated
        self.items = items
        self.followUps = followUps
        self.shots = shots
        self.problem = problem
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        title = try c.decodeIfPresent(String.self, forKey: .title)
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        document = try c.decodeIfPresent(String.self, forKey: .document)
        truncated = try c.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        items = try c.decodeIfPresent([TaskResultReportItem].self, forKey: .items) ?? []
        followUps = try c.decodeIfPresent([TaskResultReportFollowUp].self, forKey: .followUps) ?? []
        shots = try c.decodeIfPresent([TaskResultReportShot].self, forKey: .shots) ?? []
        problem = try c.decodeIfPresent(String.self, forKey: .problem)
    }
}

public struct TaskResultHandoff: Codable, Equatable, Sendable {
    public let conclusion: String
    public let changes: [String]
    public let verification: [String]
    public let followUps: [String]
    public let decisions: [String]
    public let assumptions: [String]
    public let notDone: [String]
    public let risks: [String]

    public init(conclusion: String, changes: [String] = [], verification: [String] = [], followUps: [String] = [], decisions: [String] = [], assumptions: [String] = [], notDone: [String] = [], risks: [String] = []) {
        self.conclusion = conclusion
        self.changes = changes
        self.verification = verification
        self.followUps = followUps
        self.decisions = decisions
        self.assumptions = assumptions
        self.notDone = notDone
        self.risks = risks
    }
}

public struct TaskResultScreenshot: Codable, Equatable, Sendable, Identifiable {
    public var id: String { url }
    public let caption: String
    public let path: String
    public let url: String

    public init(caption: String, path: String, url: String) {
        self.caption = caption
        self.path = path
        self.url = url
    }
}

public struct ResultCheckRow: Codable, Equatable, Sendable {
    public let label: String
    public let result: String
    public let artifact: Int?

    public init(label: String, result: String, artifact: Int? = nil) {
        self.label = label
        self.result = result
        self.artifact = artifact
    }
}

public struct TaskResultResponse: Codable, Equatable, Sendable {
    public let evidence: ResultEvidenceSummary?
    public let version: Int
    public let task: String
    public let deliverable: String
    public let run: Int?
    public let role: String?
    public let outcome: String?
    public let verdict: String?
    public let summary: String?
    public let report: TaskResultReport?
    public let handoff: TaskResultHandoff?
    public let screenshots: [TaskResultScreenshot]
    public let revision: String?
    public let proof: [ResultCheckRow]?
    public let unavailableScreens: Int?

    public init(evidence: ResultEvidenceSummary? = nil, version: Int = 1, task: String, deliverable: String, run: Int? = nil, role: String? = nil, outcome: String? = nil, verdict: String? = nil, summary: String? = nil, report: TaskResultReport? = nil, handoff: TaskResultHandoff? = nil, screenshots: [TaskResultScreenshot] = [], revision: String? = nil, proof: [ResultCheckRow]? = nil, unavailableScreens: Int? = nil) {
        self.evidence = evidence
        self.version = version
        self.task = task
        self.deliverable = deliverable
        self.run = run
        self.role = role
        self.outcome = outcome
        self.verdict = verdict
        self.summary = summary
        self.report = report
        self.handoff = handoff
        self.screenshots = screenshots
        self.revision = revision
        self.proof = proof
        self.unavailableScreens = unavailableScreens
    }
}

public struct SessionCookie: Codable, Equatable, Sendable {
    public let name: String
    public let value: String

    public init(name: String, value: String) {
        self.name = name
        self.value = value
    }
}

public struct LinkRedemption: Codable, Equatable, Sendable {
    public let version: Int
    public let account: String
    public let cookie: SessionCookie
    public let csrf: String
    public let key: String
    public let epoch: String
    public let passwordSet: Bool?

    public init(version: Int = 1, account: String, cookie: SessionCookie, csrf: String, key: String, epoch: String, passwordSet: Bool? = nil) {
        self.version = version
        self.account = account
        self.cookie = cookie
        self.csrf = csrf
        self.key = key
        self.epoch = epoch
        self.passwordSet = passwordSet
    }
}

public struct EngineRefusal: Codable, Equatable, Sendable {
    public let error: String

    public init(error: String) {
        self.error = error
    }
}

public struct EngineHello: Codable, Equatable, Sendable {
    public let version: Int
    public let toolroll: String
    public let contract: String
    public let responses: [String]
    public let mode: InstallMode
    public let defaultChain: DefaultChain

    public init(version: Int = 1, toolroll: String, contract: String, responses: [String] = [], mode: InstallMode, defaultChain: DefaultChain) {
        self.version = version
        self.toolroll = toolroll
        self.contract = contract
        self.responses = responses
        self.mode = mode
        self.defaultChain = defaultChain
    }
}

public struct NoteItem: Codable, Equatable, Sendable {
    public let title: [NotePart]?
    public let sentence: [NotePart]

    public init(title: [NotePart]? = nil, sentence: [NotePart] = []) {
        self.title = title
        self.sentence = sentence
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        title = try c.decodeIfPresent([NotePart].self, forKey: .title)
        sentence = try c.decodeIfPresent([NotePart].self, forKey: .sentence) ?? []
    }
}

public struct UpdateVersion: Codable, Equatable, Sendable {
    public let version: String
    public let date: String
    public let actions: [NoteItem]
    public let additions: [NoteItem]
    public let improvements: [NoteItem]

    public init(version: String, date: String, actions: [NoteItem] = [], additions: [NoteItem] = [], improvements: [NoteItem] = []) {
        self.version = version
        self.date = date
        self.actions = actions
        self.additions = additions
        self.improvements = improvements
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decode(String.self, forKey: .version)
        date = try c.decode(String.self, forKey: .date)
        actions = try c.decodeIfPresent([NoteItem].self, forKey: .actions) ?? []
        additions = try c.decodeIfPresent([NoteItem].self, forKey: .additions) ?? []
        improvements = try c.decodeIfPresent([NoteItem].self, forKey: .improvements) ?? []
    }
}

public struct WhatsNew: Codable, Equatable, Sendable {
    public let versions: [UpdateVersion]
    public let before: String?
    public let earlier: String?
    public let currentYear: Int?

    public init(versions: [UpdateVersion] = [], before: String? = nil, earlier: String? = nil, currentYear: Int? = nil) {
        self.versions = versions
        self.before = before
        self.earlier = earlier
        self.currentYear = currentYear
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        versions = try c.decodeIfPresent([UpdateVersion].self, forKey: .versions) ?? []
        before = try c.decodeIfPresent(String.self, forKey: .before)
        earlier = try c.decodeIfPresent(String.self, forKey: .earlier)
        currentYear = try c.decodeIfPresent(Int.self, forKey: .currentYear)
    }
}

public struct AgentSetup: Codable, Equatable, Sendable {
    public let install: String?
    public let canInstall: Bool
    public let signIn: String?
    public let canSignIn: Bool
    public let key: String?
    public let check: String?
    public let note: String?
    public let registry: String?
    public let registryUnsure: Bool

    public init(install: String? = nil, canInstall: Bool, signIn: String? = nil, canSignIn: Bool, key: String? = nil, check: String? = nil, note: String? = nil, registry: String? = nil, registryUnsure: Bool) {
        self.install = install
        self.canInstall = canInstall
        self.signIn = signIn
        self.canSignIn = canSignIn
        self.key = key
        self.check = check
        self.note = note
        self.registry = registry
        self.registryUnsure = registryUnsure
    }
}

public struct AgentUse: Codable, Equatable, Sendable {
    public let supported: Bool
    public let ready: Bool
    public let mark: String?
    public let reason: String?
    public let fix: String?

    public init(supported: Bool, ready: Bool, mark: String? = nil, reason: String? = nil, fix: String? = nil) {
        self.supported = supported
        self.ready = ready
        self.mark = mark
        self.reason = reason
        self.fix = fix
    }
}

public struct AgentBuildUse: Codable, Equatable, Sendable {
    public let supported: Bool
    public let ready: Bool
    public let mark: String?
    public let reason: String?
    public let fix: String?
    public let roles: [String]

    public init(supported: Bool, ready: Bool, mark: String? = nil, reason: String? = nil, fix: String? = nil, roles: [String] = []) {
        self.supported = supported
        self.ready = ready
        self.mark = mark
        self.reason = reason
        self.fix = fix
        self.roles = roles
    }
}

public struct AgentRow: Codable, Equatable, Sendable, Identifiable {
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

    public init(id: String, name: String, state: String, how: String? = nil, signIn: String? = nil, ready: Bool, next: String? = nil, setup: AgentSetup, chat: AgentUse? = nil, build: AgentBuildUse? = nil) {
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
}

public struct FirstTaskAgent: Codable, Equatable, Sendable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct AgentsReadResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let checkedAt: String?
    public let agents: [AgentRow]
    public let firstTask: FirstTaskAgent?
    public let lines: [String]

    public init(version: Int = 1, checkedAt: String? = nil, agents: [AgentRow] = [], firstTask: FirstTaskAgent? = nil, lines: [String] = []) {
        self.version = version
        self.checkedAt = checkedAt
        self.agents = agents
        self.firstTask = firstTask
        self.lines = lines
    }
}

public struct ReviewSuggestion: Codable, Equatable, Sendable {
    public let provider: String
    public let model: String
    public let words: String
    public let action: String

    public init(provider: String, model: String, words: String, action: String) {
        self.provider = provider
        self.model = model
        self.words = words
        self.action = action
    }
}

public struct ModelOption: Codable, Equatable, Sendable {
    public let value: String
    public let label: String
    public let name: String?

    public init(value: String, label: String, name: String? = nil) {
        self.value = value
        self.label = label
        self.name = name
    }
}

public struct ModelChoice: Codable, Equatable, Sendable, Identifiable {
    public var id: String { provider }
    public let provider: String
    public let label: String
    public let models: [ModelOption]

    public init(provider: String, label: String, models: [ModelOption] = []) {
        self.provider = provider
        self.label = label
        self.models = models
    }
}

public struct ModelRoleSummary: Codable, Equatable, Sendable, Identifiable {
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
}

public struct AgentPreset: Codable, Equatable, Sendable, Identifiable {
    public var id: String { agent }
    public let agent: String
    public let name: String
    public let words: String
    public let fields: [String: String]

    public init(agent: String, name: String, words: String, fields: [String: String] = [:]) {
        self.agent = agent
        self.name = name
        self.words = words
        self.fields = fields
    }
}

public struct ModelsReadResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let canChange: Bool
    public let reviewSuggestion: ReviewSuggestion?
    public let digest: String
    public let problem: String?
    public let roles: [ModelRoleSummary]
    public let defaultAgent: String?
    public let presets: [AgentPreset]

    public init(version: Int = 1, canChange: Bool, reviewSuggestion: ReviewSuggestion? = nil, digest: String, problem: String? = nil, roles: [ModelRoleSummary] = [], defaultAgent: String? = nil, presets: [AgentPreset] = []) {
        self.version = version
        self.canChange = canChange
        self.reviewSuggestion = reviewSuggestion
        self.digest = digest
        self.problem = problem
        self.roles = roles
        self.defaultAgent = defaultAgent
        self.presets = presets
    }
}

public enum LeadCrewAuthor: Codable, Equatable, Sendable {
    case person(name: String)
    case lane(lane: String)
    case workflow(card: Int, step: String)
    case lead
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, name, lane, card, step }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "person":
            self = .person(name: try c.decode(String.self, forKey: .name))
        case "lane":
            self = .lane(lane: try c.decode(String.self, forKey: .lane))
        case "workflow":
            self = .workflow(card: try c.decode(Int.self, forKey: .card), step: try c.decode(String.self, forKey: .step))
        case "lead": self = .lead
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .person(let name):
            try c.encode("person", forKey: .kind)
            try c.encode(name, forKey: .name)
        case .lane(let lane):
            try c.encode("lane", forKey: .kind)
            try c.encode(lane, forKey: .lane)
        case .workflow(let card, let step):
            try c.encode("workflow", forKey: .kind)
            try c.encode(card, forKey: .card)
            try c.encode(step, forKey: .step)
        case .lead:
            try c.encode("lead", forKey: .kind)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct LeadCrewOverlap: Codable, Equatable, Sendable {
    public let lane: String
    public let path: String
    public let post: Int

    public init(lane: String, path: String, post: Int) {
        self.lane = lane
        self.path = path
        self.post = post
    }
}

public struct LeadCrewPost: Codable, Equatable, Sendable {
    public let replies: Int
    public let activeFiles: [String]
    public let settled: Bool?
    public let id: Int
    public let board: Int
    public let seq: Int
    public let kind: String
    public let body: String
    public let files: [String]
    public let threadRoot: Int?
    public let toLane: String?
    public let at: String
    public let author: LeadCrewAuthor
    public let overlaps: [LeadCrewOverlap]

    public init(replies: Int, activeFiles: [String] = [], settled: Bool? = nil, id: Int, board: Int, seq: Int, kind: String, body: String, files: [String] = [], threadRoot: Int? = nil, toLane: String? = nil, at: String, author: LeadCrewAuthor, overlaps: [LeadCrewOverlap] = []) {
        self.replies = replies
        self.activeFiles = activeFiles
        self.settled = settled
        self.id = id
        self.board = board
        self.seq = seq
        self.kind = kind
        self.body = body
        self.files = files
        self.threadRoot = threadRoot
        self.toLane = toLane
        self.at = at
        self.author = author
        self.overlaps = overlaps
    }
}

public struct LeadCrewGroup: Codable, Equatable, Sendable {
    public let board: Int
    public let job: String
    public let posts: [LeadCrewPost]

    public init(board: Int, job: String, posts: [LeadCrewPost] = []) {
        self.board = board
        self.job = job
        self.posts = posts
    }
}

public struct LeadCrewTask: Codable, Equatable, Sendable {
    public let board: Int
    public let task: String
    public let run: Int
    public let provider: String
    public let title: String

    public init(board: Int, task: String, run: Int, provider: String, title: String) {
        self.board = board
        self.task = task
        self.run = run
        self.provider = provider
        self.title = title
    }
}

public struct LeadCrewMeter: Codable, Equatable, Sendable {
    public let board: Int
    public let job: String
    public let totalMicrousd: Int?
    public let taskMicrousd: Int?
    public let chatterMicrousd: Int?
    public let contextPercent: Double?
    public let everyone: Bool?

    public init(board: Int, job: String, totalMicrousd: Int? = nil, taskMicrousd: Int? = nil, chatterMicrousd: Int? = nil, contextPercent: Double? = nil, everyone: Bool? = nil) {
        self.board = board
        self.job = job
        self.totalMicrousd = totalMicrousd
        self.taskMicrousd = taskMicrousd
        self.chatterMicrousd = chatterMicrousd
        self.contextPercent = contextPercent
        self.everyone = everyone
    }
}

public struct LeadCrew: Codable, Equatable, Sendable {
    public let leadId: String
    public let next: Int
    public let more: Bool
    public let nextJob: Int?
    public let before: Int?
    public let groups: [LeadCrewGroup]
    public let running: [LeadCrewTask]
    public let meters: [LeadCrewMeter]

    public init(leadId: String, next: Int, more: Bool, nextJob: Int? = nil, before: Int? = nil, groups: [LeadCrewGroup] = [], running: [LeadCrewTask] = [], meters: [LeadCrewMeter] = []) {
        self.leadId = leadId
        self.next = next
        self.more = more
        self.nextJob = nextJob
        self.before = before
        self.groups = groups
        self.running = running
        self.meters = meters
    }
}

public struct LeadQueuedMessage: Codable, Equatable, Sendable, Identifiable {
    public let id: Int
    public let text: String
    public let status: String
    public let detail: String?

    public init(id: Int, text: String, status: String, detail: String? = nil) {
        self.id = id
        self.text = text
        self.status = status
        self.detail = detail
    }
}

public struct LeadPageRef: Codable, Equatable, Sendable {
    public let id: Int
    public let latest: Bool
    public let options: Bool
    public let revision: Int

    public init(id: Int, latest: Bool, options: Bool, revision: Int) {
        self.id = id
        self.latest = latest
        self.options = options
        self.revision = revision
    }
}

public struct SentSetup: Codable, Equatable, Sendable {
    public let planning: String
    public let communication: String

    public init(planning: String, communication: String) {
        self.planning = planning
        self.communication = communication
    }
}

public struct LeadMessageCrew: Codable, Equatable, Sendable {
    public let board: Int
    public let job: String

    public init(board: Int, job: String) {
        self.board = board
        self.job = job
    }
}

public struct LeadWorkCall: Codable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let found: String?
    public let state: String
    public let reason: String?

    public init(id: String, label: String, found: String? = nil, state: String, reason: String? = nil) {
        self.id = id
        self.label = label
        self.found = found
        self.state = state
        self.reason = reason
    }
}

public enum LeadWorkPart: Codable, Equatable, Sendable {
    case say(id: String, text: String, answer: Bool? = nil)
    case message(id: String, message: Int, text: String)
    case work(id: String, summary: String, calls: [LeadWorkCall])
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, id, text, answer, message, summary, calls }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "say":
            self = .say(id: try c.decode(String.self, forKey: .id), text: try c.decode(String.self, forKey: .text), answer: try c.decodeIfPresent(Bool.self, forKey: .answer))
        case "message":
            self = .message(id: try c.decode(String.self, forKey: .id), message: try c.decode(Int.self, forKey: .message), text: try c.decode(String.self, forKey: .text))
        case "work":
            self = .work(id: try c.decode(String.self, forKey: .id), summary: try c.decode(String.self, forKey: .summary), calls: try c.decode([LeadWorkCall].self, forKey: .calls))
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .say(let id, let text, let answer):
            try c.encode("say", forKey: .kind)
            try c.encode(id, forKey: .id)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(answer, forKey: .answer)
        case .message(let id, let message, let text):
            try c.encode("message", forKey: .kind)
            try c.encode(id, forKey: .id)
            try c.encode(message, forKey: .message)
            try c.encode(text, forKey: .text)
        case .work(let id, let summary, let calls):
            try c.encode("work", forKey: .kind)
            try c.encode(id, forKey: .id)
            try c.encode(summary, forKey: .summary)
            try c.encode(calls, forKey: .calls)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct LeadWork: Codable, Equatable, Sendable {
    public let v: Int
    public let ms: Int
    public let parts: [LeadWorkPart]
    public let fold: String?

    public init(v: Int, ms: Int, parts: [LeadWorkPart] = [], fold: String? = nil) {
        self.v = v
        self.ms = ms
        self.parts = parts
        self.fold = fold
    }
}

public struct LeadCrewChange: Codable, Equatable, Sendable {
    public let board: Int
    public let on: Bool?
    public let task: String?
    public let stopped: Bool?

    public init(board: Int, on: Bool? = nil, task: String? = nil, stopped: Bool? = nil) {
        self.board = board
        self.on = on
        self.task = task
        self.stopped = stopped
    }
}

public struct LeadSetupAlternative: Codable, Equatable, Sendable {
    public let key: String
    public let name: String
    public let microusd: Int?

    public init(key: String, name: String, microusd: Int? = nil) {
        self.key = key
        self.name = name
        self.microusd = microusd
    }
}

public struct LeadSetup: Codable, Equatable, Sendable {
    public let planning: String
    public let communication: String
    public let reason: String
    public let signals: [String]
    public let estimateMicrousd: Int?
    public let alternatives: [LeadSetupAlternative]

    public init(planning: String, communication: String, reason: String, signals: [String] = [], estimateMicrousd: Int? = nil, alternatives: [LeadSetupAlternative] = []) {
        self.planning = planning
        self.communication = communication
        self.reason = reason
        self.signals = signals
        self.estimateMicrousd = estimateMicrousd
        self.alternatives = alternatives
    }
}

public struct LeadWorkflowSetup: Codable, Equatable, Sendable {
    public let planning: String
    public let communication: String
    public let planningBy: String?
    public let communicationBy: String?
    public let from: String?
    public let summary: String?

    public init(planning: String, communication: String, planningBy: String? = nil, communicationBy: String? = nil, from: String? = nil, summary: String? = nil) {
        self.planning = planning
        self.communication = communication
        self.planningBy = planningBy
        self.communicationBy = communicationBy
        self.from = from
        self.summary = summary
    }
}

public struct LeadWorkflowAlternative: Codable, Equatable, Sendable {
    public let planning: String
    public let communication: String
    public let estimateMicrousd: Int?

    public init(planning: String, communication: String, estimateMicrousd: Int? = nil) {
        self.planning = planning
        self.communication = communication
        self.estimateMicrousd = estimateMicrousd
    }
}

public struct LeadWorkflowChange: Codable, Equatable, Sendable {
    public let card: Int
    public let enabled: Bool
    public let revision: Int
    public let button: String
    public let from: String
    public let to: String
    public let estimateMicrousd: Double?

    public init(card: Int, enabled: Bool, revision: Int, button: String, from: String, to: String, estimateMicrousd: Double? = nil) {
        self.card = card
        self.enabled = enabled
        self.revision = revision
        self.button = button
        self.from = from
        self.to = to
        self.estimateMicrousd = estimateMicrousd
    }
}

public struct LeadWorkflowCostRange: Codable, Equatable, Sendable {
    public let minMicrousd: Double
    public let maxMicrousd: Double

    public init(minMicrousd: Double, maxMicrousd: Double) {
        self.minMicrousd = minMicrousd
        self.maxMicrousd = maxMicrousd
    }
}

public struct LeadWorkflowStep: Codable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let kind: String
    public let uncappedAgents: [String]?
    public let change: String?

    public init(id: String, title: String, kind: String, uncappedAgents: [String]? = nil, change: String? = nil) {
        self.id = id
        self.title = title
        self.kind = kind
        self.uncappedAgents = uncappedAgents
        self.change = change
    }
}

public struct LeadWorkflowDraft: Codable, Equatable, Sendable {
    public let requested: LeadWorkflowSetup?
    public let setupFrom: String?
    public let signals: [String]?
    public let alternatives: [LeadWorkflowAlternative]?
    public let change: LeadWorkflowChange?
    public let kind: String
    public let replaces: Double?
    public let preset: String
    public let planning: String
    public let communication: String
    public let planningBy: String
    public let communicationBy: String
    public let reason: String
    public let costRange: LeadWorkflowCostRange
    public let steps: [LeadWorkflowStep]
    public let removed: [String]?
    public let outside: [String]?

    public init(requested: LeadWorkflowSetup? = nil, setupFrom: String? = nil, signals: [String]? = nil, alternatives: [LeadWorkflowAlternative]? = nil, change: LeadWorkflowChange? = nil, kind: String, replaces: Double? = nil, preset: String, planning: String, communication: String, planningBy: String, communicationBy: String, reason: String, costRange: LeadWorkflowCostRange, steps: [LeadWorkflowStep] = [], removed: [String]? = nil, outside: [String]? = nil) {
        self.requested = requested
        self.setupFrom = setupFrom
        self.signals = signals
        self.alternatives = alternatives
        self.change = change
        self.kind = kind
        self.replaces = replaces
        self.preset = preset
        self.planning = planning
        self.communication = communication
        self.planningBy = planningBy
        self.communicationBy = communicationBy
        self.reason = reason
        self.costRange = costRange
        self.steps = steps
        self.removed = removed
        self.outside = outside
    }
}

public struct LeadTaskNeed: Codable, Equatable, Sendable {
    public let sentence: String
    public let action: String
    public let destination: String?
    public let run: Int?
    public let decision: Int?
    public let finding: Int?

    public init(sentence: String, action: String, destination: String? = nil, run: Int? = nil, decision: Int? = nil, finding: Int? = nil) {
        self.sentence = sentence
        self.action = action
        self.destination = destination
        self.run = run
        self.decision = decision
        self.finding = finding
    }
}

public struct CardUnblock: Codable, Equatable, Sendable {
    public let line: String
    public let title: String
    public let project: String
    public let label: String
    public let path: String

    public init(line: String, title: String, project: String, label: String, path: String) {
        self.line = line
        self.title = title
        self.project = project
        self.label = label
        self.path = path
    }
}

public struct CardComputer: Codable, Equatable, Sendable {
    public let name: String
    public let online: Bool
    public let running: Int
    public let capacity: Int

    public init(name: String, online: Bool, running: Int, capacity: Int) {
        self.name = name
        self.online = online
        self.running = running
        self.capacity = capacity
    }
}

public struct CardProject: Codable, Equatable, Sendable {
    public let name: String
    public let running: Int
    public let failed: Int
    public let queued: Int
    public let ready: Int?

    public init(name: String, running: Int, failed: Int, queued: Int, ready: Int? = nil) {
        self.name = name
        self.running = running
        self.failed = failed
        self.queued = queued
        self.ready = ready
    }
}

public struct CardActivity: Codable, Equatable, Sendable {
    public let running: Int
    public let failed: Int
    public let queued: Int
    public let ready: Int?
    public let unblock: CardUnblock?
    public let computers: [CardComputer]
    public let projects: [CardProject]
    public let idle: [String]

    public init(running: Int, failed: Int, queued: Int, ready: Int? = nil, unblock: CardUnblock? = nil, computers: [CardComputer] = [], projects: [CardProject] = [], idle: [String] = []) {
        self.running = running
        self.failed = failed
        self.queued = queued
        self.ready = ready
        self.unblock = unblock
        self.computers = computers
        self.projects = projects
        self.idle = idle
    }
}

public struct ChatCardFact: Codable, Equatable, Sendable {
    public let label: String
    public let value: String

    public init(label: String, value: String) {
        self.label = label
        self.value = value
    }
}

public struct ChatCardColumn: Codable, Equatable, Sendable {
    public let label: String
    public let numeric: Bool

    public init(label: String, numeric: Bool) {
        self.label = label
        self.numeric = numeric
    }
}

public struct ChatCardChartPoint: Codable, Equatable, Sendable {
    public let label: String
    public let value: Double
    public let shown: String

    public init(label: String, value: Double, shown: String) {
        self.label = label
        self.value = value
        self.shown = shown
    }
}

public enum ChatCardBlock: Codable, Equatable, Sendable {
    case text(text: String)
    case divider
    case facts(heading: String, items: [ChatCardFact])
    case table(heading: String, origin: String, columns: [ChatCardColumn], rows: [[String]], more: Int)
    case notes(heading: String, origin: String, items: [String], more: Int)
    case chart(heading: String, chart: String, points: [ChatCardChartPoint])
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, text, heading, items, origin, columns, rows, more, chart, points }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "text":
            self = .text(text: try c.decode(String.self, forKey: .text))
        case "divider": self = .divider
        case "facts":
            self = .facts(heading: try c.decode(String.self, forKey: .heading), items: try c.decode([ChatCardFact].self, forKey: .items))
        case "table":
            self = .table(heading: try c.decode(String.self, forKey: .heading), origin: try c.decode(String.self, forKey: .origin), columns: try c.decode([ChatCardColumn].self, forKey: .columns), rows: try c.decode([[String]].self, forKey: .rows), more: try c.decode(Int.self, forKey: .more))
        case "notes":
            self = .notes(heading: try c.decode(String.self, forKey: .heading), origin: try c.decode(String.self, forKey: .origin), items: try c.decode([String].self, forKey: .items), more: try c.decode(Int.self, forKey: .more))
        case "chart":
            self = .chart(heading: try c.decode(String.self, forKey: .heading), chart: try c.decode(String.self, forKey: .chart), points: try c.decode([ChatCardChartPoint].self, forKey: .points))
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text):
            try c.encode("text", forKey: .kind)
            try c.encode(text, forKey: .text)
        case .divider:
            try c.encode("divider", forKey: .kind)
        case .facts(let heading, let items):
            try c.encode("facts", forKey: .kind)
            try c.encode(heading, forKey: .heading)
            try c.encode(items, forKey: .items)
        case .table(let heading, let origin, let columns, let rows, let more):
            try c.encode("table", forKey: .kind)
            try c.encode(heading, forKey: .heading)
            try c.encode(origin, forKey: .origin)
            try c.encode(columns, forKey: .columns)
            try c.encode(rows, forKey: .rows)
            try c.encode(more, forKey: .more)
        case .notes(let heading, let origin, let items, let more):
            try c.encode("notes", forKey: .kind)
            try c.encode(heading, forKey: .heading)
            try c.encode(origin, forKey: .origin)
            try c.encode(items, forKey: .items)
            try c.encode(more, forKey: .more)
        case .chart(let heading, let chart, let points):
            try c.encode("chart", forKey: .kind)
            try c.encode(heading, forKey: .heading)
            try c.encode(chart, forKey: .chart)
            try c.encode(points, forKey: .points)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct ChatCardButton: Codable, Equatable, Sendable {
    public let label: String
    public let path: String

    public init(label: String, path: String) {
        self.label = label
        self.path = path
    }
}

public struct ChatCardAction: Codable, Equatable, Sendable {
    public let proposal: Int
    public let label: String

    public init(proposal: Int, label: String) {
        self.proposal = proposal
        self.label = label
    }
}

public struct ChatCard: Codable, Equatable, Sendable {
    public let version: Int
    public let title: String
    public let asOf: String
    public let repos: [String]
    public let activity: CardActivity?
    public let blocks: [ChatCardBlock]
    public let buttons: [ChatCardButton]
    public let actions: [ChatCardAction]

    public init(version: Int = 1, title: String, asOf: String, repos: [String] = [], activity: CardActivity? = nil, blocks: [ChatCardBlock] = [], buttons: [ChatCardButton] = [], actions: [ChatCardAction] = []) {
        self.version = version
        self.title = title
        self.asOf = asOf
        self.repos = repos
        self.activity = activity
        self.blocks = blocks
        self.buttons = buttons
        self.actions = actions
    }
}

public struct LeadCardPrimary: Codable, Equatable, Sendable {
    public let kind: String
    public let label: String
    public let irreversible: Bool
    public let native: Bool
    public let href: String?
    public let task: String?
    public let tab: String?

    public init(
        kind: String, label: String, irreversible: Bool = false, native: Bool = false,
        href: String? = nil, task: String? = nil, tab: String? = nil
    ) {
        self.kind = kind
        self.label = label
        self.irreversible = irreversible
        self.native = native
        self.href = href
        self.task = task
        self.tab = tab
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(String.self, forKey: .kind)
        label = try c.decode(String.self, forKey: .label)
        irreversible = (try? c.decodeIfPresent(Bool.self, forKey: .irreversible)) ?? false
        native = (try? c.decodeIfPresent(Bool.self, forKey: .native)) ?? false
        href = try? c.decodeIfPresent(String.self, forKey: .href)
        task = try? c.decodeIfPresent(String.self, forKey: .task)
        tab = try? c.decodeIfPresent(String.self, forKey: .tab)
    }
}

public struct LeadChatLink: Codable, Equatable, Sendable, Identifiable {
    public var id: String { "\(label)|\(href)" }
    public let label: String
    public let href: String
    public let task: String?
    public let tab: String?

    public init(label: String, href: String, task: String? = nil, tab: String? = nil) {
        self.label = label
        self.href = href
        self.task = task
        self.tab = tab
    }
}

public struct LeadChatCard: Codable, Equatable, Sendable, Identifiable {
    public let crew: LeadCrewChange?
    public let sent: LeadSent?
    public let setup: LeadSetup?
    public let workflow: Bool?
    public let workflowDraft: LeadWorkflowDraft?
    public let taskHeadline: String?
    public let taskCurrent: String?
    public let taskNeed: LeadTaskNeed?
    public let id: Int
    public let kind: String
    public let label: String
    public let state: String
    public let data: Bool
    public let lines: [String]
    public let card: ChatCard?
    public let said: String?
    public let note: String?
    public let primary: LeadCardPrimary?
    public let dismissable: Bool
    public let links: [LeadChatLink]

    public init(crew: LeadCrewChange? = nil, sent: LeadSent? = nil, setup: LeadSetup? = nil, workflow: Bool? = nil, workflowDraft: LeadWorkflowDraft? = nil, taskHeadline: String? = nil, taskCurrent: String? = nil, taskNeed: LeadTaskNeed? = nil, id: Int, kind: String, label: String, state: String, data: Bool, lines: [String] = [], card: ChatCard? = nil, said: String? = nil, note: String? = nil, primary: LeadCardPrimary? = nil, dismissable: Bool, links: [LeadChatLink] = []) {
        self.crew = crew
        self.sent = sent
        self.setup = setup
        self.workflow = workflow
        self.workflowDraft = workflowDraft
        self.taskHeadline = taskHeadline
        self.taskCurrent = taskCurrent
        self.taskNeed = taskNeed
        self.id = id
        self.kind = kind
        self.label = label
        self.state = state
        self.data = data
        self.lines = lines
        self.card = card
        self.said = said
        self.note = note
        self.primary = primary
        self.dismissable = dismissable
        self.links = links
    }
}

public struct LeadChatAsk: Codable, Equatable, Sendable {
    public let turn: Int
    public let question: String
    public let options: [String]
    public let `open`: Bool
    public let stale: Bool

    public init(turn: Int, question: String, options: [String] = [], `open`: Bool, stale: Bool) {
        self.turn = turn
        self.question = question
        self.options = options
        self.`open` = `open`
        self.stale = stale
    }
}

public struct LeadMessage: Codable, Equatable, Sendable, Identifiable {
    public let pageRefs: [LeadPageRef]?
    public let updateTitle: String?
    public let earlierUpdate: Bool?
    public let automatic: Bool?
    public let setup: SentSetup?
    public let crew: LeadMessageCrew?
    public let id: Int
    public let role: String
    public let text: String
    public let activity: String?
    public let work: LeadWork?
    public let createdAt: String
    public let cards: [LeadChatCard]
    public let ask: LeadChatAsk?

    public init(pageRefs: [LeadPageRef]? = nil, updateTitle: String? = nil, earlierUpdate: Bool? = nil, automatic: Bool? = nil, setup: SentSetup? = nil, crew: LeadMessageCrew? = nil, id: Int, role: String, text: String, activity: String? = nil, work: LeadWork? = nil, createdAt: String, cards: [LeadChatCard] = [], ask: LeadChatAsk? = nil) {
        self.pageRefs = pageRefs
        self.updateTitle = updateTitle
        self.earlierUpdate = earlierUpdate
        self.automatic = automatic
        self.setup = setup
        self.crew = crew
        self.id = id
        self.role = role
        self.text = text
        self.activity = activity
        self.work = work
        self.createdAt = createdAt
        self.cards = cards
        self.ask = ask
    }
}

public struct LeadEarlierConversation: Codable, Equatable, Sendable, Identifiable {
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

public struct LeadPastConversation: Codable, Equatable, Sendable {
    public let id: Int
    public let title: String
    public let endedAt: String

    public init(id: Int, title: String, endedAt: String) {
        self.id = id
        self.title = title
        self.endedAt = endedAt
    }
}

public struct LeadChatResponse: Codable, Equatable, Sendable {
    public let leadId: String?
    public let crew: LeadCrew?
    public let opening: String?
    public let version: Int
    public let room: String
    public let session: Int?
    public let leadName: String
    public let canSend: Bool
    public let recovery: String?
    public let problem: String?
    public let project: String?
    public let busy: Bool
    public let pendingProposals: Int
    public let queued: [LeadQueuedMessage]
    public let messages: [LeadMessage]
    public let earlier: [LeadEarlierConversation]?
    public let past: LeadPastConversation?

    public init(leadId: String? = nil, crew: LeadCrew? = nil, opening: String? = nil, version: Int = 1, room: String, session: Int? = nil, leadName: String, canSend: Bool, recovery: String? = nil, problem: String? = nil, project: String? = nil, busy: Bool, pendingProposals: Int, queued: [LeadQueuedMessage] = [], messages: [LeadMessage] = [], earlier: [LeadEarlierConversation]? = nil, past: LeadPastConversation? = nil) {
        self.leadId = leadId
        self.crew = crew
        self.opening = opening
        self.version = version
        self.room = room
        self.session = session
        self.leadName = leadName
        self.canSend = canSend
        self.recovery = recovery
        self.problem = problem
        self.project = project
        self.busy = busy
        self.pendingProposals = pendingProposals
        self.queued = queued
        self.messages = messages
        self.earlier = earlier
        self.past = past
    }
}

public struct AutomationTrigger: Codable, Equatable, Sendable, Identifiable {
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
    public let resumeRunsNow: Bool

    public init(id: Int, kind: String, words: String, state: String, nextAt: String? = nil, lastAt: String? = nil, lastOutcome: String? = nil, failures: Int, canPress: Bool, canCheck: Bool, label: String? = nil, questions: [String]? = nil, resumeRunsNow: Bool) {
        self.id = id
        self.kind = kind
        self.words = words
        self.state = state
        self.nextAt = nextAt
        self.lastAt = lastAt
        self.lastOutcome = lastOutcome
        self.failures = failures
        self.canPress = canPress
        self.canCheck = canCheck
        self.label = label
        self.questions = questions
        self.resumeRunsNow = resumeRunsNow
    }
}

public struct Automation: Codable, Equatable, Sendable, Identifiable {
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

    public init(id: Int, name: String, project: String? = nil, group: String, starts: String, nextAt: String? = nil, waiting: Int, inProgress: Int, trouble: String? = nil, triggers: [AutomationTrigger] = []) {
        self.id = id
        self.name = name
        self.project = project
        self.group = group
        self.starts = starts
        self.nextAt = nextAt
        self.waiting = waiting
        self.inProgress = inProgress
        self.trouble = trouble
        self.triggers = triggers
    }
}

public struct AutomationsResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let canAct: Bool
    public let automations: [Automation]

    public init(version: Int = 1, canAct: Bool, automations: [Automation] = []) {
        self.version = version
        self.canAct = canAct
        self.automations = automations
    }
}

public struct NamedPath: Codable, Equatable, Sendable {
    public let name: String
    public let path: String

    public init(name: String, path: String) {
        self.name = name
        self.path = path
    }
}

public struct ProjectsResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let canAdd: Bool
    public let projects: [NamedPath]
    public let found: [NamedPath]

    public init(version: Int = 1, canAdd: Bool, projects: [NamedPath] = [], found: [NamedPath] = []) {
        self.version = version
        self.canAdd = canAdd
        self.projects = projects
        self.found = found
    }
}

public struct TermProjectSummary: Codable, Equatable, Sendable {
    public let path: String
    public let name: String

    public init(path: String, name: String) {
        self.path = path
        self.name = name
    }
}

public struct TermExit: Codable, Equatable, Sendable {
    public let code: Int?
    public let signal: Int?

    public init(code: Int? = nil, signal: Int? = nil) {
        self.code = code
        self.signal = signal
    }
}

public struct TerminalSummary: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let repo: String
    public let project: String
    public let program: String
    public let branch: String
    public let startedAt: String
    public let endedAt: String?
    public let exit: TermExit?
    public let cleanup: String?
    public let task: String?
    public let run: Int?
    public let threadId: String?

    public init(id: String, repo: String, project: String, program: String, branch: String, startedAt: String, endedAt: String? = nil, exit: TermExit? = nil, cleanup: String? = nil, task: String? = nil, run: Int? = nil, threadId: String? = nil) {
        self.id = id
        self.repo = repo
        self.project = project
        self.program = program
        self.branch = branch
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.exit = exit
        self.cleanup = cleanup
        self.task = task
        self.run = run
        self.threadId = threadId
    }
}

public struct SessionViewPendingPrompt: Codable, Equatable, Sendable {
    public let kind: String
    public let answerIn: String
    public let message: String
    public let toolUseId: String?

    public init(kind: String, answerIn: String, message: String, toolUseId: String? = nil) {
        self.kind = kind
        self.answerIn = answerIn
        self.message = message
        self.toolUseId = toolUseId
    }
}

public struct SessionView: Codable, Equatable, Sendable {
    public let views: [String]
    public let driver: String
    public let `open`: Bool
    public let terminalId: String?
    public let terminalUnavailableReason: String?
    public let switchingToTerminal: Bool?
    public let switchingReason: String?
    public let pendingPrompt: SessionViewPendingPrompt?

    public init(views: [String] = [], driver: String, `open`: Bool, terminalId: String? = nil, terminalUnavailableReason: String? = nil, switchingToTerminal: Bool? = nil, switchingReason: String? = nil, pendingPrompt: SessionViewPendingPrompt? = nil) {
        self.views = views
        self.driver = driver
        self.`open` = `open`
        self.terminalId = terminalId
        self.terminalUnavailableReason = terminalUnavailableReason
        self.switchingToTerminal = switchingToTerminal
        self.switchingReason = switchingReason
        self.pendingPrompt = pendingPrompt
    }
}

public struct TermStateResponse: Codable, Equatable, Sendable {
    public let available: Bool
    public let problem: String?
    public let programs: [String]
    public let projects: [TermProjectSummary]
    public let sessions: [TerminalSummary]
    public let sessionView: SessionView?

    public init(available: Bool, problem: String? = nil, programs: [String] = [], projects: [TermProjectSummary] = [], sessions: [TerminalSummary] = [], sessionView: SessionView? = nil) {
        self.available = available
        self.problem = problem
        self.programs = programs
        self.projects = projects
        self.sessions = sessions
        self.sessionView = sessionView
    }
}

public struct TermStartedResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let id: String?
    public let threadId: String?
    public let sessionView: SessionView?
    public let error: String?
    public let waiting: Bool?

    public init(ok: Bool, id: String? = nil, threadId: String? = nil, sessionView: SessionView? = nil, error: String? = nil, waiting: Bool? = nil) {
        self.ok = ok
        self.id = id
        self.threadId = threadId
        self.sessionView = sessionView
        self.error = error
        self.waiting = waiting
    }
}

public struct DirectChatModelOption: Codable, Equatable, Sendable, Identifiable {
    public var id: String { "\(provider.rawValue):\(modelId)" }
    public let provider: DirectChatProvider
    public let modelId: String
    public let label: String
    public let efforts: [String]
    public let defaultEffort: String?
    public let contextWindow: Int?

    enum CodingKeys: String, CodingKey {
        case provider
        case modelId = "id"
        case label, efforts, defaultEffort, contextWindow
    }

    public init(provider: DirectChatProvider, id: String, label: String, efforts: [String] = [], defaultEffort: String? = nil, contextWindow: Int? = nil) {
        self.provider = provider
        self.modelId = id
        self.label = label
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.contextWindow = contextWindow
    }
}

public struct DirectChatPosture: Codable, Equatable, Sendable {
    public let summary: String
    public let detail: String
    public let sandboxed: Bool

    public init(summary: String, detail: String, sandboxed: Bool) {
        self.summary = summary
        self.detail = detail
        self.sandboxed = sandboxed
    }
}

public struct DirectChatUsage: Codable, Equatable, Sendable {
    public let inputTokens: Int
    public let outputTokens: Int
    public let cacheReadTokens: Int
    public let cacheCreationTokens: Int
    public let thinkingTokens: Int
    public let contextTokens: Int
    public let contextWindow: Int?
    public let costUsd: Double?

    public init(inputTokens: Int, outputTokens: Int, cacheReadTokens: Int, cacheCreationTokens: Int, thinkingTokens: Int, contextTokens: Int, contextWindow: Int? = nil, costUsd: Double? = nil) {
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheCreationTokens = cacheCreationTokens
        self.thinkingTokens = thinkingTokens
        self.contextTokens = contextTokens
        self.contextWindow = contextWindow
        self.costUsd = costUsd
    }
}

public struct DirectChatSummary: Codable, Equatable, Sendable, Identifiable {
    public let moveSaved: Bool?
    public let moveHeld: String?
    public let seen: Bool?
    public let id: String
    public let title: String
    public let project: String
    public let branch: String
    public let provider: DirectChatProvider
    public let modelId: String
    public let effort: String?
    public let providerLabel: String?
    public let pickerProvider: String?
    public let posture: DirectChatPosture
    public let running: Bool
    public let lastStatus: DirectChatTurnStatus?
    public let changedFilesCount: Int
    public let mainDirtyFiles: [String]
    public let usage: DirectChatUsage?
    public let createdAt: String
    public let updatedAt: String
    public let sessionView: SessionView?

    public init(moveSaved: Bool? = nil, moveHeld: String? = nil, seen: Bool? = nil, id: String, title: String, project: String, branch: String, provider: DirectChatProvider, modelId: String, effort: String? = nil, providerLabel: String? = nil, pickerProvider: String? = nil, posture: DirectChatPosture, running: Bool, lastStatus: DirectChatTurnStatus? = nil, changedFilesCount: Int, mainDirtyFiles: [String] = [], usage: DirectChatUsage? = nil, createdAt: String, updatedAt: String, sessionView: SessionView? = nil) {
        self.moveSaved = moveSaved
        self.moveHeld = moveHeld
        self.seen = seen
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

public struct DirectChatsListResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let available: Bool
    public let problem: String?
    public let backgroundOn: Bool
    public let models: [DirectChatModelOption]
    public let threads: [DirectChatSummary]

    public init(version: Int = 1, available: Bool, problem: String? = nil, backgroundOn: Bool, models: [DirectChatModelOption] = [], threads: [DirectChatSummary] = []) {
        self.version = version
        self.available = available
        self.problem = problem
        self.backgroundOn = backgroundOn
        self.models = models
        self.threads = threads
    }
}

public struct TurboStep: Codable, Equatable, Sendable, Identifiable {
    public let id: Int
    public let summary: String
    public let scopeLabel: String?
    public let outcome: String
    public let by: String?
    public let at: String

    public init(id: Int, summary: String, scopeLabel: String? = nil, outcome: String, by: String? = nil, at: String) {
        self.id = id
        self.summary = summary
        self.scopeLabel = scopeLabel
        self.outcome = outcome
        self.by = by
        self.at = at
    }
}

public struct DirectChatStepsResponse: Codable, Equatable, Sendable {
    public let steps: [TurboStep]
    public let next: Int?

    public init(steps: [TurboStep] = [], next: Int? = nil) {
        self.steps = steps
        self.next = next
    }
}

public struct DirectChatSecretCard: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let label: String
    public let why: String?
    public let chat: String
    public let href: String
    public let localSaved: Bool?
    public let replaceAt: String?
    public let result: String?
    public let local: String?
    public let github: String?
    public let replace: Bool?
    public let reuse: String?
    public let onePassword: String?
    public let askName: Bool?

    public init(id: String, name: String, label: String, why: String? = nil, chat: String, href: String, localSaved: Bool? = nil, replaceAt: String? = nil, result: String? = nil, local: String? = nil, github: String? = nil, replace: Bool? = nil, reuse: String? = nil, onePassword: String? = nil, askName: Bool? = nil) {
        self.id = id
        self.name = name
        self.label = label
        self.why = why
        self.chat = chat
        self.href = href
        self.localSaved = localSaved
        self.replaceAt = replaceAt
        self.result = result
        self.local = local
        self.github = github
        self.replace = replace
        self.reuse = reuse
        self.onePassword = onePassword
        self.askName = askName
    }
}

public struct DirectChatTool: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let ordinal: Int
    public let name: String
    public let detail: String
    public let status: DirectChatToolStatus
    public let updatedAt: String

    public init(id: String, ordinal: Int, name: String, detail: String, status: DirectChatToolStatus, updatedAt: String) {
        self.id = id
        self.ordinal = ordinal
        self.name = name
        self.detail = detail
        self.status = status
        self.updatedAt = updatedAt
    }
}

public struct DirectChatArtifact: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let kind: DirectChatArtifactKind
    public let filename: String
    public let mimeType: String
    public let byteSize: Int
    public let url: String
    public let sourcePath: String?
    public let createdAt: String

    public init(id: String, kind: DirectChatArtifactKind, filename: String, mimeType: String, byteSize: Int, url: String, sourcePath: String? = nil, createdAt: String) {
        self.id = id
        self.kind = kind
        self.filename = filename
        self.mimeType = mimeType
        self.byteSize = byteSize
        self.url = url
        self.sourcePath = sourcePath
        self.createdAt = createdAt
    }
}

public enum DirectChatTimelineItem: Codable, Equatable, Sendable {
    case text(text: String)
    case tool(id: String)
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, text, id }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "text":
            self = .text(text: try c.decode(String.self, forKey: .text))
        case "tool":
            self = .tool(id: try c.decode(String.self, forKey: .id))
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text):
            try c.encode("text", forKey: .kind)
            try c.encode(text, forKey: .text)
        case .tool(let id):
            try c.encode("tool", forKey: .kind)
            try c.encode(id, forKey: .id)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct DirectChatTurn: Codable, Equatable, Sendable, Identifiable {
    public let secretCard: DirectChatSecretCard?
    public let id: String
    public let seq: Int
    public let userPrompt: String
    public let switchedFromProvider: DirectChatProvider?
    public let status: DirectChatTurnStatus
    public let assistantText: String
    public let errorText: String?
    public let failedPatch: String?
    public let createdAt: String
    public let finishedAt: String?
    public let usage: DirectChatUsage?
    public let tools: [DirectChatTool]
    public let artifacts: [DirectChatArtifact]
    public let timeline: [DirectChatTimelineItem]?

    public init(secretCard: DirectChatSecretCard? = nil, id: String, seq: Int, userPrompt: String, switchedFromProvider: DirectChatProvider? = nil, status: DirectChatTurnStatus, assistantText: String, errorText: String? = nil, failedPatch: String? = nil, createdAt: String, finishedAt: String? = nil, usage: DirectChatUsage? = nil, tools: [DirectChatTool] = [], artifacts: [DirectChatArtifact] = [], timeline: [DirectChatTimelineItem]? = nil) {
        self.secretCard = secretCard
        self.id = id
        self.seq = seq
        self.userPrompt = userPrompt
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
        self.timeline = timeline
    }
}

public struct DirectChatShipSummary: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let seq: Int
    public let mode: DirectChatShipMode
    public let branch: String
    public let candidateSha: String
    public let state: DirectChatShipState
    public let taskId: String?
    public let prUrl: String?
    public let detail: String?
    public let createdAt: String
    public let stateAt: String

    public init(id: String, seq: Int, mode: DirectChatShipMode, branch: String, candidateSha: String, state: DirectChatShipState, taskId: String? = nil, prUrl: String? = nil, detail: String? = nil, createdAt: String, stateAt: String) {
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
}

public struct DirectChatDiff: Codable, Equatable, Sendable {
    public let changedFiles: [String]
    public let diffText: String
    public let dirty: Bool
    public let unread: Bool?

    public init(changedFiles: [String] = [], diffText: String, dirty: Bool, unread: Bool? = nil) {
        self.changedFiles = changedFiles
        self.diffText = diffText
        self.dirty = dirty
        self.unread = unread
    }
}

public struct DirectChatQueuedFollowUp: Codable, Equatable, Sendable {
    public let requestId: String
    public let prompt: String
    public let queuedAt: String
    public let held: String?

    public init(requestId: String, prompt: String, queuedAt: String, held: String? = nil) {
        self.requestId = requestId
        self.prompt = prompt
        self.queuedAt = queuedAt
        self.held = held
    }
}

public struct DirectChatQueueItem: Codable, Equatable, Sendable {
    public let id: String
    public let text: String
    public let from: String
    public let queuedAt: String
    public let state: String
    public let canEdit: Bool
    public let canChange: Bool

    public init(id: String, text: String, from: String, queuedAt: String, state: String, canEdit: Bool, canChange: Bool) {
        self.id = id
        self.text = text
        self.from = from
        self.queuedAt = queuedAt
        self.state = state
        self.canEdit = canEdit
        self.canChange = canChange
    }
}

public struct DirectChatQueueHeld: Codable, Equatable, Sendable {
    public let code: String
    public let words: String

    public init(code: String, words: String) {
        self.code = code
        self.words = words
    }
}

public struct DirectChatQueueSwitch: Codable, Equatable, Sendable {
    public let provider: String
    public let modelId: String
    public let effort: String?
    public let held: String?

    public init(provider: String, modelId: String, effort: String? = nil, held: String? = nil) {
        self.provider = provider
        self.modelId = modelId
        self.effort = effort
        self.held = held
    }
}

public struct DirectChatQueue: Codable, Equatable, Sendable {
    public let revision: String
    public let standard: String
    public let now: String
    public let items: [DirectChatQueueItem]
    public let held: DirectChatQueueHeld?
    public let resumesAt: String?
    public let `switch`: DirectChatQueueSwitch?
    public let unread: String?

    public init(revision: String, standard: String, now: String, items: [DirectChatQueueItem] = [], held: DirectChatQueueHeld? = nil, resumesAt: String? = nil, `switch`: DirectChatQueueSwitch? = nil, unread: String? = nil) {
        self.revision = revision
        self.standard = standard
        self.now = now
        self.items = items
        self.held = held
        self.resumesAt = resumesAt
        self.`switch` = `switch`
        self.unread = unread
    }
}

public struct DirectChatSlashCommand: Codable, Equatable, Sendable {
    public let name: String
    public let usage: String
    public let description: String
    public let kind: String
    public let opensInTerminal: Bool?
    public let argsHint: String?

    public init(name: String, usage: String, description: String, kind: String, opensInTerminal: Bool? = nil, argsHint: String? = nil) {
        self.name = name
        self.usage = usage
        self.description = description
        self.kind = kind
        self.opensInTerminal = opensInTerminal
        self.argsHint = argsHint
    }
}

public struct ProviderCommandCapability: Codable, Equatable, Sendable {
    public let name: String
    public let description: String
    public let argsHint: String?
    public let opensInTerminal: Bool?

    public init(name: String, description: String, argsHint: String? = nil, opensInTerminal: Bool? = nil) {
        self.name = name
        self.description = description
        self.argsHint = argsHint
        self.opensInTerminal = opensInTerminal
    }
}

public struct ProviderModelCapability: Codable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let efforts: [String]?
    public let defaultEffort: String?

    public init(id: String, label: String, efforts: [String]? = nil, defaultEffort: String? = nil) {
        self.id = id
        self.label = label
        self.efforts = efforts
        self.defaultEffort = defaultEffort
    }
}

public struct DirectChatProviderCapabilities: Codable, Equatable, Sendable {
    public let provider: String
    public let source: String
    public let commands: [ProviderCommandCapability]?
    public let models: [ProviderModelCapability]?
    public let skills: [ProviderCommandCapability]?
    public let discoveredAt: String?

    public init(provider: String, source: String, commands: [ProviderCommandCapability]? = nil, models: [ProviderModelCapability]? = nil, skills: [ProviderCommandCapability]? = nil, discoveredAt: String? = nil) {
        self.provider = provider
        self.source = source
        self.commands = commands
        self.models = models
        self.skills = skills
        self.discoveredAt = discoveredAt
    }
}

public struct TurboScope: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public struct TurboRequest: Codable, Equatable, Sendable, Identifiable {
    public let id: Int
    public let digest: String
    public let title: String
    public let reason: String
    public let detail: String
    public let hidden: Bool
    public let askedAt: String

    public init(id: Int, digest: String, title: String, reason: String, detail: String, hidden: Bool, askedAt: String) {
        self.id = id
        self.digest = digest
        self.title = title
        self.reason = reason
        self.detail = detail
        self.hidden = hidden
        self.askedAt = askedAt
    }
}

public struct DirectChatGuardrails: Codable, Equatable, Sendable {
    public let state: String
    public let governed: Bool
    public let scopes: [TurboScope]
    public let line: String
    public let note: String?
    public let canPause: Bool
    public let canResume: Bool
    public let autoCount: Int
    public let pending: [TurboRequest]

    public init(state: String, governed: Bool, scopes: [TurboScope] = [], line: String, note: String? = nil, canPause: Bool, canResume: Bool, autoCount: Int, pending: [TurboRequest] = []) {
        self.state = state
        self.governed = governed
        self.scopes = scopes
        self.line = line
        self.note = note
        self.canPause = canPause
        self.canResume = canResume
        self.autoCount = autoCount
        self.pending = pending
    }
}

public struct DirectChatDetailResponse: Codable, Equatable, Sendable {
    public let opening: String?
    public let version: Int
    public let room: String
    public let thread: DirectChatSummary
    public let turns: [DirectChatTurn]
    public let attachments: [DirectChatArtifact]
    public let ships: [DirectChatShipSummary]
    public let diff: DirectChatDiff
    public let sessionView: SessionView?
    public let queuedFollowUp: DirectChatQueuedFollowUp?
    public let queue: DirectChatQueue?
    public let arrived: [String]?
    public let slashCommands: [DirectChatSlashCommand]?
    public let providerCapabilities: DirectChatProviderCapabilities?
    public let guardrails: DirectChatGuardrails?

    public init(opening: String? = nil, version: Int = 1, room: String, thread: DirectChatSummary, turns: [DirectChatTurn] = [], attachments: [DirectChatArtifact] = [], ships: [DirectChatShipSummary] = [], diff: DirectChatDiff, sessionView: SessionView? = nil, queuedFollowUp: DirectChatQueuedFollowUp? = nil, queue: DirectChatQueue? = nil, arrived: [String]? = nil, slashCommands: [DirectChatSlashCommand]? = nil, providerCapabilities: DirectChatProviderCapabilities? = nil, guardrails: DirectChatGuardrails? = nil) {
        self.opening = opening
        self.version = version
        self.room = room
        self.thread = thread
        self.turns = turns
        self.attachments = attachments
        self.ships = ships
        self.diff = diff
        self.sessionView = sessionView
        self.queuedFollowUp = queuedFollowUp
        self.queue = queue
        self.arrived = arrived
        self.slashCommands = slashCommands
        self.providerCapabilities = providerCapabilities
        self.guardrails = guardrails
    }
}

public struct DirectChatSlashReceipt: Codable, Equatable, Sendable {
    public let command: String
    public let kind: String
    public let message: String
    public let opensInTerminal: Bool?
    public let terminalUrl: String?
    public let reviewPath: String?

    public init(command: String, kind: String, message: String, opensInTerminal: Bool? = nil, terminalUrl: String? = nil, reviewPath: String? = nil) {
        self.command = command
        self.kind = kind
        self.message = message
        self.opensInTerminal = opensInTerminal
        self.terminalUrl = terminalUrl
        self.reviewPath = reviewPath
    }
}

public struct DirectChatPastedSecret: Codable, Equatable, Sendable {
    public let start: Int
    public let length: Int
    public let name: String?
    public let sendAnyway: String

    public init(start: Int, length: Int, name: String? = nil, sendAnyway: String) {
        self.start = start
        self.length = length
        self.name = name
        self.sendAnyway = sendAnyway
    }
}

public struct DirectChatStartedResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let threadId: String?
    public let turnId: String?
    public let room: String?
    public let queued: Bool?
    public let queuedFollowUp: DirectChatQueuedFollowUp?
    public let slashCommand: DirectChatSlashReceipt?
    public let error: String?
    public let code: String?
    public let pastedSecret: DirectChatPastedSecret?

    public init(ok: Bool, threadId: String? = nil, turnId: String? = nil, room: String? = nil, queued: Bool? = nil, queuedFollowUp: DirectChatQueuedFollowUp? = nil, slashCommand: DirectChatSlashReceipt? = nil, error: String? = nil, code: String? = nil, pastedSecret: DirectChatPastedSecret? = nil) {
        self.ok = ok
        self.threadId = threadId
        self.turnId = turnId
        self.room = room
        self.queued = queued
        self.queuedFollowUp = queuedFollowUp
        self.slashCommand = slashCommand
        self.error = error
        self.code = code
        self.pastedSecret = pastedSecret
    }
}

public struct DirectChatSecretChoice: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let vault: String?

    public init(id: String, name: String, vault: String? = nil) {
        self.id = id
        self.name = name
        self.vault = vault
    }
}

public struct DirectChatSecretChoicesResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let choices: [DirectChatSecretChoice]?
    public let error: String?

    public init(ok: Bool, choices: [DirectChatSecretChoice]? = nil, error: String? = nil) {
        self.ok = ok
        self.choices = choices
        self.error = error
    }
}

public struct DirectChatQueueChangedResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let queue: DirectChatQueue?
    public let error: String?
    public let code: String?
    public let pastedSecret: DirectChatPastedSecret?

    public init(ok: Bool, queue: DirectChatQueue? = nil, error: String? = nil, code: String? = nil, pastedSecret: DirectChatPastedSecret? = nil) {
        self.ok = ok
        self.queue = queue
        self.error = error
        self.code = code
        self.pastedSecret = pastedSecret
    }
}

public struct DirectChatMutatedResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let said: String?
    public let error: String?
    public let code: String?

    public init(ok: Bool, said: String? = nil, error: String? = nil, code: String? = nil) {
        self.ok = ok
        self.said = said
        self.error = error
        self.code = code
    }
}

public struct DirectChatShipPreview: Codable, Equatable, Sendable {
    public let version: Int
    public let threadId: String
    public let mode: DirectChatShipMode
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

    public init(version: Int = 1, threadId: String, mode: DirectChatShipMode, canAutoMerge: Bool, autoMergeReason: String? = nil, termsDigest: String, title: String, goal: String, baseSha: String, branch: String, changedFiles: [String] = [], checkCommand: String? = nil, githubRepo: String? = nil, githubBase: String? = nil, mergeSummary: String) {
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

    public init(ok: Bool, ship: DirectChatShipSummary? = nil, said: String? = nil, error: String? = nil, code: String? = nil) {
        self.ok = ok
        self.ship = ship
        self.said = said
        self.error = error
        self.code = code
    }
}

public struct DirectChatAttachedResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let artifact: DirectChatArtifact?
    public let cloneRelativePath: String?
    public let error: String?

    public init(ok: Bool, artifact: DirectChatArtifact? = nil, cloneRelativePath: String? = nil, error: String? = nil) {
        self.ok = ok
        self.artifact = artifact
        self.cloneRelativePath = cloneRelativePath
        self.error = error
    }
}

public struct RoadmapBoardSummary: Codable, Equatable, Sendable {
    public let id: String
    public let repo: String?
    public let name: String
    public let agentInboxColumnId: String
    public let statusSync: Bool

    public init(id: String, repo: String? = nil, name: String, agentInboxColumnId: String, statusSync: Bool) {
        self.id = id
        self.repo = repo
        self.name = name
        self.agentInboxColumnId = agentInboxColumnId
        self.statusSync = statusSync
    }
}

public struct RoadmapLabel: Codable, Equatable, Sendable {
    public let k: String
    public let v: String

    public init(k: String, v: String) {
        self.k = k
        self.v = v
    }
}

public struct RoadmapTaskPrStatus: Codable, Equatable, Sendable {
    public let prNumber: Int?
    public let prUrl: String?
    public let state: String
    public let label: String
    public let tone: String
    public let ciState: String?
    public let passedCount: Int
    public let failedCount: Int
    public let pendingCount: Int
    public let failedNames: [String]

    public init(prNumber: Int? = nil, prUrl: String? = nil, state: String, label: String, tone: String, ciState: String? = nil, passedCount: Int, failedCount: Int, pendingCount: Int, failedNames: [String] = []) {
        self.prNumber = prNumber
        self.prUrl = prUrl
        self.state = state
        self.label = label
        self.tone = tone
        self.ciState = ciState
        self.passedCount = passedCount
        self.failedCount = failedCount
        self.pendingCount = pendingCount
        self.failedNames = failedNames
    }
}

public struct RoadmapLinkedTask: Codable, Equatable, Sendable {
    public let taskId: String
    public let title: String
    public let relation: String
    public let state: String
    public let statusWord: String
    public let statusTone: String
    public let needsYou: Bool
    public let href: String
    public let pr: RoadmapTaskPrStatus?

    public init(taskId: String, title: String, relation: String, state: String, statusWord: String, statusTone: String, needsYou: Bool, href: String, pr: RoadmapTaskPrStatus? = nil) {
        self.taskId = taskId
        self.title = title
        self.relation = relation
        self.state = state
        self.statusWord = statusWord
        self.statusTone = statusTone
        self.needsYou = needsYou
        self.href = href
        self.pr = pr
    }
}

public struct RoadmapActor: Codable, Equatable, Sendable {
    public let person: String
    public let agent: String?

    public init(person: String, agent: String? = nil) {
        self.person = person
        self.agent = agent
    }
}

public struct RoadmapQueueMeta: Codable, Equatable, Sendable {
    public let tier: String?
    public let track: String?
    public let soWhat: String?
    public let effort: String?
    public let approval: String?
    public let buildState: String?
    public let waitingOn: String?
    public let pageId: String?

    public init(tier: String? = nil, track: String? = nil, soWhat: String? = nil, effort: String? = nil, approval: String? = nil, buildState: String? = nil, waitingOn: String? = nil, pageId: String? = nil) {
        self.tier = tier
        self.track = track
        self.soWhat = soWhat
        self.effort = effort
        self.approval = approval
        self.buildState = buildState
        self.waitingOn = waitingOn
        self.pageId = pageId
    }
}

public struct RoadmapCard: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let version: Int
    public let boardId: String
    public let columnId: String
    public let parentItemId: String?
    public let parentTitle: String?
    public let repo: String?
    public let projectName: String?
    public let schemaId: String
    public let title: String
    public let priority: Int
    public let assignee: String?
    public let dueAt: String?
    public let labels: [RoadmapLabel]
    public let extraLabelsCount: Int
    public let linkedTasks: [RoadmapLinkedTask]
    public let extraTasksCount: Int
    public let needsYou: Bool
    public let subItemsTotal: Int
    public let subItemsDone: Int
    public let blockedByCount: Int
    public let commentsCount: Int
    public let createdVia: String
    public let contentProvenance: String
    public let actor: RoadmapActor
    public let position: Double
    public let queue: RoadmapQueueMeta?
    public let createdAt: String
    public let updatedAt: String
    public let completedAt: String?
    public let archivedAt: String?

    public init(id: String, version: Int = 1, boardId: String, columnId: String, parentItemId: String? = nil, parentTitle: String? = nil, repo: String? = nil, projectName: String? = nil, schemaId: String, title: String, priority: Int, assignee: String? = nil, dueAt: String? = nil, labels: [RoadmapLabel] = [], extraLabelsCount: Int, linkedTasks: [RoadmapLinkedTask] = [], extraTasksCount: Int, needsYou: Bool, subItemsTotal: Int, subItemsDone: Int, blockedByCount: Int, commentsCount: Int, createdVia: String, contentProvenance: String, actor: RoadmapActor, position: Double, queue: RoadmapQueueMeta? = nil, createdAt: String, updatedAt: String, completedAt: String? = nil, archivedAt: String? = nil) {
        self.id = id
        self.version = version
        self.boardId = boardId
        self.columnId = columnId
        self.parentItemId = parentItemId
        self.parentTitle = parentTitle
        self.repo = repo
        self.projectName = projectName
        self.schemaId = schemaId
        self.title = title
        self.priority = priority
        self.assignee = assignee
        self.dueAt = dueAt
        self.labels = labels
        self.extraLabelsCount = extraLabelsCount
        self.linkedTasks = linkedTasks
        self.extraTasksCount = extraTasksCount
        self.needsYou = needsYou
        self.subItemsTotal = subItemsTotal
        self.subItemsDone = subItemsDone
        self.blockedByCount = blockedByCount
        self.commentsCount = commentsCount
        self.createdVia = createdVia
        self.contentProvenance = contentProvenance
        self.actor = actor
        self.position = position
        self.queue = queue
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.completedAt = completedAt
        self.archivedAt = archivedAt
    }
}

public struct RoadmapColumnView: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let role: String
    public let wipLimit: Int?
    public let position: Double
    public let totalCount: Int
    public let shownCount: Int
    public let hasMore: Bool
    public let nextCursor: String?
    public let items: [RoadmapCard]

    public init(id: String, name: String, role: String, wipLimit: Int? = nil, position: Double, totalCount: Int, shownCount: Int, hasMore: Bool, nextCursor: String? = nil, items: [RoadmapCard] = []) {
        self.id = id
        self.name = name
        self.role = role
        self.wipLimit = wipLimit
        self.position = position
        self.totalCount = totalCount
        self.shownCount = shownCount
        self.hasMore = hasMore
        self.nextCursor = nextCursor
        self.items = items
    }
}

public struct RoadmapGroupView: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let role: String?
    public let wipLimit: Int?
    public let isColumn: Bool
    public let totalCount: Int
    public let shownCount: Int
    public let hasMore: Bool
    public let nextCursor: String?
    public let items: [RoadmapCard]

    public init(id: String, name: String, role: String? = nil, wipLimit: Int? = nil, isColumn: Bool, totalCount: Int, shownCount: Int, hasMore: Bool, nextCursor: String? = nil, items: [RoadmapCard] = []) {
        self.id = id
        self.name = name
        self.role = role
        self.wipLimit = wipLimit
        self.isColumn = isColumn
        self.totalCount = totalCount
        self.shownCount = shownCount
        self.hasMore = hasMore
        self.nextCursor = nextCursor
        self.items = items
    }
}

public struct RoadmapProjectOption: Codable, Equatable, Sendable {
    public let path: String
    public let name: String

    public init(path: String, name: String) {
        self.path = path
        self.name = name
    }
}

public struct RoadmapBoardResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let board: RoadmapBoardSummary
    public let columns: [RoadmapColumnView]
    public let groups: [RoadmapGroupView]?
    public let projects: [RoadmapProjectOption]
    public let latestSeq: Int
    public let canEdit: Bool
    public let totalCount: Int
    public let shownCount: Int

    public init(version: Int = 1, board: RoadmapBoardSummary, columns: [RoadmapColumnView] = [], groups: [RoadmapGroupView]? = nil, projects: [RoadmapProjectOption] = [], latestSeq: Int, canEdit: Bool, totalCount: Int, shownCount: Int) {
        self.version = version
        self.board = board
        self.columns = columns
        self.groups = groups
        self.projects = projects
        self.latestSeq = latestSeq
        self.canEdit = canEdit
        self.totalCount = totalCount
        self.shownCount = shownCount
    }
}

public struct RoadmapRankedItem: Codable, Equatable, Sendable {
    public let id: String
    public let version: Int
    public let boardId: String
    public let columnId: String
    public let parentItemId: String?
    public let parentTitle: String?
    public let repo: String?
    public let projectName: String?
    public let schemaId: String
    public let title: String
    public let priority: Int
    public let assignee: String?
    public let dueAt: String?
    public let labels: [RoadmapLabel]
    public let extraLabelsCount: Int
    public let linkedTasks: [RoadmapLinkedTask]
    public let extraTasksCount: Int
    public let needsYou: Bool
    public let subItemsTotal: Int
    public let subItemsDone: Int
    public let blockedByCount: Int
    public let commentsCount: Int
    public let createdVia: String
    public let contentProvenance: String
    public let actor: RoadmapActor
    public let position: Double
    public let queue: RoadmapQueueMeta?
    public let createdAt: String
    public let updatedAt: String
    public let completedAt: String?
    public let archivedAt: String?
    public let rank: Int
    public let columnName: String
    public let columnRole: String

    public init(id: String, version: Int = 1, boardId: String, columnId: String, parentItemId: String? = nil, parentTitle: String? = nil, repo: String? = nil, projectName: String? = nil, schemaId: String, title: String, priority: Int, assignee: String? = nil, dueAt: String? = nil, labels: [RoadmapLabel] = [], extraLabelsCount: Int, linkedTasks: [RoadmapLinkedTask] = [], extraTasksCount: Int, needsYou: Bool, subItemsTotal: Int, subItemsDone: Int, blockedByCount: Int, commentsCount: Int, createdVia: String, contentProvenance: String, actor: RoadmapActor, position: Double, queue: RoadmapQueueMeta? = nil, createdAt: String, updatedAt: String, completedAt: String? = nil, archivedAt: String? = nil, rank: Int, columnName: String, columnRole: String) {
        self.id = id
        self.version = version
        self.boardId = boardId
        self.columnId = columnId
        self.parentItemId = parentItemId
        self.parentTitle = parentTitle
        self.repo = repo
        self.projectName = projectName
        self.schemaId = schemaId
        self.title = title
        self.priority = priority
        self.assignee = assignee
        self.dueAt = dueAt
        self.labels = labels
        self.extraLabelsCount = extraLabelsCount
        self.linkedTasks = linkedTasks
        self.extraTasksCount = extraTasksCount
        self.needsYou = needsYou
        self.subItemsTotal = subItemsTotal
        self.subItemsDone = subItemsDone
        self.blockedByCount = blockedByCount
        self.commentsCount = commentsCount
        self.createdVia = createdVia
        self.contentProvenance = contentProvenance
        self.actor = actor
        self.position = position
        self.queue = queue
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.completedAt = completedAt
        self.archivedAt = archivedAt
        self.rank = rank
        self.columnName = columnName
        self.columnRole = columnRole
    }
}

public struct RoadmapRankedResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let board: RoadmapBoardSummary
    public let items: [RoadmapRankedItem]
    public let totalCount: Int
    public let canEdit: Bool

    public init(version: Int = 1, board: RoadmapBoardSummary, items: [RoadmapRankedItem] = [], totalCount: Int, canEdit: Bool) {
        self.version = version
        self.board = board
        self.items = items
        self.totalCount = totalCount
        self.canEdit = canEdit
    }
}

public struct RoadmapQueueSnapshot: Codable, Equatable, Sendable {
    public let rank: Int?
    public let columnId: String
    public let position: Double
    public let tier: String?
    public let approval: String?

    public init(rank: Int? = nil, columnId: String, position: Double, tier: String? = nil, approval: String? = nil) {
        self.rank = rank
        self.columnId = columnId
        self.position = position
        self.tier = tier
        self.approval = approval
    }
}

public struct RoadmapQueueDiff: Codable, Equatable, Sendable {
    public let itemId: String
    public let title: String
    public let before: RoadmapQueueSnapshot
    public let after: RoadmapQueueSnapshot

    public init(itemId: String, title: String, before: RoadmapQueueSnapshot, after: RoadmapQueueSnapshot) {
        self.itemId = itemId
        self.title = title
        self.before = before
        self.after = after
    }
}

public struct DecideChoice: Codable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let consequence: String?
    public let tone: String
    public let destructive: Bool
    public let swipeAllowed: Bool
    public let blockCode: String?
    public let reason: String?
    public let requiresAuth: String
    public let opensPrompt: String
    public let actKind: String
    public let endpoint: String?
    public let taskId: String?
    public let runId: Int?
    public let decisionId: Int?
    public let optionId: String?
    public let holdId: Int?
    public let incidentId: Int?
    public let roadmapItemId: String?
    public let roadmapVersion: Int?
    public let targetColumnId: String?
    public let digest: String?
    public let batch: String?
    public let source: String?
    public let withAcceptance: Bool

    public init(id: String, label: String, consequence: String? = nil, tone: String, destructive: Bool, swipeAllowed: Bool, blockCode: String? = nil, reason: String? = nil, requiresAuth: String, opensPrompt: String, actKind: String, endpoint: String? = nil, taskId: String? = nil, runId: Int? = nil, decisionId: Int? = nil, optionId: String? = nil, holdId: Int? = nil, incidentId: Int? = nil, roadmapItemId: String? = nil, roadmapVersion: Int? = nil, targetColumnId: String? = nil, digest: String? = nil, batch: String? = nil, source: String? = nil, withAcceptance: Bool) {
        self.id = id
        self.label = label
        self.consequence = consequence
        self.tone = tone
        self.destructive = destructive
        self.swipeAllowed = swipeAllowed
        self.blockCode = blockCode
        self.reason = reason
        self.requiresAuth = requiresAuth
        self.opensPrompt = opensPrompt
        self.actKind = actKind
        self.endpoint = endpoint
        self.taskId = taskId
        self.runId = runId
        self.decisionId = decisionId
        self.optionId = optionId
        self.holdId = holdId
        self.incidentId = incidentId
        self.roadmapItemId = roadmapItemId
        self.roadmapVersion = roadmapVersion
        self.targetColumnId = targetColumnId
        self.digest = digest
        self.batch = batch
        self.source = source
        self.withAcceptance = withAcceptance
    }
}

public struct DecideAgentQuote: Codable, Equatable, Sendable {
    public let attribution: String
    public let text: String
    public let count: Int?

    public init(attribution: String, text: String, count: Int? = nil) {
        self.attribution = attribution
        self.text = text
        self.count = count
    }
}

public struct DecideCard: Codable, Equatable, Sendable {
    public let evidence: ResultEvidenceSummary?
    public let id: String
    public let kind: String
    public let source: String
    public let title: String
    public let summary: String?
    public let project: String?
    public let repo: String?
    public let age: String
    public let at: String?
    public let href: String
    public let chip: String
    public let chipTone: String
    public let facts: [String]
    public let caveats: [String]
    public let swipeAllowed: Bool
    public let blockCode: String?
    public let reason: String?
    public let requiresAuth: String
    public let mainChoice: DecideChoice?
    public let otherChoices: [DecideChoice]
    public let upChoice: DecideChoice?
    public let taskId: String?
    public let roadmapItemId: String?
    public let roadmapBoardId: String?
    public let roadmapVersion: Int?
    public let isPaid: Bool
    public let hasSecurityFinding: Bool
    public let alreadyAnswered: Bool
    public let hasUnansweredRequiredQuestion: Bool
    public let agentQuote: DecideAgentQuote?
    public let seen: Bool?
    public let quoted: [String]?
    public let rootId: String?
    public let familyStamp: String?
    public let provider: String?
    public let risk: String?
    public let size: String?
    public let terms: String?
    public let passkeyFor: String?
    public let request: TurboRequest?

    public init(evidence: ResultEvidenceSummary? = nil, id: String, kind: String, source: String, title: String, summary: String? = nil, project: String? = nil, repo: String? = nil, age: String, at: String? = nil, href: String, chip: String, chipTone: String, facts: [String] = [], caveats: [String] = [], swipeAllowed: Bool, blockCode: String? = nil, reason: String? = nil, requiresAuth: String, mainChoice: DecideChoice? = nil, otherChoices: [DecideChoice] = [], upChoice: DecideChoice? = nil, taskId: String? = nil, roadmapItemId: String? = nil, roadmapBoardId: String? = nil, roadmapVersion: Int? = nil, isPaid: Bool, hasSecurityFinding: Bool, alreadyAnswered: Bool, hasUnansweredRequiredQuestion: Bool, agentQuote: DecideAgentQuote? = nil, seen: Bool? = nil, quoted: [String]? = nil, rootId: String? = nil, familyStamp: String? = nil, provider: String? = nil, risk: String? = nil, size: String? = nil, terms: String? = nil, passkeyFor: String? = nil, request: TurboRequest? = nil) {
        self.evidence = evidence
        self.id = id
        self.kind = kind
        self.source = source
        self.title = title
        self.summary = summary
        self.project = project
        self.repo = repo
        self.age = age
        self.at = at
        self.href = href
        self.chip = chip
        self.chipTone = chipTone
        self.facts = facts
        self.caveats = caveats
        self.swipeAllowed = swipeAllowed
        self.blockCode = blockCode
        self.reason = reason
        self.requiresAuth = requiresAuth
        self.mainChoice = mainChoice
        self.otherChoices = otherChoices
        self.upChoice = upChoice
        self.taskId = taskId
        self.roadmapItemId = roadmapItemId
        self.roadmapBoardId = roadmapBoardId
        self.roadmapVersion = roadmapVersion
        self.isPaid = isPaid
        self.hasSecurityFinding = hasSecurityFinding
        self.alreadyAnswered = alreadyAnswered
        self.hasUnansweredRequiredQuestion = hasUnansweredRequiredQuestion
        self.agentQuote = agentQuote
        self.seen = seen
        self.quoted = quoted
        self.rootId = rootId
        self.familyStamp = familyStamp
        self.provider = provider
        self.risk = risk
        self.size = size
        self.terms = terms
        self.passkeyFor = passkeyFor
        self.request = request
    }
}

public struct RoadmapReorderProposalResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let ok: Bool
    public let applied: Bool
    public let itemId: String
    public let itemVersion: Int
    public let diff: RoadmapQueueDiff
    public let rationale: String
    public let card: DecideCard

    public init(version: Int = 1, ok: Bool, applied: Bool, itemId: String, itemVersion: Int, diff: RoadmapQueueDiff, rationale: String, card: DecideCard) {
        self.version = version
        self.ok = ok
        self.applied = applied
        self.itemId = itemId
        self.itemVersion = itemVersion
        self.diff = diff
        self.rationale = rationale
        self.card = card
    }
}

public struct RoadmapBatchResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let ok: Bool
    public let applied: Bool
    public let boardId: String
    public let releaseBranch: String?
    public let itemIds: [String]
    public let unapprovedIds: [String]
    public let rationale: String
    public let card: DecideCard

    public init(version: Int = 1, ok: Bool, applied: Bool, boardId: String, releaseBranch: String? = nil, itemIds: [String] = [], unapprovedIds: [String] = [], rationale: String, card: DecideCard) {
        self.version = version
        self.ok = ok
        self.applied = applied
        self.boardId = boardId
        self.releaseBranch = releaseBranch
        self.itemIds = itemIds
        self.unapprovedIds = unapprovedIds
        self.rationale = rationale
        self.card = card
    }
}

public struct RoadmapColumnPageResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let boardId: String
    public let columnId: String
    public let items: [RoadmapCard]
    public let totalCount: Int
    public let hasMore: Bool
    public let nextCursor: String?
    public let reset: Bool?

    public init(version: Int = 1, boardId: String, columnId: String, items: [RoadmapCard] = [], totalCount: Int, hasMore: Bool, nextCursor: String? = nil, reset: Bool? = nil) {
        self.version = version
        self.boardId = boardId
        self.columnId = columnId
        self.items = items
        self.totalCount = totalCount
        self.hasMore = hasMore
        self.nextCursor = nextCursor
        self.reset = reset
    }
}

public enum RoadmapMarkdownInline: Codable, Equatable, Sendable {
    case text(text: String)
    case bold(text: String)
    case code(text: String)
    case link(label: String, url: String)
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, text, label, url }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "text":
            self = .text(text: try c.decode(String.self, forKey: .text))
        case "bold":
            self = .bold(text: try c.decode(String.self, forKey: .text))
        case "code":
            self = .code(text: try c.decode(String.self, forKey: .text))
        case "link":
            self = .link(label: try c.decode(String.self, forKey: .label), url: try c.decode(String.self, forKey: .url))
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text):
            try c.encode("text", forKey: .kind)
            try c.encode(text, forKey: .text)
        case .bold(let text):
            try c.encode("bold", forKey: .kind)
            try c.encode(text, forKey: .text)
        case .code(let text):
            try c.encode("code", forKey: .kind)
            try c.encode(text, forKey: .text)
        case .link(let label, let url):
            try c.encode("link", forKey: .kind)
            try c.encode(label, forKey: .label)
            try c.encode(url, forKey: .url)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct RoadmapMarkdownListItem: Codable, Equatable, Sendable {
    public let value: Int?
    public let pieces: [RoadmapMarkdownInline]

    public init(value: Int? = nil, pieces: [RoadmapMarkdownInline] = []) {
        self.value = value
        self.pieces = pieces
    }
}

public enum RoadmapMarkdownBlock: Codable, Equatable, Sendable {
    case paragraph(lines: [[RoadmapMarkdownInline]])
    case list(ordered: Bool, items: [RoadmapMarkdownListItem])
    case code(lang: String, code: String)
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, lines, ordered, items, lang, code }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "paragraph":
            self = .paragraph(lines: try c.decode([[RoadmapMarkdownInline]].self, forKey: .lines))
        case "list":
            self = .list(ordered: try c.decode(Bool.self, forKey: .ordered), items: try c.decode([RoadmapMarkdownListItem].self, forKey: .items))
        case "code":
            self = .code(lang: try c.decode(String.self, forKey: .lang), code: try c.decode(String.self, forKey: .code))
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .paragraph(let lines):
            try c.encode("paragraph", forKey: .kind)
            try c.encode(lines, forKey: .lines)
        case .list(let ordered, let items):
            try c.encode("list", forKey: .kind)
            try c.encode(ordered, forKey: .ordered)
            try c.encode(items, forKey: .items)
        case .code(let lang, let code):
            try c.encode("code", forKey: .kind)
            try c.encode(lang, forKey: .lang)
            try c.encode(code, forKey: .code)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct RoadmapLink: Codable, Equatable, Sendable {
    public let label: String
    public let url: String

    public init(label: String, url: String) {
        self.label = label
        self.url = url
    }
}

public struct RoadmapItem: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let version: Int
    public let boardId: String
    public let columnId: String
    public let parentItemId: String?
    public let parentTitle: String?
    public let repo: String?
    public let projectName: String?
    public let schemaId: String
    public let title: String
    public let priority: Int
    public let assignee: String?
    public let dueAt: String?
    public let labels: [RoadmapLabel]
    public let extraLabelsCount: Int
    public let linkedTasks: [RoadmapLinkedTask]
    public let extraTasksCount: Int
    public let needsYou: Bool
    public let subItemsTotal: Int
    public let subItemsDone: Int
    public let blockedByCount: Int
    public let commentsCount: Int
    public let createdVia: String
    public let contentProvenance: String
    public let actor: RoadmapActor
    public let position: Double
    public let queue: RoadmapQueueMeta?
    public let createdAt: String
    public let updatedAt: String
    public let completedAt: String?
    public let archivedAt: String?
    public let body: String
    public let bodyBlocks: [RoadmapMarkdownBlock]
    public let links: [RoadmapLink]
    public let allLabels: [RoadmapLabel]
    public let allLinkedTasks: [RoadmapLinkedTask]
    public let fields: [String: String]
    public let retiredFieldValues: [String: String]?
    public let sourceRef: String?
    public let archiveReason: String?
    public let archivedBy: String?

    public init(id: String, version: Int = 1, boardId: String, columnId: String, parentItemId: String? = nil, parentTitle: String? = nil, repo: String? = nil, projectName: String? = nil, schemaId: String, title: String, priority: Int, assignee: String? = nil, dueAt: String? = nil, labels: [RoadmapLabel] = [], extraLabelsCount: Int, linkedTasks: [RoadmapLinkedTask] = [], extraTasksCount: Int, needsYou: Bool, subItemsTotal: Int, subItemsDone: Int, blockedByCount: Int, commentsCount: Int, createdVia: String, contentProvenance: String, actor: RoadmapActor, position: Double, queue: RoadmapQueueMeta? = nil, createdAt: String, updatedAt: String, completedAt: String? = nil, archivedAt: String? = nil, body: String, bodyBlocks: [RoadmapMarkdownBlock] = [], links: [RoadmapLink] = [], allLabels: [RoadmapLabel] = [], allLinkedTasks: [RoadmapLinkedTask] = [], fields: [String: String] = [:], retiredFieldValues: [String: String]? = nil, sourceRef: String? = nil, archiveReason: String? = nil, archivedBy: String? = nil) {
        self.id = id
        self.version = version
        self.boardId = boardId
        self.columnId = columnId
        self.parentItemId = parentItemId
        self.parentTitle = parentTitle
        self.repo = repo
        self.projectName = projectName
        self.schemaId = schemaId
        self.title = title
        self.priority = priority
        self.assignee = assignee
        self.dueAt = dueAt
        self.labels = labels
        self.extraLabelsCount = extraLabelsCount
        self.linkedTasks = linkedTasks
        self.extraTasksCount = extraTasksCount
        self.needsYou = needsYou
        self.subItemsTotal = subItemsTotal
        self.subItemsDone = subItemsDone
        self.blockedByCount = blockedByCount
        self.commentsCount = commentsCount
        self.createdVia = createdVia
        self.contentProvenance = contentProvenance
        self.actor = actor
        self.position = position
        self.queue = queue
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.completedAt = completedAt
        self.archivedAt = archivedAt
        self.body = body
        self.bodyBlocks = bodyBlocks
        self.links = links
        self.allLabels = allLabels
        self.allLinkedTasks = allLinkedTasks
        self.fields = fields
        self.retiredFieldValues = retiredFieldValues
        self.sourceRef = sourceRef
        self.archiveReason = archiveReason
        self.archivedBy = archivedBy
    }
}

public struct RoadmapColumnSummary: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let role: String
    public let wipLimit: Int?
    public let position: Double

    public init(id: String, name: String, role: String, wipLimit: Int? = nil, position: Double) {
        self.id = id
        self.name = name
        self.role = role
        self.wipLimit = wipLimit
        self.position = position
    }
}

public struct RoadmapDep: Codable, Equatable, Sendable {
    public let itemId: String
    public let title: String
    public let columnId: String
    public let kind: String
    public let direction: String

    public init(itemId: String, title: String, columnId: String, kind: String, direction: String) {
        self.itemId = itemId
        self.title = title
        self.columnId = columnId
        self.kind = kind
        self.direction = direction
    }
}

public struct RoadmapComment: Codable, Equatable, Sendable, Identifiable {
    public let id: Int
    public let body: String
    public let blocks: [RoadmapMarkdownBlock]
    public let actor: RoadmapActor
    public let contentProvenance: String
    public let createdAt: String

    public init(id: Int, body: String, blocks: [RoadmapMarkdownBlock] = [], actor: RoadmapActor, contentProvenance: String, createdAt: String) {
        self.id = id
        self.body = body
        self.blocks = blocks
        self.actor = actor
        self.contentProvenance = contentProvenance
        self.createdAt = createdAt
    }
}

public struct RoadmapEvent: Codable, Equatable, Sendable {
    public let seq: Int
    public let boardId: String
    public let itemId: String?
    public let repo: String?
    public let kind: String
    public let actor: RoadmapActor
    public let detail: [String: String]
    public let createdAt: String

    public init(seq: Int, boardId: String, itemId: String? = nil, repo: String? = nil, kind: String, actor: RoadmapActor, detail: [String: String] = [:], createdAt: String) {
        self.seq = seq
        self.boardId = boardId
        self.itemId = itemId
        self.repo = repo
        self.kind = kind
        self.actor = actor
        self.detail = detail
        self.createdAt = createdAt
    }
}

public struct RoadmapItemDetailResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let item: RoadmapItem
    public let columns: [RoadmapColumnSummary]
    public let subItems: [RoadmapCard]
    public let deps: [RoadmapDep]
    public let comments: [RoadmapComment]
    public let activity: [RoadmapEvent]
    public let projects: [RoadmapProjectOption]
    public let canEdit: Bool
    public let canPromote: Bool

    public init(version: Int = 1, item: RoadmapItem, columns: [RoadmapColumnSummary] = [], subItems: [RoadmapCard] = [], deps: [RoadmapDep] = [], comments: [RoadmapComment] = [], activity: [RoadmapEvent] = [], projects: [RoadmapProjectOption] = [], canEdit: Bool, canPromote: Bool) {
        self.version = version
        self.item = item
        self.columns = columns
        self.subItems = subItems
        self.deps = deps
        self.comments = comments
        self.activity = activity
        self.projects = projects
        self.canEdit = canEdit
        self.canPromote = canPromote
    }
}

public struct RoadmapEventsResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let boardId: String
    public let events: [RoadmapEvent]
    public let latestSeq: Int

    public init(version: Int = 1, boardId: String, events: [RoadmapEvent] = [], latestSeq: Int) {
        self.version = version
        self.boardId = boardId
        self.events = events
        self.latestSeq = latestSeq
    }
}

public struct RoadmapSchemaField: Codable, Equatable, Sendable {
    public let name: String
    public let kind: String
    public let required: Bool
    public let values: [String]?

    public init(name: String, kind: String, required: Bool, values: [String]? = nil) {
        self.name = name
        self.kind = kind
        self.required = required
        self.values = values
    }
}

public struct RoadmapSchemaDef: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let fields: [RoadmapSchemaField]

    public init(id: String, title: String, fields: [RoadmapSchemaField] = []) {
        self.id = id
        self.title = title
        self.fields = fields
    }
}

public struct RoadmapLimits: Codable, Equatable, Sendable {
    public let title: Int
    public let body: Int
    public let comment: Int
    public let maxLabelsPerItem: Int
    public let maxDepsPerItem: Int
    public let maxLinksPerItem: Int
    public let maxBulkItems: Int

    public init(title: Int, body: Int, comment: Int, maxLabelsPerItem: Int, maxDepsPerItem: Int, maxLinksPerItem: Int, maxBulkItems: Int) {
        self.title = title
        self.body = body
        self.comment = comment
        self.maxLabelsPerItem = maxLabelsPerItem
        self.maxDepsPerItem = maxDepsPerItem
        self.maxLinksPerItem = maxLinksPerItem
        self.maxBulkItems = maxBulkItems
    }
}

public struct RoadmapSchemaResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let board: RoadmapBoardSummary
    public let columns: [RoadmapColumnSummary]
    public let allowedRepos: [RoadmapProjectOption]
    public let schemas: [RoadmapSchemaDef]
    public let labelConvention: String
    public let limits: RoadmapLimits

    public init(version: Int = 1, board: RoadmapBoardSummary, columns: [RoadmapColumnSummary] = [], allowedRepos: [RoadmapProjectOption] = [], schemas: [RoadmapSchemaDef] = [], labelConvention: String, limits: RoadmapLimits) {
        self.version = version
        self.board = board
        self.columns = columns
        self.allowedRepos = allowedRepos
        self.schemas = schemas
        self.labelConvention = labelConvention
        self.limits = limits
    }
}

public struct RoadmapMutatedResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let ok: Bool
    public let error: String?
    public let message: String?
    public let itemId: String?
    public let itemVersion: Int?
    public let seq: Int?
    public let affected: Int
    public let replayed: Bool

    public init(version: Int = 1, ok: Bool, error: String? = nil, message: String? = nil, itemId: String? = nil, itemVersion: Int? = nil, seq: Int? = nil, affected: Int, replayed: Bool) {
        self.version = version
        self.ok = ok
        self.error = error
        self.message = message
        self.itemId = itemId
        self.itemVersion = itemVersion
        self.seq = seq
        self.affected = affected
        self.replayed = replayed
    }
}

public struct RoadmapPromoteAcceptance: Codable, Equatable, Sendable {
    public let id: String
    public let statement: String
    public let how: String?
    public let evidence: [String]

    public init(id: String, statement: String, how: String? = nil, evidence: [String] = []) {
        self.id = id
        self.statement = statement
        self.how = how
        self.evidence = evidence
    }
}

public struct RoadmapPromotePreviewResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let itemId: String
    public let itemVersion: Int
    public let boardId: String
    public let proposalDigest: String
    public let repo: String?
    public let title: String
    public let goal: String
    public let outOfScope: String?
    public let touches: [String]
    public let acceptance: [RoadmapPromoteAcceptance]
    public let contentProvenance: String
    public let createdVia: String
    public let quarantined: Bool
    public let planning: String
    public let deliverable: String
    public let checks: String?
    public let existingTaskIds: [String]
    public let requiresAdditionalAck: Bool
    public let allowAdditionalTask: Bool
    public let projects: [RoadmapProjectOption]

    public init(version: Int = 1, itemId: String, itemVersion: Int, boardId: String, proposalDigest: String, repo: String? = nil, title: String, goal: String, outOfScope: String? = nil, touches: [String] = [], acceptance: [RoadmapPromoteAcceptance] = [], contentProvenance: String, createdVia: String, quarantined: Bool, planning: String, deliverable: String, checks: String? = nil, existingTaskIds: [String] = [], requiresAdditionalAck: Bool, allowAdditionalTask: Bool, projects: [RoadmapProjectOption] = []) {
        self.version = version
        self.itemId = itemId
        self.itemVersion = itemVersion
        self.boardId = boardId
        self.proposalDigest = proposalDigest
        self.repo = repo
        self.title = title
        self.goal = goal
        self.outOfScope = outOfScope
        self.touches = touches
        self.acceptance = acceptance
        self.contentProvenance = contentProvenance
        self.createdVia = createdVia
        self.quarantined = quarantined
        self.planning = planning
        self.deliverable = deliverable
        self.checks = checks
        self.existingTaskIds = existingTaskIds
        self.requiresAdditionalAck = requiresAdditionalAck
        self.allowAdditionalTask = allowAdditionalTask
        self.projects = projects
    }
}

public struct RoadmapPromotedResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let ok: Bool
    public let error: String?
    public let message: String?
    public let itemId: String
    public let taskId: String?
    public let taskHref: String?
    public let replayed: Bool

    public init(version: Int = 1, ok: Bool, error: String? = nil, message: String? = nil, itemId: String, taskId: String? = nil, taskHref: String? = nil, replayed: Bool) {
        self.version = version
        self.ok = ok
        self.error = error
        self.message = message
        self.itemId = itemId
        self.taskId = taskId
        self.taskHref = taskHref
        self.replayed = replayed
    }
}

public struct RoadmapDisplayOptions: Codable, Equatable, Sendable {
    public let layout: String
    public let grouping: String
    public let groupLabelKey: String
    public let subGrouping: String
    public let ordering: String
    public let orderCompletedByRecency: Bool
    public let showCompleted: String
    public let showSubItems: Bool
    public let showEmptyGroups: Bool
    public let properties: [String]

    public init(layout: String, grouping: String, groupLabelKey: String, subGrouping: String, ordering: String, orderCompletedByRecency: Bool, showCompleted: String, showSubItems: Bool, showEmptyGroups: Bool, properties: [String] = []) {
        self.layout = layout
        self.grouping = grouping
        self.groupLabelKey = groupLabelKey
        self.subGrouping = subGrouping
        self.ordering = ordering
        self.orderCompletedByRecency = orderCompletedByRecency
        self.showCompleted = showCompleted
        self.showSubItems = showSubItems
        self.showEmptyGroups = showEmptyGroups
        self.properties = properties
    }
}

public struct RoadmapFilterSpec: Codable, Equatable, Sendable {
    public let q: String?
    public let columns: [String]?
    public let priorities: [Int]?
    public let labels: [String]?
    public let provenances: [String]?
    public let actor: String?
    public let createdVia: [String]?
    public let blocked: String?
    public let hasSubItems: Bool?
    public let due: String?
    public let repo: String?
    public let hasLinks: String?
    public let schemas: [String]?
    public let includeArchived: Bool?

    public init(q: String? = nil, columns: [String]? = nil, priorities: [Int]? = nil, labels: [String]? = nil, provenances: [String]? = nil, actor: String? = nil, createdVia: [String]? = nil, blocked: String? = nil, hasSubItems: Bool? = nil, due: String? = nil, repo: String? = nil, hasLinks: String? = nil, schemas: [String]? = nil, includeArchived: Bool? = nil) {
        self.q = q
        self.columns = columns
        self.priorities = priorities
        self.labels = labels
        self.provenances = provenances
        self.actor = actor
        self.createdVia = createdVia
        self.blocked = blocked
        self.hasSubItems = hasSubItems
        self.due = due
        self.repo = repo
        self.hasLinks = hasLinks
        self.schemas = schemas
        self.includeArchived = includeArchived
    }
}

public struct RoadmapSavedViewSpec: Codable, Equatable, Sendable {
    public let display: RoadmapDisplayOptions
    public let filter: RoadmapFilterSpec

    public init(display: RoadmapDisplayOptions, filter: RoadmapFilterSpec) {
        self.display = display
        self.filter = filter
    }
}

public struct RoadmapSavedView: Codable, Equatable, Sendable {
    public let id: String
    public let boardId: String
    public let name: String
    public let owner: String?
    public let shared: Bool
    public let isDefault: Bool
    public let spec: RoadmapSavedViewSpec
    public let updatedAt: String

    public init(id: String, boardId: String, name: String, owner: String? = nil, shared: Bool, isDefault: Bool, spec: RoadmapSavedViewSpec, updatedAt: String) {
        self.id = id
        self.boardId = boardId
        self.name = name
        self.owner = owner
        self.shared = shared
        self.isDefault = isDefault
        self.spec = spec
        self.updatedAt = updatedAt
    }
}

public struct RoadmapBoardOption: Codable, Equatable, Sendable {
    public let id: String
    public let repo: String?
    public let name: String
    public let itemCount: Int

    public init(id: String, repo: String? = nil, name: String, itemCount: Int) {
        self.id = id
        self.repo = repo
        self.name = name
        self.itemCount = itemCount
    }
}

public struct RoadmapIngestNotice: Codable, Equatable, Sendable {
    public let cappedCount: Int
    public let failedCount: Int
    public let latestNote: String?

    public init(cappedCount: Int, failedCount: Int, latestNote: String? = nil) {
        self.cappedCount = cappedCount
        self.failedCount = failedCount
        self.latestNote = latestNote
    }
}

public struct RoadmapViewsResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let boardId: String
    public let views: [RoadmapSavedView]
    public let defaultDisplay: RoadmapDisplayOptions?
    public let boards: [RoadmapBoardOption]
    public let schemas: [RoadmapSchemaDef]
    public let ingestNotice: RoadmapIngestNotice?

    public init(version: Int = 1, boardId: String, views: [RoadmapSavedView] = [], defaultDisplay: RoadmapDisplayOptions? = nil, boards: [RoadmapBoardOption] = [], schemas: [RoadmapSchemaDef] = [], ingestNotice: RoadmapIngestNotice? = nil) {
        self.version = version
        self.boardId = boardId
        self.views = views
        self.defaultDisplay = defaultDisplay
        self.boards = boards
        self.schemas = schemas
        self.ingestNotice = ingestNotice
    }
}

public struct RoadmapFilterPreviewResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let prompt: String
    public let explanation: String
    public let filter: RoadmapFilterSpec
    public let matchCount: Int
    public let unrecognized: [String]

    public init(version: Int = 1, prompt: String, explanation: String, filter: RoadmapFilterSpec, matchCount: Int, unrecognized: [String] = []) {
        self.version = version
        self.prompt = prompt
        self.explanation = explanation
        self.filter = filter
        self.matchCount = matchCount
        self.unrecognized = unrecognized
    }
}

public struct RoadmapImportPreviewItem: Codable, Equatable, Sendable {
    public let index: Int
    public let title: String
    public let body: String
    public let columnId: String
    public let columnName: String
    public let priority: Int
    public let labels: [RoadmapLabel]
    public let schemaId: String
    public let valid: Bool
    public let problem: String?

    public init(index: Int, title: String, body: String, columnId: String, columnName: String, priority: Int, labels: [RoadmapLabel] = [], schemaId: String, valid: Bool, problem: String? = nil) {
        self.index = index
        self.title = title
        self.body = body
        self.columnId = columnId
        self.columnName = columnName
        self.priority = priority
        self.labels = labels
        self.schemaId = schemaId
        self.valid = valid
        self.problem = problem
    }
}

public struct RoadmapImportPreviewResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let boardId: String
    public let repo: String?
    public let applied: Bool
    public let items: [RoadmapImportPreviewItem]
    public let validCount: Int
    public let invalidCount: Int
    public let createdIds: [String]
    public let warnings: [String]

    public init(version: Int = 1, boardId: String, repo: String? = nil, applied: Bool, items: [RoadmapImportPreviewItem] = [], validCount: Int, invalidCount: Int, createdIds: [String] = [], warnings: [String] = []) {
        self.version = version
        self.boardId = boardId
        self.repo = repo
        self.applied = applied
        self.items = items
        self.validCount = validCount
        self.invalidCount = invalidCount
        self.createdIds = createdIds
        self.warnings = warnings
    }
}

public struct RoadmapSplitBoardResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let ok: Bool
    public let error: String?
    public let message: String?
    public let boardId: String?
    public let repo: String?
    public let name: String?
    public let movedItems: Int
    public let alreadyExisted: Bool

    public init(version: Int = 1, ok: Bool, error: String? = nil, message: String? = nil, boardId: String? = nil, repo: String? = nil, name: String? = nil, movedItems: Int, alreadyExisted: Bool) {
        self.version = version
        self.ok = ok
        self.error = error
        self.message = message
        self.boardId = boardId
        self.repo = repo
        self.name = name
        self.movedItems = movedItems
        self.alreadyExisted = alreadyExisted
    }
}

public struct DecideDeckResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let generatedAt: String
    public let project: String?
    public let projectName: String
    public let totalCount: Int
    public let needsYouCount: Int
    public let roadmapInboxCount: Int
    public let canAct: Bool
    public let undoWindowMs: Int
    public let room: String
    public let hasMore: Bool?
    public let nextCursor: String?
    public let cards: [DecideCard]

    public init(version: Int = 1, generatedAt: String, project: String? = nil, projectName: String, totalCount: Int, needsYouCount: Int, roadmapInboxCount: Int, canAct: Bool, undoWindowMs: Int, room: String, hasMore: Bool? = nil, nextCursor: String? = nil, cards: [DecideCard] = []) {
        self.version = version
        self.generatedAt = generatedAt
        self.project = project
        self.projectName = projectName
        self.totalCount = totalCount
        self.needsYouCount = needsYouCount
        self.roadmapInboxCount = roadmapInboxCount
        self.canAct = canAct
        self.undoWindowMs = undoWindowMs
        self.room = room
        self.hasMore = hasMore
        self.nextCursor = nextCursor
        self.cards = cards
    }
}

public struct TrayAnswer: Codable, Equatable, Sendable {
    public let option: Int?
    public let text: String?

    public init(option: Int? = nil, text: String? = nil) {
        self.option = option
        self.text = text
    }
}

public struct TrayDraft: Codable, Equatable, Sendable {
    public let payload: TrayAnswer
    public let updatedAt: String
    public let expiresAt: String

    public init(payload: TrayAnswer, updatedAt: String, expiresAt: String) {
        self.payload = payload
        self.updatedAt = updatedAt
        self.expiresAt = expiresAt
    }
}

public struct TrayItem: Codable, Equatable, Sendable {
    public let id: String
    public let authority: String
    public let title: String
    public let line: String?
    public let project: String?
    public let at: String?
    public let href: String
    public let route: String?
    public let options: [String]
    public let saveable: Bool
    public let threadKey: String?
    public let lead: String?
    public let card: DecideCard?
    public let draft: TrayDraft?

    public init(id: String, authority: String, title: String, line: String? = nil, project: String? = nil, at: String? = nil, href: String, route: String? = nil, options: [String] = [], saveable: Bool, threadKey: String? = nil, lead: String? = nil, card: DecideCard? = nil, draft: TrayDraft? = nil) {
        self.id = id
        self.authority = authority
        self.title = title
        self.line = line
        self.project = project
        self.at = at
        self.href = href
        self.route = route
        self.options = options
        self.saveable = saveable
        self.threadKey = threadKey
        self.lead = lead
        self.card = card
        self.draft = draft
    }
}

public struct TrayCounts: Codable, Equatable, Sendable {
    public let needsYou: Int
    public let chat: Int
    public let approvals: Int
    public let questions: Int
    public let total: Int

    public init(needsYou: Int, chat: Int, approvals: Int, questions: Int, total: Int) {
        self.needsYou = needsYou
        self.chat = chat
        self.approvals = approvals
        self.questions = questions
        self.total = total
    }
}

public struct ChatTrayResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let generatedAt: String
    public let project: String?
    public let threadKey: String?
    public let items: [TrayItem]
    public let counts: TrayCounts
    public let staleDrafts: [String]

    public init(version: Int = 1, generatedAt: String, project: String? = nil, threadKey: String? = nil, items: [TrayItem] = [], counts: TrayCounts, staleDrafts: [String] = []) {
        self.version = version
        self.generatedAt = generatedAt
        self.project = project
        self.threadKey = threadKey
        self.items = items
        self.counts = counts
        self.staleDrafts = staleDrafts
    }
}

public enum ThreadSender: Codable, Equatable, Sendable {
    case person(name: String)
    case lead(leadId: String?, name: String)
    case agent(provider: String, model: String?)
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, name, leadId, provider, model }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "person":
            self = .person(name: try c.decode(String.self, forKey: .name))
        case "lead":
            self = .lead(leadId: try c.decodeIfPresent(String.self, forKey: .leadId), name: try c.decode(String.self, forKey: .name))
        case "agent":
            self = .agent(provider: try c.decode(String.self, forKey: .provider), model: try c.decodeIfPresent(String.self, forKey: .model))
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .person(let name):
            try c.encode("person", forKey: .kind)
            try c.encode(name, forKey: .name)
        case .lead(let leadId, let name):
            try c.encode("lead", forKey: .kind)
            try c.encodeIfPresent(leadId, forKey: .leadId)
            try c.encode(name, forKey: .name)
        case .agent(let provider, let model):
            try c.encode("agent", forKey: .kind)
            try c.encode(provider, forKey: .provider)
            try c.encodeIfPresent(model, forKey: .model)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public enum ThreadBlock: Codable, Equatable, Sendable {
    case paragraph(lines: [[RoadmapMarkdownInline]])
    case list(ordered: Bool, items: [RoadmapMarkdownListItem])
    case code(lang: String, code: String)
    case steer(path: String, line: String, removed: Bool, run: String, code: String, comment: String)
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, lines, ordered, items, lang, code, path, line, removed, run, comment }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "paragraph":
            self = .paragraph(lines: try c.decode([[RoadmapMarkdownInline]].self, forKey: .lines))
        case "list":
            self = .list(ordered: try c.decode(Bool.self, forKey: .ordered), items: try c.decode([RoadmapMarkdownListItem].self, forKey: .items))
        case "code":
            self = .code(lang: try c.decode(String.self, forKey: .lang), code: try c.decode(String.self, forKey: .code))
        case "steer":
            self = .steer(path: try c.decode(String.self, forKey: .path), line: try c.decode(String.self, forKey: .line), removed: try c.decode(Bool.self, forKey: .removed), run: try c.decode(String.self, forKey: .run), code: try c.decode(String.self, forKey: .code), comment: try c.decode(String.self, forKey: .comment))
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .paragraph(let lines):
            try c.encode("paragraph", forKey: .kind)
            try c.encode(lines, forKey: .lines)
        case .list(let ordered, let items):
            try c.encode("list", forKey: .kind)
            try c.encode(ordered, forKey: .ordered)
            try c.encode(items, forKey: .items)
        case .code(let lang, let code):
            try c.encode("code", forKey: .kind)
            try c.encode(lang, forKey: .lang)
            try c.encode(code, forKey: .code)
        case .steer(let path, let line, let removed, let run, let code, let comment):
            try c.encode("steer", forKey: .kind)
            try c.encode(path, forKey: .path)
            try c.encode(line, forKey: .line)
            try c.encode(removed, forKey: .removed)
            try c.encode(run, forKey: .run)
            try c.encode(code, forKey: .code)
            try c.encode(comment, forKey: .comment)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct ThreadAttachment: Codable, Equatable, Sendable {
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

public enum ThreadItem: Codable, Equatable, Sendable {
    case message(key: String, sender: ThreadSender, text: String, at: String, origin: String, pending: Bool? = nil, pageRefs: [LeadPageRef]? = nil, blocks: [ThreadBlock], cards: [LeadChatCard], attachments: [ThreadAttachment])
    case aside(key: String, sender: ThreadSender, text: String, at: String, replyTo: String?)
    case pin(key: String, pinKind: String, sender: ThreadSender, text: String, at: String, editedAt: String, revision: Int)
    case decision(key: String, anchorId: Int, decisionKind: String, refId: String, underMessageKey: String?, question: String, options: [String], state: String, answeredBy: String?, at: String, href: String?)
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, key, sender, text, at, origin, pending, pageRefs, blocks, cards, attachments, replyTo, pinKind, editedAt, revision, anchorId, decisionKind, refId, underMessageKey, question, options, state, answeredBy, href }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "message":
            self = .message(key: try c.decode(String.self, forKey: .key), sender: try c.decode(ThreadSender.self, forKey: .sender), text: try c.decode(String.self, forKey: .text), at: try c.decode(String.self, forKey: .at), origin: try c.decode(String.self, forKey: .origin), pending: try c.decodeIfPresent(Bool.self, forKey: .pending), pageRefs: try c.decodeIfPresent([LeadPageRef].self, forKey: .pageRefs), blocks: try c.decode([ThreadBlock].self, forKey: .blocks), cards: try c.decode([LeadChatCard].self, forKey: .cards), attachments: try c.decode([ThreadAttachment].self, forKey: .attachments))
        case "aside":
            self = .aside(key: try c.decode(String.self, forKey: .key), sender: try c.decode(ThreadSender.self, forKey: .sender), text: try c.decode(String.self, forKey: .text), at: try c.decode(String.self, forKey: .at), replyTo: try c.decodeIfPresent(String.self, forKey: .replyTo))
        case "pin":
            self = .pin(key: try c.decode(String.self, forKey: .key), pinKind: try c.decode(String.self, forKey: .pinKind), sender: try c.decode(ThreadSender.self, forKey: .sender), text: try c.decode(String.self, forKey: .text), at: try c.decode(String.self, forKey: .at), editedAt: try c.decode(String.self, forKey: .editedAt), revision: try c.decode(Int.self, forKey: .revision))
        case "decision":
            self = .decision(key: try c.decode(String.self, forKey: .key), anchorId: try c.decode(Int.self, forKey: .anchorId), decisionKind: try c.decode(String.self, forKey: .decisionKind), refId: try c.decode(String.self, forKey: .refId), underMessageKey: try c.decodeIfPresent(String.self, forKey: .underMessageKey), question: try c.decode(String.self, forKey: .question), options: try c.decode([String].self, forKey: .options), state: try c.decode(String.self, forKey: .state), answeredBy: try c.decodeIfPresent(String.self, forKey: .answeredBy), at: try c.decode(String.self, forKey: .at), href: try c.decodeIfPresent(String.self, forKey: .href))
        default: self = .other(kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .message(let key, let sender, let text, let at, let origin, let pending, let pageRefs, let blocks, let cards, let attachments):
            try c.encode("message", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(sender, forKey: .sender)
            try c.encode(text, forKey: .text)
            try c.encode(at, forKey: .at)
            try c.encode(origin, forKey: .origin)
            try c.encodeIfPresent(pending, forKey: .pending)
            try c.encodeIfPresent(pageRefs, forKey: .pageRefs)
            try c.encode(blocks, forKey: .blocks)
            try c.encode(cards, forKey: .cards)
            try c.encode(attachments, forKey: .attachments)
        case .aside(let key, let sender, let text, let at, let replyTo):
            try c.encode("aside", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(sender, forKey: .sender)
            try c.encode(text, forKey: .text)
            try c.encode(at, forKey: .at)
            try c.encodeIfPresent(replyTo, forKey: .replyTo)
        case .pin(let key, let pinKind, let sender, let text, let at, let editedAt, let revision):
            try c.encode("pin", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(pinKind, forKey: .pinKind)
            try c.encode(sender, forKey: .sender)
            try c.encode(text, forKey: .text)
            try c.encode(at, forKey: .at)
            try c.encode(editedAt, forKey: .editedAt)
            try c.encode(revision, forKey: .revision)
        case .decision(let key, let anchorId, let decisionKind, let refId, let underMessageKey, let question, let options, let state, let answeredBy, let at, let href):
            try c.encode("decision", forKey: .kind)
            try c.encode(key, forKey: .key)
            try c.encode(anchorId, forKey: .anchorId)
            try c.encode(decisionKind, forKey: .decisionKind)
            try c.encode(refId, forKey: .refId)
            try c.encodeIfPresent(underMessageKey, forKey: .underMessageKey)
            try c.encode(question, forKey: .question)
            try c.encode(options, forKey: .options)
            try c.encode(state, forKey: .state)
            try c.encodeIfPresent(answeredBy, forKey: .answeredBy)
            try c.encode(at, forKey: .at)
            try c.encodeIfPresent(href, forKey: .href)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct ThreadReadMark: Codable, Equatable, Sendable {
    public let key: String
    public let at: String

    public init(key: String, at: String) {
        self.key = key
        self.at = at
    }
}

public struct ChatThreadResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let thread: String
    public let threads: [String]
    public let role: String
    public let leadName: String
    public let items: [ThreadItem]
    public let older: String?
    public let newer: String?
    public let readMark: ThreadReadMark?

    public init(version: Int = 1, thread: String, threads: [String] = [], role: String, leadName: String, items: [ThreadItem] = [], older: String? = nil, newer: String? = nil, readMark: ThreadReadMark? = nil) {
        self.version = version
        self.thread = thread
        self.threads = threads
        self.role = role
        self.leadName = leadName
        self.items = items
        self.older = older
        self.newer = newer
        self.readMark = readMark
    }
}

public struct LinkRedemptionRequest: Codable, Equatable, Sendable {
    public let code: String

    public init(code: String) {
        self.code = code
    }
}

public struct RoadmapCreateItemRequest: Codable, Equatable, Sendable {
    public let boardId: String?
    public let columnId: String?
    public let parentItemId: String?
    public let repo: String?
    public let schemaId: String?
    public let title: String
    public let body: String?
    public let priority: Int?
    public let assignee: String?
    public let dueAt: String?
    public let links: [RoadmapLink]?
    public let labels: [String]?
    public let fields: [String: String]?
    public let sourceRef: String?
    public let dedupeKey: String?
    public let idempotencyKey: String?

    public init(boardId: String? = nil, columnId: String? = nil, parentItemId: String? = nil, repo: String? = nil, schemaId: String? = nil, title: String, body: String? = nil, priority: Int? = nil, assignee: String? = nil, dueAt: String? = nil, links: [RoadmapLink]? = nil, labels: [String]? = nil, fields: [String: String]? = nil, sourceRef: String? = nil, dedupeKey: String? = nil, idempotencyKey: String? = nil) {
        self.boardId = boardId
        self.columnId = columnId
        self.parentItemId = parentItemId
        self.repo = repo
        self.schemaId = schemaId
        self.title = title
        self.body = body
        self.priority = priority
        self.assignee = assignee
        self.dueAt = dueAt
        self.links = links
        self.labels = labels
        self.fields = fields
        self.sourceRef = sourceRef
        self.dedupeKey = dedupeKey
        self.idempotencyKey = idempotencyKey
    }
}

public struct RoadmapUpdateItemRequest: Codable, Equatable, Sendable {
    public let version: Int?
    public let title: String?
    public let body: String?
    public let priority: Int?
    public let assignee: String?
    public let dueAt: String?
    public let repo: String?
    public let links: [RoadmapLink]?
    public let fields: [String: String]?
    public let archived: Bool?
    public let archiveReason: String?

    public init(version: Int? = nil, title: String? = nil, body: String? = nil, priority: Int? = nil, assignee: String? = nil, dueAt: String? = nil, repo: String? = nil, links: [RoadmapLink]? = nil, fields: [String: String]? = nil, archived: Bool? = nil, archiveReason: String? = nil) {
        self.version = version
        self.title = title
        self.body = body
        self.priority = priority
        self.assignee = assignee
        self.dueAt = dueAt
        self.repo = repo
        self.links = links
        self.fields = fields
        self.archived = archived
        self.archiveReason = archiveReason
    }
}

public struct RoadmapMoveItemRequest: Codable, Equatable, Sendable {
    public let columnId: String
    public let beforeItemId: String?
    public let afterItemId: String?
    public let position: Double?
    public let version: Int?

    public init(columnId: String, beforeItemId: String? = nil, afterItemId: String? = nil, position: Double? = nil, version: Int? = nil) {
        self.columnId = columnId
        self.beforeItemId = beforeItemId
        self.afterItemId = afterItemId
        self.position = position
        self.version = version
    }
}

public struct RoadmapLabelsRequest: Codable, Equatable, Sendable {
    public let add: [String]?
    public let remove: [String]?

    public init(add: [String]? = nil, remove: [String]? = nil) {
        self.add = add
        self.remove = remove
    }
}

public struct RoadmapDepsRequest: Codable, Equatable, Sendable {
    public let action: String
    public let kind: String
    public let targetItemId: String

    public init(action: String, kind: String, targetItemId: String) {
        self.action = action
        self.kind = kind
        self.targetItemId = targetItemId
    }
}

public struct RoadmapCommentRequest: Codable, Equatable, Sendable {
    public let body: String
    public let idempotencyKey: String?

    public init(body: String, idempotencyKey: String? = nil) {
        self.body = body
        self.idempotencyKey = idempotencyKey
    }
}

public struct RoadmapLinkRequest: Codable, Equatable, Sendable {
    public let taskId: String
    public let relation: String?
    public let unlink: Bool?

    public init(taskId: String, relation: String? = nil, unlink: Bool? = nil) {
        self.taskId = taskId
        self.relation = relation
        self.unlink = unlink
    }
}

public struct RoadmapBulkRequest: Codable, Equatable, Sendable {
    public let itemIds: [String]
    public let columnId: String?
    public let priority: Int?
    public let addLabels: [String]?
    public let removeLabels: [String]?
    public let archive: Bool?
    public let archiveReason: String?

    public init(itemIds: [String] = [], columnId: String? = nil, priority: Int? = nil, addLabels: [String]? = nil, removeLabels: [String]? = nil, archive: Bool? = nil, archiveReason: String? = nil) {
        self.itemIds = itemIds
        self.columnId = columnId
        self.priority = priority
        self.addLabels = addLabels
        self.removeLabels = removeLabels
        self.archive = archive
        self.archiveReason = archiveReason
    }
}

public struct RoadmapPromotePreviewRequest: Codable, Equatable, Sendable {
    public let repo: String?
    public let title: String?
    public let goal: String?
    public let outOfScope: String?
    public let touches: [String]?
    public let acceptance: [RoadmapPromoteAcceptance]?
    public let planning: String?
    public let deliverable: String?
    public let checks: String?
    public let allowAdditionalTask: Bool?

    public init(repo: String? = nil, title: String? = nil, goal: String? = nil, outOfScope: String? = nil, touches: [String]? = nil, acceptance: [RoadmapPromoteAcceptance]? = nil, planning: String? = nil, deliverable: String? = nil, checks: String? = nil, allowAdditionalTask: Bool? = nil) {
        self.repo = repo
        self.title = title
        self.goal = goal
        self.outOfScope = outOfScope
        self.touches = touches
        self.acceptance = acceptance
        self.planning = planning
        self.deliverable = deliverable
        self.checks = checks
        self.allowAdditionalTask = allowAdditionalTask
    }
}

public struct RoadmapPromoteRequest: Codable, Equatable, Sendable {
    public let itemVersion: Int
    public let proposalDigest: String
    public let repo: String
    public let title: String
    public let goal: String
    public let outOfScope: String?
    public let touches: [String]?
    public let acceptance: [RoadmapPromoteAcceptance]
    public let planning: String?
    public let deliverable: String?
    public let checks: String?
    public let allowAdditionalTask: Bool?
    public let idempotencyKey: String?

    public init(itemVersion: Int, proposalDigest: String, repo: String, title: String, goal: String, outOfScope: String? = nil, touches: [String]? = nil, acceptance: [RoadmapPromoteAcceptance] = [], planning: String? = nil, deliverable: String? = nil, checks: String? = nil, allowAdditionalTask: Bool? = nil, idempotencyKey: String? = nil) {
        self.itemVersion = itemVersion
        self.proposalDigest = proposalDigest
        self.repo = repo
        self.title = title
        self.goal = goal
        self.outOfScope = outOfScope
        self.touches = touches
        self.acceptance = acceptance
        self.planning = planning
        self.deliverable = deliverable
        self.checks = checks
        self.allowAdditionalTask = allowAdditionalTask
        self.idempotencyKey = idempotencyKey
    }
}

public struct RoadmapViewSaveRequest: Codable, Equatable, Sendable {
    public let id: String?
    public let boardId: String?
    public let name: String
    public let shared: Bool?
    public let isDefault: Bool?
    public let spec: RoadmapSavedViewSpec

    public init(id: String? = nil, boardId: String? = nil, name: String, shared: Bool? = nil, isDefault: Bool? = nil, spec: RoadmapSavedViewSpec) {
        self.id = id
        self.boardId = boardId
        self.name = name
        self.shared = shared
        self.isDefault = isDefault
        self.spec = spec
    }
}

public struct RoadmapConfigColumn: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let role: String
    public let wipLimit: Int?
    public let position: Double
    public let archived: Bool?

    public init(id: String, name: String, role: String, wipLimit: Int? = nil, position: Double, archived: Bool? = nil) {
        self.id = id
        self.name = name
        self.role = role
        self.wipLimit = wipLimit
        self.position = position
        self.archived = archived
    }
}

public struct RoadmapConfigRequest: Codable, Equatable, Sendable {
    public let boardId: String?
    public let name: String?
    public let statusSync: Bool?
    public let agentInboxColumnId: String?
    public let columns: [RoadmapConfigColumn]?
    public let schemas: [RoadmapSchemaDef]?
    public let defaultDisplay: RoadmapDisplayOptions?
    public let migrateToColumnId: String?

    public init(boardId: String? = nil, name: String? = nil, statusSync: Bool? = nil, agentInboxColumnId: String? = nil, columns: [RoadmapConfigColumn]? = nil, schemas: [RoadmapSchemaDef]? = nil, defaultDisplay: RoadmapDisplayOptions? = nil, migrateToColumnId: String? = nil) {
        self.boardId = boardId
        self.name = name
        self.statusSync = statusSync
        self.agentInboxColumnId = agentInboxColumnId
        self.columns = columns
        self.schemas = schemas
        self.defaultDisplay = defaultDisplay
        self.migrateToColumnId = migrateToColumnId
    }
}

public struct RoadmapFilterPreviewRequest: Codable, Equatable, Sendable {
    public let prompt: String
    public let boardId: String?

    public init(prompt: String, boardId: String? = nil) {
        self.prompt = prompt
        self.boardId = boardId
    }
}

public struct RoadmapImportRequest: Codable, Equatable, Sendable {
    public let markdown: String
    public let boardId: String?
    public let repo: String?
    public let columnId: String?
    public let schemaId: String?
    public let apply: Bool?
    public let idempotencyKey: String?

    public init(markdown: String, boardId: String? = nil, repo: String? = nil, columnId: String? = nil, schemaId: String? = nil, apply: Bool? = nil, idempotencyKey: String? = nil) {
        self.markdown = markdown
        self.boardId = boardId
        self.repo = repo
        self.columnId = columnId
        self.schemaId = schemaId
        self.apply = apply
        self.idempotencyKey = idempotencyKey
    }
}

public struct RoadmapSplitRequest: Codable, Equatable, Sendable {
    public let repo: String
    public let name: String?

    public init(repo: String, name: String? = nil) {
        self.repo = repo
        self.name = name
    }
}

public struct RoadmapReorderProposalRequest: Codable, Equatable, Sendable {
    public let itemId: String
    public let version: Int
    public let toColumnId: String?
    public let position: Double?
    public let tier: String?
    public let approval: String?
    public let rationale: String
    public let apply: Bool?

    public init(itemId: String, version: Int = 1, toColumnId: String? = nil, position: Double? = nil, tier: String? = nil, approval: String? = nil, rationale: String, apply: Bool? = nil) {
        self.itemId = itemId
        self.version = version
        self.toColumnId = toColumnId
        self.position = position
        self.tier = tier
        self.approval = approval
        self.rationale = rationale
        self.apply = apply
    }
}

public struct RoadmapBatchRequest: Codable, Equatable, Sendable {
    public let boardId: String?
    public let itemIds: [String]
    public let releaseBranch: String?
    public let rationale: String
    public let apply: Bool?

    public init(boardId: String? = nil, itemIds: [String] = [], releaseBranch: String? = nil, rationale: String, apply: Bool? = nil) {
        self.boardId = boardId
        self.itemIds = itemIds
        self.releaseBranch = releaseBranch
        self.rationale = rationale
        self.apply = apply
    }
}

