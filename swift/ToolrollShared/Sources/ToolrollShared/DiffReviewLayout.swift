import Foundation

public struct DiffLineKey: Hashable, Codable, Sendable {
    public let path: String
    public let side: String
    public let line: Int

    public init(path: String, side: String, line: Int) {
        self.path = path
        self.side = side
        self.line = line
    }

    public static func of(path: String, kind: DiffLineKind, oldLine: Int?, newLine: Int?) -> DiffLineKey? {
        switch kind {
        case .deletion: return oldLine.map { DiffLineKey(path: path, side: "old", line: $0) }
        case .addition, .context: return newLine.map { DiffLineKey(path: path, side: "new", line: $0) }
        default: return nil
        }
    }
}

public enum DiffDisplayMode: String, CaseIterable, Codable, Sendable, Identifiable {
    case unified
    case sideBySide

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .unified: return "Unified"
        case .sideBySide: return "Side by side"
        }
    }
}

public struct DiffRowLine: Equatable, Sendable, Identifiable {
    public let id: String
    public let kind: DiffLineKind
    public let text: String
    public let oldLine: Int?
    public let newLine: Int?
    public let words: [Range<Int>]
    public let tokens: [SyntaxToken]
    public let key: DiffLineKey?

    public init(
        id: String, kind: DiffLineKind, text: String, oldLine: Int?, newLine: Int?,
        words: [Range<Int>], tokens: [SyntaxToken], key: DiffLineKey?
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.oldLine = oldLine
        self.newLine = newLine
        self.words = words
        self.tokens = tokens
        self.key = key
    }

    public var primaryLineNumber: Int? {
        kind == .deletion ? oldLine : (newLine ?? oldLine)
    }

    public func targetLine(forOldSide old: Bool) -> Int? {
        switch kind {
        case .deletion: return old ? oldLine : nil
        case .addition: return old ? nil : newLine
        case .context: return old ? oldLine : newLine
        default: return nil
        }
    }
}

public enum DiffSideBySideRow: Equatable, Sendable, Identifiable {
    case header(id: String, text: String)
    case pair(id: String, left: DiffRowLine?, right: DiffRowLine?)
    case meta(DiffRowLine)
    case fold(id: String, hidden: Int)
    case gap(DiffGap)

    public var id: String {
        switch self {
        case .header(let id, _), .pair(let id, _, _), .fold(let id, _): return id
        case .meta(let line): return line.id
        case .gap(let gap): return gap.id
        }
    }
}

public struct DiffGap: Equatable, Sendable {
    public let id: String
    public let newRange: ClosedRange<Int>?
    public let from: Int
    public let count: Int
    public let delta: Int

    public init(id: String, newRange: ClosedRange<Int>?, from: Int, count: Int, delta: Int) {
        self.id = id
        self.newRange = newRange
        self.from = from
        self.count = count
        self.delta = delta
    }

    public var hidden: Int? { newRange.map { $0.count } }
}

public enum DiffRow: Equatable, Sendable, Identifiable {
    case header(id: String, text: String)
    case line(DiffRowLine)
    case fold(id: String, hidden: Int)
    case gap(DiffGap)

    public var id: String {
        switch self {
        case .header(let id, _), .fold(let id, _): return id
        case .line(let line): return line.id
        case .gap(let gap): return gap.id
        }
    }
}

public struct HunkRange: Equatable, Sendable {
    public let oldStart: Int
    public let oldCount: Int
    public let newStart: Int
    public let newCount: Int
    public let name: String

    public init?(header: String) {
        guard let match = header.firstMatch(of: #/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/#),
              let oldStart = Int(match.1), let newStart = Int(match.3) else { return nil }
        self.oldStart = oldStart
        self.oldCount = match.2.flatMap { Int($0) } ?? 1
        self.newStart = newStart
        self.newCount = match.4.flatMap { Int($0) } ?? 1
        self.name = String(match.5).trimmingCharacters(in: .whitespaces)
    }
}

public enum DiffReviewLayout {
    public static let foldAt = 10
    public static let foldKeep = 3

