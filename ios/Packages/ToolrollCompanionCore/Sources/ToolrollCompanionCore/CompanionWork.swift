import struct ToolrollShared.TaskRecovery
import Foundation
import struct ToolrollShared.JobSetup
import struct ToolrollShared.FeedbackNote

/// Starting work and sending a result back from the phone (`work.v1`, src/companion/work.ts). Both end at a person's
/// approval on the Mac's terms: a new task waits for its plan's yes, and a send-back files one revision that plans
/// afresh. Nothing here approves.
public enum WorkFeature {
    public static let flag = "work.v1"
    public static let v2Flag = "work.v2"
}

public enum WorkLimits {
    /// The task's title (src/task-text.ts TASK_TEXT_LIMITS.title).
    public static let titleChars = 200
    /// The description (the goal; TEXT_LIMITS.goal).
    public static let descriptionChars = 8_000
    /// One comment or the overall note (TEXT_LIMITS.note).
    public static let noteChars = FeedbackNote.limit
    /// Comments one send-back carries.
    public static let comments = 50
    /// Lines one "show more" asks for (DIFF_CONTEXT_MAX).
    public static let contextLines = EngineAPIConstants.diffContextMax
}

public struct WorkProject: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// `task.projects`: where the account may file; `problem` says why it can't (a viewer, no projects).
public struct WorkProjects: Codable, Equatable, Sendable {
    public let canCreate: Bool
    public let problem: String?
    public let projects: [WorkProject]

    public init(canCreate: Bool, problem: String?, projects: [WorkProject]) {
        self.canCreate = canCreate
        self.problem = problem
        self.projects = projects
    }
}

/// `task.link.read`: an issue or pull request read through the Mac's own gh. Written outside Toolroll.
public struct LinkPreview: Codable, Equatable, Sendable {
    public let url: String
    public let kind: String
    public let number: Int
    public let title: String
    public let body: String
    public let bodyTruncated: Bool?
    public let author: String?
    /// The pull request's head as read; the filing names it, and a head that moved since is refused.
    public let head: String?

    public var isPull: Bool { kind == "pull" }
    public var label: String { "\(isPull ? "Pull request" : "Issue") #\(number)" }

    public init(url: String, kind: String, number: Int, title: String, body: String, bodyTruncated: Bool?, author: String?, head: String?) {
        self.url = url
        self.kind = kind
        self.number = number
        self.title = title
        self.body = body
        self.bodyTruncated = bodyTruncated
        self.author = author
        self.head = head
    }
}

/// What one New task tap sends. `idempotencyKey` is made on the tap and reused for every retry of that tap.
public struct TaskCreateRequest: Codable, Equatable, Sendable {
    public struct Link: Codable, Equatable, Sendable {
        public let url: String
        public let head: String?

        public init(url: String, head: String?) {
            self.url = url
            self.head = head
        }
    }

    public let project: String
    public let title: String?
    public let description: String?
    public let planFirst: Bool
    public let preset: String?
    public var planning, communication: String?
    public let link: Link?
    public let idempotencyKey: String

    public init(project: String, title: String?, description: String?, planFirst: Bool, preset: String? = nil, link: Link?, idempotencyKey: String) {
        self.project = project
        self.title = title
        self.description = description
        self.planFirst = planFirst
        self.preset = preset
        self.link = link
        self.idempotencyKey = idempotencyKey
    }

    /// The same request with another key (only a new tap makes one).
    public func with(key: String) -> TaskCreateRequest {
        var copy = TaskCreateRequest(project: project, title: title, description: description, planFirst: planFirst, preset: preset, link: link, idempotencyKey: key)
        copy.planning = planning
        copy.communication = communication
        return copy
    }

    /// Whether two requests ask for the same thing (the key aside): an unchanged retry reuses its key.
    public func sameAsk(_ other: TaskCreateRequest) -> Bool { with(key: "") == other.with(key: "") }
}

