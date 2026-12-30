import Foundation

// One session per paired Mac, and a fence that says which one is on screen now. Every async operation takes a ticket
// when it starts and uses that session to the end; after every suspension it asks whether its ticket is still current
// before touching anything shown on screen. A completion whose session was left or retired never touches another Mac's
// state: it either finishes on its own Mac's session (a lock, a retry kept in its own ledger) or is dropped.

/// Which scope (a Mac, a chat book) is current, and since when. Entering a scope again starts a new generation, so a
/// ticket taken before a switch away and back is still stale.
public struct CompanionSessionFence: Equatable, Sendable {
    public struct Ticket: Equatable, Hashable, Sendable {
        public let scope: String
        public let generation: UInt64
    }

    public private(set) var scope: String?
    public private(set) var generation: UInt64 = 0

    public init() {}

    /// `scope` becomes current (a new generation, even for the same scope).
    public mutating func enter(_ scope: String) {
        self.scope = scope
        generation &+= 1
    }

    /// Nothing is current any more (left, removed, forgotten).
    public mutating func retire() {
        scope = nil
        generation &+= 1
    }

    /// A ticket for what's current now, or nil when nothing is.
    public func ticket() -> Ticket? {
        scope.map { Ticket(scope: $0, generation: generation) }
    }

    /// Whether `ticket` was taken in the current generation of the current scope.
    public func admits(_ ticket: Ticket?) -> Bool {
        guard let ticket, let scope else { return false }
        return ticket.scope == scope && ticket.generation == generation
    }
}

/// One paired Mac's session on this iPhone: a client pinned to that Mac (it refuses any other Mac's record and never
/// pairs), the data sources over it, its approval keys, and whether a lock of its approvals window is owed.
@MainActor
public final class MacSession {
    public let id: String
    public let pin: CompanionMacPin
    /// The pairing's data scope (`machineId\0deviceId`): its snapshot, chat book and Canvas images.
    public let scope: String
    public let client: CompanionRelayClient
    public let source: LiveCompanionSource
    public let canvas: LiveCanvasSource
    /// This Mac's approval keys: a retry kept here is only ever re-sent to this Mac.
    public let approvals: ApprovalKeyLedger
    /// This Mac's keys for task controls and card acts (answer, unhold, retry, steer, stop, card confirm): a request
    /// kept for a retry here is only ever re-sent to this Mac.
    public let workKeys = ActionKeyLedger<WorkAction>()
    public let submissions = SignedSubmissions()
    /// This Mac's approvals window may be open: the lock is sent over this session at the next chance. A new session
    /// starts owing one: this process can't know whether the last one left a window open (killed or crashed before its
    /// leave-time lock), so its first contact with the Mac closes it. An unlock asks after that lock, never before.
    public var lockOwed = true {
        didSet { if lockOwed { lockGeneration &+= 1 } }
    }
    /// Bumped each time a lock becomes owed: a payment settles only the obligation it was started for, so one owed
    /// again while a lock is on its way (the person left again) is sent again.
    private(set) var lockGeneration = 0
    /// The lock being sent now, so a second payer waits for it instead of sending another (or racing an unlock).
    var lockPayment: Task<Void, Never>?
    /// Removed from this iPhone: nothing may use it any more.
    public internal(set) var retired = false
    /// A background read of this Mac (All Macs, widgets) while it isn't the one on screen.
    public var glance: Task<Void, Never>?

    public init(mac: PairedMac, client: CompanionRelayClient, approvals: ApprovalKeyLedger = ApprovalKeyLedger()) {
        precondition(client.pin == CompanionMacPin(record: mac.record), "a session's client is pinned to its own Mac")
        id = mac.id
        pin = CompanionMacPin(record: mac.record)
        scope = mac.scope
        self.client = client
        source = LiveCompanionSource(client: client)
        canvas = LiveCanvasSource(client: client)
        self.approvals = approvals
    }
}

/// Every Mac's session and which one is on screen.
@MainActor
public final class MacSessions {
    public typealias Ticket = CompanionSessionFence.Ticket

    private var sessions: [String: MacSession] = [:]
    public private(set) var fence = CompanionSessionFence()
    private let makeClient: (CompanionMacPin) -> CompanionRelayClient
    private let onCreate: (MacSession) -> Void

    /// `makeClient` builds a client pinned to the given Mac; `onCreate` runs once per new session (session-end handler).
    public init(makeClient: @escaping (CompanionMacPin) -> CompanionRelayClient, onCreate: @escaping (MacSession) -> Void = { _ in }) {
        self.makeClient = makeClient
        self.onCreate = onCreate
    }

    /// The session on screen.
    public var active: MacSession? { fence.scope.flatMap { sessions[$0] } }
    public var all: [MacSession] { Array(sessions.values) }
    public func existing(_ id: String) -> MacSession? { sessions[id] }

