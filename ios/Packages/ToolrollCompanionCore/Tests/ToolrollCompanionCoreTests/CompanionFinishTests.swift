import Foundation
import Testing
@testable import ToolrollCompanionCore

/// A data source that answers finishing acts from a script and records what the phone sent.
private final class ScriptedFinish: CompanionDataSource, @unchecked Sendable {
    struct Sent: Equatable {
        let method: String
        let key: String?
        let challenge: String?
    }

    private let lock = NSLock()
    private var _sent: [Sent] = []
    private var results: [Result<Void, Error>]

    init(results: [Result<Void, Error>] = []) { self.results = results }

    var sent: [Sent] { lock.withLock { _sent } }

    private func next(_ sent: Sent) throws {
        let result: Result<Void, Error> = lock.withLock {
            _sent.append(sent)
            return results.isEmpty ? .success(()) : results.removeFirst()
        }
        try result.get()
    }

    func finishChallenge(_ request: FinishRequest) async throws -> ApprovalChallengeResponse {
        lock.withLock { _sent.append(Sent(method: "approval.challenge", key: nil, challenge: nil)) }
        throw CompanionRPCError(code: "refused", message: "not scripted")
    }

    func landTask(task: String, key: String, into: String?, undo: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskLandResponse {
        try next(Sent(method: "task.land", key: idempotencyKey, challenge: challenge))
        return TaskLandResponse(ok: true, landed: true, replayed: false, branch: "main", commit: "3f2a1c9d8e7b6a5f", mode: "ref")
    }

    func shipTask(runId: Int, anyway: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskShipResponse {
        try next(Sent(method: "task.ship", key: idempotencyKey, challenge: challenge))
        return TaskShipResponse(ok: true, shipped: true, commit: "b1c2d3e4f5a6")
    }

    func approvalChallenge(verb: PasskeyApprovalVerb, task: String, digest: String?, runId: Int?, receiptDigest: String?, note: String?, publish: Bool?, forceFresh: Bool?) async throws -> ApprovalChallengeResponse {
        lock.withLock { _sent.append(Sent(method: "approval.challenge", key: nil, challenge: nil)) }
        throw CompanionRPCError(code: "refused", message: "not scripted")
    }

    func acceptTask(task: String, runId: Int?, receiptDigest: String, note: String?, publish: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskAcceptResponse {
        try next(Sent(method: "task.accept", key: idempotencyKey, challenge: challenge))
        return TaskAcceptResponse(ok: true, accepted: true, published: publish, prUrl: nil, prNumber: nil)
    }

    // Unused by these tests.
    func approveTask(task: String, digest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskApproveResponse { throw CancellationError() }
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
    // Lead chat (another change in the same release): not exercised by these tests.
    func chatRead(thread: ChatThread) async throws -> PhoneChat { throw CancellationError() }
    func chatSend(thread: ChatThread, text: String, idempotencyKey: String) async throws -> ChatSendResult { throw CancellationError() }
    func watchChat(thread: ChatThread) async throws -> AsyncThrowingStream<ChatWatchRecord, Error> { throw CancellationError() }
}

private let assertion = WebAuthnAssertion(credentialId: "Y3JlZA", clientDataJSON: "e30", authenticatorData: "AA", signature: "AA", userHandle: "dQ")
private let head = "3f2a1c9d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39"

private func json(_ value: some Encodable) throws -> [String: Any] {
    let data = try JSONEncoder().encode(value)
    return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
}

private func challenge(
    verb: String, binding: ChallengeBinding?, terms: FinishTerms?, value: String = "c-1", fresh: Bool = false, expiresAt: String = "2099-01-01T00:00:00.000Z"
) -> ApprovalChallengeResponse {
    ApprovalChallengeResponse(challenge: value, rpId: "toolroll.dev", allowCredentials: [], userVerification: "required", verb: verb, wording: "w",
                              expiresAt: expiresAt, freshApproved: fresh, freshUntil: nil, binding: binding, terms: terms)
}

private let landTerms = FinishTerms(kind: "land", title: "Land on main", lines: ["Lands 1 commit on main."], branch: "main", commit: head, onto: head, checks: "passed")
private let mergeTerms = FinishTerms(kind: "merge", title: "Merge pull request #42", lines: ["Squash-merges PR #42 into main and deletes its branch."],
                                     pr: 42, head: head, method: "squash", base: "main")

private func preparedLand(key: String = "0f1e2d3c4b5a6978") throws -> PreparedFinish {
    try PreparedFinish.make(.land(task: "t-1", undo: false),
                            challenge: challenge(verb: "land", binding: ChallengeBinding(verb: "land", taskId: "t-1", planKey: key, into: nil, undo: false), terms: landTerms))
}

@MainActor
private func counterLedger() -> ApprovalKeyLedger {
    var n = 0
    return ApprovalKeyLedger { n += 1; return "key-\(n)" }
}

@MainActor
private func confirmOnce(_ prepared: PreparedFinish, _ source: ScriptedFinish, _ keys: ApprovalKeyLedger, signed: inout Int) async -> Error? {
    var count = 0
    defer { signed += count }
    do {
        _ = try await ApprovalRunner.runPrepared(prepared, source: source, keys: keys) { _ in count += 1; return assertion }
        keys.settle(prepared.intent, error: nil)
        return nil
    } catch {
        keys.settle(prepared.intent, error: error)
        return error
    }
}

@Test("finish challenges: Open pull request rides accept with publish, Land and Merge name their target, all force a live passkey")
func finishChallengeParamsEncoding() throws {
    let open = try json(LiveCompanionSource.finishChallengeParams(.openPullRequest(task: "t-1", runId: 7, receiptDigest: "r-1")))
    #expect(open["verb"] as? String == "accept")
    #expect(open["publish"] as? Bool == true)
    #expect(open["runId"] as? Int == 7 && open["receiptDigest"] as? String == "r-1" && open["task"] as? String == "t-1")
    #expect(open["forceFresh"] as? Bool == true)
    let land = try json(LiveCompanionSource.finishChallengeParams(.land(task: "t-1", undo: false)))
    #expect(land["verb"] as? String == "land" && land["task"] as? String == "t-1" && land["undo"] == nil && land["forceFresh"] as? Bool == true)
    let undo = try json(LiveCompanionSource.finishChallengeParams(.land(task: "t-1", undo: true)))
    #expect(undo["undo"] as? Bool == true)
    let ship = try json(LiveCompanionSource.finishChallengeParams(.ship(task: "t-1", runId: 9, anyway: true)))
    #expect(ship["verb"] as? String == "ship" && ship["runId"] as? Int == 9 && ship["anyway"] as? Bool == true && ship["task"] == nil)
}

@Test("task.land and task.ship carry exactly the bound target, the challenge, the key and the assertion")
func landAndShipParamsEncoding() throws {
    let land = try json(LiveCompanionSource.landParams(task: "t-1", key: "0f1e2d3c4b5a6978", into: nil, undo: false, challenge: "c", idempotencyKey: "k", assertion: assertion))
    #expect(land["task"] as? String == "t-1" && land["key"] as? String == "0f1e2d3c4b5a6978" && land["undo"] as? Bool == false && land["into"] == nil)
    #expect(land["challenge"] as? String == "c" && land["idempotencyKey"] as? String == "k" && land["assertion"] != nil)
    #expect(land["useFreshSession"] == nil)
    let ship = try json(LiveCompanionSource.shipParams(runId: 9, anyway: false, challenge: "c", idempotencyKey: "k", assertion: assertion))
    #expect(ship["runId"] as? Int == 9 && ship["anyway"] as? Bool == false && ship["assertion"] != nil && ship["useFreshSession"] == nil)
}

@Test("a prepared finish takes its intent from the Mac's binding and refuses anything it can't stand behind")
func preparedFinishValidation() throws {
    let land = try preparedLand()
    #expect(land.intent == .land(task: "t-1", key: "0f1e2d3c4b5a6978", into: nil, undo: false))
    #expect(land.intent.alwaysLive)
    var terms = FinishTerms(kind: "rollback", title: "Restore branch", lines: [], branch: "main", commit: head, onto: "old")
    terms.recovery = ["complete": "complete-1", "rollback": "rollback-1"]
    let restore = challenge(verb: "land", binding: ChallengeBinding(verb: "land", taskId: "t-1", planKey: "rollback-1"), terms: terms)
    let request = FinishRequest.land(task: "t-1", undo: false)
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(request, challenge: restore) }
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(request, challenge: restore, recoveryKey: "rollback-2") }
    #expect(try PreparedFinish.make(request, challenge: restore, recoveryKey: "rollback-1").terms.kind == "rollback")
    let received = try JSONDecoder().decode(FinishTerms.self, from: JSONEncoder().encode(terms))
    #expect(received == terms)

    var clear = FinishTerms(kind: "dismiss", title: "Clear notice", lines: [], branch: "main", commit: head, onto: "old")
    clear.recovery = ["dismiss": "dismiss-1"]
    let onlyClear = challenge(verb: "land", binding: ChallengeBinding(verb: "land", taskId: "t-1", planKey: "dismiss-1"), terms: clear)
    #expect(try PreparedFinish.make(request, challenge: onlyClear).terms.kind == "dismiss")
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(request, challenge: onlyClear, recoveryKey: "complete-1") }

    let shipBinding = ChallengeBinding(verb: "ship", taskId: "t-1", runId: 9, prNumber: 42, headSha: head, method: "squash", anyway: false, githubRepo: "acme/api", base: "main")
    let ship = try PreparedFinish.make(.ship(task: "t-1", runId: 9, anyway: false), challenge: challenge(verb: "ship", binding: shipBinding, terms: mergeTerms))
    #expect(ship.intent == .ship(task: "t-1", runId: 9, prNumber: 42, headSha: head, method: "squash", base: "main", anyway: false))
    // Codex R1 #2: the base the sheet shows is the one signed; a binding without a base or repository can't be stood behind.
    let otherBase = ChallengeBinding(verb: "ship", taskId: "t-1", runId: 9, prNumber: 42, headSha: head, method: "squash", anyway: false, githubRepo: "acme/api", base: "release")
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.ship(task: "t-1", runId: 9, anyway: false), challenge: challenge(verb: "ship", binding: otherBase, terms: mergeTerms)) }
    let baseless = ChallengeBinding(verb: "ship", taskId: "t-1", runId: 9, prNumber: 42, headSha: head, method: "squash", anyway: false)
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.ship(task: "t-1", runId: 9, anyway: false), challenge: challenge(verb: "ship", binding: baseless, terms: mergeTerms)) }

    // Codex R1 #1: Open pull request binds where it opens, and the sheet shows exactly that place.
    let destination = PublishDestination(githubRepo: "acme/api", remote: "origin", base: "main", headPrefix: "toolroll/", draft: false)
    let openTerms = FinishTerms(kind: "open-pr", title: "Open pull request", lines: [], target: "acme/api into main")
    let openBinding = ChallengeBinding(verb: "accept", taskId: "t-1", runId: 7, receiptDigest: "r-1", publish: true, destination: destination)
    let open = try PreparedFinish.make(.openPullRequest(task: "t-1", runId: 7, receiptDigest: "r-1"), challenge: challenge(verb: "accept", binding: openBinding, terms: openTerms))
    #expect(open.intent == .accept(task: "t-1", runId: 7, receiptDigest: "r-1", note: nil, publish: true))
    let unbound = ChallengeBinding(verb: "accept", taskId: "t-1", runId: 7, receiptDigest: "r-1", publish: true)
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.openPullRequest(task: "t-1", runId: 7, receiptDigest: "r-1"), challenge: challenge(verb: "accept", binding: unbound, terms: openTerms)) }
    let elsewhere = FinishTerms(kind: "open-pr", title: "Open pull request", lines: [], target: "acme/api into release")
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.openPullRequest(task: "t-1", runId: 7, receiptDigest: "r-1"), challenge: challenge(verb: "accept", binding: openBinding, terms: elsewhere)) }

    // The unlocked window, an empty challenge, another task, another direction, a missing head, a different override.
    let landBinding = ChallengeBinding(verb: "land", taskId: "t-1", planKey: "k", into: nil, undo: false)
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.land(task: "t-1", undo: false), challenge: challenge(verb: "land", binding: landBinding, terms: landTerms, fresh: true)) }
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.land(task: "t-1", undo: false), challenge: challenge(verb: "land", binding: landBinding, terms: landTerms, value: "")) }
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.land(task: "t-2", undo: false), challenge: challenge(verb: "land", binding: landBinding, terms: landTerms)) }
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.land(task: "t-1", undo: true), challenge: challenge(verb: "land", binding: landBinding, terms: landTerms)) }
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.land(task: "t-1", undo: false), challenge: challenge(verb: "land", binding: nil, terms: landTerms)) }
    let headless = ChallengeBinding(verb: "ship", taskId: "t-1", runId: 9, prNumber: 42, headSha: nil, method: "squash", anyway: false, githubRepo: "acme/api", base: "main")
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.ship(task: "t-1", runId: 9, anyway: false), challenge: challenge(verb: "ship", binding: headless, terms: mergeTerms)) }
    #expect(throws: ApprovalLocalRefusal.self) { try PreparedFinish.make(.ship(task: "t-1", runId: 9, anyway: true), challenge: challenge(verb: "ship", binding: shipBinding, terms: mergeTerms)) }

    // Expiry is judged with a margin for the passkey sheet.
    let soon = try PreparedFinish.make(.land(task: "t-1", undo: false),
                                       challenge: challenge(verb: "land", binding: landBinding, terms: landTerms, expiresAt: "2026-11-28T10:00:05.000Z"))
    #expect(soon.isExpired(now: try #require(RelativeTime.date("2026-11-28T10:00:00.000Z"))))
    #expect(!soon.isExpired(now: try #require(RelativeTime.date("2026-11-28T09:58:00Z"))))
    let invalid = try PreparedFinish.make(.land(task: "t-1", undo: false),
                                          challenge: challenge(verb: "land", binding: landBinding, terms: landTerms, expiresAt: "2026-02-30T10:00:05Z"))
    #expect(invalid.isExpired(now: .distantPast))
}

