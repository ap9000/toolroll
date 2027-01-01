import Foundation
import Testing
@testable import ToolrollCompanionCore

/// A data source that answers approvals from a script and records what the phone sent.
private final class ScriptedApprovals: CompanionDataSource, @unchecked Sendable {
    struct Sent: Equatable {
        let method: String
        let key: String?
        let fresh: Bool?
        let forceFresh: Bool?
        let hasAssertion: Bool
    }

    private let lock = NSLock()
    private var _sent: [Sent] = []
    private var _submittedChallenges: [String] = []
    private var submits: [Result<Void, Error>]
    private var challenges: [Result<Void, Error>]
    private var minted = 0
    private let freshApproved: Bool

    private var releaseApproves: [Result<Void, Error>]
    private var _releaseDigests: [String] = []

    init(freshApproved: Bool = false, challenges: [Result<Void, Error>] = [], submits: [Result<Void, Error>], releaseApproves: [Result<Void, Error>] = []) {
        self.freshApproved = freshApproved
        self.challenges = challenges
        self.submits = submits
        self.releaseApproves = releaseApproves
    }

    /// The card digest each release call carried, in order.
    var releaseDigests: [String] { lock.withLock { _releaseDigests } }

    func releaseCard(task: String) async throws -> ReleaseCard {
        record(Sent(method: "release.card", key: nil, fresh: nil, forceFresh: nil, hasAssertion: false))
        return releaseCardFixture(digest: "card-2")
    }

    func releaseChallenge(task: String, cardDigest: String) async throws -> ApprovalChallengeResponse {
        record(Sent(method: "approval.challenge", key: nil, fresh: nil, forceFresh: true, hasAssertion: false))
        lock.withLock { _releaseDigests.append(cardDigest) }
        return ApprovalChallengeResponse(
            challenge: "release-challenge", rpId: "toolroll.dev", allowCredentials: [], userVerification: "required",
            verb: "approve", wording: "Approve release 0.9.144 (abc1234)", expiresAt: "2026-12-06T10:00:00Z", freshApproved: false
        )
    }

