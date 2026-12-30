import enum ToolrollShared.HomeSample
import struct ToolrollShared.CrewCall
import struct ToolrollShared.CrewResult
import struct ToolrollShared.TaskRecovery
import Foundation
import CryptoKit

// A retry must replay the signed submission. A fresh challenge can fail once the first call has committed.
@MainActor
public final class SignedSubmissions {
    public struct Submission: Sendable {
        public let challenge: String
        public let assertion: WebAuthnAssertion
        public let key: String
    }
    private var pending: [Data: Submission] = [:]

    public init() {}

    private func identity<Request: Encodable>(_ request: Request) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return Data(SHA256.hash(data: try encoder.encode(request)))
    }

    public func submit<Request: Encodable, Result: Sendable>(
        _ request: Request, key: String = UUID().uuidString.lowercased(),
        allowSession: () -> Bool = { true },
        challenge: () async throws -> ApprovalChallengeResponse,
        confirm: (ApprovalChallengeResponse) async throws -> WebAuthnAssertion,
        send: (Submission) async throws -> Result
    ) async throws -> Result {
        let identity = try identity(request)
        let retry = pending[identity]
        if let retry, retry.assertion != .session || allowSession() {
            do { return try await deliver(retry, identity: identity, send: send) }
            catch let rpc as CompanionRPCError where retry.assertion == .session && rpc.code == ApprovalCopy.stepUpRequired {
                try Task.checkCancellation()
            }
        }
        let proof = try await challenge()
        var attempt = retry == nil ? key : UUID().uuidString.lowercased()
        return try await PhoneWriteGate.submit(retry == nil && allowSession() ? proof : proof.requiringLiveProof, confirm: confirm) { assertion in
            guard assertion != .session || allowSession() else { throw CancellationError() }
            // The Mac settles a session refusal under its key. Live proof needs a new one.
            defer { attempt = UUID().uuidString.lowercased() }
            let submission = Submission(challenge: proof.challenge, assertion: assertion, key: attempt)
            return try await deliver(submission, identity: identity, send: send)
        }
    }

    public func run<Request: Encodable, Result: Sendable>(
        _ request: Request, key: String = UUID().uuidString.lowercased(),
        sign: () async throws -> (String, WebAuthnAssertion),
        send: (Submission) async throws -> Result
    ) async throws -> Result {
        let identity = try identity(request)
        let submission: Submission
        if let retry = pending[identity] {
            submission = retry
        } else {
            let (challenge, assertion) = try await sign()
            submission = Submission(challenge: challenge, assertion: assertion, key: key)
        }
        return try await deliver(submission, identity: identity, send: send)
    }

    private func deliver<Result: Sendable>(_ submission: Submission, identity: Data,
        send: (Submission) async throws -> Result) async throws -> Result {
        pending[identity] = submission
        do {
            let result = try await send(submission)
            pending[identity] = nil
            return result
        } catch {
            if !ApprovalKeyLedger.outcomeUnknownToPhone(error) && (error as? CompanionRPCError)?.code != ApprovalCopy.outcomeUnknown {
                pending[identity] = nil
            }
            throw error
        }
    }
}

public struct TaskResponse: Encodable, Sendable {
    public let task: String
    public let action: String
    let verb = "flow"
    let run: Int?
    let target: Int
    let digest: String
    let note: String?
    var challenge: String?
    var assertion: WebAuthnAssertion?
    var idempotencyKey: String?
    /// The answer again, when the person typed all of it here (TaskSteerRequest.typed). Sent with the answer, never with the challenge.
    var typed: String?

    /// `typed`: only for a Mac that lists `TaskChat.feature`.
    public init(task: String, question: AgentQuestion, answer: String, typed: Bool = false) {
        self.task = task
        action = "task-reply"
        target = question.id
        run = question.run
        digest = question.digest
        note = answer.trimmingCharacters(in: .whitespacesAndNewlines)
        self.typed = typed ? note : nil
    }

    public init(task: String, recheck: StepCards.StopCheck) {
        self.task = task
        action = "check-stop"
        target = recheck.run
        run = nil
        digest = recheck.digest
        note = nil
    }

    public init(task: String, hold: Int, digest: String) {
        self.task = task
        action = "release-hold"
        target = hold
        run = nil
        self.digest = digest
        note = nil
    }