@Test("the binding changed: the Mac refuses, the phone says look again, drops the key and never fetches a new challenge")
@MainActor
func bindingChangedIsReviewAgain() async throws {
    let keys = counterLedger()
    let prepared = try preparedLand()
    let source = ScriptedFinish(results: [.failure(CompanionRPCError(code: "changed", message: "What would land changed since you reviewed it. Nothing landed."))])
    var signed = 0
    let error = try #require(await confirmOnce(prepared, source, keys, signed: &signed))
    let failure = try #require(ApprovalCopy.failure(error, verb: prepared.intent.verb))
    #expect(failure.kind == .changed)
    #expect(failure.message == "What would land changed since you reviewed it. Nothing landed.")
    #expect(keys.pendingKey(for: prepared.intent) == nil)
    #expect(source.sent.filter { $0.method == "approval.challenge" }.isEmpty)
    #expect(source.sent.map(\.challenge) == ["c-1"])
    #expect(signed == 1)
}

@Test("an unconfirmed landing is re-sent exactly (same key, challenge and assertion), without a second passkey")
@MainActor
func unknownOutcomeResendsSubmission() async throws {
    let keys = counterLedger()
    let prepared = try preparedLand()
    let source = ScriptedFinish(results: [.failure(CompanionConnectionError.closed), .success(())])
    var signed = 0
    #expect(await confirmOnce(prepared, source, keys, signed: &signed) is CompanionConnectionError)
    #expect(await confirmOnce(prepared, source, keys, signed: &signed) == nil)
    #expect(source.sent.map(\.key) == ["key-1", "key-1"])
    #expect(source.sent.map(\.challenge) == ["c-1", "c-1"])
    #expect(signed == 1)
    #expect(keys.pendingKey(for: prepared.intent) == nil)
}

