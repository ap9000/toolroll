import Foundation

extension CompanionPairingError {
    public var title: String {
        switch self {
        case .cancelled: return "Pairing cancelled"
        case .expired: return "The code expired"
        case .contested: return "Another device used this code"
        case .failed, .interrupted: return "Pairing didn't finish"
        }
    }

    public var userMessage: String {
        switch self {
        case .cancelled: return "Pairing was cancelled on your Mac. To try again, choose Pair an iPhone there."
        case .expired: return "The code expired. Start again on your Mac."
        case .contested: return "Another device used this code, so your Mac stopped pairing. Start again on your Mac."
        case .failed: return "Your Mac couldn't finish pairing. Start again on your Mac."
        case .interrupted: return "The connection to your Mac dropped while pairing. Start again on your Mac."
        }
    }
}

extension CompanionConnectionPolicy {
    /// The line under "Can't reach your Mac". Always something to do; never a guess presented as fact.
    public static func hintMessage(_ hint: CompanionUnreachableHint) -> String {
        switch hint {
        case .generic:
            return "Make sure your Mac is awake, Toolroll is running, and phone access is on (Settings → Phone)."
        case .noPath:
            return noPathMessage
        case .differentMachine:
            return "Toolroll on your Mac was reset or restored. Pair again."
        case .macOffline:
            return "Your Mac is offline. Toolroll will reconnect when it's back."
        case .clockSkew:
            return "Check the \(CompanionDeviceName.current)'s date & time: Settings → General → Date & Time."
        case .rateLimited:
            return "The relay asked this \(CompanionDeviceName.current) to slow down. Trying again shortly."
        case .relayRefused:
            return "The relay didn't accept this connection. Trying again."
        case .keychainUnavailable:
            return "Unlock this \(CompanionDeviceName.current) to connect to your Mac."
        case .protocolMismatch:
            return "Update Toolroll on your Mac and this \(CompanionDeviceName.current)."
        }
    }

    /// Shown when no direct address answers and the Mac offers no hosted relay.
    public static let noPathMessage =
        "Can't reach your Mac. Connect to the same Wi-Fi as your Mac (or Tailscale), or turn on 'Connect from anywhere' in Toolroll → Settings → Phone."

    /// The refused card.
    public static func refusedMessage(reason: String) -> (title: String, body: String) {
        switch reason {
        case CompanionStreamZeroCode.accountRevoked:
            return (
                "Your Mac removed this \(CompanionDeviceName.current)",
                "The account this \(CompanionDeviceName.current) was paired with changed on your Mac (a new password, or its access changed). Pair it again to keep using it."
            )
        default:
            return (
                "Your Mac removed this \(CompanionDeviceName.current)",
                "It was removed in Toolroll → Settings → Phone on your Mac. Pair it again to keep using it."
            )
        }
    }

    public static let damagedMessage = (
        title: "Pairing data is damaged",
        body: "This \(CompanionDeviceName.current)'s pairing data is damaged. Pair again."
    )
}

public enum CompanionCopy {
    /// User-facing words for a failed read.
    public static func loadFailure(_ error: Error) -> String {
        if let local = error as? ApprovalLocalRefusal { return local.message }
        if let rpc = error as? CompanionRPCError {
            if ["not_allowed", "not_approver", "passkey_step_up_required"].contains(rpc.code), !rpc.message.isEmpty { return rpc.message }
            return loadFailure(code: rpc.code)
        }
        if let connection = error as? CompanionConnectionError {
            switch connection {
            case .refused: return "Your Mac removed this \(CompanionDeviceName.current)."
            case .damaged: return CompanionConnectionPolicy.damagedMessage.body
            default: return "Can't reach your Mac."
            }
        }
        return "Couldn't load. Try again."
    }

    public static func loadFailure(code: String) -> String {
        switch code {
        case CompanionRPCError.notFound:
            return "This isn't on your Mac anymore, or this account can't see it."
        case CompanionRPCError.deadlineExceeded:
            return "Your Mac took too long to answer."
        case CompanionRPCError.invalidResponse, CompanionRPCError.unsupported, CompanionRPCError.routeNotAllowed,
             CompanionRPCError.invalidParams, CompanionRPCError.protocolError, CompanionRPCError.invalidJSON,
             CompanionRPCError.helloRequired:
            return "Your Mac and this \(CompanionDeviceName.current) don't agree on this. Update Toolroll on your Mac and this \(CompanionDeviceName.current)."
        case CompanionRPCError.responseTooLarge:
            return "This is too large to show on a phone. Open it on your Mac."
        case CompanionRPCError.standingRevoked:
            return "Your Mac removed this \(CompanionDeviceName.current)."
        case CompanionRPCError.tooManyStreams:
            return "Too many things are loading at once. Close a live view and try again."
        case CompanionRPCError.memoryLimit:
            return "Your Mac is busy sending other things to this \(CompanionDeviceName.current). Try again in a moment."
        case CompanionRPCError.idleTimeout:
            return "Live output paused while this \(CompanionDeviceName.current) wasn't reading. Try again."
        case CompanionRPCError.unavailable:
            return "This isn't available on your Mac right now. Try again in a moment."
        case CompanionRPCError.invalidCursor:
            return "The list changed while loading. Pull to refresh."
        case CompanionRPCError.handlerError:
            return "Something went wrong reading that on your Mac. Try again."
        default:
            return "Couldn't load. Try again."
        }
    }
}