public struct TaskCreateResult: Codable, Equatable, Sendable {
    /// The task filed. None when a workflow was started: its steps file their own, and `flowHref` opens the run.
    public let task: String?
    public let title: String?
    public let planning: Bool
    public let replayed: Bool
    public let preset: String?
    public let flow: Int?
    public let card: Int?
    public let flowHref: String?
    public var queued: Bool?
    public var message: Int?
    public var project: String?
    public var setup: JobSetup?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        queued = try c.decodeIfPresent(Bool.self, forKey: .queued)
        task = try c.decodeIfPresent(String.self, forKey: .task)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        planning = try queued == true ? false : c.decode(Bool.self, forKey: .planning)
        replayed = try c.decode(Bool.self, forKey: .replayed)
        preset = try c.decodeIfPresent(String.self, forKey: .preset)
        flow = try c.decodeIfPresent(Int.self, forKey: .flow)
        card = try c.decodeIfPresent(Int.self, forKey: .card)
        flowHref = try c.decodeIfPresent(String.self, forKey: .flowHref)
        if queued == true {
            message = try c.decode(Int.self, forKey: .message)
            project = try c.decode(String.self, forKey: .project)
            setup = try c.decodeIfPresent(JobSetup.self, forKey: .setup)
        }
    }

    public init(
        task: String?,
        title: String?,
        planning: Bool,
        replayed: Bool,
        preset: String? = nil,
        flow: Int? = nil,
        card: Int? = nil,
        flowHref: String? = nil
    ) {
        self.task = task
        self.title = title
        self.planning = planning
        self.replayed = replayed
        self.preset = preset
        self.flow = flow
        self.card = card
        self.flowHref = flowHref
    }
}

/// One comment on a changed line. `side`: `new` for a line as the result left it (added or unchanged), `old` for a
/// removed line (its old line number).
public struct ReviseComment: Codable, Equatable, Hashable, Sendable {
    public let path: String
    public let line: Int
    public let side: String
    public let note: String
    /// As `TaskSteerRequest.typed`.
    public let typed: String?

    public init(path: String, line: Int, side: String, note: String, typed: String? = nil) {
        self.typed = typed
        self.path = path
        self.line = line
        self.side = side
        self.note = note
    }
}

public struct FindingPin: Codable, Equatable, Sendable {
    let finding, round: Int
    let head, digest: String

    public init?(_ request: StepRecovery) {
        guard let finding = request.finding, let round = request.round, let head = request.head, let digest = request.digest else { return nil }
        self.finding = finding
        self.round = round
        self.head = head
        self.digest = digest
    }
}

public struct TaskReviseRequest: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int
    /// The terms the diff was read against (`ResultDiff.source`).
    public let source: String
    public let comments: [ReviseComment]
    public let note: String?
    public let idempotencyKey: String

    public let decision: FindingPin?
    /// As `TaskSteerRequest.typed`, for `note`.
    public let typed: String?

    public init(task: String, run: Int, source: String, comments: [ReviseComment], note: String?, idempotencyKey: String, decision: FindingPin? = nil, typed: String? = nil) {
        self.typed = typed
        self.decision = decision
        self.task = task
        self.run = run
        self.source = source
        self.comments = comments
        self.note = note
        self.idempotencyKey = idempotencyKey
    }

    public func with(key: String) -> TaskReviseRequest {
        TaskReviseRequest(task: task, run: run, source: source, comments: comments, note: note, idempotencyKey: key, decision: decision, typed: typed)
    }

    /// Marks what the person wrote in this app's own fields. `filledIn`: the app put something in the note, so none of the
    /// note counts. Only for a Mac that lists `TaskChat.feature`.
    public func typedHere(filledIn: Bool) -> TaskReviseRequest {
        TaskReviseRequest(task: task, run: run, source: source,
                          comments: comments.map { ReviseComment(path: $0.path, line: $0.line, side: $0.side, note: $0.note, typed: $0.note) },
                          note: note, idempotencyKey: idempotencyKey, decision: decision, typed: filledIn ? nil : note)
    }

    /// The same words about the same result. How they are marked doesn't count: a send whose outcome isn't known may have
    /// been made by an app that marked nothing, and sending it again under a new key would file it twice.
    public func sameAsk(_ other: TaskReviseRequest) -> Bool {
        func bare(_ one: TaskReviseRequest) -> TaskReviseRequest {
            TaskReviseRequest(task: one.task, run: one.run, source: one.source,
                              comments: one.comments.map { ReviseComment(path: $0.path, line: $0.line, side: $0.side, note: $0.note) },
                              note: one.note, idempotencyKey: "", decision: one.decision)
        }
        return bare(self) == bare(other)
    }
}

