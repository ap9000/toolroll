import Foundation

public enum WhatsNewAvailability: Sendable {
    case connecting, available, unsupported

    public init(features: [String]?) {
        guard let features else { self = .connecting; return }
        self = features.contains("whats-new.v1") ? .available : .unsupported
    }
}

// MARK: - Toolroll's own updates on iPhone (`update.v1`: `update.{status,start,cancel,rollback}.v1`)

/// Feature flag, live room name, and RPC method names matching `src/companion/daemon.ts` and `src/companion/update.ts`.
public enum UpdateFeature {
    /// Listed in `device.hello` for standing instance operators only.
    public static let flag = "update.v1"
    /// Operator-only `workspace.events` room emitting `change` with the checked `UpdateStatus` inline.
    public static let room = "update"
    public static let statusMethod = "update.status.v1"
    public static let startMethod = "update.start.v1"
    public static let cancelMethod = "update.cancel.v1"
    public static let rollbackMethod = "update.rollback.v1"
}

/// Canonical Section A update states (`UPDATE_STATE_VALUES` in `src/contracts/engine-api.ts`).
public enum UpdateState: String, Codable, Equatable, Sendable, CaseIterable {
    case idle
    case available
    case scheduled
    case downloading
    case waitingForIdle = "waiting-for-idle"
    case restarting
    case done
    case failed
    case rolledBack = "rolled-back"
    case needsAttention = "needs-attention"
    case cancelled
}

public enum UpdateKind: String, Codable, Equatable, Sendable {
    case update
    case rollback
}

public enum UpdateWhen: String, Codable, Equatable, Sendable {
    case now
    case whenIdle = "when-idle"
    case at
}

public enum UpdateStepStatus: String, Codable, Equatable, Sendable {
    case done
    case current
    case pending
}

public struct UpdateStep: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let step: String
    public let label: String
    public let status: UpdateStepStatus
    public var id: String { step }

    public init(step: String, label: String, status: UpdateStepStatus) {
        self.step = step
        self.label = label
        self.status = status
    }
}

/// Mirrors `updateStatusSchema` (`src/contracts/engine-api.ts`) and `GET /engine/update`.
public struct UpdateStatus: Codable, Equatable, Hashable, Sendable {
    public let version: Int
    public let state: UpdateState
    public let id: String?
    public let kind: UpdateKind?
    public let from: String
    public let to: String?
    public let security: Bool
    public let when: UpdateWhen?
    public let at: String?
    public let expectedRestartSeconds: Int
    public let carryingOver: Int
    public let waitingOn: [String]
    public let steps: [UpdateStep]
    public let error: String?
    public let keptAside: String?
    public let notesUrl: String?
    public let rollbackTo: String?
    /// Exact completed update journal id that rollback restores from (bound into rollback passkey challenges).
    public let rollbackAttemptId: String?
    public let cancellable: Bool
    public let canEscalateNow: Bool
    public let primary: String
    public let secondary: String
    public let next: String?
    public let running: Bool
    public let updatedAt: String?

    public init(
        version: Int = 1,
        state: UpdateState,
        id: String? = nil,
        kind: UpdateKind? = nil,
        from: String,
        to: String? = nil,
        security: Bool = false,
        when: UpdateWhen? = nil,
        at: String? = nil,
        expectedRestartSeconds: Int = 45,
        carryingOver: Int = 0,
        waitingOn: [String] = [],
        steps: [UpdateStep] = [],
        error: String? = nil,
        keptAside: String? = nil,
        notesUrl: String? = nil,
        rollbackTo: String? = nil,
        rollbackAttemptId: String? = nil,
        cancellable: Bool = false,
        canEscalateNow: Bool = false,
        primary: String,
        secondary: String = "",
        next: String? = nil,
        running: Bool = false,
        updatedAt: String? = nil
    ) {
        self.version = version
        self.state = state
        self.id = id
        self.kind = kind
        self.from = from
        self.to = to
        self.security = security
        self.when = when
        self.at = at
        self.expectedRestartSeconds = expectedRestartSeconds
        self.carryingOver = carryingOver
        self.waitingOn = waitingOn
        self.steps = steps
        self.error = error
        self.keptAside = keptAside
        self.notesUrl = notesUrl
        self.rollbackTo = rollbackTo
        self.rollbackAttemptId = rollbackAttemptId
        self.cancellable = cancellable
        self.canEscalateNow = canEscalateNow
        self.primary = primary
        self.secondary = secondary
        self.next = next
        self.running = running
        self.updatedAt = updatedAt
    }
}

