import Foundation
import struct ToolrollShared.FastApprovals

// MARK: - Gate 2 Passkey Registration & Approval RPC Contracts (ADR 0005)

public struct PasskeyStatus: Codable, Equatable, Sendable {
    public let registered: Bool
    public let count: Int
    public let enrollmentOpen: Bool
    public let rpId: String
    /// The Mac's prompt window in minutes (0: every approval asks).
    public let windowMinutes: Int?
    public private(set) var sessionOpen: Bool?
    /// True when the Mac uses passkeys for login/unlock only (no per-action passkey prompts).
    public private(set) var loginOnly: Bool?
    /// When this iPhone's unlocked window ends (nil: locked).
    public let freshUntil: String?
    /// The account's active passkeys, when the Mac sends them (optional on the wire).
    public let passkeys: [PasskeySummary]?
    /// This iPhone's own approvals setting (Macs from v193), kept on the Mac.
    public let policy: PhoneApprovalPolicy?
    public let fast: FastApprovals?
    public let commands: CommandSettings?

    public init(
        registered: Bool, count: Int, enrollmentOpen: Bool, rpId: String, windowMinutes: Int? = nil,
        sessionOpen: Bool? = nil, loginOnly: Bool? = nil,
        freshUntil: String? = nil, passkeys: [PasskeySummary]? = nil, policy: PhoneApprovalPolicy? = nil, fast: FastApprovals? = nil, commands: CommandSettings? = nil
    ) {
        self.policy = policy
        self.fast = fast
        self.commands = commands
        self.registered = registered
        self.count = count
        self.enrollmentOpen = enrollmentOpen
        self.rpId = rpId
        self.windowMinutes = windowMinutes
        self.sessionOpen = sessionOpen
        self.loginOnly = loginOnly
        self.freshUntil = freshUntil
        self.passkeys = passkeys
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionOpen = try c.decodeIfPresent(Bool.self, forKey: .sessionOpen)
        loginOnly = try c.decodeIfPresent(Bool.self, forKey: .loginOnly)
        registered = try c.decode(Bool.self, forKey: .registered)
        count = try c.decode(Int.self, forKey: .count)
        enrollmentOpen = try c.decode(Bool.self, forKey: .enrollmentOpen)
        rpId = try c.decode(String.self, forKey: .rpId)
        windowMinutes = try c.decodeIfPresent(Int.self, forKey: .windowMinutes)
        freshUntil = try c.decodeIfPresent(String.self, forKey: .freshUntil)
        passkeys = (try? c.decodeIfPresent([PasskeySummary].self, forKey: .passkeys)) ?? nil
        commands = try? c.decode(CommandSettings.self, forKey: .commands)
        fast = try c.decodeIfPresent(FastApprovals.self, forKey: .fast)
        policy = (try? c.decodeIfPresent(PhoneApprovalPolicy.self, forKey: .policy)) ?? nil
    }

    /// This copy with a new unlocked-until time.
    public func with(freshUntil: String?) -> PasskeyStatus {
        PasskeyStatus(
            registered: registered, count: count, enrollmentOpen: enrollmentOpen, rpId: rpId,
            windowMinutes: windowMinutes, sessionOpen: sessionOpen, loginOnly: loginOnly,
            freshUntil: freshUntil, passkeys: passkeys, policy: policy, fast: fast, commands: commands
        )
    }
}

/// How often this iPhone asks for its passkey (kept on the Mac: the phone can't extend it). `minutes` 0: every time.
/// `source` "workspace": a pairing from before per-phone settings, which keeps the Mac's own window until changed.
public struct PhoneApprovalPolicy: Codable, Equatable, Sendable {
    public let minutes: Int
    public let source: String
    public let words: String
    public let choices: [Int]

    public init(minutes: Int, source: String = "phone", words: String? = nil, choices: [Int] = PhoneApprovalPolicy.choices) {
        self.minutes = minutes
        self.source = source
        self.words = words ?? PhoneApprovalPolicy.words(minutes)
        self.choices = choices
    }

    public static let choices = [0, 15, 60, 480]
    /// What a new pairing starts with: ask once, then stay unlocked for an hour.
    public static let defaultMinutes = 60

