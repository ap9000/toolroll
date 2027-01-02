import struct ToolrollShared.AdviceRequest
import struct ToolrollShared.AdviceInbox
import struct ToolrollShared.LeadPins
import struct ToolrollShared.AlertTarget
import struct ToolrollShared.TaskRecovery
import enum ToolrollShared.SendSetup
import struct ToolrollShared.JobSetup
import Foundation
import notify
import os
import struct ToolrollShared.CrewCall
import struct ToolrollShared.CrewResult
import struct ToolrollShared.WorkflowList
import struct ToolrollShared.WorkflowEdit
import struct ToolrollShared.WorkflowInput
import struct ToolrollShared.WorkflowReview
import struct ToolrollShared.WorkflowResult
import struct ToolrollShared.WorkflowAsk
import struct ToolrollShared.WorkflowAskRead
import struct ToolrollShared.WorkflowSaid
import struct ToolrollShared.WorkflowTap
import struct ToolrollShared.WorkflowTapped
import struct ToolrollShared.AppearancePreference
import struct ToolrollShared.WhatsNew

public struct CompanionAlert: Decodable, Sendable {
    public let id: Int
    public let place: AlertTarget?
    public let task: String?
    public let destination: AlertTarget.TaskReply.Destination?

    private enum Keys: CodingKey { case id, task }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: Keys.self)
        let number = try values.decode(Int.self, forKey: .id)
        id = number
        if let raw = try values.decodeIfPresent(String.self, forKey: .task) {
            place = nil
            task = CompanionTaskId.valid(raw)
            destination = try AlertTarget.TaskReply(from: decoder).match(id: number, task: raw)
        } else {
            place = try AlertTarget(from: decoder)
            task = nil
            destination = nil
        }
    }

    init(_ target: AlertTarget) {
        id = target.id
        place = target
        task = nil
        destination = nil
    }
}

