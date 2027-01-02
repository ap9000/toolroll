import Foundation

public extension String {
    var visible: String {
        split(whereSeparator: { $0 == " " || $0 == "\u{A0}" || $0 == "\t" || $0 == "\u{B}" || $0 == "\u{C}" || $0 == "\n" || $0 == "\r" || $0 == "\r\n" })
            .joined(separator: " ").naming(lines: false)
    }

    var visibleLines: String { replacingOccurrences(of: "\r\n", with: "\n").naming(lines: true) }

    private func naming(lines: Bool) -> String {
        let all = Array(unicodeScalars)
        var out = String.UnicodeScalarView()
        for (at, one) in all.enumerated() {
            let kind = one.properties.generalCategory
            guard kind == .control || kind == .format || kind == .lineSeparator || kind == .paragraphSeparator || one.properties.isDefaultIgnorableCodePoint else {
                out.append(one)
                continue
            }
            let before = at > 0 ? all[at - 1] : nil
            let keeps: Bool = switch one.value {
            case 0x09, 0x0A: lines
            case 0xFE0E, 0xFE0F: before?.properties.isEmoji == true
            case 0x200D: before.map { $0.value == 0xFE0F || ($0.value > 0xFF && $0.properties.isEmoji) } == true
                && at + 1 < all.count && all[at + 1].value > 0xFF && all[at + 1].properties.isEmoji
            default: false
            }
            if keeps { out.append(one) } else { out.append(contentsOf: "⟦U+\(String(format: "%04X", one.value))⟧".unicodeScalars) }
        }
        return String(out)
    }
}