    public static func words(_ minutes: Int) -> String {
        switch minutes {
        case ...0: return "Ask every time"
        case 60: return "Ask once an hour"
        case 480: return "Ask once every 8 hours"
        default: return "Ask once every \(minutes) minutes"
        }
    }

    /// Whether `to` asks less often than `from` (that takes a live passkey on the phone).
    public static func loosens(from: Int, to: Int) -> Bool { from <= 0 ? to > 0 : to > from }

    /// As the Mac decides it (passkey-gate.ts `loosens`): a longer window, or an older pairing's fixed window (the
    /// workspace's) made renewable, even at the same minutes. Asking every time never loosens.
    public static func loosens(from: PhoneApprovalPolicy, to: Int) -> Bool {
        to > 0 && (from.minutes <= 0 || to > from.minutes || from.source != "phone")
    }

    private enum CodingKeys: String, CodingKey { case minutes, source, words, choices }

    /// `passkey.policy` answers without the choices (and a status may omit the words): both have their defaults.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        minutes = try c.decode(Int.self, forKey: .minutes)
        source = try c.decodeIfPresent(String.self, forKey: .source) ?? "phone"
        words = try c.decodeIfPresent(String.self, forKey: .words) ?? PhoneApprovalPolicy.words(minutes)
        choices = try c.decodeIfPresent([Int].self, forKey: .choices) ?? PhoneApprovalPolicy.choices
    }
}

/// `passkey.policy`: the setting the Mac saved.
public struct PhoneApprovalPolicyResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let policy: PhoneApprovalPolicy
}

/// One active passkey, as the Mac lists it.
public struct PasskeySummary: Codable, Equatable, Sendable {
    public let label: String
    public let createdAt: String?

    public init(label: String, createdAt: String?) {
        self.label = label
        self.createdAt = createdAt
    }
}

public struct PasskeyLockResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let locked: Bool

    public init(ok: Bool, locked: Bool) {
        self.ok = ok
        self.locked = locked
    }
}

public struct PasskeyRP: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
}

public struct PasskeyUser: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let displayName: String
}

public struct PasskeyCredentialDescriptor: Codable, Equatable, Sendable {
    public let id: String
    public let type: String
}

public struct PasskeyRegisterBeginResponse: Codable, Equatable, Sendable {
    public let challenge: String
    public let rp: PasskeyRP
    public let user: PasskeyUser
    public let expiresAt: String
}

public struct PasskeyRegisterFinishResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let credentialId: String
    public let label: String
}

/// The verbs this iPhone asks to confirm. Landing and merging (`land`, `ship`) always take a live passkey: the Mac never
/// lets the unlocked window carry them (ADR 0005).
public enum PasskeyApprovalVerb: String, Codable, Equatable, Sendable {
    case approve
    case accept
    case land
    case ship
    /// Lift one stopped attempt (`task.resume`): always a live passkey.
    case resume
}

public struct ApprovalChallengeResponse: Codable, Equatable, Sendable {
    public let challenge: String
    public let rpId: String
    public let allowCredentials: [PasskeyCredentialDescriptor]
    public let userVerification: String
    /// The verb the Mac bound (a string, so a verb this build doesn't send can't fail the decode).
    public let verb: String
    /// What is being signed, in the Mac's words ("Approve task … plan (7a4e91c0b2f3)"): shown during the ceremony.
    public let wording: String
    public let expiresAt: String
    public let freshApproved: Bool?
    public private(set) var sessionEligible: Bool?
    public var requiringLiveProof: Self {
        var copy = self
        copy.sessionEligible = false
        return copy
    }
    public let freshUntil: String?
    /// Exactly what the challenge binds (the Mac's own derivation): a landing's plan key, a merge's pull request, head and
    /// method. The phone acts on these values, never on what it read earlier.
    public let binding: ChallengeBinding?
    /// What the phone shows before a publish, a landing or a merge, read by the Mac with the binding (display only).
    public let terms: FinishTerms?