/// Mirrors `updateActedSchema` (`src/contracts/engine-api.ts`).
public struct UpdateActedResponse: Codable, Equatable, Sendable {
    public let version: Int
    public let ok: Bool
    public let error: String?
    public let message: String
    public let status: UpdateStatus

    public init(version: Int = 1, ok: Bool, error: String? = nil, message: String, status: UpdateStatus) {
        self.version = version
        self.ok = ok
        self.error = error
        self.message = message
        self.status = status
    }
}

/// The three passkey-confirmed update actions on iPhone (`webauthn.ts UpdatePasskeyAction`).
public enum UpdateActionKind: String, Codable, Equatable, Sendable {
    case start
    case cancel
    case rollback
}

// MARK: - Restart continuity (pure)

/// Replaces the alarming "Offline / Last updated" state during a known Toolroll update restart,
/// bounded by `max(3 * expectedRestartSeconds, 180s)` so a genuinely dead Mac still reads Offline afterwards.
public enum RestartContinuity {
    public static let minimumWindowSeconds: TimeInterval = 180
    public static let pendingRecencySeconds: TimeInterval = 6 * 60 * 60

    public struct KnownRestart: Equatable, Sendable {
        public let startedAt: Date
        public let endsAt: Date
        public let showsCount: Bool

        public init(startedAt: Date, endsAt: Date, showsCount: Bool) {
            self.startedAt = startedAt
            self.endsAt = endsAt
            self.showsCount = showsCount
        }
    }

    public static func windowSeconds(expectedRestartSeconds: Int) -> TimeInterval {
        max(TimeInterval(max(0, expectedRestartSeconds) * 3), minimumWindowSeconds)
    }

    public static func knownRestart(
        status: UpdateStatus?,
        seenAt: Date?,
        unreachableSince: Date?,
        now: Date = Date()
    ) -> KnownRestart? {
        guard let status, let seenAt else { return nil }
        let window = windowSeconds(expectedRestartSeconds: status.expectedRestartSeconds)
        switch status.state {
        case .restarting:
            let elapsed = now.timeIntervalSince(seenAt)
            guard elapsed >= 0 && elapsed < window else { return nil }
            return KnownRestart(startedAt: seenAt, endsAt: seenAt.addingTimeInterval(window), showsCount: true)

        case .scheduled:
            switch status.when {
            case .at:
                guard let rawAt = status.at, let scheduledAt = parseISO8601(rawAt), scheduledAt <= now else {
                    return nil
                }
                let start = max(scheduledAt, seenAt)
                let elapsed = now.timeIntervalSince(start)
                guard elapsed >= 0 && elapsed < window else { return nil }
                return KnownRestart(startedAt: start, endsAt: start.addingTimeInterval(window), showsCount: false)

            case .now, .whenIdle:
                return pendingRestart(seenAt: seenAt, unreachableSince: unreachableSince, window: window, now: now)

            case nil:
                return nil
            }

        case .downloading, .waitingForIdle:
            return pendingRestart(seenAt: seenAt, unreachableSince: unreachableSince, window: window, now: now)

        case .idle, .available, .done, .failed, .rolledBack, .needsAttention, .cancelled:
            return nil
        }
    }

