import Foundation
import struct ToolrollShared.FeedbackNote

// MARK: - In-app approvals (Gate 2, ADR 0005): one driver for Approve, Accept, Land and Merge

/// One person's intent: what they tapped, bound to exactly what they saw. Two taps on the same thing are the same
/// intent (so a retry reuses its idempotency key); anything that changes what is signed (a new plan digest, another
/// result, another note, another landing plan, another pull request head) is a different intent.
public enum ApprovalIntent: Hashable, Sendable {
    case approve(task: String, digest: String, note: String? = nil)
    case accept(task: String, runId: Int?, receiptDigest: String, note: String?, publish: Bool)
    /// Land (or undo) exactly the plan the Mac's challenge bound: its key, destination and direction.
    case land(task: String, key: String, into: String?, undo: Bool)
    /// Merge the run's pull request at exactly the head, method and base the Mac's challenge bound.
    case ship(task: String, runId: Int, prNumber: Int, headSha: String, method: String, base: String, anyway: Bool)
    /// Lift exactly this stopped attempt (`task.resume`; the Mac binds the stop as it stands). Inside this iPhone's
    /// approvals window it needs no new passkey.
    case resume(task: String, runId: Int)

    public var verb: PasskeyApprovalVerb {
        switch self {
        case .approve: return .approve
        case .accept: return .accept
        case .land: return .land
        case .ship: return .ship
        case .resume: return .resume
        }
    }

    public var task: String {
        switch self {
        case .approve(let task, _, _), .accept(let task, _, _, _, _), .land(let task, _, _, _), .ship(let task, _, _, _, _, _, _), .resume(let task, _): return task
        }
    }

    /// These acts require the original reviewed challenge even when the session supplies the proof.
    public var alwaysLive: Bool {
        switch self {
        case .approve: return false
        case .accept(_, _, _, _, let publish): return publish
        case .land, .ship: return true
        // Resuming rides this iPhone's approvals window like a routine approval (owner decision, 2026-11-29).
        case .resume: return false
        }
    }
}

/// How an approval went through.
public enum ApprovalResult: Equatable, Sendable {
    case approved(TaskApproveResponse, usedPasskey: Bool)
    case accepted(TaskAcceptResponse, usedPasskey: Bool)
    case landed(TaskLandResponse, undo: Bool)
    case shipped(TaskShipResponse, prNumber: Int)
    case resumed(TaskResumeResponse)

    /// A live passkey assertion confirmed it (false: inside the Mac's unlocked window).
    public var usedPasskey: Bool {
        switch self {
        case .approved(_, let used), .accepted(_, let used): return used
        case .landed, .shipped: return true
        case .resumed(let response): return response.usedPasskey
        }
    }
}

/// One idempotency key per user intent, kept until the Mac gives a definite answer.
///
/// The companion contract (`docs/plans/central-workspace-tui-contract.md`): an unconfirmed response keeps its request
/// key, so the retry is the same request and the Mac replays what happened instead of acting twice. A key is dropped on
/// success and on a definite refusal; it is kept when the outcome is unknown to the phone (the socket closed, the call
/// timed out, the Mac says it is still running it). With the key the ledger keeps what was sent under it (the challenge
/// and the assertion): the retry re-sends exactly that before anything else, because a committed action can change what
/// a new challenge is checked against (an Accept replaces the receipt) and the new challenge would then be refused.
@MainActor
public final class ApprovalKeyLedger {
    /// What one key carried to the Mac: re-sent as is on a retry.
    public struct Submission: Equatable, Sendable {
        public let key: String
        public let challenge: String
        public let assertion: WebAuthnAssertion?
    }

    private var keys: [ApprovalIntent: String] = [:]
    private var submissions: [ApprovalIntent: Submission] = [:]
    private let mint: () -> String

    public init(mint: @escaping () -> String = { UUID().uuidString.lowercased() }) {
        self.mint = mint
    }

    /// The intent's key: the one kept from an unconfirmed attempt, or a new one.
    public func key(for intent: ApprovalIntent) -> String {
        if let key = keys[intent] { return key }
        let key = mint()
        keys[intent] = key
        return key
    }

    /// A new key for the same intent: the old one is settled on the Mac and must not be replayed.
    public func rotate(for intent: ApprovalIntent) -> String {
        let key = mint()
        keys[intent] = key
        submissions[intent] = nil
        return key
    }

    /// Records what is about to be sent under the intent's key.
    func record(_ intent: ApprovalIntent, key: String, challenge: String, assertion: WebAuthnAssertion?) {
        submissions[intent] = Submission(key: key, challenge: challenge, assertion: assertion)
    }

    /// The submission an unconfirmed attempt sent, if the intent still has its key.
    public func pendingSubmission(for intent: ApprovalIntent) -> Submission? {
        guard let kept = submissions[intent], kept.key == keys[intent] else { return nil }
        return kept
    }

