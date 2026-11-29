import Foundation

/// Word-level changes inside a changed line: a run of removed lines followed by a run of added lines is paired line by
/// line, and each pair is compared by words (letters and digits, single punctuation, runs of spaces), so the stretch
/// that actually changed stands out. A pair too different to read as an edit (under a third in common) is left whole.
public enum DiffWords {
    /// UTF-16 ranges that changed in each line of a pair.
    public struct Pair: Equatable, Sendable {
        public let removed: [Range<Int>]
        public let added: [Range<Int>]
    }

    /// The longest line compared (longer pairs are left whole).
    public static let maxLineLength = 600

    /// Words of a line with their UTF-16 ranges.
    static func words(_ text: String) -> [(word: Substring, range: Range<Int>)] {
        var out: [(Substring, Range<Int>)] = []
        var offset = 0
        var index = text.startIndex
        while index < text.endIndex {
            let start = index
            let first = text[index]
            func kind(_ c: Character) -> Int { c.isLetter || c.isNumber || c == "_" ? 0 : c.isWhitespace ? 1 : 2 }
            let k = kind(first)
            index = text.index(after: index)
            if k != 2 {
                while index < text.endIndex, kind(text[index]) == k { index = text.index(after: index) }
            }
            let word = text[start..<index]
            let length = word.utf16.count
            out.append((word, offset..<(offset + length)))
            offset += length
        }
        return out
    }

    /// The changed ranges of one removed/added pair, or nil when the lines share too little to read as an edit.
    public static func compare(removed: String, added: String) -> Pair? {
        guard removed.utf16.count <= maxLineLength, added.utf16.count <= maxLineLength, removed != added else { return nil }
        let a = words(removed), b = words(added)
        guard !a.isEmpty, !b.isEmpty else { return nil }
        // Longest common subsequence of words.
        var table = Array(repeating: Array(repeating: 0, count: b.count + 1), count: a.count + 1)
        for i in stride(from: a.count - 1, through: 0, by: -1) {
            for j in stride(from: b.count - 1, through: 0, by: -1) {
                table[i][j] = a[i].word == b[j].word ? table[i + 1][j + 1] + 1 : max(table[i + 1][j], table[i][j + 1])
            }
        }
        var keepA = Set<Int>(), keepB = Set<Int>()
        var i = 0, j = 0
        while i < a.count, j < b.count {
            if a[i].word == b[j].word { keepA.insert(i); keepB.insert(j); i += 1; j += 1 }
            else if table[i + 1][j] >= table[i][j + 1] { i += 1 } else { j += 1 }
        }
        let common = keepA.reduce(0) { $0 + a[$1].range.count }
        let longest = max(removed.utf16.count, added.utf16.count)
        guard longest > 0, Double(common) / Double(longest) >= 1.0 / 3.0 else { return nil }
        return Pair(removed: merged(a.indices.filter { !keepA.contains($0) }.map { a[$0].range }),
                    added: merged(b.indices.filter { !keepB.contains($0) }.map { b[$0].range }))
    }

    /// Adjacent ranges joined.
    static func merged(_ ranges: [Range<Int>]) -> [Range<Int>] {
        var out: [Range<Int>] = []
        for range in ranges {
            if let last = out.last, last.upperBound == range.lowerBound { out[out.count - 1] = last.lowerBound..<range.upperBound } else { out.append(range) }
        }
        return out
    }

    /// For one hunk's lines: the changed ranges of each line that pairs with another (by index into `lines`).
    public static func highlights(_ lines: [DiffLine]) -> [Int: [Range<Int>]] {
        var out: [Int: [Range<Int>]] = [:]
        var index = 0
        while index < lines.count {
            guard lines[index].kind == .deletion else { index += 1; continue }
            var removedEnd = index
            while removedEnd < lines.count, lines[removedEnd].kind == .deletion { removedEnd += 1 }
            var addedEnd = removedEnd
            while addedEnd < lines.count, lines[addedEnd].kind == .addition { addedEnd += 1 }
            // Each removed line pairs with the next added line (in order) it reads as an edit of, so an added comment
            // line before the real replacement doesn't steal the pair.
            var nextAdded = removedEnd
            for r in index..<removedEnd {
                var a = nextAdded
                while a < addedEnd {
                    if let pair = compare(removed: lines[r].text, added: lines[a].text) {
                        if !pair.removed.isEmpty { out[r] = pair.removed }
                        if !pair.added.isEmpty { out[a] = pair.added }
                        nextAdded = a + 1
                        break
                    }
                    a += 1
                }
            }
            index = max(addedEnd, index + 1)
        }
        return out
    }
}