    private static func pendingRestart(
        seenAt: Date,
        unreachableSince: Date?,
        window: TimeInterval,
        now: Date
    ) -> KnownRestart? {
        guard let unreachableSince else { return nil }
        let seenAge = now.timeIntervalSince(seenAt)
        guard seenAge >= 0 && seenAge <= pendingRecencySeconds else { return nil }
        let elapsed = now.timeIntervalSince(unreachableSince)
        guard elapsed >= 0 && elapsed < window else { return nil }
        return KnownRestart(startedAt: unreachableSince, endsAt: unreachableSince.addingTimeInterval(window), showsCount: true)
    }

    private static func parseISO8601(_ raw: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: raw) ?? ISO8601DateFormatter().date(from: raw)
    }

    public static func isWithinRestartWindow(
        status: UpdateStatus?,
        seenAt: Date?,
        unreachableSince: Date? = nil,
        now: Date = Date()
    ) -> Bool {
        knownRestart(status: status, seenAt: seenAt, unreachableSince: unreachableSince, now: now) != nil
    }

    public static func bannerLine(status: UpdateStatus, macName: String, showsCount: Bool = true) -> String {
        let target = status.to ?? status.from
        let trimmed = macName.trimmingCharacters(in: .whitespacesAndNewlines)
        let host = trimmed.isEmpty ? "your Mac" : trimmed
        if showsCount, status.carryingOver > 0 {
            let noun = status.carryingOver == 1 ? "agent" : "agents"
            return "Restarting \(host) to \(target) — \(status.carryingOver) \(noun) will continue"
        }
        return "Restarting \(host) to \(target)"
    }

    public static func surfaceLine(
        status: UpdateStatus,
        macName: String,
        showTitles: Bool,
        showsCount: Bool = true
    ) -> String {
        let host = showTitles
            ? (CompanionSecretRedactor.displayLine(macName, limit: CompanionGlance.maxLabel) ?? "your Mac")
            : "your Mac"
        return bannerLine(status: status, macName: host, showsCount: showsCount)
    }

    public static func secondaryLine(status: UpdateStatus) -> String {
        status.state == .restarting && !status.secondary.isEmpty
            ? status.secondary
            : "Expected restart: ~\(status.expectedRestartSeconds)s. Reconnecting automatically."
    }
}

// MARK: - Update sheet presentation model (pure)

public struct UpdateSheetModel: Equatable, Sendable {
    public enum Emphasis: Equatable, Sendable {
        case neutral
        /// Used ONLY for security releases and `needs-attention`.
        case needsYou
        case live
        case done
        case failed
    }

    public enum Action: Equatable, Sendable, Identifiable {
        case updateNow(escalate: Bool)
        case updateWhenIdle
        case cancel
        case rollback(version: String)

        public var id: String {
            switch self {
            case .updateNow(let escalate): return escalate ? "escalate" : "now"
            case .updateWhenIdle: return "when-idle"
            case .cancel: return "cancel"
            case .rollback(let version): return "rollback:\(version)"
            }
        }

        public var title: String {
            switch self {
            case .updateNow: return "Update now"
            case .updateWhenIdle: return "Update when idle"
            case .cancel: return "Cancel update"
            case .rollback(let version): return "Roll back to \(version)"
            }
        }

        public var isPrimary: Bool {
            if case .updateNow = self { return true }
            return false
        }
    }

    public let status: UpdateStatus
    public let emphasis: Emphasis
    public let primaryLine: String
    public let secondaryLine: String
    public let restartingBannerLine: String?
    public let versionTransition: String?
    public let notesURL: URL?
    public let showsSteps: Bool
    public let actions: [Action]

    public var notesAreInstalled: Bool {
        status.state == .done || status.state == .idle || status.to == status.from
    }

    public var usesNeedsYouTone: Bool { emphasis == .needsYou }

    /// The exact attempt id this action binds in `approval.challenge` and `update.{start,cancel,rollback}.v1`.
    public func boundAttemptId(for action: Action) -> String? {
        switch action {
        case .rollback:
            return status.rollbackAttemptId
        case .updateNow, .updateWhenIdle, .cancel:
            return status.id
        }
    }