/// Where the app's Work, task, diff and live data come from. Demo and live share the Engine API shapes,
/// so every screen has one decode path and one rendering path.
public protocol CompanionDataSource: Sendable {
    func appearance(_ value: AppearancePreference?, migrate: Bool) async throws -> AppearancePreference
    func listPreferences() async throws -> ListPreferences
    func setListItem(_ item: String, state: ListState, key: String) async throws
    func fileTask(_ task: String, stamp: String, operation: TaskFiling, key: String) async throws
    func workRows(view: WorkView, cursor: String?) async throws -> WorkRows
    func alertTarget(_ id: Int) async throws -> AlertTarget?
    func lookupAlert(_ id: Int) async throws -> CompanionAlert?
    /// The same rows with what waits on the person in `order` (the Mac sorts and pages it; a cursor keeps its order).
    func workRows(view: WorkView, cursor: String?, order: NeedsOrder) async throws -> WorkRows
    /// The same rows for one project (`project`: a `task.projects` id; nil: every project).
    func workRows(view: WorkView, cursor: String?, order: NeedsOrder, project: String?) async throws -> WorkRows
    func taskSteps(task: String) async throws -> StepCards
    /// `task.conversation.read` (Macs that list `TaskChat.feature`): the task as a chat, the newest page or the one before `before`.
    func taskConversation(task: String, before: String?) async throws -> TaskConversation
    /// `task.result`: the task's readable result (a scout's report, a build's handoff), read-only.
    func taskResult(task: String) async throws -> PhoneTaskResult
    /// The result's changed files (`run` nil: the task's current result).
    func diffPage(task: String?, run: Int, file: Int?, cursor: String) async throws -> DiffTextPage
    func taskDiff(task: String, run: Int?) async throws -> ResultDiff
    /// One file's hunks; `file` is the entry's index from `ResultDiff.files`.
    func taskDiffFile(task: String, run: Int, file: Int) async throws -> ResultDiffFile
    func runWindow(run: Int, cursor: String?) async throws -> LiveSessionWindow
    /// One window of a run's live records for `file` (`main` or `sub`).
    func runWindow(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> LiveSessionWindow
    /// Live records as they happen. Ending the stream stops watching only; the run keeps going.
    func watchRun(run: Int, cursor: String?) async throws -> AsyncThrowingStream<LiveRecord, Error>
    /// Live records for `file` (`main` or `sub`).
    func watchRun(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> AsyncThrowingStream<LiveRecord, Error>
    /// The main log and the helpers' on one watch (`file: "all"`, Macs that list `watches.v2`): each record says which.
    func watchRunAll(run: Int, cursor: String?, subCursor: String?) async throws -> AsyncThrowingStream<TaggedLiveRecord, Error>
    /// `workspace.events` (Macs that list `workspace.events.v1`): the console's room stream, one event per room change.
    func workspaceEvents(rooms: [String]) async throws -> AsyncThrowingStream<LiveRoomEvent, Error>

    // MARK: Multi-Agent Live Fleet & In-Flight Inspection (`agents.live`, `run.diff`, `task.pause` / `task.resume`)
    func openedThread(_ opening: String) async throws
    func agentsLive() async throws -> LiveFleetResponse
    func agentsLiveWithUsage() async throws -> LiveFleetResponse
    func liveRunDiff(runId: Int) async throws -> LiveRunDiff
    func liveRunDiffFile(runId: Int, file: Int) async throws -> LiveRunDiffFile
    func liveRunDiffFilePart(runId: Int, file: Int, part: Int) async throws -> ResultDiffFilePart
    func liveRunDiffContext(runId: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext
    /// Pauses the running build `run` of `task` (`{task, run, idempotencyKey}`, companion/work.ts task.pause).
    func pauseTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult
    /// Resumes a paused build (`task.resume` with a number `run` and no Gate 2 fields).
    func resumeLiveTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult

    // MARK: Gate 2 Passkey Registration & Approvals (ADR 0005)
    func passkeyStatus() async throws -> PasskeyStatus
    func passkeyLock() async throws -> PasskeyLockResponse
    func passkeyRegisterBegin() async throws -> PasskeyRegisterBeginResponse
    func passkeyRegisterFinish(
        challenge: String,
        credentialId: String,
        clientDataJSON: String,
        attestationObject: String,
        label: String?
    ) async throws -> PasskeyRegisterFinishResponse
    /// A challenge bound to one Approve or Accept. `forceFresh`: always a live passkey challenge, never the unlocked
    /// window ("Always ask on this iPhone").
    func approvalChallenge(
        verb: PasskeyApprovalVerb,
        task: String,
        digest: String?,
        runId: Int?,
        receiptDigest: String?,
        note: String?,
        publish: Bool?,
        forceFresh: Bool?
    ) async throws -> ApprovalChallengeResponse
    func approveTask(
        task: String,
        digest: String,
        challenge: String,
        idempotencyKey: String,
        assertion: WebAuthnAssertion?,
        useFreshSession: Bool
    ) async throws -> TaskApproveResponse
    func approveTask(
        task: String,
        digest: String,
        note: String?,
        challenge: String,
        idempotencyKey: String,
        assertion: WebAuthnAssertion?,
        useFreshSession: Bool
    ) async throws -> TaskApproveResponse
    func acceptTask(
        task: String,
        runId: Int?,
        receiptDigest: String,
        note: String?,
        publish: Bool,
        challenge: String,
        idempotencyKey: String,
        assertion: WebAuthnAssertion?,
        useFreshSession: Bool
    ) async throws -> TaskAcceptResponse

    // MARK: Finishing from the phone (Open pull request, Land, Merge)
    /// A live challenge for one finishing act, with the Mac's `binding` and `terms` (always `forceFresh`: these acts never
    /// ride on the unlocked window).
    func finishChallenge(_ request: FinishRequest) async throws -> ApprovalChallengeResponse
    func recoveryChallenge(task: String, key: String) async throws -> ApprovalChallengeResponse
    /// `task.land` for exactly the plan the challenge bound (`key`, `into`, `undo` from its binding).
    func landTask(task: String, key: String, into: String?, undo: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskLandResponse
    /// `task.ship` (merge the result's pull request) for the run the challenge bound.
    func shipTask(runId: Int, anyway: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskShipResponse

    // MARK: APNs alert & Live Activity push registration (`push.register.v1`)
    func registerPushToken(_ request: PushRegisterRequest) async throws -> PushRegisterResponse

    // MARK: Start work and send back (work.v1, CompanionWork.swift)
    /// `task.projects`: where this account may file.
    func workProjects() async throws -> WorkProjects
    /// `task.link.read`: an issue or pull request, read through the Mac's own gh.
    func readLink(project: String, url: String) async throws -> LinkPreview
    /// `task.create`: files a task that waits for its plan's approval.
    func createTask(_ request: TaskCreateRequest) async throws -> TaskCreateResult
    /// `task.revise`: sends a result back with comments, as one revision that waits for its plan's approval.
    func reviseTask(_ request: TaskReviseRequest) async throws -> TaskReviseResult
    /// One part of a file's hunks (`part` from 0; the first part says how many there are).
    func taskDiffFilePart(task: String, run: Int, file: Int, part: Int) async throws -> ResultDiffFilePart
    /// Unchanged lines a hunk hides, read at the result's commit.
    func taskDiffContext(task: String, run: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext

    // MARK: Result evidence (work.result.v1, CompanionResultEvidence.swift)
    /// `task.result`: the result run's proof screenshots and check output (`run` nil: the task's current result).
    func taskResult(task: String, run: Int?) async throws -> TaskResultEvidence
    func earlierOutput(task: String, run: Int, artifact: Int, before: Int) async throws -> [ResultCheckOutput.Line]
    /// `task.result.image`: one screenshot of that run, read in pieces and checked against its digest.
    func imagePiece(task: String, run: Int, artifact: Int, offset: Int, thumbnail: Bool) async throws -> ResultImagePiece
    func taskResultImage(task: String, run: Int, artifact: Int) async throws -> Data

    // MARK: Wave 2 controls and lead cards (work.v2 / chat.cards.v1, CompanionWorkSource.swift)
    // Requirements, not only extension methods: the app calls them through `any CompanionDataSource`, and an
    // extension-only method would always run the "Update Toolroll on your Mac" default.
    /// `decision.answer`: answers a question (an irreversible choice needs this phone's approvals unlocked).
    func answerDecision(_ request: DecisionAnswerRequest) async throws -> DecisionAnswerResult
    /// `task.unhold`: lifts the exact hold the person saw.
    func unholdTask(_ request: TaskUnholdRequest) async throws -> TaskUnholdResult
    func retryResult(task: String, run: Int, kind: String, ask: ResultAsk, key: String) async throws
    func recoverTask(_ request: TaskRecovery, key: String) async throws
    /// `task.requeue`: retries the exact build and plan the person saw.
    func requeueTask(_ request: TaskRequeueRequest) async throws -> TaskRequeueResult
    /// `task.plan`: plans again after a planner stop.
    func planTaskAgain(_ request: TaskPlanAgainRequest) async throws -> TaskPlanAgainResult
    /// `task.steer`: a note for the running attempt.
    func steerTask(_ request: TaskSteerRequest) async throws -> TaskSteerResult
    /// `task.stop`: stops the running attempt.
    func stopTask(_ request: TaskStopRequest) async throws -> TaskStopResult
    /// `task.replan`: sends an unstarted plan back to its planner with a note.
    func replanTask(_ request: TaskReplanRequest) async throws -> TaskReplanResult
    /// `task.decline`: declines an unstarted, unapproved task with a note.
    func declineTask(_ request: TaskDeclineRequest) async throws -> TaskDeclineResult
    /// `chat.card.confirm`: this iPhone's tap on a lead card the Mac allows from a phone.
    func directList() async throws -> [DirectChatSummary]
    func directTurbo(_ id: String, action: TurboAction) async throws
    func directSteps(_ id: String, before: Int?) async throws -> DirectChatStepsResponse
    func directRead(_ id: String, version: String?) async throws -> DirectRead
    func directDiff(_ id: String) async throws -> DirectDiff
    func directStart(card: Int, stamp: String, key: String) async throws -> String
    func directSend(_ id: String, message: String, key: String, asking: DirectChat.Asking?) async throws -> DirectChatStartedResponse
    func directStop(_ id: String) async throws
    func directTerminalChallenge(_ id: String) async throws -> PhoneTerminalReview
    func directTerminalCommit(review: PhoneTerminalReview, assertion: WebAuthnAssertion, wait: Bool) async throws -> DirectTerminalStartResult
    func directTerminalClose(_ id: String) async throws -> DirectTerminalCloseResult
    func confirmChatCard(_ request: ChatCardActRequest) async throws -> ChatCardConfirmResult
    /// `chat.card.dismiss`: dismisses a lead card.
    func dismissChatCard(_ request: ChatCardActRequest) async throws -> ChatCardDismissResult
    /// `harness_problem.dismiss`: dismisses/resolves an agent-reported harness problem alert.
    func dismissHarnessProblem(_ request: HarnessProblemDismissRequest) async throws -> HarnessProblemDismissResult

    // MARK: App unlock ("Unlock approvals when I open Toolroll")
    /// Whether this source can run the unlock ceremony (the demo can't).
    var supportsApprovalsUnlock: Bool { get }
    /// A challenge for one unlock of `minutes` (the Mac clamps it to its window).
    func approvalsUnlockChallenge(minutes: Int) async throws -> ApprovalChallengeResponse
    /// `passkey.unlock`: opens this iPhone's unlocked window with one live assertion.
    func approvalsUnlock(minutes: Int, challenge: String, assertion: WebAuthnAssertion) async throws -> ApprovalsUnlockResponse

    // MARK: Lead chat (chat.v1)
    func chatReorder(thread: ChatThread, expected: [Int], order: [Int]) async throws -> Bool
    /// `chat.queued.remove`: the person's own message, while it still waits. False once the lead has read it.
    func chatQueuedRemove(thread: ChatThread, message: Int) async throws -> Bool
    /// `chat.read`: one thread as the Mac shows it, bounded by size (older messages left out → `earlier`).
    func chatStop(thread: ChatThread, turn: Int) async throws -> Bool
    /// `chat.new` (chat.new.v1): this place's conversation moves to Earlier, words kept; the next message starts fresh.
    func chatNew(thread: ChatThread) async throws -> ChatNewResult
    /// `team.leads.v1`: the leads on this server and the projects a new one may take.
    func adviceInbox() async throws -> AdviceInbox
    func pendingRequests() async throws -> [AdviceRequest]
    func domainChat(leadId: String, conversationId: String?) async throws -> DomainChat
    func domainSend(_ message: DomainMessage) async throws -> DomainReceipt
    func setLeadPin(leadId: String, pinned: Bool, idempotencyKey: String) async throws -> LeadPins
    func createTeamLead(_ request: NewDomainLead) async throws -> TeamLeadCreated
    func decideAdvice(id: String, send: Bool) async throws
    func teamLeads() async throws -> TeamLeadsRead
    func leadPins() async throws -> LeadPins
    /// `team.lead.create.v1`: a new lead with a name and projects (their phone ids).
    func createTeamLead(name: String, projects: [String], idempotencyKey: String) async throws -> TeamLeadCreated
    func crewChat(_ request: CrewCall) async throws -> CrewResult
    func chatRead(thread: ChatThread) async throws -> PhoneChat
    func earlierChat(thread: ChatThread, before: Int) async throws -> PhoneChat
    /// `chat.send`: `idempotencyKey` is made on the tap and reused for every retry of that tap.
    func chatSend(thread: ChatThread, text: String, idempotencyKey: String) async throws -> ChatSendResult
    /// `chat.watch.subscribe`: the running reply and "read again" nudges. Ending the stream stops watching only.
    func watchChat(thread: ChatThread) async throws -> AsyncThrowingStream<ChatWatchRecord, Error>

    // MARK: Lead chat attachments (chat.attach.v1)
    /// `chat.send` with uploaded attachments (their Mac ids, in order).
    func chatSend(thread: ChatThread, text: String, attachments: [String], idempotencyKey: String) async throws -> ChatSendResult
    func chatSend(thread: ChatThread, text: String, attachments: [String], idempotencyKey: String, setup: SendSetup?) async throws -> ChatSendResult
    /// `crew`: the job whose agents get the message too.
    func chatSend(thread: ChatThread, text: String, idempotencyKey: String, crew: Int) async throws -> ChatSendResult
    func chatUploadBegin(_ promise: ChatUploadPromise) async throws -> ChatUploadState
    func chatUploadPart(uploadId: String, offset: Int, data: Data) async throws -> ChatUploadPartResult
    func chatUploadFinish(uploadId: String) async throws -> ChatUploadFinishResult
    func chatUploadCancel(uploadId: String) async throws
    func chatAttachmentRead(id: String, offset: Int, variant: ChatAttachmentVariant) async throws -> ChatAttachmentPiece

    // MARK: Resuming and this iPhone's approvals setting (Macs from v193)
    /// `task.resume` for exactly the stop the challenge bound, or inside this iPhone's approvals window.
    func resumeTask(task: String, runId: Int, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskResumeResponse
    func dismissCommandNotice(_ notice: String) async throws
    func commandChallenge(_ change: CommandChange) async throws -> ApprovalChallengeResponse
    func saveCommands(_ change: CommandChange, challenge: String?, assertion: WebAuthnAssertion?) async throws
    /// A live challenge bound to asking less often (`minutes`).
    func fastChallenge(on: Bool, digest: String) async throws -> ApprovalChallengeResponse
    func changeFast(on: Bool, digest: String, challenge: String, assertion: WebAuthnAssertion) async throws -> PhoneApprovalPolicyResponse
    func policyChallenge(minutes: Int) async throws -> ApprovalChallengeResponse
    /// `passkey.policy`: asking more often needs nothing; asking less often sends the live assertion.
    func setApprovalPolicy(minutes: Int, challenge: String?, assertion: WebAuthnAssertion?) async throws -> PhoneApprovalPolicyResponse

    // MARK: Releases (release.v1, CompanionRelease.swift)
    /// `release.card`: the release as the Mac's release sheet shows it, with its card digest.
    func releaseCard(task: String) async throws -> ReleaseCard
    /// A live challenge for exactly the card read (never the unlocked window).
    func releaseChallenge(task: String, cardDigest: String) async throws -> ApprovalChallengeResponse
    /// `release.approve`: the card digest and the live passkey bound to that release.
    func approveRelease(task: String, cardDigest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskApproveResponse

    func workflowList(project: String?, offset: Int) async throws -> WorkflowList
    func workflowOpen(project: String, id: String) async throws -> WorkflowEdit
    func workflowSay(_ ask: WorkflowAsk) async throws -> WorkflowSaid
    func workflowSay(_ read: WorkflowAskRead) async throws -> WorkflowSaid
    func workflowAdjust(_ ask: WorkflowAdjustAsk) async throws -> WorkflowAdjusted
    func workflowAdjust(_ read: WorkflowAdjustRead) async throws -> WorkflowAdjusted
    func taskWorkflows(project: String, before: Int?) async throws -> NewTaskOptions
    func saveTaskWorkflows(_ change: NewTaskOptions.Change) async throws
    func workflowPresets(project: String?) async throws -> WorkflowPresetsResponse
    func workflowSkillRead(flow: Int, card: Int) async throws -> SkillStepReadResponse
    func workflowSkillAct(flow: Int, card: Int, action: SkillStepAction) async throws -> SkillStepActionResponse
    /// `workflow.change`: what a tap alone may change. `key` names one tap, so sending it again is the same one.
    func workflowChange(_ tap: WorkflowTap, key: String) async throws -> WorkflowTapped
    func workflowPreview(_ input: WorkflowInput) async throws -> WorkflowReview
    func workflowChallenge(_ input: WorkflowInput, review: WorkflowReview) async throws -> ApprovalChallengeResponse
    func workflowConfirm(_ input: WorkflowInput, review: WorkflowReview, challenge: String, assertion: WebAuthnAssertion) async throws -> WorkflowResult

    // MARK: Workflow decisions (flow.card.*, CompanionFlow.swift)
    /// `flow.card.read`: a workflow card as it waits on this person, with the digest a decision binds.
    func flowCard(flow: Int, card: Int) async throws -> FlowCardRead
    /// A live challenge for exactly the card read and this decision (never the unlocked window).
    func flowChallenge(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?) async throws -> ApprovalChallengeResponse
    /// `flow.card.decide` or `flow.card.choose` with the live passkey bound to that decision.
    func flowAct(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?, challenge: String, idempotencyKey: String,
                 assertion: WebAuthnAssertion) async throws -> FlowActResponse

    // MARK: Swipe to decide (`decide.v1`, `roadmap.v1`, CompanionDecideDeck.swift)
    /// `decide.deck`: ordered Needs-you + Roadmap Inbox cards with fail-closed swipe policy.
    func decideDeck(_ asked: DecideDeckQuery) async throws -> DecideDeckResponse
    /// `roadmap.move`: move a Roadmap Inbox item to another column (idempotent).
    func roadmapMove(_ request: CompanionRoadmapMoveRequest) async throws -> CompanionRoadmapMutationResult
    /// `roadmap.archive`: archive a Roadmap item (idempotent; refuses `fromSwipe: true` on security findings).
    func roadmapArchive(_ request: CompanionRoadmapArchiveRequest) async throws -> CompanionRoadmapMutationResult
    /// `roadmap.promote.preview`: read-only task proposal preview for turning a Roadmap item into a task.
    func roadmapPromotePreview(itemId: String, repo: String?) async throws -> RoadmapPromotePreviewResponse
    /// `roadmap.promote`: create an unapproved task proposal from a Roadmap item (idempotent).
    func roadmapPromote(_ request: CompanionRoadmapPromoteRequest) async throws -> CompanionRoadmapPromoteResult

    // MARK: Roadmap Slice 3 (`roadmap.v1`, CompanionRoadmap.swift)
    func roadmapBoard(_ request: CompanionRoadmapBoardRequest) async throws -> RoadmapBoardResponse
    func roadmapColumn(_ request: CompanionRoadmapColumnRequest) async throws -> RoadmapColumnPageResponse
    func roadmapItem(id: String) async throws -> RoadmapItemDetailResponse
    func roadmapEvents(boardId: String, since: Int, limit: Int?) async throws -> RoadmapEventsResponse
    func roadmapSchema(boardId: String) async throws -> RoadmapSchemaResponse
    func roadmapViews(boardId: String) async throws -> RoadmapViewsResponse
    func roadmapCreate(_ request: CompanionRoadmapCreateRequest) async throws -> RoadmapMutatedResponse
    func roadmapUpdate(_ request: CompanionRoadmapUpdateRequest) async throws -> RoadmapMutatedResponse
    func roadmapLabel(_ request: CompanionRoadmapLabelRequest) async throws -> RoadmapMutatedResponse
    func roadmapDep(_ request: CompanionRoadmapDepRequest) async throws -> RoadmapMutatedResponse
    func roadmapComment(_ request: CompanionRoadmapCommentRequest) async throws -> RoadmapMutatedResponse

    func whatsNew(before: String?) async throws -> WhatsNew

    // MARK: Toolroll updates (`update.v1`, CompanionUpdate.swift, operators only, exact attempt binding)
    func agentSettings(project: String, check: Bool) async throws -> AgentSettings
    func modelChallenge(_ change: ModelChange) async throws -> ApprovalChallengeResponse
    func setModel(_ change: ModelChange, challenge: String, assertion: WebAuthnAssertion) async throws -> AgentSettings
    func agentSignIn(_ provider: String) async throws -> AgentSignIn
    func agentSignInChallenge(_ provider: String) async throws -> ApprovalChallengeResponse
    func startAgentSignIn(_ provider: String, challenge: String, assertion: WebAuthnAssertion) async throws -> AgentSignIn
    func cancelAgentSignIn(_ provider: String, id: String) async throws -> AgentSignIn
    func sendAgentSignInCode(_ provider: String, id: String, code: String) async throws -> AgentSignIn

    func updateStatus() async throws -> UpdateStatus
    func updateChallenge(action: UpdateActionKind, attemptId: String?, from: String?, to: String?, when: UpdateWhen?, at: String?, escalate: Bool?) async throws -> ApprovalChallengeResponse
    func startUpdate(when: UpdateWhen, at: String?, version: String?, escalate: Bool, attemptId: String?, challenge: String, assertion: WebAuthnAssertion) async throws -> UpdateActedResponse
    func cancelUpdate(to: String?, attemptId: String?, challenge: String, assertion: WebAuthnAssertion) async throws -> UpdateActedResponse
    func rollbackUpdate(to: String?, attemptId: String?, challenge: String, assertion: WebAuthnAssertion) async throws -> UpdateActedResponse
}

/// A source that predates them (a test double, an older Mac's shape) says so.
public extension CompanionDataSource {
    func alertTarget(_ id: Int) async throws -> AlertTarget? { nil }
    func lookupAlert(_ id: Int) async throws -> CompanionAlert? {
        try await alertTarget(id).map(CompanionAlert.init)
    }

    func whatsNew(before: String?) async throws -> WhatsNew {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Release notes are available on GitHub.")
    }

    func approveTask(
        task: String,
        digest: String,
        note: String?,
        challenge: String,
        idempotencyKey: String,
        assertion: WebAuthnAssertion?,
        useFreshSession: Bool
    ) async throws -> TaskApproveResponse {
        try await approveTask(
            task: task,
            digest: digest,
            challenge: challenge,
            idempotencyKey: idempotencyKey,
            assertion: assertion,
            useFreshSession: useFreshSession
        )
    }

    /// A source with no order of its own (a fixture) lists its rows as they are.
    func workRows(view: WorkView, cursor: String?, order: NeedsOrder) async throws -> WorkRows {
        try await workRows(view: view, cursor: cursor)
    }

    func workRows(view: WorkView, cursor: String?, order: NeedsOrder, project: String?) async throws -> WorkRows {
        guard project != nil else { return try await workRows(view: view, cursor: cursor, order: order) }
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to show one project.")
    }

    func taskConversation(task: String, before: String?) async throws -> TaskConversation {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "This version of Toolroll can't show a task as a chat.")
    }

    func taskResult(task: String) async throws -> PhoneTaskResult {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to read results here.")
    }

    func runWindow(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> LiveSessionWindow {
        try await runWindow(run: run, cursor: cursor)
    }

    func watchRun(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> AsyncThrowingStream<LiveRecord, Error> {
        try await watchRun(run: run, cursor: cursor)
    }

    func openedThread(_ opening: String) async throws {}
    func agentsLiveWithUsage() async throws -> LiveFleetResponse { try await agentsLive() }

    func agentsLive() async throws -> LiveFleetResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac for live fleet status.")
    }

    func watchRunAll(run: Int, cursor: String?, subCursor: String?) async throws -> AsyncThrowingStream<TaggedLiveRecord, Error> {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to watch helpers on one stream.")
    }

    func workspaceEvents(rooms: [String]) async throws -> AsyncThrowingStream<LiveRoomEvent, Error> {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac for live updates.")
    }

    func diffPage(task: String?, run: Int, file: Int?, cursor: String) async throws -> DiffTextPage {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "More changes aren’t available.")
    }

    func liveRunDiff(runId: Int) async throws -> LiveRunDiff {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac for live worktree diffs.")
    }

    func liveRunDiffFile(runId: Int, file: Int) async throws -> LiveRunDiffFile {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac for live worktree diffs.")
    }

    func liveRunDiffFilePart(runId: Int, file: Int, part: Int) async throws -> ResultDiffFilePart {
        guard part == 0 else {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "No such part of this file.")
        }
        return ResultDiffFilePart(whole: try await liveRunDiffFile(runId: runId, file: file).asResultDiffFile)
    }

    func liveRunDiffContext(runId: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to show hidden lines in a live diff.")
    }

    func pauseTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to pause running tasks.")
    }

    func resumeLiveTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to resume paused tasks.")
    }

    func taskResult(task: String, run: Int?) async throws -> TaskResultEvidence {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to see screenshots and check output.")
    }

    func imagePiece(task: String, run: Int, artifact: Int, offset: Int, thumbnail: Bool) async throws -> ResultImagePiece { throw ResultImageError.malformed }

    func taskResultImage(task: String, run: Int, artifact: Int) async throws -> Data {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to see screenshots and check output.")
    }
}

public extension CompanionDataSource {
    func resumeTask(task: String, runId: Int, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskResumeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Resume this on your Mac.")
    }
    func dismissCommandNotice(_ notice: String) async throws {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll to change command settings.")
    }
    func commandChallenge(_ change: CommandChange) async throws -> ApprovalChallengeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll to change command settings.")
    }
    func saveCommands(_ change: CommandChange, challenge: String?, assertion: WebAuthnAssertion?) async throws {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll to change command settings.")
    }
    func fastChallenge(on: Bool, digest: String) async throws -> ApprovalChallengeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to change Fast.")
    }
    func changeFast(on: Bool, digest: String, challenge: String, assertion: WebAuthnAssertion) async throws -> PhoneApprovalPolicyResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to change Fast.")
    }
    func policyChallenge(minutes: Int) async throws -> ApprovalChallengeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Change this on your Mac.")
    }
    func setApprovalPolicy(minutes: Int, challenge: String?, assertion: WebAuthnAssertion?) async throws -> PhoneApprovalPolicyResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Change this on your Mac.")
    }
}

