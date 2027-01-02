import Foundation
import ToolrollShared

// MARK: - Threads

/// Which conversation with the lead: the central one, a project, or one task's own thread (the Mac keys it by the task family's
/// root, so the key it answers with can name a different id than the one the phone asked about).
public enum ChatThread: Hashable, Codable, Sendable {
    case lead
    case project(String)
    case task(String)
    /// An earlier conversation (New Conversation moved it aside with its words kept): read only, by its Mac thread id.
    case past(Int)

    /// The phone's key for drafts and caches: `lead` `project:<id>`, `task:<id>` or `past:<id>`.
    public var key: String {
        switch self {
        case .lead: return "lead"
        case .project(let id): return "project:\(id)"
        case .task(let id): return "task:\(id)"
        case .past(let id): return "past:\(id)"
        }
    }

    /// An earlier conversation: shown read only, never sent to or watched.
    public var isPast: Bool {
        if case .past = self { return true }
        return false
    }

    public var taskId: String? {
        if case .task(let id) = self { return id }
        return nil
    }

    /// A key as the Mac or this phone wrote it; nil for anything else.
    public init?(key: String) {
        if key == "lead" { self = .lead; return }
        if key.hasPrefix("project:"), key.count > 8 { self = .project(String(key.dropFirst(8))); return }
        if key.hasPrefix("past:"), let id = Int(key.dropFirst(5)), id > 0 { self = .past(id); return }
        guard key.hasPrefix("task:"), key.count > 5 else { return nil }
        self = .task(String(key.dropFirst(5)))
    }

    private enum CodingKeys: String, CodingKey { case kind, task, project, id }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "lead": self = .lead
        case "project": self = .project(try c.decode(String.self, forKey: .project))
        case "task": self = .task(try c.decode(String.self, forKey: .task))
        case "past": self = .past(try c.decode(Int.self, forKey: .id))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "unknown thread kind")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .lead:
            try c.encode("lead", forKey: .kind)
        case .project(let id):
            try c.encode("project", forKey: .kind)
            try c.encode(id, forKey: .project)
        case .task(let id):
            try c.encode("task", forKey: .kind)
            try c.encode(id, forKey: .task)
        case .past(let id):
            try c.encode("past", forKey: .kind)
            try c.encode(id, forKey: .id)
        }
    }
}

/// The thread as `chat.read` describes it (a task thread carries its root id and title).
public struct PhoneChatThreadInfo: Codable, Equatable, Sendable {
    public let kind: String
    public let project: String?
    public let task: String?
    public let title: String?
    /// An earlier conversation's Mac thread id, and when it ended (ISO); nil for any other thread.
    public let id: Int?
    public let endedAt: String?

    public init(kind: String, project: String? = nil, task: String? = nil, title: String? = nil, id: Int? = nil, endedAt: String? = nil) {
        self.kind = kind
        self.project = project
        self.task = task
        self.title = title
        self.id = id
        self.endedAt = endedAt
    }

    public var thread: ChatThread? {
        switch kind {
        case "lead": return .lead
        case "project": return project.map(ChatThread.project)
        case "task": return task.map(ChatThread.task)
        case "past": return id.map(ChatThread.past)
        default: return nil
        }
    }
}

// MARK: - chat.read

/// How a message this person sent is doing on the Mac.
public enum ChatDeliveryState: String, Codable, Equatable, Sendable {
    case saved
    case waiting
    case replying
    case answered
    case stopped
    case notSent = "not_sent"
    case uncertain
    case other

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ChatDeliveryState(rawValue: raw) ?? .other
    }
}

public struct ChatDelivery: Codable, Equatable, Sendable {
    public let state: ChatDeliveryState
    public let detail: String?

    public init(state: ChatDeliveryState, detail: String? = nil) {
        self.state = state
        self.detail = detail
    }
}

public enum ChatRole: String, Codable, Equatable, Sendable {
    case operatorRole = "operator"
    case assistant
}

public enum PhoneChatDestination: Codable, Equatable, Sendable {
    public enum Screen: String, Codable, Sendable {
        case settings, projects, lead, appearance, agents, approvals, terminals, workflows
    }

    case screen(name: Screen)
    case task(id: String)
    case result(task: String, run: Int)
    case workflow(project: String, id: Int)
    case flowCard(flow: Int, card: Int)

    // Old information cards only have paths. Never pass one to a browser or interpret an arbitrary URL.
    public static func legacy(_ path: String) -> Self? {
        switch path {
        case "/settings": return .screen(name: .settings)
        case "/projects": return .screen(name: .projects)
        case "/settings/lead": return .screen(name: .lead)
        case "/settings/general?section=appearance": return .screen(name: .appearance)
        case "/settings/agents#providers": return .screen(name: .agents)
        case "/settings/approval#fast-approvals": return .screen(name: .approvals)
        case "/settings/phone#phone-devices": return .screen(name: .terminals)
        case "/flows", "/recipes": return .screen(name: .workflows)
        default:
            if let id = CompanionTaskId.fromHref(path) {
                let task = "/t/\(id)"
                if [task, task + "?decide=1", task + "#findings", task + "?tab=result&section=checks#result-decision"].contains(path) {
                    return .task(id: id)
                }
                let version = task + "?version="
                if let revision = taskID(in: path, after: version, allowing: "#approve") {
                    return .task(id: revision)
                }
                let prefix = task + "?tab=result&run="
                if path.hasPrefix(prefix), let run = Int(path.dropFirst(prefix.count).prefix(while: \.isNumber)), run > 0,
                   ["", "&section=changes", "&section=checks", "&section=checks#result-decision"].contains(where: { path == prefix + String(run) + $0 }) {
                    return .result(task: id, run: run)
                }
            }
            if let ref = flowCardRef(path), ref.flow > 0, ref.card > 0, path == "/flows/\(ref.flow)?card=\(ref.card)" {
                return .flowCard(flow: ref.flow, card: ref.card)
            }
            if let id = taskID(in: path, after: "/chat?task=", allowing: "#task-chat-action") { return .task(id: id) }
            return nil
        }
    }

    private static func taskID(in path: String, after prefix: String, allowing anchor: String) -> String? {
        guard path.hasPrefix(prefix) else { return nil }
        let value = path.dropFirst(prefix.count)
        return CompanionTaskId.valid(String(value.hasSuffix(anchor) ? value.dropLast(anchor.count) : value))
    }
}

/// One of the lead's proposals; allowlisted reversible cards can be confirmed inline on `chat.cards.v1` Macs.
public struct PhoneChatCard: Codable, Equatable, Sendable, Identifiable {
    public struct Display: Codable, Equatable, Sendable {
        public let context: String?
        public let title: String
        public let lines: [String]
        public let stop: Bool?
    }
    public let destination: PhoneChatDestination?
    private let targets: [PhoneChatDestination?]?

    public func target(for button: ChatCardButton) -> PhoneChatDestination? {
        guard let card else { return nil }
        guard let targets else { return .legacy(button.path) }
        if let unblock = card.activity?.unblock, unblock.path == button.path { return targets.first ?? nil }
        guard let index = card.buttons.firstIndex(of: button), targets.indices.contains(index) else { return nil }
        return targets[index]
    }