    public static func rows(
        body: ResultDiffFileBody,
        complete: Bool,
        unfolded: Set<String> = [],
        known: [Int: String] = [:],
        length: Int? = nil
    ) -> [DiffRow] {
        build(Input(body: body, complete: complete, unfolded: unfolded, known: known, length: length), previous: nil).rows
    }

    public struct Input: Sendable, Identifiable {
        public let id = UUID()
        let body: ResultDiffFileBody
        let complete: Bool
        let unfolded: Set<String>
        let known: [Int: String]
        let length: Int?

        public init(body: ResultDiffFileBody, complete: Bool, unfolded: Set<String> = [],
                    known: [Int: String] = [:], length: Int? = nil) {
            self.body = body
            self.complete = complete
            self.unfolded = unfolded
            self.known = known
            self.length = length
        }

        public func prepare(reusing previous: Prepared? = nil) async -> Prepared {
            DiffReviewLayout.build(self, previous: previous)
        }
    }

    fileprivate struct Boundary: Sendable {
        let hunk: UUID
        let count: Int
        let widest: Int
        let oldSide: SyntaxHighlighter
        let newSide: SyntaxHighlighter
        let end: (old: Int, new: Int)?
    }

    public struct Prepared: Sendable {
        public let revision: UUID
        public let rows: [DiffRow]
        public let widest: Int
        fileprivate let path: String
        fileprivate let gapsAllowed: Bool
        fileprivate let unfolded: Set<String>
        fileprivate let known: [Int: String]
        fileprivate let boundaries: [Boundary]
    }

    public static func displayWidth(_ text: String) -> Int {
        text.reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }
    }