    public init(
        challenge: String,
        rpId: String,
        allowCredentials: [PasskeyCredentialDescriptor],
        userVerification: String,
        verb: String,
        wording: String,
        expiresAt: String,
        sessionEligible: Bool? = nil,
        freshApproved: Bool? = nil,
        freshUntil: String? = nil,
        binding: ChallengeBinding? = nil,
        terms: FinishTerms? = nil
    ) {
        self.challenge = challenge
        self.rpId = rpId
        self.allowCredentials = allowCredentials
        self.userVerification = userVerification
        self.verb = verb
        self.wording = wording
        self.expiresAt = expiresAt
        self.sessionEligible = sessionEligible
        self.freshApproved = freshApproved
        self.freshUntil = freshUntil
        self.binding = binding
        self.terms = terms
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        challenge = try c.decode(String.self, forKey: .challenge)
        rpId = try c.decode(String.self, forKey: .rpId)
        allowCredentials = try c.decodeIfPresent([PasskeyCredentialDescriptor].self, forKey: .allowCredentials) ?? []
        userVerification = try c.decodeIfPresent(String.self, forKey: .userVerification) ?? "required"
        verb = try c.decodeIfPresent(String.self, forKey: .verb) ?? ""
        wording = try c.decode(String.self, forKey: .wording)
        expiresAt = try c.decode(String.self, forKey: .expiresAt)
        sessionEligible = try c.decodeIfPresent(Bool.self, forKey: .sessionEligible)
        freshApproved = try c.decodeIfPresent(Bool.self, forKey: .freshApproved)
        freshUntil = try c.decodeIfPresent(String.self, forKey: .freshUntil)
        // Optional extras: a shape this build can't read leaves them out (a finish then refuses locally, never guesses).
        binding = (try? c.decodeIfPresent(ChallengeBinding.self, forKey: .binding)) ?? nil
        terms = (try? c.decodeIfPresent(FinishTerms.self, forKey: .terms)) ?? nil
    }
}

/// `approval.challenge`'s `binding` (webauthn.ts VerbChallengeBinding): every field optional, by verb.
public struct ChallengeBinding: Codable, Equatable, Sendable {
    public let inherit: Bool?
    public private(set) var terms: String?
    public private(set) var target: Int?
    public private(set) var noteHash: String?
    public private(set) var coverage: Int?
    public private(set) var hardMinutes: Int?
    public private(set) var idleMinutes: Int?
    public let verb: String
    public let taskId: String?
    public let runId: Int?
    public let receiptDigest: String?
    public let publish: Bool?
    public let planKey: String?
    public let into: String?
    public let undo: Bool?
    public let prNumber: Int?
    public let headSha: String?
    public let method: String?
    public let anyway: Bool?
    /** Merge: the repository and the base branch the pull request targets on GitHub (read fresh by the Mac). */
    public let githubRepo: String?
    public let base: String?
    /** Open pull request: exactly where it opens. */
    public let destination: PublishDestination?
    /** Approve: the exact plan digest the challenge binds. */
    public let sawDigest: String?
    /** Resume: the stop as the Mac bound it (when it was asked for and when it settled). */
    public let stopRequestedAt: String?
    public let stopSettledAt: String?
    /// Model changes bind the selection and the version of the settings shown on this phone.
    public let project: String?
    public let title: String?
    public let digest: String?
    public let role: String?
    public let provider: String?
    public let model: String?
    public let effort: String?
    public let repairFollowed: [RepairChange]?
    /** Update (`verb: "update"`): exact action, attemptId, escalate flag, versions, and schedule. */
    public let on: Bool?
    public let action: String?
    public let attemptId: String?
    public let escalate: Bool?
    public let from: String?
    public let to: String?
    public let when: String?
    public let at: String?

