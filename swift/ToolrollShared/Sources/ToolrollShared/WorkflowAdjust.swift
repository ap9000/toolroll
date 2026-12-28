import Foundation

/// A change to a saved workflow in someone's words, for Toolroll to make and show (src/workflow-adjust.ts).
public struct WorkflowAdjustAsk: Encodable, Sendable, Equatable {
    struct Target: Encodable, Sendable, Equatable { let project, id: String; let revision: Int; let stamp: String }
    let workflow: Target
    public let said: String
    /// Where the person is, for a time they say without a place.
    public let zone: String
    /// The answer this changes, or whose question it answers.
    public let earlier: String?

    public init(_ edit: WorkflowEdit, said: String, zone: String = TimeZone.current.identifier, earlier: String? = nil) {
        workflow = Target(project: edit.project, id: edit.id, revision: edit.revision, stamp: edit.intent?.stamp ?? "")
        (self.said, self.zone, self.earlier) = (said, zone, earlier)
    }
}

/// Reads an answer, ends it, or sends a change that needs the Mac on to it.
public struct WorkflowAdjustRead: Encodable, Sendable, Equatable {
    public enum Act: String, Encodable, Sendable { case stop, send }
    public let id: String
    public let act: Act?
    public init(id: String, act: Act? = nil) { (self.id, self.act) = (id, act) }
}

public struct WorkflowAdjusted: Decodable, Sendable, Equatable {
    /// What would change, in full. `taps` are saved on a tap and `signed` with the passkey. With neither it is for the Mac.
    public struct Proposal: Decodable, Sendable, Equatable {
        public struct Row: Decodable, Sendable, Equatable { public let label, text: String }
        public let rows: [Row]
        public let taps: [WorkflowTap]?
        public let signed: WorkflowInput?
        public let said: String?
        public var needsMac: Bool { taps == nil && signed == nil }
    }
    public enum Answer: Sendable, Equatable {
        case working
        case question(String, options: [String])
        case cant(String)
        case proposal(Proposal)
        case sent(String)
    }
    public let id: String
    public let answer: Answer

    private enum CodingKeys: String, CodingKey { case id, state, said, options }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        func said() throws -> String { try fields.decode(String.self, forKey: .said) }
        switch try fields.decode(String.self, forKey: .state) {
        case "working": answer = .working
        case "question": answer = .question(try said(), options: try fields.decode([String].self, forKey: .options))
        case "cant": answer = .cant(try said())
        case "proposal": answer = .proposal(try Proposal(from: decoder))
        case "sent": answer = .sent(try said())
        case let other: throw DecodingError.dataCorruptedError(forKey: .state, in: fields, debugDescription: other)
        }
    }

    public init(id: String, answer: Answer) { (self.id, self.answer) = (id, answer) }
}