public struct TaskReviseResult: Codable, Equatable, Sendable {
    /// The revision's task: it plans afresh and waits for its plan's approval.
    public let task: String
    public let planning: Bool
    public let notes: Int
    public let replayed: Bool
}

/// One part of a file's hunks (`task.diff {file, part}`). A hunk cut between parts appears in both under its header;
/// `continues` says this part's first hunk goes on from the last part's.
public struct ResultDiffFilePart: Codable, Equatable, Sendable {
    public let version: Int
    public let task: String
    public let run: Int
    public let file: ResultDiffFileBody
    public let linesTruncated: Bool
    public let part: Int?
    public let parts: Int?
    public let continues: Bool?
    public let snapshot: String?

    public init(version: Int, task: String, run: Int, file: ResultDiffFileBody, linesTruncated: Bool, part: Int?, parts: Int?, continues: Bool?) {
        self.version = version
        self.task = task
        self.run = run
        self.file = file
        self.linesTruncated = linesTruncated
        self.part = part
        self.parts = parts
        self.continues = continues
        self.snapshot = nil
    }

    public init(whole: ResultDiffFile) {
        self.init(version: whole.version, task: whole.task, run: whole.run, file: whole.file, linesTruncated: whole.linesTruncated, part: 0, parts: 1, continues: false)
    }
}

/// Lines a hunk hides (`task.diff {file, from, count}`), read by the Mac at the result's own commit.
public struct ResultDiffContext: Codable, Equatable, Sendable {
    public struct Line: Codable, Equatable, Sendable {
        /// The line's number in the file as the result left it (the Mac's `newLine`).
        public let line: Int
        public let text: String

        enum CodingKeys: String, CodingKey {
            case line = "newLine"
            case text
        }
    }

    public let version: Int
    public let task: String
    public let run: Int
    public let file: Int
    public let from: Int
    public let snapshot: String?
    public let lines: [Line]
    public let lineCount: Int?
    public let problem: String?
}

/// A file's hunks joined from its parts, in order.
public struct DiffFileAssembly: Equatable, Sendable {
    public private(set) var body: ResultDiffFileBody?
    public private(set) var parts: Int?
    public private(set) var snapshot: String?
    public private(set) var received: Int = 0
    public private(set) var linesTruncated = false

    public init() {}

    public var complete: Bool { parts.map { received >= $0 } ?? false }
    public var nextPart: Int? { complete || parts == nil && received > 0 ? nil : received }

    /// Adds the next part (parts arrive in order; anything else is ignored).
    public mutating func add(_ part: ResultDiffFilePart) {
        let index = part.part ?? 0
        let total = part.parts ?? 1
        guard index == nextPart, total > index, total <= 10_000,
              parts == nil || (total == parts && snapshot == part.snapshot && body?.file == part.file.file &&
                               body?.path == part.file.path && body?.oldPath == part.file.oldPath) else { return }
        if part.continues == true {
            guard let header = body?.hunks.last?.header, header == part.file.hunks.first?.header else { return }
        }
        snapshot = part.snapshot
        received += 1
        parts = part.parts ?? 1
        linesTruncated = linesTruncated || part.linesTruncated
        guard var joined = body else {
            body = part.file
            return
        }
        var hunks = joined.hunks
        var incoming = part.file.hunks
        if part.continues == true, let last = hunks.last, let first = incoming.first, first.header == last.header {
            hunks[hunks.count - 1] = DiffHunk(header: last.header, lines: last.lines + first.lines)
            incoming.removeFirst()
        }
        hunks.append(contentsOf: incoming)
        joined = ResultDiffFileBody(file: joined.file, path: joined.path, oldPath: joined.oldPath, meta: joined.meta, hunks: hunks, lineCount: joined.lineCount)
        body = joined
    }
}