    public func matches(_ request: ApprovalChallengeResponse) -> Bool {
        let hash = SHA256.hash(data: Data((note ?? "").utf8)).map { String(format: "%02x", $0) }.joined()
        guard let binding = request.binding, request.freshApproved == false, request.verb == verb else { return false }
        return binding.verb == verb && binding.action == action && binding.taskId == task && binding.runId == run
            && binding.target == target && binding.sawDigest == digest && binding.noteHash == hash
    }
}

/// One copy of the exact fields for the challenge, the confirmation and any receipt retry.
public struct TaskChange: Sendable {
    fileprivate struct Fields: Encodable, Sendable {
        let task: String
        var stamp, source, goal, paths, exclusions, note, head, digest: String?
        var finding, round, run: Int?
        var requirements: [String]?
        var verb, action, idempotencyKey, challenge: String?
        var target: String?
        var assertion: WebAuthnAssertion?
    }

    fileprivate let method: String
    fileprivate var fields: Fields

    public init(archive task: String, stamp: String) {
        method = "task.archive"
        fields = Fields(task: task, stamp: stamp)
    }

    public init(_ edit: TaskRecovery) throws {
        let request = edit.request
        fields = Fields(task: request.task)
        switch request.kind {
        case "archive":
            method = "task.archive"
            fields.stamp = request.stamp
        case "initial":
            method = "task.plan"
            fields.digest = request.digest
        case "retry", "unlink", "recheck", "resume", "place", "route":
            method = "task.recover"
            fields.action = request.kind
            fields.target = edit.selection ?? request.target
            fields.digest = request.digest
        case "plan":
            method = "task.plan"
            fields.source = request.source
        case "scope":
            method = "task.scope"
            fields.source = request.source
            fields.goal = edit.goal
            fields.paths = edit.paths
            fields.exclusions = edit.exclusions
            fields.requirements = edit.requirements
        case "finding":
            method = "finding.close"
            fields.finding = request.finding
            fields.round = request.round
            fields.run = request.run
            fields.head = request.head
            fields.digest = request.digest
            fields.note = edit.note
        default: throw ApprovalLocalRefusal("Refresh the task and try again.")
        }
    }

    func matches(_ request: ApprovalChallengeResponse) throws -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let digest = SHA256.hash(data: try encoder.encode(fields)).map { String(format: "%02x", $0) }.joined()
        guard let binding = request.binding, request.verb == "flow", !request.challenge.isEmpty,
              request.freshApproved == false else { return false }
        return binding.verb == request.verb && binding.action == method && binding.taskId == fields.task && binding.sawDigest == digest
    }

    public func confirmed(_ request: ApprovalChallengeResponse, assertion: WebAuthnAssertion) -> Self {
        var copy = self
        copy.fields.challenge = request.challenge
        copy.fields.assertion = assertion
        return copy
    }
}

extension LiveCompanionSource {
    public func taskChallenge(_ response: TaskResponse) async throws -> ApprovalChallengeResponse {
        var asked = response
        asked.typed = nil
        return try await client.call("approval.challenge", params: asked)
    }

    public func respond(_ response: TaskResponse, challenge: String, assertion: WebAuthnAssertion, key: String) async throws {
        var signed = response
        signed.challenge = challenge
        signed.assertion = assertion
        signed.idempotencyKey = key
        let result: FlowActResponse = try await client.call("task.respond", params: signed)
        guard result.ok else { throw ApprovalLocalRefusal("Nothing changed. Try again.") }
    }
}

