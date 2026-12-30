import Foundation

public struct AlertTarget: Codable, Equatable, Identifiable, Sendable {
    public enum Place: String, Codable, CaseIterable, Sendable {
        case workflow, projects, project, sync, board, checkAgent, providers, models
        case integrations, sessions, backups, storage, updates, system, lead, spend
    }

    public let id: Int
    public let place: Place
    public let flow: Int?
    public let card: Int?
    public let project: String?

    public init(id: Int, place: Place, flow: Int? = nil, card: Int? = nil) {
        self.id = id
        self.place = place
        self.flow = flow
        self.card = card
        self.project = nil
    }

    public var cardPath: String? {
        guard place == .workflow, let flow, let card, flow > 0, card > 0 else { return nil }
        return "/flows/\(flow)?card=\(card)"
    }

    public static func cardReference(_ path: String?) -> (flow: Int, card: Int)? {
        guard let path, path.utf8.count <= 43, path.hasPrefix("/flows/"),
              case let ids = path.dropFirst(7).components(separatedBy: "?card="), ids.count == 2,
              let flow = Int(ids[0]), let card = Int(ids[1]), flow > 0, card > 0,
              path == "/flows/\(flow)?card=\(card)" else { return nil }
        return (flow, card)
    }
}

extension AlertTarget {
    /// A task notification has no Mac identifier. The same notification number can exist on another Mac.
    public struct TaskReply: Decodable, Sendable {
        public struct Destination: Decodable, Sendable {
            public enum About: String, Decodable, Sendable { case question, note, plan }
            public let id: Int
            public let task: String
            public let about: About
            public let target: Int
            public let settled: String?
        }

        private let destination: Destination?

        public init(from decoder: Decoder) throws {
            // An older Mac, an inaccessible task or a different kind of alert has no task destination.
            destination = try? Destination(from: decoder)
        }

        public func match(id: Int, task: String) -> Destination? {
            guard let destination, destination.id == id, destination.task == task, destination.target > 0 else { return nil }
            return destination
        }
    }
}