/// A source without attachments (a test double, an older shape) says so; a send without any is the plain send.
public extension CompanionDataSource {
    func chatReorder(thread: ChatThread, expected: [Int], order: [Int]) async throws -> Bool {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to move messages.")
    }
    func chatQueuedRemove(thread: ChatThread, message: Int) async throws -> Bool {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to remove messages.")
    }
    func chatStop(thread: ChatThread, turn: Int) async throws -> Bool {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Stop this turn on your Mac.")
    }
    func chatNew(thread: ChatThread) async throws -> ChatNewResult {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to start a new conversation here.")
    }
    func crewChat(_ request: CrewCall) async throws -> CrewResult { throw URLError(.unsupportedURL) }
    func pendingRequests() async throws -> [AdviceRequest] { try await adviceInbox().result }
    func domainChat(leadId: String, conversationId: String?) async throws -> DomainChat { throw URLError(.unsupportedURL) }
    func domainSend(_ message: DomainMessage) async throws -> DomainReceipt { throw URLError(.unsupportedURL) }
    func setLeadPin(leadId: String, pinned: Bool, idempotencyKey: String) async throws -> LeadPins { throw URLError(.unsupportedURL) }
    func createTeamLead(_ request: NewDomainLead) async throws -> TeamLeadCreated {
        guard request.preset == nil, request.focus == nil, request.instructions == nil else { throw URLError(.unsupportedURL) }
        return try await createTeamLead(name: request.name, projects: request.projects, idempotencyKey: request.idempotencyKey)
    }
    func adviceInbox() async throws -> AdviceInbox { throw URLError(.unsupportedURL) }
    func decideAdvice(id: String, send: Bool) async throws { throw URLError(.unsupportedURL) }
    func teamLeads() async throws -> TeamLeadsRead { TeamLeadsRead() }
    func leadPins() async throws -> LeadPins { throw URLError(.unsupportedURL) }
    func createTeamLead(name: String, projects: [String], idempotencyKey: String) async throws -> TeamLeadCreated {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Add a lead on your Mac.")
    }
    func chatSend(thread: ChatThread, text: String, idempotencyKey: String, crew: Int) async throws -> ChatSendResult {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Messaging everyone requires a newer version of Toolroll.")
    }
    func chatSend(thread: ChatThread, text: String, attachments: [String], idempotencyKey: String, setup: SendSetup?) async throws -> ChatSendResult {
        guard setup == nil else { throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "This conversation can’t use a setup. Try a Lead chat.") }
        return try await chatSend(thread: thread, text: text, attachments: attachments, idempotencyKey: idempotencyKey)
    }

    func chatSend(thread: ChatThread, text: String, attachments: [String], idempotencyKey: String) async throws -> ChatSendResult {
        guard attachments.isEmpty else { throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Attachments need a newer Toolroll on your Mac.") }
        return try await chatSend(thread: thread, text: text, idempotencyKey: idempotencyKey)
    }
    func chatUploadBegin(_ promise: ChatUploadPromise) async throws -> ChatUploadState { throw Self.noAttachments }
    func chatUploadPart(uploadId: String, offset: Int, data: Data) async throws -> ChatUploadPartResult { throw Self.noAttachments }
    func chatUploadFinish(uploadId: String) async throws -> ChatUploadFinishResult { throw Self.noAttachments }
    func chatUploadCancel(uploadId: String) async throws { throw Self.noAttachments }
    func chatAttachmentRead(id: String, offset: Int, variant: ChatAttachmentVariant) async throws -> ChatAttachmentPiece { throw Self.noAttachments }
    private static var noAttachments: CompanionRPCError { CompanionRPCError(code: CompanionRPCError.unsupported, message: "Attachments need a newer Toolroll on your Mac.") }
}

/// A source that predates finishing from the phone (a test double) says so instead of failing to build.
public extension CompanionDataSource {
    func recoveryChallenge(task: String, key: String) async throws -> ApprovalChallengeResponse {
        throw ApprovalLocalRefusal("Reload the task to review the unfinished landing.")
    }

    func finishChallenge(_ request: FinishRequest) async throws -> ApprovalChallengeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Finish this on your Mac.")
    }

    func landTask(task: String, key: String, into: String?, undo: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskLandResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Land this on your Mac.")
    }

    func shipTask(runId: Int, anyway: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskShipResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Merge this on your Mac.")
    }

    func registerPushToken(_ request: PushRegisterRequest) async throws -> PushRegisterResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Push notifications need a newer Toolroll on your Mac.")
    }
}

// MARK: - Live (RPCs over the relay)

public struct HarnessProblemDismissRequest: Codable, Equatable, Sendable {
    public let id: Int
    public let idempotencyKey: String

    public init(id: Int, idempotencyKey: String) {
        self.id = id
        self.idempotencyKey = idempotencyKey
    }

    /// The inbox and Decide deck only remove a report the Mac confirmed.
    public func submit(using dismiss: @Sendable (Self) async throws -> HarnessProblemDismissResult) async -> (ok: Bool, message: String) {
        let fallback = "Couldn't dismiss this report. Try again."
        do {
            let reply = try await dismiss(self)
            guard reply.ok, reply.id == id else { return (false, fallback) }
            return (true, "Dismissed.")
        } catch let rpc as CompanionRPCError where rpc.code != CompanionRPCError.invalidResponse {
            let message = rpc.message.trimmingCharacters(in: .whitespacesAndNewlines)
            return (false, message.isEmpty ? fallback : message)
        } catch let error as CompanionConnectionError {
            return (false, CompanionCopy.loadFailure(error))
        } catch {
            return (false, fallback)
        }
    }
}

public struct HarnessProblemDismissResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let id: Int
    public let resolved: Int

    public init(ok: Bool, id: Int, resolved: Int) {
        self.ok = ok
        self.id = id
        self.resolved = resolved
    }
}

public extension CompanionDataSource {
    func dismissHarnessProblem(_ request: HarnessProblemDismissRequest) async throws -> HarnessProblemDismissResult {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "This Mac doesn't support dismissing harness problem alerts yet.")
    }
}

public struct LiveCompanionSource: CompanionDataSource {
    let client: CompanionRelayClient

    public init(client: CompanionRelayClient) {
        self.client = client
    }

    private struct WorkParams: Encodable, Sendable {
        let view: String
        let cursor: String?
        /// Sent only for Oldest first, so a Mac from before the sort reads the same request it always did.
        var order: String? = nil
        /// Sent only when one project is chosen (a `task.projects` id).
        var project: String? = nil
    }

    private struct TaskParams: Encodable, Sendable {
        let task: String
    }

    private struct DiffParams: Encodable, Sendable {
        let task: String
        let run: String?
    }

    private struct DiffFileParams: Encodable, Sendable {
        let task: String
        let run: String
        let file: Int
    }