/// Words from the Mac that were written for its terminal or browser ("Press w…", a key to press) never reach the phone
/// as they are: a key hint becomes where to look instead.
public enum DiffPhoneCopy {
    public static func problem(_ words: String) -> String {
        guard let range = words.range(of: #"\s*Press [^.]*\."#, options: .regularExpression) else { return words }
        return words.replacingCharacters(in: range, with: " Open the full result to see the rest.").trimmingCharacters(in: .whitespaces)
    }
}

// MARK: - Wave 2 Task Controls (`work.v2`)

public struct DecisionAnswerRequest: Codable, Equatable, Sendable {
    public let decision: Int
    public let choice: String
    public let note: String?
    public let confirm: Bool?
    public let idempotencyKey: String

    public init(decision: Int, choice: String, note: String? = nil, confirm: Bool? = nil, idempotencyKey: String) {
        self.decision = decision
        self.choice = choice
        self.note = note
        self.confirm = confirm
        self.idempotencyKey = idempotencyKey
    }
}

public struct DecisionAnswerResult: Codable, Equatable, Sendable {
    public let decision: Int
    public let choice: String
    public let label: String?
    public let task: String?
    public let replayed: Bool?
}

public struct TaskUnholdRequest: Codable, Equatable, Sendable {
    public let task: String
    public let hold: Int?
    public let idempotencyKey: String

