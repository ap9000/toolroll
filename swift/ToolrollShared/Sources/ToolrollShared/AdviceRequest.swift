import Foundation

public struct AdviceInbox: Decodable, Sendable {
    public let result: [AdviceRequest]
}

public struct AdviceRequest: Decodable, Sendable, Identifiable {
    public struct Participant: Decodable, Sendable {
        public let name: String
        public let roomTitle: String?
    }
    public struct Brief: Decodable, Sendable {
        public let objective, currentState: String
        public let acceptance, constraints, refs: [String]
    }
    public let id, requestedBy, purpose, audienceNote: String
    public let source, destination: Participant
    public let projectIds: [String]
    public let brief: Brief
    public let taskId, resultId, candidateDigest: String?
    public let runId: Int?
}
