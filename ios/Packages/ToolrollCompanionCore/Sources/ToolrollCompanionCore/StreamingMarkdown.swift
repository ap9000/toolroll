import Foundation

public struct StreamingMarkdown: Sendable {
    public typealias Block = ChatMarkdownCache.ParsedBlock
    private var source = ""
    private var committedBytes = 0
    private var completed: [Block] = []

    public init() {}

    public mutating func render(_ text: String) -> [Block] {
        if !text.utf8.starts(with: source.utf8) {
            completed.removeAll(keepingCapacity: true)
            committedBytes = 0
        }
        source = text
        let tail = String(decoding: text.utf8.dropFirst(committedBytes), as: UTF8.self)
        var start = tail.startIndex
        var cursor = start
        var code = false
        func finish(_ end: String.Index) {
            completed.append(contentsOf: ChatMarkdownCache.parseBlocks(String(tail[start..<end])))
            committedBytes += tail[start..<end].utf8.count
            start = end
        }
        while let newline = tail[cursor...].firstIndex(of: "\n") {
            let line = tail[cursor..<newline]
            let next = tail.index(after: newline)
            if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                if code { finish(next) }
                else if cursor != start { finish(cursor) }
                code.toggle()
            } else if !code && line.isEmpty {
                finish(next)
            }
            cursor = next
        }
        return completed + ChatMarkdownCache.parseBlocks(String(tail[start...]))
    }
}
