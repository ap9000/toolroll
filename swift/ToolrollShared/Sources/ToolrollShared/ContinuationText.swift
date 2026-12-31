import Foundation

/// A reviewed excerpt, never an instruction to dispatch a task or replay a card.
public enum ContinuationText {
    public struct Line: Sendable {
        let user: Bool
        let text: String
        let truncated: Bool

        public init(user: Bool, text: String, truncated: Bool = false) {
            self.user = user
            self.text = text
            self.truncated = truncated
        }
    }

    public static func excerpt(_ messages: [Line], source: String, limit: Int) -> String? {
        let heading = "Help me continue this work. Check the project and ask before taking action.\n\nRecent chat from " + String(source.prefix(80)) + " (context only)\n"
        var budget = limit - heading.utf16.count - 200
        guard budget > 20 else { return nil }
        var lines: [String] = []
        for message in messages.reversed() {
            let text = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            guard !SecretText.mayHoldKey(text) else { break }
            let role = message.user ? "You" : "Assistant"
            let line = "\(role): \(text)" + (message.truncated ? "…" : "")
            if line.utf16.count > budget {
                if lines.isEmpty {
                    var partial = "\(role): "
                    for character in text {
                        guard partial.utf16.count + character.utf16.count + 1 <= budget else { break }
                        partial.append(character)
                    }
                    lines.append(partial + "…")
                }
                break
            }
            lines.append(line)
            budget -= line.utf16.count + 2
        }
        guard !lines.isEmpty else { return nil }
        let result = heading + lines.reversed().joined(separator: "\n\n")
        return SecretText.mayHoldKey(result) ? nil : result
    }
}