    private struct RunParams: Encodable, Sendable {
        let run: String
        let cursor: String?
        let file: String?

        private enum CodingKeys: String, CodingKey { case run, cursor, file }

        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(run, forKey: .run)
            try c.encodeIfPresent(cursor, forKey: .cursor)
            if let file { try c.encode(file, forKey: .file) }
        }
    }

    private struct LiveRunDiffParams: Encodable, Sendable {
        let run: String
        let file: Int?
        var part: Int?
        var from: Int?
        var count: Int?
    }

    private struct TaskIdParams: Encodable, Sendable {
        let id: String
    }

    /// Exact params sent for `run.window.read` and `run.watch.subscribe` (omits `file` for default main stream).
    static func runStreamParams(run: Int, cursor: String?, file: LiveStreamFile?) -> some Encodable & Sendable {
        let fileParam: String? = (file == .sub) ? LiveStreamFile.sub.rawValue : nil
        return RunParams(run: String(run), cursor: cursor, file: fileParam)
    }

    static func liveRunDiffParams(runId: Int, file: Int? = nil, part: Int? = nil,
                                  from: Int? = nil, count: Int? = nil) -> some Encodable & Sendable {
        LiveRunDiffParams(run: String(runId), file: file, part: part, from: from, count: count)
    }

    static func taskIdParams(id: String) -> some Encodable & Sendable {
        TaskIdParams(id: id)
    }

    public func lookupAlert(_ id: Int) async throws -> CompanionAlert? {
        let reply: CompanionAlert = try await client.call("work.rows", params: ["alert": String(id)])
        return reply.id == id ? reply : nil
    }

    public func alertTarget(_ id: Int) async throws -> AlertTarget? {
        let target: AlertTarget = try await client.call("work.rows", params: ["alert": String(id)])
        return target.id == id ? target : nil
    }

    public func workRows(view: WorkView, cursor: String?) async throws -> WorkRows {
        try await workRows(view: view, cursor: cursor, order: .newest)
    }

    public func workRows(view: WorkView, cursor: String?, order: NeedsOrder) async throws -> WorkRows {
        try await workRows(view: view, cursor: cursor, order: order, project: nil)
    }

    public func workRows(view: WorkView, cursor: String?, order: NeedsOrder, project: String?) async throws -> WorkRows {
        try await client.call("work.rows", params: WorkParams(view: view.rawValue, cursor: cursor, order: order == .oldest ? "oldest" : nil, project: project))
    }

    public func taskSteps(task: String) async throws -> StepCards {
        try await client.call("task.steps", params: TaskParams(task: task))
    }

    public func taskConversation(task: String, before: String?) async throws -> TaskConversation {
        struct Request: Encodable, Sendable { let task: String; let before: String? }
        return try await client.call("task.conversation.read", params: Request(task: task, before: before))
    }

    public func taskResult(task: String) async throws -> PhoneTaskResult {
        try await client.call("task.result", params: TaskParams(task: task))
    }

    public func diffPage(task: String?, run: Int, file: Int?, cursor: String) async throws -> DiffTextPage {
        struct Request: Encodable { let task: String?; let run: String; let file: Int?; let cursor: String }
        let page: DiffTextPage = try await client.call(task == nil ? "run.diff" : "task.diff",
            params: Request(task: task, run: String(run), file: file, cursor: cursor))
        guard page.run == run, page.file == file, page.next != cursor else {
            throw CompanionRPCError(code: "invalid_cursor", message: "The changes have been updated. Reload them.")
        }
        return page
    }

    public func taskDiff(task: String, run: Int?) async throws -> ResultDiff {
        try await client.call("task.diff", params: DiffParams(task: task, run: run.map(String.init)))
    }

    public func taskDiffFile(task: String, run: Int, file: Int) async throws -> ResultDiffFile {
        try await client.call("task.diff", params: DiffFileParams(task: task, run: String(run), file: file))
    }

    public func runWindow(run: Int, cursor: String?) async throws -> LiveSessionWindow {
        try await runWindow(run: run, cursor: cursor, file: nil)
    }

    public func runWindow(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> LiveSessionWindow {
        try await client.call("run.window.read", params: Self.runStreamParams(run: run, cursor: cursor, file: file))
    }

    public func watchRun(run: Int, cursor: String?) async throws -> AsyncThrowingStream<LiveRecord, Error> {
        try await watchRun(run: run, cursor: cursor, file: nil)
    }

    public func watchRun(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> AsyncThrowingStream<LiveRecord, Error> {
        let raw = try await client.watch(method: "run.watch.subscribe", params: Self.runStreamParams(run: run, cursor: cursor, file: file))
        return Self.decodeRecords(raw)
    }

    private struct RunAllParams: Encodable, Sendable {
        let run: String
        let file = "all"
        let cursor: String?
        let subCursor: String?
    }

    public func watchRunAll(run: Int, cursor: String?, subCursor: String?) async throws -> AsyncThrowingStream<TaggedLiveRecord, Error> {
        let raw = try await client.watch(method: "run.watch.subscribe", params: RunAllParams(run: String(run), cursor: cursor, subCursor: subCursor))
        return TaggedLiveRecord.decodeStream(raw)
    }

    private struct RoomsParams: Encodable, Sendable { let rooms: [String] }

    public func workspaceEvents(rooms: [String]) async throws -> AsyncThrowingStream<LiveRoomEvent, Error> {
        let raw = try await client.watch(method: "workspace.events", params: RoomsParams(rooms: rooms))
        return LiveRoomEvent.decodeStream(raw)
    }

    public func openedThread(_ opening: String) async throws {
        struct Receipt: Decodable, Sendable { let ok: Bool }
        let _: Receipt = try await client.call("thread.opened", params: ["opening": opening])
    }

    public func agentsLiveWithUsage() async throws -> LiveFleetResponse {
        try await client.call("agents.live", params: ["usage": true])
    }

    public func agentsLive() async throws -> LiveFleetResponse {
        try await client.call("agents.live", params: EmptyParams())
    }

    public func liveRunDiff(runId: Int) async throws -> LiveRunDiff {
        try await client.call("run.diff", params: Self.liveRunDiffParams(runId: runId, file: nil))
    }

    public func liveRunDiffFile(runId: Int, file: Int) async throws -> LiveRunDiffFile {
        try await client.call("run.diff", params: Self.liveRunDiffParams(runId: runId, file: file))
    }

    public func liveRunDiffFilePart(runId: Int, file: Int, part: Int) async throws -> ResultDiffFilePart {
        do {
            return try await client.call("run.diff", params: Self.liveRunDiffParams(runId: runId, file: file, part: part))
        } catch let error as CompanionRPCError where part == 0 && error.code == "invalid_params" {
            return ResultDiffFilePart(whole: try await liveRunDiffFile(runId: runId, file: file).asResultDiffFile)
        }
    }

    public func liveRunDiffContext(runId: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext {
        do {
            return try await client.call("run.diff", params: Self.liveRunDiffParams(runId: runId, file: file, from: from, count: count))
        } catch let error as CompanionRPCError where error.code == "invalid_params" {
            throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to show hidden lines in a live diff.")
        }
    }

    public func pauseTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult {
        try await client.call("task.pause", params: request)
    }

    public func resumeLiveTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult {
        try await client.call("task.resume", params: request)
    }

    private struct ResultParams: Encodable, Sendable {
        let task: String
        let run: String?
    }

    public func earlierOutput(task: String, run: Int, artifact: Int, before: Int) async throws -> [ResultCheckOutput.Line] {
        struct Request: Encodable { let task, run: String; let outputArtifact, beforeLine: Int }
        struct Page: Decodable { let run, outputArtifact: Int; let lines: [ResultCheckOutput.Line] }
        let page: Page = try await client.call("task.result", params: Request(task: task, run: String(run), outputArtifact: artifact, beforeLine: before))
        guard page.run == run, page.outputArtifact == artifact, page.lines.last?.line == before - 1 else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Reload the check output.")
        }
        return page.lines
    }

    private struct ResultImageParams: Encodable, Sendable {
        let thumbnail: Bool?
        let task: String
        let run: String
        let artifact: Int
        let offset: Int
        let length: Int
    }

    public func taskResult(task: String, run: Int?) async throws -> TaskResultEvidence {
        try await client.call("task.result", params: ResultParams(task: task, run: run.map(String.init)))
    }

    public func imagePiece(task: String, run: Int, artifact: Int, offset: Int, thumbnail: Bool) async throws -> ResultImagePiece {
        let params = ResultImageParams(thumbnail: thumbnail ? true : nil, task: task, run: String(run), artifact: artifact,
                                       offset: offset, length: ResultImageAssembler.pieceBytes)
        let piece = try await client.call("task.result.image", params: params, as: ResultImagePiece.self)
        guard piece.artifact == artifact, !thumbnail || piece.total <= ResultImageAssembler.pieceBytes else { throw ResultImageError.malformed }
        return piece
    }

    public func taskResultImage(task: String, run: Int, artifact: Int) async throws -> Data {
        try await ResultImageAssembler.assemble { offset in
            try await imagePiece(task: task, run: run, artifact: artifact, offset: offset, thumbnail: false)
        }
    }

    private struct EmptyParams: Encodable, Sendable {}

    private struct PasskeyFinishParams: Encodable, Sendable {
        let challenge: String
        let credentialId: String
        let clientDataJSON: String
        let attestationObject: String
        let label: String?
    }

    private struct ApprovalChallengeParams: Encodable, Sendable {
        let verb: String
        let task: String?
        let digest: String?
        let runId: Int?
        let receiptDigest: String?
        let note: String?
        let publish: Bool?
        let forceFresh: Bool?
    }

    private struct ReleaseCardParams: Encodable, Sendable {
        let task: String
    }

    private struct ReleaseChallengeParams: Encodable, Sendable {
        let verb = "approve"
        let task: String
        let cardDigest: String
        let forceFresh = true
    }

    private struct ReleaseApproveParams: Encodable, Sendable {
        let task: String
        let cardDigest: String
        let challenge: String
        let idempotencyKey: String
        let assertion: WebAuthnAssertion
    }

    public func releaseCard(task: String) async throws -> ReleaseCard {
        let response: ReleaseCardResponse = try await client.call("release.card", params: ReleaseCardParams(task: task))
        return response.card
    }

    public func releaseChallenge(task: String, cardDigest: String) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: Self.releaseChallengeParams(task: task, cardDigest: cardDigest))
    }

    public func approveRelease(task: String, cardDigest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskApproveResponse {
        try await client.call("release.approve", params: ReleaseApproveParams(task: task, cardDigest: cardDigest, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion))
    }

    /// The release challenge params exactly as sent.
    static func releaseChallengeParams(task: String, cardDigest: String) -> some Encodable & Sendable {
        ReleaseChallengeParams(task: task, cardDigest: cardDigest)
    }

    private struct ApproveParams: Encodable, Sendable {
        let task: String
        let digest: String
        let note: String?
        let challenge: String
        let idempotencyKey: String
        let assertion: WebAuthnAssertion?
        let useFreshSession: Bool
    }

    private struct AcceptParams: Encodable, Sendable {
        let task: String
        let runId: Int?
        let receiptDigest: String
        let note: String?
        let publish: Bool
        let challenge: String
        let idempotencyKey: String
        let assertion: WebAuthnAssertion?
        let useFreshSession: Bool
    }

    /// The unlock ceremony: `approval.challenge` with verb `unlock`, then `passkey.unlock` (no idempotency key: a retry is
    /// a fresh challenge).
    static let unlockMethod = "passkey.unlock"

    private struct UnlockChallengeParams: Encodable, Sendable {
        let verb = "unlock"
        var coverage: Int? = nil
        let minutes: Int
    }

    public func activity(_ event: String) async throws -> PasskeyStatus {
        try await client.call("passkey.activity", params: ["event": event])
    }

    public func sessionChallenge(minutes: Int) async throws -> ApprovalChallengeResponse {
        let request: ApprovalChallengeResponse = try await client.call("approval.challenge", params: UnlockChallengeParams(coverage: 1, minutes: minutes))
        guard request.verb == "unlock", let binding = request.binding, binding.verb == "unlock",
              binding.coverage == 1, binding.idleMinutes == 15, binding.hardMinutes == min(60, minutes),
              minutes > 0 else { throw ApprovalLocalRefusal("Unlock settings changed. Try again.") }
        return request
    }

    public func openSession(minutes: Int, challenge: String, assertion: WebAuthnAssertion) async throws -> ApprovalsUnlockResponse {
        try await client.call(Self.unlockMethod, params: UnlockParams(coverage: 1, challenge: challenge, assertion: assertion, minutes: minutes))
    }

    private struct UnlockParams: Encodable, Sendable {
        var coverage: Int? = nil
        let challenge: String
        let assertion: WebAuthnAssertion
        let minutes: Int
    }

    /// The unlock params exactly as sent.
    static func unlockChallengeParams(minutes: Int) -> some Encodable & Sendable { UnlockChallengeParams(minutes: minutes) }
    static func unlockParams(minutes: Int, challenge: String, assertion: WebAuthnAssertion) -> some Encodable & Sendable {
        UnlockParams(challenge: challenge, assertion: assertion, minutes: minutes)
    }

    public func passkeyStatus() async throws -> PasskeyStatus {
        try await client.call("passkey.status", params: EmptyParams())
    }

    public func passkeyLock() async throws -> PasskeyLockResponse {
        try await client.call("passkey.lock", params: EmptyParams())
    }

    public func passkeyRegisterBegin() async throws -> PasskeyRegisterBeginResponse {
        try await client.call("passkey.register.begin", params: EmptyParams())
    }

    public func passkeyRegisterFinish(
        challenge: String,
        credentialId: String,
        clientDataJSON: String,
        attestationObject: String,
        label: String?
    ) async throws -> PasskeyRegisterFinishResponse {
        try await client.call(
            "passkey.register.finish",
            params: PasskeyFinishParams(
                challenge: challenge,
                credentialId: credentialId,
                clientDataJSON: clientDataJSON,
                attestationObject: attestationObject,
                label: label
            )
        )
    }

    public func approvalChallenge(
        verb: PasskeyApprovalVerb,
        task: String,
        digest: String?,
        runId: Int?,
        receiptDigest: String?,
        note: String?,
        publish: Bool?,
        forceFresh: Bool?
    ) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: Self.challengeParams(
            verb: verb, task: task, digest: digest, runId: runId, receiptDigest: receiptDigest, note: note, publish: publish,
            forceFresh: forceFresh
        ))
    }

    /// The `approval.challenge` params exactly as sent (nil fields are omitted).
    static func challengeParams(
        verb: PasskeyApprovalVerb, task: String, digest: String?, runId: Int?, receiptDigest: String?, note: String?,
        publish: Bool?, forceFresh: Bool?
    ) -> some Encodable & Sendable {
        ApprovalChallengeParams(
            verb: verb.rawValue, task: task, digest: digest, runId: runId, receiptDigest: receiptDigest, note: note,
            publish: publish, forceFresh: forceFresh
        )
    }

    public func approveTask(
        task: String,
        digest: String,
        challenge: String,
        idempotencyKey: String,
        assertion: WebAuthnAssertion?,
        useFreshSession: Bool
    ) async throws -> TaskApproveResponse {
        try await approveTask(
            task: task, digest: digest, note: nil, challenge: challenge, idempotencyKey: idempotencyKey,
            assertion: assertion, useFreshSession: useFreshSession
        )
    }

    public func approveTask(
        task: String,
        digest: String,
        note: String?,
        challenge: String,
        idempotencyKey: String,
        assertion: WebAuthnAssertion?,
        useFreshSession: Bool
    ) async throws -> TaskApproveResponse {
        try await client.call("task.approve", params: Self.approveParams(
            task: task, digest: digest, note: note, challenge: challenge, idempotencyKey: idempotencyKey,
            assertion: assertion, useFreshSession: useFreshSession
        ))
    }

    /// The `task.approve` params exactly as sent.
    static func approveParams(
        task: String, digest: String, note: String? = nil, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool
    ) -> some Encodable & Sendable {
        ApproveParams(task: task, digest: digest, note: note, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion, useFreshSession: useFreshSession)
    }

    public func acceptTask(
        task: String,
        runId: Int?,
        receiptDigest: String,
        note: String?,
        publish: Bool,
        challenge: String,
        idempotencyKey: String,
        assertion: WebAuthnAssertion?,
        useFreshSession: Bool
    ) async throws -> TaskAcceptResponse {
        try await client.call(
            "task.accept",
            params: AcceptParams(task: task, runId: runId, receiptDigest: receiptDigest, note: note, publish: publish, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion, useFreshSession: useFreshSession)
        )
    }

    private struct FinishChallengeParams: Encodable, Sendable {
        let verb: String
        let task: String?
        let runId: Int?
        let receiptDigest: String?
        let publish: Bool?
        let undo: Bool?
        let anyway: Bool?
        let forceFresh = true
    }

    private struct LandParams: Encodable, Sendable {
        let task: String
        let key: String
        let into: String?
        let undo: Bool
        let challenge: String
        let idempotencyKey: String
        let assertion: WebAuthnAssertion
    }

    private struct ShipParams: Encodable, Sendable {
        let runId: Int
        let anyway: Bool
        let challenge: String
        let idempotencyKey: String
        let assertion: WebAuthnAssertion
    }

    /// The `approval.challenge` params for one finishing act, exactly as sent (nil fields are omitted).
    static func finishChallengeParams(_ request: FinishRequest) -> some Encodable & Sendable {
        switch request {
        case .openPullRequest(let task, let runId, let receiptDigest):
            return FinishChallengeParams(verb: "accept", task: task, runId: runId, receiptDigest: receiptDigest, publish: true, undo: nil, anyway: nil)
        case .land(let task, let undo):
            return FinishChallengeParams(verb: "land", task: task, runId: nil, receiptDigest: nil, publish: nil, undo: undo ? true : nil, anyway: nil)
        case .ship(_, let runId, let anyway):
            return FinishChallengeParams(verb: "ship", task: nil, runId: runId, receiptDigest: nil, publish: nil, undo: nil, anyway: anyway ? true : nil)
        }
    }

    /// The `task.land` params exactly as sent.
    static func landParams(task: String, key: String, into: String?, undo: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) -> some Encodable & Sendable {
        LandParams(task: task, key: key, into: into, undo: undo, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion)
    }

    /// The `task.ship` params exactly as sent.
    static func shipParams(runId: Int, anyway: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) -> some Encodable & Sendable {
        ShipParams(runId: runId, anyway: anyway, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion)
    }

    public func recoveryChallenge(task: String, key: String) async throws -> ApprovalChallengeResponse {
        struct Request: Encodable, Sendable {
            let task, key: String
            let verb = "land"
            let forceFresh = true
        }
        return try await client.call("approval.challenge", params: Request(task: task, key: key))
    }

    public func finishChallenge(_ request: FinishRequest) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: Self.finishChallengeParams(request))
    }

    public func landTask(task: String, key: String, into: String?, undo: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskLandResponse {
        try await client.call("task.land", params: Self.landParams(task: task, key: key, into: into, undo: undo, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion))
    }

    public func shipTask(runId: Int, anyway: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskShipResponse {
        try await client.call("task.ship", params: Self.shipParams(runId: runId, anyway: anyway, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion))
    }

    private struct ResumeParams: Encodable, Sendable {
        let task: String
        let runId: Int
        let challenge: String
        let idempotencyKey: String
        let assertion: WebAuthnAssertion?
        let useFreshSession: Bool
    }

    /// The `task.resume` params exactly as sent (the assertion omitted inside the window).
    static func resumeParams(task: String, runId: Int, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) -> some Encodable & Sendable {
        ResumeParams(task: task, runId: runId, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion, useFreshSession: useFreshSession)
    }

    public func resumeTask(task: String, runId: Int, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskResumeResponse {
        try await client.call("task.resume", params: Self.resumeParams(task: task, runId: runId, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion, useFreshSession: useFreshSession))
    }

    private struct FastParams: Encodable, Sendable {
        let action = "fast"
        let on: Bool
        let digest: String
        let verb: String?
        let challenge: String?
        let assertion: WebAuthnAssertion?
    }

    public func dismissCommandNotice(_ notice: String) async throws {
        struct Receipt: Decodable, Sendable { let ok: Bool }
        let reply: Receipt = try await client.call("passkey.policy", params: ["action": "commands", "dismiss": notice])
        guard reply.ok else { throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Check Settings again.") }
    }

    public func commandChallenge(_ change: CommandChange) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: change.challengeRequest)
    }

    public func saveCommands(_ change: CommandChange, challenge: String?, assertion: WebAuthnAssertion?) async throws {
        struct Receipt: Decodable, Sendable { let ok: Bool }
        let receipt: Receipt = try await client.call("passkey.policy", params: change.saveRequest(challenge: challenge, assertion: assertion))
        guard receipt.ok else { throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Check Settings again.") }
    }

    public func fastChallenge(on: Bool, digest: String) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: FastParams(on: on, digest: digest, verb: "policy", challenge: nil, assertion: nil))
    }

    public func changeFast(on: Bool, digest: String, challenge: String, assertion: WebAuthnAssertion) async throws -> PhoneApprovalPolicyResponse {
        try await client.call("passkey.policy", params: FastParams(on: on, digest: digest, verb: nil, challenge: challenge, assertion: assertion))
    }

    private struct PolicyChallengeParams: Encodable, Sendable {
        let verb = "policy"
        let minutes: Int
    }

    private struct PolicyParams: Encodable, Sendable {
        let minutes: Int
        let challenge: String?
        let assertion: WebAuthnAssertion?
    }

    /// The `passkey.policy` params exactly as sent (no proof when asking more often).
    static func policyParams(minutes: Int, challenge: String?, assertion: WebAuthnAssertion?) -> some Encodable & Sendable {
        PolicyParams(minutes: minutes, challenge: challenge, assertion: assertion)
    }

    public func policyChallenge(minutes: Int) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: PolicyChallengeParams(minutes: minutes))
    }

    public func setApprovalPolicy(minutes: Int, challenge: String?, assertion: WebAuthnAssertion?) async throws -> PhoneApprovalPolicyResponse {
        try await client.call("passkey.policy", params: Self.policyParams(minutes: minutes, challenge: challenge, assertion: assertion))
    }

    /// The Mac answers `passkey.unlock`; an older Mac refuses the `unlock` verb (`invalid_params`) or the route, and the
    /// app then unlocks viewing only (AppLockPolicy.fallback).
    public var supportsApprovalsUnlock: Bool { true }

    public func approvalsUnlockChallenge(minutes: Int) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: Self.unlockChallengeParams(minutes: minutes))
    }

    public func approvalsUnlock(minutes: Int, challenge: String, assertion: WebAuthnAssertion) async throws -> ApprovalsUnlockResponse {
        try await client.call(Self.unlockMethod, params: Self.unlockParams(minutes: minutes, challenge: challenge, assertion: assertion))
    }

    public func registerPushToken(_ request: PushRegisterRequest) async throws -> PushRegisterResponse {
        try await client.call(PushFeature.registerFlag, params: request)
    }

    private struct ChatThreadParams: Encodable, Sendable {
        let thread: ChatThread
        var before: Int?
    }

    private struct ChatSendParams: Encodable, Sendable {
        let thread: ChatThread
        let text: String
        let idempotencyKey: String
        /// Present only with attachments (an older Mac refuses the field).
        let attachments: [String]?

        private enum CodingKeys: String, CodingKey { case thread, text, idempotencyKey, attachments, planning, communication, crew }
        var setup: JobSetup?
        /// Present only for a message to everyone (an older Mac refuses the field).
        var crew: Int?

        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(thread, forKey: .thread)
            try c.encode(text, forKey: .text)
            try c.encode(idempotencyKey, forKey: .idempotencyKey)
            try c.encodeIfPresent(setup?.planning, forKey: .planning)
            try c.encodeIfPresent(setup?.communication, forKey: .communication)
            try c.encodeIfPresent(crew, forKey: .crew)
            if let attachments, !attachments.isEmpty { try c.encode(attachments, forKey: .attachments) }
        }
    }

    /// The `chat.send` params exactly as sent.
    static func chatSendParams(thread: ChatThread, text: String, idempotencyKey: String, attachments: [String] = [], crew: Int? = nil) -> some Encodable & Sendable {
        ChatSendParams(thread: thread, text: text, idempotencyKey: idempotencyKey, attachments: attachments, crew: crew)
    }

    private struct UploadIdParams: Encodable, Sendable { let uploadId: String }
    private struct UploadPartParams: Encodable, Sendable { let uploadId: String; let offset: Int; let data: String }
    private struct AttachmentReadParams: Encodable, Sendable { let id: String; let offset: Int; let length: Int; let variant: ChatAttachmentVariant }
    private struct Cancelled: Decodable, Sendable { let cancelled: Bool? }

    public func chatSend(thread: ChatThread, text: String, attachments: [String], idempotencyKey: String, setup: SendSetup?) async throws -> ChatSendResult {
        let params = ChatSendParams(thread: thread, text: text, idempotencyKey: idempotencyKey, attachments: attachments, setup: setup?.setup)
        return try await client.call("chat.send", params: params)
    }

    public func chatSend(thread: ChatThread, text: String, attachments: [String], idempotencyKey: String) async throws -> ChatSendResult {
        try await client.call("chat.send", params: Self.chatSendParams(thread: thread, text: text, idempotencyKey: idempotencyKey, attachments: attachments))
    }

    public func chatUploadBegin(_ promise: ChatUploadPromise) async throws -> ChatUploadState {
        try await client.call("chat.upload.begin", params: promise)
    }

    public func chatUploadPart(uploadId: String, offset: Int, data: Data) async throws -> ChatUploadPartResult {
        try await client.call("chat.upload.part", params: UploadPartParams(uploadId: uploadId, offset: offset, data: data.base64EncodedString()))
    }

    public func chatUploadFinish(uploadId: String) async throws -> ChatUploadFinishResult {
        try await client.call("chat.upload.finish", params: UploadIdParams(uploadId: uploadId))
    }

    public func chatUploadCancel(uploadId: String) async throws {
        let _: Cancelled = try await client.call("chat.upload.cancel", params: UploadIdParams(uploadId: uploadId))
    }

    public func chatAttachmentRead(id: String, offset: Int, variant: ChatAttachmentVariant) async throws -> ChatAttachmentPiece {
        try await client.call("chat.attachment.read", params: AttachmentReadParams(id: id, offset: offset, length: ChatAttachmentLimits.pieceBytes, variant: variant))
    }

    public func chatReorder(thread: ChatThread, expected: [Int], order: [Int]) async throws -> Bool {
        struct Params: Encodable, Sendable { let thread: ChatThread; let expected: [Int]; let order: [Int] }
        return try await client.call("chat.reorder", params: Params(thread: thread, expected: expected, order: order))
    }

    public func chatQueuedRemove(thread: ChatThread, message: Int) async throws -> Bool {
        struct Params: Encodable, Sendable { let thread: ChatThread; let message: Int }
        return try await client.call("chat.queued.remove", params: Params(thread: thread, message: message))
    }

    public func chatStop(thread: ChatThread, turn: Int) async throws -> Bool {
        struct Params: Encodable, Sendable { let thread: ChatThread; let turn: Int }
        return try await client.call("chat.stop", params: Params(thread: thread, turn: turn))
    }

    public func earlierChat(thread: ChatThread, before: Int) async throws -> PhoneChat {
        let page: PhoneChat = try await client.call("chat.read", params: ChatThreadParams(thread: thread, before: before))
        guard page.key == thread.key, !page.messages.contains(where: { $0.id == before }), !page.messages.isEmpty else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Couldn't load earlier messages.")
        }
        return page
    }

    public func crewChat(_ request: CrewCall) async throws -> CrewResult {
        do {
            return try await client.call(request.method, params: request.params)
        } catch let error as CompanionRPCError where request.params.idempotencyKey != nil {
            var result = CrewResult()
            result.said = error.message
            return result
        }
    }

    public func chatRead(thread: ChatThread) async throws -> PhoneChat {
        try await client.call("chat.read", params: ChatThreadParams(thread: thread))
    }

    public func chatNew(thread: ChatThread) async throws -> ChatNewResult {
        try await client.call("chat.new", params: ChatThreadParams(thread: thread))
    }

    public func leadPins() async throws -> LeadPins {
        struct Empty: Encodable, Sendable {}
        return try await client.call("lead.pins.read", params: Empty())
    }

    public func pendingRequests() async throws -> [AdviceRequest] {
        struct Query: Encodable, Sendable { let pendingAdvice = true; let after: String? }
        struct Page: Decodable, Sendable { let result: [AdviceRequest]; let after: String? }
        var requests: [AdviceRequest] = []
        var seen = Set<String>()
        var cursor: String?
        repeat {
            let page: Page = try await client.call("chat.read", params: Query(after: cursor))
            guard page.result.allSatisfy({ seen.insert($0.id).inserted }),
                  page.after == nil || (page.after == page.result.last?.id && page.after != cursor)
            else { throw URLError(.cannotParseResponse) }
            requests += page.result
            cursor = page.after
        } while cursor != nil
        return requests
    }

    public func domainChat(leadId: String, conversationId: String?) async throws -> DomainChat {
        struct Query: Encodable, Sendable { let leadId: String; let conversationId: String? }
        let chat: DomainChat = try await client.call("chat.read", params: Query(leadId: leadId, conversationId: conversationId))
        return try chat.checked(leadId: leadId, conversationId: conversationId)
    }

    public func domainSend(_ message: DomainMessage) async throws -> DomainReceipt {
        try await client.call("chat.send", params: message)
    }

    public func setLeadPin(leadId: String, pinned: Bool, idempotencyKey: String) async throws -> LeadPins {
        struct Change: Encodable, Sendable { let leadId: String; let pinned: Bool; let idempotencyKey: String }
        return try await client.call("lead.pins.set", params: Change(leadId: leadId, pinned: pinned, idempotencyKey: idempotencyKey))
    }

    public func createTeamLead(_ request: NewDomainLead) async throws -> TeamLeadCreated {
        try await client.call("team.lead.create.v1", params: request)
    }

    public func adviceInbox() async throws -> AdviceInbox {
        struct Query: Encodable, Sendable { let pendingAdvice: Bool }
        return try await client.call("chat.read", params: Query(pendingAdvice: true))
    }

    public func decideAdvice(id: String, send: Bool) async throws {
        struct Decision: Encodable, Sendable { let advice, idempotencyKey: String }
        struct Reply: Decodable, Sendable { let ok: Bool }
        let params = Decision(advice: id, idempotencyKey: UUID().uuidString.lowercased())
        let reply: Reply = try await client.call(send ? "chat.card.confirm" : "chat.card.dismiss", params: params)
        guard reply.ok else { throw URLError(.badServerResponse) }
    }

    public func teamLeads() async throws -> TeamLeadsRead {
        struct Empty: Encodable, Sendable {}
        return try await client.call("team.leads.v1", params: Empty())
    }

    public func createTeamLead(name: String, projects: [String], idempotencyKey: String) async throws -> TeamLeadCreated {
        try await createTeamLead(NewDomainLead(name: name, projects: projects, idempotencyKey: idempotencyKey))
    }

    public func chatSend(thread: ChatThread, text: String, idempotencyKey: String, crew: Int) async throws -> ChatSendResult {
        try await client.call("chat.send", params: Self.chatSendParams(thread: thread, text: text, idempotencyKey: idempotencyKey, crew: crew))
    }

    public func chatSend(thread: ChatThread, text: String, idempotencyKey: String) async throws -> ChatSendResult {
        try await client.call("chat.send", params: Self.chatSendParams(thread: thread, text: text, idempotencyKey: idempotencyKey))
    }

    public func watchChat(thread: ChatThread) async throws -> AsyncThrowingStream<ChatWatchRecord, Error> {
        let raw = try await client.watch(method: "chat.watch.subscribe", params: ChatThreadParams(thread: thread))
        let pull = ChatRecordPull(raw)
        return AsyncThrowingStream { try await pull.next() }
    }

    // MARK: Toolroll updates (`update.v1`)

    private struct UpdateChallengeParams: Encodable, Sendable {
        let verb = "update"
        let action: String
        let attemptId: String?
        let from: String?
        let to: String?
        let when: String?
        let at: String?
        let escalate: Bool?
        let forceFresh = true

        enum CodingKeys: String, CodingKey {
            case verb, action, attemptId, from, to, when, at, escalate, forceFresh
        }

        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(verb, forKey: .verb)
            try c.encode(action, forKey: .action)
            // Always send `attemptId` (including explicit JSON null for fresh start before any prior attempt)
            // so the Mac enforces exact attempt identity on every challenge and rejects stale states.
            try c.encode(attemptId, forKey: .attemptId)
            try c.encodeIfPresent(from, forKey: .from)
            try c.encodeIfPresent(to, forKey: .to)
            try c.encodeIfPresent(when, forKey: .when)
            try c.encodeIfPresent(at, forKey: .at)
            try c.encodeIfPresent(escalate, forKey: .escalate)
            try c.encode(forceFresh, forKey: .forceFresh)
        }
    }

    private struct UpdateStartParams: Encodable, Sendable {
        let when: String
        let at: String?
        let version: String?
        let escalate: Bool?
        let attemptId: String?
        let challenge: String
        let assertion: WebAuthnAssertion

        enum CodingKeys: String, CodingKey {
            case when, at, version, escalate, attemptId, challenge, assertion
        }

        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(when, forKey: .when)
            try c.encodeIfPresent(at, forKey: .at)
            try c.encodeIfPresent(version, forKey: .version)
            try c.encodeIfPresent(escalate, forKey: .escalate)
            try c.encode(attemptId, forKey: .attemptId)
            try c.encode(challenge, forKey: .challenge)
            try c.encode(assertion, forKey: .assertion)
        }
    }

    private struct UpdateTargetParams: Encodable, Sendable {
        let to: String?
        let attemptId: String?
        let challenge: String
        let assertion: WebAuthnAssertion

        enum CodingKeys: String, CodingKey {
            case to, attemptId, challenge, assertion
        }

        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encodeIfPresent(to, forKey: .to)
            try c.encode(attemptId, forKey: .attemptId)
            try c.encode(challenge, forKey: .challenge)
            try c.encode(assertion, forKey: .assertion)
        }
    }

    public func whatsNew(before: String?) async throws -> WhatsNew {
        try await client.call("whats-new", params: before.map { ["before": $0] } ?? [:])
    }

    public func updateStatus() async throws -> UpdateStatus {
        try await client.call(UpdateFeature.statusMethod, params: EmptyParams())
    }

    public func updateChallenge(
        action: UpdateActionKind,
        attemptId: String?,
        from: String?,
        to: String?,
        when: UpdateWhen?,
        at: String?,
        escalate: Bool?
    ) async throws -> ApprovalChallengeResponse {
        try await client.call(
            "approval.challenge",
            params: UpdateChallengeParams(
                action: action.rawValue,
                attemptId: attemptId,
                from: from,
                to: to,
                when: when?.rawValue,
                at: at,
                escalate: escalate
            )
        )
    }

    public func startUpdate(
        when: UpdateWhen,
        at: String?,
        version: String?,
        escalate: Bool,
        attemptId: String?,
        challenge: String,
        assertion: WebAuthnAssertion
    ) async throws -> UpdateActedResponse {
        try await client.call(
            UpdateFeature.startMethod,
            params: UpdateStartParams(
                when: when.rawValue,
                at: at,
                version: version,
                escalate: escalate ? true : nil,
                attemptId: attemptId,
                challenge: challenge,
                assertion: assertion
            )
        )
    }

    public func cancelUpdate(
        to: String?,
        attemptId: String?,
        challenge: String,
        assertion: WebAuthnAssertion
    ) async throws -> UpdateActedResponse {
        try await client.call(
            UpdateFeature.cancelMethod,
            params: UpdateTargetParams(
                to: to,
                attemptId: attemptId,
                challenge: challenge,
                assertion: assertion
            )
        )
    }

    public func rollbackUpdate(
        to: String?,
        attemptId: String?,
        challenge: String,
        assertion: WebAuthnAssertion
    ) async throws -> UpdateActedResponse {
        try await client.call(
            UpdateFeature.rollbackMethod,
            params: UpdateTargetParams(
                to: to,
                attemptId: attemptId,
                challenge: challenge,
                assertion: assertion
            )
        )
    }

    /// Maps a stream of CHUNK payloads to live records. A record this build can't read, or of a kind it doesn't know,
    /// is skipped, never fatal (B3).
    /// Pulled on demand (nothing reads ahead of the consumer), so the watch's credit tracks what's actually been
    /// taken. Dropping the returned stream drops the inner one, which sends CANCEL.
    static func decodeRecords(_ raw: AsyncThrowingStream<Data, Error>) -> AsyncThrowingStream<LiveRecord, Error> {
        let pull = RecordPull(raw)
        return AsyncThrowingStream { try await pull.next() }
    }
}