    public init(task: String, hold: Int? = nil, idempotencyKey: String) {
        self.task = task
        self.hold = hold
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskUnholdResult: Codable, Equatable, Sendable {
    public let task: String
    public let released: Bool
    public let replayed: Bool?
}

public struct TaskRequeueRequest: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int?
    public let digest: String?
    public let note: String?
    public let idempotencyKey: String

    public init(task: String, run: Int? = nil, digest: String? = nil, note: String? = nil, idempotencyKey: String) {
        self.task = task
        self.run = run
        self.digest = digest
        self.note = note
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskRequeueResult: Codable, Equatable, Sendable {
    public let task: String
    public let requeued: Bool
    public let noteFiled: Bool?
    public let replayed: Bool?
}

public struct TaskPlanAgainRequest: Codable, Equatable, Sendable {
    public let task: String
    public let incident: Int
    public let idempotencyKey: String

    public init(task: String, incident: Int, idempotencyKey: String) {
        self.task = task
        self.incident = incident
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskPlanAgainResult: Codable, Equatable, Sendable {
    public let task: String
    public let planned: Bool
    public let replayed: Bool?
}

public struct TaskSteerRequest: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int?
    public let note: String
    public let idempotencyKey: String
    /// The words the person typed or dictated in this app's own field. Nil when anything else may be in them, and for a Mac
    /// that doesn't list `TaskChat.feature`: it refuses a key it doesn't know.
    public let typed: String?

    public init(task: String, run: Int? = nil, note: String, idempotencyKey: String, typed: String? = nil) {
        self.task = task
        self.run = run
        self.note = note
        self.idempotencyKey = idempotencyKey
        self.typed = typed
    }
}

/// `task.replan`: send an unstarted, unapproved plan back with feedback. This never approves a build.
public struct TaskReplanRequest: Codable, Equatable, Sendable {
    public let task: String
    public let note: String
    public let idempotencyKey: String

    public init(task: String, note: String, idempotencyKey: String) {
        self.task = task
        self.note = note
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskReplanResult: Codable, Equatable, Sendable {
    public let task: String
    public let planning: Bool
    public let noteId: Int
    public let replayed: Bool?
}

/// `task.decline`: cancel an unstarted, unapproved task with a reason of at most 500 characters.
public struct TaskDeclineRequest: Codable, Equatable, Sendable {
    public let task: String
    public let note: String
    public let idempotencyKey: String

    public init(task: String, note: String, idempotencyKey: String) {
        self.task = task
        self.note = note
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskDeclineResult: Codable, Equatable, Sendable {
    public let task: String
    public let declined: Bool
    public let replayed: Bool?
}

public struct TaskSteerResult: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int?
    public let noteId: Int?
    public let replayed: Bool?
}

/// The exact params for `task.pause` and a live `task.resume` (src/companion/work.ts taskControl): a JSON-number `run`
/// and no Gate 2 fields, so the Mac routes a live resume to the pause path, not the stopped-attempt resume.
public struct TaskPauseRequest: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int
    public let idempotencyKey: String

    public init(task: String, run: Int, idempotencyKey: String) {
        self.task = task
        self.run = run
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskStopRequest: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int
    public let idempotencyKey: String

    public init(task: String, run: Int, idempotencyKey: String) {
        self.task = task
        self.run = run
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskStopResult: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int
    public let stopping: Bool
    public let repeated: Bool?
    public let replayed: Bool?
}

// MARK: - One idempotency key per user action

/// A person's act on a Work route or a card, by what it acts on. Two taps on the same thing are the same action (a retry
/// keeps its key); anything that changes what is sent (another hold, choice, note, run or card) is another action.
public enum WorkAction: Hashable, Sendable {
    case answer(decision: Int, choice: String, note: String?, confirm: Bool)
    case filing(task: String, stamp: String, operation: TaskFiling)
    case archiveListItem(String)
    case unhold(task: String, hold: Int?)
    case recover(TaskRecovery)
    case resultRetry(task: String, run: Int, kind: String, ask: ResultAsk)
    case requeue(task: String, run: Int?, digest: String?, note: String?)
    case plan(task: String, incident: Int)
    case replan(task: String, note: String?)
    case decline(task: String, note: String?)
    case steer(task: String, run: Int?, note: String)
    case stop(task: String, run: Int)
    /// Pausing or resuming a running build (`task.pause` / `task.resume` with `{task, run, idempotencyKey}`).
    case pause(task: String, run: Int)
    case liveResume(task: String, run: Int)
    case directStart(card: Int, stamp: String)
    /// `stamp`: the message's digest. Its words may hold a key, so they aren't kept while an answer is awaited.
    case directSend(thread: String, stamp: String)
    case cardConfirm(card: Int)
    case cardDismiss(card: Int)
    /// Settling an approval card whose passkey act went through.
    case cardSettle(card: Int)
}

/// One key per user action, from the tap until the Mac gives a definite answer (as `chat.send` and `task.create` keep
/// theirs). An unclear answer (the socket closed, the call timed out, the Mac says it's still running) keeps the key, so
/// the automatic retry — and the person's next tap of the same action — is the same request and the Mac replays what
/// happened instead of acting twice. Success, a definite refusal, or the person cancelling drops it.
@MainActor
public final class ActionKeyLedger<Action: Hashable & Sendable> {
    private var keys: [Action: String] = [:]
    private var requests: [Action: Any] = [:]
    /// Sent, with no clear answer: it may have gone through. Only the Mac's answer to the same key ends that.
    private var unclear: Set<Action> = []
    private let mint: () -> String

    public init(mint: @escaping () -> String = { UUID().uuidString.lowercased() }) {
        self.mint = mint
    }

    /// The action's key: the one kept from an unclear attempt, or a new one.
    public func key(for action: Action) -> String {
        if let key = keys[action] { return key }
        let key = mint()
        keys[action] = key
        return key
    }

    public func pendingKey(for action: Action) -> String? { keys[action] }

    /// The key an act would go with. It isn't kept until the act is sent, so what never left doesn't look unanswered.
    public func nextKey(for action: Action) -> String { keys[action] ?? mint() }

    fileprivate func request(for action: Action) -> Any? { requests[action] }
    fileprivate func keep(_ request: Any, for action: Action) { requests[action] = request }

    /// Puts back a key a refusal dropped when that refusal wrote nothing (the Mac's "unlock approvals first"): the same
    /// act, sent again after the unlock, keeps its key.
    public func restore(_ action: Action, key: String) { keys[action] = key }

    /// The attempt ended: forget the key unless the outcome is unknown to the phone. What ended before anything was sent
    /// (a cancel, a refusal of the phone's own, "unlock approvals first") forgets a new key, never one kept from an
    /// unclear try: that one may have gone through, and a new key would do it twice.
    public func settle(_ action: Action, error: Error?) {
        if let error {
            let cancelled = error is CancellationError
            if !cancelled, ApprovalKeyLedger.outcomeUnknownToPhone(error) { unclear.insert(action); return }
            let unsent = cancelled || error is ApprovalLocalRefusal || error is CompanionMacRoutingError
                || (error as? CompanionRPCError)?.code == ApprovalCopy.stepUpRequired
            if unsent, unclear.contains(action) { return }
        }
        unclear.remove(action)
        keys[action] = nil
        requests[action] = nil
    }
}

public extension ActionKeyLedger where Action == WorkAction {
    func settleArchivedItems(in lists: ListPreferences) {
        for case .archiveListItem(let id) in keys.keys where lists[id] == .archived {
            settle(.archiveListItem(id), error: nil)
        }
    }
}

public enum ActionRetry {
    /// For an act whose request is read from the Mac first. It is read once: a try after an unclear answer sends the same
    /// request with the same key, so the Mac recognizes it even when the first try changed what it would read now.
    @MainActor
    public static func run<Action: Hashable & Sendable, Request: Sendable, T>(
        _ action: Action, keys: ActionKeyLedger<Action>, attempts: Int = 3, pause: Duration = .seconds(1),
        prepare: () async throws -> Request, work: (String, Request) async throws -> T
    ) async throws -> T {
        let request: Request
        if let kept = keys.request(for: action) as? Request { request = kept } else {
            do { request = try await prepare() } catch {
                guard !(error is CancellationError), ApprovalKeyLedger.outcomeUnknownToPhone(error) else { throw error }
                throw ApprovalLocalRefusal("Your Mac didn’t answer. Nothing was sent.")
            }
            keys.keep(request, for: action)
        }
        return try await run(action, keys: keys, attempts: attempts, pause: pause) { key in try await work(key, request) }
    }

    /// Runs `work` with the action's key. An unclear answer is tried again with the same key, up to `attempts` tries in
    /// all; whatever ends it settles the key (kept only if the outcome is still unknown).
    @MainActor
    public static func run<Action: Hashable & Sendable, T>(
        _ action: Action, keys: ActionKeyLedger<Action>, attempts: Int = 3, pause: Duration = .seconds(1),
        work: (String) async throws -> T
    ) async throws -> T {
        var tries = 0
        while true {
            tries += 1
            do {
                let value = try await work(keys.key(for: action))
                keys.settle(action, error: nil)
                return value
            } catch {
                let unclear = !(error is CancellationError) && ApprovalKeyLedger.outcomeUnknownToPhone(error)
                if unclear && tries < attempts {
                    keys.settle(action, error: error)
                    if pause > .zero { try await Task.sleep(for: pause) }
                    continue
                }
                keys.settle(action, error: error)
                throw error
            }
        }
    }
}

public extension WorkAction {
    /// The acts the Mac lets ride this phone's approvals window (re-proved in the write): an unhold and an answer that
    /// can't be undone. They wait for any lock owed to the Mac to be confirmed first (AppState.windowSafe).
    var ridesApprovalsWindow: Bool {
        switch self {
        case .recover(let edit): return edit.request.kind != "plan"
        case .unhold, .filing, .resultRetry: return true
        case .answer(_, _, _, let confirm): return confirm
        default: return false
        }
    }
}

/// A Home draft is free-form. Keep everything available for review in the existing filing form.
public struct HomeTaskPrompt {
    public let title: String
    public let details: String

    public init(_ text: String) {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let lines = words.split(maxSplits: 1, whereSeparator: \.isNewline)
        let first = lines.first ?? ""
        title = String(first.prefix(WorkLimits.titleChars))
        details = first.count > WorkLimits.titleChars ? words : String(lines.dropFirst().first ?? "")
    }

    /// What stays in the box once `sent` arrived: the words added since. One changed in the middle stays whole.
    public static func left(in draft: String, sent: String) -> String {
        guard draft.hasPrefix(sent) else { return draft }
        return String(draft.dropFirst(sent.count).drop { $0.isWhitespace })
    }
}

public struct DiffTextPage: Decodable, Sendable {
    public let run: Int
    public let file: Int?
    public let text: String
    public let next: String?
    public let truncated: Bool
}
