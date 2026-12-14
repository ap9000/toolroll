import Foundation

struct GhosttyOutput {
    private enum State { case text, escape, csi, osc, discard }
    private var state = State.text
    private var parameters: [UInt8] = []
    private(set) var bracketedPaste = false
    private(set) var applicationCursor = false
    private(set) var alternate = false

    mutating func filter(_ data: Data) -> Data {
        if state == .text && !data.contains(27) { return data }
        var output = Data()
        output.reserveCapacity(data.count)
        for byte in data {
            if byte == 27 {
                if state == .escape { output.append(27) }
                state = .escape
                parameters.removeAll(keepingCapacity: true)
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
                    if byte == 99 { self = Self() }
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
            case 2004: bracketedPaste = enabled
            default: break
            }
        }
    }
}