    func approveRelease(task: String, cardDigest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskApproveResponse {
        record(Sent(method: "release.approve", key: idempotencyKey, fresh: false, forceFresh: nil, hasAssertion: true))
        let next: Result<Void, Error> = lock.withLock {
            _releaseDigests.append(cardDigest)
            _submittedChallenges.append(challenge)
            return releaseApproves.isEmpty ? .success(()) : releaseApproves.removeFirst()
        }
        try next.get()
        return TaskApproveResponse(ok: true, approved: true, task: task)
    }

    var sent: [Sent] { lock.withLock { _sent } }
    /// The challenge each task.approve / task.accept carried, in order.
    var submittedChallenges: [String] { lock.withLock { _submittedChallenges } }

    private func record(_ s: Sent) { lock.withLock { _sent.append(s) } }
    private func nextSubmit(challenge: String) throws {
        let next: Result<Void, Error> = lock.withLock {
            _submittedChallenges.append(challenge)
            return submits.isEmpty ? .success(()) : submits.removeFirst()
        }
        try next.get()
    }

    func approvalChallenge(verb: PasskeyApprovalVerb, task: String, digest: String?, runId: Int?, receiptDigest: String?, note: String?, publish: Bool?, forceFresh: Bool?) async throws -> ApprovalChallengeResponse {
        record(Sent(method: "approval.challenge", key: nil, fresh: nil, forceFresh: forceFresh, hasAssertion: false))
        let (next, n): (Result<Void, Error>, Int) = lock.withLock {
            minted += 1
            return (challenges.isEmpty ? .success(()) : challenges.removeFirst(), minted)
        }
        try next.get()
        let fresh = freshApproved && forceFresh != true
        return ApprovalChallengeResponse(
            challenge: fresh ? "" : "challenge-\(n)", rpId: "toolroll.dev", allowCredentials: [], userVerification: "required",
            verb: verb.rawValue, wording: "Approve task \(task) plan", expiresAt: "2026-11-27T10:00:00Z", freshApproved: fresh
        )
    }

    func approveTask(task: String, digest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskApproveResponse {
        record(Sent(method: "task.approve", key: idempotencyKey, fresh: useFreshSession, forceFresh: nil, hasAssertion: assertion != nil))
        try nextSubmit(challenge: challenge)
        return TaskApproveResponse(ok: true, approved: true, task: task, digest: digest)
    }

    func acceptTask(task: String, runId: Int?, receiptDigest: String, note: String?, publish: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskAcceptResponse {
        record(Sent(method: "task.accept", key: idempotencyKey, fresh: useFreshSession, forceFresh: nil, hasAssertion: assertion != nil))
        try nextSubmit(challenge: challenge)
        return TaskAcceptResponse(ok: true, accepted: true, published: publish)
    }

    // Unused by these tests.
    func workRows(view: WorkView, cursor: String?) async throws -> WorkRows { throw CancellationError() }
    func taskSteps(task: String) async throws -> StepCards { throw CancellationError() }
    func taskDiff(task: String, run: Int?) async throws -> ResultDiff { throw CancellationError() }
    func taskDiffFile(task: String, run: Int, file: Int) async throws -> ResultDiffFile { throw CancellationError() }
    func runWindow(run: Int, cursor: String?) async throws -> LiveSessionWindow { throw CancellationError() }
    func watchRun(run: Int, cursor: String?) async throws -> AsyncThrowingStream<LiveRecord, Error> { throw CancellationError() }
    func passkeyStatus() async throws -> PasskeyStatus { throw CancellationError() }
    func passkeyLock() async throws -> PasskeyLockResponse { throw CancellationError() }
    func passkeyRegisterBegin() async throws -> PasskeyRegisterBeginResponse { throw CancellationError() }
    func passkeyRegisterFinish(challenge: String, credentialId: String, clientDataJSON: String, attestationObject: String, label: String?) async throws -> PasskeyRegisterFinishResponse { throw CancellationError() }
    var supportsApprovalsUnlock: Bool { false }
    func approvalsUnlockChallenge(minutes: Int) async throws -> ApprovalChallengeResponse { throw CancellationError() }
    func approvalsUnlock(minutes: Int, challenge: String, assertion: WebAuthnAssertion) async throws -> ApprovalsUnlockResponse { throw CancellationError() }
    func chatRead(thread: ChatThread) async throws -> PhoneChat { throw CancellationError() }
    func chatSend(thread: ChatThread, text: String, idempotencyKey: String) async throws -> ChatSendResult { throw CancellationError() }
    func watchChat(thread: ChatThread) async throws -> AsyncThrowingStream<ChatWatchRecord, Error> { throw CancellationError() }
}

private func releaseCardFixture(digest: String, stopped: String? = nil) -> ReleaseCard {
    ReleaseCard(
        taskId: "release-0.9.144", version: "0.9.144", pr: 563, branch: "release-0.9.144", commit: "abc1234def5678abc1234def5678abc1234def56",
        ci: .init(words: "GitHub CI passed on abc1234.", state: "passed"), changes: .init(heading: "Pull request #563's commits (1):", commits: [.init(sha: "abc1234def", subject: "Release 0.9.144")]),
        consequence: ["Approving runs the release check on abc1234, then deploys, merges, tags and publishes once GitHub CI and the check pass."],
        stopped: stopped, refusal: nil, approved: nil, digest: digest
    )
}

@Test("a stopped release's approval says to start it again on the Mac, never that the check starts")
func releaseConfirmationWhenStopped() {
    let approved = TaskApproveResponse(ok: true, approved: true)
    let stopped = releaseCardFixture(digest: "card-1", stopped: "The release isn't running (it stopped at check). After you approve, start it again on your Mac.")
    #expect(ReleaseApprovalCopy.confirmation(approved, card: stopped) == "Release approved · start it again on your Mac")
    #expect(ReleaseApprovalCopy.confirmation(approved, card: releaseCardFixture(digest: "card-1")) == "Release approved · the release check starts")
}

@Test("a release: challenge for the card digest, then the passkey, then release.approve with the same digest; never task.approve")
func releaseApprovalCallOrder() async throws {
    let source = ScriptedApprovals(submits: [])
    var asked: [String] = []
    let outcome = try await ReleaseApprovalRunner.run(releaseCardFixture(digest: "card-1"), source: source, idempotencyKey: "key-r") { challenge in
        asked.append(challenge.challenge)
        return assertion
    }
    guard case .approved(let response) = outcome else { Issue.record("expected approved"); return }
    #expect(response.approved)
    #expect(source.sent.map(\.method) == ["approval.challenge", "release.approve"])
    #expect(source.sent.first?.forceFresh == true)
    #expect(asked == ["release-challenge"])
    #expect(source.releaseDigests == ["card-1", "card-1"])
    #expect(source.submittedChallenges == ["release-challenge"])
}

@Test("a release the Mac refuses as changed: nothing approved, the card is read again and shown")
func releaseChangedReadsTheCardAgain() async throws {
    let source = ScriptedApprovals(submits: [], releaseApproves: [.failure(CompanionRPCError(code: "changed", message: "This release changed while you were reading it. Read it again."))])
    let outcome = try await ReleaseApprovalRunner.run(releaseCardFixture(digest: "card-1"), source: source) { _ in assertion }
    #expect(outcome == .changed(releaseCardFixture(digest: "card-2")))
    #expect(source.sent.map(\.method) == ["approval.challenge", "release.approve", "release.card"])
}

@Test("the on-your-Mac refusal never reads as a changed plan")
func releaseOnMacIsNotChanged() {
    let failure = ApprovalCopy.failure(code: "refused", message: "Approve this release on your Mac.", verb: .approve)
    #expect(failure.kind == .failed)
}

private let assertion = WebAuthnAssertion(credentialId: "Y3JlZA", clientDataJSON: "e30", authenticatorData: "AA", signature: "AA", userHandle: "dQ")
private let intent = ApprovalIntent.approve(task: "t-1", digest: "7a4e")

@MainActor
private func counterLedger() -> ApprovalKeyLedger {
    var n = 0
    return ApprovalKeyLedger { n += 1; return "key-\(n)" }
}

@MainActor
private func attempt(_ source: ScriptedApprovals, _ keys: ApprovalKeyLedger, alwaysAsk: Bool = false, intent: ApprovalIntent = intent) async -> Error? {
    do {
        _ = try await ApprovalRunner.run(intent, source: source, keys: keys, alwaysAsk: alwaysAsk) { _ in assertion }
        keys.settle(intent, error: nil)
        return nil
    } catch {
        keys.settle(intent, error: error)
        return error
    }
}

@Test("a retry after the connection dropped re-sends the same idempotency key")
@MainActor
func retryReusesKeyAfterUnknownOutcome() async {
    let keys = counterLedger()
    let source = ScriptedApprovals(submits: [.failure(CompanionConnectionError.closed), .success(())])
    #expect(await attempt(source, keys) is CompanionConnectionError)
    #expect(await attempt(source, keys) == nil)
    let approveKeys = source.sent.filter { $0.method == "task.approve" }.map(\.key)
    #expect(approveKeys == ["key-1", "key-1"])
    #expect(keys.pendingKey(for: intent) == nil)
}

@Test("a timeout and in_progress keep the key; a definite refusal drops it")
@MainActor
func refusalDropsKey() async {
    let keys = counterLedger()
    let source = ScriptedApprovals(submits: [
        .failure(CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "")),
        .failure(CompanionRPCError(code: "in_progress", message: "")),
        .failure(CompanionRPCError(code: "refused", message: "This plan changed. Refresh before approving.")),
        .success(()),
    ])
    for _ in 0..<4 { _ = await attempt(source, keys) }
    let approveKeys = source.sent.filter { $0.method == "task.approve" }.map(\.key)
    #expect(approveKeys == ["key-1", "key-1", "key-1", "key-2"])
    // The retries re-send the kept submission; only the first attempt and the one after the refusal ask for a challenge.
    #expect(source.sent.filter { $0.method == "approval.challenge" }.count == 2)
}

@Test("a committed accept whose answer was lost: the retry re-sends the original submission and gets the Mac's replay")
@MainActor
func lostAnswerReplaysOriginalSubmission() async {
    let keys = counterLedger()
    let accept = ApprovalIntent.accept(task: "t-1", runId: 7, receiptDigest: "r-1", note: "Known flake", publish: false)
    // The accept committed and changed the receipt: a new challenge for the old receipt is refused.
    let source = ScriptedApprovals(
        challenges: [.success(()), .failure(CompanionRPCError(code: "refused", message: "This result changed. Open the current result before accepting it."))],
        submits: [.failure(CompanionConnectionError.closed), .success(())]
    )
    var prompted = 0
    func run() async -> Error? {
        do {
            _ = try await ApprovalRunner.run(accept, source: source, keys: keys, alwaysAsk: false) { _ in prompted += 1; return assertion }
            keys.settle(accept, error: nil)
            return nil
        } catch {
            keys.settle(accept, error: error)
            return error
        }
    }
    #expect(await run() is CompanionConnectionError)
    #expect(await run() == nil)
    #expect(prompted == 1)
    #expect(source.sent.map(\.method) == ["approval.challenge", "task.accept", "task.accept"])
    #expect(source.sent.filter { $0.method == "task.accept" }.map(\.key) == ["key-1", "key-1"])
    #expect(source.sent.last?.hasAssertion == true)
    #expect(source.submittedChallenges == ["challenge-1", "challenge-1"])
    #expect(keys.pendingKey(for: accept) == nil)
}

@Test("a kept submission the Mac never ran, whose challenge expired: one new passkey ceremony with a new key")
@MainActor
func expiredReplayStartsOneNewCeremony() async {
    let keys = counterLedger()
    let source = ScriptedApprovals(submits: [
        .failure(CompanionConnectionError.closed),
        .failure(CompanionRPCError(code: "refused", message: "That approval challenge expired. Try again.")),
        .success(()),
    ])
    #expect(await attempt(source, keys) is CompanionConnectionError)
    #expect(await attempt(source, keys) == nil)
    #expect(source.sent.map(\.method) == ["approval.challenge", "task.approve", "task.approve", "approval.challenge", "task.approve"])
    #expect(source.sent.filter { $0.method == "task.approve" }.map(\.key) == ["key-1", "key-1", "key-2"])
    #expect(source.submittedChallenges == ["challenge-1", "challenge-1", "challenge-2"])
}

@Test("Always ask turned on since: a kept window submission isn't re-sent; the retry asks for a live passkey")
@MainActor
func alwaysAskSkipsWindowReplay() async {
    let keys = counterLedger()
    let source = ScriptedApprovals(freshApproved: true, submits: [.failure(CompanionConnectionError.closed), .success(())])
    #expect(await attempt(source, keys, alwaysAsk: false) is CompanionConnectionError)
    #expect(await attempt(source, keys, alwaysAsk: true) == nil)
    let sent = source.sent
    #expect(sent.map(\.method) == ["approval.challenge", "task.approve", "approval.challenge", "task.approve"])
    #expect(sent[2].forceFresh == true)
    #expect(sent[3].hasAssertion && sent[3].fresh == false)
}

@Test("a changed intent (new digest) gets its own key")
@MainActor
func newIntentNewKey() async {
    let keys = counterLedger()
    let source = ScriptedApprovals(submits: [.failure(CompanionConnectionError.closed), .success(())])
    _ = await attempt(source, keys)
    _ = await attempt(source, keys, intent: .approve(task: "t-1", digest: "b0b0"))
    #expect(source.sent.filter { $0.method == "task.approve" }.map(\.key) == ["key-1", "key-2"])
}

@Test("inside the unlocked window: no assertion; a step-up mints a new key and asks for a live challenge")
@MainActor
func stepUpRotatesKey() async throws {
    let keys = counterLedger()
    let source = ScriptedApprovals(freshApproved: true, submits: [
        .failure(CompanionRPCError(code: "passkey_step_up_required", message: "Your passkey window expired.")),
        .success(()),
    ])
    var prompted = 0
    let result = try await ApprovalRunner.run(intent, source: source, keys: keys, alwaysAsk: false) { _ in
        prompted += 1
        return assertion
    }
    #expect(result.usedPasskey)
    #expect(prompted == 1)
    let sent = source.sent
    #expect(sent.map(\.method) == ["approval.challenge", "task.approve", "approval.challenge", "task.approve"])
    #expect(sent[1] == .init(method: "task.approve", key: "key-1", fresh: true, forceFresh: nil, hasAssertion: false))
    #expect(sent[2].forceFresh == true)
    #expect(sent[3] == .init(method: "task.approve", key: "key-2", fresh: false, forceFresh: nil, hasAssertion: true))
}

@Test("a refused session proof retries the same terms with one live assertion")
@MainActor
func phoneSessionStepUp() async throws {
    let source = ScriptedApprovals(submits: [.failure(CompanionRPCError(code: ApprovalCopy.stepUpRequired, message: "")), .success(())])
    let challenge = ApprovalChallengeResponse(challenge: "review", rpId: "toolroll.dev", allowCredentials: [], userVerification: "required",
        verb: "approve", wording: "Approve", expiresAt: "", sessionEligible: true)
    var prompts = 0
    let result = try await ApprovalRunner.confirmAndSend(intent, challenge: challenge, source: source, keys: counterLedger()) { request in
        #expect(request.challenge == "review")
        if request.sessionEligible == true { return .session }
        prompts += 1
        return assertion
    }
    #expect(result.usedPasskey && prompts == 1)
}

@Test("inside the window without a step-up, the approval goes through with no passkey prompt")
@MainActor
func freshWindowApproves() async throws {
    let source = ScriptedApprovals(freshApproved: true, submits: [.success(())])
    let result = try await ApprovalRunner.run(intent, source: source, keys: counterLedger(), alwaysAsk: false) { _ in
        Issue.record("must not prompt")
        return assertion
    }
    #expect(!result.usedPasskey)
}

@Test("Always ask on this iPhone: forceFresh on the challenge and a live assertion, even when the Mac would allow the window")
@MainActor
func alwaysAskForcesLiveAssertion() async throws {
    let source = ScriptedApprovals(freshApproved: true, submits: [.success(())])
    let result = try await ApprovalRunner.run(intent, source: source, keys: counterLedger(), alwaysAsk: true) { _ in assertion }
    #expect(result.usedPasskey)
    #expect(source.sent.first?.forceFresh == true)
    #expect(source.sent.last?.fresh == false)
    #expect(source.sent.last?.hasAssertion == true)
}

@Test("cancelling the passkey sheet says nothing and sends nothing")
@MainActor
func cancelIsSilent() async {
    let source = ScriptedApprovals(submits: [])
    do {
        _ = try await ApprovalRunner.run(intent, source: source, keys: counterLedger(), alwaysAsk: false) { _ in throw CancellationError() }
        Issue.record("expected cancel")
    } catch {
        #expect(ApprovalCopy.failure(error, verb: .approve) == nil)
    }
    #expect(source.sent.map(\.method) == ["approval.challenge"])
}

private func json(_ value: some Encodable) throws -> [String: Any] {
    let data = try JSONEncoder().encode(value)
    return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
}

@Test("approval.challenge params: verb as a string, forceFresh sent only when asked, nil fields omitted")
func challengeParamsEncoding() throws {
    let forced = try json(LiveCompanionSource.challengeParams(
        verb: .approve, task: "t-1", digest: "7a4e", runId: nil, receiptDigest: nil, note: nil, publish: nil, forceFresh: true
    ))
    #expect(forced["verb"] as? String == "approve")
    #expect(forced["digest"] as? String == "7a4e")
    #expect(forced["forceFresh"] as? Bool == true)
    #expect(forced["runId"] == nil && forced["note"] == nil && forced["key"] == nil)
    let plain = try json(LiveCompanionSource.challengeParams(
        verb: .accept, task: "t-1", digest: nil, runId: 38, receiptDigest: "4a8d", note: "flaky", publish: false, forceFresh: nil
    ))
    #expect(plain["forceFresh"] == nil)
    #expect(plain["runId"] as? Int == 38)
    #expect(plain["publish"] as? Bool == false)
}

@Test("task.approve params: the assertion is omitted inside the window, present otherwise; the key is lowercase UUIDv4")
func approveParamsEncoding() throws {
    let key = UUID().uuidString.lowercased()
    #expect(key.range(of: #"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"#, options: .regularExpression) != nil)
    let fresh = try json(LiveCompanionSource.approveParams(task: "t", digest: "d", challenge: "", idempotencyKey: key, assertion: nil, useFreshSession: true))
    #expect(fresh["assertion"] == nil)
    #expect(fresh["note"] == nil)
    #expect(fresh["useFreshSession"] as? Bool == true)
    #expect(fresh["idempotencyKey"] as? String == key)
    let live = try json(LiveCompanionSource.approveParams(task: "t", digest: "d", note: "Keep old route", challenge: "c", idempotencyKey: key, assertion: assertion, useFreshSession: false))
    #expect((live["assertion"] as? [String: Any])?["credentialId"] as? String == "Y3JlZA")
    #expect(live["note"] as? String == "Keep old route")
    #expect(live["digest"] as? String == "d")
    #expect(fresh["digest"] as? String == "d")
    #expect(ApprovalIntent.approve(task: "t", digest: "one") != .approve(task: "t", digest: "two"))
    let withNote = ApprovalIntent.approve(task: "t", digest: "d", note: "Note A")
    let differentNote = ApprovalIntent.approve(task: "t", digest: "d", note: "Note B")
    #expect(withNote != differentNote)
}

@Test("a refusal the Mac replays inside a success envelope is thrown as that refusal")
func replayedRefusalThrows() throws {
    let body = Data(#"{"ok":true,"result":{"ok":false,"code":"refused","message":"This plan changed. Refresh and review the latest terms."}}"#.utf8)
    #expect(throws: CompanionRPCError(code: "refused", message: "This plan changed. Refresh and review the latest terms.")) {
        _ = try JSONDecoder().decode(CompanionRPCEnvelope<TaskApproveResponse>.self, from: body)
    }
    let ok = Data(#"{"ok":true,"result":{"ok":true,"approved":false,"secondApprover":true,"have":1,"need":2}}"#.utf8)
    let decoded = try JSONDecoder().decode(CompanionRPCEnvelope<TaskApproveResponse>.self, from: ok).result
    #expect(decoded.secondApprover == true && decoded.have == 1)
    let accept = Data(#"{"ok":true,"accepted":true,"published":false,"prUrl":null,"prNumber":null,"freshUntil":null}"#.utf8)
    #expect(try JSONDecoder().decode(TaskAcceptResponse.self, from: accept).accepted)
}

@Test("passkey.status decodes with and without the optional passkey list")
func passkeyStatusDecoding() throws {
    let bare = Data(#"{"registered":true,"count":1,"enrollmentOpen":false,"rpId":"toolroll.dev","windowMinutes":15,"freshUntil":null}"#.utf8)
    let status = try JSONDecoder().decode(PasskeyStatus.self, from: bare)
    #expect(status.passkeys == nil && status.windowMinutes == 15)
    #expect(status.commands == nil)
    let current = Data(#"{"registered":true,"count":1,"enrollmentOpen":false,"rpId":"test","commands":{"on":true,"projects":[{"id":"p","name":"Shop","on":false}]}}"#.utf8)
    let decoded = try JSONDecoder().decode(PasskeyStatus.self, from: current)
    #expect(decoded.with(freshUntil: nil).commands?.projects.first?.on == false)
    struct OldPhone: Decodable { let registered: Bool; let rpId: String }
    #expect(try JSONDecoder().decode(OldPhone.self, from: current).registered)
    let change = CommandChange(project: "p", on: true, inherit: true)
    let proof = try JSONDecoder().decode(ApprovalChallengeResponse.self, from: Data(#"""
    {"challenge":"proof","verb":"policy","wording":"Shop: use the default and show commands and output for new runs","expiresAt":"later","rpId":"test","userVerification":"required",
     "binding":{"verb":"policy","action":"commands","title":"Shop","project":"p","on":true,"inherit":true}}
    """#.utf8))
    #expect(change.matches(proof, title: "Shop"))
    let wrongWords = ApprovalChallengeResponse(challenge: proof.challenge, rpId: proof.rpId, allowCredentials: [],
        userVerification: "required", verb: "policy", wording: "Show commands", expiresAt: "later", binding: proof.binding)
    #expect(!change.matches(wrongWords, title: "Shop"))
    func wire(_ value: CommandChange) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
    }
    let off = try wire(CommandChange(project: "all", on: false, inherit: false))
    #expect(Set(off.keys) == ["action", "project", "on", "inherit"] && off["on"] as? Bool == false)
    let ask = try wire(change.challengeRequest)
    #expect(ask["verb"] as? String == "policy" && ask["action"] as? String == "commands")
    let assertion = WebAuthnAssertion(credentialId: "id", clientDataJSON: "data", authenticatorData: "auth", signature: "sig", userHandle: "user")
    let save = try wire(change.saveRequest(challenge: proof.challenge, assertion: assertion))
    #expect(Set(save.keys) == ["action", "project", "on", "inherit", "challenge", "assertion"])
    #expect(save["project"] as? String == "p" && save["inherit"] as? Bool == true && save["challenge"] as? String == "proof")
    #expect(!change.matches(proof, title: "Other"))
    #expect(!CommandChange(project: "p", on: true, inherit: false).matches(proof, title: "Shop"))
    #expect(!CommandChange(project: "all", on: true, inherit: false).matches(proof, title: "Shop"))
    let listed = Data(#"{"registered":true,"count":1,"enrollmentOpen":false,"rpId":"toolroll.dev","passkeys":[{"label":"iPhone","createdAt":"2026-11-27T09:00:00.000Z"}]}"#.utf8)
    #expect(try JSONDecoder().decode(PasskeyStatus.self, from: listed).passkeys?.first?.label == "iPhone")
}

@Test("every code the Mac sends maps to plain words; stale plans are inline, unknown outcomes interrupt")
func errorCopy() {
    let changed = ApprovalCopy.failure(CompanionRPCError(code: "refused", message: "This plan changed. Refresh before approving."), verb: .approve)
    #expect(changed?.kind == .changed)
    #expect(changed?.message == "Nothing was approved. Review the updated plan.")
    let resultChanged = ApprovalCopy.failure(CompanionRPCError(code: "refused", message: "This result changed. Refresh before accepting."), verb: .accept)
    #expect(resultChanged?.kind == .changed)
    let policy = ApprovalCopy.failure(CompanionRPCError(code: "refused", message: "Only an approver account can authorize actions from iPhone."), verb: .approve)
    #expect(policy == ApprovalFailure(kind: .failed, message: "Only an approver account can authorize actions from iPhone."))
    #expect(ApprovalCopy.failure(CompanionRPCError(code: "outcome_unknown", message: "x"), verb: .accept)?.kind == .outcomeUnknown)
    #expect(ApprovalCopy.failure(CompanionConnectionError.closed, verb: .approve)?.kind == .outcomeUnknown)
    for code in ["passkey_failed", "standing_revoked", "invalid_params", "no_passkey", "enrollment_closed", "in_progress",
                 "idempotency_key_conflict", "not_found", "unavailable", "passkey_step_up_required"] {
        let failure = ApprovalCopy.failure(CompanionRPCError(code: code, message: "raw \(code)"), verb: .approve)
        #expect(failure?.kind == .failed)
        #expect(failure?.message.contains("raw") == false, "\(code) shows plain words")
    }
    struct Weird: Error {}
    #expect(ApprovalCopy.failure(Weird(), verb: .approve)?.message == "Something went wrong on this iPhone. Try again.")
}

@Test("the one confirmation says how it was confirmed and what happens next")
func confirmations() {
    #expect(ApprovalCopy.confirmation(.approved(TaskApproveResponse(ok: true, approved: true), usedPasskey: true)) == "Approved with passkey · build started")
    #expect(ApprovalCopy.confirmation(.approved(TaskApproveResponse(ok: true, approved: true), usedPasskey: false)) == "Approved · build started")
    #expect(ApprovalCopy.confirmation(.approved(TaskApproveResponse(ok: true, approved: false, secondApprover: true, have: 1, need: 2), usedPasskey: true)) == "Your approval is recorded · 1 of 2")
    #expect(ApprovalCopy.confirmation(.approved(TaskApproveResponse(ok: true, approved: false, secondApprover: true), usedPasskey: true)) == "Your approval is recorded · another approver is needed")
    #expect(ApprovalCopy.confirmation(.accepted(TaskAcceptResponse(ok: true, accepted: true, published: false), usedPasskey: true)) == "Accepted with passkey · task complete")
}

@Test("a stale plan names the rows that changed")
func termsChange() {
    func terms(_ rows: [(String, String, [String])]) -> ApprovalTerms {
        ApprovalTerms(key: "k", revision: nil, rows: rows.map { .init(label: $0.0, words: $0.1, lines: $0.2) }, warnings: [], usualLabel: "", usual: [])
    }
    let old = terms([("Done when", "24 hours", []), ("Files", "two", ["a", "b"]), ("May cost", "$2", [])])
    let new = terms([("Done when", "48 hours", []), ("Files", "two", ["a", "b", "c"]), ("May cost", "$2", []), ("Network", "off", [])])
    #expect(ApprovalTermsChange.changedLabels(old: old, new: new) == ["done when", "files", "network"])
    let edited = ApprovalTerms(key: "k", revision: "New limits", rows: old.rows, warnings: ["Protected work"],
                               usualLabel: "Other settings", usual: [.init(label: "Time limit", words: "20 min")])
    #expect(ApprovalTermsChange.changedLabels(old: old, new: edited) == ["revision", "note", "settings", "time limit"])
    #expect(ApprovalTermsChange.changedLabels(old: edited, new: old) == ["revision", "note", "settings", "time limit"])
}

@Test("Decide's plan lists only the steps after the approval, with the agent")
func planSteps() throws {
    let cards = try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.decideTask)
    let steps = PlanSteps.after(approvalIn: cards)
    #expect(steps.map(\.title) == ["Build", "Checks", "Back to you for review"])
    #expect(steps[0].detail == "Claude Opus 5.5 · Starts when you approve")
    #expect(steps.map(\.number) == [1, 2, 3])
    let running = try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.runningTask)
    #expect(PlanSteps.progress(running)?.label == "Build · step 1 of 3")
    #expect(PlanSteps.progress(cards) == nil)
}

@Test("model ids read as names")
func modelNames() {
    #expect(ModelName.display(provider: "claude", model: "claude-opus-5-5") == "Claude Opus 5.5")
    #expect(ModelName.display(provider: "claude", model: "claude-sonnet-5-5") == "Claude Sonnet 5.5")
    #expect(ModelName.display(provider: "codex", model: "gpt-5.5-codex") == "gpt-5.5-codex")
    #expect(ModelName.display(provider: "codex", model: nil) == "Codex")
}

@Test("the exception sheet's result is pinned: another run or receipt is not the same result")
func pinnedResult() throws {
    let review = try #require(try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.reviewTask).review)
    let pin = PinnedResult(review)
    #expect(pin.isCurrent(review))
    #expect(!pin.isCurrent(nil))
    let newer = StepReview(run: review.run + 1, receipt: review.receipt, source: review.source, accept: review.accept)
    #expect(!pin.isCurrent(newer))
    let reread = StepReview(run: review.run, receipt: String(repeating: "0", count: 64), source: review.source, accept: review.accept)
    #expect(!pin.isCurrent(reread))
}

@Test("unlocking on open: passkey when the Mac allows a window, viewing only otherwise")
func appLockMethod() {
    func method(enabled: Bool = true, reachable: Bool = true, alwaysAsk: Bool = false, registered: Bool? = true, window: Int? = 15, chosen: Int? = nil, supports: Bool = true) -> AppUnlockMethod {
        AppLockPolicy.method(enabled: enabled, paired: true, demo: false, reachable: reachable, alwaysAsk: alwaysAsk,
                             passkeyRegistered: registered, macWindow: window, chosenMinutes: chosen, macSupportsUnlock: supports)
    }
    #expect(method(enabled: false) == AppUnlockMethod.none)
    #expect(AppLockPolicy.method(enabled: true, paired: true, demo: true, reachable: true, alwaysAsk: false, passkeyRegistered: true, macWindow: 15, chosenMinutes: nil, macSupportsUnlock: true) == AppUnlockMethod.none)
    #expect(method() == .passkey(minutes: 15))
    #expect(method(window: nil) == .passkey(minutes: 60))
    #expect(method(window: 60, chosen: 30) == .passkey(minutes: 30))
    #expect(method(window: 15, chosen: 60) == .passkey(minutes: 15))
    #expect(method(reachable: false) == .deviceOwner(.offline))
    #expect(method(alwaysAsk: true) == .deviceOwner(.alwaysAsk))
    #expect(method(window: 0) == .deviceOwner(.macAsksEveryTime))
    #expect(method(registered: false) == .deviceOwner(.noPasskey))
    #expect(method(supports: false) == .deviceOwner(.macCantUnlock))
}

@Test("unlocking on write: off asks nothing on open, and leaving keeps the socket no longer than the Mac's grace")
func unlockOnWrite() {
    #expect(AppLockPolicy.method(enabled: false, paired: true, demo: false, reachable: true, alwaysAsk: false, passkeyRegistered: true,
                                 macWindow: 15, chosenMinutes: nil, macSupportsUnlock: true) == AppUnlockMethod.none)
    #expect(AppLockPolicy.backgroundDisconnectGrace > .zero)
    #expect(AppLockPolicy.backgroundDisconnectGrace <= .seconds(120))
}

@Test("unlock lengths: only those the Mac allows; the Mac's window by default")
func unlockLengths() {
    #expect(AppLockPolicy.lengths(macWindow: 15) == [5, 15])
    #expect(AppLockPolicy.lengths(macWindow: 60) == [5, 15, 30, 60])
    #expect(AppLockPolicy.lengths(macWindow: 480) == [5, 15, 30, 60, 480])
    #expect(AppLockPolicy.lengths(macWindow: 0) == [])
    #expect(AppLockPolicy.minutes(chosen: nil, macWindow: 60) == 60)
    #expect(AppLockPolicy.minutes(chosen: nil, macWindow: 480) == 480)
    #expect(AppLockPolicy.minutes(chosen: 5, macWindow: 60) == 5)
    #expect(AppLockPolicy.durationWords(15) == "15 min")
    #expect(AppLockPolicy.durationWords(60) == "1 hour")
    #expect(AppLockPolicy.durationWords(480) == "8 hours")
}

@Test("a failed unlock falls back to viewing only for known reasons, and stays covered otherwise")
func unlockFallback() {
    #expect(AppLockPolicy.fallback(after: CompanionRPCError(code: "route_not_allowed", message: "")) == .macCantUnlock)
    #expect(AppLockPolicy.fallback(after: CompanionRPCError(code: "approvals_window_off", message: "Your Mac asks for your passkey on every approval.")) == .macAsksEveryTime)
    #expect(AppLockPolicy.fallback(after: CompanionRPCError(code: "invalid_params", message: "verb must be approve, accept, land, or ship")) == .macCantUnlock)
    #expect(AppLockPolicy.fallback(after: CompanionConnectionError.closed) == .offline)
    #expect(AppLockPolicy.fallback(after: CompanionRPCError(code: "passkey_failed", message: "")) == nil)
}

@Test("unlock: approval.challenge with verb unlock and the minutes, then passkey.unlock with the same minutes")
func unlockParamsEncoding() throws {
    let challenge = try json(LiveCompanionSource.unlockChallengeParams(minutes: 15))
    #expect(challenge["verb"] as? String == "unlock")
    #expect(challenge["minutes"] as? Int == 15)
    let unlock = try json(LiveCompanionSource.unlockParams(minutes: 15, challenge: "c", assertion: assertion))
    #expect(unlock["minutes"] as? Int == 15)
    #expect(unlock["challenge"] as? String == "c")
    #expect(unlock["idempotencyKey"] == nil)
    #expect(LiveCompanionSource.unlockMethod == "passkey.unlock")
    let body = Data(#"{"ok":true,"unlocked":true,"minutes":15,"windowMinutes":60,"freshUntil":"2026-11-27T10:58:00.000Z"}"#.utf8)
    let decoded = try JSONDecoder().decode(ApprovalsUnlockResponse.self, from: body)
    #expect(decoded.unlocked == true && decoded.minutes == 15 && decoded.windowMinutes == 60)
}

// MARK: - Several Macs

@Test("An approval kept for a retry on Mac A is never re-sent to Mac B, even for a task with the same id there")
@MainActor
func approvalsNeverCrossMacs() async {
    var n = 0
    func session(_ id: String, pub: UInt8) -> MacSession {
        let mac = PairedMac(
            id: id,
            record: PairedWorkspaceRecord(
                workspaceId: "ws-\(id)", workspaceLabel: id, machineId: "m-\(id)", paths: [],
                macStaticPubBase64Url: CompanionRelayAuth.base64UrlEncode(Data(repeating: pub, count: 32)), deviceId: "d",
                recoveryGeneration: String(repeating: "0", count: 32), pairedAt: Date()
            ),
            label: nil, keyPrefix: "mac.\(id).", lastUsedAt: Date()
        )
        let client = CompanionRelayClient(pinnedTo: CompanionMacPin(record: mac.record), healthProbe: { _, _ in nil }, sleep: { try await Task.sleep(for: $0) })
        return MacSession(mac: mac, client: client, approvals: ApprovalKeyLedger { n += 1; return "key-\(n)" })
    }
    let a = session("aaaa", pub: 1), b = session("bbbb", pub: 2)
    // Mac A's send times out: its challenge and assertion are kept for a retry under its key, in A's session.
    let macA = ScriptedApprovals(submits: [.failure(CompanionConnectionError.closed)])
    #expect(await attempt(macA, a.approvals) is CompanionConnectionError)
    #expect(a.approvals.pendingKey(for: intent) == "key-1")

    // The same intent (same task id) on Mac B starts from B's own challenge, under B's own key.
    let macB = ScriptedApprovals(submits: [.success(())])
    #expect(await attempt(macB, b.approvals) == nil)
    #expect(macB.sent.map(\.method) == ["approval.challenge", "task.approve"])
    #expect(macB.submittedChallenges == ["challenge-1"])
    #expect(macB.sent.last?.key == "key-2")
    // A's kept submission is untouched by B.
    #expect(a.approvals.pendingSubmission(for: intent)?.key == "key-1")
    #expect(macA.submittedChallenges == ["challenge-1"])
}

// MARK: - Cards: the passkey act bound to the card's own terms (ADR 0006 Slice 3)

/// Answers challenges with a binding for whatever was asked (or a different one), inside the window or not.
private final class CardSource: CompanionDataSource, @unchecked Sendable {
    private let lock = NSLock()
    private var _sent: [(method: String, fresh: Bool?, forceFresh: Bool?, assertion: Bool)] = []
    var window: Bool
    var bindDigest: String?
    var stepUpOnce = false
    var sent: [(method: String, fresh: Bool?, forceFresh: Bool?, assertion: Bool)] { lock.withLock { _sent } }
    init(window: Bool, bindDigest: String? = nil) { self.window = window; self.bindDigest = bindDigest }

    func approvalChallenge(verb: PasskeyApprovalVerb, task: String, digest: String?, runId: Int?, receiptDigest: String?, note: String?, publish: Bool?, forceFresh: Bool?) async throws -> ApprovalChallengeResponse {
        lock.withLock { _sent.append(("approval.challenge", nil, forceFresh, false)) }
        let fresh = window && forceFresh != true
        return ApprovalChallengeResponse(challenge: fresh ? "" : "live-challenge", rpId: "toolroll.dev", allowCredentials: [], userVerification: "required", verb: verb.rawValue,
            wording: "Approve task \(task) plan", expiresAt: "2026-11-29T10:00:00Z", freshApproved: fresh,
            binding: ChallengeBinding(verb: verb.rawValue, taskId: task, runId: runId, receiptDigest: receiptDigest, publish: publish, sawDigest: bindDigest ?? digest))
    }
    func approveTask(task: String, digest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskApproveResponse {
        lock.withLock { _sent.append(("task.approve", useFreshSession, nil, assertion != nil)) }
        if useFreshSession && stepUpOnce { stepUpOnce = false; throw CompanionRPCError(code: ApprovalCopy.stepUpRequired, message: "") }
        return TaskApproveResponse(ok: true, approved: true, task: task, digest: digest)
    }
    func acceptTask(task: String, runId: Int?, receiptDigest: String, note: String?, publish: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskAcceptResponse {
        TaskAcceptResponse(ok: true, accepted: true, published: false)
    }
    func resumeTask(task: String, runId: Int, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskResumeResponse {
        lock.withLock { _sent.append(("task.resume", useFreshSession, nil, assertion != nil)) }
        return TaskResumeResponse(ok: true, resumed: true, task: task, runId: runId)
    }
    func workRows(view: WorkView, cursor: String?) async throws -> WorkRows { throw CancellationError() }
    func taskSteps(task: String) async throws -> StepCards { throw CancellationError() }
    func taskDiff(task: String, run: Int?) async throws -> ResultDiff { throw CancellationError() }
    func taskDiffFile(task: String, run: Int, file: Int) async throws -> ResultDiffFile { throw CancellationError() }
    func runWindow(run: Int, cursor: String?) async throws -> LiveSessionWindow { throw CancellationError() }
    func watchRun(run: Int, cursor: String?) async throws -> AsyncThrowingStream<LiveRecord, Error> { throw CancellationError() }
    func passkeyStatus() async throws -> PasskeyStatus { throw CancellationError() }
    func passkeyLock() async throws -> PasskeyLockResponse { throw CancellationError() }
    func passkeyRegisterBegin() async throws -> PasskeyRegisterBeginResponse { throw CancellationError() }
    func passkeyRegisterFinish(challenge: String, credentialId: String, clientDataJSON: String, attestationObject: String, label: String?) async throws -> PasskeyRegisterFinishResponse { throw CancellationError() }
    var supportsApprovalsUnlock: Bool { false }
    func approvalsUnlockChallenge(minutes: Int) async throws -> ApprovalChallengeResponse { throw CancellationError() }
    func approvalsUnlock(minutes: Int, challenge: String, assertion: WebAuthnAssertion) async throws -> ApprovalsUnlockResponse { throw CancellationError() }
    func chatRead(thread: ChatThread) async throws -> PhoneChat { throw CancellationError() }
    func chatSend(thread: ChatThread, text: String, idempotencyKey: String) async throws -> ChatSendResult { throw CancellationError() }
    func watchChat(thread: ChatThread) async throws -> AsyncThrowingStream<ChatWatchRecord, Error> { throw CancellationError() }
}

@Test("a card's approval inside the unlocked window: the Mac's terms are checked against the card, then it goes with no passkey")
@MainActor
func cardApprovalInsideWindow() async throws {
    let source = CardSource(window: true)
    let prepared = try await ApprovalRunner.prepareCard(card: 7, act: .approve(task: "t-1", digest: "7a4e"), source: source, alwaysAsk: false)
    #expect(!prepared.asksPasskey)
    #expect(prepared.facts == ["Task t-1", "Plan 7a4e"])
    var prompted = false
    let result = try await ApprovalRunner.runPreparedCard(prepared, source: source, keys: counterLedger(), alwaysAsk: false) { _ in prompted = true; return assertion }
    #expect(!prompted)
    #expect(!result.usedPasskey)
    #expect(source.sent.last?.method == "task.approve" && source.sent.last?.fresh == true && source.sent.last?.assertion == false)
}

@Test("a card prepared inside the window, confirmed after the lock barrier failed: a fresh challenge, checked, and a live passkey; never the window")
@MainActor
func preparedCardHonorsAFailedBarrier() async throws {
    // Codex final #1: runPreparedCard looked only at prepared.asksPasskey, so a card prepared inside the window went with
    // useFreshSession after the barrier (alwaysAsk) had failed.
    let source = CardSource(window: true)
    let prepared = try await ApprovalRunner.prepareCard(card: 7, act: .approve(task: "t-1", digest: "7a4e"), source: source, alwaysAsk: false)
    #expect(!prepared.asksPasskey)
    var prompted = 0
    let result = try await ApprovalRunner.runPreparedCard(prepared, source: source, keys: counterLedger(), alwaysAsk: true) { _ in prompted += 1; return assertion }
    #expect(prompted == 1 && result.usedPasskey)
    #expect(source.sent.map(\.method) == ["approval.challenge", "approval.challenge", "task.approve"])
    #expect(source.sent[1].forceFresh == true)
    #expect(!source.sent.contains { $0.method == "task.approve" && $0.fresh == true })
    // A fresh challenge bound to other terms is refused before the passkey.
    let other = CardSource(window: true)
    let preparedOther = try await ApprovalRunner.prepareCard(card: 7, act: .approve(task: "t-1", digest: "7a4e"), source: other, alwaysAsk: false)
    other.bindDigest = "ffff"
    var promptedOther = 0
    await #expect(throws: (any Error).self) {
        _ = try await ApprovalRunner.runPreparedCard(preparedOther, source: other, keys: counterLedger(), alwaysAsk: true) { _ in promptedOther += 1; return assertion }
    }
    #expect(promptedOther == 0 && !other.sent.contains { $0.method == "task.approve" })
}

@Test("an approval that ran while the person left (app or Mac) relocks its own Mac, whether it answered or threw")
@MainActor
func approvalLeftMidwayRelocks() async throws {
    // Codex final #2: the card approval's error path returned without the leave-time relock.
    struct Lost: Error {}
    var relocks = 0
    var left = false
    _ = try? await LeaveRelock.run({ left = true; throw Lost() }, left: { left }, relock: { relocks += 1 })
    #expect(relocks == 1)
    left = false
    _ = try await LeaveRelock.run({ left = true; return 1 }, left: { left }, relock: { relocks += 1 })
    #expect(relocks == 2)
    left = false
    _ = try? await LeaveRelock.run({ throw Lost() }, left: { left }, relock: { relocks += 1 })
    _ = try await LeaveRelock.run({ 1 }, left: { left }, relock: { relocks += 1 })
    #expect(relocks == 2)
}

@Test("a lapsed window on the Mac steps up once: a live challenge, checked against the card again, and the passkey")
@MainActor
func cardApprovalStepsUp() async throws {
    let source = CardSource(window: true)
    source.stepUpOnce = true
    let prepared = try await ApprovalRunner.prepareCard(card: 7, act: .approve(task: "t-1", digest: "7a4e"), source: source, alwaysAsk: false)
    let result = try await ApprovalRunner.runPreparedCard(prepared, source: source, keys: counterLedger(), alwaysAsk: false) { _ in assertion }
    #expect(result.usedPasskey)
    #expect(source.sent.map(\.method) == ["approval.challenge", "task.approve", "approval.challenge", "task.approve"])
    #expect(source.sent[2].forceFresh == true)
    #expect(source.sent.last?.assertion == true)
}

@Test("a card whose terms the Mac binds differently is refused before anything is shown or sent; Always ask asks for the passkey")
@MainActor
func cardApprovalMismatchAndAlwaysAsk() async throws {
    let other = CardSource(window: true, bindDigest: "ffff")
    do {
        _ = try await ApprovalRunner.prepareCard(card: 7, act: .approve(task: "t-1", digest: "7a4e"), source: other, alwaysAsk: false)
        Issue.record("expected a mismatch")
    } catch let refusal as ApprovalLocalRefusal {
        #expect(refusal.message.contains("doesn't match this card"))
    }
    #expect(other.sent.map(\.method) == ["approval.challenge"])
    let strict = CardSource(window: true)
    let prepared = try await ApprovalRunner.prepareCard(card: 7, act: .approve(task: "t-1", digest: "7a4e"), source: strict, alwaysAsk: true)
    #expect(prepared.asksPasskey)
    #expect(strict.sent.first?.forceFresh == true)
}

@Test("resume rides the window like a routine approval (owner decision); outside it, the passkey")
@MainActor
func resumeRidesWindow() async throws {
    let inside = CardSource(window: true)
    let prepared = try await ApprovalRunner.prepareCard(card: 9, act: .resume(task: "t-1", runId: 812), source: inside, alwaysAsk: false)
    let result = try await ApprovalRunner.runPreparedCard(prepared, source: inside, keys: counterLedger(), alwaysAsk: false) { _ in assertion }
    #expect(!result.usedPasskey)
    #expect(inside.sent.last?.method == "task.resume" && inside.sent.last?.fresh == true)
    let outside = CardSource(window: false)
    let live = try await ApprovalRunner.prepareCard(card: 9, act: .resume(task: "t-1", runId: 812), source: outside, alwaysAsk: false)
    #expect(live.asksPasskey)
    let done = try await ApprovalRunner.runPreparedCard(live, source: outside, keys: counterLedger(), alwaysAsk: false) { _ in assertion }
    #expect(done.usedPasskey)
    #expect(ApprovalCopy.confirmation(done).hasPrefix("Stop lifted with passkey"))
}

@Test("wire shapes: task.resume carries useFreshSession and omits the assertion inside the window; passkey.policy omits the proof when tightening")
func resumeAndPolicyParams() throws {
    let fresh = try json(LiveCompanionSource.resumeParams(task: "t-1", runId: 812, challenge: "", idempotencyKey: "k", assertion: nil, useFreshSession: true))
    #expect(fresh["useFreshSession"] as? Bool == true)
    #expect(fresh["assertion"] == nil)
    let tighten = try json(LiveCompanionSource.policyParams(minutes: 0, challenge: nil, assertion: nil))
    #expect(Set(tighten.keys) == ["minutes"])
}

@Test("approvals setting: words, which way is looser, and the Mac's status decodes it (absent on an older Mac)")
func approvalPolicyWords() throws {
    #expect(PhoneApprovalPolicy.words(0) == "Ask every time")
    #expect(PhoneApprovalPolicy.words(60) == "Ask once an hour")
    #expect(PhoneApprovalPolicy.loosens(from: 0, to: 15) && PhoneApprovalPolicy.loosens(from: 60, to: 480))
    #expect(!PhoneApprovalPolicy.loosens(from: 480, to: 60) && !PhoneApprovalPolicy.loosens(from: 15, to: 0))
    let status = try JSONDecoder().decode(PasskeyStatus.self, from: Data(#"{"registered":true,"count":1,"enrollmentOpen":false,"rpId":"toolroll.dev","windowMinutes":60,"policy":{"minutes":60,"source":"phone","words":"Ask once an hour","choices":[0,15,60,480]}}"#.utf8))
    #expect(status.policy == PhoneApprovalPolicy(minutes: 60, source: "phone", words: "Ask once an hour"))
    let old = try JSONDecoder().decode(PasskeyStatus.self, from: Data(#"{"registered":true,"count":1,"enrollmentOpen":false,"rpId":"toolroll.dev"}"#.utf8))
    #expect(old.policy == nil)
}

@Test("Fast survives a lock update and binds both the direction and the preview")
func fastApprovalPreview() throws {
    let status = try JSONDecoder().decode(PasskeyStatus.self, from: Data(#"{"registered":true,"count":1,"enrollmentOpen":false,"rpId":"toolroll.dev","sessionOpen":true,"loginOnly":true,"fast":{"on":false,"digest":"d","projects":["Shop"],"phones":1}}"#.utf8))
    let updated = status.with(freshUntil: nil)
    #expect(updated.fast?.projects == ["Shop"])
    #expect(updated.sessionOpen == true)
    #expect(updated.loginOnly == true)
    let binding = try JSONDecoder().decode(ChallengeBinding.self, from: Data(#"{"verb":"policy","action":"fast","on":true,"digest":"d"}"#.utf8))
    #expect(binding.on == true && binding.action == "fast" && binding.digest == status.fast?.digest)
}

@Test("passkey.policy's answer decodes as the Mac sends it (no choices list); a workspace window made renewable asks less often, even at the same minutes")
func approvalPolicyAnswerAndFixedToRenewable() throws {
    // The Mac answers `{ ok, policy: { minutes, source, words }, freshUntil }` (actions.ts passkeyPolicy): found by the
    // UI journey, where tightening at setup said "Your Mac didn't confirm whether that went through".
    let answer = try JSONDecoder().decode(PhoneApprovalPolicyResponse.self, from: Data(#"{"ok":true,"policy":{"minutes":15,"source":"phone","words":"Ask once every 15 minutes"},"freshUntil":null}"#.utf8))
    #expect(answer.policy.minutes == 15 && answer.policy.choices == PhoneApprovalPolicy.choices)
    // As the Mac decides it (passkey-gate.ts loosens): an older pairing's fixed window made renewable needs the passkey.
    let fixed = PhoneApprovalPolicy(minutes: 15, source: "workspace")
    #expect(PhoneApprovalPolicy.loosens(from: fixed, to: 15))
    #expect(PhoneApprovalPolicy.loosens(from: fixed, to: 60))
    #expect(!PhoneApprovalPolicy.loosens(from: fixed, to: 0))
    let renewable = PhoneApprovalPolicy(minutes: 60, source: "phone")
    #expect(!PhoneApprovalPolicy.loosens(from: renewable, to: 15) && !PhoneApprovalPolicy.loosens(from: renewable, to: 60))
    #expect(PhoneApprovalPolicy.loosens(from: renewable, to: 480))
    #expect(PhoneApprovalPolicy.loosens(from: PhoneApprovalPolicy(minutes: 0, source: "phone"), to: 15))
}

@Test("a card's approval act decodes with what it binds; an incomplete one, or one on a card cut short, is no act")
func cardApprovalActDecodes() throws {
    let decode = { (json: String) in try JSONDecoder().decode(PhoneChatCard.self, from: Data(json.utf8)) }
    #expect(try decode(#"{"id":1,"act":{"kind":"approve","task":"t-1","digest":"7a4e"}}"#).approval == .approve(task: "t-1", digest: "7a4e"))
    #expect(try decode(#"{"id":1,"act":{"kind":"accept","task":"t-1","runId":38,"receiptDigest":"4a8d"}}"#).approval == .accept(task: "t-1", runId: 38, receiptDigest: "4a8d"))
    #expect(try decode(#"{"id":1,"act":{"kind":"resume","task":"t-1","runId":812}}"#).approval?.intent == .resume(task: "t-1", runId: 812))
    #expect(try decode(#"{"id":1,"act":{"kind":"approve","task":"t-1"}}"#).approval == nil)
    #expect(try decode(#"{"id":1,"act":{"kind":"ship","task":"t-1"}}"#).approval == nil)
    #expect(try decode(#"{"id":1,"truncated":true,"act":{"kind":"approve","task":"t-1","digest":"7a4e"},"unlock":true}"#).approval == nil)
    #expect(try decode(#"{"id":1,"canConfirm":true,"actionLabel":"Resume","unlock":true}"#).needsUnlock)
}

private final class ScriptedFallbackMac: CompanionDataSource, @unchecked Sendable {
    private let lock = NSLock()
    private var _steers: [TaskSteerRequest] = []
    private var replies: [Result<TaskSteerResult, Error>]
    private let onSteer: (@Sendable () -> Void)?

    init(replies: [Result<TaskSteerResult, Error>] = [], onSteer: (@Sendable () -> Void)? = nil) {
        self.replies = replies
        self.onSteer = onSteer
    }

    var steers: [TaskSteerRequest] { lock.withLock { _steers } }

    func steerTask(_ request: TaskSteerRequest) async throws -> TaskSteerResult {
        let next: Result<TaskSteerResult, Error> = lock.withLock {
            _steers.append(request)
            return replies.isEmpty ? .success(TaskSteerResult(task: request.task, run: request.run, noteId: 1, replayed: false)) : replies.removeFirst()
        }
        onSteer?()
        return try next.get()
    }

    // Unused by fallback tests.
    func workRows(view: WorkView, cursor: String?) async throws -> WorkRows { throw CancellationError() }
    func taskSteps(task: String) async throws -> StepCards { throw CancellationError() }
    func taskDiff(task: String, run: Int?) async throws -> ResultDiff { throw CancellationError() }
    func taskDiffFile(task: String, run: Int, file: Int) async throws -> ResultDiffFile { throw CancellationError() }
    func runWindow(run: Int, cursor: String?) async throws -> LiveSessionWindow { throw CancellationError() }
    func watchRun(run: Int, cursor: String?) async throws -> AsyncThrowingStream<LiveRecord, Error> { throw CancellationError() }
    func passkeyStatus() async throws -> PasskeyStatus { throw CancellationError() }
    func passkeyLock() async throws -> PasskeyLockResponse { throw CancellationError() }
    func passkeyRegisterBegin() async throws -> PasskeyRegisterBeginResponse { throw CancellationError() }
    func passkeyRegisterFinish(challenge: String, credentialId: String, clientDataJSON: String, attestationObject: String, label: String?) async throws -> PasskeyRegisterFinishResponse { throw CancellationError() }
    var supportsApprovalsUnlock: Bool { false }
    func approvalsUnlockChallenge(minutes: Int) async throws -> ApprovalChallengeResponse { throw CancellationError() }
    func approvalsUnlock(minutes: Int, challenge: String, assertion: WebAuthnAssertion) async throws -> ApprovalsUnlockResponse { throw CancellationError() }
    func approvalChallenge(verb: PasskeyApprovalVerb, task: String, digest: String?, runId: Int?, receiptDigest: String?, note: String?, publish: Bool?, forceFresh: Bool?) async throws -> ApprovalChallengeResponse { throw CancellationError() }
    func approveTask(task: String, digest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskApproveResponse { throw CancellationError() }
    func acceptTask(task: String, runId: Int?, receiptDigest: String, note: String?, publish: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskAcceptResponse { throw CancellationError() }
    func chatRead(thread: ChatThread) async throws -> PhoneChat { throw CancellationError() }
    func chatSend(thread: ChatThread, text: String, idempotencyKey: String) async throws -> ChatSendResult { throw CancellationError() }
    func watchChat(thread: ChatThread) async throws -> AsyncThrowingStream<ChatWatchRecord, Error> { throw CancellationError() }
}

@Test("older-Mac approval note fallback binds strictly to the original session and drops after a Mac switch (including during refreshAfterAction or in-flight steer)")
@MainActor
func approvalNoteFallbackBindsToOriginalSessionAndDropsAfterSwitch() async {
    let olderMacResponse = TaskApproveResponse(ok: true, approved: true, task: "t-42", digest: "d1", noteSaved: nil)
    let newerMacResponse = TaskApproveResponse(ok: true, approved: true, task: "t-42", digest: "d1", noteSaved: true)
    let secondApproverResponse = TaskApproveResponse(ok: true, approved: false, secondApprover: true, have: 1, need: 2, task: "t-42", digest: "d1", noteSaved: false)

    // 1. Same Mac stays active: older Mac receives task.steer on Mac A's own source/keys; Mac B is untouched.
    var activeMac = "mac-a"
    let macA = ScriptedFallbackMac()
    let macB = ScriptedFallbackMac()
    let keysA = ActionKeyLedger<WorkAction> { "key-a-1" }
    let saved = await ApprovalNoteFallback.run(
        taskId: "t-42",
        note: "\u{FEFF}  Keep error messages concise  ",
        response: olderMacResponse,
        source: macA,
        workKeys: keysA,
        canRunActions: { true },
        isOriginCurrent: { activeMac == "mac-a" },
        pause: .zero
    )
    #expect(saved == .savedOnOriginalSession)
    #expect(macA.steers.count == 1)
    #expect(macA.steers.first?.note == "Keep error messages concise")
    #expect(macA.steers.first?.idempotencyKey == "key-a-1")
    #expect(macB.steers.isEmpty)

    // 2. Switched from Mac A to Mac B during approval or during refreshAfterAction: fallback is dropped; neither Mac gets steer.
    activeMac = "mac-b"
    let macA2 = ScriptedFallbackMac()
    let droppedBeforeSteer = await ApprovalNoteFallback.run(
        taskId: "t-42",
        note: "Mac A secret note",
        response: olderMacResponse,
        source: macA2,
        workKeys: ActionKeyLedger<WorkAction>(),
        canRunActions: { true },
        isOriginCurrent: { activeMac == "mac-a" },
        pause: .zero
    )
    #expect(droppedBeforeSteer == .droppedAfterSwitch)
    #expect(macA2.steers.isEmpty)
    #expect(macB.steers.isEmpty)

    // 3. Switched from Mac A to Mac B while fallback steer is in flight (transient error): no retry and no error surfaced to Mac B.
    final class ActiveFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var _active = true
        var active: Bool { lock.withLock { _active } }
        func deactivate() { lock.withLock { _active = false } }
    }
    let originA3 = ActiveFlag()
    let macA3 = ScriptedFallbackMac(
        replies: [.failure(CompanionConnectionError.closed), .success(TaskSteerResult(task: "t-42", run: nil, noteId: 2, replayed: false))],
        onSteer: { originA3.deactivate() }
    )
    let droppedMidRetry = await ApprovalNoteFallback.run(
        taskId: "t-42",
        note: "Mac A note mid-flight",
        response: olderMacResponse,
        source: macA3,
        workKeys: ActionKeyLedger<WorkAction>(),
        canRunActions: { true },
        isOriginCurrent: { originA3.active },
        pause: .zero
    )
    #expect(droppedMidRetry == .droppedAfterSwitch)
    // Only the initial attempt ran before the switch; ActionRetry stopped instead of retrying after switch.
    #expect(macA3.steers.count == 1)

    // 4. Switched from Mac A to Mac B while fallback steer succeeded: outcome dropped so no loadTask/notice runs on Mac B.
    let originA4 = ActiveFlag()
    let macA4 = ScriptedFallbackMac(onSteer: { originA4.deactivate() })
    let droppedAfterSuccess = await ApprovalNoteFallback.run(
        taskId: "t-42",
        note: "Mac A late success",
        response: olderMacResponse,
        source: macA4,
        workKeys: ActionKeyLedger<WorkAction>(),
        canRunActions: { true },
        isOriginCurrent: { originA4.active },
        pause: .zero
    )
    #expect(droppedAfterSuccess == .droppedAfterSwitch)

    // 5. Newer Mac (noteSaved: true) sends no fallback steer; second approver reports unsaved only while origin is current.
    let macA5 = ScriptedFallbackMac()
    let atomic = await ApprovalNoteFallback.run(
        taskId: "t-42",
        note: "Saved atomically",
        response: newerMacResponse,
        source: macA5,
        workKeys: ActionKeyLedger<WorkAction>(),
        canRunActions: { true },
        isOriginCurrent: { true },
        pause: .zero
    )
    #expect(atomic == .notNeeded)
    #expect(macA5.steers.isEmpty)

    let secondSameMac = await ApprovalNoteFallback.run(
        taskId: "t-42",
        note: "Vote note",
        response: secondApproverResponse,
        source: macA5,
        workKeys: ActionKeyLedger<WorkAction>(),
        canRunActions: { true },
        isOriginCurrent: { true },
        pause: .zero
    )
    #expect(secondSameMac == .secondApproverNoteUnsaved)

    let secondSwitched = await ApprovalNoteFallback.run(
        taskId: "t-42",
        note: "Vote note",
        response: secondApproverResponse,
        source: macA5,
        workKeys: ActionKeyLedger<WorkAction>(),
        canRunActions: { true },
        isOriginCurrent: { false },
        pause: .zero
    )
    #expect(secondSwitched == .droppedAfterSwitch)

    // 6. Failure on original Mac while still active surfaces formatted error.
    let macA6 = ScriptedFallbackMac(replies: [.failure(CompanionRPCError(code: "refused", message: "Task already finished"))])
    let failedOnOrigin = await ApprovalNoteFallback.run(
        taskId: "t-42",
        note: "Late note",
        response: olderMacResponse,
        source: macA6,
        workKeys: ActionKeyLedger<WorkAction>(),
        canRunActions: { true },
        isOriginCurrent: { true },
        pause: .zero,
        formatError: { ($0 as? CompanionRPCError)?.message ?? $0.localizedDescription }
    )
    #expect(failedOnOrigin == .failedOnOriginalSession("Task already finished"))
}
