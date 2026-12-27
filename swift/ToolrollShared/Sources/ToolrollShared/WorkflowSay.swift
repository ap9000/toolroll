import Foundation

/// A step in someone's words, for Toolroll to turn into a block (src/workflow-try.ts).
public struct WorkflowAsk: Encodable, Sendable, Equatable {
    public let workflow: WorkflowInput
    public let said: String
    /// The step it follows, by the setting that leads on from it. Nil is the start.
    public let after: String?
    public let link: String
    /// The answer this changes, or whose question it answers.
    public let earlier: String?

    public static let longest = 1_000

    public init(workflow: WorkflowInput, said: String, spot: WorkflowEdit.Spot, earlier: String? = nil) {
        self.workflow = workflow
        self.said = said
        after = spot.after
        link = spot.link
        self.earlier = earlier
    }

    private enum CodingKeys: String, CodingKey { case workflow, said, after, link, earlier }

    public func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(workflow, forKey: .workflow)
        try fields.encode(said, forKey: .said)
        try fields.encode(after, forKey: .after)
        try fields.encode(link, forKey: .link)
        try fields.encodeIfPresent(earlier, forKey: .earlier)
    }
}

/// Reads an answer, or ends it.
public struct WorkflowAskRead: Encodable, Sendable {
    public let id: String
    public var stop: Bool?
    public init(id: String, stop: Bool? = nil) {
        self.id = id
        self.stop = stop
    }
}

public struct WorkflowSaid: Decodable, Sendable, Equatable {
    /// One setting as it is for the example. `parts` is the text again, where some of it is Claude's own. `path` is where
    /// it is kept in the step, and `saved` how, where the example fills something in.
    public struct Shown: Decodable, Sendable, Equatable {
        public struct Part: Decodable, Sendable, Equatable {
            public let text: String
            public let added: Bool?
        }
        public let label, text: String
        public let path, saved: String?
        public let parts: [Part]?
        public let note: String?
    }
    public struct Block: Decodable, Sendable, Equatable {
        public let stage: WorkflowValue
        public let shown: [Shown]
    }
    public enum Answer: Sendable, Equatable {
        case working
        /// `example` says what the blocks are filled in from.
        case blocks([Block], example: String)
        case question(String, options: [String])
        /// `offers`: kinds that can be added with the same words instead.
        case cant(String, offers: [String])
    }
    public let id: String
    public let answer: Answer

    private enum CodingKeys: String, CodingKey { case id, state, example, blocks, said, options, offers }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        func said() throws -> String { try fields.decode(String.self, forKey: .said) }
        switch try fields.decode(String.self, forKey: .state) {
        case "working": answer = .working
        case "blocks": answer = .blocks(try fields.decode([Block].self, forKey: .blocks), example: try fields.decode(String.self, forKey: .example))
        case "question": answer = .question(try said(), options: try fields.decode([String].self, forKey: .options))
        case "cant": answer = .cant(try said(), offers: try fields.decodeIfPresent([String].self, forKey: .offers) ?? [])
        case let other: throw DecodingError.dataCorruptedError(forKey: .state, in: fields, debugDescription: other)
        }
    }

    public init(id: String, answer: Answer) {
        self.id = id
        self.answer = answer
    }
}

public enum WorkflowPlaced: Sendable {
    case fits(WorkflowEdit.Draft)
    case refused(String)
}

extension WorkflowOutline {
    /// The draft with these said steps put in one after the other, or why they can't be. The rules are an added block's own.
    public func placing(_ stages: [WorkflowValue], at spot: WorkflowEdit.Spot) -> WorkflowPlaced {
        var outline = self, spot = spot
        for stage in stages {
            guard let kind = edit.kind(of: stage), !kind.kind.isEmpty else { return .refused("Update Toolroll to use this step.") }
            var next = outline.draft
            let target = spot.after.map { outline.draft.step($0)?.target(spot.link) } ?? outline.draft.start
            guard outline.spots.contains(spot), next.add(kind, id: stage.id, after: spot.after, link: spot.link, said: stage) else {
                return .refused("Its place in the workflow is gone. Say it again.")
            }
            guard next.problems(notIn: outline, beside: [spot.after, target].compactMap { $0 }, new: stage.id).isEmpty else {
                return .refused(outline.consequence(of: next) ?? "It doesn’t fit here.")
            }
            outline = WorkflowOutline(edit, next)
            spot = outline.spots.first { $0.after == stage.id } ?? .init(after: stage.id, link: "next", label: "")
        }
        return .fits(outline.draft)
    }
}
