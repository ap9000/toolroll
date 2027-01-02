import Foundation

public enum TerminalMouseTracking: Equatable, Sendable {
    case none
    case normal
    case buttonEvent
    case anyEvent
}

public enum TerminalMouseButton: UInt8, Equatable, Sendable {
    case left = 0
    case middle = 1
    case right = 2
    case none = 3
    case wheelUp = 64
    case wheelDown = 65
    case wheelLeft = 66
    case wheelRight = 67
}

public enum TerminalMousePhase: Equatable, Sendable {
    case press
    case release
    case motion
}

public struct TerminalKittyKeyboardFlags: OptionSet, Hashable, Sendable {
    public let rawValue: UInt8

    public init(rawValue: UInt8) {
        self.rawValue = rawValue & 0x1f
    }

    public static let disambiguate = Self(rawValue: 1 << 0)
    public static let reportEvents = Self(rawValue: 1 << 1)
    public static let reportAlternates = Self(rawValue: 1 << 2)
    public static let reportAllKeys = Self(rawValue: 1 << 3)
    public static let reportText = Self(rawValue: 1 << 4)
}

public enum TerminalKeyEventType: Int, Equatable, Sendable {
    case press = 1
    case repeatPress = 2
    case release = 3
}

public actor TerminalOutputPipeline {
    private var modes = TerminalOutputFilter()
    private var replay = Data()

    public init() {}

    public func appendReplay(_ bytes: Data) {
        replay.append(modes.filter(bytes))
    }

    public func finishReplay() -> (bytes: Data, modes: TerminalOutputFilter) {
        defer { replay = Data() }
        return (replay, modes)
    }

    public func live(_ bytes: Data) -> (bytes: Data, modes: TerminalOutputFilter) {
        let filtered = modes.filter(bytes)
        return (filtered, modes)
    }

    public nonisolated static func drain(_ barrier: @escaping @Sendable () -> Bool) async -> Bool {
        await withCheckedContinuation { completion in
            DispatchQueue.global(qos: .userInitiated).async {
                completion.resume(returning: barrier())
            }
        }
    }

    public nonisolated static func admit(_ bytes: Int, pending: @Sendable () -> Int,
                                         barrier: @escaping @Sendable () -> Bool) async -> Bool {
        guard pending() > 512 * 1024 - bytes else { return true }
        guard await drain(barrier) else { return false }
        return pending() <= 128 * 1024
    }
}

public struct TerminalOutputFilter: Sendable {
    private static let kittyStackLimit = 16

    public init() {}
    private enum State { case text, escape, csi, osc, link, discard, discardEscape }
    private var state = State.text
    private var parameters: [UInt8] = []
    private var utf8Remaining: UInt8 = 0
    private var pendingC2 = false
    private var kittyNormalFlags: UInt8 = 0
    private var kittyNormalStack: [UInt8] = []
    private var kittyAlternateFlags: UInt8 = 0
    private var kittyAlternateStack: [UInt8] = []
    public private(set) var pasteRevision: UInt64 = 0
    public private(set) var bracketedPaste = false
    public var atTextBoundary: Bool { state == .text && utf8Remaining == 0 && !pendingC2 }

    private mutating func resetModes() {
        pasteRevision &+= 1
        bracketedPaste = false
        applicationCursor = false
        alternate = false
        mouseTracking = .none
        mouseSGR = false
        alternateScroll = true
        kittyNormalFlags = 0
        kittyNormalStack.removeAll(keepingCapacity: true)
        kittyAlternateFlags = 0
        kittyAlternateStack.removeAll(keepingCapacity: true)
    }
    public private(set) var applicationCursor = false
    public private(set) var alternate = false
    public private(set) var mouseTracking: TerminalMouseTracking = .none
    public private(set) var mouseSGR = false
    public private(set) var alternateScroll = true
    public var mouseReporting: Bool { mouseTracking != .none }
    public var kittyKeyboardFlags: TerminalKittyKeyboardFlags {
        TerminalKittyKeyboardFlags(rawValue: alternate ? kittyAlternateFlags : kittyNormalFlags)
    }