/// A source that predates work.v1 (a test double, an older build) says so instead of failing to build.
public extension CompanionDataSource {
    func workProjects() async throws -> WorkProjects { throw Self.workUnsupported }
    func readLink(project: String, url: String) async throws -> LinkPreview { throw Self.workUnsupported }
    func createTask(_ request: TaskCreateRequest) async throws -> TaskCreateResult { throw Self.workUnsupported }
    func reviseTask(_ request: TaskReviseRequest) async throws -> TaskReviseResult { throw Self.workUnsupported }
    func taskDiffFilePart(task: String, run: Int, file: Int, part: Int) async throws -> ResultDiffFilePart {
        ResultDiffFilePart(whole: try await taskDiffFile(task: task, run: run, file: file))
    }
    func taskDiffContext(task: String, run: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext { throw Self.workUnsupported }

    // MARK: Wave 2 Task Controls (`work.v2`) & Lead Cards (`chat.cards.v1`)
    func answerDecision(_ request: DecisionAnswerRequest) async throws -> DecisionAnswerResult { throw Self.workUnsupported }
    func unholdTask(_ request: TaskUnholdRequest) async throws -> TaskUnholdResult { throw Self.workUnsupported }
    func retryResult(task: String, run: Int, kind: String, ask: ResultAsk, key: String) async throws { throw Self.workUnsupported }
    func recoverTask(_ request: TaskRecovery, key: String) async throws { throw Self.workUnsupported }
    func requeueTask(_ request: TaskRequeueRequest) async throws -> TaskRequeueResult { throw Self.workUnsupported }
    func planTaskAgain(_ request: TaskPlanAgainRequest) async throws -> TaskPlanAgainResult { throw Self.workUnsupported }
    func steerTask(_ request: TaskSteerRequest) async throws -> TaskSteerResult { throw Self.workUnsupported }
    func stopTask(_ request: TaskStopRequest) async throws -> TaskStopResult { throw Self.workUnsupported }
    func replanTask(_ request: TaskReplanRequest) async throws -> TaskReplanResult { throw Self.workUnsupported }
    func declineTask(_ request: TaskDeclineRequest) async throws -> TaskDeclineResult { throw Self.workUnsupported }
    func confirmChatCard(_ request: ChatCardActRequest) async throws -> ChatCardConfirmResult { throw Self.workUnsupported }
    func dismissChatCard(_ request: ChatCardActRequest) async throws -> ChatCardDismissResult { throw Self.workUnsupported }

    static var workUnsupported: CompanionRPCError {
        CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to do this from your \(CompanionDeviceName.current).")
    }
}

// MARK: - Live

extension LiveCompanionSource {
    private struct NoParams: Encodable, Sendable {}

    private struct LinkParams: Encodable, Sendable {
        let project: String
        let url: String
    }

    private struct PartParams: Encodable, Sendable {
        let task: String
        let run: String
        let file: Int
        let part: Int
    }

    private struct ContextParams: Encodable, Sendable {
        let task: String
        let run: String
        let file: Int
        let from: Int
        let count: Int
    }

    public func workProjects() async throws -> WorkProjects {
        try await client.call("task.projects", params: NoParams())
    }

    public func readLink(project: String, url: String) async throws -> LinkPreview {
        try await client.call("task.link.read", params: LinkParams(project: project, url: url))
    }

    public func createTask(_ request: TaskCreateRequest) async throws -> TaskCreateResult {
        let reply: TaskCreateResult = try await client.call("task.create", params: request)
        guard (reply.queued == true && (reply.message ?? 0) > 0 && reply.project == request.project) || [reply.task, reply.flowHref].contains(where: { $0?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false }) else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Your Mac didn't confirm the task.")
        }
        return reply
    }

    public func reviseTask(_ request: TaskReviseRequest) async throws -> TaskReviseResult {
        try await client.call("task.revise", params: request)
    }

    public func taskDiffFilePart(task: String, run: Int, file: Int, part: Int) async throws -> ResultDiffFilePart {
        try await client.call("task.diff", params: PartParams(task: task, run: String(run), file: file, part: part))
    }

    public func taskDiffContext(task: String, run: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext {
        try await client.call("task.diff", params: ContextParams(task: task, run: String(run), file: file, from: from, count: count))
    }

    public func answerDecision(_ request: DecisionAnswerRequest) async throws -> DecisionAnswerResult {
        try await client.call("decision.answer", params: request)
    }

    public func unholdTask(_ request: TaskUnholdRequest) async throws -> TaskUnholdResult {
        try await client.call("task.unhold", params: request)
    }

    public func taskChangeChallenge(_ change: TaskChange) async throws -> ApprovalChallengeResponse {
        var fields = change.fields
        fields.verb = "flow"
        fields.action = change.method
        let request: ApprovalChallengeResponse = try await client.call("approval.challenge", params: fields)
        guard try change.matches(request) else { throw ApprovalLocalRefusal("The request changed. Review it again.") }
        return request
    }

    public func submit(_ change: TaskChange, key: String) async throws {
        struct Reply: Decodable, Sendable { let ok, planned: Bool? }
        var fields = change.fields
        fields.idempotencyKey = key
        let reply: Reply = try await client.call(change.method, params: fields)
        guard (change.method == "task.plan" ? reply.planned : reply.ok) == true else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Refresh to check whether the change was saved.")
        }
    }

