import Foundation

public struct TerminalOutputFilter: Sendable {
    public init() {}
    private enum State { case text, escape, csi, osc, discard, discardEscape }
    private var state = State.text
    private var parameters: [UInt8] = []
    public private(set) var pasteRevision: UInt64 = 0
    public private(set) var bracketedPaste = false
    public var atTextBoundary: Bool { state == .text }

    private mutating func resetModes() {
        pasteRevision &+= 1
        bracketedPaste = false
        applicationCursor = false
        alternate = false
    }
    public private(set) var applicationCursor = false
    public private(set) var alternate = false

    public mutating func filter(_ data: Data) -> Data {
        if state == .text && !data.contains(27) { return data }
        var output = Data()
        output.reserveCapacity(data.count)
        for byte in data {
            if byte == 27 {
                switch state {
                case .discard:
                    state = .discardEscape
                case .discardEscape:
                    state = .escape
                    parameters.removeAll(keepingCapacity: true)
                case .escape:
                    output.append(27)
                    parameters.removeAll(keepingCapacity: true)
                default:
                    state = .escape
                    parameters.removeAll(keepingCapacity: true)
                }
                continue
            }
            switch state {
            case .text:
                output.append(byte)
            case .escape:
                if byte == 93 {
                    state = .osc
                } else {
                    output.append(27)
                    output.append(byte)
                    state = byte == 91 ? .csi : .text
                    if byte == 99 { resetModes() }
                }
            case .csi:
                output.append(byte)
                if (0x40...0x7e).contains(byte) {
                    if (byte == 104 || byte == 108) && parameters.first == 63 {
                        applyModes(enabled: byte == 104)
                    }
                    state = .text
                } else if parameters.count < 64 {
                    parameters.append(byte)
                } else {
                    state = .text
                }
            case .osc:
                if (48...57).contains(byte), parameters.count < 4 {
                    parameters.append(byte)
                } else if byte == 59, let command = Int(String(decoding: parameters, as: UTF8.self)),
                          [0, 1, 2, 4, 7, 8, 10, 11, 12, 104, 110, 111, 112, 133].contains(command) {
                    output.append(contentsOf: [27, 93])
                    output.append(contentsOf: parameters)
                    output.append(byte)
                    state = .text
                } else {
                    output.append(24)
                    state = isTerminator(byte) ? .text : .discard
                }
            case .discard:
                if isTerminator(byte) { state = .text }
            case .discardEscape:
                if byte == 92 {
                    state = .text
                } else if byte == 93 {
                    parameters.removeAll(keepingCapacity: true)
                    state = .osc
                } else {
                    output.append(27)
                    output.append(byte)
                    parameters.removeAll(keepingCapacity: true)
                    state = byte == 91 ? .csi : .text
                    if byte == 99 { resetModes() }
                }
            }
        }
        return output
    }

    private func isTerminator(_ byte: UInt8) -> Bool {
        byte == 7 || byte == 24 || byte == 26
    }

    private mutating func applyModes(enabled: Bool) {
        for field in parameters.dropFirst().split(separator: 59) {
            switch Int(String(decoding: field, as: UTF8.self)) {
            case 1: applicationCursor = enabled
            case 47, 1047, 1049: alternate = enabled
            case 2004:
                if bracketedPaste != enabled { pasteRevision &+= 1 }
                bracketedPaste = enabled
            default: break
            }
        }
    }
}

/// macOS virtual key codes are stable across keyboard layouts. UIKit translates HID usages at its boundary.
public enum TerminalCodec {
    public static func link(_ link: String) -> URL? {
        guard link.utf8.count <= 2048, !link.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
              let url = URL(string: link, encodingInvalidCharacters: false),
              ["https", "http"].contains(url.scheme?.lowercased()), url.host?.isEmpty == false,
              url.user == nil, url.password == nil else { return nil }
        return url
    }

    public static func key(_ code: UInt16 = .max, characters: String? = nil, applicationCursor: Bool = false,
                           shift: Bool = false, control: Bool = false, alt optionAsMeta: Bool = false) -> String? {
        let modifier = 1 + (shift ? 1 : 0) + (optionAsMeta ? 2 : 0)
            + (control ? 4 : 0)
        let meta = optionAsMeta ? "\u{1b}" : ""
        switch code {
        case 36, 76: return meta + "\r"
        case 48: return shift ? "\u{1b}[Z" : meta + "\t"
        case 51: return meta + (control ? "\u{08}" : "\u{7f}")
        case 53: return "\u{1b}"
        default: break
        }
        let arrows: [UInt16: String] = [123: "D", 124: "C", 125: "B", 126: "A", 115: "H", 119: "F"]
        let functions: [UInt16: String] = [122: "P", 120: "Q", 99: "R", 118: "S"]
        if let final = arrows[code] ?? functions[code] {
            if modifier > 1 { return "\u{1b}[1;\(modifier)\(final)" }
            return (applicationCursor || functions[code] != nil ? "\u{1b}O" : "\u{1b}[") + final
        }
        let numbered: [UInt16: Int] = [114: 2, 117: 3, 116: 5, 121: 6, 96: 15, 97: 17, 98: 18,
                                      100: 19, 101: 20, 109: 21, 103: 23, 111: 24]
        if let code = numbered[code] {
            return "\u{1b}[\(code)" + (modifier == 1 ? "~" : ";\(modifier)~")
        }
        if control, characters?.utf8.count == 1, let raw = characters?.utf8.first {
            let key = (97...122).contains(raw) ? raw - 32 : raw
            switch key {
            case 32, 50: return meta + "\u{00}"
            case 51: return meta + "\u{1b}"
            case 52: return meta + "\u{1c}"
            case 53: return meta + "\u{1d}"
            case 54: return meta + "\u{1e}"
            case 55, 45, 47: return meta + "\u{1f}"
            case 56, 63: return meta + "\u{7f}"
            case 64...95: return meta + String(UnicodeScalar(key & 31))
            default: break
            }
        }
        if optionAsMeta, !control,
           let chars = characters,
           chars.unicodeScalars.count == 1,
           let scalar = chars.unicodeScalars.first,
           (0x20...0x7e).contains(scalar.value) {
            return "\u{1b}" + chars
        }
        return nil
    }
}

public struct TerminalPaste: Equatable, Sendable {
    public let text: String
    public let bracketed: Bool
    public let payload: String
    public var requiresReview: Bool { text.contains(where: { $0.isNewline || $0 == "\t" }) }

    public init?(_ source: String, bracketed: Bool) {
        guard source.utf8.count <= 16_384 else { return nil }
        let start = "\u{1b}[200~", end = "\u{1b}[201~"
        let clean = source.replacingOccurrences(of: start, with: "").replacingOccurrences(of: end, with: "")
        // Reject residual ESC (including reassembled delimiters), C1 and invisible format controls.
        guard !clean.isEmpty, clean.unicodeScalars.allSatisfy({
            [9, 10, 13].contains($0.value) || !CharacterSet.controlCharacters.contains($0)
        }) else { return nil }
        self.text = clean
        self.bracketed = bracketed
        payload = bracketed ? start + clean + end : clean
        guard payload.utf8.count <= 16_384 else { return nil }
    }
}