    public let card: ChatCard?
    public let data: Bool
    public let display: Display?
    public let direct: DirectCard?
    public var workflowDraft: LeadWorkflowDraft?
    public let workflow: Bool
    public var showsTapRefusal: Bool { state == "pending" || (state == "confirming" && direct != nil) }
    public let id: Int
    public let taskHeadline: String?
    public let taskPath: String?
    public let taskCurrent: String?
    public let taskNeed: LeadTaskNeed?
    public var receiptTaskHeadline: String? { state == "confirmed" ? taskHeadline : nil }
    public let kind: String
    public let label: String
    public let state: String
    public let lines: [String]
    public let setup: LeadSetup?
    /// The Lead's own crew change: one quiet line instead of a card.
    public let crew: LeadCrewChange?
    /// What the Lead told, asked or stopped. It replaces the card.
    public let sent: LeadSent?
    public let said: String?
    public let note: String?
    public let task: String?
    public let truncated: Bool
    /// True only when this card is pending, un-truncated, and on the Mac's phone-confirmable allowlist.
    public let canConfirm: Bool
    /// The console's primary verb for this card (e.g. "Create task", "Stop task").
    public let actionLabel: String?
    /// An approval card (Macs from v193): its passkey act, bound to the card's own task and terms. nil otherwise.
    public let approval: PhoneApprovalAct?
    /// A tap card that also needs this iPhone's approvals unlocked (a steer Resume).
    public let needsUnlock: Bool

    public var proposalDetails: [String] {
        if let display { return display.lines }
        if state == "pending", lines.first == label { return Array(lines.dropFirst()) }
        // Older Macs may send the review instruction as the only explanation.
        if kind == "action", note?.isEmpty == false, lines == ["Full terms and confirmation are shown on the review screen."] { return [] }
        return lines
    }

    /// The lead pointing at a task (its result, plan or page): nothing to confirm, so it only opens here.
    public var taskMention: LeadTaskMention? {
        guard !truncated, !data, direct == nil, crew == nil, sent == nil, let task, !task.isEmpty,
              opensTask || receiptTaskHeadline != nil else { return nil }
        return LeadTaskMention(id: id, task: taskCurrent ?? task, title: taskCurrent == nil ? display?.title ?? label : label,
                               headline: taskHeadline ?? "Open task", need: taskNeed, href: taskPath, phone: true)
    }

    public var opensTask: Bool {
        if case .result = destination { return false }
        return kind == "control" && state == "pending" && task != nil && !truncated
    }

    public init(id: Int, kind: String, label: String, state: String, lines: [String] = [], said: String? = nil,
                note: String? = nil, task: String? = nil, truncated: Bool = false, canConfirm: Bool = false, actionLabel: String? = nil,
                approval: PhoneApprovalAct? = nil, needsUnlock: Bool = false, taskHeadline: String? = nil,
                taskCurrent: String? = nil, taskNeed: LeadTaskNeed? = nil, workflow: Bool = false,
                workflowDraft: LeadWorkflowDraft? = nil, destination: PhoneChatDestination? = nil, setup: LeadSetup? = nil, crew: LeadCrewChange? = nil, sent: LeadSent? = nil) {
        self.crew = crew
        self.sent = sent
        self.workflowDraft = workflowDraft
        self.destination = destination
        self.setup = setup
        self.targets = nil
        self.workflow = workflow && !truncated && state == "pending" && kind == "action"
        self.card = nil
        self.data = false
        self.display = nil
        self.direct = nil
        self.approval = truncated ? nil : approval
        self.needsUnlock = !truncated && needsUnlock
        self.id = id
        self.taskHeadline = taskHeadline
        self.taskPath = nil
        self.taskCurrent = taskCurrent
        self.taskNeed = taskNeed
        self.kind = kind
        self.label = label
        self.state = state
        self.lines = lines
        self.said = said
        self.note = note
        self.task = task
        self.truncated = truncated
        self.canConfirm = truncated ? false : canConfirm
        self.actionLabel = truncated ? nil : actionLabel
    }

    private enum CodingKeys: String, CodingKey { case setup, crew, sent, destination, targets, card, data, workflow, workflowDraft, taskHeadline, taskPath, taskCurrent, taskNeed, id, kind, label, state, lines, said, note, task, truncated, canConfirm, actionLabel, act, unlock, direct, display }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        setup = try? c.decodeIfPresent(LeadSetup.self, forKey: .setup)
        crew = try? c.decodeIfPresent(LeadCrewChange.self, forKey: .crew)
        sent = try? c.decodeIfPresent(LeadSent.self, forKey: .sent)
        destination = try? c.decodeIfPresent(PhoneChatDestination.self, forKey: .destination)
        targets = try? c.decode([Lenient<PhoneChatDestination>].self, forKey: .targets).map(\.value)
        taskHeadline = try? c.decodeIfPresent(String.self, forKey: .taskHeadline)
        taskPath = try? c.decodeIfPresent(String.self, forKey: .taskPath)
        taskCurrent = try? c.decodeIfPresent(String.self, forKey: .taskCurrent)
        taskNeed = try? c.decodeIfPresent(LeadTaskNeed.self, forKey: .taskNeed)
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "action"
        label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? "Proposal"
        state = (try? c.decodeIfPresent(String.self, forKey: .state)) ?? "pending"
        lines = (try? c.decodeIfPresent([String].self, forKey: .lines)) ?? []
        said = try? c.decodeIfPresent(String.self, forKey: .said)
        note = try? c.decodeIfPresent(String.self, forKey: .note)
        task = try? c.decodeIfPresent(String.self, forKey: .task)
        let isTruncated = (try? c.decodeIfPresent(Bool.self, forKey: .truncated)) ?? false
        workflowDraft = try c.decodeIfPresent(LeadWorkflowDraft.self, forKey: .workflowDraft)
        workflow = !isTruncated && state == "pending" && kind == "action" && (try? c.decode(Bool.self, forKey: .workflow)) == true
        truncated = isTruncated
        card = isTruncated || kind != "control" ? nil : try? c.decodeIfPresent(ChatCard.self, forKey: .card)
        data = card != nil || (kind == "control" && (try? c.decode(Bool.self, forKey: .data)) == true)
        display = isTruncated ? nil : try? c.decodeIfPresent(Display.self, forKey: .display)
        direct = isTruncated ? nil : try c.decodeIfPresent(DirectCard.self, forKey: .direct)
        canConfirm = isTruncated ? false : ((try? c.decodeIfPresent(Bool.self, forKey: .canConfirm)) ?? false)
        actionLabel = isTruncated ? nil : (try? c.decodeIfPresent(String.self, forKey: .actionLabel))
        // A card cut short can still navigate, but must never authorize an action.
        approval = isTruncated ? nil : ((try? c.decodeIfPresent(PhoneApprovalAct.self, forKey: .act)) ?? nil)
        needsUnlock = !isTruncated && ((try? c.decodeIfPresent(Bool.self, forKey: .unlock)) ?? false)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(setup, forKey: .setup)
        try c.encodeIfPresent(crew, forKey: .crew)
        try c.encodeIfPresent(sent, forKey: .sent)
        try c.encodeIfPresent(destination, forKey: .destination)
        try c.encodeIfPresent(targets, forKey: .targets)
        try c.encodeIfPresent(card, forKey: .card)
        if data { try c.encode(true, forKey: .data) }
        try c.encodeIfPresent(workflowDraft, forKey: .workflowDraft)
        if workflow { try c.encode(true, forKey: .workflow) }
        try c.encodeIfPresent(taskHeadline, forKey: .taskHeadline)
        try c.encodeIfPresent(taskPath, forKey: .taskPath)
        try c.encodeIfPresent(taskCurrent, forKey: .taskCurrent)
        try c.encodeIfPresent(taskNeed, forKey: .taskNeed)
        try c.encode(id, forKey: .id); try c.encode(kind, forKey: .kind); try c.encode(label, forKey: .label); try c.encode(state, forKey: .state)
        try c.encode(lines, forKey: .lines); try c.encodeIfPresent(said, forKey: .said); try c.encodeIfPresent(note, forKey: .note)
        try c.encodeIfPresent(task, forKey: .task); try c.encode(truncated, forKey: .truncated); try c.encode(canConfirm, forKey: .canConfirm)
        try c.encodeIfPresent(actionLabel, forKey: .actionLabel); try c.encodeIfPresent(approval, forKey: .act)
        try c.encodeIfPresent(display, forKey: .display)
        try c.encodeIfPresent(direct, forKey: .direct)
        if needsUnlock { try c.encode(true, forKey: .unlock) }
    }
}

