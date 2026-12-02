import Foundation

public enum NeedsOrder: String, CaseIterable, Identifiable, Sendable {
    case newest
    case oldest

    public var id: String { rawValue }
    public var title: String { self == .newest ? "Newest first" : "Oldest first" }

    public func sorted<T>(_ items: [T], at: (T) -> String?) -> [T] {
        items.enumerated().sorted { a, b in
            switch (at(a.element).flatMap { $0.isEmpty ? nil : $0 }, at(b.element).flatMap { $0.isEmpty ? nil : $0 }) {
            case let (x?, y?) where x != y: return self == .newest ? x > y : x < y
            case (.some, .none): return true
            case (.none, .some): return false
            default: return a.offset < b.offset
            }
        }.map(\.element)
    }
}
