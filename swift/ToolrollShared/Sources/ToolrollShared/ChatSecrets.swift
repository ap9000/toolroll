import Foundation
import Observation

/// What a message box may hold and must never write down.
public enum SecretText {
    /// One kind of line ending, settled the way the Mac settles it before it says where a key is.
    public static func plainLines(_ text: String) -> String {
        text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    }

    /// `/secret [NAME]`. Whatever else was written may be the value, so only `text` ever leaves the box.
    public struct Command: Equatable, Sendable {
        public let name: String?
        /// Something followed the name.
        public let extra: Bool
        /// What stands where the name goes is written like one and is too long to be one.
        public let long: Bool
        public var text: String { name.map { "/secret " + $0 } ?? "/secret" }
    }

    /// The Mac's `secretCommand` (src/secret-shapes.ts).
    public static func command(_ text: String) -> Command? {
        func space(_ one: Unicode.Scalar) -> Bool { one.properties.isWhitespace || one == "\u{FEFF}" }
        func gap(_ one: Unicode.Scalar) -> Bool { space(one) || one == ":" || one == "=" }
        let written = text.unicodeScalars.drop(while: space), head = written.prefix(7), tail = written.dropFirst(7)
        guard String(String.UnicodeScalarView(head)).lowercased() == "/secret", tail.first.map(gap) != false else { return nil }
        var rest = tail.drop(while: gap)
        while let last = rest.last, space(last) { rest.removeLast() }
        let word = String(String.UnicodeScalarView(rest.prefix { !gap($0) }))
        guard word.range(of: "^[A-Z][A-Z0-9_]*$", options: .regularExpression) != nil, !looksLikeValue(word) else {
            return Command(name: nil, extra: !rest.isEmpty, long: false)
        }
        guard word.utf8.count <= 40 else { return Command(name: nil, extra: true, long: true) }
        return Command(name: word, extra: rest.count != word.utf8.count, long: false)
    }

    private static func looksLikeValue(_ word: String) -> Bool {
        CompanionSecretRedactor.containsSecret(word)
            || (word.utf8.count >= 16 && !word.contains("_") && word.contains(where: \.isNumber))
    }

    /// Text that may hold a key stays in memory: no draft of it is ever saved.
    public static func mayHoldKey(_ text: String) -> Bool {
        CompanionSecretRedactor.containsSecret(text) || command(text)?.extra == true
    }
}

/// The Mac kept this message back because it holds a key: what to say, and where the key is. Never the key.
public struct PastedSecret: LocalizedError, Equatable, Sendable {
    public let words: String
    public let place: DirectChatPastedSecret

    public init?(_ reply: DirectChatStartedResponse) {
        guard !reply.ok, let place = reply.pastedSecret else { return nil }
        words = reply.error ?? "This looks like a key."
        self.place = place
    }

    public var errorDescription: String? { words }
}

/// One open chat's own secrets: the question about a key in the message box, and the card its person opened. In memory only.
@MainActor @Observable
public final class ChatSecrets {
    public struct Question: Equatable, Sendable, CustomReflectable {
        public let words: String
        public let name: String?
        /// Where the key is in the box, in UTF-16 units. Nil when it isn't in the words there, but in a file's name.
        public let mark: NSRange?
        /// The message and request "Send anyway" sends again, unchanged.
        public let sent: String
        public let request: String
        public let sendAnyway: String
        fileprivate let draft: String
        /// Which message it was, files included. Any change makes another one, and changing it back doesn't undo that.
        fileprivate let version: UUID?

        public var customMirror: Mirror { Mirror(self, children: []) }
    }

    public struct Cut: Sendable, CustomReflectable {
        public let name: String?
        public let value: String
        public let rest: String

        public var customMirror: Mirror { Mirror(self, children: []) }
    }

    private struct Card {
        let turn: String
        let entry: DirectSecretEntry
        let from: String
        let rest: String
        let name: String?
        var shown = false
    }

    public private(set) var question: Question?
    private var card: Card?
    /// The names this message was given before, so a second key of the same kind never replaces the first.
    @ObservationIgnored private var placed: [String] = []