/// An approval card's act (lead-doors.ts phoneCardActOf): the passkey verb and exactly what the Mac bound on the card.
/// The phone acts on these values, never on the card's words; the Mac refuses any other terms.
public enum PhoneApprovalAct: Codable, Equatable, Sendable {
    case approve(task: String, digest: String)
    case accept(task: String, runId: Int, receiptDigest: String)
    case resume(task: String, runId: Int)

    public var label: String {
        switch self {
        case .approve: return "Approve"
        case .accept: return "Accept"
        case .resume: return "Resume"
        }
    }

    public var task: String {
        switch self {
        case .approve(let task, _), .accept(let task, _, _), .resume(let task, _): return task
        }
    }

    /// The passkey act bound to the card's own terms (never a publish, never a note).
    public var intent: ApprovalIntent {
        switch self {
        case .approve(let task, let digest): return .approve(task: task, digest: digest)
        case .accept(let task, let runId, let receipt): return .accept(task: task, runId: runId, receiptDigest: receipt, note: nil, publish: false)
        case .resume(let task, let runId): return .resume(task: task, runId: runId)
        }
    }

    private enum CodingKeys: String, CodingKey { case kind, task, digest, runId, receiptDigest }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func text(_ key: CodingKeys) -> String? {
            guard let value = (try? c.decodeIfPresent(String.self, forKey: key)) ?? nil, !value.isEmpty else { return nil }
            return value
        }
        let run = (try? c.decodeIfPresent(Int.self, forKey: .runId)) ?? nil
        guard let task = text(.task) else { throw Self.incomplete }
        switch text(.kind) {
        case "approve":
            guard let digest = text(.digest) else { throw Self.incomplete }
            self = .approve(task: task, digest: digest)
        case "accept":
            guard let run, let receipt = text(.receiptDigest) else { throw Self.incomplete }
            self = .accept(task: task, runId: run, receiptDigest: receipt)
        case "resume":
            guard let run else { throw Self.incomplete }
            self = .resume(task: task, runId: run)
        default:
            throw Self.incomplete
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .approve(let task, let digest):
            try c.encode("approve", forKey: .kind); try c.encode(task, forKey: .task); try c.encode(digest, forKey: .digest)
        case .accept(let task, let run, let receipt):
            try c.encode("accept", forKey: .kind); try c.encode(task, forKey: .task); try c.encode(run, forKey: .runId); try c.encode(receipt, forKey: .receiptDigest)
        case .resume(let task, let run):
            try c.encode("resume", forKey: .kind); try c.encode(task, forKey: .task); try c.encode(run, forKey: .runId)
        }
    }

    private static var incomplete: DecodingError { DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "an approval act without what it binds")) }
}

/// An approval card made ready to confirm: the Mac's challenge for exactly the card's terms, checked to match before
/// anything is shown. `asksPasskey`: whether confirming will show the passkey sheet (false inside the unlocked window).
public struct PreparedCardApproval: Equatable, Sendable {
    public let card: Int
    public let act: PhoneApprovalAct
    public let challenge: ApprovalChallengeResponse
    public let asksPasskey: Bool
    /// The Mac's own words for what is being approved (shown before confirming), then the bound facts.
    public let wording: String
    public let facts: [String]

    /// Refuses (nothing shown, nothing sent) unless the Mac bound exactly what the card says: the same verb, task and
    /// digest, run and receipt, or stopped attempt.
    public static func make(card: Int, act: PhoneApprovalAct, challenge: ApprovalChallengeResponse, alwaysAsk: Bool) throws -> PreparedCardApproval {
        let mismatch = ApprovalLocalRefusal("What your Mac would approve doesn't match this card. Nothing was done. Open the task to see what's current.")
        guard let binding = challenge.binding else { throw ApprovalLocalRefusal("Your Mac sent something this \(CompanionDeviceName.current) can't read. Update Toolroll on both.") }
        var facts: [String] = []
        switch act {
        case .approve(let task, let digest):
            guard binding.verb == "approve", challenge.verb == "approve", binding.taskId == task, binding.sawDigest == digest else { throw mismatch }
            facts = ["Task \(task)", "Plan \(digest.prefix(12))"]
        case .accept(let task, let runId, let receipt):
            guard binding.verb == "accept", challenge.verb == "accept", binding.taskId == task, binding.receiptDigest == receipt, binding.runId == runId,
                  binding.publish != true else { throw mismatch }
            facts = ["Task \(task)", "Result of build #\(runId)", "Receipt \(receipt.prefix(12))"]
        case .resume(let task, let runId):
            guard binding.verb == "resume", challenge.verb == "resume", binding.taskId == task, binding.runId == runId else { throw mismatch }
            facts = ["Task \(task)", "Stopped attempt #\(runId)"]
        }
        let live = alwaysAsk || challenge.freshApproved != true
        if live && challenge.challenge.isEmpty { throw mismatch }
        return PreparedCardApproval(card: card, act: act, challenge: challenge, asksPasskey: live, wording: challenge.wording, facts: facts)
    }
}

public struct ChatCardActRequest: Codable, Equatable, Sendable {
    public let card: Int
    public let idempotencyKey: String

    public init(card: Int, idempotencyKey: String) {
        self.card = card
        self.idempotencyKey = idempotencyKey
    }
}

public struct ChatCardConfirmResult: Codable, Equatable, Sendable {
    public let card: Int
    public let ok: Bool
    public let state: String?
    public let said: String?
    public let task: String?
    public let replayed: Bool?
}

public struct ChatCardDismissResult: Codable, Equatable, Sendable {
    public let card: Int
    public let dismissed: Bool
    public let replayed: Bool?
}

/// A file on a message (chat.attach.v1): one the person attached (`id` is its attachment id), or one of the lead's result
/// images (`id` is `evidence:<turn>:<ordinal>`). Read in pieces with `chat.attachment.read`.
public struct PhoneChatAttachment: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let kind: String
    public let mime: String
    public let bytes: Int
    public let sha256: String
    public let filename: String
    public let caption: String?
    public let unavailable: Bool

    public init(id: String, kind: String, mime: String, bytes: Int, sha256: String, filename: String, caption: String? = nil, unavailable: Bool = false) {
        self.id = id
        self.kind = kind
        self.mime = mime
        self.bytes = bytes
        self.sha256 = sha256
        self.filename = filename
        self.caption = caption
        self.unavailable = unavailable
    }

    private enum CodingKeys: String, CodingKey { case id, kind, mime, bytes, sha256, filename, caption, unavailable }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "file"
        mime = (try? c.decodeIfPresent(String.self, forKey: .mime)) ?? "application/octet-stream"
        bytes = (try? c.decodeIfPresent(Int.self, forKey: .bytes)) ?? 0
        sha256 = (try? c.decodeIfPresent(String.self, forKey: .sha256)) ?? ""
        filename = (try? c.decodeIfPresent(String.self, forKey: .filename)) ?? "Attachment"
        caption = try? c.decodeIfPresent(String.self, forKey: .caption)
        unavailable = (try? c.decodeIfPresent(Bool.self, forKey: .unavailable)) ?? false
    }

    public var isImage: Bool { mime == "image/jpeg" || mime == "image/png" }
    public var isPDF: Bool { mime == "application/pdf" }
    /// One of the lead's result images (not something the person attached).
    public var isEvidence: Bool { id.hasPrefix("evidence:") }
}

/// The question a Lead's reply asks. Its choices can be tapped only while it is open.
public struct ChatAsk: Codable, Equatable, Sendable {
    public let turn: Int
    public let question: String
    public let options: [String]
    public let open: Bool

