import struct ToolrollShared.AlertTarget
import struct ToolrollShared.WorkflowProgress
import Foundation
import struct ToolrollShared.FeedbackNote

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
        public let reply: Bool

        private enum CodingKeys: String, CodingKey { case entry, title, summary, person, mine, options, reply }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            entry = try c.decode(Int.self, forKey: .entry)
            title = try c.decode(String.self, forKey: .title)
            summary = try c.decode(String.self, forKey: .summary)
            person = try c.decode(String.self, forKey: .person)
            mine = try c.decode(Bool.self, forKey: .mine)
            options = try c.decode([Option].self, forKey: .options)
            reply = try c.decodeIfPresent(Bool.self, forKey: .reply) ?? true
        }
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
    public let entry: Int?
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
    public let progress: WorkflowProgress?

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
    case decide
    case choose(FlowDecisionCard.Choose)
    case reply(FlowDecisionCard.Choose)
    case elsewhere(String)
    case none
}

public enum FlowDecision: String, Sendable {
    case approve
    case sendBack = "send-back"
}

extension ToolrollClient {
    public func fetchFlowDecisionView(flowId: Int, card: Int? = nil) async throws -> FlowDecisionView {
        try await send(try makeRequest(path: "/flows/\(flowId)?format=json" + (card.map { "&card=\($0)" } ?? "")), as: FlowDecisionView.self)
    }

    public func decideFlowCard(flowId: Int, cardId: Int, entry: Int?, decision: FlowDecision, note: String?, draft: String?) async throws -> String {
        var fields: [(String, String)] = [("decision", decision.rawValue)]
        if let entry { fields.append(("entry", String(entry))) }
        if let note = FeedbackNote(note ?? "").optionalText { fields.append(("note", note)) }
        if let draft { fields.append(("draft", draft)) }
        return try await sendFormAct(path: "/flows/\(flowId)/cards/\(cardId)/decide", fields: fields,
                                     defaultDone: decision == .approve ? "Approved." : "Sent back.")
    }

    public func chooseFlowCard(flowId: Int, cardId: Int, entry: Int, option: FlowDecisionCard.Choose.Option?, reply: String?) async throws -> String {
        var fields: [(String, String)] = [("entry", String(entry))]
        if let option {
            fields.append(("choice", String(option.choice)))
            fields.append(("label", option.label))
        } else if let reply {
            fields.append(("note", FeedbackNote(reply).text))
        }
        return try await sendFormAct(path: "/flows/\(flowId)/cards/\(cardId)/choose", fields: fields, defaultDone: "Sent.")
    }
}

public func flowCardRef(href: String?) -> (flow: Int, card: Int)? {
    AlertTarget.cardReference(href)
}

import struct ToolrollShared.StepFinish

extension ToolrollClient {
    public func mergeResult(task: String, shown: StepFinish, password: String) async throws -> String {
        guard Self.validFiledTaskId(task), shown.step == "merge", shown.canMerge == true,
              let run = shown.run, shown.pr != nil, !password.isEmpty else {
            throw ToolrollClientError.refused("Review the pull request and confirm your password.")
        }
        var fields = [("run", String(run)), ("token", password)]
        if shown.anyway != nil { fields.append(("anyway", "1")) }
        return try await sendFormAct(path: "/t/\(task)/merge", fields: fields, defaultDone: "Merged.")
    }
}