    public init(status: UpdateStatus, macName: String) {
        self.status = status
        self.primaryLine = status.primary
        self.secondaryLine = status.secondary
        self.restartingBannerLine = status.state == .restarting
            ? RestartContinuity.bannerLine(status: status, macName: macName)
            : nil

        if let to = status.to, !to.isEmpty, to != status.from {
            self.versionTransition = "\(status.from) → \(to)"
        } else {
            self.versionTransition = nil
        }

        if let raw = status.notesUrl, let url = URL(string: raw), url.scheme == "https" {
            self.notesURL = url
        } else {
            self.notesURL = nil
        }

        switch status.state {
        case .available where status.security:
            self.emphasis = .needsYou
        case .needsAttention:
            self.emphasis = .needsYou
        case .downloading, .waitingForIdle, .restarting, .scheduled:
            self.emphasis = .live
        case .done:
            self.emphasis = .done
        case .failed, .rolledBack:
            self.emphasis = .failed
        case .idle, .available, .cancelled:
            self.emphasis = .neutral
        }

        self.showsSteps = status.state == .downloading || status.state == .waitingForIdle || status.state == .restarting

        var acts: [Action] = []
        switch status.state {
        case .available, .failed, .rolledBack, .cancelled:
            if status.to != nil {
                acts.append(.updateNow(escalate: false))
                acts.append(.updateWhenIdle)
            }
            if let prev = status.rollbackTo, !prev.isEmpty, !status.running {
                acts.append(.rollback(version: prev))
            }
        case .scheduled, .waitingForIdle:
            if status.canEscalateNow {
                acts.append(.updateNow(escalate: true))
            }
            if status.cancellable {
                acts.append(.cancel)
            }
        case .downloading:
            if status.cancellable {
                acts.append(.cancel)
            }
        case .restarting:
            break
        case .done, .idle, .needsAttention:
            if let prev = status.rollbackTo, !prev.isEmpty, !status.running {
                acts.append(.rollback(version: prev))
            }
        }
        self.actions = acts
    }
}

// MARK: - Mac-scoped update routing (pure)

public enum CompanionUpdateRoute {
    public enum Decision: Equatable, Sendable {
        case open(mac: String)
        case switchAndOpen(mac: String)
        case ignore
    }

    public static func resolve(
        route: CompanionSystemRoute,
        activeMac: String?,
        pairedMacs: Set<String>,
        canSwitch: Bool
    ) -> Decision {
        switch route {
        case .macUpdates(let mac):
            guard canSwitch, pairedMacs.contains(mac) else { return .ignore }
            return activeMac == mac ? .open(mac: mac) : .switchAndOpen(mac: mac)
        case .updates:
            guard canSwitch, pairedMacs.count == 1, let activeMac, pairedMacs.contains(activeMac) else {
                return .ignore
            }
            return .open(mac: activeMac)
        default:
            return .ignore
        }
    }
}

// MARK: - Default CompanionDataSource implementation (unsupported on older Macs / test doubles)

public extension CompanionDataSource {
    func updateStatus() async throws -> UpdateStatus {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to manage updates from this iPhone.")
    }

    func updateChallenge(
        action: UpdateActionKind,
        attemptId: String?,
        from: String?,
        to: String?,
        when: UpdateWhen?,
        at: String?,
        escalate: Bool?
    ) async throws -> ApprovalChallengeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to manage updates from this iPhone.")
    }

    func startUpdate(
        when: UpdateWhen,
        at: String?,
        version: String?,
        escalate: Bool,
        attemptId: String?,
        challenge: String,
        assertion: WebAuthnAssertion
    ) async throws -> UpdateActedResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to manage updates from this iPhone.")
    }

    func cancelUpdate(
        to: String?,
        attemptId: String?,
        challenge: String,
        assertion: WebAuthnAssertion
    ) async throws -> UpdateActedResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to manage updates from this iPhone.")
    }

    func rollbackUpdate(
        to: String?,
        attemptId: String?,
        challenge: String,
        assertion: WebAuthnAssertion
    ) async throws -> UpdateActedResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to manage updates from this iPhone.")
    }
}