/// One consumer's pull through a watch's payloads, decoding as it goes.
private final class RecordPull: @unchecked Sendable {
    private var iterator: AsyncThrowingStream<Data, Error>.Iterator
    private let decoder = JSONDecoder()

    init(_ raw: AsyncThrowingStream<Data, Error>) {
        iterator = raw.makeAsyncIterator()
    }

    func next() async throws -> LiveRecord? {
        while let payload = try await iterator.next() {
            if let record = try? decoder.decode(LiveRecord.self, from: payload), record.kind != .other { return record }
        }
        return nil
    }
}

/// One consumer's pull through a chat watch, skipping records of kinds this build doesn't know.
private final class ChatRecordPull: @unchecked Sendable {
    private var iterator: AsyncThrowingStream<Data, Error>.Iterator

    init(_ raw: AsyncThrowingStream<Data, Error>) {
        iterator = raw.makeAsyncIterator()
    }

    func next() async throws -> ChatWatchRecord? {
        while let payload = try await iterator.next() {
            let record = ChatWatchRecord.decode(payload)
            if record != .other { return record }
        }
        return nil
    }
}

// MARK: - Demo (zero network)

#if DEBUG
/// What a real Mac answered, drawn by the demo for pictures: `TOOLROLL_READS=<folder>/<state>` (scripts/for-you-e2e.mjs
/// --reads writes the files). Never in a release.
enum SavedReads {
    static func read<Value: Decodable>(_ name: String, as type: Value.Type) -> Value? {
        guard let path = ProcessInfo.processInfo.environment["TOOLROLL_READS"],
              let data = FileManager.default.contents(atPath: "\(path)-\(name).json") else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }
}
#endif

