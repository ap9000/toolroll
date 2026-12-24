import Foundation

public struct LeadPageRef: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let latest: Bool
    public let options: Bool
    public let revision: Int
    public init(id: Int, latest: Bool, options: Bool, revision: Int = 1) {
        self.id = id
        self.latest = latest
        self.options = options
        self.revision = revision
    }
}

public struct LeadPageBatch: Codable, Sendable {
    public var cards: [LeadPage]
    public var canEdit: Bool?
    public init(cards: [LeadPage], canEdit: Bool = false) {
        self.cards = cards
        self.canEdit = canEdit
    }
}

public struct LeadPage: Codable, Identifiable, Hashable, Sendable {
    public let id: Int
    public let deleted: Bool?
    public let latest: Bool?
    public let project: String?
    public let slug: String?
    public var title: String?
    public let action: String?
    public let actor: String?
    public let at: String?
    public var chosenOption: String?
    public var options: [CanvasPageOption]?

    public static let examples: [LeadPage] = (1...3).map { id in
        LeadPage(id: id, deleted: nil, latest: id != 2, project: "demo-shop",
                 slug: id == 1 ? "refunds" : "discounts",
                 title: id == 1 ? "Refund policy" : "How should we round discounts?",
                 action: ["Created", "Updated Discounts", "Updated Discounts and Refunds"][id - 1],
                 actor: "Lead", at: "2026-12-21T18:1\(id):00.000Z", chosenOption: id == 1 ? nil : "B",
                 options: id == 1 ? [] : [.init(key: "A", title: "Per item"), .init(key: "B", title: "Per order")])
    }

    public static let taskExamples = [
        ("Check receipts", "Queued"), ("Plan returns", "Planning"), ("Import orders", "Waiting"),
        ("Update checkout", "Building"), ("Review refunds", "Needs you"), ("Release notes", "Ready"),
        ("Sync inventory", "Failed"), ("Archive receipts", "Stopped"), ("Fix totals", "Done")
    ]
}
