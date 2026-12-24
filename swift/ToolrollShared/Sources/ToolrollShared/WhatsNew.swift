import Foundation

public typealias NoteText = [NotePart]

/// Plain strings and single-key objects on the wire. Ignore future part kinds without losing their neighbours.
public enum NotePart: Codable, Equatable, Sendable {
    case plain(String)
    case code(String)
    case strong(NoteText)
    case unknown

    private enum Keys: String, CodingKey { case code, strong }

    public init(from decoder: Decoder) throws {
        if let text = try? decoder.singleValueContainer().decode(String.self) {
            self = .plain(text)
        } else if let object = try? decoder.container(keyedBy: Keys.self) {
            if let code = try object.decodeIfPresent(String.self, forKey: .code) {
                self = .code(code)
            } else if let parts = try object.decodeIfPresent(NoteText.self, forKey: .strong) {
                self = .strong(parts)
            } else {
                self = .unknown
            }
        } else {
            self = .unknown
        }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .plain(let text):
            var value = encoder.singleValueContainer()
            try value.encode(text)
        case .code(let text):
            var object = encoder.container(keyedBy: Keys.self)
            try object.encode(text, forKey: .code)
        case .strong(let parts):
            var object = encoder.container(keyedBy: Keys.self)
            try object.encode(parts, forKey: .strong)
        case .unknown:
            var value = encoder.singleValueContainer()
            try value.encodeNil()
        }
    }
}

/// Only append a matching page in descending day order. A failed load leaves the cursor available for retry.
public struct WhatsNewFeed: Sendable {
    public enum PagingError: Error { case unexpectedPage }
    public private(set) var days: [UpdateDay] = []
    public private(set) var earlier: String?
    public private(set) var currentYear: Int?

    public init() {}

    public mutating func append(_ page: WhatsNew) throws {
        guard page.before == earlier, days.isEmpty || earlier != nil else { throw PagingError.unexpectedPage }
        var previous = earlier
        for day in page.days {
            if let previous, day.date >= previous { throw PagingError.unexpectedPage }
            previous = day.date
        }
        if let next = page.earlier, next != page.days.last?.date { throw PagingError.unexpectedPage }
        days += page.days
        earlier = page.earlier
        currentYear = page.currentYear ?? currentYear
    }
}
