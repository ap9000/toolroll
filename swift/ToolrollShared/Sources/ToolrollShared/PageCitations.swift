import Foundation

/// Page v1. See contracts/page-citations.ts and test/fixtures/page-citations.json.
/// Replace only source ranges in the full document, before selecting an option. Labels
/// are inserted literally after Markdown, so they can never supply their own link.
public struct PageCitations: Sendable {
    public let labels: [String]
    public let markdown: String
    private static let prefix = "TR" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
    private static let citation = try! NSRegularExpression(pattern:
        #"^\[\[(run|check|pr|file):([1-9][0-9]{0,15})(?:/(0|[1-9][0-9]{0,5}))?\|([^\[\]|\\`\x00-\x1f\x7f]+)\]\]$"#)
    private static let token = try! NSRegularExpression(pattern: prefix + "([0-9]{1,2})Z")

    // Match ECMAScript trim and URL boundaries exactly. An ordinal selects the record on the server.
    private static let spaces = CharacterSet(charactersIn:
        "\u{9}\u{a}\u{b}\u{c}\u{d} \u{a0}\u{1680}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}")
        .union(CharacterSet(charactersIn: "\u{2000}"..."\u{200a}"))

    /// Shared with the native Page block renderers so inline backticks never start a code block.
    public struct Fence {
        let marker: String
        public let info: String
        private static let pattern = try! NSRegularExpression(pattern: #"^ {0,3}(`{3,}|~{3,})([\s\S]*)$"#)

        public init?(_ line: String) {
            let raw = line as NSString
            guard let match = Self.pattern.firstMatch(in: line, range: NSRange(location: 0, length: raw.length)) else { return nil }
            marker = raw.substring(with: match.range(at: 1))
            info = raw.substring(with: match.range(at: 2)).trimmingCharacters(in: CharacterSet(charactersIn: " \t"))
            if marker.hasPrefix("`") && info.contains("`") { return nil }
        }

        public func closes(_ open: Self) -> Bool { info.isEmpty && marker.hasPrefix(open.marker) }
    }

    public init(_ body: String) {
        guard body.contains("[[") else { labels = []; markdown = body; return }
        let units = Array(body.utf16)
        var fence: Fence?
        var ticks = 0, brackets = 0, destination = 0
        var names: [String] = [], output = "", last = 0, line = 0
        func string(_ range: Range<Int>) -> String { String(decoding: units[range], as: UTF16.self) }
        while line < units.count && names.count < 40 {
            var end = line
            while end < units.count && units[end] != 10 && units[end] != 13 { end += 1 }
            var i = line
            let start = line
            line = end + 1
            if end + 1 < units.count && units[end] == 13 && units[end + 1] == 10 { line += 1 }
            let raw = string(start..<end)
            let text = raw.replacingOccurrences(of: #"^(?: {0,3}>[ \t]?)+"#, with: "", options: .regularExpression)
            let marker = Fence(text)
            if let open = fence {
                if marker?.closes(open) == true { fence = nil }
                continue
            }
            if marker != nil || text.utf8.allSatisfy({ $0 == 32 || $0 == 9 }) {
                fence = marker
                ticks = 0; brackets = 0; destination = 0
                continue
            }
            if text.prefixMatch(of: /(?: {4}|\t| {0,3}\[[^\]]+\]:)/) != nil { continue }
            while i < end && names.count < 40 {
                let at = i, ch = units[i]
                i += 1
                if ticks == 0 && ch == 92 { i += 1; continue }
                if ch == 96 {
                    while i < end && units[i] == 96 { i += 1 }
                    if ticks == 0 || ticks == i - at { ticks = ticks == 0 ? i - at : 0 }
                    continue
                }
                if ticks != 0 { continue }
                if destination == 0 && (ch == 104 || ch == 72) {
                    let prefix = string(at..<min(at + 8, end)).lowercased()
                    if prefix.hasPrefix("http://") || prefix.hasPrefix("https://") {
                        while i < end && units[i] != 60 && units[i] != 62 {
                            if let scalar = Unicode.Scalar(units[i]), Self.spaces.contains(scalar) { break }
                            i += 1
                        }
                        continue
                    }
                }
                if destination > 0 {
                    if ch == 40 { destination += 1 }
                    if ch == 41 { destination -= 1 }
                    continue
                }
                if ch == 93 && brackets > 0 {
                    brackets -= 1
                    if brackets == 0 && i < end && units[i] == 40 { destination += 1; i += 1 }
                    continue
                }
                guard ch == 91 else { continue }
                if brackets > 0 || i == end || units[i] != 91 { brackets += 1; continue }
                i += 1
                while i < end && units[i] != 93 { i += 1 }
                i += 1
                guard i < end, units[i] == 93 else { continue }
                i += 1
                guard i - at <= 200, i == end || (units[i] != 40 && units[i] != 93),
                      at == start || units[at - 1] != 33 else { continue }
                let candidate = string(at..<i)
                guard let match = Self.citation.firstMatch(in: candidate, range: NSRange(location: 0, length: i - at)),
                      let run = Int((candidate as NSString).substring(with: match.range(at: 2))), run <= 9_007_199_254_740_991,
                      candidate.hasPrefix("[[file:") == (match.range(at: 3).location != NSNotFound),
                      match.range(at: 4).length <= 160 else { continue }
                let label = (candidate as NSString).substring(with: match.range(at: 4)).trimmingCharacters(in: Self.spaces)
                guard !label.isEmpty, label.range(of: #"[\p{Cc}\p{Cf}]"#, options: .regularExpression) == nil else { continue }
                output += string(last..<at) + Self.prefix + String(names.count) + "Z"
                last = i
                names.append(label)
            }
        }
        labels = names
        markdown = output + string(last..<units.count)
    }

    public func links(in rendered: AttributedString) -> AttributedString {
        guard !labels.isEmpty else { return rendered }
        var result = rendered
        let plain = String(rendered.characters)
        for match in Self.token.matches(in: plain, range: NSRange(location: 0, length: plain.utf16.count)).reversed() {
            guard let n = Int((plain as NSString).substring(with: match.range(at: 1))),
                  labels.indices.contains(n), let range = Range(match.range, in: result) else { continue }
            var link = AttributedString(labels[n])
            if result[range].link == nil && result[range].inlinePresentationIntent?.contains(.code) != true {
                link.link = URL(string: "canvas-evidence://item/" + String(n))
            }
            result.replaceSubrange(range, with: link)
        }
        return result
    }

    public static func index(_ url: URL) -> Int? {
        guard url.scheme == "canvas-evidence", url.host == "item", let value = Int(url.lastPathComponent),
              (0..<40).contains(value) else { return nil }
        return value
    }
}

public struct PageEvidence: Decodable, Sendable {
    public enum Kind: String, Decodable, Sendable { case run, check, file, pr }
    public struct Line: Decodable, Sendable {
        public enum Kind: String, Decodable, Sendable { case added, removed, same, fold }
        public let kind: Kind
        public let text: String

        public init(_ kind: Kind, _ text: String) { self.kind = kind; self.text = text }
    }

    public let kind: Kind
    public let title: String
    public var task, status, command, commit: String?
    public var finishedAt: Double?
    public var durationSeconds, exitCode: Int?
    public var lines: [Line]?
    public var parts: Int?
    public var shortened: Bool?
    private var url: String?
    public var pullRequest: URL? {
        guard kind == .pr, let url, url.wholeMatch(of: #/https://github\.com/[A-Za-z0-9-]+/[A-Za-z0-9_.-]+/pull/[1-9][0-9]*/#) != nil else { return nil }
        return URL(string: url)
    }

    public init(_ kind: Kind, title: String, status: String? = nil, task: String? = nil, finishedAt: Double? = nil,
                durationSeconds: Int? = nil, command: String? = nil, lines: [Line]? = nil, commit: String? = nil, url: String? = nil) {
        self.kind = kind
        self.title = title
        self.status = status
        self.task = task
        self.finishedAt = finishedAt
        self.durationSeconds = durationSeconds
        self.command = command
        self.lines = lines
        self.commit = commit
        self.url = url
    }
}

public struct PageEvidenceReply: Decodable, Sendable {
    public var scope: String?
    public var items: [PageEvidence?]?

    public init(scope: String? = nil, items: [PageEvidence?]? = nil) {
        self.scope = scope
        self.items = items
    }
}
