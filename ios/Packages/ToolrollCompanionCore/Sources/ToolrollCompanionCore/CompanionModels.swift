import Foundation

/// Truthful connection state (ADR 0004): losing contact never claims why (asleep, restored, …).
public enum CompanionConnectionState: Equatable, Sendable {
    case unpaired
    case demo
    /// Paired; the first connection of this launch is being made.
    case connecting
    /// `device.hello` passed on the current session.
    case connected
    /// A reconnect actually failed. Cached data stays on screen under a "Last updated" banner; the phone keeps
    /// retrying, and `hint` says what the person can do.
    case unreachable(hint: CompanionUnreachableHint)
    /// The Mac removed this iPhone (an authenticated refusal, or the relay's 403 `device_revoked`). Terminal: no
    /// retries; Pair again or Remove from this iPhone.
    case refused(reason: String)
    /// This iPhone's pairing data is unreadable or invalid. Terminal: Pair again or Remove from this iPhone.
    case damaged
}

/// Where a pairing attempt stands (shown over everything else while it runs).
public enum CompanionPairingPhase: Equatable, Sendable {
    case idle
    case contacting
    /// msg2 arrived and `pair.ready` went out: the Mac shows the same code in a moment.
    case awaitingMacConfirm(code: String)
    /// The owner confirmed: keys are stored, waiting for `pair.done` or the first hello.
    case finishing
}

/// Which pairing attempt owns the pairing UI. Every scan starts a new attempt; a late callback from an older one
/// (its code, its result, its failure) is dropped instead of overwriting the newer scan's state.
public struct CompanionPairingGate: Equatable, Sendable {
    public private(set) var phase: CompanionPairingPhase = .idle
    public private(set) var current: UInt64 = 0

    public init() {}

    /// A new scan: it owns the pairing UI from now on.
    public mutating func begin() -> UInt64 {
        current &+= 1
        phase = .contacting
        return current
    }

    /// True while `attempt` is the newest scan and hasn't ended or been cancelled.
    public func owns(_ attempt: UInt64) -> Bool {
        attempt == current && phase != .idle
    }

    /// `attempt`'s keys are stored; the final screen waits for `pair.done` or the first hello.
    @discardableResult
    public mutating func finishing(attempt: UInt64) -> Bool {
        guard owns(attempt) else { return false }
        phase = .finishing
        return true
    }

    /// Shows `attempt`'s confirmation code, if it still owns the UI.
    @discardableResult
    public mutating func codeReady(_ code: String, attempt: UInt64) -> Bool {
        guard owns(attempt) else { return false }
        phase = .awaitingMacConfirm(code: code)
        return true
    }

    /// `attempt` finished (paired or failed). Only its owner may clear the UI; false means drop the outcome's UI.
    @discardableResult
    public mutating func end(_ attempt: UInt64) -> Bool {
        guard owns(attempt) else { return false }
        phase = .idle
        return true
    }

    /// The person cancelled (or left for the demo): no running attempt owns the UI any more. The cancelled attempt
    /// stays the newest, so if its Mac had already confirmed it may still finish (`mayComplete`).
    public mutating func cancel() {
        phase = .idle
    }

    /// True when `attempt` finished pairing (the Mac answered `pair.ready`) and no newer scan began since. Its keys
    /// must be kept even after Cancel: the Mac already keeps this device.
    public func mayComplete(_ attempt: UInt64) -> Bool {
        attempt == current
    }
}
