import CryptoKit
import Foundation

public extension CanvasFeature {
    static func supportsPages(_ features: [String]?) -> Bool {
        features?.contains("canvas.v4") == true
    }
}

public struct CanvasPageProject: Codable, Sendable, Hashable {
    public var id: String
    public var name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public enum InlineOptionText {
    private static let prefixPattern = try! NSRegularExpression(
        pattern: #"^(?:\(recommended\)|\[recommended\]|recommended[ \t]*[:—–-])[ \t]*"#,
        options: [.caseInsensitive]
    )
    private static let suffixPattern = try! NSRegularExpression(
        pattern: #"[ \t]*(?:\(recommended\)|\[recommended\]|[—–·-][ \t]*recommended)$"#,
        options: [.caseInsensitive]
    )

    public static func parse(_ raw: String, recommended explicit: Bool? = nil) -> (label: String, recommended: Bool) {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        var recommended = explicit == true
        let prefixRange = NSRange(location: 0, length: text.utf16.count)
        if let match = prefixPattern.firstMatch(in: text, range: prefixRange), match.range.length > 0 {
            text = (text as NSString).replacingCharacters(in: match.range, with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            recommended = true
        }
        let suffixRange = NSRange(location: 0, length: text.utf16.count)
        if let match = suffixPattern.firstMatch(in: text, range: suffixRange), match.range.length > 0 {
            text = (text as NSString).replacingCharacters(in: match.range, with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            recommended = true
        }
        return (text.isEmpty ? raw.trimmingCharacters(in: .whitespacesAndNewlines) : text, recommended)
    }
}

public struct CanvasPageOption: Codable, Sendable, Hashable, Identifiable {
    public var key: String
    public var title: String
    public var preview: String?
    public var recommended: Bool?
    public var id: String { key }

    public var displayTitle: String {
        InlineOptionText.parse(title, recommended: recommended).label
    }

    public var isRecommended: Bool {
        InlineOptionText.parse(title, recommended: recommended).recommended
    }

    public init(key: String, title: String, preview: String? = nil, recommended: Bool? = nil) {
        self.key = key
        self.title = title
        self.preview = preview
        self.recommended = recommended
    }
}

public struct CanvasPageSummary: Codable, Sendable, Hashable, Identifiable {
    public var slug: String
    public var title: String
    public var genre: String
    public var status: String
    public var updatedAt: String
    public var path: String
    public var digest: String
    public var threadIds: [String]
    public var taskIds: [String]
    public var chosenOption: String?
    public var options: [CanvasPageOption]
    public var preview: String
    public var id: String { slug }

    public init(slug: String, title: String, genre: String, status: String, updatedAt: String,
                path: String, digest: String, threadIds: [String], taskIds: [String], chosenOption: String? = nil,
                options: [CanvasPageOption], preview: String) {
        self.slug = slug
        self.title = title
        self.genre = genre
        self.status = status
        self.updatedAt = updatedAt
        self.path = path
        self.digest = digest
        self.threadIds = threadIds
        self.taskIds = taskIds
        self.chosenOption = chosenOption
        self.options = options
        self.preview = preview
    }
}

public struct CanvasPageList: Codable, Sendable, Hashable {
    public var repo: String?
    public var project: CanvasPageProject
    public var canEdit: Bool
    public var draftScope: String?
    public var genres: Bool?
    public var pages: [CanvasPageSummary]
    public var total: Int
    public struct Invalid: Codable, Sendable, Hashable {
        public var slug: String
        public var message: String
    }
    public var invalid: [Invalid]
    public var truncated: Bool?

    public init(repo: String? = nil, project: CanvasPageProject, canEdit: Bool, pages: [CanvasPageSummary],
                total: Int, invalid: [Invalid] = []) {
        self.repo = repo
        self.project = project
        self.canEdit = canEdit
        self.pages = pages
        self.total = total
        self.invalid = invalid
    }
}

public struct CanvasPageBase: Codable, Sendable, Hashable {
    public var state: String
    public var body: String?
    public var commit: String?
    public var committedAt: String?

    public init(state: String, body: String? = nil, commit: String? = nil, committedAt: String? = nil) {
        self.state = state
        self.body = body
        self.commit = commit
        self.committedAt = committedAt
    }
}

public struct CanvasPageReturn: Codable, Sendable, Hashable {
    public var kind: String
    public var id: String
    public var href: String
    public var title: String?
    public var visible: Bool

    public init(kind: String, id: String, href: String, title: String?, visible: Bool) {
        self.kind = kind
        self.id = id
        self.href = href
        self.title = title
        self.visible = visible
    }
}

public struct CanvasPageDetail: Codable, Sendable, Hashable {
    public struct Frontmatter: Codable, Sendable, Hashable {
        public var title: String
        public var genre: String
        public var status: String
        public var chosenOption: String?
        public var updatedAt: String?
        public var threadIds: [String]?
        public var taskIds: [String]?
        public var rationale: String?
        public var updatedBy: String?
        public var links: [String]?

        enum CodingKeys: String, CodingKey {
            case title, genre, status, rationale, links
            case chosenOption = "chosen_option", updatedAt = "updated_at", updatedBy = "updated_by"
            case threadIds = "thread_ids", taskIds = "task_ids"
        }

        public init(title: String, genre: String, status: String, chosenOption: String? = nil) {
            self.title = title
            self.genre = genre
            self.status = status
            self.chosenOption = chosenOption
        }
    }

    public struct Page: Codable, Sendable, Hashable {
        public var slug: String
        public var path: String
        public var project: String?
        public var frontmatter: Frontmatter
        public var digest: String
        public var body: String

        public init(slug: String, path: String, frontmatter: Frontmatter, digest: String, body: String) {
            self.slug = slug
            self.path = path
            self.frontmatter = frontmatter
            self.digest = digest
            self.body = body
        }
    }

    public struct Link: Codable, Sendable, Hashable {
        public var kind: String
        public var target: String?
        public var label: String?
        public var title: String?
        public var exists: Bool
        public var href: String?
    }

    public struct Backlink: Codable, Sendable, Hashable {
        public var slug: String
        public var title: String
        public var genre: String
    }

    public var project: CanvasPageProject
    public var page: Page
    public var canEdit: Bool?
    public var draftScope: String?
    public var canvasProject: String?
    public var fullText: String { page.frontmatter.title + "\n" + page.body }
    public var options: [CanvasPageOption]
    public var returns: [CanvasPageReturn]
    public var base: CanvasPageBase?
    public var links: [Link]?
    public var backlinks: [Backlink]?

    public init(project: CanvasPageProject, page: Page, canEdit: Bool?, options: [CanvasPageOption],
                returns: [CanvasPageReturn], base: CanvasPageBase? = nil) {
        self.project = project
        self.page = page
        self.canEdit = canEdit
        self.options = options
        self.returns = returns
        self.base = base
    }
}

// Keep executable input out of Codable page snapshots, drafts and exports.
// The server owns the policy. Reject unknown policies until the runner supports them.
public struct CanvasPageApp: Sendable {
    public struct Reply: Decodable, Sendable {
        fileprivate let digest, csp: String
        fileprivate let htmlBase64: Data
    }

    public let html: String
    // Meta tags ignore sandbox. Require these HTTP response headers on the
    // isolated document and block all navigation, or show the Page fallback.
    public let responseHeaders: [String: String]

    public init(_ reply: Reply, for detail: CanvasPageDetail) throws {
        guard detail.page.frontmatter.genre == "app",
              reply.digest == detail.page.digest,
              reply.digest.wholeMatch(of: /[a-f0-9]{64}/) != nil,
              SHA256.hash(data: Data(reply.csp.utf8)).withUnsafeBytes({ Data($0).base64EncodedString() })
                == "K78xHntCTDPltZgs+K26mTnFVIZ/yl8enYQE8PDf8MA=",
              !reply.htmlBase64.isEmpty, reply.htmlBase64.count <= 256 * 1024,
              let html = String(data: reply.htmlBase64, encoding: .utf8) else { throw CanvasPageConflict() }
        self.html = html
        responseHeaders = ["Content-Security-Policy": reply.csp]
    }
}

public struct CanvasPageConflict: Error {
    public init() {}
}

public enum CanvasPageSaveFailure: LocalizedError {
    case reconnect, tooLarge, readOnly, folder, differentEdit

    public var errorDescription: String? {
        switch self {
        case .reconnect: "Copy your text, reconnect to Toolroll and try again."
        case .tooLarge: "Shorten the page to fit within 256 KB, including page details."
        case .readOnly: "You can’t save this page. Copy your text before leaving."
        case .folder: "Check the project’s Pages folder and try again."
        case .differentEdit: "Copy your text and reopen the page to check what was saved."
        }
    }
}

public struct CanvasPageEdit: Codable, Sendable, Equatable {
    public let project: String
    public let owner: String
    public let slug: String
    public var title: String
    public var body: String
    public let expectedDigest: String?
    public var genre: String?
    public var idempotencyKey = UUID().uuidString

    public init(project: String, owner: String, slug: String, title: String, body: String, expectedDigest: String?) {
        self.project = project
        self.owner = owner
        self.slug = slug
        self.title = title
        self.body = body
        self.expectedDigest = expectedDigest
    }

    public var fields: [String: String] {
        var fields = ["project": project, "draftScope": owner, "title": title, "body": body]
        fields["expectedDigest"] = expectedDigest
        if expectedDigest == nil { fields["genre"] = genre }
        return fields
    }
}

public struct CanvasPageParts: Sendable, Hashable {
    public let context: String
    public let sections: [String: String]
    public let tail: String
    private let document: String

    /// An option this copy can't find shows the whole page, never the page without it; an earlier version may simply not have it yet.
    public func body(for key: String?, earlier: Bool = false) -> String {
        guard let key, !sections.isEmpty else { return document }
        guard let section = sections[key] else { return earlier ? context + tail : document }
        return context + section + tail
    }

    /// Enough of a Page to fill the tallest image; the rest is never drawn.
    public static func forImage(_ text: String) -> (text: String, cut: Bool) {
        let start = text.prefix(40_000)
        var lines = 0
        let end = start.firstIndex { if $0.isNewline { lines += 1 }; return lines > 2_000 } ?? start.endIndex
        return (String(start[..<end]), end < text.endIndex)
    }

    private static let option = try! NSRegularExpression(
        pattern: #"^##[ \t]+(?:Option[ \t]+([A-Z])(?![A-Za-z0-9_])|([A-Z])[ \t]*[:.)—-])"#
    )
    // \z, not $: here $ also matches before a next line or vertical tab, which JavaScript reads as text.
    private static let top = try! NSRegularExpression(pattern: #"^#{1,2}(?:[ \t]|\z)"#)

    /// Splits exactly as `pageParts` in src/contracts/canvas-page.ts does, so the option shown is the option chosen
    /// (both run test/fixtures/canvas-page-parts.json).
    public static func split(_ body: String) -> Self {
        let units = Array(body.utf16)
        func text(_ from: Int, _ to: Int) -> String { String(decoding: units[from..<to], as: UTF16.self) }
        func first(_ pattern: NSRegularExpression, _ line: String) -> NSTextCheckingResult? {
            pattern.firstMatch(in: line, range: NSRange(location: 0, length: line.utf16.count))
        }
        var context = body, sections: [String: String] = [:], tail = ""
        var fence: PageCitations.Fence?
        var active: String?
        var start = 0, at = 0
        while at <= units.count {
            let end = units[at...].firstIndex { [0x0A, 0x0D, 0x2028, 0x2029].contains($0) } ?? units.count
            let line = text(at, end), here = at
            at = end + 1
            let marker = PageCitations.Fence(line)
            if let open = fence {
                if marker?.closes(open) == true { fence = nil }
                continue
            }
            if let marker { fence = marker; continue }
            guard first(top, line) != nil else { continue }
            if let key = active {
                sections[key] = text(start, here)
                start = here
                active = nil
            }
            if let match = first(option, line) {
                let group = match.range(at: 1).location == NSNotFound ? 2 : 1
                let key = (line as NSString).substring(with: match.range(at: group))
                if sections[key] == nil {
                    if sections.isEmpty { context = text(0, here) } else { tail += text(start, here) }
                    active = key
                    start = here
                    continue
                }
            }
            if !sections.isEmpty {
                tail += text(start, here)
                start = here
            }
        }
        if let active { sections[active] = text(start, units.count) }
        else if !sections.isEmpty { tail += text(start, units.count) }
        return Self(context: context, sections: sections, tail: tail, document: body)
    }
}

public enum CanvasPageDiff {
    public enum Line: Sendable, Hashable {
        case added(String), removed(String), unchanged(String), folded(Int)
    }

    public static func lines(old: String, new: String) -> [Line] {
        guard old != new else { return [] }
        func rows(_ text: String) -> [String] {
            text.isEmpty ? [] : text.split(omittingEmptySubsequences: false) { $0 == "\n" || $0 == "\r\n" }.map(String.init)
        }
        let before = rows(old), after = rows(new)
        guard before != after else { return [] }
        var result: [Line] = []
        func unchanged(_ run: ArraySlice<String>) {
            if run.count > 6 {
                result += run.prefix(2).map(Line.unchanged)
                result.append(.folded(run.count - 4))
                result += run.suffix(2).map(Line.unchanged)
            } else { result += run.map(Line.unchanged) }
        }
        let prefix = zip(before, after).prefix(while: ==).count
        var a = before.dropFirst(prefix), b = after.dropFirst(prefix)
        let suffix = zip(a.reversed(), b.reversed()).prefix(while: ==).count
        a = a.dropLast(suffix)
        b = b.dropLast(suffix)
        unchanged(before.prefix(prefix))
        // Bound CollectionDifference's worst-case work on unrelated documents.
        if a.count + b.count > 2_000 {
            var positions: [String: [Int]] = [:]
            for j in b.indices.reversed() { positions[b[j], default: []].append(j) }
            var i = a.startIndex, j = b.startIndex
            while i < a.endIndex && j < b.endIndex {
                let start = i
                while i < a.endIndex && j < b.endIndex && a[i] == b[j] {
                    i += 1
                    j += 1
                }
                unchanged(a[start..<i])
                if i == a.endIndex || j == b.endIndex { break }
                while let next = positions[a[i]]?.last, next < j { positions[a[i]]?.removeLast() }
                if let next = positions[a[i]]?.last {
                    result += b[j..<next].map(Line.added)
                    j = next
                } else {
                    result.append(.removed(a[i]))
                    i += 1
                }
            }
            result += a[i...].map(Line.removed)
            result += b[j...].map(Line.added)
        } else {
            let changes = b.difference(from: a)
            var removed = Set<Int>(), added = Set<Int>()
            for change in changes {
                switch change {
                case .remove(let i, _, _): removed.insert(i)
                case .insert(let i, _, _): added.insert(i)
                }
            }
            var i = 0, j = 0
            while i < a.count || j < b.count {
                if removed.contains(i) { result.append(.removed(a[a.startIndex + i])); i += 1 }
                else if added.contains(j) { result.append(.added(b[b.startIndex + j])); j += 1 }
                else {
                    let start = i
                    repeat { i += 1; j += 1 }
                    while i < a.count && j < b.count && !removed.contains(i) && !added.contains(j)
                    unchanged(a[(a.startIndex + start)..<(a.startIndex + i)])
                }
            }
        }
        unchanged(before.suffix(suffix))
        return result
    }
}

public enum CanvasPageApply {
    public static func line(slug: String, title: String, option: CanvasPageOption?) -> String {
        let path = "docs/pages/\(slug).md"
        let label = (option?.displayTitle ?? title).components(separatedBy: .newlines).joined(separator: " ")
        if let option { return "Go with option \(option.key): \(label) (\(path))." }
        return "Use \(path): \(label)."
    }
}

/// Attach source positions before options and live blocks split the text. Identical labels in
/// two options must never cause the wrong box to be changed.
public struct PageChecklist {
    public struct Item: Identifiable {
        public let id: Int
        public let checked: Bool
    }

    private let source: String
    private let marker = "TR" + UUID().uuidString + ":"
    private var items = [Int: Item]()

    public init(_ source: String) {
        self.source = source
        guard source.contains("[ ]") || source.contains("[x]") || source.contains("[X]") else { return }
        var fence: PageCitations.Fence?
        var offset = 0, number = 0
        for line in source.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\n" || $0 == "\r" || $0 == "\r\n" }) {
            defer {
                offset += line.utf16.count
                if line.endIndex < source.endIndex { offset += source[line.endIndex].utf16.count }
                number += 1
            }
            let boundary = PageCitations.Fence(String(line))
            if let open = fence {
                if boundary?.closes(open) == true { fence = nil }
                continue
            }
            if let boundary { fence = boundary; continue }
            let content = line.drop(while: { $0 == " " })
            let indent = line.utf16.count - content.utf16.count
            guard indent < 4, let bullet = content.first, "-*+".contains(bullet),
                  [" [ ] ", " [x] ", " [X] "].contains(String(content.dropFirst().prefix(5))) else { continue }
            items[number] = Item(id: offset + indent + 3, checked: !content.hasPrefix(String(bullet) + " [ ] "))
        }
    }

    public func marked(_ markdown: String) -> String {
        guard !items.isEmpty else { return markdown }
        var lines = markdown.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n").components(separatedBy: "\n")
        for i in items.keys where lines.indices.contains(i) {
            lines[i] = marker + String(i) + " " + lines[i].drop(while: { $0 == " " }).dropFirst(6)
        }
        return lines.joined(separator: "\n")
    }

    public func parts(_ markdown: String) -> [(item: Item?, text: String)] {
        guard markdown.contains(marker) else { return [(nil, markdown)] }
        var result: [(Item?, String)] = [], prose = [String]()
        func flush() {
            if !prose.isEmpty { result.append((nil, prose.joined(separator: "\n"))); prose = [] }
        }
        for line in markdown.components(separatedBy: "\n") {
            if line.hasPrefix(marker), let space = line.firstIndex(of: " "),
               let number = Int(line[..<space].dropFirst(marker.count)), let item = items[number] {
                flush()
                result.append((item, String(line[line.index(after: space)...])))
            } else { prose.append(line) }
        }
        flush()
        return result
    }

    public func toggling(_ item: Item) -> String {
        (source as NSString).replacingCharacters(in: NSRange(location: item.id, length: 1), with: item.checked ? " " : "x")
    }
}
