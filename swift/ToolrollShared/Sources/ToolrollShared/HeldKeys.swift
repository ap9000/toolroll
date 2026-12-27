import Foundation

/// What a message box has held that looked like a key, in memory only, so what is left of one after an edit is never
/// saved either. A key's own stretch counts, and so does any word written beside it that could be part of the value.
public struct HeldKeys: Equatable, Sendable, CustomReflectable {
    private static let part = 8
    private var parts: Set<[UInt8]> = []
    private var short: Set<String> = []

    public init() {}

    public var isEmpty: Bool { parts.isEmpty && short.isEmpty }
    public var customMirror: Mirror { Mirror(self, children: []) }

    /// Remembers the key in `text`, if it may hold one.
    public mutating func note(_ text: String) {
        guard SecretText.mayHoldKey(text) else { return }
        for word in Self.words(of: text) {
            if word.utf8.count < Self.part { short.insert(word) } else { parts.formUnion(Self.parts(of: word)) }
        }
    }

    public mutating func add(_ other: HeldKeys) {
        parts.formUnion(other.parts)
        short.formUnion(other.short)
    }

    /// Whether `text` may hold a key, or still has a part of one this box held.
    public func mark(_ text: String) -> Bool {
        if SecretText.mayHoldKey(text) { return true }
        guard !isEmpty else { return false }
        return short.contains(where: text.contains) || !parts.isDisjoint(with: Self.parts(of: text))
    }

    private static func parts(of text: String) -> [[UInt8]] {
        let bytes = Array(text.utf8)
        guard bytes.count >= part else { return [] }
        return (0...(bytes.count - part)).map { Array(bytes[$0..<($0 + part)]) }
    }

    private static func words(of text: String) -> [String] {
        if let command = SecretText.command(text), command.extra {
            let rest = text.trimmingCharacters(in: .whitespacesAndNewlines).dropFirst(7)
            return split(rest).filter { $0 != command.name }
        }
        let line = text as NSString, keys = CompanionSecretRedactor.places(in: text)
        var words: [String] = []
        for match in try! NSRegularExpression(pattern: "\\S+").matches(in: text, range: NSRange(location: 0, length: line.length)) {
            let word = line.substring(with: match.range)
            if word.utf8.count >= 20 || word.contains(where: \.isNumber)
                || keys.contains(where: { NSIntersectionRange($0, match.range).length > 0 }) { words.append(word) }
        }
        return words.isEmpty ? split(text[...]) : words
    }

    private static func split(_ text: Substring) -> [String] {
        text.split { $0.isWhitespace || $0 == ":" || $0 == "=" }.map(String.init)
    }
}