@Test("landing and merging never go through the fetch-and-sign driver, and never start over by themselves")
@MainActor
func landAndShipOnlyRunPrepared() async {
    let keys = counterLedger()
    let source = ScriptedFinish()
    let intent = ApprovalIntent.ship(task: "t-1", runId: 9, prNumber: 42, headSha: head, method: "squash", base: "main", anyway: false)
    do {
        _ = try await ApprovalRunner.run(intent, source: source, keys: keys, alwaysAsk: false) { _ in assertion }
        Issue.record("run should refuse a merge")
    } catch {
        #expect(error is ApprovalLocalRefusal)
    }
    #expect(source.sent.isEmpty)
    #expect(!ApprovalRunner.startsOver(CompanionRPCError(code: "passkey_failed", message: ""), verb: .ship))
    #expect(!ApprovalRunner.startsOver(CompanionRPCError(code: "refused", message: "That approval challenge expired. Try again."), verb: .land))
}

@Test("refusals read as the Mac's plain reason; confirmations say what happened and where")
func finishWords() {
    let checks = ApprovalCopy.failure(code: "refused", message: "Checks are failing, so it can't merge.", verb: .ship)
    #expect(checks == ApprovalFailure(kind: .failed, message: "Checks are failing, so it can't merge."))
    // "changed" in a refusal's words isn't a change of terms for Land or Merge (it is the Mac's reason).
    #expect(ApprovalCopy.failure(code: "refused", message: "Your access changed. Sign in again.", verb: .land).kind == .failed)
    #expect(ApprovalCopy.failure(code: "changed", message: "", verb: .ship).message == "Nothing merged. Review the pull request again.")

    #expect(ApprovalCopy.confirmation(.landed(TaskLandResponse(ok: true, landed: true, branch: "main", commit: head, mode: "ref"), undo: false)) == "Landed on main · 3f2a1c9")
    #expect(ApprovalCopy.confirmation(.landed(TaskLandResponse(ok: true, landed: true, branch: "main", commit: head, mode: "ref"), undo: true)) == "Undone on main · 3f2a1c9")
    #expect(ApprovalCopy.confirmation(.landed(TaskLandResponse(ok: true, landed: true, branch: "main", commit: head, mode: "handoff"), undo: false))
            == "Landing commit 3f2a1c9 is ready but hasn’t landed")
    #expect(ApprovalCopy.confirmation(.shipped(TaskShipResponse(ok: true, shipped: true, commit: "b1c2d3e4f5a6"), prNumber: 42)) == "Merged PR #42 · b1c2d3e")
    #expect(ApprovalCopy.confirmation(.accepted(TaskAcceptResponse(ok: true, accepted: true, published: true), usedPasskey: true)) == "Accepted · opening the pull request")
}

