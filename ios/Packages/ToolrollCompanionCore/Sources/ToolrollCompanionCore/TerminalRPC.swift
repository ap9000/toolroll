import Foundation
import ToolrollCompanionTransport

extension CompanionRelayClient {
    private struct EmptyParams: Encodable, Sendable {}

    public func terminalList(_ gen: UInt64) async throws -> PhoneTerminalList {
        try checkTerminal(gen)
        let result = try await call("terminal.list.v1", params: EmptyParams(), as: PhoneTerminalList.self)
        try checkTerminal(gen)
        guard Set(result.terminals.map(\.terminal)).count == result.terminals.count,
              Set(result.projects.map(\.project)).count == result.projects.count,
              result.terminals.allSatisfy({ $0.terminal.isTerminalID }) else { throw TerminalFailure.invalid }
        return result
    }

    public func terminalSettings(_ gen: UInt64) async throws -> TerminalSettings {
        try checkTerminal(gen)
        guard liveSession?.hello.features?.contains(TerminalSettings.feature) == true else { throw TerminalFailure.unavailable }
        let current = try await call(TerminalSettings.feature, params: EmptyParams(), as: TerminalSettings.self)
        try checkTerminal(gen)
        guard current.level != .inherit, current.revision >= 0, !current.principal.isEmpty,
              Set(current.projects.map(\.id)).count == current.projects.count else { throw TerminalFailure.invalid }
        return current
    }

    public func saveTerminalSettings(_ gen: UInt64, edit: TerminalSettings.Edit,
                                     challenge: String? = nil, assertion: WebAuthnAssertion? = nil) async throws -> ApprovalChallengeResponse? {
        struct Request: Encodable {
            let edit: TerminalSettings.Edit
            let challenge: String?
            let assertion: WebAuthnAssertion?
        }
        struct Reply: Decodable, Sendable {
            let saved: Bool
            let approval: ApprovalChallengeResponse?
            let edit: TerminalSettings.Edit?
        }
        try checkTerminal(gen)
        guard liveSession?.hello.features?.contains(TerminalSettings.feature) == true else { throw TerminalFailure.unavailable }
        let request = Request(edit: edit, challenge: challenge, assertion: assertion)
        let reply = try await call("terminal.save.v1", params: request, as: Reply.self)
        try checkTerminal(gen)
        if reply.saved { return nil }
        guard challenge == nil, assertion == nil, reply.edit == edit, let approval = reply.approval,
              approval.verb == "terminal", approval.rpId == "toolroll.dev", approval.userVerification == "required",
              !approval.allowCredentials.isEmpty, !approval.challenge.isEmpty else { throw TerminalFailure.invalid }
        return approval
    }

    public func terminalChallenge(_ gen: UInt64, project: String, task: String?, run: Int?,
                                  terminal: String? = nil, attachment: String? = nil, epoch: UInt64? = nil) async throws -> PhoneTerminalReview {
        struct Params: Encodable {
            let action: String
            let project, task: String?
            let run: Int?
            let terminal, attachment: String?
            let epoch: UInt64?
        }
        try checkTerminal(gen)
        let start = terminal == nil
        let p = Params(action: start ? "start-and-control" : "control", project: start ? project : nil,
                       task: start ? task : nil, run: start ? run : nil, terminal: terminal, attachment: attachment, epoch: epoch)
        let r = try await call("terminal.challenge.v1", params: p, as: PhoneTerminalReview.self)
        try checkTerminal(gen)
        let b = r.binding, s = r.scope
        guard b.verb == "terminal", b.action == p.action, s.action == b.action, b.terminal == s.terminal,
              s.terminal.isTerminalID, b.operation.isTerminalID, b.scopeDigest.utf8.count == 64,
              s.project == project, s.task == task, s.run == run, s.attachment == attachment, s.epoch == epoch,
              s.hardSeconds == 300, s.idleSeconds == 60, r.rpId == "toolroll.dev",
              !r.allowCredentials.isEmpty, r.userVerification == "required",
              start ? (s.program == "shell" && s.revision?.isEmpty == false) : (terminal == s.terminal && s.occupied != nil)
        else { throw TerminalFailure.controlChanged }
        return r
    }

    public func terminalCommit(_ gen: UInt64, review: PhoneTerminalReview, assertion: WebAuthnAssertion) async throws -> PhoneTerminalReceipt {
        struct Params: Encodable {
            let operation, scopeDigest, challenge: String
            let assertion: WebAuthnAssertion
        }
        try checkTerminal(gen)
        let b = review.binding
        let params = Params(operation: b.operation, scopeDigest: b.scopeDigest, challenge: review.challenge, assertion: assertion)
        let receipt = try await call("terminal.commit.v1", params: params, as: PhoneTerminalReceipt.self)
        try checkTerminal(gen)
        return try checkedReceipt(receipt, b)
    }

    public func terminalOperation(_ gen: UInt64, binding: PhoneTerminalReview.Binding) async throws -> PhoneTerminalReceipt {
        try checkTerminal(gen)
        let receipt = try await call("terminal.operation.v1", params: ["operation": binding.operation], as: PhoneTerminalReceipt.self)
        try checkTerminal(gen)
        return try checkedReceipt(receipt, binding)
    }

    private func checkedReceipt(_ receipt: PhoneTerminalReceipt, _ b: PhoneTerminalReview.Binding) throws -> PhoneTerminalReceipt {
        guard receipt.operation == b.operation, receipt.action == b.action, receipt.terminal == b.terminal else { throw TerminalFailure.unknown }
        return receipt
    }
}