/// The built-in demo workspace: fixed fixtures in the Engine API shapes, a simulated live watch.
public struct DemoCompanionSource: CompanionDataSource {
    public func alertTarget(_ id: Int) async throws -> AlertTarget? {
        let read = CompanionDemoFlow.read
        return id == 7 ? AlertTarget(id: id, place: .workflow, flow: read.flow.id, card: read.card.id) : nil
    }

    static let demoMergeHead = "3f2a1c9d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39"
    let sampleLead = DemoLeadChoices()
    let sampleSignIn = DemoAgentSignIn()
    /// Simulated latency, so loading states are real in the demo too.
    private let latency: Duration
    private let recordInterval: Duration

    public init(latency: Duration = .milliseconds(150), recordInterval: Duration = .milliseconds(1400)) {
        self.latency = latency
        self.recordInterval = recordInterval
    }

    public func workRows(view: WorkView, cursor: String?) async throws -> WorkRows {
        try await Task.sleep(for: latency)
        #if DEBUG
        if let saved = SavedReads.read("work", as: WorkRows.self) {
            guard view != .needsYou, view != .all else { return saved }
            return WorkRows(projectName: saved.projectName, needsCount: saved.askingCount, rows: saved.rows.filter { $0.rank == (view == .queued ? 2 : view == .running ? 1 : 3) }, room: saved.room)
        }
        #endif
        let all = try CompanionDemoFixtures.workRows()
        let rows: [WorkRow]
        switch view {
        case .all: rows = all.rows
        case .needsYou: rows = all.rows.filter { $0.rank == 0 }
        case .running: rows = all.rows.filter { $0.group == .building }
        case .queued: rows = all.rows.filter { $0.rank == 2 }
        case .archived: rows = all.rows
        case .completed: rows = all.rows.filter { $0.rank == 3 }
        }
        let asks = all.needs.contains { $0.key == .decide }
            ? [CompanionDemoFlow.need] + (await DemoDirectChatBook.shared.turbo.needs) : []
        let needs = all.needs.map { group in
            group.key == .decide ? NeedGroup(key: group.key, label: group.label, count: group.count + asks.count, rows: asks + group.rows) : group
        }
        return WorkRows(
            version: all.version, project: all.project, projectName: all.projectName, needsCount: all.needsCount + asks.count,
            groups: nil, rows: rows, needs: needs, next: nil, room: all.room
        )
    }

