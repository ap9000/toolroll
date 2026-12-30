import Foundation
import ToolrollCore

public struct FlowDecisionSession: Identifiable, Equatable {
    public let flow: FlowDecisionView.Flow
    public let card: FlowDecisionCard
    public var id: String { "\(flow.id):\(card.id)" }
}

extension WorkbenchStore {
    func readFlowDecision(_ ref: (flow: Int, card: Int), client: ToolrollClient) async throws -> FlowDecisionSession? {
        let view = try await client.fetchFlowDecisionView(flowId: ref.flow, card: ref.card)
        guard view.flow.id == ref.flow, let card = view.cards.first(where: { $0.id == ref.card }) else { return nil }
        return FlowDecisionSession(flow: view.flow, card: card)
    }

    public func openFlowDecision(href: String?) async {
        notifier.discardTap()
        guard let ref = flowCardRef(href: href) else { return }
        guard let client, !activeProfile.isDemo else {
            notice = WorkbenchNotice(kind: .info, message: "Workflow decisions open in a connected workspace.")
            return
        }
        let owner = sender
        do {
            let session = try await readFlowDecision(ref, client: client)
            guard !Task.isCancelled, still(owner)?.client === client else { return }
            guard let session else {
                notice = WorkbenchNotice(kind: .info, message: "That card has moved on.")
                await refreshWorkList()
                return
            }
            flowDecision = session
        } catch {
            guard !Task.isCancelled, still(owner)?.client === client else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    @discardableResult
    func decideFlow(_ session: FlowDecisionSession, decision: FlowDecision, note: String?, draft: String?, from sender: Sender) async -> Bool {
        guard let client = still(sender)?.client else { return false }
        do {
            let said = try await client.decideFlowCard(flowId: session.flow.id, cardId: session.card.id, entry: session.card.entry, decision: decision, note: note, draft: draft)
            guard still(sender) != nil else { return false }
            notice = WorkbenchNotice(kind: .info, message: said)
            if flowDecision == session { flowDecision = nil }
            await refreshWorkList()
            return true
        } catch {
            guard still(sender) != nil else { return false }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }

    @discardableResult
    func chooseFlow(_ session: FlowDecisionSession, entry: Int, option: FlowDecisionCard.Choose.Option?, reply: String?, from sender: Sender) async -> Bool {
        guard let client = still(sender)?.client else { return false }
        do {
            let said = try await client.chooseFlowCard(flowId: session.flow.id, cardId: session.card.id, entry: entry, option: option, reply: reply)
            guard still(sender) != nil else { return false }
            notice = WorkbenchNotice(kind: .info, message: said)
            if flowDecision == session { flowDecision = nil }
            await refreshWorkList()
            return true
        } catch {
            guard still(sender) != nil else { return false }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }
}
