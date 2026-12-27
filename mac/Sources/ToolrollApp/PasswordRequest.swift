import SwiftUI
import ToolrollCore

struct Pressed: Equatable, Sendable {
    let client: ToolrollClient?

    static func == (one: Self, other: Self) -> Bool { one.client === other.client }
}

protocol BelongsToConnection {
    var pressed: Pressed { get }
}

struct PasswordRequest<Subject>: Identifiable, BelongsToConnection {
    let id = UUID()
    let subject: Subject
    let message: String
    let pressed: Pressed
}

@MainActor enum ApprovalReply: Equatable {
    case done(String), refused(String), needsPassword(String), reconnected, cancelled

    var problem: String? {
        switch self {
        case .done: nil
        case .refused(let words), .needsPassword(let words): words
        case .reconnected: WorkbenchStore.reconnectedWords
        case .cancelled: "Cancelled."
        }
    }
}

extension WorkbenchStore {
    var pressed: Pressed { Pressed(client: client) }

    func isCurrent(_ pressed: Pressed) -> Bool { client === pressed.client }

    func whileCurrent<Request: BelongsToConnection>(_ request: Binding<Request?>) -> Binding<Request?> {
        Binding(get: { request.wrappedValue.flatMap { self.isCurrent($0.pressed) ? $0 : nil } }, set: { request.wrappedValue = $0 })
    }

    func passwordRequest<Subject>(_ subject: Subject, after reply: ApprovalReply, on pressed: Pressed) -> PasswordRequest<Subject>? {
        guard case .needsPassword(let words) = reply, isCurrent(pressed) else { return nil }
        return PasswordRequest(subject: subject, message: words, pressed: pressed)
    }

    func approvalReply(to error: Error, on pressed: Pressed) -> ApprovalReply {
        guard isCurrent(pressed) else { return .reconnected }
        let words = error.localizedDescription
        if case ToolrollClientError.passwordRequired = error { return .needsPassword(words) }
        return handleSignInRefusal(error) ? .refused(words) : Self.untypedReply(words)
    }

    static func untypedReply(_ words: String) -> ApprovalReply {
        let asks = ["password", "step-up", "confirm"].contains { words.localizedCaseInsensitiveContains($0) }
        return asks && words != reconnectedWords ? .needsPassword(words) : .refused(words)
    }
}
