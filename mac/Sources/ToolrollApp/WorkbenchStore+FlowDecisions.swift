import Foundation
import ToolrollCore

/// A workflow card's decision, read fresh from its flow page so the controls match what it waits on now.
public struct FlowDecisionSession: Identifiable, Equatable {
    public let flow: FlowDecisionView.Flow
    public let card: FlowDecisionCard
    public var id: String { "\(flow.id):\(card.id)" }
}

extension WorkbenchStore {
    /// Opens the native decision for `/flows/<id>?card=<card>`; anything it can't do natively opens the flow page.
    public func openFlowDecision(href: String?) async {
        guard let ref = flowCardRef(href: href) else { return }
        guard let client, !activeProfile.isDemo else {
            notice = WorkbenchNotice(kind: .info, message: "Workflow decisions open in a connected workspace.")
            return
        }
        do {
            let view = try await client.fetchFlowDecisionView(flowId: ref.flow)
            guard let card = view.cards.first(where: { $0.id == ref.card }) else {
                notice = WorkbenchNotice(kind: .info, message: "That card has moved on.")
                await refreshWorkList()
                return
            }
            flowDecision = FlowDecisionSession(flow: view.flow, card: card)
        } catch {
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    /// Approve or send back; returns whether it went through, so the sheet can close.
    @discardableResult
    public func decideFlow(_ session: FlowDecisionSession, decision: FlowDecision, note: String?, draft: String?) async -> Bool {
        guard let client else { return false }
        do {
            let said = try await client.decideFlowCard(flowId: session.flow.id, cardId: session.card.id, decision: decision, note: note, draft: draft)
            notice = WorkbenchNotice(kind: .info, message: said)
            flowDecision = nil
            await refreshWorkList()
            return true
        } catch {
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }

    @discardableResult
    public func chooseFlow(_ session: FlowDecisionSession, entry: Int, option: FlowDecisionCard.Choose.Option?, reply: String?) async -> Bool {
        guard let client else { return false }
        do {
            let said = try await client.chooseFlowCard(flowId: session.flow.id, cardId: session.card.id, entry: entry, option: option, reply: reply)
            notice = WorkbenchNotice(kind: .info, message: said)
            flowDecision = nil
            await refreshWorkList()
            return true
        } catch {
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }
}
