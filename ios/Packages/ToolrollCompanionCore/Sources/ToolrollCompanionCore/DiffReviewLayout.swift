import Foundation

/// Which line a comment is on: a line as the result left it (`new`, added or unchanged) or a removed line (`old`).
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

/// One drawn line of a file's review.
public struct DiffRowLine: Equatable, Sendable, Identifiable {
    public let id: String
    public let kind: DiffLineKind
    public let text: String
    public let oldLine: Int?
    public let newLine: Int?
    /// Word-level changes (UTF-16 ranges) when this line pairs with another.
    public let words: [Range<Int>]
    public let tokens: [SyntaxToken]
    public let key: DiffLineKey?
}

/// Unchanged lines the review doesn't show yet. `newRange`: the hidden lines as the result has them (nil: how many lie
/// below the last change isn't known until the Mac is asked). `fetch`: the lines one "Show" asks for (nearest the change).
public struct DiffGap: Equatable, Sendable {
    public let id: String
    public let newRange: ClosedRange<Int>?
    public let from: Int
    public let count: Int
    /// Old line = new line + delta for lines in this gap.
    public let delta: Int

    public var hidden: Int? { newRange.map { $0.count } }
}

public enum DiffRow: Equatable, Sendable, Identifiable {
    case header(id: String, text: String)
    case line(DiffRowLine)
    /// A long unchanged stretch inside a change, folded (tap to show).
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

/// The parsed numbers of a hunk header (`@@ -a,b +c,d @@ name`).
public struct HunkRange: Equatable, Sendable {
    public let oldStart: Int
    public let oldCount: Int
    public let newStart: Int
    public let newCount: Int
    public let name: String

    public init?(header: String) {
        guard let match = header.firstMatch(of: /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/),
              let oldStart = Int(match.1), let newStart = Int(match.3) else { return nil }
        self.oldStart = oldStart
        self.oldCount = match.2.flatMap { Int($0) } ?? 1
        self.newStart = newStart
        self.newCount = match.4.flatMap { Int($0) } ?? 1
        self.name = String(match.5).trimmingCharacters(in: .whitespaces)
    }
}

public enum DiffReviewLayout {
    /// Unchanged runs inside a change at least this long are folded, keeping `foldKeep` lines each side.
    public static let foldAt = 10
    public static let foldKeep = 3