@Test("the task page's finishing offer: View pull request, Accept and open pull request, Land, Undo, a kept commit")
func finishOffers() {
    let ready = StepFinish(step: "merge", canAct: true, run: 9, pr: 42, state: "ready", label: "Ready to merge", detail: "CI passed on GitHub.", canMerge: true)
    #expect(FinishOffer.from(ready, task: "t-1", review: nil)
            == .pullRequest(title: "PR #42 · Ready to merge", detail: "CI passed on GitHub.", url: nil))
    let waiting = StepFinish(step: "merge", canAct: true, run: 9, pr: 42, state: "waiting", label: "Waiting for full checks", detail: "CI passed.", canMerge: true,
                             anyway: "Built with Quick checks.")
    #expect(FinishOffer.from(waiting, task: "t-1", review: nil)
            == .pullRequest(title: "PR #42 · Waiting for full checks", detail: "Built with Quick checks.", url: nil))
    let viewer = StepFinish(step: "merge", canAct: false, run: 9, pr: 42, state: "ready", label: "Ready to merge", detail: "CI passed on GitHub.", canMerge: false)
    #expect(FinishOffer.from(viewer, task: "t-1", review: nil) == .status(title: "PR #42 · Ready to merge", detail: "CI passed on GitHub."))

    let publish = StepFinish(step: "open-pr", canAct: true, accepted: false, run: 7, receipt: "r-1", target: "acme/api into main")
    #expect(FinishOffer.from(publish, task: "t-1", review: nil) == .act(label: "Accept and open pull request",
            request: .openPullRequest(task: "t-1", runId: 7, receiptDigest: "r-1"), title: "Ready for a pull request", detail: "Opens on acme/api into main."))
    let owed = StepReview(run: 7, receipt: "r-1", source: "s", accept: StepReview.Accept(owed: "exception", blockers: ["Checks failed"], needs: nil))
    #expect(FinishOffer.from(publish, task: "t-1", review: owed) == nil)

    #expect(FinishOffer.from(StepFinish(step: "land", canAct: true, branch: "main", canLand: true, canUndo: false), task: "t-1", review: nil)
            == .act(label: "Land on main", request: .land(task: "t-1", undo: false), title: "Not on your branch yet", detail: nil))
    let behind = BehindMain(run: 8, receipt: "r-1", source: "s", main: "main", behind: 2, note: "main moved on.")
    #expect(FinishOffer.from(StepFinish(step: "recover", canAct: true), task: "t-1", review: nil, behind: behind)
            == .act(label: "Review landing", request: .land(task: "t-1", undo: false), title: "Landing interrupted", detail: nil))
    #expect(FinishOffer.from(StepFinish(step: "land", canAct: true, branch: "main", canLand: true, canUndo: false), task: "t-1", review: nil, behind: behind) == .update(behind))
    #expect(FinishOffer.from(StepFinish(step: "land", canAct: true, branch: "main", landed: "Landed on main (3f2a1c9)", canLand: false, canUndo: true), task: "t-1", review: nil)
            == .act(label: "Undo landing", request: .land(task: "t-1", undo: true), title: "", detail: "A new commit reverts exactly what it changed."))
    let kept = StepFinish(step: "land", canAct: true, canLand: false, canUndo: false, kept: .init(commit: head, branch: "main"))
    #expect(FinishOffer.from(kept, task: "t-1", review: nil)
            == .act(label: "Land on main", request: .land(task: "t-1", undo: false), title: "Not on your branch yet", detail: nil))
}