    private static func build(_ input: Input, previous: Prepared?) -> Prepared {
        let body = input.body, complete = input.complete, unfolded = input.unfolded
        let known = input.known, length = input.length
        let path = body.path
        let language = SyntaxLanguage.of(path: path)
        var oldSide = SyntaxHighlighter(language: language)
        var newSide = SyntaxHighlighter(language: language)
        var rows: [DiffRow] = []
        var previousEnd: (old: Int, new: Int)? = nil
        let gapsAllowed = !body.meta.contains(where: { $0 == "+++ /dev/null" || $0.hasPrefix("deleted file mode") })

        var boundaries: [Boundary] = []
        var widest = 0
        if let previous, previous.path.utf8.elementsEqual(path.utf8), previous.gapsAllowed == gapsAllowed,
           previous.unfolded == unfolded, previous.known.count == known.count,
           previous.known.allSatisfy({ key, text in known[key]?.utf8.elementsEqual(text.utf8) == true }) {
            for (boundary, hunk) in zip(previous.boundaries, body.hunks) {
                guard boundary.hunk == hunk.id else { break }
                boundaries.append(boundary)
            }
            if let end = boundaries.last {
                rows = Array(previous.rows.prefix(end.count))
                widest = end.widest
                oldSide = end.oldSide
                newSide = end.newSide
                previousEnd = end.end
            }
        }

        func knownLines(_ range: ClosedRange<Int>, delta: Int, gapId: String, at fetchEnd: Bool) {
            let have = known.keys.filter { range.contains($0) }.sorted()
            var next = range.lowerBound
            func unread(_ upper: Int) {
                guard upper >= next else { return }
                let stretch = next...upper
                let nearEnd = !(upper == range.upperBound && !fetchEnd)
                rows.append(.gap(gapOf("\(gapId):\(stretch.lowerBound)", stretch, delta: delta, nearEnd: nearEnd)))
            }
            for n in have {
                unread(n - 1)
                let text = known[n]!
                widest = max(widest, displayWidth(text))
                let tokens = newSide.tokens(text)
                rows.append(.line(DiffRowLine(
                    id: "k:\(n)", kind: .context, text: text, oldLine: n + delta, newLine: n, words: [], tokens: tokens,
                    key: DiffLineKey(path: path, side: "new", line: n)
                )))
                next = n + 1
            }
            unread(range.upperBound)
        }

        for index in boundaries.count..<body.hunks.count {
            let hunk = body.hunks[index]
            let range = HunkRange(header: hunk.header)
            if gapsAllowed, let range, range.newStart > 0 {
                let gapStart = (previousEnd?.new ?? 1)
                let gapEnd = range.newStart - 1
                if gapEnd >= gapStart {
                    knownLines(gapStart...gapEnd, delta: range.oldStart - range.newStart, gapId: "gap:\(index)", at: true)
                }
            }
            if let range {
                if !range.name.isEmpty { rows.append(.header(id: "h:\(index)", text: range.name)) }
            } else {
                rows.append(.header(id: "h:\(index)", text: hunk.header))
            }
            let words = DiffWords.highlights(hunk.lines)
            var foldRuns: [(start: Int, end: Int)] = []
            var runStart: Int? = nil
            for (i, line) in hunk.lines.enumerated() {
                if line.kind == .context { if runStart == nil { runStart = i } } else if let start = runStart {
                    if i - start >= foldAt { foldRuns.append((start, i)) }
                    runStart = nil
                }
            }
            if let start = runStart, hunk.lines.count - start >= foldAt { foldRuns.append((start, hunk.lines.count)) }
            var i = 0
            while i < hunk.lines.count {
                let line = hunk.lines[i]
                if let run = foldRuns.first(where: { $0.start + foldKeep == i }), !unfolded.contains("f:\(index):\(run.start)") {
                    let hiddenEnd = run.end == hunk.lines.count ? run.end : run.end - foldKeep
                    let hidden = hiddenEnd - i
                    if hidden > 1 {
                        for skipped in hunk.lines[i..<hiddenEnd] {
                            if oldSide.inBlockComment == newSide.inBlockComment {
                                newSide.advanceCommentState(skipped.text)
                                oldSide = newSide
                            } else {
                                oldSide.advanceCommentState(skipped.text)
                                newSide.advanceCommentState(skipped.text)
                            }
                        }
                        rows.append(.fold(id: "f:\(index):\(run.start)", hidden: hidden))
                        i = hiddenEnd
                        continue
                    }
                }
                widest = max(widest, displayWidth(line.text))
                let tokens: [SyntaxToken]
                switch line.kind {
                case .deletion: tokens = oldSide.tokens(line.text)
                case .addition: tokens = newSide.tokens(line.text)
                case .context:
                    let sameState = oldSide.inBlockComment == newSide.inBlockComment
                    tokens = newSide.tokens(line.text)
                    if sameState {
                        oldSide = newSide
                    } else {
                        oldSide.advanceCommentState(line.text)
                    }
                default: tokens = []
                }
                rows.append(.line(DiffRowLine(
                    id: "l:\(index):\(i)", kind: line.kind, text: line.text, oldLine: line.oldLine, newLine: line.newLine,
                    words: words[i] ?? [], tokens: tokens, key: DiffLineKey.of(path: path, kind: line.kind, oldLine: line.oldLine, newLine: line.newLine)
                )))
                i += 1
            }
            if let range { previousEnd = (range.oldStart + range.oldCount, range.newStart + range.newCount) }
            boundaries.append(Boundary(hunk: hunk.id, count: rows.count, widest: widest,
                                       oldSide: oldSide, newSide: newSide, end: previousEnd))
        }
        if gapsAllowed, complete, let end = previousEnd, end.new > 0 {
            let delta = end.old - end.new
            if let count = length ?? body.lineCount {
                if count >= end.new { knownLines(end.new...count, delta: delta, gapId: "gap:end", at: false) }
            } else {
                let read = known.keys.filter { $0 >= end.new }.max()
                if let read { knownLines(end.new...read, delta: delta, gapId: "gap:end", at: false) }
                rows.append(.gap(DiffGap(id: "gap:below", newRange: nil, from: (read ?? end.new - 1) + 1, count: EngineAPIConstants.diffContextMax, delta: delta)))
            }
        }
        return Prepared(revision: input.id, rows: rows, widest: widest, path: path, gapsAllowed: gapsAllowed,
                        unfolded: unfolded, known: known, boundaries: boundaries)
    }