    public init() {}

    /// `draft`: the words in the box. `sent`: what went out for them, trimmed and with its files named after the words.
    public func ask(_ pasted: PastedSecret, draft: String, version: UUID? = nil, sent: String, request: String) {
        let box = draft as NSString, message = sent as NSString, place = pasted.place
        func space(_ text: String) -> Int {
            text.unicodeScalars.prefix { CharacterSet.whitespacesAndNewlines.contains($0) }.reduce(0) { $0 + $1.utf16.count }
        }
        let leading = space(draft) - space(sent)
        let said = NSRange(location: place.start, length: place.length)
        let mark = NSRange(location: place.start + leading, length: place.length)
        let found = place.start >= 0 && place.length > 0 && said.upperBound <= message.length && mark.upperBound <= box.length
            && box.substring(with: mark).utf16.elementsEqual(message.substring(with: said).utf16)
        question = Question(words: pasted.words, name: place.name, mark: found ? mark : nil, sent: sent, request: request,
                            sendAnyway: place.sendAnyway, draft: draft, version: version)
    }

    public func dismiss() { question = nil }

    /// The question, while this is still the message it is about.
    public func question(for draft: String, version: UUID? = nil) -> Question? {
        question.flatMap { $0.draft == draft && $0.version == version ? $0 : nil }
    }

    /// The words changed: the question was about other ones.
    public func edited(_ draft: String) {
        if let question, question.draft != draft { self.question = nil }
        if draft.isEmpty { placed = [] }
    }

    /// The message with its key taken out, and what goes on the card.
    public func cut() -> Cut? {
        guard let question, let mark = question.mark else { return nil }
        let box = question.draft as NSString
        var before = box.substring(to: mark.location), name = question.name
        let after = box.substring(from: mark.upperBound), value = box.substring(with: mark)
        if let suggested = name {
            if before.hasSuffix(suggested + "=") {
                before.removeLast(suggested.count + 1)
            } else {
                // A card takes a name of up to 40 characters.
                var n = 2
                while let next = name, placed.contains(next) {
                    name = suggested.prefix(39 - String(n).count) + "_" + String(n)
                    n += 1
                }
            }
        }
        let empty = (before + after).allSatisfy(\.isWhitespace)
        return Cut(name: name, value: value, rest: empty ? "" : before + (name ?? "") + after)
    }

    /// This message's card was opened and isn't on screen yet: ask for the chat again, not for another card.
    public func awaits(_ draft: String) -> Bool {
        guard let card, !card.shown, card.from == draft else { return false }
        if let cut = cut() { card.entry.value = cut.value }
        return true
    }

    public func opened(turn: String, from draft: String, cut: Cut? = nil) {
        card?.entry.leave()
        let entry = DirectSecretEntry()
        if let cut { entry.value = cut.value }
        card = Card(turn: turn, entry: entry, from: draft, rest: cut?.rest ?? "", name: cut?.name)
    }

    /// The turn of a card opened here that the chat hasn't shown yet.
    public var expected: String? { card.flatMap { $0.shown ? nil : $0.turn } }

    /// The card is on screen, so its words leave the box. Nil when they were changed meanwhile: those are the person's own.
    public func shown(draft: String) -> String? {
        guard let card, !card.shown else { return nil }
        self.card?.shown = true
        guard draft == card.from else { return nil }
        question = nil
        if let name = card.name, !card.rest.isEmpty { placed.append(name) }
        return card.rest
    }

    /// What a card opened here starts with, or nil for one an agent asked for or someone opened elsewhere.
    public func entry(for turn: String) -> DirectSecretEntry? { card?.turn == turn ? card?.entry : nil }

    /// The app was left: a key on a card is gone. A card that isn't on screen yet is dropped, so its message keeps the key.
    public func leave() {
        card?.entry.leave()
        if card?.shown == false { card = nil }
    }
}

extension ChatSecrets: CustomReflectable {
    nonisolated public var customMirror: Mirror { Mirror(self, children: []) }
}