    public func taskSteps(task: String) async throws -> StepCards {
        #if DEBUG
        if HomeSample.current == .workflowTwo, task == CompanionDemoFixtures.doneTask { try await DemoCue.first() }
        #endif
        try await Task.sleep(for: latency)
        #if DEBUG
        if let saved = SavedReads.read("steps", as: StepCards.self), saved.task.id == task { return saved }
        if task == CompanionDemoFixtures.runningTask, ProcessInfo.processInfo.arguments.contains("crew-answers") {
            let answers = await DemoChatBook.shared.answers(for: task)
            return CompanionDemoFixtures.answerSteps(answers)
        }
        #endif
        return try CompanionDemoFixtures.steps(task: task)
    }

    /// The demo's finished results carry a build handoff; the rest have no result yet.
    public func taskResult(task: String) async throws -> PhoneTaskResult {
        try await Task.sleep(for: latency)
        guard task == CompanionDemoFixtures.reviewTask || task == CompanionDemoFixtures.doneTask else {
            return PhoneTaskResult(task: task, deliverable: "code", run: nil, summary: nil, report: nil, handoff: nil, screenshots: [])
        }
        let handoff = TaskResultHandoff(
            conclusion: "Rate limits now apply per account instead of per address, with the old limits kept as the default.",
            changes: ["Moved the limiter key from the address to the account"],
            verification: ["npm test: 42 passed"],
            notDone: ["The admin screen still shows per-address counts"],
            risks: ["Accounts shared by a team now share one limit"]
        )
        return PhoneTaskResult(task: task, deliverable: "code", run: 1, summary: handoff.conclusion, report: nil, handoff: handoff,
                               screenshots: [.init(caption: "Limits page after the change")])
    }

    public func taskDiff(task: String, run: Int?) async throws -> ResultDiff {
        try await Task.sleep(for: latency)
        return try CompanionDemoFixtures.diff(task: task)
    }

    public func taskDiffFile(task: String, run: Int, file: Int) async throws -> ResultDiffFile {
        try await Task.sleep(for: latency)
        return try CompanionDemoFixtures.diffFile(task: task, file: file)
    }

    public func runWindow(run: Int, cursor: String?) async throws -> LiveSessionWindow {
        try await Task.sleep(for: latency)
        let window = try CompanionDemoFixtures.liveWindow(run: run)
        // Rebase the sample records onto the last couple of minutes, so they read as live.
        let records = window.window.records ?? []
        let formatter = ISO8601DateFormatter()
        let now = Date()
        let rebased = records.enumerated().map { index, record in
            LiveRecord(
                kind: record.kind, at: formatter.string(from: now.addingTimeInterval(Double(index - records.count) * 20)),
                text: record.text, stepId: record.stepId, stepKind: record.stepKind, target: record.target,
                ok: record.ok, out: record.out, stream: record.stream, detail: record.detail, desc: record.desc,
                dropped: record.dropped
            )
        }
        let w = window.window
        return LiveSessionWindow(
            version: window.version, session: window.session, room: window.room, live: window.live, file: window.file,
            window: LiveWindow(
                ok: w.ok, records: rebased, cursor: w.cursor, restarted: w.restarted, earlier: w.earlier,
                quarantined: w.quarantined, skipped: w.skipped, more: w.more, reason: w.reason
            )
        )
    }

    public func watchRun(run: Int, cursor: String?) async throws -> AsyncThrowingStream<LiveRecord, Error> {
        let script = CompanionDemoFixtures.liveScript
        let interval = recordInterval
        let (stream, continuation) = AsyncThrowingStream<LiveRecord, Error>.makeStream()
        let task = Task {
            var index = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                if Task.isCancelled { break }
                let now = ISO8601DateFormatter().string(from: Date())
                let next = script[index % script.count]
                continuation.yield(LiveRecord(
                    kind: next.kind, at: now, text: next.text, stepId: next.stepId, stepKind: next.stepKind,
                    target: next.target, ok: next.ok
                ))
                index += 1
            }
            continuation.finish()
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }

    public static let demoPasskeyStatus = PasskeyStatus(
        registered: true, count: 1, enrollmentOpen: false, rpId: "toolroll.dev", windowMinutes: 15, freshUntil: nil,
        passkeys: [PasskeySummary(label: "iPhone", createdAt: "2026-11-27T09:00:00.000Z")]
    )

    public func passkeyStatus() async throws -> PasskeyStatus { Self.demoPasskeyStatus }

    public func passkeyLock() async throws -> PasskeyLockResponse {
        PasskeyLockResponse(ok: true, locked: true)
    }