    /// The attempt ended: forget the key (and what it sent) unless the outcome is unknown.
    public func settle(_ intent: ApprovalIntent, error: Error?) {
        if let error, Self.outcomeUnknownToPhone(error) { return }
        keys[intent] = nil
        submissions[intent] = nil
    }

    public func pendingKey(for intent: ApprovalIntent) -> String? { keys[intent] }

    /// True when the request may have reached the Mac and nothing definite came back.
    public nonisolated static func outcomeUnknownToPhone(_ error: Error) -> Bool {
        if error is CompanionConnectionError { return true }
        if let rpc = error as? CompanionRPCError {
            return rpc.code == CompanionRPCError.deadlineExceeded || rpc.code == ApprovalCopy.inProgress
                || rpc.code == CompanionRPCError.invalidResponse
        }
        // Local failures (the passkey sheet, a cancelled task) happen before or around the call: keeping the key is
        // harmless, and it keeps the retry the same request if the call had gone out. Local refusals and Mac routing
        // errors never sent anything on the wire.
        return !(error is ApprovalLocalRefusal) && !(error is CompanionMacRoutingError)
    }
}

/// A refusal the phone makes itself before anything is sent (nothing to reconcile).
public struct ApprovalLocalRefusal: Error, Equatable, Sendable {
    public let message: String
    public init(_ message: String) { self.message = message }
}

/// The one Approve / Accept driver: challenge → (unlocked window or live passkey) → submit, with the Mac's step-up.
public enum ApprovalRunner {
    /// `alwaysAsk`: this iPhone's "Always ask" setting. The phone then asks the Mac for a live challenge
    /// (`forceFresh: true`) and never uses the unlocked window: it can only tighten what the Mac allows.
    /// `confirm` runs the passkey ceremony for a challenge (and shows its wording).
    ///
    /// A retry of an unconfirmed attempt first re-sends that attempt's submission under its key: the Mac replays the
    /// outcome if it got it. The Mac can't say it never saw a key; it runs the request instead, and the old challenge
    /// then comes back refused (expired or unknown). Only that starts a new ceremony, under a new key (Codex final-3 #6).
    @MainActor
    public static func run(
        _ intent: ApprovalIntent,
        source: any CompanionDataSource,
        keys: ApprovalKeyLedger,
        alwaysAsk: Bool,
        confirm: (ApprovalChallengeResponse) async throws -> WebAuthnAssertion
    ) async throws -> ApprovalResult {
        // Landing and merging act only on terms the person looked at (runPrepared): never on a challenge fetched here.
        if intent.verb == .land || intent.verb == .ship {
            throw ApprovalLocalRefusal("Review it first, then confirm with your passkey.")
        }
        // "Always ask" turned on since: a submission that used the window isn't sent again (the phone only tightens).
        if let kept = keys.pendingSubmission(for: intent), !(alwaysAsk && (kept.assertion == nil || kept.assertion == .session)) {
            do {
                return try await submit(intent, source: source, key: kept.key, challenge: kept.challenge, assertion: kept.assertion)
            } catch let rpc as CompanionRPCError where startsOver(rpc, verb: intent.verb) {
                _ = keys.rotate(for: intent)
            }
        }
        let challenge = try await requestChallenge(intent, source: source, forceFresh: alwaysAsk ? true : nil)
        if challenge.freshApproved == true, !alwaysAsk {
            do {
                return try await send(intent, source: source, keys: keys, key: keys.key(for: intent), challenge: "", assertion: nil)
            } catch let rpc as CompanionRPCError where rpc.code == ApprovalCopy.stepUpRequired {
                // The window ran out (or this action always asks): step up once with a live passkey. This MUST use a new
                // key: the Mac settled the first one with the step-up refusal, and re-sending it would replay that.
                let key = keys.rotate(for: intent)
                let live = try await requestChallenge(intent, source: source, forceFresh: true)
                let assertion = try await confirm(live.requiringLiveProof)
                return try await send(intent, source: source, keys: keys, key: key, challenge: live.challenge, assertion: assertion)
            }
        }
        return try await confirmAndSend(intent, challenge: challenge, source: source, keys: keys, confirm: confirm)
    }