    public init(
        verb: String, taskId: String? = nil, runId: Int? = nil, receiptDigest: String? = nil, publish: Bool? = nil, planKey: String? = nil,
        into: String? = nil, undo: Bool? = nil, prNumber: Int? = nil, headSha: String? = nil, method: String? = nil, anyway: Bool? = nil,
        githubRepo: String? = nil, base: String? = nil, destination: PublishDestination? = nil, sawDigest: String? = nil,
        stopRequestedAt: String? = nil, stopSettledAt: String? = nil,
        project: String? = nil, title: String? = nil, digest: String? = nil, role: String? = nil, provider: String? = nil, model: String? = nil,
        on: Bool? = nil, action: String? = nil, inherit: Bool? = nil, attemptId: String? = nil, escalate: Bool? = nil,
        from: String? = nil, to: String? = nil, when: String? = nil, at: String? = nil
    ) {
        self.inherit = inherit
        self.project = project
        self.title = title
        self.digest = digest
        self.role = role
        self.provider = provider
        self.model = model
        self.effort = nil
        self.repairFollowed = nil
        self.sawDigest = sawDigest
        self.stopRequestedAt = stopRequestedAt
        self.stopSettledAt = stopSettledAt
        self.on = on
        self.action = action
        self.attemptId = attemptId
        self.escalate = escalate
        self.from = from
        self.to = to
        self.when = when
        self.at = at
        self.verb = verb
        self.taskId = taskId
        self.runId = runId
        self.receiptDigest = receiptDigest
        self.publish = publish
        self.planKey = planKey
        self.into = into
        self.undo = undo
        self.prNumber = prNumber
        self.headSha = headSha
        self.method = method
        self.anyway = anyway
        self.githubRepo = githubRepo
        self.base = base
        self.destination = destination
    }
}

/// Where a published result's pull request opens (webauthn.ts PublishDestination): bound into the Open pull request
/// challenge, so the Mac refuses a publish anywhere else.
public struct PublishDestination: Codable, Equatable, Hashable, Sendable {
    public let githubRepo: String
    public let remote: String
    public let base: String
    public let headPrefix: String
    public let draft: Bool

    public init(githubRepo: String, remote: String, base: String, headPrefix: String, draft: Bool) {
        self.githubRepo = githubRepo
        self.remote = remote
        self.base = base
        self.headPrefix = headPrefix
        self.draft = draft
    }

    /// "owner/repo into main", as the sheet and the console say it.
    public var target: String { "\(githubRepo) into \(base)" }
}

/// What the Mac says a publish, a landing or a merge will do (actions.ts FinishTerms), shown before the passkey.
/// `lines` are the console's own sentences for the act; the other fields are the facts they name.
public struct FinishTerms: Codable, Equatable, Sendable {
    /// `open-pr`, `land`, `undo` or `merge`.
    public let kind: String
    public let title: String
    public let lines: [String]
    /// Open pull request: "owner/repo into main".
    public let target: String?
    /// Land: the destination branch, the one commit it makes (undo: the landing it reverts), the commit it goes on top of,
    /// whether checks passed on these exact files (`passed` / `none`), and whether the folder has the branch checked out.
    public let branch: String?
    public let commit: String?
    public let onto: String?
    /// Land: `passed` or `none`. Merge: the pull request's state in the console's words ("Ready to merge").
    public let checks: String?
    public let checksDetail: String?
    public let handoff: Bool?
    public let remembers: Bool?
    public var recovery: [String: String]?
    /// Merge: the pull request, its link, the head the passkey signs, the method, the base branch, and the full-check
    /// words when it merges without waiting for it.
    public let pr: Int?
    public let url: String?
    public let head: String?
    public let method: String?
    public let base: String?
    public let anyway: String?
    /// Merge: the pull request's repository.
    public let githubRepo: String?

