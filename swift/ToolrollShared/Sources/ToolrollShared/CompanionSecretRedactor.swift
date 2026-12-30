import Foundation

/// Hides anything shaped like a password or key before text leaves the app's own storage (widgets, the Lock Screen,
/// Live Activities, Siri). The shapes are the Mac's high-confidence `SECRET_PATTERNS` (src/secret-shapes.ts), so the phone
/// and the Mac agree on what counts (test/fixtures/companion-secrets.json runs the same cases on both sides).
///
/// A field with any secret shape in it is replaced whole by "[hidden]", never patched in place: a pattern matches a
/// key's recognisable head (a PEM or PuTTY header line, a prefix), and the body after it would survive a partial
/// replacement.
public enum CompanionSecretRedactor {
    public static let mask = "[hidden]"

    /// A JavaScript regular expression literal: its source and flags, exactly as written on the Mac.
    public struct JSPattern: Equatable, Sendable {
        public let source: String
        public let flags: String

        public init(source: String, flags: String = "") {
            self.source = source
            self.flags = flags
        }
    }

    /// The Mac's `SECRET_PATTERNS`, copied source for source (a test reads src/secret-shapes.ts and compares), so the two
    /// sides can't drift. They are translated for ICU by `icuPattern`, never hand-edited.
    public static let macPatterns: [JSPattern] = [
        .init(source: #"-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----"#),
        .init(source: #"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"#),
        .init(source: #"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|github_pat_[A-Za-z0-9_]{22,}"#),
        .init(source: #"\bxox[baprs]-[A-Za-z0-9-]{10,}(?:\b|(?![\w-]))"#),
        .init(source: #"_authToken\s*=\s*[^\s$][^\s]*"#),
        .init(source: #"\bsk-[A-Za-z0-9_-]{32,}(?:\b|(?![\w-]))"#),
        .init(source: #"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{24,}\b|\bwhsec_[A-Za-z0-9]{24,}\b"#),
        .init(source: #"\bAIza[0-9A-Za-z_-]{35}(?:\b|(?![\w-]))"#),
        .init(source: #"\bglpat-[A-Za-z0-9_-]{20,}(?:\b|(?![\w-]))"#),
        .init(source: #"\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?:\b|(?![\w-]))"#),
        .init(source: #"\b[MN][A-Za-z\d]{23,25}\.[\w-]{6}\.[\w-]{27,}(?:\b|(?![\w-]))"#),
        .init(source: #"\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s:@/]{3,}@[^\s/]"#, flags: "i"),
        .init(source: #"PuTTY-User-Key-File-\d+:"#),
        .init(source: #"\b(?:aws_secret_access_key|SecretAccessKey)\b["']?\s*[=:]\s*["']?[A-Za-z0-9/+]{40}"#, flags: "i"),
    ]

    /// Phone only: a JSON Web Token (a session someone pasted into a title).
    public static let phonePatterns: [JSPattern] = [
        .init(source: #"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"#),
    ]

    static let patterns: [NSRegularExpression] = (macPatterns + phonePatterns).map {
        try! NSRegularExpression(pattern: icuPattern($0))
    }

    /// JavaScript (no `u` flag) to ICU. JavaScript's `\b`, `\w` and `\d` are ASCII-only; ICU's are Unicode, so "éghp_…"
    /// would have no boundary before the "g" on the phone while the Mac sees one. Each is spelled out in ASCII here,
    /// `\s` gets JavaScript's whitespace set, and `\/` becomes `/`.
    static func icuPattern(_ pattern: JSPattern) -> String {
        let word = "A-Za-z0-9_"
        let space = #"\t\n\x{0B}\f\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}"#
        let boundary = "(?:(?<=[\(word)])(?![\(word)])|(?<![\(word)])(?=[\(word)]))"
        var out = ""
        var inClass = false
        let chars = Array(pattern.source)
        var i = 0
        while i < chars.count {
            let c = chars[i]
            if c == "\\", i + 1 < chars.count {
                let next = chars[i + 1]
                switch next {
                case "b" where !inClass: out += boundary
                case "w": out += inClass ? word : "[\(word)]"
                case "d": out += inClass ? "0-9" : "[0-9]"
                case "s": out += inClass ? space : "[\(space)]"
                case "/": out += "/"
                default: out.append(c); out.append(next)
                }
                i += 2
                continue
            }
            if c == "[", !inClass { inClass = true } else if c == "]", inClass { inClass = false }
            out.append(c)
            i += 1
        }
        return (pattern.flags.contains("i") ? "(?i)" : "") + out
    }

    /// True when `text` holds anything shaped like a password or key.
    public static func containsSecret(_ text: String) -> Bool {
        let ascii = jsASCII(text), all = NSRange(location: 0, length: ascii.utf8.count)
        // This runs on every keystroke. A line break is a space here, so the whole text finds whatever a line of it would.
        return patterns.contains { pattern in
            // An address has no space in it, and looking for its scheme in every word is what takes long.
            guard pattern == address else { return pattern.firstMatch(in: ascii, range: all) != nil }
            return addressWords(in: ascii).contains { pattern.firstMatch(in: ascii, options: .withTransparentBounds, range: $0) != nil }
        }
    }

    private static let address = patterns[macPatterns.firstIndex { $0.source.contains(#":\/\/"#) }!]

    /// The words with "://" in them. `ascii` has one byte for each of the text's UTF-16 units.
    private static func addressWords(in ascii: String) -> [NSRange] {
        let bytes = Array(ascii.utf8), slash = UInt8(ascii: "/")
        var words: [NSRange] = [], start = 0, found = false
        for (at, byte) in (bytes + [0x20]).enumerated() {
            if byte == 0x20 {
                if found { words.append(NSRange(location: start, length: at - start)) }
                (start, found) = (at + 1, false)
            } else if byte == slash, at >= start + 2, bytes[at - 1] == slash, bytes[at - 2] == UInt8(ascii: ":") {
                found = true
            }
        }
        return words
    }

    /// JavaScript's whitespace (`\s`), as UTF-16 units.
    static let jsWhitespace: Set<UInt16> = [
        0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
        0x2007, 0x2008, 0x2009, 0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF,
    ]

    /// The text the patterns run on: ASCII kept, each UTF-16 unit JavaScript's `\s` matches made a space, every other
    /// unit made U+0001 (not a word character, not a space, not any character a pattern names). The Mac's patterns
    /// only ever match a non-ASCII unit through a negated class (`[^\s…]`), and JavaScript's non-Unicode `/i` never
    /// folds a non-ASCII letter to ASCII, so this is exact; it also stops ICU's `(?i)` from folding ſ to S or the
    /// Kelvin sign to k. Masking is whole-field, so positions in this copy don't matter.
    public static func jsASCII(_ text: String) -> String {
        let bytes = text.utf16.map { unit -> UInt8 in
            if unit < 0x80 { return (0x09...0x0D).contains(unit) ? 0x20 : UInt8(unit) }
            return jsWhitespace.contains(unit) ? 0x20 : 0x01
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    /// `text` unchanged, or "[hidden]" for the whole field when any part of it looks like a password or key.
    public static func redact(_ text: String) -> String {
        containsSecret(text) ? mask : text
    }

    /// One line for a small surface: the whole field hidden if any of it looks like a secret (checked on the raw text,
    /// line by line as the Mac does, and again once flattened), whitespace collapsed, control characters dropped, at
    /// most `limit` characters (cut with "…"). Nil when nothing readable is left.
    public static func displayLine(_ text: String?, limit: Int) -> String? {
        guard let text else { return nil }
        if containsSecret(text) { return mask }
        let printable = String(String.UnicodeScalarView(text.unicodeScalars.map {
            CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) ? " " : $0
        }))
        let collapsed = redact(printable).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !collapsed.isEmpty else { return nil }
        guard collapsed.count > limit, limit > 1 else { return collapsed }
        return String(collapsed.prefix(limit - 1)).trimmingCharacters(in: .whitespaces) + "…"
    }
}