    /// A card's approval, prepared (PreparedCardApproval: the Mac's terms checked against the card and shown first).
    /// Inside the unlocked window it goes with no passkey; if the Mac says the window ended (or this act always asks),
    /// it steps up once with a live passkey over a new challenge, checked against the card again.
    @MainActor
    public static func runPreparedCard(
        _ prepared: PreparedCardApproval,
        source: any CompanionDataSource,
        keys: ApprovalKeyLedger,
        alwaysAsk: Bool,
        confirm: (ApprovalChallengeResponse) async throws -> WebAuthnAssertion
    ) async throws -> ApprovalResult {
        let intent = prepared.act.intent
        if let kept = keys.pendingSubmission(for: intent), !(alwaysAsk && (kept.assertion == nil || kept.assertion == .session)) {
            do { return try await submit(intent, source: source, key: kept.key, challenge: kept.challenge, assertion: kept.assertion) }
            catch let rpc as CompanionRPCError where startsOver(rpc, verb: intent.verb) { _ = keys.rotate(for: intent) }
        }
        // Prepared inside the window, but this act must ask now (Always ask, or the lock barrier failed): never the
        // window. A fresh challenge, checked against the card again, and a live passkey, under a new key.
        if !prepared.asksPasskey, alwaysAsk {
            let key = keys.rotate(for: intent)
            let live = try await requestChallenge(intent, source: source, forceFresh: true)
            let checked = try PreparedCardApproval.make(card: prepared.card, act: prepared.act, challenge: live, alwaysAsk: true)
            let assertion = try await confirm(checked.challenge.requiringLiveProof)
            return try await send(intent, source: source, keys: keys, key: key, challenge: checked.challenge.challenge, assertion: assertion)
        }
        if !prepared.asksPasskey {
            do {
                return try await send(intent, source: source, keys: keys, key: keys.key(for: intent), challenge: "", assertion: nil)
            } catch let rpc as CompanionRPCError where rpc.code == ApprovalCopy.stepUpRequired {
                let key = keys.rotate(for: intent)
                let live = try await requestChallenge(intent, source: source, forceFresh: true)
                let checked = try PreparedCardApproval.make(card: prepared.card, act: prepared.act, challenge: live, alwaysAsk: true)
                let assertion = try await confirm(checked.challenge.requiringLiveProof)
                return try await send(intent, source: source, keys: keys, key: key, challenge: checked.challenge.challenge, assertion: assertion)
            }
        }
        return try await confirmAndSend(intent, challenge: prepared.challenge, source: source, keys: keys, confirm: confirm)
    }

    @MainActor
    static func confirmAndSend(_ intent: ApprovalIntent, challenge: ApprovalChallengeResponse, source: any CompanionDataSource,
                               keys: ApprovalKeyLedger, confirm: (ApprovalChallengeResponse) async throws -> WebAuthnAssertion) async throws -> ApprovalResult {
        let proof = try await confirm(challenge)
        do {
            return try await send(intent, source: source, keys: keys, key: keys.key(for: intent), challenge: challenge.challenge, assertion: proof)
        } catch let rpc as CompanionRPCError where proof == .session && rpc.code == ApprovalCopy.stepUpRequired {
            // Only a definite refusal can be retried. Keep the exact terms on screen.
            let next = keys.rotate(for: intent)
            let renewed = try await confirm(challenge.requiringLiveProof)
            return try await send(intent, source: source, keys: keys, key: next, challenge: challenge.challenge, assertion: renewed)
        }
    }

    /// A card's approval, step one: the Mac's challenge for exactly the card's terms (the window when it allows one),
    /// checked against the card before anything is shown.
    public static func prepareCard(card: Int, act: PhoneApprovalAct, source: any CompanionDataSource, alwaysAsk: Bool) async throws -> PreparedCardApproval {
        let challenge = try await requestChallenge(act.intent, source: source, forceFresh: alwaysAsk ? true : nil)
        return try PreparedCardApproval.make(card: card, act: act, challenge: challenge, alwaysAsk: alwaysAsk)
    }

    /// A re-sent submission came back with a definite refusal of its proof (the challenge expired or was used, or the
    /// window it relied on closed): nothing was done, so a new ceremony may start. A stale plan or result is reported
    /// as is (a new challenge would be refused the same way), and so is every other answer.
    static func startsOver(_ rpc: CompanionRPCError, verb: PasskeyApprovalVerb) -> Bool {
        // A landing or a merge never starts a new ceremony by itself: the person looks at the new terms first.
        if verb == .land || verb == .ship { return false }
        switch rpc.code {
        case ApprovalCopy.stepUpRequired, ApprovalCopy.passkeyFailed: return true
        case ApprovalCopy.refused: return ApprovalCopy.failure(code: rpc.code, message: rpc.message, verb: verb).kind != .changed
        default: return false
        }
    }

    /// Keeps what is sent under `key`, then sends it.
    @MainActor
    static func send(
        _ intent: ApprovalIntent, source: any CompanionDataSource, keys: ApprovalKeyLedger, key: String, challenge: String,
        assertion: WebAuthnAssertion?
    ) async throws -> ApprovalResult {
        keys.record(intent, key: key, challenge: challenge, assertion: assertion)
        return try await submit(intent, source: source, key: key, challenge: challenge, assertion: assertion)
    }