    public func retryResult(task: String, run: Int, kind: String, ask: ResultAsk, key: String) async throws {
        struct Request: Encodable, Sendable {
            let task, kind, idempotencyKey: String
            let run: Int
            let head, digest, pass: String?
            let attempt: Int?
        }
        struct Reply: Decodable, Sendable { let ok: Bool }
        let request = Request(task: task, kind: kind, idempotencyKey: key, run: run, head: ask.head, digest: ask.digest, pass: ask.pass, attempt: ask.attempt)
        let reply: Reply = try await client.call("task.result.retry", params: request)
        guard reply.ok else { throw ApprovalLocalRefusal("Refresh the result and try again.") }
    }

    public func recoverTask(_ edit: TaskRecovery, key: String) async throws {
        try await submit(TaskChange(edit), key: key)
    }

    public func requeueTask(_ request: TaskRequeueRequest) async throws -> TaskRequeueResult {
        try await client.call("task.requeue", params: request)
    }

    public func planTaskAgain(_ request: TaskPlanAgainRequest) async throws -> TaskPlanAgainResult {
        try await client.call("task.plan", params: request)
    }

    public func steerTask(_ request: TaskSteerRequest) async throws -> TaskSteerResult {
        let reply: TaskSteerResult = try await client.call("task.steer", params: request)
        guard reply.task == request.task, reply.run == request.run, let id = reply.noteId, id > 0 else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Your Mac didn't confirm the note.")
        }
        return reply
    }

    public func stopTask(_ request: TaskStopRequest) async throws -> TaskStopResult {
        try await client.call("task.stop", params: request)
    }

    public func replanTask(_ request: TaskReplanRequest) async throws -> TaskReplanResult {
        try await client.call("task.replan", params: request)
    }

    public func declineTask(_ request: TaskDeclineRequest) async throws -> TaskDeclineResult {
        try await client.call("task.decline", params: request)
    }

    public func confirmChatCard(_ request: ChatCardActRequest) async throws -> ChatCardConfirmResult {
        try await client.call("chat.card.confirm", params: request)
    }

    public func dismissChatCard(_ request: ChatCardActRequest) async throws -> ChatCardDismissResult {
        try await client.call("chat.card.dismiss", params: request)
    }

    public func dismissHarnessProblem(_ request: HarnessProblemDismissRequest) async throws -> HarnessProblemDismissResult {
        try await client.call("harness_problem.dismiss", params: request)
    }
}

// MARK: - Demo (sample data: it reads, and says plainly that it can't file or send back)

extension DemoCompanionSource {
    static var demoCantWrite: CompanionRPCError {
        CompanionRPCError(code: CompanionRPCError.unsupported, message: "The demo can't file tasks or send work back. Pair with your Mac to try it.")
    }

    /// The demo's rows for one of its projects (matched by name, as its fixtures name projects).
    public func workRows(view: WorkView, cursor: String?, order: NeedsOrder, project: String?) async throws -> WorkRows {
        let all = try await workRows(view: view, cursor: cursor, order: order)
        guard let project, let name = try await workProjects().projects.first(where: { $0.id == project })?.name else { return all }
        let mine = { (path: String?) in path.map { ($0 as NSString).lastPathComponent == name } ?? false }
        let needs = all.needs.map { NeedGroup(key: $0.key, label: $0.label, count: $0.rows.filter { mine($0.project) }.count, rows: $0.rows.filter { mine($0.project) }) }
        let rows = all.rows.filter { mine($0.project) }
        return WorkRows(version: all.version, project: name, projectName: name, needsCount: needs.reduce(rows.filter { $0.rank == 0 }.count) { $0 + $1.count }, groups: all.groups,
                        rows: rows, needs: needs, next: nil, room: all.room, spend: all.spend, limits: all.limits)
    }

