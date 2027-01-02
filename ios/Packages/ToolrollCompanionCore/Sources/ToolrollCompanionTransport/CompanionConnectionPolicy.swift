import Foundation

public enum CompanionUnreachableHint: Equatable, Hashable, Sendable {
    case generic
    case noPath
    case differentMachine
    case macOffline
    case clockSkew
    case rateLimited
    case relayRefused(String)
    case keychainUnavailable
    case protocolMismatch
}

public enum CompanionConnectionError: Error, Equatable, Sendable {
    case unreachable(CompanionUnreachableHint)
    case refused(String)
    case damaged(String)
    case closed
}

public enum CompanionPairingError: Error, Equatable, Sendable {
    case cancelled
    case expired
    case contested
    case failed
    case interrupted

    public init(code: String) {
        switch code {
        case "pairing_cancelled": self = .cancelled
        case "pairing_expired": self = .expired
        case "pairing_contested": self = .contested
        default: self = .failed
        }
    }
}

public enum CompanionConnectionPolicy {
    public static let retryDelays: [Duration] = [.seconds(2), .seconds(5), .seconds(15), .seconds(30)]

    public static func retryDelay(attempt: Int) -> Duration {
        retryDelays[min(max(attempt, 0), retryDelays.count - 1)]
    }

    public enum Verdict: Equatable, Sendable {
        case unreachable(CompanionUnreachableHint)
        case refused(reason: String)
        case damaged
        case superseded

        public var retries: Bool {
            if case .unreachable = self { return true }
            return false
        }

        public var dropsSnapshot: Bool {
            switch self {
            case .refused, .damaged: return true
            default: return false
            }
        }
    }

    public static func verdict(for error: Error) -> Verdict {
        switch error {
        case let error as CompanionConnectionError:
            switch error {
            case .unreachable(let hint): return .unreachable(hint)
            case .refused(let reason): return .refused(reason: reason)
            case .damaged: return .damaged
            case .closed: return .superseded
            }
        case let rpc as CompanionRPCError where rpc.code == CompanionRPCError.standingRevoked:
            return .refused(reason: CompanionStreamZeroCode.accountRevoked)
        case is CancellationError:
            return .superseded
        default:
            return .unreachable(.generic)
        }
    }
}

extension CompanionRPCError {
    public static let standingRevoked = "standing_revoked"
    public static let tooManyStreams = "too_many_streams"
    public static let memoryLimit = "memory_limit"
    public static let idleTimeout = "idle_timeout"
    public static let unavailable = "unavailable"
    public static let unsupported = "unsupported"
    public static let routeNotAllowed = "route_not_allowed"
    public static let invalidParams = "invalid_params"
    public static let handlerError = "handler_error"
    public static let protocolError = "protocol_error"
    public static let invalidJSON = "invalid_json"
    public static let helloRequired = "hello_required"
}