    public func passkeyRegisterBegin() async throws -> PasskeyRegisterBeginResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "The demo has no passkeys to set up.")
    }

    public func passkeyRegisterFinish(
        challenge: String, credentialId: String, clientDataJSON: String, attestationObject: String, label: String?
    ) async throws -> PasskeyRegisterFinishResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "The demo has no passkeys to set up.")
    }

    public func approvalChallenge(
        verb: PasskeyApprovalVerb,
        task: String,
        digest: String?,
        runId: Int?,
        receiptDigest: String?,
        note: String?,
        publish: Bool?,
        forceFresh: Bool?
    ) async throws -> ApprovalChallengeResponse {
        try await Task.sleep(for: latency)
        let wording = verb == .approve
            ? "Approve task \(task) plan (\((digest ?? "").prefix(12)))"
            : verb == .resume ? "Resume task \(task) from attempt #\(runId ?? 0)"
            : "Accept task \(task) result (\((receiptDigest ?? "").prefix(12)))"
        return ApprovalChallengeResponse(
            challenge: "ZGVtby1jaGFsbGVuZ2U",
            rpId: "toolroll.dev",
            allowCredentials: [PasskeyCredentialDescriptor(id: "ZGVtby1jcmVk", type: "public-key")],
            userVerification: "required",
            verb: verb.rawValue,
            wording: wording,
            expiresAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(120)),
            freshApproved: false,
            freshUntil: nil,
            // The demo binds exactly what was asked, as a real Mac would for a current card.
            binding: ChallengeBinding(verb: verb.rawValue, taskId: task, runId: runId, receiptDigest: receiptDigest, publish: publish, sawDigest: digest)
        )
    }

    public func approveTask(task: String, digest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskApproveResponse {
        try await approveTask(task: task, digest: digest, note: nil, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion, useFreshSession: useFreshSession)
    }

    public func approveTask(task: String, digest: String, note: String?, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskApproveResponse {
        try await Task.sleep(for: latency)
        return TaskApproveResponse(
            ok: true, approved: true, task: task, digest: digest,
            freshUntil: ISO8601DateFormatter().string(from: Date().addingTimeInterval(900)),
            noteSaved: note != nil ? true : nil
        )
    }

    public func acceptTask(task: String, runId: Int?, receiptDigest: String, note: String?, publish: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskAcceptResponse {
        try await Task.sleep(for: latency)
        return TaskAcceptResponse(ok: true, accepted: true, published: publish, freshUntil: ISO8601DateFormatter().string(from: Date().addingTimeInterval(900)))
    }

    /// The demo's finishing acts: the terms a real Mac would send, for the sample task's sample commit (nothing happens).
    public func finishChallenge(_ request: FinishRequest) async throws -> ApprovalChallengeResponse {
        try await Task.sleep(for: latency)
        let expires = ISO8601DateFormatter().string(from: Date().addingTimeInterval(120))
        let head = Self.demoMergeHead
        let binding: ChallengeBinding
        let terms: FinishTerms
        let wording: String
        switch request {
        case .openPullRequest(let task, let runId, let receipt):
            binding = ChallengeBinding(verb: "accept", taskId: task, runId: runId, receiptDigest: receipt, publish: true,
                                       destination: PublishDestination(githubRepo: "acme/api-gateway", remote: "origin", base: "main", headPrefix: "toolroll/", draft: false))
            terms = FinishTerms(kind: "open-pr", title: "Open pull request", lines: ["A pull request opens on acme/api-gateway into main from this exact commit."],
                                target: "acme/api-gateway into main")
            wording = "Accept task \(task) result (\(receipt.prefix(12))) and open pull request"
        case .land(let task, let undo):
            binding = ChallengeBinding(verb: "land", taskId: task, planKey: "0f1e2d3c4b5a6978", into: nil, undo: undo)
            terms = FinishTerms(kind: undo ? "undo" : "land", title: undo ? "Undo landing" : "Land on main",
                                lines: undo
                                    ? ["Undo the landing of 3f2a1c9 on main (no folder has main checked out; only the branch moves).",
                                       "A new commit reverts exactly what it changed; nothing is rewritten. No check runs on the undo."]
                                    : ["Lands 1 commit on main: src/limits.ts (+12 −3).", "Updates main and the files in your clean project folder."],
                                branch: "main", commit: head, onto: "9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b", checks: "passed", handoff: false, remembers: false)
            wording = "\(undo ? "Undo landing" : "Land") task \(task) (0f1e2d3c4b5a6978)"
        case .ship(let task, let runId, let anyway):
            binding = ChallengeBinding(verb: "ship", taskId: task, runId: runId, prNumber: 42, headSha: head, method: "squash", anyway: anyway,
                                       githubRepo: "acme/api-gateway", base: "main")
            terms = FinishTerms(kind: "merge", title: "Merge pull request #42", lines: ["Squash-merges PR #42 into main and deletes its branch."],
                                checks: "Ready to merge", checksDetail: "CI passed on GitHub.", pr: 42, url: "https://github.com/acme/api-gateway/pull/42",
                                head: head, method: "squash", base: "main", githubRepo: "acme/api-gateway")
            wording = "Merge PR #42 for task \(task) at \(head.prefix(10)) (squash)"
        }
        return ApprovalChallengeResponse(
            challenge: "ZGVtby1maW5pc2g", rpId: "toolroll.dev", allowCredentials: [PasskeyCredentialDescriptor(id: "ZGVtby1jcmVk", type: "public-key")],
            userVerification: "required", verb: binding.verb, wording: wording, expiresAt: expires, freshApproved: false, freshUntil: nil,
            binding: binding, terms: terms
        )
    }

    public func landTask(task: String, key: String, into: String?, undo: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskLandResponse {
        try await Task.sleep(for: latency)
        return TaskLandResponse(ok: true, landed: true, replayed: false, branch: "main", commit: "3f2a1c9d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39", mode: undo ? "ref" : "files")
    }

    public func shipTask(runId: Int, anyway: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskShipResponse {
        try await Task.sleep(for: latency)
        return TaskShipResponse(ok: true, shipped: true, commit: "b1c2d3e4f5a6978877665544332211ffeeddccbb")
    }

    public func resumeTask(task: String, runId: Int, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskResumeResponse {
        try await Task.sleep(for: latency)
        return TaskResumeResponse(ok: true, resumed: true, task: task, runId: runId)
    }

    public var supportsApprovalsUnlock: Bool { false }

    public func approvalsUnlockChallenge(minutes: Int) async throws -> ApprovalChallengeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "The demo has nothing to unlock.")
    }

    public func approvalsUnlock(minutes: Int, challenge: String, assertion: WebAuthnAssertion) async throws -> ApprovalsUnlockResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "The demo has nothing to unlock.")
    }

    public func runWindow(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> LiveSessionWindow {
        guard file == .sub else { return try await runWindow(run: run, cursor: cursor) }
        try await Task.sleep(for: latency)
        let now = ISO8601DateFormatter().string(from: Date())
        let records: [LiveRecord] = [
            LiveRecord(kind: .child, at: now, stream: 1, parent: "step-1", desc: "Inspect diff helpers"),
            LiveRecord(kind: .step, at: now, stepId: "sub-1", stepKind: "command", target: "swift test --filter LiveFleet", stream: 1),
            LiveRecord(kind: .done, at: now, stepId: "sub-1", ok: true, out: ["Test run with 12 tests passed."], stream: 1),
            LiveRecord(kind: .child, at: now, stream: 2, parent: "step-1", desc: "Check edge cases"),
            LiveRecord(kind: .step, at: now, stepId: "sub-2", stepKind: "read", target: "Sources/CompanionLiveFleet.swift", stream: 2),
        ]
        return LiveSessionWindow(
            version: 1,
            session: LiveSessionRef(kind: "run", id: .run(run), task: nil),
            room: "agent:\(run)",
            live: true,
            file: "sub",
            window: LiveWindow(ok: true, records: records, cursor: "demo-sub-1", restarted: false, earlier: false, quarantined: 0, skipped: 0, more: false, reason: nil)
        )
    }

    public func watchRun(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> AsyncThrowingStream<LiveRecord, Error> {
        guard file == .sub else { return try await watchRun(run: run, cursor: cursor) }
        let interval = recordInterval
        let (stream, continuation) = AsyncThrowingStream<LiveRecord, Error>.makeStream()
        let task = Task {
            try? await Task.sleep(for: interval)
            if !Task.isCancelled {
                let now = ISO8601DateFormatter().string(from: Date())
                continuation.yield(LiveRecord(kind: .done, at: now, stepId: "sub-2", ok: true, out: ["Verified defensive decoding"], stream: 2))
            }
            continuation.finish()
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }

    public func agentsLive() async throws -> LiveFleetResponse {
        try await Task.sleep(for: latency)
        let all = try CompanionDemoFixtures.workRows()
        let running = all.rows.filter { $0.group == .building }
        let tiles: [LiveFleetTile] = running.enumerated().map { idx, row in
            LiveFleetTile(
                runId: idx == 0 ? CompanionDemoFixtures.runningRun : CompanionDemoFixtures.runningRun + idx,
                taskId: row.id,
                title: row.title,
                project: row.project,
                role: "builder",
                provider: "claude",
                model: "sonnet",
                state: "working",
                now: row.detail ?? "Running unit tests",
                plan: LivePlan(summary: "Plan · 2 of 4 done", items: [
                    .init(text: "Read output as it arrives", status: "done"), .init(text: "Keep the newest line in view", status: "done"),
                    .init(text: "Run the tests", status: "active"), .init(text: "Try it on a slow connection", status: "todo"),
                ]),
                subagentCount: 2,
                changedFiles: 3,
                insertions: 48,
                deletions: 9,
                startedAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(-185)),
                local: true
            )
        }
        return LiveFleetResponse(version: 1, tiles: tiles)
    }

    public func liveRunDiff(runId: Int) async throws -> LiveRunDiff {
        try await Task.sleep(for: latency)
        let sample = try CompanionDemoFixtures.diff(task: CompanionDemoFixtures.reviewTask)
        return LiveRunDiff(
            version: sample.version,
            task: CompanionDemoFixtures.runningTask,
            run: runId,
            totals: sample.totals,
            files: sample.files,
            patchTruncated: sample.patchTruncated,
            problem: sample.problem,
            live: true
        )
    }

    public func liveRunDiffFile(runId: Int, file: Int) async throws -> LiveRunDiffFile {
        try await Task.sleep(for: latency)
        let sample = try CompanionDemoFixtures.diffFile(task: CompanionDemoFixtures.reviewTask, file: file)
        return LiveRunDiffFile(
            version: sample.version,
            task: CompanionDemoFixtures.runningTask,
            run: runId,
            file: sample.file,
            linesTruncated: sample.linesTruncated,
            live: true
        )
    }

    public func liveRunDiffContext(runId: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext {
        guard file == 1, from > 0, count > 0 else {
            throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "The demo has only the changes for this file.")
        }
        let header = ["import Foundation", "", "public enum CompanionFrameType: UInt8, Sendable {"] +
            ["req", "res", "chunk", "credit", "cancel", "ping", "pong", "end", "error", "reqChunk", "termIn"]
                .enumerated().map { "\tcase \($0.element) = \($0.offset + 1)" } + ["}", "", ""]
        let lines = header.enumerated().dropFirst(from - 1).prefix(count).map {
            ResultDiffContext.Line(line: $0.offset + 1, text: $0.element)
        }
        return ResultDiffContext(version: 1, task: CompanionDemoFixtures.runningTask, run: runId, file: file,
                                 from: from, snapshot: nil, lines: lines, lineCount: 24, problem: nil)
    }

    public func pauseTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult {
        try await Task.sleep(for: latency)
        return TaskPauseResumeResult(ok: true, id: request.task, paused: true, resumed: false)
    }

    public func resumeLiveTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult {
        try await Task.sleep(for: latency)
        return TaskPauseResumeResult(ok: true, id: request.task, paused: false, resumed: true)
    }

    public func taskResult(task: String, run: Int?) async throws -> TaskResultEvidence {
        try await Task.sleep(for: latency)
        return try CompanionDemoResult.evidence(task: task)
    }

    public func taskResultImage(task: String, run: Int, artifact: Int) async throws -> Data {
        try await Task.sleep(for: latency)
        return try CompanionDemoResult.image(artifact: artifact)
    }

    public func directList() async throws -> [DirectChatSummary] {
        await DemoDirectChatBook.shared.list()
    }

    public func directRead(_ id: String, version: String?) async throws -> DirectRead {
        try await DemoDirectChatBook.shared.read(id, version: version)
    }

    public func directSend(_ id: String, message: String, key: String, asking: DirectChat.Asking?) async throws -> DirectChatStartedResponse {
        DirectChatStartedResponse(ok: true, threadId: try await DemoDirectChatBook.shared.send(id, message: message))
    }

    public func directStop(_ id: String) async throws { await DemoDirectChatBook.shared.stopTurbo(id) }

    public func directTerminalClose(_ id: String) async throws -> DirectTerminalCloseResult {
        try await DemoDirectChatBook.shared.closeTerminal(id)
    }
}

public extension LiveCompanionSource {
    func appearance(_ value: AppearancePreference?, migrate: Bool) async throws -> AppearancePreference {
        try await client.call(value == nil ? "appearance.read" : "appearance.save",
                              params: value?.fields(migrate: migrate) ?? [:])
    }
}

public extension CompanionDataSource {
    func appearance(_ value: AppearancePreference?, migrate: Bool) async throws -> AppearancePreference {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Connect to sync appearance.")
    }
}

public extension CompanionDataSource {
    func earlierOutput(task: String, run: Int, artifact: Int, before: Int) async throws -> [ResultCheckOutput.Line] {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Earlier lines are unavailable.")
    }

    func earlierChat(thread: ChatThread, before: Int) async throws -> PhoneChat {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Earlier messages are unavailable.")
    }
}

#if DEBUG
/// A UI test says when the demo may go on, once it has read what is on screen.
enum DemoCue {
    private static let given = OSAllocatedUnfairLock(initialState: 0)
    private static let listening: Bool = {
        var token: Int32 = 0
        return notify_register_dispatch("dev.toolroll.demo.step", &token, .main) { _ in given.withLock { $0 += 1 } } == NOTIFY_STATUS_OK
    }()

    static var count: Int { listening ? given.withLock { $0 } : .max }

    /// `--debug-state workflow-two`: the second step's Mac answers on the first cue.
    static func first() async throws {
        while count < 1 { try await Task.sleep(for: .milliseconds(20)) }
    }
}
#endif
