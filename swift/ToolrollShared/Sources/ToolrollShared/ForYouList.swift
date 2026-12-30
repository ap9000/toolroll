import Foundation

public extension ForYou {
    /// The number beside the list below the groups: every item but the groups and the rows a screen draws apart, never
    /// less than the rows it shows.
    func others(apart: Int = 0, shown: Int) -> Int { max(shown, count - groups.count - apart) }
}

/// One line of a group as a screen draws it.
public enum ForYouItem: Identifiable, Equatable, Sendable {
    case head
    case fold(String, open: Bool)
    case row(ForYouRow)
    case seeAll(String)
    case more(NeedAction)

    public var id: String {
        switch self {
        case .head: "head"
        case .fold: "fold"
        case .row(let row): "row:" + row.id
        case .seeAll: "all"
        case .more: "more"
        }
    }
}

/// Which lists are open. The screen keeps it by group, so a refresh or a scroll never folds one away.
public struct ForYouFolds: Equatable, Sendable {
    private var open: [String: Bool] = [:]
    private var all: Set<String> = []

    public init() {}

    /// A list starts as the engine sends it, then stays as the person left it.
    public mutating func keep(_ groups: [ForYouGroup]) {
        for group in groups where open[group.id] == nil {
            if let waiting = group.waiting { open[group.id] = waiting.open }
        }
    }

    public mutating func toggle(_ group: ForYouGroup) { open[group.id] = !isOpen(group) }
    public mutating func showAll(_ group: ForYouGroup) { all.insert(group.id) }

    public func isOpen(_ group: ForYouGroup) -> Bool { open[group.id] ?? group.waiting?.open ?? false }

    public func items(_ group: ForYouGroup) -> [ForYouItem] {
        guard let waiting = group.waiting else { return [.head] }
        let rows = waiting.rows.map(ForYouItem.row)
        guard let labels = waiting.labels else { return [.head] + rows }
        let shown = isOpen(group), whole = all.contains(group.id) || waiting.seeAll == nil
        let fold = ForYouItem.fold(shown ? labels.open : labels.closed, open: shown)
        guard shown else { return [.head, fold] }
        return [.head, fold] + (whole ? rows : Array(rows.prefix(waiting.first)))
            + (whole ? waiting.more.map { [.more($0)] } ?? [] : waiting.seeAll.map { [.seeAll($0)] } ?? [])
    }
}

/// Where one of the engine's own addresses goes in an app.
public enum EngineLink: Equatable, Sendable {
    case task(String)
    case queued

    public init?(_ href: String?) {
        guard let href, let parts = URLComponents(string: href), parts.host == nil else { return nil }
        let path = parts.percentEncodedPath.split(separator: "/")
        if path.count == 2, path[0] == "t", let id = String(path[1]).removingPercentEncoding {
            self = .task(id)
        } else if path.isEmpty, parts.queryItems?.contains(where: { $0.name == "view" && $0.value == "queued" }) == true {
            self = .queued
        } else {
            return nil
        }
    }
}

public extension [LinkedWords] {
    var words: String { map(\.text).joined() }
}

public extension NeedRow {
    /// What is asked, without how long ago. When it changes, details read for the earlier ask may no longer hold.
    var asked: String {
        [at, ask?.rawValue, action?.href, line, question.map { String($0.id) }].map { $0 ?? "" }.joined(separator: "\n")
    }
}