    static func requestChallenge(_ intent: ApprovalIntent, source: any CompanionDataSource, forceFresh: Bool?) async throws -> ApprovalChallengeResponse {
        switch intent {
        case .approve(let task, let digest, _):
            return try await source.approvalChallenge(
                verb: .approve, task: task, digest: digest, runId: nil, receiptDigest: nil, note: nil, publish: nil,
                forceFresh: forceFresh
            )
        case .accept(let task, let runId, let receipt, let note, let publish):
            return try await source.approvalChallenge(
                verb: .accept, task: task, digest: nil, runId: runId, receiptDigest: receipt, note: note, publish: publish,
                forceFresh: forceFresh
            )
        case .resume(let task, let runId):
            return try await source.approvalChallenge(
                verb: .resume, task: task, digest: nil, runId: runId, receiptDigest: nil, note: nil, publish: nil, forceFresh: forceFresh
            )
        case .land, .ship:
            throw ApprovalLocalRefusal("Review it first, then confirm with your passkey.")
        }
    }

    static func submit(
        _ intent: ApprovalIntent, source: any CompanionDataSource, key: String, challenge: String, assertion: WebAuthnAssertion?
    ) async throws -> ApprovalResult {
        let fresh = assertion == nil || assertion == .session
        switch intent {
        case .approve(let task, let digest, let note):
            let result = try await source.approveTask(
                task: task, digest: digest, note: note, challenge: challenge, idempotencyKey: key, assertion: assertion, useFreshSession: fresh
            )
            return .approved(result, usedPasskey: !fresh)
        case .accept(let task, let runId, let receipt, let note, let publish):
            let result = try await source.acceptTask(
                task: task, runId: runId, receiptDigest: receipt, note: note, publish: publish, challenge: challenge,
                idempotencyKey: key, assertion: assertion, useFreshSession: fresh
            )
            return .accepted(result, usedPasskey: !fresh)
        case .land(let task, let planKey, let into, let undo):
            guard let assertion else { throw ApprovalLocalRefusal("Review this landing again.") }
            let result = try await source.landTask(task: task, key: planKey, into: into, undo: undo, challenge: challenge, idempotencyKey: key, assertion: assertion)
            return .landed(result, undo: undo)
        case .ship(_, let runId, let prNumber, _, _, _, let anyway):
            guard let assertion else { throw ApprovalLocalRefusal("Review this merge again.") }
            let result = try await source.shipTask(runId: runId, anyway: anyway, challenge: challenge, idempotencyKey: key, assertion: assertion)
            return .shipped(result, prNumber: prNumber)
        case .resume(let task, let runId):
            let result = try await source.resumeTask(task: task, runId: runId, challenge: challenge, idempotencyKey: key, assertion: assertion, useFreshSession: fresh)
            return .resumed(TaskResumeResponse(ok: result.ok, resumed: result.resumed, task: result.task, runId: result.runId, waiting: result.waiting, usedPasskey: !fresh))
        }
    }
}

// MARK: - What the person reads

/// How a failed approval shows: inline in the dock, or (only when the outcome is unknown) an alert that interrupts.
public enum ApprovalFailureKind: Equatable, Sendable {
    /// The plan or result changed on the Mac while it was on screen. Nothing was approved.
    case changed
    /// The outcome isn't known (the Mac restarted mid-action, or the answer never came). Refresh before anything else.
    case outcomeUnknown
    /// Anything else: a plain sentence in the dock.
    case failed
}

public struct ApprovalFailure: Equatable, Sendable {
    public let kind: ApprovalFailureKind
    public let message: String

    public init(kind: ApprovalFailureKind, message: String) {
        self.kind = kind
        self.message = message
    }
}

/// The words for every way an approval can fail. The codes are the Mac's (`src/companion/actions.ts`
/// `CompanionActionError`); nothing here shows a raw system description.
public enum ApprovalCopy {
    public static let invalidParams = "invalid_params"
    public static let notFound = "not_found"
    public static let standingRevoked = "standing_revoked"
    public static let enrollmentClosed = "enrollment_closed"
    public static let noPasskey = "no_passkey"
    public static let passkeyFailed = "passkey_failed"
    public static let stepUpRequired = "passkey_step_up_required"
    public static let keyConflict = "idempotency_key_conflict"
    public static let inProgress = "in_progress"
    public static let outcomeUnknown = "outcome_unknown"
    public static let refused = "refused"
    public static let unavailable = "unavailable"
    /// `passkey.unlock` / an unlock challenge: the Mac asks on every approval, so nothing can be unlocked.
    public static let windowOff = "approvals_window_off"
    /// Land / Merge: what the phone showed (and the passkey signed) is no longer what would happen. Nothing was done.
    public static let changed = "changed"