    public init(
        kind: String, title: String, lines: [String], target: String? = nil, branch: String? = nil, commit: String? = nil, onto: String? = nil,
        checks: String? = nil, checksDetail: String? = nil, handoff: Bool? = nil, remembers: Bool? = nil, pr: Int? = nil, url: String? = nil,
        head: String? = nil, method: String? = nil, base: String? = nil, anyway: String? = nil, githubRepo: String? = nil
    ) {
        self.kind = kind
        self.title = title
        self.lines = lines
        self.target = target
        self.branch = branch
        self.commit = commit
        self.onto = onto
        self.checks = checks
        self.checksDetail = checksDetail
        self.handoff = handoff
        self.remembers = remembers
        self.pr = pr
        self.url = url
        self.head = head
        self.method = method
        self.base = base
        self.anyway = anyway
        self.githubRepo = githubRepo
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(String.self, forKey: .kind)
        title = try c.decode(String.self, forKey: .title)
        lines = (try? c.decodeIfPresent([String].self, forKey: .lines)) ?? []
        target = try? c.decodeIfPresent(String.self, forKey: .target)
        branch = try? c.decodeIfPresent(String.self, forKey: .branch)
        commit = try? c.decodeIfPresent(String.self, forKey: .commit)
        onto = try? c.decodeIfPresent(String.self, forKey: .onto)
        checks = try? c.decodeIfPresent(String.self, forKey: .checks)
        checksDetail = try? c.decodeIfPresent(String.self, forKey: .checksDetail)
        handoff = try? c.decodeIfPresent(Bool.self, forKey: .handoff)
        remembers = try? c.decodeIfPresent(Bool.self, forKey: .remembers)
        recovery = try? c.decodeIfPresent([String: String].self, forKey: .recovery)
        pr = try? c.decodeIfPresent(Int.self, forKey: .pr)
        url = try? c.decodeIfPresent(String.self, forKey: .url)
        head = try? c.decodeIfPresent(String.self, forKey: .head)
        method = try? c.decodeIfPresent(String.self, forKey: .method)
        base = try? c.decodeIfPresent(String.self, forKey: .base)
        anyway = try? c.decodeIfPresent(String.self, forKey: .anyway)
        githubRepo = try? c.decodeIfPresent(String.self, forKey: .githubRepo)
    }
}

public struct WebAuthnAssertion: Codable, Equatable, Sendable {
    public static let session = Self(credentialId: "", clientDataJSON: "", authenticatorData: "", signature: "", userHandle: "")
    private enum SessionKey: CodingKey { case useFreshSession }

    public func encode(to encoder: Encoder) throws {
        if self == .session {
            var c = encoder.container(keyedBy: SessionKey.self)
            try c.encode(true, forKey: .useFreshSession)
            return
        }
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(credentialId, forKey: .credentialId)
        try c.encode(clientDataJSON, forKey: .clientDataJSON)
        try c.encode(authenticatorData, forKey: .authenticatorData)
        try c.encode(signature, forKey: .signature)
        try c.encode(userHandle, forKey: .userHandle)
    }

    public let credentialId: String
    public let clientDataJSON: String
    public let authenticatorData: String
    public let signature: String
    public let userHandle: String

    public init(
        credentialId: String,
        clientDataJSON: String,
        authenticatorData: String,
        signature: String,
        userHandle: String
    ) {
        self.credentialId = credentialId
        self.clientDataJSON = clientDataJSON
        self.authenticatorData = authenticatorData
        self.signature = signature
        self.userHandle = userHandle
    }
}

/// A stored refusal the Mac replays inside a success envelope (`{ok:false, code, message}`) is thrown as the RPC error it
/// was, never decoded as a success (and never fails as a confusing decode error).
private struct ReplayedRefusal: Decodable {
    let ok: Bool?
    let code: String?
    let message: String?

    static func check(_ decoder: Decoder) throws {
        let probe = try ReplayedRefusal(from: decoder)
        if probe.ok == false {
            throw CompanionRPCError(code: probe.code ?? "refused", message: probe.message ?? "Your Mac refused that.")
        }
    }
}

public struct TaskApproveResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let approved: Bool
    public let secondApprover: Bool?
    public let have: Int?
    public let need: Int?
    public let task: String?
    public let digest: String?
    public let freshUntil: String?
    public let noteSaved: Bool?

    public init(
        ok: Bool, approved: Bool, secondApprover: Bool? = nil, have: Int? = nil, need: Int? = nil, task: String? = nil,
        digest: String? = nil, freshUntil: String? = nil, noteSaved: Bool? = nil
    ) {
        self.ok = ok
        self.approved = approved
        self.secondApprover = secondApprover
        self.have = have
        self.need = need
        self.task = task
        self.digest = digest
        self.freshUntil = freshUntil
        self.noteSaved = noteSaved
    }

    public init(from decoder: Decoder) throws {
        try ReplayedRefusal.check(decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decode(Bool.self, forKey: .ok)
        approved = try c.decode(Bool.self, forKey: .approved)
        secondApprover = try c.decodeIfPresent(Bool.self, forKey: .secondApprover)
        have = try c.decodeIfPresent(Int.self, forKey: .have)
        need = try c.decodeIfPresent(Int.self, forKey: .need)
        task = try c.decodeIfPresent(String.self, forKey: .task)
        digest = try c.decodeIfPresent(String.self, forKey: .digest)
        freshUntil = try c.decodeIfPresent(String.self, forKey: .freshUntil)
        noteSaved = try c.decodeIfPresent(Bool.self, forKey: .noteSaved)
    }
}