    public init(turn: Int, question: String, options: [String], open: Bool) {
        self.turn = turn
        self.question = question
        self.options = options
        self.open = open
    }
}

// MARK: - The work behind an answer

/// The rows behind a lead answer, worded and grouped on the Mac (src/lead-work-read.ts): saved with a message, or so far
/// for the running turn. Anything unreadable is no work at all, and the message draws as it does without it.
public struct ChatWork: Codable, Equatable, Sendable {
    /// How long the answer took; only a saved one knows.
    public let ms: Double?
    public let parts: [LeadWorkPart]
    /// A routine update: this one line stands for the message, whose words open under it.
    public let fold: String?
    /// The live row's words; nil while the answer itself is being written, and once it is done.
    public let now: String?

    public init(ms: Double? = nil, parts: [LeadWorkPart] = [], fold: String? = nil, now: String? = nil) {
        self.ms = ms
        self.parts = parts
        self.fold = fold
        self.now = now
    }

    private enum CodingKeys: String, CodingKey { case v, ms, parts, fold, now }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard try c.decode(Int.self, forKey: .v) == 1 else {
            throw DecodingError.dataCorruptedError(forKey: .v, in: c, debugDescription: "A newer format.")
        }
        ms = try c.decodeIfPresent(Double.self, forKey: .ms)
        parts = try c.decode([Lenient<LeadWorkPart>].self, forKey: .parts).compactMap(\.value).filter { $0.rowID != nil }
        fold = (try? c.decodeIfPresent(String.self, forKey: .fold)).flatMap { $0.isEmpty ? nil : $0 }
        now = try? c.decodeIfPresent(String.self, forKey: .now)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(1, forKey: .v)
        try c.encodeIfPresent(ms, forKey: .ms)
        try c.encode(parts, forKey: .parts)
        try c.encodeIfPresent(fold, forKey: .fold)
        try c.encodeIfPresent(now, forKey: .now)
    }

    /// "14s", "2m 5s": how long an answer took, or has taken so far.
    public static func time(seconds: Double) -> String {
        let whole = seconds.isFinite ? Int(min(max(0, seconds), 1e9)) : 0
        return whole < 60 ? "\(whole)s" : "\(whole / 60)m \(whole % 60)s"
    }
}

extension LeadWorkPart {
    /// The part's id, the same while it runs and once saved; nil for a kind this build doesn't know, which is skipped.
    public var rowID: String? {
        switch self {
        case .say(let id, _, _), .work(let id, _, _), .message(let id, _, _): return id
        case .other: return nil
        }
    }
}

public struct PhoneChatMessage: Codable, Equatable, Sendable, Identifiable {
    public let updateTitle: String?
    public let earlierUpdate: Bool?
    public let automatic: Bool?
    /// What the person chose when sending. The Mac keeps it, so every device shows the same.
    public let setup: JobSetup?
    /// The job whose agents got this message too.
    public let crew: LeadMessageCrew?
    public let details: [String]?

    /// The Lead can point at one task twice (its findings and its result); here both open the same page.
    public var taskShortcuts: [PhoneChatCard] {
        var listed = Set<String>()
        return visibleCards.filter { card in
            guard let mention = card.taskMention else { return false }
            return listed.insert(mention.task).inserted
        }
    }

    /// Keep every actionable proposal. A plain navigation card to the exact
    /// same task is redundant with the task action’s Open task and Mac menu.
    public var visibleCards: [PhoneChatCard] {
        let actions = Set(cards.filter { $0.kind == "task_action" && $0.state == "pending" && $0.canConfirm && !$0.truncated }.compactMap(\.task))
        return cards.filter { card in
            guard card.opensTask, !card.canConfirm,
                  card.approval == nil, card.note == nil, card.said == nil, let task = card.task,
                  actions.contains(task), card.lines.allSatisfy({ $0 == card.label }) else { return true }
            return false
        }
    }

    public let id: Int
    public let role: ChatRole
    public let text: String
    public let truncated: Bool
    public let createdAt: String
    public let activity: String?
    /// The idempotency key, when this phone sent the message.
    public let key: String?
    public let delivery: ChatDelivery?
    public let pageRefs: [LeadPageRef]?
    public let cards: [PhoneChatCard]
    /// The person's attachments (an operator message) or the lead's result images (an assistant message).
    public let attachments: [PhoneChatAttachment]
    public let ask: ChatAsk?
    public let work: ChatWork?

    public init(id: Int, role: ChatRole, text: String, truncated: Bool = false, createdAt: String, activity: String? = nil, work: ChatWork? = nil,
                automatic: Bool? = nil, updateTitle: String? = nil, earlierUpdate: Bool? = nil, details: [String]? = nil, key: String? = nil, delivery: ChatDelivery? = nil, cards: [PhoneChatCard] = [], attachments: [PhoneChatAttachment] = [], ask: ChatAsk? = nil, pageRefs: [LeadPageRef]? = nil,
                setup: JobSetup? = nil, crew: LeadMessageCrew? = nil) {
        self.setup = setup
        self.crew = crew
        self.ask = ask
        self.work = work
        self.id = id
        self.role = role
        self.text = text
        self.truncated = truncated
        self.createdAt = createdAt
        self.activity = activity
        self.key = key
        self.automatic = automatic
        self.updateTitle = updateTitle
        self.earlierUpdate = earlierUpdate
        self.details = details
        self.delivery = delivery
        self.pageRefs = pageRefs
        self.cards = cards
        self.attachments = attachments
    }

    private enum CodingKeys: String, CodingKey { case setup, crew, pageRefs, id, role, text, truncated, createdAt, activity, automatic, updateTitle, earlierUpdate, details, key, delivery, cards, attachments, ask, work }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        role = try c.decode(ChatRole.self, forKey: .role)
        setup = try? c.decodeIfPresent(JobSetup.self, forKey: .setup)
        crew = try? c.decodeIfPresent(LeadMessageCrew.self, forKey: .crew)
        text = try c.decode(String.self, forKey: .text)
        truncated = (try? c.decodeIfPresent(Bool.self, forKey: .truncated)) ?? false
        createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
        activity = try? c.decodeIfPresent(String.self, forKey: .activity)
        updateTitle = try? c.decodeIfPresent(String.self, forKey: .updateTitle)
        earlierUpdate = try? c.decodeIfPresent(Bool.self, forKey: .earlierUpdate)
        automatic = try? c.decodeIfPresent(Bool.self, forKey: .automatic)
        details = try? c.decodeIfPresent([String].self, forKey: .details)
        key = try? c.decodeIfPresent(String.self, forKey: .key)
        delivery = try? c.decodeIfPresent(ChatDelivery.self, forKey: .delivery)
        ask = try? c.decodeIfPresent(ChatAsk.self, forKey: .ask)
        work = (try? c.decodeIfPresent(ChatWork.self, forKey: .work)).flatMap { $0.ms == nil ? nil : $0 }
        // A card this build can't read is dropped, never fatal for the message.
        pageRefs = try? c.decodeIfPresent([LeadPageRef].self, forKey: .pageRefs)
        cards = ((try? c.decodeIfPresent([Lenient<PhoneChatCard>].self, forKey: .cards)) ?? nil)?.compactMap(\.value) ?? []
        attachments = ((try? c.decodeIfPresent([Lenient<PhoneChatAttachment>].self, forKey: .attachments)) ?? nil)?.compactMap(\.value) ?? []
    }
}

/// `chat.read`'s answer.
public struct PhoneChat: Codable, Equatable, Sendable {
    public private(set) var leadId: String?
    public private(set) var crew: LeadCrew?
    public private(set) var opening: String?
    public let costTurn: Int?
    public let waiting: [Int]?
    public let v: Int
    public let key: String
    public let thread: PhoneChatThreadInfo
    public let leadName: String
    public let canSend: Bool
    public let recovery: String?
    public let problem: String?
    public let busy: Bool
    public let earlier: Bool
    public let messages: [PhoneChatMessage]
    /// This person's earlier conversations, newest first (Macs listing chat.new.v1); empty from older Macs.
    public let conversations: [ChatEarlierConversation]