    /// `nil`: the person cancelled the passkey sheet — say nothing.
    public static func failure(_ error: Error, verb: PasskeyApprovalVerb) -> ApprovalFailure? {
        if error is CancellationError { return nil }
        if let local = error as? ApprovalLocalRefusal { return ApprovalFailure(kind: .failed, message: local.message) }
        if let rpc = error as? CompanionRPCError { return failure(code: rpc.code, message: rpc.message, verb: verb) }
        if error is CompanionConnectionError {
            return ApprovalFailure(
                kind: .outcomeUnknown,
                message: "Lost the connection to your Mac before it confirmed. Check the task before trying again."
            )
        }
        return ApprovalFailure(kind: .failed, message: "Something went wrong on this \(CompanionDeviceName.current). Try again.")
    }

    /// A release that couldn't be read: nothing was sent, so nothing can be in doubt.
    public static func readFailure(_ error: Error) -> String {
        guard let rpc = error as? CompanionRPCError else { return ReleaseApprovalCopy.loadFailed }
        switch rpc.code {
        case notFound, standingRevoked: return failure(code: rpc.code, message: rpc.message, verb: .approve).message
        default: return ReleaseApprovalCopy.loadFailed
        }
    }

    public static func responseFailure(_ error: Error) -> ApprovalFailure? {
        if let rpc = error as? CompanionRPCError {
            switch rpc.code {
            case "invalid_note", "secret_in_message", refused, changed:
                return ApprovalFailure(kind: .failed, message: rpc.message.isEmpty ? "This changed. Review it again." : rpc.message)
            case noPasskey, enrollmentClosed:
                return ApprovalFailure(kind: .failed, message: "Set up a passkey in Settings to continue.")
            case invalidParams, CompanionRPCError.unsupported, CompanionRPCError.routeNotAllowed:
                return ApprovalFailure(kind: .failed, message: "This action isn’t supported in this version of Toolroll.")
            default: break
            }
        }
        return failure(error, verb: .resume)
    }

    public static func failure(code: String, message: String, verb: PasskeyApprovalVerb) -> ApprovalFailure {
        switch code {
        case changed:
            // The Mac says what changed ("Where the pull request opens changed…"); nothing was done.
            return ApprovalFailure(kind: .changed, message: message.isEmpty ? changedMessage(verb) : message)
        case refused where verb == .land || verb == .ship || verb == .resume:
            // The Mac's own reason, already in plain words (checks failing, the branch moved, a release, not this account).
            return ApprovalFailure(kind: .failed, message: message.isEmpty ? "Your Mac refused that." : message)
        case refused:
            // The Mac's stale-plan / stale-result refusals say "changed"; its other refusals are already plain words.
            if message.localizedCaseInsensitiveContains("changed") {
                return ApprovalFailure(kind: .changed, message: changedMessage(verb))
            }
            return ApprovalFailure(kind: .failed, message: message.isEmpty ? "Your Mac refused that." : message)
        case outcomeUnknown, CompanionRPCError.deadlineExceeded, CompanionRPCError.invalidResponse:
            return ApprovalFailure(
                kind: .outcomeUnknown,
                message: "Your Mac didn't confirm whether that went through. Check the task before trying again."
            )
        case inProgress:
            return ApprovalFailure(kind: .failed, message: "That's already running on your Mac. Give it a moment.")
        case passkeyFailed:
            return ApprovalFailure(kind: .failed, message: "Your Mac couldn't verify that passkey. Try again, or add a new passkey in Settings.")
        case stepUpRequired:
            return ApprovalFailure(kind: .failed, message: "This needs your passkey. Try again.")
        case noPasskey:
            return ApprovalFailure(kind: .failed, message: "Set up a passkey in Settings before approving from this \(CompanionDeviceName.current).")
        case enrollmentClosed:
            return ApprovalFailure(kind: .failed, message: "On your Mac, open Settings → Phone → Passkey approvals → Set up first.")
        case standingRevoked:
            return ApprovalFailure(kind: .failed, message: "This \(CompanionDeviceName.current) can't approve for your account anymore. Pair again from your Mac.")
        case notFound:
            return ApprovalFailure(kind: .failed, message: "This task isn't on your Mac anymore, or your account can't see it.")
        case keyConflict, invalidParams, CompanionRPCError.unsupported, CompanionRPCError.routeNotAllowed:
            return ApprovalFailure(kind: .failed, message: "Your Mac and this \(CompanionDeviceName.current) don't agree on this. Update Toolroll on both.")
        case unavailable:
            return ApprovalFailure(kind: .failed, message: "Your Mac can't do that right now. Try again in a moment.")
        default:
            return ApprovalFailure(kind: .failed, message: message.isEmpty ? "Your Mac couldn't complete that." : message)
        }
    }

