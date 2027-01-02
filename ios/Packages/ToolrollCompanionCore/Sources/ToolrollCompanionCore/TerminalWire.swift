import Foundation

public struct PhoneTerminalList: Decodable, Sendable {
    public struct Project: Decodable, Sendable {
        public let project, name: String
        public let control, start: Bool
        public let revision: Int
    }
    public struct Item: Decodable, Sendable {
        public let terminal, project, program, branch, startedAt: String
        public let task, taskTitle, revision, source: String?
        public let run: Int?
        public let control: Bool
        public let occupied: Bool?
    }
    public let accessOff: Bool?
    public let projects: [Project]
    public let terminals: [Item]
}

public struct PhoneTerminalReview: Decodable, Sendable {
    public struct Binding: Decodable, Sendable {
        public let action, verb, terminal, operation, scopeDigest: String
    }
    public struct Scope: Decodable, Sendable {
        public let action, terminal, machine, project, name, program: String
        public let task, taskTitle, revision, source, branch, attachment: String?
        public let run: Int?
        public let epoch: UInt64?
        public let occupied: Bool?
        public let hardSeconds, idleSeconds: Int
    }
    public let scope: Scope
    public let binding: Binding
    public let challenge, rpId, expiresAt, userVerification: String
    public let allowCredentials: [PasskeyCredentialDescriptor]

    public var approval: ApprovalChallengeResponse {
        .init(challenge: challenge, rpId: rpId, allowCredentials: allowCredentials,
              userVerification: userVerification, verb: "terminal",
              wording: "\(scope.action == "control" ? "Take control" : scope.action == "start-direct-chat" ? "Open Claude terminal" : "Start shell") · \(scope.name) on \(scope.machine)",
              expiresAt: expiresAt)
    }
}

public struct PhoneTerminalReceipt: Decodable, Sendable {
    public let operation, terminal, action, outcome: String
    public let epoch: UInt64?
}

/// The UI keeps one gate per mounted renderer. Invalidation is synchronous, including any
/// already enqueued input, before a role, grid, selection or focus transition can finish.
public struct TerminalInputGate {
    public private(set) var permit = TerminalPermit()
    public private(set) var epoch: UInt64?
    private var composition: String?
    public var composing: Bool { composition != nil }

    public init() {}
    public mutating func enable(epoch: UInt64) {
        invalidate()
        self.epoch = epoch
    }
    public mutating func invalidate() {
        permit.cancel()
        permit = TerminalPermit()
        epoch = nil
        composition = nil
    }
    public mutating func mark(_ text: String?) {
        guard epoch != nil else { return }
        composition = text
    }
    public mutating func commit(_ replacement: String? = nil) -> String? {
        guard epoch != nil, let composition else { return nil }
        self.composition = nil
        return replacement ?? composition
    }
}
