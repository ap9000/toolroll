import Foundation

public struct HomePriority: Equatable, Sendable {
    public enum Hero: Equatable, Sendable {
        case card(String), running(Int), quiet
    }

    public let id: String
    private let rank: Int
    private let at: String

    public init(_ id: String, ask: String?, at: String?, question: Bool = false, blocked: Bool = false, review: Bool = false) {
        self.id = id
        self.at = at.flatMap { $0.isEmpty ? nil : $0 } ?? "~"
        if question || ["answer", "flow", "release"].contains(ask) { rank = 0 }
        else if ask == "approve" { rank = 1 }
        else if blocked || ask == "wrong" || ask == "failed" { rank = 2 }
        else if review || ask == "review" { rank = 3 }
        else { rank = 0 }
    }

    // The hero wins over the person's sort. Preserve that sort for the rest of the stack.
    public static func order(_ cards: [Self], running: Int) -> (hero: Hero, ids: [String]) {
        guard let first = cards.min(by: { ($0.rank, $0.at, $0.id) < ($1.rank, $1.at, $1.id) }) else {
            return (running > 0 ? .running(running) : .quiet, [])
        }
        var seen = Set([first.id])
        return (.card(first.id), [first.id] + cards.compactMap { seen.insert($0.id).inserted ? $0.id : nil })
    }
}
