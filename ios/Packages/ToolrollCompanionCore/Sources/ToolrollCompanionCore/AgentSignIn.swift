import Foundation
import ToolrollShared

/// An agent's own sign-in, run on the Mac. The login stays there. Codex gives the phone an address and a code to enter;
/// Claude gives it a link, and the code from that page goes back to the Mac.
public struct AgentSignIn: Decodable, Equatable, Sendable {
    /// The only address the phone opens for a code. An answer naming another one is refused.
    public static let codexAddress = URL(string: "https://auth.openai.com/codex/device")!

    public enum State: String, Decodable, Sendable {
        case none, busy, starting, waiting, checking, done, failed
    }

    public let provider: String
    public let state: State
    public var id: String?
    public var url: String?
    public var code: String?
    public var expiresAt: String?
    public var message: String?

    public init(provider: String, state: State, id: String? = nil, url: String? = nil, code: String? = nil, expiresAt: String? = nil, message: String? = nil) {
        self.provider = provider
        self.state = state
        self.id = id
        self.url = url
        self.code = code
        self.expiresAt = expiresAt
        self.message = message
    }

    /// Claude's own sign-in page, and nothing else: the Mac checks the same shape.
    public var claudeLink: URL? {
        guard let url, url.count <= 2100, url.wholeMatch(of: /https:\/\/claude\.ai\/oauth\/authorize\?[A-Za-z0-9_.~%&=+:\-]{20,2048}/) != nil else { return nil }
        return URL(string: url)
    }

    /// What Claude's page shows to copy, without the spaces or line break a copy can add. Nil when it isn't one.
    public static func claudeCode(_ pasted: String) -> String? {
        let code = pasted.trimmingCharacters(in: .whitespacesAndNewlines)
        return code.wholeMatch(of: /[A-Za-z0-9_\-]{6,1024}(#[A-Za-z0-9_\-]{1,1024})?/) == nil ? nil : code
    }

    /// Still going on the Mac, so the phone keeps asking.
    public var isOpen: Bool { state == .starting || state == .waiting || state == .checking }

    public var expires: Date? { RelativeTime.date(expiresAt) }

    /// The Mac answered no, as when this account lost its role. A slow or broken reply is asked again instead.
    public static func ends(_ error: CompanionRPCError) -> Bool {
        ![CompanionRPCError.deadlineExceeded, CompanionRPCError.invalidResponse, CompanionRPCError.responseTooLarge, "handler_error"].contains(error.code)
    }

    public func validated(for provider: String) throws -> Self {
        let codeIsPlain = code?.wholeMatch(of: /[A-Z0-9]{4}-[A-Z0-9]{4,6}/) != nil
        let ready = provider == "claude" ? claudeLink != nil && code == nil : codeIsPlain && url == Self.codexAddress.absoluteString
        guard self.provider == provider, state != .waiting || ready else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Update Toolroll in Settings to sign in from here.")
        }
        return self
    }

    struct Ask: Encodable, Sendable {
        var verb: String?
        var action: String?
        let provider: String
        var id: String?
        var code: String?
        var challenge: String?
        var assertion: WebAuthnAssertion?
    }

    /// The passkey covers this one act and this one agent, never an unlocked session.
    public static func matches(_ response: ApprovalChallengeResponse, provider: String) -> Bool {
        response.verb == "policy" && response.userVerification == "required" && !response.challenge.isEmpty && response.sessionEligible != true
            && response.binding?.verb == "policy" && response.binding?.action == "agent-sign-in" && response.binding?.provider == provider
    }
}

public extension LiveCompanionSource {
    func agentSignIn(_ provider: String) async throws -> AgentSignIn {
        let read: AgentSignIn = try await client.call("agents.signin.read.v1", params: AgentSignIn.Ask(provider: provider))
        return try read.validated(for: provider)
    }

    func agentSignInChallenge(_ provider: String) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: AgentSignIn.Ask(verb: "policy", action: "agent-sign-in", provider: provider))
    }

    func startAgentSignIn(_ provider: String, challenge: String, assertion: WebAuthnAssertion) async throws -> AgentSignIn {
        let read: AgentSignIn = try await client.call("agents.signin.start.v1", params: AgentSignIn.Ask(provider: provider, challenge: challenge, assertion: assertion))
        return try read.validated(for: provider)
    }

    func cancelAgentSignIn(_ provider: String, id: String) async throws -> AgentSignIn {
        let read: AgentSignIn = try await client.call("agents.signin.cancel.v1", params: AgentSignIn.Ask(provider: provider, id: id))
        return try read.validated(for: provider)
    }

    func sendAgentSignInCode(_ provider: String, id: String, code: String) async throws -> AgentSignIn {
        let read: AgentSignIn = try await client.call("agents.signin.code.v1", params: AgentSignIn.Ask(provider: provider, id: id, code: code))
        return try read.validated(for: provider)
    }
}

public extension CompanionDataSource {
    private var unsupportedSignIn: CompanionRPCError {
        CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll in Settings to sign in from here.")
    }
    func agentSignIn(_ provider: String) async throws -> AgentSignIn { throw unsupportedSignIn }
    func agentSignInChallenge(_ provider: String) async throws -> ApprovalChallengeResponse { throw unsupportedSignIn }
    func startAgentSignIn(_ provider: String, challenge: String, assertion: WebAuthnAssertion) async throws -> AgentSignIn { throw unsupportedSignIn }
    func cancelAgentSignIn(_ provider: String, id: String) async throws -> AgentSignIn { throw unsupportedSignIn }
    func sendAgentSignInCode(_ provider: String, id: String, code: String) async throws -> AgentSignIn { throw unsupportedSignIn }
}

/// The demo walks through one sign-in by itself: Codex shows a code, Claude waits for one, then done.
actor DemoAgentSignIn {
    private var provider = "codex"
    private var reads: Int?

    func start(_ provider: String) -> AgentSignIn { self.provider = provider; reads = 0; return next(provider) }
    func cancel(_ provider: String) -> AgentSignIn { reads = nil; return next(provider) }
    func code(_ provider: String) -> AgentSignIn { reads = 5; return next(provider) }
    func next(_ asked: String) -> AgentSignIn {
        guard let count = reads, asked == provider else { return AgentSignIn(provider: asked, state: .none) }
        let claude = provider == "claude"
        // Claude's link stays until a code comes back.
        if !claude || !(1...4).contains(count) { reads = count + 1 }
        switch count {
        case 0: return AgentSignIn(provider: provider, state: .starting, id: "demo")
        case 1...4 where claude:
            return AgentSignIn(provider: provider, state: .waiting, id: "demo", url: "https://claude.ai/oauth/authorize?toolroll-demo-does-not-sign-in")
        case 1...4: return AgentSignIn(provider: provider, state: .waiting, id: "demo", url: AgentSignIn.codexAddress.absoluteString, code: "DEMO-12345")
        case 5: return AgentSignIn(provider: provider, state: .checking, id: "demo")
        default: return AgentSignIn(provider: provider, state: .done, id: "demo")
        }
    }
}

extension DemoCompanionSource {
    public func agentSignIn(_ provider: String) async throws -> AgentSignIn { await sampleSignIn.next(provider) }
    public func startSampleSignIn(_ provider: String) async -> AgentSignIn { await sampleSignIn.start(provider) }
    public func cancelAgentSignIn(_ provider: String, id: String) async throws -> AgentSignIn { await sampleSignIn.cancel(provider) }
    public func sendAgentSignInCode(_ provider: String, id: String, code: String) async throws -> AgentSignIn { await sampleSignIn.code(provider) }
}