    public init(v: Int = 1, key: String, thread: PhoneChatThreadInfo, leadName: String = "Lead", canSend: Bool = true,
                problem: String? = nil, busy: Bool = false, earlier: Bool = false, messages: [PhoneChatMessage] = [], waiting: [Int]? = nil,
                conversations: [ChatEarlierConversation] = []) {
        self.conversations = conversations
        self.v = v
        self.key = key
        self.thread = thread
        self.leadName = leadName
        self.canSend = canSend
        self.recovery = nil
        self.problem = problem
        self.busy = busy
        self.costTurn = nil
        self.waiting = waiting
        self.earlier = earlier
        self.messages = messages
    }

    private enum CodingKeys: String, CodingKey {
        case crew, leadId
        case opening, v, key, thread, leadName, canSend, recovery, problem, busy, earlier, messages, waiting, conversations, costTurn }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        leadId = try c.decodeIfPresent(String.self, forKey: .leadId)
        crew = try c.decodeIfPresent(LeadCrew.self, forKey: .crew)
        opening = try c.decodeIfPresent(String.self, forKey: .opening)
        v = (try? c.decodeIfPresent(Int.self, forKey: .v)) ?? 1
        key = try c.decode(String.self, forKey: .key)
        thread = try c.decode(PhoneChatThreadInfo.self, forKey: .thread)
        leadName = (try? c.decodeIfPresent(String.self, forKey: .leadName)) ?? "Lead"
        recovery = try? c.decodeIfPresent(String.self, forKey: .recovery)
        canSend = (try? c.decodeIfPresent(Bool.self, forKey: .canSend)) ?? false
        problem = try? c.decodeIfPresent(String.self, forKey: .problem)
        busy = (try? c.decodeIfPresent(Bool.self, forKey: .busy)) ?? false
        costTurn = nil // Ignore obsolete review links in cached conversations.
        waiting = try? c.decodeIfPresent([Int].self, forKey: .waiting)
        earlier = (try? c.decodeIfPresent(Bool.self, forKey: .earlier)) ?? false
        messages = ((try? c.decodeIfPresent([Lenient<PhoneChatMessage>].self, forKey: .messages)) ?? nil)?.compactMap(\.value) ?? []
        conversations = ((try? c.decodeIfPresent([Lenient<ChatEarlierConversation>].self, forKey: .conversations)) ?? nil)?.compactMap(\.value) ?? []
    }
}

/// One earlier conversation as chat.read lists it: its first words as a title, where it was (a project or task), and
/// when it last moved (ISO).
public struct ChatEarlierConversation: Codable, Equatable, Hashable, Sendable, Identifiable {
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

// MARK: - chat.new, team leads

/// What chat.new answers: the conversation it moved to Earlier (nil when there was nothing to keep).
public struct ChatNewResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let past: Int?
    public init(ok: Bool = true, past: Int? = nil) { self.ok = ok; self.past = past }
}

/// The leads on this server the phone may see (team.leads.v1), and the projects a new one may take.
public struct TeamLeadsRead: Codable, Equatable, Sendable {
    public struct Lead: Codable, Equatable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let projects: [String]
        public init(id: String, name: String, projects: [String] = []) { self.id = id; self.name = name; self.projects = projects }
    }
    public struct Project: Codable, Equatable, Hashable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public init(id: String, name: String) { self.id = id; self.name = name }
    }
    public struct Starter: Codable, Equatable, Sendable, Identifiable {
        public let name, domainSummary, instructions, firstRunPrompt: String
        public var id: String { name }
    }
    public var starters: [Starter]?
    public let leads: [Lead]
    public let canCreate: Bool
    public let projects: [Project]
    public init(leads: [Lead] = [], canCreate: Bool = false, projects: [Project] = []) { self.leads = leads; self.canCreate = canCreate; self.projects = projects }
}

/// What team.lead.create.v1 answers.
public struct TeamLeadCreated: Codable, Equatable, Sendable {
    public let ok: Bool
    public let leadId: String?
    public let said: String?
    public init(ok: Bool = true, leadId: String? = nil, said: String? = nil) { self.ok = ok; self.leadId = leadId; self.said = said }
}

/// Decodes one element of an array without failing the array.
struct Lenient<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

// MARK: - chat.send

public struct ChatSendResult: Codable, Equatable, Sendable {
    public let message: Int
    public let key: String
    public let replayed: Bool
    public let delivery: ChatDelivery?

    public init(message: Int, key: String, replayed: Bool = false, delivery: ChatDelivery? = nil) {
        self.message = message
        self.key = key
        self.replayed = replayed
        self.delivery = delivery
    }

    private enum CodingKeys: String, CodingKey { case message, key, replayed, delivery }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        message = try c.decode(Int.self, forKey: .message)
        key = try c.decode(String.self, forKey: .key)
        replayed = (try? c.decodeIfPresent(Bool.self, forKey: .replayed)) ?? false
        delivery = try? c.decodeIfPresent(ChatDelivery.self, forKey: .delivery)
    }
}

/// `chat.send` refusals the Mac can give. Anything not listed is treated as a refusal with the Mac's own words.
public enum ChatErrorCode {
    public static let notApprover = "not_approver"
    public static let notFound = "not_found"
    public static let emptyMessage = "empty_message"
    public static let tooLong = "too_long"
    public static let secretInMessage = "secret_in_message"
    public static let rateLimited = "rate_limited"
    public static let queueFull = "queue_full"
    public static let keyConflict = "idempotency_key_conflict"
    public static let unavailable = "chat_unavailable"
    public static let standingRevoked = "standing_revoked"
    // Attachments (chat.attach.v1)
    public static let wrongOffset = "wrong_offset"
    public static let hashMismatch = "hash_mismatch"
    public static let incomplete = "incomplete"
    public static let quotaExceeded = "quota_exceeded"
    public static let attachmentNotFound = "attachment_not_found"
    public static let photoMetadata = "photo_metadata"
    public static let secretInFile = "secret_in_file"
    public static let unsupportedType = "unsupported_type"
}

public enum ChatLimits {
    /// The Mac's limit, after trimming.
    public static let maxCharacters = 2_000
    /// The composer shows a counter from here.
    public static let counterFrom = 1_800
    /// An ambiguous send is retried with the same key for at most this long.
    public static let retryHorizon: TimeInterval = 24 * 60 * 60
    /// The Mac serves lead chat when its hello lists this.
    public static let feature = "chat.v1"
    /// The Mac takes attachments when its hello lists this.
    public static let attachFeature = "chat.attach.v1"
    /// The Mac confirms and dismisses allowlisted chat cards when its hello lists this.
    public static let cardsFeature = "chat.cards.v1"
    /// A message takes up to this many photos and files (a PDF's rendered pages ride along with it).
    public static let maxImages = 4
    public static let maxFiles = 3
}

// MARK: - chat.watch.subscribe

public struct ChatTool: Codable, Equatable, Sendable {
    public let label: String
    public let state: String

    public init(label: String, state: String) {
        self.label = label
        self.state = state
    }
}

public struct ChatStep: Codable, Equatable, Sendable {
    public let tools: [ChatTool]

    public init(tools: [ChatTool]) { self.tools = tools }

    private enum CodingKeys: String, CodingKey { case tools }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tools = ((try? c.decodeIfPresent([Lenient<ChatTool>].self, forKey: .tools)) ?? nil)?.compactMap(\.value) ?? []
    }
}

