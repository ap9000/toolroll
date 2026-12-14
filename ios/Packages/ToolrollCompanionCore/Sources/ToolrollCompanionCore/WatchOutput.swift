import Foundation
import ToolrollShared

/// A local projection of one main watch window. The offset counts rendered
/// records only and never becomes a paired-device cursor.
public struct WatchOutput: Sendable, Identifiable {
    public let id = UUID()
    public private(set) var offset = 0
    private var chunks: [Data] = []
    private var byteCount = 0
    static let byteLimit = 256 * 1024
    static let recordLimit = 500

    public init(_ records: [LiveRecord] = []) {
        for record in records { append(record) }
    }

    public mutating func append(_ record: LiveRecord) {
        let bytes = Self.render(record)
        guard !bytes.isEmpty else { return }
        chunks.append(bytes)
        offset += 1
        byteCount += bytes.count
        while chunks.count > Self.recordLimit || byteCount > Self.byteLimit {
            byteCount -= chunks.removeFirst().count
        }
    }

    /// A new view replays the retained tail. An attached view gets only
    /// additions, even after the first records have rolled off.
    public func replay(after previous: Int) -> Data {
        guard previous >= 0, previous < offset else { return Data() }
        let first = offset - chunks.count
        var bytes = Data()
        if previous < first {
            let count = first - previous
            let noun = count == 1 ? "record" : "records"
            bytes.append(contentsOf: "… \(count) earlier \(noun) skipped\r\n".utf8)
        }
        for chunk in chunks.dropFirst(max(0, previous - first)) { bytes.append(chunk) }
        return bytes
    }

    /// The only terminal instructions are our fixed styles. Iterate scalars
    /// so a combining mark cannot disguise ESC, BEL, C1 or a bidi override.
    private static func render(_ record: LiveRecord) -> Data {
        var result = ""
        var remaining = 16 * 1024
        var shortened = false
        func text(_ lines: [String]) {
            guard !shortened else { return }
            for (index, line) in lines.enumerated() {
                guard index < 256 else {
                    shortened = true
                    result += "… [shortened]"
                    return
                }
                if index > 0 { result += "\r\n" }
                for scalar in line.unicodeScalars {
                    guard remaining > 0 else {
                        shortened = true
                        result += "… [shortened]"
                        return
                    }
                    remaining -= 1
                    switch scalar.value {
                    case 9: result += "    "
                    case 10: result += "\r\n"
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
        case .end: result = record.ok == false ? "Helper failed" : "Helper finished"
        case .over: result = record.ok == false ? "Run failed" : "Run finished"
        case .open, .start, .other: return Data()
        }
        guard !result.isEmpty else { return Data() }
        return Data((result + "\r\n").utf8)
    }
}
