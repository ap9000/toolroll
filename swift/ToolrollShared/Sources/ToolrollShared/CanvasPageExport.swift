import CoreGraphics
import CoreText
import Foundation

/// A portable copy has no connection to the reader or its live rows.
public struct CanvasPageExport: Sendable {
    let title, body: String
    let deck: Bool
    private var pages: [String] { deck ? CanvasSlides.split(title: title, body: body) : [body] }
    private static let note = "Live data is not included."

    public init(_ page: CanvasPageDetail.Page) {
        deck = page.frontmatter.genre == "deck"
        title = page.frontmatter.title
        body = page.body
    }

    private enum Part { case heading(String), text(String), code(String), table(CanvasPageTable) }

    private func parts(_ body: String) -> [Part] {
        let lines = body.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
        var result: [Part] = []
        var i = lines.first == "# " + title ? 1 : 0
        while i < lines.count {
            let raw = lines[i]
            if let fence = PageCitations.Fence(raw) {
                let start = i + 1
                i = start
                while i < lines.count && PageCitations.Fence(lines[i])?.closes(fence) != true { i += 1 }
                result.append(.code(lines[start..<i].joined(separator: "\n")))
            } else if raw.wholeMatch(of: /[ ]{0,3}\[\[(?:live:|\s*roadmap:)[^\[\]]+\]\]\s*/) != nil {
                // Omit standalone embeds even past the reader's six-block limit.
            } else if let match = raw.wholeMatch(of: /#{1,6}[ \t]+(.+)/) {
                result.append(.heading(String(match.1)))
            } else if let table = CanvasPageTable.read(lines, at: i) {
                result.append(.table(table))
                i += table.rows.count + 1
            } else {
                result.append(.text(raw))
            }
            i += 1
        }
        return result
    }

    public func html() -> Data {
        func escape(_ text: String) -> String {
            text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
        }
        var file = """
        <!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
        <title>\(escape(title))</title><style>
        body{max-width:68ch;margin:auto;padding:1rem;font:1rem/1.6 system-ui;overflow-wrap:anywhere}
        pre,div{white-space:pre-wrap}table{border-collapse:collapse;width:100%}
        td,th{text-align:start;padding:.4em;border-bottom:1px solid}tr{break-inside:avoid}
        section+section{break-before:page}
        @media screen{section{min-height:100svh;display:flow-root}}
        </style></head><body>
        """
        for (index, page) in pages.enumerated() {
            if deck { file += "<section>" }
            if index == 0 { file += "<h1>\(escape(title))</h1><p>\(Self.note)</p>" }
            for part in parts(page) {
                switch part {
                case .heading(let text): file += "<h2>\(escape(text))</h2>"
                case .text(let text): file += text.isEmpty ? "<br>" : "<div>\(escape(text))</div>"
                case .code(let text): file += "<pre>\(escape(text))</pre>"
                case .table(let table):
                    file += "<table><thead><tr>" + table.headers.map { "<th>\(escape($0))</th>" }.joined() + "</tr></thead><tbody>"
                    for row in table.rows { file += "<tr>" + row.map { "<td>\(escape($0))</td>" }.joined() + "</tr>" }
                    file += "</tbody></table>"
                }
            }
            if deck { file += "</section>" }
        }
        return Data((file + "</body></html>").utf8)
    }

    public func pdf() throws -> Data {
        let output = NSMutableData()
        var paper = CGRect(x: 0, y: 0, width: deck ? 792 : 612, height: deck ? 612 : 792)
        guard let consumer = CGDataConsumer(data: output as CFMutableData),
              let context = CGContext(consumer: consumer, mediaBox: &paper, nil)
        else { throw CocoaError(.fileWriteUnknown) }
        let text = NSMutableAttributedString(string: "")
        func line(_ value: String, size: CGFloat = 12, font: CTFontUIFontType = .system) {
            let face = CTFontCreateUIFontForLanguage(font, size, nil) ?? CTFontCreateWithName("Helvetica" as CFString, size, nil)
            text.append(NSAttributedString(string: value + "\n", attributes: [NSAttributedString.Key(kCTFontAttributeName as String): face]))
        }
        for (index, page) in pages.enumerated() {
            text.mutableString.setString("")
            if index == 0 {
                line(title, size: 22, font: .emphasizedSystem)
                line(Self.note + "\n", size: 10)
            }
            for part in parts(page) {
                switch part {
                case .heading(let value): line(value, size: 16, font: .emphasizedSystem)
                case .text(let value): line(value)
                case .code(let value): line(value, size: 11, font: .userFixedPitch)
                case .table(let table):
                    line(table.headers.joined(separator: "   |   "), font: .emphasizedSystem)
                    for row in table.rows { line(row.joined(separator: "   |   ")) }
                }
            }
            let layout = CTFramesetterCreateWithAttributedString(text as CFAttributedString)
            let area = paper.insetBy(dx: 48, dy: 48)
            if deck {
                let range = CFRange(location: 0, length: 0)
                let size = CTFramesetterSuggestFrameSizeWithConstraints(layout, range, nil,
                    CGSize(width: area.width, height: .greatestFiniteMagnitude), nil)
                let height = max(area.height, ceil(size.height) + 24)
                let scale = area.height / height
                let rect = CGRect(x: 0, y: 0, width: area.width, height: height)
                let frame = CTFramesetterCreateFrame(layout, range, CGPath(rect: rect, transform: nil), nil)
                guard CTFrameGetVisibleStringRange(frame).length == text.length else { throw CocoaError(.fileWriteUnknown) }
                context.beginPDFPage(nil)
                context.translateBy(x: area.minX, y: area.minY)
                context.scaleBy(x: scale, y: scale)
                CTFrameDraw(frame, context)
                context.endPDFPage()
                continue
            }
            let box = CGPath(rect: area, transform: nil)
            var position = 0
            while position < text.length {
                let frame = CTFramesetterCreateFrame(layout, CFRange(location: position, length: 0), box, nil)
                let count = CTFrameGetVisibleStringRange(frame).length
                guard count > 0 else { throw CocoaError(.fileWriteUnknown) }
                context.beginPDFPage(nil)
                CTFrameDraw(frame, context)
                context.endPDFPage()
                position += count
            }
        }
        context.closePDF()
        return output as Data
    }
}
