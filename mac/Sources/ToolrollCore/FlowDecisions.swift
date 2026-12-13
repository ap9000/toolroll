import Foundation

/// The part of a flow page (`GET /flows/<id>?format=json`, BrowserFlowView) a native decision needs: the flow and the
/// cards, each with what it waits on. Decoding stays lenient: the web view carries much more.
public struct FlowDecisionView: Decodable, Equatable, Sendable {
    public struct Flow: Decodable, Equatable, Sendable {
        public let id: Int
        public let name: String
        public let project: String
        public let href: String
    }

    public let flow: Flow
    public let cards: [FlowDecisionCard]
}

public struct FlowDecisionCard: Decodable, Equatable, Sendable, Identifiable {
    public struct Draft: Decodable, Equatable, Sendable {
        public let zone: String
        public let title: String
        public let text: String
    }

    public struct Choose: Decodable, Equatable, Sendable {
        public struct Option: Decodable, Equatable, Sendable, Identifiable {
            public let choice: Int
            public let label: String
            public var id: Int { choice }
        }

        public let entry: Int
        public let title: String
        public let summary: String
        public let person: String
        public let mine: Bool
        public let options: [Option]
    }

    public struct Question: Decodable, Equatable, Sendable {
        public let question: String
        public let mine: Bool
    }

    public struct Output: Decodable, Equatable, Sendable {
        public let stage: String
        public let title: String
        public let text: String
    }

    public let id: Int
    public let title: String
    public let description: String?
    public let stage: String
    public let state: String
    public let waiting: String?
    public let canDecide: Bool
    public let browserWait: Bool?
    public let draft: Draft?
    public let choose: Choose?
    public let question: Question?
    public let outputs: [Output]?

    /// What the card asks of the viewer, and so which controls the Mac offers.
    public var ask: FlowCardAsk {
        if browserWait == true { return .elsewhere("This step needs browser use allowed for the workflow.") }
        if let question, question.mine { return .elsewhere("A subagent asked you a question, which may approve a tool call.") }
        if let choose, choose.mine, !choose.options.isEmpty { return .choose(choose) }
        if let choose, choose.mine { return .reply(choose) }
        if canDecide { return .decide }
        return .none
    }
}

public enum FlowCardAsk: Equatable, Sendable {
    /// Approve the card's work (or its draft) or send it back, with an optional note.
    case decide
    /// Pick one of a "Person chooses" zone's options, bound to the visit it was sent on.
    case choose(FlowDecisionCard.Choose)
    /// A "Person chooses" zone without options: a reply becomes the note.
    case reply(FlowDecisionCard.Choose)
    /// Handled on the web for now: browser grants and subagent answers carry more authority (parity plan, Codex review).
    case elsewhere(String)
    case none
}

public enum FlowDecision: String, Sendable {
    case approve
    case sendBack = "send-back"
}

extension ToolrollClient {
    public func fetchFlowDecisionView(flowId: Int) async throws -> FlowDecisionView {
        try await send(try makeRequest(path: "/flows/\(flowId)?format=json"), as: FlowDecisionView.self)
    }

    /// `POST /flows/<id>/cards/<card>/decide`, the same act the flow page's Approve and Send back make.
    public func decideFlowCard(flowId: Int, cardId: Int, decision: FlowDecision, note: String?, draft: String?) async throws -> String {
        var fields: [(String, String)] = [("decision", decision.rawValue)]
        if let note, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { fields.append(("note", note)) }
        if let draft { fields.append(("draft", draft)) }
        return try await sendFormAct(path: "/flows/\(flowId)/cards/\(cardId)/decide", fields: fields,
                                     defaultDone: decision == .approve ? "Approved." : "Sent back.")
    }

    /// `POST /flows/<id>/cards/<card>/choose`: an option by its place and words, on the visit it was sent on, or a reply.
    public func chooseFlowCard(flowId: Int, cardId: Int, entry: Int, option: FlowDecisionCard.Choose.Option?, reply: String?) async throws -> String {
        var fields: [(String, String)] = [("entry", String(entry))]
        if let option {
            fields.append(("choice", String(option.choice)))
            fields.append(("label", option.label))
        } else if let reply {
            fields.append(("note", reply))
        }
        return try await sendFormAct(path: "/flows/\(flowId)/cards/\(cardId)/choose", fields: fields, defaultDone: "Sent.")
    }
}

/// `/flows/3?card=6` (or an ask id `flow:6` with that link) → the flow and card a native decision opens.
public func flowCardRef(href: String?) -> (flow: Int, card: Int)? {
    guard let href, let components = URLComponents(string: href) else { return nil }
    let parts = components.path.split(separator: "/")
    guard parts.count == 2, parts[0] == "flows", let flow = Int(parts[1]),
          let card = components.queryItems?.first(where: { $0.name == "card" })?.value.flatMap(Int.init) else { return nil }
    return (flow, card)
}
