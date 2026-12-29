import Foundation

public enum DiffWords {
    public struct Pair: Equatable, Sendable {
        public let removed: [Range<Int>]
        public let added: [Range<Int>]

        public init(removed: [Range<Int>], added: [Range<Int>]) {
            self.removed = removed
            self.added = added
        }
    }

    public static let maxLineLength = 600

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

    private struct Line {
        let text: String
        let length: Int
        let tokens: [(word: Int, range: Range<Int>)]
        let vocabulary: Set<Int>

        init(_ text: String, ids: inout [Substring: Int]) {
            self.text = text
            let count = text.utf16.count
            length = count
            let pieces = count <= maxLineLength ? words(text) : []
            tokens = pieces.map { piece in
                let next = ids.count
                let id = ids[piece.word] ?? next
                if id == next { ids[piece.word] = id }
                return (id, piece.range)
            }
            vocabulary = Set(tokens.map { $0.word })
        }
    }

    public static func compare(removed: String, added: String) -> Pair? {
        var ids: [Substring: Int] = [:]
        var table: [Int] = []
        let old = Line(removed, ids: &ids)
        let new = Line(added, ids: &ids)
        return compare(old, new, table: &table)
    }

    private static func compare(_ old: Line, _ new: Line, table: inout [Int]) -> Pair? {
        let a = old.tokens, b = new.tokens
        guard !a.isEmpty, !b.isEmpty, old.text != new.text else { return nil }
        let longest = max(old.length, new.length)
        // Even ignoring order and repetition, a match must cover a third of the
        // longer line. Count the old UTF-16 ranges just as the final check does.
        var possible = 0
        for token in a where new.vocabulary.contains(token.word) {
            possible += token.range.count
            if possible * 3 >= longest { break }
        }
        guard possible * 3 >= longest else { return nil }

        let rows = a.count + 1
        let cols = b.count + 1
        let needed = rows * cols
        if table.count < needed {
            table = Array(repeating: 0, count: needed)
        } else {
            let lastRowStart = a.count * cols
            for j in 0..<cols { table[lastRowStart + j] = 0 }
            for i in 0..<a.count { table[i * cols + b.count] = 0 }
        }
        for i in stride(from: a.count - 1, through: 0, by: -1) {
            let rowStart = i * cols
            let nextRowStart = (i + 1) * cols
            let wordA = a[i].word
            for j in stride(from: b.count - 1, through: 0, by: -1) {
                if wordA == b[j].word {
                    table[rowStart + j] = table[nextRowStart + j + 1] + 1
                } else {
                    let down = table[nextRowStart + j]
                    let right = table[rowStart + j + 1]
                    table[rowStart + j] = down >= right ? down : right
                }
            }
        }
        var keepA = Array(repeating: false, count: a.count)
        var keepB = Array(repeating: false, count: b.count)
        var common = 0
        var i = 0, j = 0
        while i < a.count, j < b.count {
            if a[i].word == b[j].word {
                keepA[i] = true
                keepB[j] = true
                common += a[i].range.count
                i += 1
                j += 1
            } else if table[(i + 1) * cols + j] >= table[i * cols + j + 1] {
                i += 1
            } else {
                j += 1
            }
        }
        guard common * 3 >= longest else { return nil }
        var removedRanges: [Range<Int>] = []
        for idx in a.indices where !keepA[idx] { removedRanges.append(a[idx].range) }
        var addedRanges: [Range<Int>] = []
        for idx in b.indices where !keepB[idx] { addedRanges.append(b[idx].range) }
        return Pair(
            removed: merged(removedRanges),
            added: merged(addedRanges)
        )
    }

    static func merged(_ ranges: [Range<Int>]) -> [Range<Int>] {
        var out: [Range<Int>] = []
        for range in ranges {
            if let last = out.last, last.upperBound == range.lowerBound { out[out.count - 1] = last.lowerBound..<range.upperBound } else { out.append(range) }
        }
        return out
    }

    public static func highlights(_ lines: [DiffLine]) -> [Int: [Range<Int>]] {
        var out: [Int: [Range<Int>]] = [:]
        var table: [Int] = []
        var index = 0
        while index < lines.count {
            guard lines[index].kind == .deletion else { index += 1; continue }
            var removedEnd = index
            while removedEnd < lines.count, lines[removedEnd].kind == .deletion { removedEnd += 1 }
            var addedEnd = removedEnd
            while addedEnd < lines.count, lines[addedEnd].kind == .addition { addedEnd += 1 }
            var nextAdded = removedEnd
            var ids: [Substring: Int] = [:]
            var added: [Line] = []
            for r in index..<removedEnd {
                guard nextAdded < addedEnd else { break }
                let old = Line(lines[r].text, ids: &ids)
                guard !old.tokens.isEmpty else { continue }
                for a in nextAdded..<addedEnd {
                    let offset = a - removedEnd
                    if offset == added.count { added.append(Line(lines[a].text, ids: &ids)) }
                    if let pair = compare(old, added[offset], table: &table) {
                        if !pair.removed.isEmpty { out[r] = pair.removed }
                        if !pair.added.isEmpty { out[a] = pair.added }
                        nextAdded = a + 1
                        break
                    }
                }
            }
            index = max(addedEnd, index + 1)
        }
        return out
    }
}
