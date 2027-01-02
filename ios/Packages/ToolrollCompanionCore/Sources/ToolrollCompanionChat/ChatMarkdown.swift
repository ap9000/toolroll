import Foundation
import ToolrollShared

public enum ChatMarkdown {
    public enum Block: Equatable, Sendable {
        case prose(String)
        case code(language: String?, text: String)
    }

    public static func blocks(_ text: String, page: Bool = false) -> [Block] {
        var fence: PageCitations.Fence?
        var blocks: [Block] = []
        var prose: [String] = []
        var code: [String]? = nil
        var language: String? = nil
        func flushProse() {
            let joined = prose.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !joined.isEmpty { blocks.append(.prose(joined)) }
            prose = []
        }
        let source = page ? text.replacingOccurrences(of: "\r\n", with: "\n") : text
        for raw in source.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            let marker = page ? PageCitations.Fence(raw) : nil
            let boundary = fence.map { marker?.closes($0) == true } ?? (marker != nil)
            if page ? boundary : line.hasPrefix("```") {
                if let open = code {
                    blocks.append(.code(language: language, text: open.joined(separator: "\n")))
                    code = nil
                    language = nil
                    fence = nil
                } else {
                    flushProse()
                    fence = marker
                    let tag = marker?.info ?? line.dropFirst(3).trimmingCharacters(in: .whitespaces)
                    language = tag.isEmpty ? nil : tag
                    code = []
                }
                continue
            }
            if code != nil {
                code!.append(raw)
            } else {
                let shown = proseLine(raw)
                if page, shown != raw, line.hasPrefix("#"), prose.last?.isEmpty == false { prose.append("") }
                prose.append(shown)
            }
        }
        if let open = code { blocks.append(.code(language: language, text: open.joined(separator: "\n"))) }
        flushProse()
        return blocks
    }

    private static func proseLine(_ raw: String) -> String {
        let indent = raw.prefix { $0 == " " }
        let body = raw.dropFirst(indent.count)
        if body.hasPrefix("- ") || body.hasPrefix("* ") || body.hasPrefix("+ ") {
            return String(indent) + "• " + body.dropFirst(2)
        }
        if let range = body.range(of: #"^#{1,6} "#, options: .regularExpression) {
            return "**" + body[range.upperBound...] + "**"
        }
        return raw
    }
}

public struct ChatSource: Identifiable, Sendable {
    public var id: String { url.absoluteString }
    public let url: URL
    public let host: String

    public static func sources(in text: String) -> [Self] {
        guard text.localizedCaseInsensitiveContains("https://") else { return [] }
        var seen = Set<String>()
        var results: [Self] = []
        for case .prose(let prose) in ChatMarkdown.blocks(text) {
            guard let parsed = try? AttributedString(markdown: prose, options: .init(
                interpretedSyntax: .inlineOnlyPreservingWhitespace)) else { continue }
            for run in parsed.runs {
                guard let url = run.link, run.imageURL == nil,
                      url.scheme?.lowercased() == "https", url.user == nil, url.password == nil,
                      url.port == nil || url.port == 443,
                      let host = url.host(percentEncoded: true)?.lowercased(),
                      host.wholeMatch(of: /[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}/) != nil,
                      !host.hasSuffix(".local"), !host.hasSuffix(".localhost"),
                      host.utf8.count <= 253, host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({
                          !$0.isEmpty && $0.utf8.count <= 63 && !$0.hasPrefix("-") && !$0.hasSuffix("-")
                      }), var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { continue }
                components.scheme = "https"
                components.host = host
                components.port = nil
                components.fragment = nil
                guard let canonical = components.url, seen.insert(canonical.absoluteString).inserted else { continue }
                results.append(Self(url: url, host: host))
                if results.count == 32 { return results }
            }
        }
        return results
    }
}
