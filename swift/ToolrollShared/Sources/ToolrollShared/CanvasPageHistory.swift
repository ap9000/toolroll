import Foundation

public struct CanvasPageHistory: Decodable, Sendable {
    public struct Version: Decodable, Sendable, Identifiable {
        public let ref, commit, committedAt, author: String
        public let deleted: Bool
        public var id: String { ref }
        public var label: String {
            let date = (try? Date(committedAt, strategy: .iso8601))?.formatted(date: .abbreviated, time: .omitted)
            return (date ?? committedAt) + " · " + commit.prefix(8) + (deleted ? " (deleted)" : "")
        }
    }

    public let state: String
    public var entries: [Version]?
    public var next: String?
    public var limited: Bool?
    public var ref, title, body: String?

    public init(state: String) { self.state = state }

    public func document(for selection: String) throws -> (title: String, body: String) {
        guard state == "version", ref == selection, let title, let body,
              (title.utf8.count + body.utf8.count) <= 256 * 1024 else { throw Failure(state) }
        return (title, body)
    }

    public struct Failure: Error {
        public let code: String
        public init(_ code: String) { self.code = code }
    }
}

public extension CanvasPageHistory {
    /// Synthetic receipts for the demo and the native window harness.
    static func demo(_ reference: String) -> Self {
        let revisions = [
            ("cccc3333", "Checkout", "Confirm the amount charged."),
            ("bbbb2222", "Discount totals", "Show savings beside each item."),
            ("aaaa1111", "First receipt", "List discounts below the total.")
        ]
        if reference == "list" {
            var result = Self(state: "list")
            result.entries = revisions.enumerated().map { index, revision in
                Version(ref: revision.0, commit: String(repeating: revision.0, count: 5),
                        committedAt: "2026-12-2\(3-index)T09:00:00Z", author: "Demo", deleted: false)
            }
            return result
        }
        guard let revision = revisions.first(where: { $0.0 == reference }) else { return Self(state: "expired") }
        var result = Self(state: "version")
        result.ref = reference
        result.title = revision.1
        result.body = revision.2
        return result
    }
}