@Test("the Mac's challenge, steps and land shapes decode; a replayed refusal stays a refusal")
func finishShapesDecode() throws {
    let body = Data("""
    {"challenge":"abc","rpId":"toolroll.dev","allowCredentials":[{"id":"Y3JlZA","type":"public-key"}],"userVerification":"required","verb":"ship",
     "wording":"Merge PR #42 for task t-1 at 3f2a1c9d8e (squash)","expiresAt":"2026-11-28T10:02:00.000Z","freshApproved":false,"freshUntil":null,
     "binding":{"verb":"ship","runId":9,"taskId":"t-1","prNumber":42,"headSha":"\(head)","method":"squash","anyway":false,"githubRepo":"acme/api","base":"main"},
     "terms":{"kind":"merge","title":"Merge pull request #42","pr":42,"url":"https://github.com/acme/api/pull/42","head":"\(head)","method":"squash",
              "base":"main","checks":"Ready to merge","checksDetail":"CI passed on GitHub.","anyway":null,"lines":["Squash-merges PR #42 into main and deletes its branch."]}}
    """.utf8)
    let decoded = try JSONDecoder().decode(ApprovalChallengeResponse.self, from: body)
    #expect(decoded.binding?.headSha == head && decoded.binding?.prNumber == 42 && decoded.binding?.base == "main" && decoded.binding?.githubRepo == "acme/api")
    #expect(decoded.terms?.title == "Merge pull request #42" && decoded.terms?.base == "main")
    // A terms shape this build can't read leaves terms out (the finish then refuses), never fails the challenge.
    let odd = Data(#"{"challenge":"abc","rpId":"toolroll.dev","allowCredentials":[],"userVerification":"required","verb":"land","wording":"w","expiresAt":"x","terms":{"kind":7}}"#.utf8)
    #expect(try JSONDecoder().decode(ApprovalChallengeResponse.self, from: odd).terms == nil)

    let finish = Data(#"{"step":"land","branch":"main","landed":null,"canLand":true,"canUndo":false,"kept":null,"canAct":true}"#.utf8)
    let step = try JSONDecoder().decode(StepFinish.self, from: finish)
    #expect(step.canLand == true && step.branch == "main" && step.canAct)

    let landed = Data(#"{"ok":true,"landed":true,"replayed":false,"branch":"main","commit":"3f2a1c9","mode":"handoff","handoffCommand":"git merge 3f2a1c9","freshUntil":null}"#.utf8)
    #expect(try JSONDecoder().decode(TaskLandResponse.self, from: landed).handoffCommand == "git merge 3f2a1c9")
    let replayed = Data(#"{"ok":false,"code":"changed","message":"Nothing landed."}"#.utf8)
    #expect(throws: CompanionRPCError.self) { try JSONDecoder().decode(TaskLandResponse.self, from: replayed) }
}