    public mutating func filter(_ data: Data, replay: Bool = false) -> Data {
        if atTextBoundary && !data.contains(where: { $0 == 27 || $0 >= 0x80 || (replay && $0 == 7) }) {
            return data
        }
        var output = Data()
        output.reserveCapacity(data.count)
        for byte in data {
            if pendingC2 {
                pendingC2 = false
                if byte == 0x9d {
                    parameters.removeAll(keepingCapacity: true)
                    state = .osc
                    continue
                }
                if byte == 0x9b {
                    parameters.removeAll(keepingCapacity: true)
                    output.append(contentsOf: [0xc2, 0x9b])
                    state = .csi
                    continue
                }
                if byte == 0x9c {
                    handleStringTerminator(bytes: [0xc2, 0x9c], output: &output)
                    continue
                }
                if (0x80...0xbf).contains(byte) {
                    emitNonControlByte(0xc2, output: &output)
                    emitNonControlByte(byte, output: &output)
                    continue
                }
                emitNonControlByte(0xc2, output: &output)
            }
            if utf8Remaining > 0 {
                if (0x80...0xbf).contains(byte) {
                    utf8Remaining -= 1
                    emitNonControlByte(byte, output: &output)
                    continue
                }
                utf8Remaining = 0
            }
            if replay && byte == 7 {
                switch state {
                case .text, .link: output.append(contentsOf: [27, 92]); state = .text
                case .csi, .escape: break
                default: state = .text
                }
                continue
            }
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
            if byte == 0xc2 {
                if state == .escape {
                    output.append(27)
                    state = .text
                } else if state == .discardEscape {
                    state = .discard
                }
                pendingC2 = true
                continue
            }
            if byte >= 0xc3 && byte <= 0xf4 {
                if byte <= 0xdf {
                    utf8Remaining = 1
                } else if byte <= 0xef {
                    utf8Remaining = 2
                } else {
                    utf8Remaining = 3
                }
                emitNonControlByte(byte, output: &output)
                continue
            }
            if byte == 0x9d {
                parameters.removeAll(keepingCapacity: true)
                state = .osc
                continue
            }
            if byte == 0x9b {
                parameters.removeAll(keepingCapacity: true)
                output.append(0x9b)
                state = .csi
                continue
            }
            if byte == 0x9c {
                handleStringTerminator(bytes: [0x9c], output: &output)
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
                    } else if byte == 117 {
                        applyKittyKeyboard()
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
                    state = command == 8 ? .link : .text
                } else {
                    output.append(24)
                    state = isTerminator(byte) ? .text : .discard
                }
            case .link:
                if byte >= 128 { appendEncoded(byte, to: &output) }
                else { output.append(byte) }
                if isTerminator(byte) { state = .text }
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

    private mutating func handleStringTerminator(bytes: [UInt8], output: inout Data) {
        switch state {
        case .discard, .discardEscape:
            state = .text
        case .osc:
            output.append(24)
            state = .text
        case .escape:
            output.append(27)
            output.append(contentsOf: bytes)
            state = .text
        case .csi, .link:
            output.append(contentsOf: bytes)
            state = .text
        case .text:
            output.append(contentsOf: bytes)
        }
    }

    private mutating func emitNonControlByte(_ byte: UInt8, output: inout Data) {
        switch state {
        case .osc:
            output.append(24)
            state = .discard
        case .discard, .discardEscape:
            state = .discard
        case .link:
            appendEncoded(byte, to: &output)
        default:
            if state == .escape { output.append(27) }
            output.append(byte)
            state = .text
        }
    }

    private func appendEncoded(_ byte: UInt8, to output: inout Data) {
        func digit(_ n: UInt8) -> UInt8 { n < 10 ? n + 48 : n + 55 }
        output.append(37)
        output.append(digit(byte >> 4))
        output.append(digit(byte & 15))
    }

    private func isTerminator(_ byte: UInt8) -> Bool {
        byte == 7 || byte == 24 || byte == 26
    }

    private mutating func applyModes(enabled: Bool) {
        for field in parameters.dropFirst().split(separator: 59) {
            switch Int(String(decoding: field, as: UTF8.self)) {
            case 1: applicationCursor = enabled
            case 47, 1047, 1049: alternate = enabled
            case 1000: mouseTracking = enabled ? .normal : .none
            case 1002: mouseTracking = enabled ? .buttonEvent : .none
            case 1003: mouseTracking = enabled ? .anyEvent : .none
            case 1006: mouseSGR = enabled
            case 1007: alternateScroll = enabled
            case 2004:
                if bracketedPaste != enabled { pasteRevision &+= 1 }
                bracketedPaste = enabled
            default: break
            }
        }
    }

    private mutating func applyKittyKeyboard() {
        guard let prefix = parameters.first, prefix == 60 || prefix == 61 || prefix == 62 else { return }
        let parts = parameters.dropFirst().split(separator: 59, omittingEmptySubsequences: false)
        func number(_ index: Int, fallback: Int) -> Int? {
            guard parts.indices.contains(index), !parts[index].isEmpty else { return fallback }
            guard parts[index].allSatisfy({ (48...57).contains($0) }) else { return nil }
            return Int(String(decoding: parts[index], as: UTF8.self))
        }
        guard parts.count <= (prefix == 61 ? 2 : 1), let raw = number(0, fallback: 0),
              let mode = number(1, fallback: 1) else { return }
        let mask = UInt8(raw & 31)
        func apply(_ flags: inout UInt8, _ stack: inout [UInt8]) {
            switch prefix {
            case 62:
                if stack.count >= Self.kittyStackLimit { stack.removeFirst() }
                stack.append(flags)
                flags = mask
            case 60:
                let count = max(1, raw)
                flags = count > stack.count ? 0 : stack[stack.count - count]
                stack.removeLast(min(count, stack.count))
            default:
                switch mode {
                case 0, 1: flags = mask
                case 2: flags |= mask
                case 3: flags &= ~mask
                default: break
                }
            }
        }
        if alternate { apply(&kittyAlternateFlags, &kittyAlternateStack) }
        else { apply(&kittyNormalFlags, &kittyNormalStack) }
    }
}

/// macOS virtual key codes are stable across keyboard layouts. UIKit translates HID usages at its boundary.
public enum TerminalCodec {
    private static let usBaseLayoutScalar: [UInt16: UInt32] = [
        0: 97, 1: 115, 2: 100, 3: 102, 4: 104, 5: 103, 6: 122, 7: 120, 8: 99, 9: 118,
        11: 98, 12: 113, 13: 119, 14: 101, 15: 114, 16: 121, 17: 116, 18: 49, 19: 50,
        20: 51, 21: 52, 22: 54, 23: 53, 24: 61, 25: 57, 26: 55, 27: 45, 28: 56, 29: 48,
        30: 93, 31: 111, 32: 117, 33: 91, 34: 105, 35: 112, 37: 108, 38: 106, 39: 39,
        40: 107, 41: 59, 42: 92, 43: 44, 44: 47, 45: 110, 46: 109, 47: 46, 50: 96,
    ]

    public static func link(_ link: String) -> URL? {
        guard link.utf8.count <= 2048, !link.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
              !link.contains("\\"), let url = URL(string: link, encodingInvalidCharacters: false),
              ["https", "http"].contains(url.scheme?.lowercased()), url.host?.isEmpty == false,
              url.user == nil, url.password == nil, url.host(percentEncoded: true)?.contains("%") == false else { return nil }
        return url
    }

    public static func mouse(
        button: TerminalMouseButton,
        phase: TerminalMousePhase,
        col: Int,
        row: Int,
        sgr: Bool,
        shift: Bool = false,
        alt: Bool = false,
        control: Bool = false
    ) -> String? {
        guard col >= 1, row >= 1 else { return nil }
        var cb = Int(button.rawValue)
        if phase == .motion { cb |= 32 }
        if shift { cb |= 4 }
        if alt { cb |= 8 }
        if control { cb |= 16 }
        if sgr {
            let suffix = phase == .release ? "m" : "M"
            return "\u{1b}[<\(cb);\(col);\(row)\(suffix)"
        }
        if phase == .release {
            cb = (cb & ~3) | 3
        }
        guard cb + 32 <= 127, col <= 95, row <= 95,
              let bScalar = UnicodeScalar(cb + 32),
              let xScalar = UnicodeScalar(col + 32),
              let yScalar = UnicodeScalar(row + 32) else { return nil }
        return "\u{1b}[M\(bScalar)\(xScalar)\(yScalar)"
    }

    public static func alternateScroll(up: Bool, applicationCursor: Bool) -> String {
        (applicationCursor ? "\u{1b}O" : "\u{1b}[") + (up ? "A" : "B")
    }

    public static func modifierKey(
        _ code: UInt16,
        eventType: TerminalKeyEventType,
        kittyFlags: TerminalKittyKeyboardFlags,
        shift: Bool = false,
        control: Bool = false,
        alt: Bool = false,
        superKey: Bool = false,
        capsLock: Bool = false
    ) -> String? {
        guard kittyFlags.contains(.reportAllKeys) else { return nil }
        let wantsEvents = kittyFlags.contains(.reportEvents)
        if eventType == .release && !wantsEvents { return nil }
        let kittyCode: Int
        switch code {
        case 56: kittyCode = 57441
        case 60: kittyCode = 57447
        case 59: kittyCode = 57442
        case 62: kittyCode = 57448
        case 58: kittyCode = 57443
        case 61: kittyCode = 57449
        case 55: kittyCode = 57444
        case 54: kittyCode = 57450
        case 57: kittyCode = 57358
        default: return nil
        }
        let modBits = (shift ? 1 : 0) | (alt ? 2 : 0) | (control ? 4 : 0) | (superKey ? 8 : 0) | (capsLock ? 64 : 0)
        let reportEvent = wantsEvents && eventType != .press
        if modBits == 0 && !reportEvent {
            return "\u{1b}[\(kittyCode)u"
        }
        let modParam = 1 + modBits
        return reportEvent ? "\u{1b}[\(kittyCode);\(modParam):\(eventType.rawValue)u" : "\u{1b}[\(kittyCode);\(modParam)u"
    }

    private static func printableScalar(from text: String?) -> UnicodeScalar? {
        guard let text, text.unicodeScalars.count == 1, let scalar = text.unicodeScalars.first else { return nil }
        let value = scalar.value
        guard value >= 0x20, !(0x7f...0x9f).contains(value), !(0xf700...0xf8ff).contains(value) else { return nil }
        return scalar
    }

    public static func key(
        _ code: UInt16 = .max,
        characters: String? = nil,
        applicationCursor: Bool = false,
        shift: Bool = false,
        control: Bool = false,
        alt optionAsMeta: Bool = false,
        kittyFlags: TerminalKittyKeyboardFlags = [],
        eventType: TerminalKeyEventType = .press,
        unshiftedCharacters: String? = nil,
        shiftedCharacters: String? = nil,
        text: String? = nil,
        capsLock: Bool = false,
        superKey: Bool = false
    ) -> String? {
        if !kittyFlags.isEmpty {
            return kittyKey(
                code,
                characters: characters,
                applicationCursor: applicationCursor,
                shift: shift,
                control: control,
                alt: optionAsMeta,
                kittyFlags: kittyFlags,
                eventType: eventType,
                unshiftedCharacters: unshiftedCharacters,
                shiftedCharacters: shiftedCharacters,
                text: text,
                capsLock: capsLock,
                superKey: superKey
            )
        }
        guard eventType != .release else { return nil }
        return legacyKey(code, characters: characters, applicationCursor: applicationCursor,
                         shift: shift, control: control, alt: optionAsMeta)
    }

    private static let arrows: [UInt16: String] = [123: "D", 124: "C", 125: "B", 126: "A", 115: "H", 119: "F"]
    private static let functions: [UInt16: String] = [122: "P", 120: "Q", 99: "R", 118: "S"]
    private static let numbered: [UInt16: Int] = [114: 2, 117: 3, 116: 5, 121: 6, 96: 15, 97: 17, 98: 18,
                                      100: 19, 101: 20, 109: 21, 103: 23, 111: 24]

    private static func legacyKey(
        _ code: UInt16,
        characters: String?,
        applicationCursor: Bool,
        shift: Bool,
        control: Bool,
        alt optionAsMeta: Bool
    ) -> String? {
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
        if let final = arrows[code] ?? functions[code] {
            if modifier > 1 { return "\u{1b}[1;\(modifier)\(final)" }
            return (applicationCursor || functions[code] != nil ? "\u{1b}O" : "\u{1b}[") + final
        }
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

    private static func kittyKey(
        _ code: UInt16,
        characters: String?,
        applicationCursor: Bool,
        shift: Bool,
        control: Bool,
        alt optionAsMeta: Bool,
        kittyFlags: TerminalKittyKeyboardFlags,
        eventType: TerminalKeyEventType,
        unshiftedCharacters: String?,
        shiftedCharacters: String?,
        text: String?,
        capsLock: Bool,
        superKey: Bool
    ) -> String? {
        let wantsAllKeys = kittyFlags.contains(.reportAllKeys)
        let wantsDisambiguate = kittyFlags.contains(.disambiguate) || wantsAllKeys
        let wantsEvents = kittyFlags.contains(.reportEvents)
        let wantsAlternates = kittyFlags.contains(.reportAlternates)
        let wantsText = wantsAllKeys && kittyFlags.contains(.reportText)
        if eventType == .release && !wantsEvents { return nil }

        let nonLockMods = (shift ? 1 : 0) | (optionAsMeta ? 2 : 0) | (control ? 4 : 0) | (superKey ? 8 : 0)
        let modBits = nonLockMods | (capsLock ? 64 : 0)
        let reportEvent = wantsEvents && eventType != .press
        let modField: String = if modBits == 0 && !reportEvent {
            ""
        } else if reportEvent {
            "\(1 + modBits):\(eventType.rawValue)"
        } else {
            "\(1 + modBits)"
        }

        func associatedTextField() -> String? {
            guard wantsText, eventType != .release, !control, !optionAsMeta, !superKey,
                  let text, !text.isEmpty else { return nil }
            var values: [String] = []
            for scalar in text.unicodeScalars {
                let v = scalar.value
                guard v >= 0x20, !(0x7f...0x9f).contains(v), !(0xf700...0xf8ff).contains(v) else { return nil }
                values.append(String(v))
            }
            return values.isEmpty ? nil : values.joined(separator: ":")
        }

        func encodeCsiU(keyCode: Int, shifted: Int? = nil, baseLayout: Int? = nil, allowText: Bool = false) -> String {
            var keyField = String(keyCode)
            if wantsAlternates {
                let shiftedPart = shift ? shifted.flatMap({ $0 != keyCode ? $0 : nil }) : nil
                let basePart = baseLayout.flatMap({ $0 != keyCode ? $0 : nil })
                if let shiftedPart, let basePart {
                    keyField += ":\(shiftedPart):\(basePart)"
                } else if let shiftedPart {
                    keyField += ":\(shiftedPart)"
                } else if let basePart {
                    keyField += "::\(basePart)"
                }
            }
            if allowText, let tf = associatedTextField() {
                let mf = modField.isEmpty ? "1" : modField
                return "\u{1b}[\(keyField);\(mf);\(tf)u"
            }
            if !modField.isEmpty {
                return "\u{1b}[\(keyField);\(modField)u"
            }
            return "\u{1b}[\(keyField)u"
        }

        switch code {
        case 53:
            if wantsDisambiguate { return encodeCsiU(keyCode: 27) }
            return eventType == .release ? nil : "\u{1b}"
        case 36, 76:
            if code == 76 && wantsAllKeys { return encodeCsiU(keyCode: 57414) }
            if wantsAllKeys { return encodeCsiU(keyCode: 13) }
            if eventType == .release { return nil }
            if wantsDisambiguate && (nonLockMods != 0 || reportEvent) {
                return encodeCsiU(keyCode: 13)
            }
            return (optionAsMeta ? "\u{1b}" : "") + "\r"
        case 48:
            if wantsAllKeys { return encodeCsiU(keyCode: 9) }
            if eventType == .release { return nil }
            if wantsDisambiguate && (nonLockMods != 0 || reportEvent) {
                return encodeCsiU(keyCode: 9)
            }
            return shift ? "\u{1b}[Z" : (optionAsMeta ? "\u{1b}" : "") + "\t"
        case 51:
            if wantsAllKeys { return encodeCsiU(keyCode: 127) }
            if eventType == .release { return nil }
            if wantsDisambiguate && (nonLockMods != 0 || reportEvent) {
                return encodeCsiU(keyCode: 127)
            }
            return (optionAsMeta ? "\u{1b}" : "") + (control ? "\u{08}" : "\u{7f}")
        case 99:
            if wantsDisambiguate || reportEvent {
                return modField.isEmpty ? "\u{1b}[13~" : "\u{1b}[13;\(modField)~"
            }
            return modField.isEmpty ? "\u{1b}OR" : "\u{1b}[1;\(modField)R"
        default:
            break
        }

        if let final = arrows[code] ?? functions[code] {
            if !modField.isEmpty { return "\u{1b}[1;\(modField)\(final)" }
            if functions[code] != nil {
                return (wantsDisambiguate ? "\u{1b}[" : "\u{1b}O") + final
            }
            return (applicationCursor ? "\u{1b}O" : "\u{1b}[") + final
        }

        if let number = numbered[code] {
            return modField.isEmpty ? "\u{1b}[\(number)~" : "\u{1b}[\(number);\(modField)~"
        }

        let unshiftedScalar = printableScalar(from: unshiftedCharacters)
            ?? printableScalar(from: characters?.lowercased())
            ?? printableScalar(from: characters)
        guard let primaryScalar = unshiftedScalar else { return nil }
        let shiftedScalar = printableScalar(from: shiftedCharacters) ?? (shift ? printableScalar(from: characters) : nil)
        let baseLayout = usBaseLayoutScalar[code].map(Int.init)
        let hasCtrlOrAlt = control || optionAsMeta || superKey

        if wantsAllKeys || (wantsDisambiguate && hasCtrlOrAlt) {
            return encodeCsiU(keyCode: Int(primaryScalar.value), shifted: shiftedScalar.map { Int($0.value) },
                              baseLayout: baseLayout, allowText: wantsAllKeys)
        }
        if eventType == .release { return nil }
        if hasCtrlOrAlt {
            return legacyKey(code, characters: characters, applicationCursor: applicationCursor,
                             shift: shift, control: control, alt: optionAsMeta)
        }
        return nil
    }
}

public struct TerminalPaste: Equatable, Sendable {
    public let text: String
    public let bracketed: Bool
    public let payload: String
    public let strippedMarkers: Bool
    public var requiresReview: Bool { strippedMarkers || text.contains(where: { $0.isNewline || $0 == "\t" }) }

    public init?(_ source: String, bracketed: Bool) {
        guard source.utf8.count <= 16_384 else { return nil }
        let start = "\u{1b}[200~", end = "\u{1b}[201~"
        let clean = source.utf8.contains(27)
            ? source.replacingOccurrences(of: #"\x1b\[20[01]~"#, with: "", options: .regularExpression)
            : source
        guard !clean.isEmpty, clean.unicodeScalars.allSatisfy({
            let value = $0.value
            if value == 9 || value == 10 || value == 13 { return true }
            return $0.properties.generalCategory != .control && $0.properties.generalCategory != .format
        }) else { return nil }
        self.text = clean
        self.bracketed = bracketed
        self.strippedMarkers = clean.utf8.count != source.utf8.count
        payload = bracketed ? start + clean + end : clean
        guard payload.utf8.count <= 16_384 else { return nil }
    }

    public var lineCount: Int {
        text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count
    }

    public var singleLine: String {
        String(text.map { $0.isNewline || $0 == "\t" ? " " : $0 })
    }
}
