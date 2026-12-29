import Foundation

// MARK: - Finishing from the phone: Open pull request, Land, Merge (ADR 0005)
//
// Two steps, never one: the phone first asks the Mac for a live challenge for what the person tapped and shows the terms
// the Mac read with it (`PreparedFinish`); only the person's tap on the confirm button signs exactly that challenge and
// sends exactly its binding (`ApprovalRunner.runPrepared`). If the Mac's state moved on in between, the Mac refuses
// (`changed`) and the phone asks the person to look again. It never fetches a new challenge and acts on it by itself.

/// What the person tapped, before the Mac binds it.
public enum FinishRequest: Hashable, Sendable {
    /// Publish this result as a pull request: Accept and open one (a result waiting on review), or open one for a result
    /// already accepted. Rides `task.accept` with `publish: true`.
    case openPullRequest(task: String, runId: Int, receiptDigest: String)
    /// Land the accepted result on the project's branch, or undo its landing.
    case land(task: String, undo: Bool)
    /// Merge the result's pull request. `anyway`: without waiting for the full check (the console's Merge anyway).
    case ship(task: String, runId: Int, anyway: Bool)

    public var task: String {
        switch self {
        case .openPullRequest(let task, _, _), .land(let task, _), .ship(let task, _, _): return task
        }
    }

    public var verb: PasskeyApprovalVerb {
        switch self {
        case .openPullRequest: return .accept
        case .land: return .land
        case .ship: return .ship
        }
    }

    /// The button on the confirmation sheet ("Land with passkey").
    public var confirmLabel: String {
        switch self {
        case .openPullRequest: return "Open with passkey"
        case .land(_, let undo): return undo ? "Undo with passkey" : "Land with passkey"
        case .ship(_, _, let anyway): return anyway ? "Merge anyway with passkey" : "Merge with passkey"
        }
    }
}

/// A finishing act ready to confirm: the Mac's live challenge, the terms it read with it, and the intent built from its
/// binding (so the idempotency key belongs to exactly what is on screen).
public struct PreparedFinish: Equatable, Sendable {
    public let request: FinishRequest
    public let challenge: ApprovalChallengeResponse
    public let terms: FinishTerms
    public let intent: ApprovalIntent

    /// Checks the Mac's answer matches what was tapped before anything is shown: a live challenge (never the window), the
    /// same verb and task, and a binding this build can act on. Anything else is refused here, never guessed.
    public static func make(_ request: FinishRequest, challenge: ApprovalChallengeResponse, recoveryKey: String? = nil) throws -> PreparedFinish {
        let unreadable = ApprovalLocalRefusal("Your Mac sent something this \(CompanionDeviceName.current) can't read. Update Toolroll on both, or finish on your Mac.")
        guard !challenge.challenge.isEmpty, challenge.freshApproved != true else {
            throw ApprovalLocalRefusal("The review details are missing. Refresh the task and try again.")
        }
        guard let binding = challenge.binding, let terms = challenge.terms, binding.verb == challenge.verb else { throw unreadable }
        let intent: ApprovalIntent
        switch request {
        case .openPullRequest(let task, let runId, let receipt):
            // Where it opens is bound, and the sheet shows exactly that place.
            guard binding.verb == "accept", binding.taskId == task, binding.publish == true, binding.receiptDigest == receipt,
                  binding.runId == nil || binding.runId == runId, terms.kind == "open-pr",
                  let destination = binding.destination, terms.target == destination.target else { throw unreadable }
            intent = .accept(task: task, runId: runId, receiptDigest: receipt, note: nil, publish: true)
        case .land(let task, let undo):
            guard binding.verb == "land", binding.taskId == task, let key = binding.planKey, (binding.undo ?? false) == undo else { throw unreadable }
            if let options = terms.recovery {
                guard !undo, binding.into == nil, let branch = terms.branch, !branch.isEmpty, terms.onto != nil, terms.commit != nil,
                      ["complete", "rollback", "dismiss"].contains(terms.kind), key.hasPrefix(terms.kind + "-"),
                      options[terms.kind] == key, (recoveryKey ?? options["complete"] ?? options["dismiss"]) == key else { throw unreadable }
            } else {
                guard recoveryKey == nil, !key.contains("-"), terms.kind == (undo ? "undo" : "land") else { throw unreadable }
            }
            intent = .land(task: task, key: key, into: binding.into, undo: undo)
        case .ship(let task, let runId, let anyway):
            // The pull request, head, method, repository and base the sheet shows are the ones the passkey signs.
            guard binding.verb == "ship", binding.taskId == task, binding.runId == runId, let pr = binding.prNumber, let head = binding.headSha, let method = binding.method,
                  let base = binding.base, let repo = binding.githubRepo, (binding.anyway ?? false) == anyway, terms.kind == "merge",
                  terms.pr == pr, terms.head == head, terms.method == method, terms.base == base, terms.githubRepo == nil || terms.githubRepo == repo
            else { throw unreadable }
            intent = .ship(task: task, runId: runId, prNumber: pr, headSha: head, method: method, base: base, anyway: anyway)
        }
        return PreparedFinish(request: request, challenge: challenge, terms: terms, intent: intent)
    }