/// A running reply, as the Mac last showed it. `text` is the whole partial reply (replace, never append).
public struct ChatTurnSnapshot: Codable, Equatable, Sendable {
    public let stepStartedAt: Double?
    public let automatic: Bool?
    public let thread: String
    public let turn: Int
    public let seq: Int
    public let phase: String
    public let status: String
    public let text: String
    public let steps: [ChatStep]
    public let done: Bool
    public let ok: Bool
    public let truncated: Bool
    /// The rows so far, and when the turn began (epoch ms). An older Mac sends neither.
    public let work: ChatWork?
    public let startedAt: Double?

    public init(thread: String, turn: Int, seq: Int, phase: String, status: String = "", text: String = "",
                work: ChatWork? = nil, startedAt: Double? = nil, stepStartedAt: Double? = nil, automatic: Bool? = nil, steps: [ChatStep] = [], done: Bool = false, ok: Bool = false, truncated: Bool = false) {
        self.thread = thread
        self.turn = turn
        self.stepStartedAt = stepStartedAt
        self.automatic = automatic
        self.seq = seq
        self.phase = phase
        self.status = status
        self.text = text
        self.steps = steps
        self.done = done
        self.ok = ok
        self.truncated = truncated
        self.work = work
        self.startedAt = startedAt
    }

    private enum CodingKeys: String, CodingKey { case thread, turn, seq, phase, status, text, stepStartedAt, automatic, steps, done, ok, truncated, work, startedAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        thread = try c.decode(String.self, forKey: .thread)
        turn = try c.decode(Int.self, forKey: .turn)
        seq = try c.decode(Int.self, forKey: .seq)
        stepStartedAt = try? c.decodeIfPresent(Double.self, forKey: .stepStartedAt)
        automatic = try? c.decodeIfPresent(Bool.self, forKey: .automatic)
        phase = (try? c.decodeIfPresent(String.self, forKey: .phase)) ?? "working"
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? ""
        text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
        steps = ((try? c.decodeIfPresent([Lenient<ChatStep>].self, forKey: .steps)) ?? nil)?.compactMap(\.value) ?? []
        done = (try? c.decodeIfPresent(Bool.self, forKey: .done)) ?? false
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        truncated = (try? c.decodeIfPresent(Bool.self, forKey: .truncated)) ?? false
        work = try? c.decodeIfPresent(ChatWork.self, forKey: .work)
        startedAt = try? c.decodeIfPresent(Double.self, forKey: .startedAt)
    }

    /// The rows as drawn. Words being written travel once, as the record's own `text`: the last sentence then comes empty.
    public var workParts: [LeadWorkPart] {
        guard let work else { return [] }
        guard work.now == nil, case .say(let id, "", let answer)? = work.parts.last else { return work.parts }
        return work.parts.dropLast() + (text.isEmpty ? [] : [.say(id: id, text: text, answer: answer)])
    }

    /// Tool rows across steps, newest last.
    public var tools: [ChatTool] { steps.flatMap(\.tools) }
}

/// One record of a chat watch. A kind this build doesn't know is `.other` and skipped.
public enum ChatWatchRecord: Equatable, Sendable {
    case turn(ChatTurnSnapshot)
    case changed(thread: String?, seq: Int?)
    case cut(dropped: Int)
    case other

    private struct Kind: Decodable { let k: String? }
    private struct Changed: Decodable { let thread: String?; let seq: Int? }
    private struct Cut: Decodable { let dropped: Int? }

    public static func decode(_ data: Data) -> ChatWatchRecord {
        let decoder = JSONDecoder()
        guard let kind = try? decoder.decode(Kind.self, from: data) else { return .other }
        switch kind.k {
        case "turn":
            return (try? decoder.decode(ChatTurnSnapshot.self, from: data)).map(ChatWatchRecord.turn) ?? .other
        case "changed":
            let changed = try? decoder.decode(Changed.self, from: data)
            return .changed(thread: changed?.thread, seq: changed?.seq)
        case "cut":
            return .cut(dropped: (try? decoder.decode(Cut.self, from: data))?.dropped ?? 0)
        default:
            return .other
        }
    }
}

/// What a watch record means for the screen.
public enum ChatStreamEffect: Equatable, Sendable {
    /// Wrong thread, an older turn, or not newer than what was already applied.
    case ignored
    /// The running reply changed (`live` holds it).
    case updated
    /// Read the conversation again.
    case reread
}

/// The ordering rules for one shown thread's watch records (pure, so they're tested without a socket).
public struct ChatStreamState: Equatable, Sendable {
    public private(set) var threadKey: String
    /// The newest turn shown; an older one is never drawn over it.
    public private(set) var newestTurn: Int?
    private var finishedTurn: Int?
    /// The newest `seq` applied on the current stream (a new stream starts over).
    public private(set) var lastSeq: Int?
    /// The running reply, while one is running.
    public private(set) var live: ChatTurnSnapshot?

    public init(threadKey: String) {
        self.threadKey = threadKey
    }

    /// Another thread is on screen: nothing from the old one may land.
    public mutating func switchThread(to key: String) {
        guard key != threadKey else { return }
        self = ChatStreamState(threadKey: key)
    }

    /// The Mac answered with a different key for the same thread (a task's root): adopt it, keep ordering facts.
    public mutating func adoptKey(_ key: String) {
        threadKey = key
    }

    /// A new watch stream: its `seq` counts from scratch; older turns stay refused.
    public mutating func newStream() {
        lastSeq = nil
    }

    /// The conversation was read again and no reply runs: the finished reply is in the messages now.
    public mutating func clearLive() {
        live = nil
    }

    public mutating func apply(_ record: ChatWatchRecord) -> ChatStreamEffect {
        switch record {
        case .other:
            return .ignored
        case .cut:
            return .reread
        case .changed(let thread, let seq):
            if let thread, thread != threadKey { return .ignored }
            if let seq {
                if let last = lastSeq, seq <= last { return .ignored }
                lastSeq = seq
            }
            return .reread
        case .turn(let snapshot):
            guard snapshot.thread == threadKey else { return .ignored }
            if let finishedTurn, snapshot.turn <= finishedTurn { return .ignored }
            if let newest = newestTurn, snapshot.turn < newest { return .ignored }
            if let last = lastSeq, snapshot.seq <= last { return .ignored }
            lastSeq = snapshot.seq
            newestTurn = snapshot.turn
            if snapshot.done { finishedTurn = snapshot.turn }
            live = snapshot
            return snapshot.done ? .reread : .updated
        }
    }
}

// MARK: - Optimistic sends

/// A message this phone is sending (or couldn't confirm). Kept on disk until the Mac's conversation shows it.
public struct ChatOutboxEntry: Codable, Equatable, Sendable, Identifiable {
    public enum State: Codable, Equatable, Sendable {
        /// The tap happened; no answer yet (or an ambiguous failure: retried with the same key).
        case sending
        /// The Mac saved it as message `id`.
        case saved(message: Int, delivery: ChatDelivery?)
        /// The Mac refused it, in its words. Retry is a new tap (a new key).
        case notSent(reason: String)
        /// Past the retry horizon or the key conflicted: the person checks the conversation.
        case unconfirmed
    }

    public let key: String
    public let threadKey: String
    public let text: String
    public let createdAt: Date
    public var state: State
    public var attempts: Int
    /// What the message carries, already uploaded (the Mac's attachment ids, in order — part of the send's identity).
    public var setup: SendSetup?
    public let attachments: [ChatOutboxAttachment]
    /// The job whose agents get it too.
    public let crew: LeadMessageCrew?
    /// Its words may have held a key, so they were never written down and went when the app did.
    public private(set) var isDropped = false
    /// Its box held something like a key. In memory only.
    public internal(set) var heldKey = false

    public var id: String { key }

    /// The same message for a new tap, under a new key.
    public func again(key: String, at now: Date) -> ChatOutboxEntry {
        var entry = ChatOutboxEntry(key: key, threadKey: threadKey, text: text, createdAt: now, attachments: attachments, setup: setup, crew: crew)
        entry.heldKey = heldKey
        return entry
    }