public struct TaskAcceptResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let accepted: Bool
    public let published: Bool
    public let prUrl: String?
    public let prNumber: Int?
    public let freshUntil: String?

    public init(ok: Bool, accepted: Bool, published: Bool, prUrl: String? = nil, prNumber: Int? = nil, freshUntil: String? = nil) {
        self.ok = ok
        self.accepted = accepted
        self.published = published
        self.prUrl = prUrl
        self.prNumber = prNumber
        self.freshUntil = freshUntil
    }

    public init(from decoder: Decoder) throws {
        try ReplayedRefusal.check(decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decode(Bool.self, forKey: .ok)
        accepted = try c.decode(Bool.self, forKey: .accepted)
        published = try c.decodeIfPresent(Bool.self, forKey: .published) ?? false
        prUrl = try c.decodeIfPresent(String.self, forKey: .prUrl)
        prNumber = try c.decodeIfPresent(Int.self, forKey: .prNumber)
        freshUntil = try c.decodeIfPresent(String.self, forKey: .freshUntil)
    }
}

/// `passkey.unlock`: `{ok, unlocked, minutes, windowMinutes, freshUntil}` — `minutes` is the length the Mac granted
/// (clamped to its window). Optional fields so a shape change fails soft.
public struct ApprovalsUnlockResponse: Codable, Equatable, Sendable {
    public let ok: Bool?
    public let unlocked: Bool?
    public let minutes: Int?
    public let windowMinutes: Int?
    public let freshUntil: String?

    public init(ok: Bool?, unlocked: Bool?, minutes: Int?, windowMinutes: Int?, freshUntil: String?) {
        self.ok = ok
        self.unlocked = unlocked
        self.minutes = minutes
        self.windowMinutes = windowMinutes
        self.freshUntil = freshUntil
    }

    public init(from decoder: Decoder) throws {
        try ReplayedRefusal.check(decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok)
        unlocked = try c.decodeIfPresent(Bool.self, forKey: .unlocked)
        minutes = try c.decodeIfPresent(Int.self, forKey: .minutes)
        windowMinutes = try c.decodeIfPresent(Int.self, forKey: .windowMinutes)
        freshUntil = try c.decodeIfPresent(String.self, forKey: .freshUntil)
    }
}

/// `task.land`: `{ok, landed, replayed, branch, commit, mode, handoffCommand, freshUntil}`. `mode` `handoff`: the project
/// folder has the branch checked out, so the Mac made and kept the commit and the person brings it in there.
public struct TaskLandResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let landed: Bool
    public let replayed: Bool?
    public let branch: String?
    public let commit: String?
    public let mode: String?
    public let handoffCommand: String?

    public init(ok: Bool, landed: Bool, replayed: Bool? = nil, branch: String? = nil, commit: String? = nil, mode: String? = nil, handoffCommand: String? = nil) {
        self.ok = ok
        self.landed = landed
        self.replayed = replayed
        self.branch = branch
        self.commit = commit
        self.mode = mode
        self.handoffCommand = handoffCommand
    }

    public init(from decoder: Decoder) throws {
        try ReplayedRefusal.check(decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decode(Bool.self, forKey: .ok)
        landed = try c.decodeIfPresent(Bool.self, forKey: .landed) ?? false
        replayed = try c.decodeIfPresent(Bool.self, forKey: .replayed)
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        commit = try c.decodeIfPresent(String.self, forKey: .commit)
        mode = try c.decodeIfPresent(String.self, forKey: .mode)
        handoffCommand = try c.decodeIfPresent(String.self, forKey: .handoffCommand)
    }
}

