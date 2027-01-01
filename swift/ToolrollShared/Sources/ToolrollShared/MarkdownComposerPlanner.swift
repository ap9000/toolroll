import Foundation

/// Plain LF text. Ranges are UTF-16 offsets, as in UITextView and NSTextView.
public enum MarkdownComposerPlanner {
    public enum Key: String, Decodable, Sendable { case newline, indent, outdent }
    public struct Edit: Sendable {
        public let range: NSRange
        public let insert: String
        public let selection: NSRange
    }

    private struct Item {
        let prefix, indent, marker, digits, delimiter: String
        let task: Bool

        init?(_ row: String) {
            guard !isBreak(row), let m = row.firstMatch(
                of: /^([ \t]*)([-+*]|([0-9]{1,9})([.)]))[ \t]+(\[[ xX]\][ \t]+)?/
            ) else { return nil }
            prefix = String(m.0)
            indent = String(m.1)
            marker = String(m.2)
            digits = String(m.3 ?? "")
            delimiter = String(m.4 ?? "")
            task = m.5 != nil
        }
    }

    private static func isBreak(_ row: String) -> Bool {
        row.wholeMatch(of: /[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*/) != nil
    }

    private static func spaces(_ row: String) -> String {
        String(row.prefix { $0 == " " || $0 == "\t" })
    }

    private static func cut(_ indent: String) -> Int {
        indent.hasPrefix("  ") ? 2 : min(1, indent.utf16.count)
    }

    private static func fenceAt(_ lines: [String]) -> (String, Bool, Bool) {
        var fence = "", opened = false, closed = false
        for line in lines {
            opened = false
            closed = false
            guard let m = line.firstMatch(of: /^[ \t]*(`{3,}|~{3,})(.*)$/) else { continue }
            if fence.isEmpty && !(m.1.hasPrefix("`") && m.2.contains("`")) {
                fence = String(m.1)
                opened = true
            } else if !fence.isEmpty && m.1.hasPrefix(fence) && m.2.allSatisfy(\.isWhitespace) {
                fence = ""
                closed = true
            }
        }
        return (fence, opened, closed)
    }

    private static func continuation(_ list: Item, following: ArraySlice<String>) -> (String, Int, String)? {
        var number = Int(list.digits) ?? 0
        func next() -> String {
            number += 1
            let n = String(number)
            return String(repeating: "0", count: max(0, list.digits.count - n.count)) + n
        }
        let marker = list.digits.isEmpty ? list.marker : next() + list.delimiter
        guard number <= 999_999_999 else { return nil }
        let prefix = list.indent + marker + " " + (list.task ? "[ ] " : "")
        guard !list.digits.isEmpty else { return (prefix, 0, "") }
        var shift = 0, consumed = 0, suffix = ""
        for row in following {
            if row.allSatisfy(\.isWhitespace) { break }
            let extra = spaces(row).count - list.indent.count
            if extra > 0 {
                suffix += "\n" + String(repeating: " ", count: max(0, shift)) + row.dropFirst(min(extra, max(0, -shift)))
            } else {
                guard let sibling = Item(row), !sibling.digits.isEmpty,
                      sibling.indent == list.indent, sibling.delimiter == list.delimiter else { break }
                let n = next()
                guard number <= 999_999_999 else { return nil }
                shift = n.count - sibling.digits.count
                suffix += "\n" + list.indent + n + row.dropFirst(list.indent.count + sibling.digits.count)
            }
            consumed += 1 + row.utf16.count
        }
        return (prefix, consumed, suffix)
    }

    public static func plan(_ text: String, _ selection: NSRange, _ key: Key, isComposing: Bool = false) -> Edit? {
        let s = text as NSString, start = selection.location
        guard !isComposing, start >= 0, start <= s.length, selection.length >= 0,
              selection.length <= s.length - start else { return nil }
        let end = selection.upperBound
        for offset in [start, end] where offset < s.length {
            if UTF16.isTrailSurrogate(s.character(at: offset)) { return nil }
        }
        let from = start - s.substring(to: start).utf16.reversed().prefix { $0 != 10 }.count
        func endOfLine(_ at: Int) -> Int { at + s.substring(from: at).utf16.prefix { $0 != 10 }.count }
        let lineEnd = endOfLine(start)
        let lines = s.substring(to: lineEnd).components(separatedBy: "\n")
        let line = lines.last ?? "", indent = spaces(line)
        let (fence, opened, closed) = fenceAt(lines)
        let list = Item(line)
        func edit(_ a: Int, _ b: Int, _ insert: String, _ caret: Int? = nil) -> Edit {
            Edit(range: NSRange(location: a, length: b - a), insert: insert,
                 selection: NSRange(location: caret ?? a + insert.utf16.count, length: 0))
        }

        if key != .newline {
            guard !opened, !closed, !fence.isEmpty || list != nil else { return nil }
            let until = endOfLine(max(start, end - 1))
            let range = NSRange(location: from, length: until - from)
            let original = s.substring(with: range)
            var pos = from, a = start, b = end
            let insert = original.components(separatedBy: "\n").map { row in
                let delta = key == .indent ? 2 : -cut(spaces(row))
                if start >= pos { a += max(delta, pos - start) }
                if end >= pos { b += max(delta, pos - end) }
                pos += row.utf16.count + 1
                return delta > 0 ? "  " + row : String(row.dropFirst(-delta))
            }.joined(separator: "\n")
            return insert == original ? nil : Edit(range: range, insert: insert, selection: NSRange(location: a, length: b - a))
        }

        let plain = edit(start, end, "\n")
        if !fence.isEmpty {
            let nl = "\n" + indent.prefix(start - from)
            return edit(start, end, opened && start == s.length ? nl + nl + fence : nl, start + nl.utf16.count)
        }
        if closed || isBreak(line) { return plain }
        guard var base = list else { return nil }
        guard start >= from + base.prefix.utf16.count, end <= lineEnd else { return plain }
        var replace = start, separator = "\n"
        if line == base.prefix {
            if indent.isEmpty { return edit(from, end, "") }
            guard let row = lines.dropLast().reversed().first(where: { spaces($0).count < indent.count }),
                  let parent = Item(row) else {
                return edit(from, from + cut(indent), "", start - cut(indent))
            }
            base = parent
            replace = from
            separator = ""
        }
        let following = s.substring(from: lineEnd).components(separatedBy: "\n").dropFirst()
        guard let (prefix, consumed, suffix) = continuation(base, following: following) else { return plain }
        let add = separator + prefix
        if consumed == 0 { return edit(replace, end, add) }
        let tail = s.substring(with: NSRange(location: end, length: lineEnd - end))
        return edit(replace, lineEnd + consumed, add + tail + suffix, replace + add.utf16.count)
    }
}