    /// What is written down in its place. A send that had started may have arrived, so it isn't called unsent.
    var withoutText: ChatOutboxEntry {
        var state = state
        if state == .sending { state = attempts == 0 ? .notSent(reason: "") : .unconfirmed }
        var kept = ChatOutboxEntry(key: key, threadKey: threadKey, text: "This message may hold a key, so this iPhone didn’t keep it.",
                                   createdAt: createdAt, state: state, attempts: attempts)
        kept.isDropped = true
        return kept
    }

    public init(key: String, threadKey: String, text: String, createdAt: Date, state: State = .sending, attempts: Int = 0,
                attachments: [ChatOutboxAttachment] = [], setup: SendSetup? = nil, crew: LeadMessageCrew? = nil) {
        self.setup = setup
        self.crew = crew
        self.key = key
        self.threadKey = threadKey
        self.text = text
        self.createdAt = createdAt
        self.state = state
        self.attempts = attempts
        self.attachments = attachments
    }

    private enum CodingKeys: String, CodingKey { case key, threadKey, text, createdAt, state, attempts, attachments, isDropped, setup, crew }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        threadKey = try c.decode(String.self, forKey: .threadKey)
        text = try c.decode(String.self, forKey: .text)
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        state = try c.decode(State.self, forKey: .state)
        attempts = (try? c.decodeIfPresent(Int.self, forKey: .attempts)) ?? 0
        setup = try c.decodeIfPresent(SendSetup.self, forKey: .setup)
        crew = try c.decodeIfPresent(LeadMessageCrew.self, forKey: .crew)
        // A book saved before attachments has none.
        attachments = (try? c.decodeIfPresent([ChatOutboxAttachment].self, forKey: .attachments)) ?? []
        isDropped = (try? c.decodeIfPresent(Bool.self, forKey: .isDropped)) ?? false
    }

    /// Every id the send names, in order: shown files first, then the PDF pages that ride along.
    public var attachmentIds: [String] { attachments.map(\.id) + attachments.flatMap(\.pages) }

    /// Whether an ambiguous send may still be retried automatically with its key.
    public func withinRetryHorizon(now: Date) -> Bool {
        now.timeIntervalSince(createdAt) < ChatLimits.retryHorizon
    }

    /// The wait before automatic retry number `attempts` (1-based): 2 s, 5 s, 15 s, 30 s, then every minute.
    public static func retryDelay(attempt: Int) -> TimeInterval {
        let steps: [TimeInterval] = [2, 5, 15, 30, 60]
        return steps[min(max(attempt, 1), steps.count) - 1]
    }
}

/// One uploaded attachment of a send, as the bubble shows it before the Mac's conversation does.
public struct ChatOutboxAttachment: Codable, Equatable, Hashable, Sendable, Identifiable {
    /// The Mac's attachment id.
    public let id: String
    public let kind: String
    public let mime: String
    public let bytes: Int
    public let sha256: String
    public let filename: String
    /// A PDF's rendered pages (their attachment ids), sent with it for the lead.
    public let pages: [String]
    /// The Mac's upload ids it came from (the file's and each page's): what cancels it there if it is removed unsent.
    public let uploadIds: [String]

    public init(id: String, kind: String, mime: String, bytes: Int, sha256: String, filename: String, pages: [String] = [], uploadIds: [String] = []) {
        self.id = id
        self.kind = kind
        self.mime = mime
        self.bytes = bytes
        self.sha256 = sha256
        self.filename = filename
        self.pages = pages
        self.uploadIds = uploadIds
    }

    private enum CodingKeys: String, CodingKey { case id, kind, mime, bytes, sha256, filename, pages, uploadIds }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = try c.decode(String.self, forKey: .kind)
        mime = try c.decode(String.self, forKey: .mime)
        bytes = try c.decode(Int.self, forKey: .bytes)
        sha256 = try c.decode(String.self, forKey: .sha256)
        filename = try c.decode(String.self, forKey: .filename)
        pages = (try? c.decodeIfPresent([String].self, forKey: .pages)) ?? []
        uploadIds = (try? c.decodeIfPresent([String].self, forKey: .uploadIds)) ?? []
    }

    /// As a message attachment (for the same rendering path as the Mac's copy).
    public var asMessageAttachment: PhoneChatAttachment {
        PhoneChatAttachment(id: id, kind: kind, mime: mime, bytes: bytes, sha256: sha256, filename: filename)
    }
}

/// One row of a conversation on screen: a saved message, or a send the Mac hasn't shown yet.
public enum ChatTimelineItem: Equatable, Sendable, Identifiable {
    case message(PhoneChatMessage)
    case pending(ChatOutboxEntry)

    public var id: String {
        switch self {
        case .message(let message): return "m\(message.id)"
        case .pending(let entry): return "p\(entry.key)"
        }
    }
}

public enum ChatTimeline {
    public struct Layout: Equatable, Sendable {
        public let beforeLive: [ChatTimelineItem]
        public let afterLive: [ChatTimelineItem]

        public init(beforeLive: [ChatTimelineItem], afterLive: [ChatTimelineItem]) {
            self.beforeLive = beforeLive
            self.afterLive = afterLive
        }
    }

    /// The Mac's messages with a row of their own, and when each was sent: what agents post goes under these.
    public static func anchors(_ timeline: [ChatTimelineItem]) -> [(Int, String)] {
        timeline.compactMap { if case .message(let message) = $0 { (message.id, message.createdAt) } else { nil } }
    }

    /// Message numbers already drawn in place as `.message` work parts in saved answers or the running reply.
    public static func joinedMessageIDs(chat: PhoneChat?, live: ChatTurnSnapshot? = nil) -> Set<Int> {
        var ids = Set<Int>()
        for message in chat?.messages ?? [] {
            if let parts = message.work?.parts {
                ids.formUnion(ChatReplyWords.joinedMessageIDs(in: parts))
            }
        }
        if let parts = live?.workParts {
            ids.formUnion(ChatReplyWords.joinedMessageIDs(in: parts))
        }
        return ids
    }

