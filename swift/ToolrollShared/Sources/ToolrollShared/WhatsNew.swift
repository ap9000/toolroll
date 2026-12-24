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
            if let code = try? object.decode(String.self, forKey: .code) {
                self = .code(code)
            } else if let parts = try? object.decode(NoteText.self, forKey: .strong) {
                self = .strong(parts)
            } else {
                self = .unknown
            }
        } else {
            self = .unknown
        }
    }

    fileprivate var hasText: Bool {
        switch self {
        case .plain(let text), .code(let text): !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .strong(let parts): parts.contains(where: \.hasText)
        case .unknown: false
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

private extension NoteItem {
    var hasText: Bool {
        title?.contains(where: \.hasText) == true || sentence.contains(where: \.hasText)
    }
}

/// Only append a matching page in descending version order. A failed load leaves the cursor available for retry.
public struct WhatsNewFeed: Sendable {
    public enum Phase: Sendable { case loading, ready, failed, unsupported }
    public private(set) var phase = Phase.loading
    public enum PagingError: Error { case unexpectedPage }
    public private(set) var versions: [UpdateVersion] = []
    public private(set) var earlier: String?
    public private(set) var currentYear: Int?

    public init() {}

    public mutating func beginLoading() { phase = .loading }

    @MainActor
    public func loaded(using fetch: @MainActor (String?) async throws -> WhatsNew?) async -> Self {
        var next = self
        do {
            guard let page = try await fetch(earlier) else {
                next.phase = .unsupported
                return next
            }
            try next.append(page)
        } catch {
            next.phase = .failed
        }
        return next
    }

    public mutating func append(_ page: WhatsNew) throws {
        guard page.before == earlier, versions.isEmpty || earlier != nil else { throw PagingError.unexpectedPage }
        var previous = earlier
        for entry in page.versions {
            guard entry.version.wholeMatch(of: /[0-9]+\.[0-9]+\.[0-9]+/) != nil else { throw PagingError.unexpectedPage }
            if let previous, entry.version.compare(previous, options: .numeric) != .orderedAscending {
                throw PagingError.unexpectedPage
            }
            previous = entry.version
        }
        if let next = page.earlier, next != page.versions.last?.version { throw PagingError.unexpectedPage }
        versions += page.versions.compactMap { entry in
            let actions = entry.actions.filter(\.hasText)
            let additions = entry.additions.filter(\.hasText)
            let improvements = entry.improvements.filter(\.hasText)
            guard !actions.isEmpty || !additions.isEmpty || !improvements.isEmpty else { return nil }
            return UpdateVersion(version: entry.version, date: entry.date, actions: actions,
                                 additions: additions, improvements: improvements)
        }
        phase = .ready
        earlier = page.earlier
        currentYear = page.currentYear ?? currentYear
    }
}
