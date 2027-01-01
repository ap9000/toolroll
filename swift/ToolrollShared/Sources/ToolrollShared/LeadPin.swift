import Foundation

/// One account's shortcut. Only browser sessions receive the personal thread's project or task scope.
public struct LeadPin: Decodable, Sendable, Equatable, Identifiable {
    public struct Scope: Decodable, Sendable, Equatable {
        public let kind: String
        public let key: String
    }
    public let leadId: String
    public let name: String
    public let status: String?
    public let thread: Int?
    public let scope: Scope?
    public let shape, color, accessory, domain: String?
    public var id: String { leadId }
    public var personal: Bool { thread != nil || leadId.hasPrefix("lead:") }

    private enum CodingKeys: String, CodingKey {
        case leadId, name, status, thread, scope
        case shape = "avatar_shape", color = "avatar_color", accessory = "avatar_accessory", domain = "domain_summary"
    }

    public init(id: String, name: String) {
        leadId = id
        self.name = name
        status = nil
        thread = nil
        scope = nil
        shape = nil
        color = nil
        accessory = nil
        domain = nil
    }
}

public struct LeadPins: Decodable, Sendable {
    public let pins: [LeadPin]
}