    /// The rows of one file: hunks with syntax tokens and word changes, long unchanged runs folded unless `unfolded`,
    /// and the unchanged lines between and around hunks as gaps, with any of them already read (`known`, new line →
    /// text) drawn as ordinary unchanged lines. `complete`: every part has arrived (only then is the end of the file
    /// placed). `length`: the file's length at the result when a read of its lines said it.
    public static func rows(body: ResultDiffFileBody, complete: Bool, unfolded: Set<String> = [], known: [Int: String] = [:], length: Int? = nil) -> [DiffRow] {
        let path = body.path
        let language = SyntaxLanguage.of(path: path)
        var oldSide = SyntaxHighlighter(language: language)
        var newSide = SyntaxHighlighter(language: language)
        var rows: [DiffRow] = []
        var previousEnd: (old: Int, new: Int)? = nil
        let gapsAllowed = !body.meta.contains(where: { $0 == "+++ /dev/null" || $0.hasPrefix("deleted file mode") })

        func knownLines(_ range: ClosedRange<Int>, delta: Int, gapId: String, at fetchEnd: Bool) {
            // Lines already read in this stretch, drawn in place; every stretch still unread between them is its own gap,
            // read from the side nearest what is shown (a read can come back cut short, so unread lines can sit anywhere).
            let have = known.keys.filter { range.contains($0) }.sorted()
            var next = range.lowerBound
            func unread(_ upper: Int) {
                guard upper >= next else { return }
                let stretch = next...upper
                // From its end unless it is the bottom of the stretch below the last change (nothing shown under it).
                let nearEnd = !(upper == range.upperBound && !fetchEnd)
                rows.append(.gap(gapOf("\(gapId):\(stretch.lowerBound)", stretch, delta: delta, nearEnd: nearEnd)))
            }
            for n in have {
                unread(n - 1)
                let text = known[n]!
                let tokens = newSide.tokens(text)
                rows.append(.line(DiffRowLine(id: "k:\(n)", kind: .context, text: text, oldLine: n + delta, newLine: n, words: [], tokens: tokens,
                                              key: DiffLineKey(path: path, side: "new", line: n))))
                next = n + 1
            }
            unread(range.upperBound)
        }

        for (index, hunk) in body.hunks.enumerated() {
            let range = HunkRange(header: hunk.header)
            if gapsAllowed, let range, range.newStart > 0 {
                let gapStart = (previousEnd?.new ?? 1)
                let gapEnd = range.newStart - 1
                if gapEnd >= gapStart {
                    knownLines(gapStart...gapEnd, delta: range.oldStart - range.newStart, gapId: "gap:\(index)", at: true)
                }
            }
            // The enclosing function or type, when the patch names one (an unreadable header is shown as it is).
            if let range {
                if !range.name.isEmpty { rows.append(.header(id: "h:\(index)", text: range.name)) }
            } else {
                rows.append(.header(id: "h:\(index)", text: hunk.header))
            }
            let words = DiffWords.highlights(hunk.lines)
            // Unchanged runs to fold.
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
                        // Keep the highlighters' state as if the folded lines were read.
                        for skipped in hunk.lines[i..<hiddenEnd] { _ = oldSide.tokens(skipped.text); _ = newSide.tokens(skipped.text) }
                        rows.append(.fold(id: "f:\(index):\(run.start)", hidden: hidden))
                        i = hiddenEnd
                        continue
                    }
                }
                let tokens: [SyntaxToken]
                switch line.kind {
                case .deletion: tokens = oldSide.tokens(line.text)
                case .addition: tokens = newSide.tokens(line.text)
                case .context:
                    tokens = newSide.tokens(line.text)
                    _ = oldSide.tokens(line.text)
                default: tokens = []
                }
                rows.append(.line(DiffRowLine(id: "l:\(index):\(i)", kind: line.kind, text: line.text, oldLine: line.oldLine, newLine: line.newLine,
                                              words: words[i] ?? [], tokens: tokens, key: DiffLineKey.of(path: path, kind: line.kind, oldLine: line.oldLine, newLine: line.newLine))))
                i += 1
            }
            if let range { previousEnd = (range.oldStart + range.oldCount, range.newStart + range.newCount) }
        }
        // Below the last change: placed once the file's length is known (from the patch, or from a read below it).
        if gapsAllowed, complete, let end = previousEnd, end.new > 0 {
            let delta = end.old - end.new
            if let count = length ?? body.lineCount {
                if count >= end.new { knownLines(end.new...count, delta: delta, gapId: "gap:end", at: false) }
            } else {
                let read = known.keys.filter { $0 >= end.new }.max()
                if let read { knownLines(end.new...read, delta: delta, gapId: "gap:end", at: false) }
                rows.append(.gap(DiffGap(id: "gap:below", newRange: nil, from: (read ?? end.new - 1) + 1, count: WorkLimits.contextLines, delta: delta)))
            }
        }
        return rows
    }

    /// A gap's next read: at most WorkLimits.contextLines, the ones nearest the change (`nearEnd`: the stretch's end).
    static func gapOf(_ id: String, _ range: ClosedRange<Int>, delta: Int, nearEnd: Bool) -> DiffGap {
        let count = min(range.count, WorkLimits.contextLines)
        let from = nearEnd ? range.upperBound - count + 1 : range.lowerBound
        return DiffGap(id: id, newRange: range, from: from, count: count, delta: delta)
    }
}
