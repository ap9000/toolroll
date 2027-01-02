import Foundation

public struct NewDomainLead: Encodable, Sendable {
    public let name, idempotencyKey: String
    public let projects: [String]
    public let preset, focus, instructions: String?

    public init(name: String, projects: [String], idempotencyKey: String, preset: String? = nil,
                focus: String? = nil, instructions: String? = nil) {
        self.name = name
        self.projects = projects
        self.idempotencyKey = idempotencyKey
        self.preset = preset
        self.focus = focus
        self.instructions = instructions
    }
}

public struct DomainMessage: Encodable, Sendable, Equatable {
    public let leadId, conversationId, text, idempotencyKey: String

    public init(leadId: String, conversationId: String, text: String, idempotencyKey: String) {
        self.leadId = leadId
        self.conversationId = conversationId
        self.text = text
        self.idempotencyKey = idempotencyKey
    }
}

public struct DomainReceipt: Decodable, Sendable {
    public let messageId: Int
    public let status: String
}

public struct DomainChat: Decodable, Sendable {
    public struct Room: Decodable, Sendable, Identifiable {
        public let id, leadId, title, visibility: String
        public let projects: [String]
    }
    public struct Message: Decodable, Sendable, Identifiable {
        public let id: Int
        public let author, role, text, status: String
        public let error: String?
    }
    public struct Authorization: Decodable, Sendable {
        public let enabled: Bool
        public let waitingReason, termsDigest, provider, model: String?
        public let dailyTurns: Int?
        public let weeklyCeilingUsd, conversationCeilingUsd: Double?
    }

    public let selected: Room?
    public let conversations: [Room]
    public let messages: [Message]
    public let truncated, canSend: Bool
    public let chatAuthorization: Authorization?

    public func checked(leadId: String, conversationId: String?) throws -> Self {
        guard let selected else {
            guard conversationId == nil, messages.isEmpty, !canSend else { throw URLError(.cannotParseResponse) }
            return self
        }
        guard selected.leadId == leadId, !selected.projects.isEmpty,
              conversationId == nil || selected.id == conversationId,
              conversations.contains(where: { $0.id == selected.id && $0.leadId == leadId })
        else { throw URLError(.cannotParseResponse) }
        return self
    }
}
