import Foundation

// MARK: - Approving a release from the iPhone (`release.v1`: `release.card`, `release.approve`)

/// A release waiting for its person, as the Mac's release sheet shows it (`release.card`). Display only: `digest` is the
/// card digest the Mac checks again at the challenge and at `release.approve`, so a card that changed is never approved.
public struct ReleaseCard: Codable, Equatable, Sendable {
    public struct CI: Codable, Equatable, Sendable {
        public let words: String
        /// `passed`, `running`, `failed` or `unread`.
        public let state: String
        public init(words: String, state: String) { self.words = words; self.state = state }
    }

    public struct Commit: Codable, Equatable, Sendable, Hashable {
        public let sha: String
        public let subject: String
        public init(sha: String, subject: String) { self.sha = sha; self.subject = subject }
    }

    public struct Changes: Codable, Equatable, Sendable {
        public let heading: String
        /// Nil when the list couldn't be read (the heading says why).
        public let commits: [Commit]?
        public init(heading: String, commits: [Commit]?) { self.heading = heading; self.commits = commits }
    }

    public struct Approved: Codable, Equatable, Sendable {
        public let by: String
        public let at: String
        public init(by: String, at: String) { self.by = by; self.at = at }
    }

    public let taskId: String
    public let version: String
    public let pr: Int
    public let branch: String
    public let commit: String
    public let ci: CI
    public let changes: Changes
    /// What approving does, shown before the passkey.
    public let consequence: [String]
    public let stopped: String?
    /// Why it can't be approved now (shown, never hidden).
    public let refusal: String?
    public let approved: Approved?
    public let digest: String

    public init(
        taskId: String, version: String, pr: Int, branch: String, commit: String, ci: CI, changes: Changes, consequence: [String],
        stopped: String?, refusal: String?, approved: Approved?, digest: String
    ) {
        self.taskId = taskId; self.version = version; self.pr = pr; self.branch = branch; self.commit = commit; self.ci = ci
        self.changes = changes; self.consequence = consequence; self.stopped = stopped; self.refusal = refusal; self.approved = approved
        self.digest = digest
    }

    public var title: String { "Release \(version)" }
    public var shortCommit: String { String(commit.prefix(7)) }
    /// Approve shows only while the Mac would take a yes.
    public var canApprove: Bool { refusal == nil && approved == nil }
}

/// `release.card`'s answer.
public struct ReleaseCardResponse: Codable, Equatable, Sendable {
    public let card: ReleaseCard
    public init(card: ReleaseCard) { self.card = card }
}

public enum ReleaseApprovalCopy {
    /// What `device.hello` lists when the Mac serves `release.card` and `release.approve`.
    public static let feature = "release.v1"
    /// Said when the Mac is too old to take a release approval from the phone. The Mac itself never approves one.
    public static let updateMac = "Update Toolroll on your Mac to approve releases here"
    public static let loadFailed = "Couldn't load this release. Nothing was approved."
    /// Said after the Mac refused a stale card (the card on screen is the one read again).
    public static let changed = "This release changed while you were reading it."
    public static let action = "Approve release"

    /// What the dock says once the Mac took the yes (a second approver's vote says so instead). A stopped release
    /// doesn't start on its own, so the person is told to start it again on the Mac, as the card says.
    public static func confirmation(_ response: TaskApproveResponse, card: ReleaseCard) -> String {
        if response.secondApprover == true || !response.approved {
            return ApprovalCopy.confirmation(.approved(response, usedPasskey: true))
        }
        if card.stopped != nil { return "Release approved · start it again on your Mac" }
        return "Release approved · the release check starts"
    }
}

/// What a release's page offers now. Every state either approves or says the next thing to do; a read that failed is
/// tried again, and is never taken to mean this phone can't approve.
public enum ReleaseDock: Equatable, Sendable {
    /// The Mac hasn't said what it serves yet, or the card is on its way.
    case loading
    case approve(ReleaseCard)
    /// The Mac can't be reached.
    case paused
    case setUpPasskey
    case tryAgain(String)
    case updateMac
    /// Already approved, or refused for the reason the card shows.
    case settled

    public static func from(card: ReleaseCard?, features: [String]?, offline: Bool, needsPasskey: Bool, failure: String?) -> ReleaseDock {
        if let card, !card.canApprove { return .settled }
        if offline { return .paused }
        guard let features else { return .loading }
        guard features.contains(ReleaseApprovalCopy.feature) else { return .updateMac }
        guard let card else { return failure.map(ReleaseDock.tryAgain) ?? .loading }
        return needsPasskey ? .setUpPasskey : .approve(card)
    }
}

/// How one release approval went.
public enum ReleaseApprovalOutcome: Equatable, Sendable {
    case approved(TaskApproveResponse)
    /// The Mac refused the card as changed; nothing was approved. `card` is the release read again.
    case changed(ReleaseCard)
}

/// The one release driver: a challenge for exactly the card on screen, the passkey (always live: a release never rides
/// the unlocked window), then `release.approve` with the same card digest. A `changed` answer re-reads the card.
public enum ReleaseApprovalRunner {
    @MainActor
    public static func run(
        _ card: ReleaseCard,
        source: any CompanionDataSource,
        idempotencyKey: String = UUID().uuidString.lowercased(),
        confirm: (ApprovalChallengeResponse) async throws -> WebAuthnAssertion
    ) async throws -> ReleaseApprovalOutcome {
        do {
            let challenge = try await source.releaseChallenge(task: card.taskId, cardDigest: card.digest)
            let assertion = try await confirm(challenge)
            let result = try await source.approveRelease(
                task: card.taskId, cardDigest: card.digest, challenge: challenge.challenge, idempotencyKey: idempotencyKey, assertion: assertion
            )
            return .approved(result)
        } catch let rpc as CompanionRPCError where rpc.code == ApprovalCopy.changed {
            return .changed(try await source.releaseCard(task: card.taskId))
        }
    }
}

/// A source without release cards (a test double, an older Mac) says the Mac needs an update.
public extension CompanionDataSource {
    func releaseCard(task: String) async throws -> ReleaseCard {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "\(ReleaseApprovalCopy.updateMac).")
    }
    func releaseChallenge(task: String, cardDigest: String) async throws -> ApprovalChallengeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "\(ReleaseApprovalCopy.updateMac).")
    }
    func approveRelease(task: String, cardDigest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskApproveResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "\(ReleaseApprovalCopy.updateMac).")
    }
}
