import Foundation
import ToolrollShared

/// The local replay offset includes gaps and never becomes a paired-device cursor.
public struct WatchOutput: Sendable, Identifiable {
    public let id = UUID()
    public private(set) var offset = 0
    private var chunks = CircularDeque<(offset: Int, bytes: Data)>()
    private var byteCount = 0
    static let byteLimit = 256 * 1024
    static let recordLimit = 500

    public init(_ records: [LiveRecord] = []) {
        for record in records { append(record) }
    }

    // A synthetic cut would itself roll off when all 500 retained records render.
    mutating func append(_ entries: [LiveWatchEntry], skipped: Int) {
        offset += skipped
        for entry in entries { append(entry.record) }
    }

    public mutating func append(_ record: LiveRecord) {
        let bytes = Self.render(record)
        guard !bytes.isEmpty else { return }
        chunks.append((offset, bytes))
        offset += 1
        byteCount += bytes.count
        while chunks.count > Self.recordLimit || byteCount > Self.byteLimit, let removed = chunks.popFirst() {
            byteCount -= removed.bytes.count
        }
    }

    /// A new view replays the retained tail. An attached view gets only
    /// additions, even after the first records have rolled off.
    public func replay(after previous: Int) -> Data {
        guard previous >= 0, previous < offset else { return Data() }
        var next = previous
        var bytes = Data()
        func gap(until end: Int) {
            guard end > next else { return }
            let count = end - next
            let noun = count == 1 ? "record" : "records"
            bytes.append(contentsOf: "… \(count) earlier \(noun) skipped\r\n".utf8)
        }
        let start = max(0, chunks.count - (offset - previous))
        for index in start..<chunks.count {
            let chunk = chunks[index]
            guard chunk.offset >= previous else { continue }
            gap(until: chunk.offset)
            bytes.append(chunk.bytes)
            next = chunk.offset + 1
        }
        gap(until: offset)
        return bytes
    }

    /// The only terminal instructions are our fixed styles. Iterate scalars
    /// so a combining mark cannot disguise ESC, BEL, C1 or a bidi override.
    private static func render(_ record: LiveRecord) -> Data {
        var result = ""
        var remaining = 16 * 1024
        var shortened = false
        func text(_ lines: [String], prefix: String = "") {
            guard !shortened else { return }
            for (index, line) in lines.enumerated() {
                guard index < 256 else {
                    shortened = true
                    result += "… [shortened]"
                    return
                }
                if index > 0 { result += "\r\n" }
                result += prefix
                for scalar in line.unicodeScalars {
                    guard remaining > 0 else {
                        shortened = true
                        result += "… [shortened]"
                        return
                    }
                    remaining -= 1
                    switch scalar.value {
                    case 9: result += "    "
                    case 10: result += "\r\n" + prefix
                    case 0...31, 127...159, 0x061c, 0x200e...0x200f, 0x202a...0x202e, 0x2066...0x2069:
                        continue
                    default: result.unicodeScalars.append(scalar)
                    }
                }
            }
        }

        switch record.kind {
        case .step:
            let kind = record.stepKind ?? "step"
            result += "\u{1b}[34m"
            if kind.utf8.count <= 7, ["command", "shell", "bash"].contains(kind.lowercased()) {
                result += "$ "
            } else {
                text([kind])
                if !shortened, record.target?.isEmpty == false { result += " " }
            }
            text([record.target ?? ""])
            result += "\u{1b}[0m"
        case .progress, .reviewer:
            text(record.text ?? [], prefix: (record.kind.author ?? "") + " › ")
        case .say, .you:
            if record.kind == .you { result += "You › " }
            text(record.text ?? [])
        case .done:
            text(record.out ?? [])
            if !result.isEmpty { result += "\r\n" }
            if record.ok == false {
                result += "\u{1b}[31m✗ Step failed\u{1b}[0m"
            } else if record.ok == true {
                result += "\u{1b}[32m✓ Step passed\u{1b}[0m"
            } else {
                result += "Step finished"
            }
        case .cut: result = record.dropped.map { "… \($0) lines skipped" } ?? "… Lines skipped"
        case .cap: result = "Output limit reached. Later lines are unavailable."
        case .child: text([record.desc ?? "Helper started"])
        case .end: result = record.ok.map { $0 ? "Helper finished" : "Helper failed" } ?? "Helper stopped"
        case .over: result = record.ok == false ? "Run failed" : "Run finished"
        case .open, .start, .other: return Data()
        }
        guard !result.isEmpty else { return Data() }
        return Data((result + "\r\n").utf8)
    }
}