    /// The projects the demo's own work names (its tasks and asks), so the picker lists what the rows show.
    public func workProjects() async throws -> WorkProjects {
        let all = try CompanionDemoFixtures.workRows()
        let named = all.rows.compactMap(\.project) + all.needs.flatMap(\.rows).compactMap(\.project) + [CompanionDemoFlow.need.project].compactMap { $0 }
        let names = Set(named.map { ($0 as NSString).lastPathComponent }).sorted()
        return WorkProjects(canCreate: true, problem: nil, projects: names.enumerated().map { index, name in
            WorkProject(id: String(format: "p%016d", index + 1), name: name)
        })
    }

    public func readLink(project: String, url: String) async throws -> LinkPreview { throw Self.demoCantWrite }
    public func createTask(_ request: TaskCreateRequest) async throws -> TaskCreateResult {
        #if DEBUG
        if HomeSample.current == .leadTask, request.preset == nil, request.planning == nil {
            var made = TaskCreateResult(task: nil, title: nil, planning: false, replayed: false)
            (made.queued, made.message, made.project) = (true, 1, request.project)
            return made
        }
        if HomeSample.current == .quiet, request.title == "Show live output for a running build", request.preset == nil {
            return TaskCreateResult(task: CompanionDemoFixtures.runningTask, title: request.title, planning: request.planFirst, replayed: false)
        }
        #endif
        throw Self.demoCantWrite
    }
    public func reviseTask(_ request: TaskReviseRequest) async throws -> TaskReviseResult { throw Self.demoCantWrite }

    public func taskDiffFilePart(task: String, run: Int, file: Int, part: Int) async throws -> ResultDiffFilePart {
        guard part == 0 else { throw CompanionRPCError(code: CompanionRPCError.notFound, message: "No such part of this file.") }
        return ResultDiffFilePart(whole: try await taskDiffFile(task: task, run: run, file: file))
    }

    public func taskDiffContext(task: String, run: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "The demo has only the changed lines.")
    }

    public func answerDecision(_ request: DecisionAnswerRequest) async throws -> DecisionAnswerResult {
        await DemoChatBook.shared.settleQuestion(request.decision)
        return DecisionAnswerResult(decision: request.decision, choice: request.choice, label: nil, task: nil, replayed: false)
    }

    public func unholdTask(_ request: TaskUnholdRequest) async throws -> TaskUnholdResult {
        TaskUnholdResult(task: request.task, released: true, replayed: false)
    }

    public func requeueTask(_ request: TaskRequeueRequest) async throws -> TaskRequeueResult {
        TaskRequeueResult(task: request.task, requeued: true, noteFiled: request.note != nil, replayed: false)
    }

    public func planTaskAgain(_ request: TaskPlanAgainRequest) async throws -> TaskPlanAgainResult {
        TaskPlanAgainResult(task: request.task, planned: true, replayed: false)
    }

    public func steerTask(_ request: TaskSteerRequest) async throws -> TaskSteerResult {
        TaskSteerResult(task: request.task, run: request.run, noteId: 1, replayed: false)
    }

    public func stopTask(_ request: TaskStopRequest) async throws -> TaskStopResult {
        TaskStopResult(task: request.task, run: request.run, stopping: true, repeated: false, replayed: false)
    }

    public func replanTask(_ request: TaskReplanRequest) async throws -> TaskReplanResult {
        TaskReplanResult(task: request.task, planning: true, noteId: 1, replayed: false)
    }

    public func declineTask(_ request: TaskDeclineRequest) async throws -> TaskDeclineResult {
        TaskDeclineResult(task: request.task, declined: true, replayed: false)
    }

    #if DEBUG
    public func crewChat(_ request: CrewCall) async throws -> CrewResult {
        guard request.method == "crew.answer.change", let card = request.params.card, let words = request.params.answer else { throw URLError(.unsupportedURL) }
        try await DemoChatBook.shared.change(card, to: words)
        return CrewResult()
    }
    #endif

    public func confirmChatCard(_ request: ChatCardActRequest) async throws -> ChatCardConfirmResult {
        #if DEBUG
        await DemoChatBook.shared.confirm(request.card)
        #endif
        return ChatCardConfirmResult(card: request.card, ok: true, state: "confirmed", said: "Confirmed in demo.", task: nil, replayed: false)
    }

    public func dismissChatCard(_ request: ChatCardActRequest) async throws -> ChatCardDismissResult {
        ChatCardDismissResult(card: request.card, dismissed: true, replayed: false)
    }
}