    /// The challenge ran out (with a margin for the passkey sheet): the person looks again before anything is signed.
    public func isExpired(now: Date, margin: TimeInterval = 10) -> Bool {
        guard let at = Self.date(challenge.expiresAt) else { return false }
        return now.addingTimeInterval(margin) >= at
    }

    static func date(_ raw: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: raw) ?? ISO8601DateFormatter().date(from: raw)
    }
}

public extension ApprovalRunner {
    /// An uncertain retry keeps the original challenge and key so the Mac can replay the outcome.
    @MainActor
    static func runPrepared(
        _ prepared: PreparedFinish,
        source: any CompanionDataSource,
        keys: ApprovalKeyLedger,
        alwaysAsk: Bool = false,
        confirm: (ApprovalChallengeResponse) async throws -> WebAuthnAssertion
    ) async throws -> ApprovalResult {
        let intent = prepared.intent
        if let kept = keys.pendingSubmission(for: intent), kept.assertion != nil, !(alwaysAsk && kept.assertion == .session) {
            return try await submit(intent, source: source, key: kept.key, challenge: kept.challenge, assertion: kept.assertion)
        }
        guard !prepared.challenge.challenge.isEmpty, prepared.challenge.freshApproved != true else {
            throw ApprovalLocalRefusal("Review this change again.")
        }
        return try await confirmAndSend(intent, challenge: prepared.challenge, source: source, keys: keys, confirm: confirm)
    }
}

// MARK: - What the task page offers

/// The task page's finishing action, from the Mac's `finish` read: one primary act, or where it stands.
public enum FinishOffer: Equatable, Sendable {
    /// A button that opens the confirmation sheet for `request`.
    case act(label: String, request: FinishRequest, title: String, detail: String?)
    /// Where it stands, with no act here (checks running, merged, landed, waiting for the full check on a viewer's phone).
    case status(title: String, detail: String?)
    case pullRequest(title: String, detail: String?, url: URL?)
    /// The branch moved on, so landing would be refused: send the work back to be rebuilt and checked with it.
    case update(BehindMain)

    /// The offer for a task's `finish`, or nil when the page has nothing to add. `review`: the result waiting on review,
    /// when there is one (Accept and open pull request is offered beside Accept only when no reason is owed, as the
    /// console's Accept form asks for one first).
    public static func from(_ finish: StepFinish?, task: String, review: StepReview?, behind: BehindMain? = nil, phoneMerge: Bool = false) -> FinishOffer? {
        guard let finish else { return nil }
        switch finish.step {
        case "open-pr":
            guard finish.canAct, let run = finish.run, let receipt = finish.receipt else { return nil }
            let accepted = finish.accepted ?? true
            // A reason owed (an exception) or another person needed: Accept handles that first, then Open pull request.
            if !accepted, review?.accept?.owed == "exception" || review?.accept?.needs != nil { return nil }
            return .act(label: accepted ? "Open pull request" : "Accept and open pull request",
                        request: .openPullRequest(task: task, runId: run, receiptDigest: receipt),
                        title: accepted ? "No pull request yet" : "Ready for a pull request", detail: finish.target.map { "Opens on \($0)." })
        case "merge":
            let title = finish.pr.map { "PR #\($0) · \(finish.label ?? "Pull request")" } ?? (finish.label ?? "Pull request")
            if phoneMerge, finish.canMerge == true, let run = finish.run {
                return .act(label: finish.anyway == nil ? "Merge" : "Merge anyway",
                            request: .ship(task: task, runId: run, anyway: finish.anyway != nil), title: title, detail: finish.anyway ?? finish.detail)
            }
            if finish.canMerge == true {
                let why = finish.anyway ?? finish.detail
                let url = finish.url.flatMap(URL.init(string:))
                let safe = url?.scheme == "https" && url?.host == "github.com" && url?.user == nil && url?.password == nil
                return .pullRequest(title: title, detail: why, url: safe ? url : nil)
            }
            return .status(title: title, detail: finish.detail)
        case "recover" where finish.canAct:
            return .act(label: "Review landing", request: .land(task: task, undo: false), title: "Landing interrupted", detail: nil)
        case "land":
            if finish.canAct && (finish.canLand == true || finish.kept != nil) {
                if let behind { return .update(behind) }
                let branch = finish.kept?.branch ?? finish.branch
                return .act(label: branch.map { "Land on \($0)" } ?? "Land it", request: .land(task: task, undo: false),
                            title: "Not on your branch yet", detail: nil)
            }
            if finish.canUndo == true {
                // The page already says where it landed: the dock says only what Undo does.
                return .act(label: "Undo landing", request: .land(task: task, undo: true), title: "",
                            detail: "A new commit reverts exactly what it changed.")
            }
            if let landed = finish.landed { return .status(title: landed, detail: nil) }
            return nil
        default:
            return nil
        }
    }
}