/// `task.ship`: `{ok, shipped, commit, freshUntil}` (`commit`: the merge commit, when GitHub reported one).
/// `task.resume`: the stop lifted. `waiting`: what still keeps the next attempt from starting, if anything (the Mac's
/// dispatch condition, e.g. an approval to sign again or a worker offline).
public struct TaskResumeResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let resumed: Bool
    public let task: String?
    public let runId: Int?
    public let waiting: String?
    /// Set on this phone: whether a live passkey confirmed it (false: inside the approvals window).
    public let usedPasskey: Bool

    public init(ok: Bool, resumed: Bool, task: String? = nil, runId: Int? = nil, waiting: String? = nil, usedPasskey: Bool = true) {
        self.ok = ok
        self.resumed = resumed
        self.task = task
        self.runId = runId
        self.waiting = waiting
        self.usedPasskey = usedPasskey
    }

    public init(from decoder: Decoder) throws {
        try ReplayedRefusal.check(decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decode(Bool.self, forKey: .ok)
        resumed = try c.decodeIfPresent(Bool.self, forKey: .resumed) ?? false
        task = try c.decodeIfPresent(String.self, forKey: .task)
        runId = try c.decodeIfPresent(Int.self, forKey: .runId)
        waiting = try c.decodeIfPresent(String.self, forKey: .waiting)
        usedPasskey = true
    }

    private enum CodingKeys: String, CodingKey { case ok, resumed, task, runId, waiting }
}

public struct TaskShipResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let shipped: Bool
    public let commit: String?

    public init(ok: Bool, shipped: Bool, commit: String? = nil) {
        self.ok = ok
        self.shipped = shipped
        self.commit = commit
    }

    public init(from decoder: Decoder) throws {
        try ReplayedRefusal.check(decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decode(Bool.self, forKey: .ok)
        shipped = try c.decodeIfPresent(Bool.self, forKey: .shipped) ?? false
        commit = try c.decodeIfPresent(String.self, forKey: .commit)
    }
}

public extension PasskeyLockResponse {
    /// The Mac says approvals are locked now: the only answer that settles an owed lock.
    var confirmsLocked: Bool { ok && locked }
}

public struct CommandSettings: Codable, Equatable, Sendable {
    public struct Project: Codable, Equatable, Sendable, Identifiable {
        public let id, name: String
        public let on: Bool

        public init(id: String, name: String, on: Bool) {
            self.id = id
            self.name = name
            self.on = on
        }
    }

    public let on: Bool
    public let projects: [Project]
    public let canEnable: Bool?
    public let notice: String?

    public init(on: Bool, projects: [Project], canEnable: Bool? = nil, notice: String? = nil) {
        self.canEnable = canEnable
        self.notice = notice
        self.on = on
        self.projects = projects
    }
}

public struct CommandChange: Encodable, Sendable {
    let action = "commands"
    public let project: String
    public let on, inherit: Bool
    var verb, challenge: String?
    var assertion: WebAuthnAssertion?

    public init(project: String, on: Bool, inherit: Bool) {
        self.project = project
        self.on = on
        self.inherit = inherit
    }

    var challengeRequest: Self {
        var request = self
        request.verb = "policy"
        return request
    }

    func saveRequest(challenge: String?, assertion: WebAuthnAssertion?) -> Self {
        var request = self
        request.challenge = challenge
        request.assertion = assertion
        return request
    }

    public func wording(_ title: String) -> String {
        title + (inherit ? ": use the default and show" : ": show") + " commands and output for new runs"
    }

    public func matches(_ response: ApprovalChallengeResponse, title: String) -> Bool {
        guard on, response.wording == wording(title), !response.challenge.isEmpty, response.userVerification == "required", response.freshApproved != true,
              response.verb == "policy", let binding = response.binding else { return false }
        return binding.verb == "policy" && binding.action == action && binding.on == on && binding.inherit == inherit
            && binding.project == project && binding.title == title
    }
}
