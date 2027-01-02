import Foundation
import ToolrollShared

/// The request belongs to the tap. A refresh or passkey prompt must never retarget it.
public enum TurboAction: Equatable, Sendable {
    public enum Decision: String, Sendable { case allow, deny }
    case answer(TurboRequest, Decision)
    case pause, resume

    private var needsUnlock: Bool {
        switch self {
        case .resume, .answer(_, .allow): true
        case .pause, .answer(_, .deny): false
        }
    }

    public func matches(_ rails: DirectChatGuardrails?) -> Bool {
        guard let rails, rails.governed, rails.state == "on" || rails.state == "paused" else { return false }
        switch self {
        case .answer(let request, let decision):
            return request == rails.pending.first && (decision == .deny || request.displayInput != nil)
        case .pause: return rails.canPause
        case .resume: return rails.canResume
        }
    }

    @MainActor
    public func perform(
        unlocked: () async throws -> Bool,
        unlock: () async throws -> Void,
        send: (TurboAction) async throws -> Void
    ) async throws {
        if needsUnlock, !(try await unlocked()) { try await unlock() }
        do {
            try await send(self)
        } catch let rpc as CompanionRPCError where needsUnlock && rpc.code == ApprovalCopy.stepUpRequired {
            try await unlock()
            try await send(self)
        }
    }
}

public extension CompanionDataSource {
    func directTurbo(_ id: String, action: TurboAction) async throws { throw Self.workUnsupported }
    func directSteps(_ id: String, before: Int?) async throws -> DirectChatStepsResponse { throw Self.workUnsupported }
}

extension LiveCompanionSource {
    private struct Steps: Encodable { let threadId: String; let before: Int? }
    private struct Answer: Encodable {
        let threadId: String
        let step: Int
        let digest: String
        let decision: String
    }
    private struct TurboResult: Decodable { let ok: Bool; let error: String? }

    public func directSteps(_ id: String, before: Int?) async throws -> DirectChatStepsResponse {
        try await client.call("chat.direct.steps", params: Steps(threadId: id, before: before))
    }

    public func directTurbo(_ id: String, action: TurboAction) async throws {
        let result: TurboResult
        switch action {
        case .answer(let request, let decision):
            guard decision == .deny || request.displayInput != nil else {
                throw ApprovalLocalRefusal("Toolroll can’t show the full input. Only Don’t allow is available.")
            }
            let params = Answer(threadId: id, step: request.id, digest: request.digest, decision: decision.rawValue)
            result = try await client.call("chat.direct.step", params: params)
        case .pause, .resume:
            result = try await client.call("chat.direct.turbo", params: ["threadId": id, "action": action == .pause ? "pause" : "resume"])
        }
        guard result.ok else { throw CompanionRPCError(code: "refused", message: result.error ?? "Couldn't save your decision.") }
    }
}

public extension NeedRow {
    var turboThread: String? {
        guard id.hasPrefix("turbo:") else { return nil }
        for link in [href, action?.href].compactMap({ $0 }) {
            if case .direct(let thread) = CompanionPushWithdrawal.route(from: ["url": link]) { return thread }
        }
        return nil
    }
}

public extension TurboRequest {
    /// What will run, with nothing hidden in it, and the rest of the request apart from it.
    /// A nil result is deny-only, including when a newer Mac sends an unfamiliar envelope.
    var displayInput: (step: String, more: String?)? {
        TurboInput(self).map { ($0.step, $0.more) }
    }
}