    public static func changedMessage(_ verb: PasskeyApprovalVerb) -> String {
        switch verb {
        case .approve: return "Nothing was approved. Review the updated plan."
        case .accept: return "Nothing was accepted. Review the new result before accepting."
        case .land: return "Nothing landed. Review what would land now."
        case .ship: return "Nothing merged. Review the pull request again."
        case .resume: return "Nothing was resumed. The task changed since you looked."
        }
    }

    /// The one confirmation after a successful approval.
    public static func confirmation(_ result: ApprovalResult) -> String {
        switch result {
        case .approved(let response, let used):
            if response.secondApprover == true || !response.approved {
                if let have = response.have, let need = response.need {
                    return "Your approval is recorded · \(have) of \(need)"
                }
                return "Your approval is recorded · another approver is needed"
            }
            return used ? "Approved with passkey · build started" : "Approved · build started"
        case .accepted(let response, let used):
            if let pr = response.prNumber { return "Accepted · opened PR #\(pr)" }
            if response.published { return "Accepted · opening the pull request" }
            return used ? "Accepted with passkey · task complete" : "Accepted · task complete"
        case .landed(let response, let undo):
            let commit = response.commit.map { " · \(String($0.prefix(7)))" } ?? ""
            let branch = response.branch ?? "the branch"
            if response.mode == "dismiss" { return "Notice cleared. The branch and files stayed as they were." }
            if response.mode == "rollback" { return "Restored \(branch)\(commit)" }
            if response.mode == "handoff" { return "Landing commit\(commit.replacingOccurrences(of: " · ", with: " ")) is ready but hasn’t landed" }
            return undo || response.mode == "undo" ? "Undone on \(branch)\(commit)" : "Landed on \(branch)\(commit)"
        case .shipped(let response, let pr):
            return "Merged PR #\(pr)\(response.commit.map { " · \(String($0.prefix(7)))" } ?? "")"
        case .resumed(let response):
            let how = response.usedPasskey ? "Stop lifted with passkey" : "Stop lifted"
            return response.waiting == nil ? "\(how) · the next attempt may start" : "\(how) · something else still holds the next attempt"
        }
    }
}

// MARK: - Stale plan: which terms changed

public enum ApprovalTermsChange {
    /// The labels of the rows whose words or lines differ between what the person read and the new plan.
    public static func changedLabels(old: ApprovalTerms, new: ApprovalTerms) -> Set<String> {
        func values(_ terms: ApprovalTerms) -> [String: [String]] {
            var groups: [String: [String]] = [:]
            for row in terms.rows {
                groups[row.label.lowercased(), default: []].append(([row.words] + row.lines).joined(separator: "\n"))
            }
            for row in terms.usual { groups[row.label.lowercased(), default: []].append(row.words) }
            let consent = terms.consentSurface(decision: terms.decision)
            if !consent.warnings.isEmpty { groups["note"] = consent.warnings }
            if let revision = consent.revision { groups["revision"] = [revision] }
            if !terms.usualLabel.isEmpty { groups["settings"] = [terms.usualLabel] }
            if let reading = terms.reading {
                if let document = reading.document { groups["full plan"] = [document] }
                if !reading.protectedPaths.isEmpty { groups["protected files"] = reading.protectedPaths }
                if !reading.changes.isEmpty { groups["changed"] = reading.changes }
                if !reading.risks.isEmpty { groups["risk"] = reading.risks }
            }
            return groups
        }
        let before = values(old), after = values(new)
        let changed = Set(before.keys).union(after.keys).filter { before[$0] != after[$0] }
        return changed
    }
}

// MARK: - Plan steps shown on Decide (from the step cards the phone already reads)

public struct PlanStep: Equatable, Sendable {
    public let number: Int
    public let key: StepKey
    public let title: String
    /// Agent and the step's own sentence, e.g. "Claude Opus 5.5 · Starts when you approve".
    public let detail: String?
    public let state: StepState
    public let mark: StepMark
}

public enum PlanSteps {
    /// The steps that run after the approval, in chain order. Never invents a step: only the cards the Mac sent.
    public static func after(approvalIn cards: StepCards) -> [PlanStep] {
        let chain = (cards.cards ?? []).filter(\.inChain)
        let start = (chain.firstIndex { $0.key == .approve }).map { $0 + 1 } ?? chain.firstIndex { $0.key != .plan } ?? 0
        let rest = start < chain.count ? Array(chain[start...]) : []
        return rest.enumerated().map { index, card in
            var parts: [String] = []
            if let agent = card.agent { parts.append(agent.modelChange ?? ModelName.display(provider: agent.provider, model: agent.model)) }
            if !card.sentence.isEmpty { parts.append(card.sentence) }
            let title = card.key == .ready || card.key == .review ? "Back to you for review" : card.label
            return PlanStep(
                number: index + 1, key: card.key, title: title,
                detail: parts.isEmpty ? nil : parts.joined(separator: " · "), state: card.state, mark: card.mark
            )
        }
    }

