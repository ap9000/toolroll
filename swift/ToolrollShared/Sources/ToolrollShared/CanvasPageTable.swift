import Foundation

public struct CanvasPageTable: Hashable, Sendable {
    public let headers: [String]
    public let rows: [[String]]

    // Like the web Markdown reader, keep escaped pipes and code in a single cell.
    private static func cells(_ line: String) -> [String] {
        var text = line.trimmingCharacters(in: .whitespaces)[...]
        if text.first == "|" { text.removeFirst() }
        if text.last == "|", !text.hasSuffix("\\|") { text.removeLast() }
        var result = [String](), cell = "", code = false
        while let character = text.popFirst() {
            if character == "\\", text.first == "|" { cell.append(text.removeFirst()); continue }
            if character == "`" { code.toggle() }
            if character == "|", !code {
                result.append(cell.trimmingCharacters(in: .whitespaces))
                cell = ""
            } else { cell.append(character) }
        }
        return result + [cell.trimmingCharacters(in: .whitespaces)]
    }

    // Called only in prose, after fenced code has been separated.
    public static func read(_ lines: [String], at i: Int) -> Self? {
        guard i + 1 < lines.count, lines[i].contains("|"), lines[i + 1].contains("---") else { return nil }
        let divider = cells(lines[i + 1])
        guard divider.count <= 100, divider.allSatisfy({ $0.wholeMatch(of: /:?-{3,}:?/) != nil }) else { return nil }
        let headers = cells(lines[i])
        guard headers.count == divider.count else { return nil }
        var rows = [[String]]()
        for line in lines.dropFirst(i + 2) {
            guard line.contains("|") else { break }
            // Leave the rest as prose. Restarting a long table at each line could rescan it repeatedly.
            guard (rows.count + 2) * headers.count <= 20_000 else { break }
            let row = cells(line)
            guard row.count <= headers.count else { break }
            rows.append(row + Array(repeating: "", count: headers.count - row.count))
        }
        return Self(headers: headers, rows: rows)
    }

    public enum Part: Sendable { case prose(String), table(CanvasPageTable) }

    public static func parts(_ text: String) -> [Part] {
        guard text.contains("|") else { return [.prose(text)] }
        let lines = text.components(separatedBy: "\n")
        var parts = [Part](), i = 0, start = 0
        func flush() {
            let prose = lines[start..<i].joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !prose.isEmpty { parts.append(.prose(prose)) }
        }
        while i < lines.count {
            if let table = read(lines, at: i) {
                flush()
                parts.append(.table(table))
                i += 2 + table.rows.count
                start = i
            } else { i += 1 }
        }
        flush()
        return parts
    }

    public static func amounts(_ labels: [String]) -> [Double?]? {
        var unit: String?
        var values = [Double?]()
        for label in labels {
            if label.isEmpty { values.append(nil); continue }
            guard let match = label.wholeMatch(of: /([+-]?)([$€£]?)([0-9]+(?:\.[0-9]+)?)(%?)/),
                  match.2.isEmpty || match.4.isEmpty,
                  let amount = Double(String(match.1) + String(match.3)), abs(amount) <= 9_007_199_254_740_991 else { return nil }
            let current = String(match.2) + String(match.4)
            if let unit, unit != current { return nil }
            unit = current
            values.append(amount)
        }
        return unit == nil ? nil : values
    }
}
