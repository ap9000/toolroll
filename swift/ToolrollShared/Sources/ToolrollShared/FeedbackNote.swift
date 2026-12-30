import Foundation

public struct FeedbackNote: Equatable, Sendable {
    public static let limit = 4_000
    public static let declineLimit = 500
    public let text: String
    public let count: Int

    public init(_ draft: String) {
        // Match validateNote's JavaScript trim and UTF-16 length, including pasted text.
        let whitespace = CharacterSet.whitespacesAndNewlines
            .subtracting(CharacterSet(charactersIn: "\u{0085}\u{200B}"))
            .union(CharacterSet(charactersIn: "\u{FEFF}"))
        text = draft.trimmingCharacters(in: whitespace)
        count = text.utf16.count
    }

    public var optionalText: String? { text.isEmpty ? nil : text }
    public var fitsDecline: Bool { count <= Self.declineLimit }
    public var tooLong: Bool { count > Self.limit }
    public var canSend: Bool { count > 0 && !tooLong }
    public var status: String? {
        guard count >= Self.limit * 9 / 10 else { return nil }
        let used = "\(count.formatted()) of \(Self.limit.formatted()) characters"
        return tooLong ? "\(used). Shorten the note." : used
    }
}