    /// "Build · step 1 of 3" while a step after the approval runs.
    public static func progress(_ cards: StepCards) -> (label: String, done: Int, total: Int)? {
        let steps = after(approvalIn: cards)
        guard !steps.isEmpty, let current = steps.first(where: { $0.state == .current || $0.mark == .live }) else { return nil }
        let done = steps.filter { $0.state == .done || $0.state == .skipped }.count
        return ("\(current.title) · step \(current.number) of \(steps.count)", done, steps.count)
    }
}

public enum ModelName {
    /// A readable model name from the Mac's ids ("claude-opus-5-5" → "Claude Opus 5.5"); unknown ids stay as sent.
    public static func display(provider: String, model: String?) -> String {
        guard let model, !model.isEmpty else { return provider.prefix(1).uppercased() + provider.dropFirst() }
        let parts = model.split(separator: "-").map(String.init)
        guard parts.first == "claude", parts.count >= 3 else { return model }
        var words: [String] = []
        var numbers: [String] = []
        for part in parts {
            if part.allSatisfy(\.isNumber) { numbers.append(part) } else { words.append(part.prefix(1).uppercased() + part.dropFirst()) }
        }
        return (words + (numbers.isEmpty ? [] : [numbers.joined(separator: ".")])).joined(separator: " ")
    }
}

// MARK: - App lock: "Unlock approvals when I open Toolroll"

/// How opening the app unlocks it.
public enum AppUnlockMethod: Equatable, Sendable {
    /// No cover (the setting is off, demo, or not paired).
    case none
    /// One live passkey assertion through the Mac (`approvals.unlock`): unlocks viewing and routine approvals.
    case passkey(minutes: Int)
    /// The device's own Face ID / passcode: unlocks viewing only. Approvals keep asking (or stay paused offline).
    case deviceOwner(ViewingOnlyReason)
}

public enum ViewingOnlyReason: Equatable, Sendable {
    /// The Mac can't be reached: saved items only; approvals are paused.
    case offline
    /// The Mac asks for a passkey on every approval.
    case macAsksEveryTime
    /// "Always ask on this iPhone" is on.
    case alwaysAsk
    /// No passkey is set up for this account yet.
    case noPasskey
    /// The Mac doesn't offer the unlock yet (an older Toolroll).
    case macCantUnlock
}

/// After the app is unlocked: what approvals do.
public enum ApprovalsAccess: Equatable, Sendable {
    case unlocked(until: Date)
    case viewingOnly(ViewingOnlyReason)
}

public enum AppLockPolicy {
    /// The unlock lengths offered, capped by the Mac's window.
    public static let lengths = [5, 15, 30, 60, 480]

    /// How long the app keeps its connection after leaving, so a quick app switch reads on at once. Mirrors the Mac's
    /// `LEAVE_LOCK_GRACE_MS` (src/companion/daemon.ts). Only the socket waits: leaving still ends the approvals window
    /// at once (ADR 0005).
    public static let backgroundDisconnectGrace: Duration = .seconds(120)

    public static func lengths(macWindow: Int?) -> [Int] {
        guard let macWindow, macWindow > 0 else { return [] }
        return lengths.filter { $0 <= macWindow }
    }

    public static func durationWords(_ minutes: Int) -> String {
        switch minutes {
        case 60: return "1 hour"
        case 480: return "8 hours"
        default: return "\(minutes) min"
        }
    }

    /// The length to ask for: the person's choice if the Mac still allows it, else the Mac's window.
    public static func minutes(chosen: Int?, macWindow: Int) -> Int {
        let offered = lengths(macWindow: macWindow)
        if let chosen, offered.contains(chosen) { return chosen }
        return offered.last ?? macWindow
    }

    public static func method(
        enabled: Bool, paired: Bool, demo: Bool, reachable: Bool, alwaysAsk: Bool,
        passkeyRegistered: Bool?, macWindow: Int?, chosenMinutes: Int?, macSupportsUnlock: Bool
    ) -> AppUnlockMethod {
        guard enabled, paired, !demo else { return .none }
        guard reachable else { return .deviceOwner(.offline) }
        if alwaysAsk { return .deviceOwner(.alwaysAsk) }
        if passkeyRegistered == false { return .deviceOwner(.noPasskey) }
        if let macWindow, macWindow <= 0 { return .deviceOwner(.macAsksEveryTime) }
        guard macSupportsUnlock else { return .deviceOwner(.macCantUnlock) }
        return .passkey(minutes: minutes(chosen: chosenMinutes, macWindow: macWindow ?? PhoneApprovalPolicy.defaultMinutes))
    }