    public static func gapOf(_ id: String, _ range: ClosedRange<Int>, delta: Int, nearEnd: Bool) -> DiffGap {
        let count = min(range.count, EngineAPIConstants.diffContextMax)
        let from = nearEnd ? range.upperBound - count + 1 : range.lowerBound
        return DiffGap(id: id, newRange: range, from: from, count: count, delta: delta)
    }

    public static func sideBySideRows(from rows: [DiffRow]) -> [DiffSideBySideRow] {
        var result: [DiffSideBySideRow] = []
        var i = 0
        while i < rows.count {
            switch rows[i] {
            case .header(let id, let text):
                result.append(.header(id: id, text: text))
                i += 1
            case .fold(let id, let hidden):
                result.append(.fold(id: id, hidden: hidden))
                i += 1
            case .gap(let gap):
                result.append(.gap(gap))
                i += 1
            case .line(let line):
                if line.kind == .deletion || line.kind == .addition {
                    var deletions: [DiffRowLine] = []
                    var additions: [DiffRowLine] = []
                    while i < rows.count, case .line(let candidate) = rows[i], candidate.kind == .deletion {
                        deletions.append(candidate)
                        i += 1
                    }
                    while i < rows.count, case .line(let candidate) = rows[i], candidate.kind == .addition {
                        additions.append(candidate)
                        i += 1
                    }
                    let count = max(deletions.count, additions.count)
                    for offset in 0..<count {
                        let left = offset < deletions.count ? deletions[offset] : nil
                        let right = offset < additions.count ? additions[offset] : nil
                        let id = "sbs:\(left?.id ?? "_"):\(right?.id ?? "_")"
                        result.append(.pair(id: id, left: left, right: right))
                    }
                } else if line.kind == .context {
                    result.append(.pair(id: line.id, left: line, right: line))
                    i += 1
                } else {
                    result.append(.meta(line))
                    i += 1
                }
            }
        }
        return result
    }

    public static func matchingRowIDs(in rows: [DiffRow], query: String) -> [String] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return [] }
        return rows.compactMap { row in
            guard case .line(let line) = row else { return nil }
            return line.text.localizedCaseInsensitiveContains(needle) ? line.id : nil
        }
    }

    public static func matchingRowIDs(in rows: [DiffSideBySideRow], query: String) -> [String] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return [] }
        return rows.compactMap { row in
            switch row {
            case .pair(let id, let left, let right):
                let leftHit = left?.text.localizedCaseInsensitiveContains(needle) == true
                let rightHit = right?.text.localizedCaseInsensitiveContains(needle) == true
                return (leftHit || rightHit) ? id : nil
            case .meta(let line):
                return line.text.localizedCaseInsensitiveContains(needle) ? line.id : nil
            default:
                return nil
            }
        }
    }

    public static func hunkAnchorIDs(in rows: [DiffRow]) -> [String] {
        var anchors: [String] = []
        var inChangeCluster = false
        for row in rows {
            switch row {
            case .line(let line) where line.kind == .addition || line.kind == .deletion:
                if !inChangeCluster {
                    anchors.append(line.id)
                    inChangeCluster = true
                }
            default:
                inChangeCluster = false
            }
        }
        return anchors
    }

    public static func hunkAnchorIDs(in rows: [DiffSideBySideRow]) -> [String] {
        var anchors: [String] = []
        var inChangeCluster = false
        for row in rows {
            switch row {
            case .pair(let id, let left, let right) where left?.kind == .deletion || right?.kind == .addition:
                if !inChangeCluster {
                    anchors.append(id)
                    inChangeCluster = true
                }
            default:
                inChangeCluster = false
            }
        }
        return anchors
    }
}