    /// This Mac's session, made once (and made again, the old one retired, if the slot's identity ever changed).
    public func session(for mac: PairedMac) -> MacSession {
        if let existing = sessions[mac.id], existing.pin == CompanionMacPin(record: mac.record) { return existing }
        if let stale = sessions[mac.id] { stale.retired = true; stale.glance?.cancel() }
        let session = MacSession(mac: mac, client: makeClient(CompanionMacPin(record: mac.record)))
        sessions[mac.id] = session
        onCreate(session)
        return session
    }

    /// Puts this Mac on screen: a new generation, so every ticket taken before is stale.
    @discardableResult
    public func activate(_ mac: PairedMac) -> MacSession {
        let session = session(for: mac)
        fence.enter(mac.id)
        return session
    }

    /// No Mac on screen (the last one was removed).
    public func deactivate() { fence.retire() }

    /// Removes one Mac's session for good. If it was on screen, nothing is on screen until another is activated.
    @discardableResult
    public func retire(_ id: String) -> MacSession? {
        guard let session = sessions.removeValue(forKey: id) else { return nil }
        session.retired = true
        session.glance?.cancel()
        session.glance = nil
        if fence.scope == id { fence.retire() }
        return session
    }

    /// A ticket for the Mac on screen now.
    public func ticket() -> Ticket? { fence.ticket() }

    /// The session `ticket` was taken for, while it is still the one on screen in the same generation; else nil.
    public func current(_ ticket: Ticket?) -> MacSession? {
        guard fence.admits(ticket), let session = active, !session.retired else { return nil }
        return session
    }

    /// Revalidates that an already-connected `session` and its verified `live` connect result may still be promoted and
    /// adopted on screen right now (called immediately *after* the final suspension on `liveSession`).
    public func canPromote(
        ticket: Ticket?,
        session: MacSession,
        live: CompanionConnectResult,
        expectedRecord: PairedWorkspaceRecord,
        currentRecord: PairedWorkspaceRecord?,
        storedRecord: PairedWorkspaceRecord?,
        startedEpoch: Int,
        currentEpoch: Int,
        startedConnectEpoch: Int,
        currentConnectEpoch: Int
    ) -> Bool {
        guard current(ticket) === session,
              startedEpoch == currentEpoch,
              startedConnectEpoch == currentConnectEpoch,
              let currentRecord,
              currentRecord == expectedRecord,
              storedRecord == currentRecord,
              CompanionMacPin(record: live.record) == session.pin
        else { return false }
        return true
    }

    /// Sends `session`'s owed lock over that session (never another's). `send` answers whether the Mac confirmed the
    /// lock (`PasskeyLockResponse.confirmsLocked`). The debt clears only on that confirmation, and only for the obligation
    /// the lock was sent for: any error (a refusal such as too_many_streams, a closed connection, an unknown outcome)
    /// or an answer that isn't ok+locked keeps it owed for the next chance. Returns true when nothing is owed now.
    @discardableResult
    public func payOwedLock(_ session: MacSession, send: @escaping (MacSession) async throws -> Bool) async -> Bool {
        // Bounded: each round either waits for the lock already on its way or sends one; a lock owed again meanwhile
        // takes another round. Only this session is ever sent anything.
        for _ in 0..<4 {
            if let running = session.lockPayment {
                let waitedFor = session.lockGeneration
                await running.value
                // That lock answered for this obligation (confirmed, or kept owed for next time); only one owed since it
                // started takes another round.
                if session.lockGeneration == waitedFor { break }
                continue
            }
            guard session.lockOwed, !session.retired else { break }
            let generation = session.lockGeneration
            let payment = Task { @MainActor in
                let confirmed = (try? await send(session)) ?? false
                if confirmed, session.lockGeneration == generation { session.lockOwed = false }
            }
            session.lockPayment = payment
            await payment.value
            if session.lockPayment == payment { session.lockPayment = nil }
            if session.lockGeneration == generation { break }
        }
        return !session.lockOwed && !session.retired
    }

    /// How many times the lock barrier tries before it fails closed.
    public static let lockBarrierAttempts = 2

    /// The barrier in front of anything that could ride an approvals window (approve, accept, resume, unhold, an
    /// irreversible answer): `session`'s owed lock, confirmed, within a bounded number of tries. False: it couldn't be
    /// confirmed, and the caller must not ride a window (it asks for a live passkey instead).
    public func settleLock(_ session: MacSession, send: @escaping (MacSession) async throws -> Bool) async -> Bool {
        for _ in 0..<Self.lockBarrierAttempts {
            if await payOwedLock(session, send: send) { return true }
            if session.retired { return false }
        }
        return false
    }
}