    /// The Mac's messages, then this phone's sends the Mac doesn't show yet (oldest first). A send is matched by its key
    /// or by the message id the Mac returned; the Mac's copy always wins. Any operator message (or local outbox copy)
    /// already shown inline via a `.message` work part is left out so it never shows twice or flickers while moving.
    public static func merge(chat: PhoneChat?, outbox: [ChatOutboxEntry], threadKeys: Set<String>, live: ChatTurnSnapshot? = nil) -> [ChatTimelineItem] {
        let messages = chat?.messages ?? []
        let keys = Set(messages.compactMap(\.key))
        let ids = Set(messages.map(\.id))
        let joinedIDs = joinedMessageIDs(chat: chat, live: live)
        let savedOutboxIDs = Set(outbox.compactMap { entry -> Int? in
            guard threadKeys.contains(entry.threadKey), case .saved(let id, _) = entry.state else { return nil }
            return id
        })
        var unmatchedLiveJoined: [String] = (live?.workParts ?? []).compactMap { part in
            guard case .message(_, let messageId, let text) = part,
                  !ids.contains(messageId), !savedOutboxIDs.contains(messageId) else { return nil }
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let visibleMessages = messages.filter { message in
            !(message.role == .operatorRole && joinedIDs.contains(message.id))
        }
        let pending = outbox
            .filter { threadKeys.contains($0.threadKey) }
            .sorted { $0.createdAt < $1.createdAt }
            .filter { entry in
                if keys.contains(entry.key) { return false }
                if case .saved(let id, _) = entry.state, ids.contains(id) || joinedIDs.contains(id) { return false }
                if entry.state == .sending, entry.attachments.isEmpty {
                    let trimmed = entry.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let match = unmatchedLiveJoined.firstIndex(of: trimmed) {
                        unmatchedLiveJoined.remove(at: match)
                        return false
                    }
                }
                return true
            }
        return visibleMessages.map(ChatTimelineItem.message) + pending.map(ChatTimelineItem.pending)
    }

    /// Splits a timeline around the live row so messages sent while the Lead works sit at the very end after the live
    /// row until they join.
    public static func partition(items: [ChatTimelineItem], hasLive: Bool, askedKey: String?, waitingIDs: Set<Int>) -> Layout {
        guard hasLive else { return Layout(beforeLive: items, afterLive: []) }
        var before: [ChatTimelineItem] = []
        var after: [ChatTimelineItem] = []
        for item in items {
            let sitsAfterLive: Bool
            switch item {
            case .message(let message):
                if message.role == .operatorRole {
                    let explicitWaiting = message.delivery?.state == .waiting
                    let queuedWaiting = waitingIDs.contains(message.id)
                        && message.delivery?.state != .replying
                        && (askedKey == nil || message.key != askedKey)
                    sitsAfterLive = explicitWaiting || queuedWaiting
                } else {
                    sitsAfterLive = false
                }
            case .pending(let entry):
                switch entry.state {
                case .sending:
                    sitsAfterLive = entry.key != askedKey
                case .saved(_, let delivery):
                    // The Mac may already be working on another answer when the phone starts a turn.
                    sitsAfterLive = delivery?.state == .waiting
                        || (entry.key != askedKey && (delivery == nil || delivery?.state == .saved))
                case .notSent, .unconfirmed:
                    sitsAfterLive = false
                }
            }
            if sitsAfterLive { after.append(item) } else { before.append(item) }
        }
        return Layout(beforeLive: before, afterLive: after)
    }

    /// Outbox entries the conversation already shows (safe to forget).
    public static func settled(chat: PhoneChat, outbox: [ChatOutboxEntry]) -> Set<String> {
        let keys = Set(chat.messages.compactMap(\.key))
        let ids = Set(chat.messages.map(\.id))
        let joinedIDs = joinedMessageIDs(chat: chat)
        return Set(outbox.compactMap { entry in
            if keys.contains(entry.key) { return entry.key }
            if case .saved(let id, _) = entry.state, ids.contains(id) || joinedIDs.contains(id) { return entry.key }
            return nil
        })
    }
}

// MARK: - Handoff to the Mac's chat

public extension CompanionHandoff {
    static func leadURL(consoleUrl: String?, leadId: String) -> URL? {
        guard UUID(uuidString: leadId) != nil,
              let chat = chatURL(consoleUrl: consoleUrl, thread: .lead) else { return nil }
        return chat.appending(queryItems: [URLQueryItem(name: "lead", value: leadId)])
    }

    /// `consoleUrl` + `/chat` (or `/chat?task=<id>`), under the same origin rules as `taskURL`.
    static func chatURL(consoleUrl: String?, thread: ChatThread) -> URL? {
        guard let base = taskURL(consoleUrl: consoleUrl, taskId: "chat"),
              var c = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
        // The browser expects a Mac path. Never open the central thread for an opaque project id.
        if case .project = thread { return nil }
        c.path = "/chat"
        if case .task(let id) = thread {
            guard id.range(of: #"^[A-Za-z0-9_-]{1,128}$"#, options: .regularExpression) != nil else { return nil }
            c.queryItems = [URLQueryItem(name: "task", value: id)]
        }
        // An earlier conversation opens read only on the Mac too.
        if case .past(let id) = thread { c.queryItems = [URLQueryItem(name: "past", value: String(id))] }
        return c.url
    }
}

// MARK: - Reply text

/// A reply split into prose and fenced code blocks. Prose keeps inline markdown (rendered link-free by CompanionText);
/// list markers and headings are turned into plain text forms here.
public enum ChatMarkdown {
    public enum Block: Equatable, Sendable {
        case prose(String)
        case code(language: String?, text: String)
    }

    public static func blocks(_ text: String, page: Bool = false) -> [Block] {
        var fence: PageCitations.Fence?
        var blocks: [Block] = []
        var prose: [String] = []
        var code: [String]? = nil
        var language: String? = nil
        func flushProse() {
            let joined = prose.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !joined.isEmpty { blocks.append(.prose(joined)) }
            prose = []
        }
        let source = page ? text.replacingOccurrences(of: "\r\n", with: "\n") : text
        for raw in source.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            let marker = page ? PageCitations.Fence(raw) : nil
            let boundary = fence.map { marker?.closes($0) == true } ?? (marker != nil)
            if page ? boundary : line.hasPrefix("```") {
                if let open = code {
                    blocks.append(.code(language: language, text: open.joined(separator: "\n")))
                    code = nil
                    language = nil
                    fence = nil
                } else {
                    flushProse()
                    fence = marker
                    let tag = marker?.info ?? line.dropFirst(3).trimmingCharacters(in: .whitespaces)
                    language = tag.isEmpty ? nil : tag
                    code = []
                }
                continue
            }
            if code != nil {
                code!.append(raw)
            } else {
                let shown = proseLine(raw)
                // A heading on a Page starts a new paragraph even when the line above it touches it.
                if page, shown != raw, line.hasPrefix("#"), prose.last?.isEmpty == false { prose.append("") }
                prose.append(shown)
            }
        }
        // An unclosed fence (a reply still streaming) shows as code so far.
        if let open = code { blocks.append(.code(language: language, text: open.joined(separator: "\n"))) }
        flushProse()
        return blocks
    }

    private static func proseLine(_ raw: String) -> String {
        let indent = raw.prefix { $0 == " " }
        let body = raw.dropFirst(indent.count)
        if body.hasPrefix("- ") || body.hasPrefix("* ") || body.hasPrefix("+ ") {
            return String(indent) + "• " + body.dropFirst(2)
        }
        if let range = body.range(of: #"^#{1,6} "#, options: .regularExpression) {
            return "**" + body[range.upperBound...] + "**"
        }
        return raw
    }
}

/// The presenting screen owns the watch. A late disappearance of a replaced screen
/// must not close its successor. A sheet that leaves the screen mounted changes nothing.
public struct ChatWatchLifetime: Sendable {
    private var screens: Set<UUID> = []
    private var foreground = true
    public init() {}
    public var active: Bool { foreground && !screens.isEmpty }
    public mutating func appeared(_ id: UUID) { screens.insert(id) }
    public mutating func disappeared(_ id: UUID) { screens.remove(id) }
    public mutating func setForeground(_ value: Bool) { foreground = value }
}

/// Seconds before a chat watch is tried again: at once after a drop, then slower while the Mac keeps refusing.
public struct ChatWatchRetry: Sendable {
    private var wait = 1
    public init() {}
    public mutating func next() -> Int {
        defer { wait = min(wait * 2, 15) }
        return wait
    }
    public mutating func reset() { wait = 1 }
}

/// A silent model step needs at most one recovery read and reattach. The initial
/// reconciliation and replay of the same snapshot do not rearm it.
public struct ChatWatchFreshness: Sendable {
    private var last: ChatTurnSnapshot?
    private var since: ContinuousClock.Instant?
    private var recovered = false
    public init() {}
    public mutating func needsRecovery(busy: Bool, live: ChatTurnSnapshot?, now: ContinuousClock.Instant) -> Bool {
        guard busy || live != nil else { self = Self(); return false }
        if since == nil || last?.turn != live?.turn || last?.text != live?.text || last?.steps != live?.steps
            || last?.stepStartedAt != live?.stepStartedAt || last?.status != live?.status || last?.done != live?.done
            || last?.work != live?.work {
            last = live
            since = now
            recovered = false
        }
        guard !recovered, let since, now - since >= .seconds(5) else { return false }
        recovered = true
        return true
    }
}
