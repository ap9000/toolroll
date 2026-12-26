import Foundation
import ToolrollShared

public enum CanvasPageMarkdown {
    public static func isWebLink(_ url: URL) -> Bool {
        ["http", "https"].contains(url.scheme?.lowercased() ?? "") && url.host?.isEmpty == false
    }

    public static func inline(_ raw: String, citations: PageCitations? = nil) -> AttributedString {
        guard let parsed = try? AttributedString(markdown: raw, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
        else { return AttributedString(raw) }
        var output = AttributedString()
        for run in parsed.runs {
            var part = AttributedString(parsed[run.range])
            part.imageURL = nil
            if let url = run.link, !isWebLink(url) || run.imageURL != nil { part.link = nil }
            guard run.link == nil, run.imageURL == nil, run.inlinePresentationIntent?.contains(.code) != true else {
                output += part
                continue
            }
            let text = String(part.characters)
            var start = text.startIndex
            for match in text.matches(of: /\[\[\s*([a-z0-9-]{1,80})\s*(?:\|([^\]\n]{0,200}))?\]\]/) {
                let name = String(match.1)
                guard ToolrollClient.validPageName(name) else { continue }
                output += AttributedString(String(text[start..<match.range.lowerBound]), attributes: run.attributes)
                let label = match.2.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
                var link = AttributedString(label.isEmpty ? name : label, attributes: run.attributes)
                link.link = URL(string: "canvas-wiki://page/" + name)
                output += link
                start = match.range.upperBound
            }
            output += AttributedString(String(text[start...]), attributes: run.attributes)
        }
        return citations?.links(in: output) ?? output
    }
}