/// One unlock ceremony for one Mac (ADR 0005 unlock; Wave 2 step-up): its challenge, the passkey, then the unlock. The
/// caller's `stillOwns` (that Mac on screen, the same app lifecycle, the app in front) is checked after every suspension.
/// Before the unlock is sent, leaving just stops (nothing reached the Mac). Once it was sent, the Mac may have opened a
/// window: if the person left meanwhile, `relock` locks that same Mac again, whether the unlock answered or threw.
public enum ApprovalsUnlockFlow {
    @MainActor
    public static func run<Challenge: Sendable, Assertion: Sendable, Answer: Sendable>(
        stillOwns: () -> Bool,
        notOwned: Error,
        challenge: () async throws -> Challenge,
        assert: (Challenge) async throws -> Assertion,
        unlock: (Challenge, Assertion) async throws -> Answer,
        relock: () async -> Void
    ) async throws -> Answer {
        guard !Task.isCancelled, stillOwns() else { throw notOwned }
        let asked = try await challenge()
        guard !Task.isCancelled, stillOwns() else { throw notOwned }
        let assertion = try await assert(asked)
        guard !Task.isCancelled, stillOwns() else { throw notOwned }
        let answer: Answer
        do {
            answer = try await unlock(asked, assertion)
        } catch {
            if Task.isCancelled || !stillOwns() { await relock() }
            throw error
        }
        guard !Task.isCancelled, stillOwns() else {
            await relock()
            throw notOwned
        }
        return answer
    }
}

// MARK: - Deleted pairings stay deleted

/// Pairings whose data was deleted on this iPhone. A save for one of them is dropped, and the check and the write happen
/// under the same lock as the deletion, so a save already under way can't land after the delete and recreate the file.
public final class CompanionPairingTombstones: @unchecked Sendable {
    public static let shared = CompanionPairingTombstones()

    private let lock = NSLock()
    private var buried: Set<String> = []

    public init() {}

    public static func key(machineId: String, deviceId: String) -> String { "\(machineId)\u{0}\(deviceId)" }

    /// Marks the pairing deleted and runs `delete` under the lock.
    public func bury(_ key: String, delete: () -> Void) {
        lock.withLock {
            buried.insert(key)
            delete()
        }
    }

    /// Runs `write` under the lock unless the pairing was deleted. Returns whether it ran.
    @discardableResult
    public func ifLive(_ key: String, write: () throws -> Void) rethrows -> Bool {
        try lock.withLock {
            guard !buried.contains(key) else { return false }
            try write()
            return true
        }
    }

    public func isBuried(_ key: String) -> Bool { lock.withLock { buried.contains(key) } }
}

/// Decides what foreground resume should do based on the client's actual socket state rather than a potentially stale
/// UI `.connected` flag left over after background grace closed the socket.
public enum CompanionForegroundReconnectDecision: Equatable, Sendable {
    case checkAlive
    case promoteConnected
    case reconnect(resetConnectedState: Bool)

    public static func decide(clientConnected: Bool, appReportsConnected: Bool) -> Self {
        if clientConnected {
            return appReportsConnected ? .checkAlive : .promoteConnected
        }
        return .reconnect(resetConnectedState: appReportsConnected)
    }
}

/// An approval (or any act that may open an approvals window) run on one Mac: if the person left the app or that Mac
/// while it ran, `relock` locks that same Mac again, whether the act answered or threw (the Mac may have opened a window
/// even when its answer was lost). Run before any stale-session return.
public enum LeaveRelock {
    @MainActor
    public static func run<T>(_ work: () async throws -> T, left: () -> Bool, relock: () async -> Void) async throws -> T {
        let value: T
        do {
            value = try await work()
        } catch {
            if left() { await relock() }
            throw error
        }
        if left() { await relock() }
        return value
    }
}

public struct PhoneWriteGate {
    public var busy = false
    public init() {}

    public mutating func begin() -> Bool {
        guard !busy else { return false }
        busy = true
        return true
    }

    public mutating func finish(asked: Bool, alwaysAsk: Bool, cancelled: Bool) -> Bool {
        busy = false
        return asked || alwaysAsk || cancelled
    }

    @MainActor
    public static func submit<T: Sendable>(_ challenge: ApprovalChallengeResponse,
        confirm: (ApprovalChallengeResponse) async throws -> WebAuthnAssertion,
        send: (WebAuthnAssertion) async throws -> T) async throws -> T {
        let assertion = try await confirm(challenge)
        do { return try await send(assertion) }
        catch let error as CompanionRPCError where assertion == .session && error.code == ApprovalCopy.stepUpRequired {
            try Task.checkCancellation()
            return try await send(confirm(challenge.requiringLiveProof))
        }
    }

    @MainActor
    public static func proof(eligible: Bool, alwaysAsk: Bool, minutes: Int?, unlocked: Bool,
                             unlock: () async throws -> Void, live: () async throws -> WebAuthnAssertion) async throws -> WebAuthnAssertion {
        guard eligible, !alwaysAsk, (minutes ?? 0) > 0 else { return try await live() }
        if !unlocked { try await unlock() }
        try Task.checkCancellation()
        return .session
    }
}
