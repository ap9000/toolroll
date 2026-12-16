import Foundation

// The words a lead reply carries on every platform (the web's thread view, the Mac thread, the iPhone chat): how long
// it worked, said once; its counts behind a disclosure; the provider's cache share never shown to a person; and a
// card's state in the one vocabulary.
public enum ChatReplyWords {
    /// The Mac timestamps a model step once. Each screen ticks independently.
    public static func timedStatus(_ words: String, started: Double?, now: Date, minimumSeconds: Double = 0) -> String {
        guard let started, started.isFinite, started > 0 else { return words }
        let seconds = max(0, now.timeIntervalSince1970 - started / 1000)
        guard seconds >= minimumSeconds else { return words }
        return "\(words) · \(Int(seconds))s"
    }

    // "read 3 · proposed 1 · 2 steps" from the saved activity, without the cache share; nil when there is nothing to say.
    public static func counts(_ activity: String?) -> String? {
        guard let activity else { return nil }
        let withoutCache = activity.replacingOccurrences(of: #"(^|\s*·\s*)\d+% cached(?=\s*(?:\n|$))"#, with: "", options: .regularExpression)
        let trimmed = withoutCache.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    // How long a reply took after the message it answers ("40 s", "2 min"), or nil when the times are missing, out of
    // order, or an hour or more apart (it waited, so the time says nothing about the work).
    public static func worked(replyAt: Date?, askedAt: Date?) -> String? {
        guard let replyAt, let askedAt else { return nil }
        let seconds = replyAt.timeIntervalSince(askedAt)
        guard seconds.isFinite, seconds >= 0, seconds < 3_600 else { return nil }
        if seconds < 60 { return "\(max(1, Int(seconds.rounded()))) s" }
        return "\(Int((seconds / 60).rounded())) min"
    }

    // "Worked 1 s", or "Worked" when the time is not known.
    public static func workedLine(replyAt: Date?, askedAt: Date?) -> String {
        if let took = worked(replyAt: replyAt, askedAt: askedAt) { return "Worked \(took)" }
        return "Worked"
    }

    // A card's state as every chat says it: a proposal waiting on the person needs them; a confirmed one is done.
    public static func cardState(_ state: String) -> String {
        switch state {
        case "pending", "confirming": return "Needs you"
        case "confirmed": return "Done"
        case "refused": return "Not done"
        case "dismissed": return "Dismissed"
        case "expired": return "Expired"
        default: return state.prefix(1).uppercased() + state.dropFirst()
        }
    }
}