    /// The unlock RPC failed: whether to fall back to viewing only (and why), or to stay covered.
    public static func fallback(after error: Error) -> ViewingOnlyReason? {
        if let rpc = error as? CompanionRPCError {
            switch rpc.code {
            // An older Mac: it refuses the `unlock` verb (invalid_params) or doesn't route `passkey.unlock`.
            case CompanionRPCError.unsupported, CompanionRPCError.routeNotAllowed, ApprovalCopy.invalidParams: return .macCantUnlock
            case ApprovalCopy.noPasskey: return .noPasskey
            case ApprovalCopy.windowOff: return .macAsksEveryTime
            default: return nil
            }
        }
        if error is CompanionConnectionError { return .offline }
        return nil
    }

    public static func viewingOnlyMessage(_ reason: ViewingOnlyReason) -> String {
        switch reason {
        case .offline: return "Approvals are paused until your Mac is back."
        case .macAsksEveryTime: return "Each approval asks for your passkey (set on your Mac)."
        case .alwaysAsk: return "Each approval asks for your passkey (Always ask is on)."
        case .noPasskey: return "Set up a passkey in Settings to approve from this \(CompanionDeviceName.current)."
        case .macCantUnlock: return "Each approval asks for your passkey. Update Toolroll on your Mac to unlock approvals here."
        }
    }
}

// MARK: - Accept with exception: the result the sheet was opened for

/// The run and receipt an exception sheet shows. The sheet submits for exactly this result or not at all: if the task's
/// current result is another one, the sheet closes (Codex C3).
public struct PinnedResult: Equatable, Sendable {
    public let run: Int
    public let receipt: String

    public init(run: Int, receipt: String) {
        self.run = run
        self.receipt = receipt
    }

    public init(_ review: StepReview) {
        self.init(run: review.run, receipt: review.receipt)
    }

    /// The current result is still this one.
    public func isCurrent(_ review: StepReview?) -> Bool {
        guard let review else { return false }
        return review.run == run && review.receipt == receipt
    }
}

// MARK: - Older-Mac approval note fallback (session-bound)

/// Runs the older-Mac approval-note fallback strictly on the approval's original Mac session.
///
/// Current Macs file `note` atomically inside `task.approve` and report `noteSaved: true` (or `secondApprover: true`
/// with `noteSaved: false`). Older Macs ignore `note` and omit `noteSaved`. When that fallback runs, it binds to the
/// original approval's `source` and `workKeys` and drops immediately if the active Mac switched (including during
/// `refreshAfterAction` or while the fallback steer call is in flight) so notes never cross Macs.
public enum ApprovalNoteFallback {
    public enum Outcome: Equatable, Sendable {
        /// No note was provided, or the Mac already saved it atomically.
        case notNeeded
        /// The approval recorded a second-approver vote while a note was present (note wasn't filed).
        case secondApproverNoteUnsaved
        /// The approval's original Mac is no longer active; fallback and notices were dropped.
        case droppedAfterSwitch
        /// Fallback `task.steer` succeeded on the approval's original Mac while it remained active.
        case savedOnOriginalSession
        /// Fallback `task.steer` failed on the approval's original Mac while it remained active.
        case failedOnOriginalSession(String)
    }

    @MainActor
    public static func run(
        taskId: String,
        note: String?,
        response: TaskApproveResponse,
        source: any CompanionDataSource,
        workKeys: ActionKeyLedger<WorkAction>,
        canRunActions: () -> Bool,
        isOriginCurrent: () -> Bool,
        offlineMessage: String = "Can't reach your Mac.",
        pause: Duration = .seconds(1),
        formatError: (Error) -> String = { $0.localizedDescription }
    ) async -> Outcome {
        guard isOriginCurrent() else { return .droppedAfterSwitch }
        guard let trimmed = FeedbackNote(note ?? "").optionalText else {
            return .notNeeded
        }
        if response.secondApprover == true {
            return .secondApproverNoteUnsaved
        }
        guard response.noteSaved != true else {
            return .notNeeded
        }
        guard isOriginCurrent() else { return .droppedAfterSwitch }
        guard canRunActions() else {
            return .failedOnOriginalSession(offlineMessage)
        }
        do {
            _ = try await ActionRetry.run(WorkAction.steer(task: taskId, run: nil, note: trimmed), keys: workKeys, pause: pause) { key in
                guard isOriginCurrent() else { throw CompanionMacRoutingError.notActive }
                return try await source.steerTask(TaskSteerRequest(task: taskId, run: nil, note: trimmed, idempotencyKey: key))
            }
            guard isOriginCurrent() else { return .droppedAfterSwitch }
            return .savedOnOriginalSession
        } catch CompanionMacRoutingError.notActive {
            return .droppedAfterSwitch
        } catch {
            guard isOriginCurrent() else { return .droppedAfterSwitch }
            return .failedOnOriginalSession(formatError(error))
        }
    }
}
