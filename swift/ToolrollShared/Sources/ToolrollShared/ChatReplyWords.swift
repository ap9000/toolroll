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

    public static let stoppedNotice = "You stopped this answer."

    public struct StoppedSplit: Equatable, Sendable {
        public let body: String
        public let stoppedNotice: String?

        public init(body: String, stoppedNotice: String?) {
            self.body = body
            self.stoppedNotice = stoppedNotice
        }
    }

    // Separates the trailing stopped notice from any kept reply words so both native apps style it in quiet secondary text.
    public static func splitStoppedNotice(_ text: String) -> StoppedSplit {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == stoppedNotice {
            return StoppedSplit(body: "", stoppedNotice: stoppedNotice)
        }
        let suffix = "\n" + stoppedNotice
        if trimmed.hasSuffix(suffix) {
            let prefix = String(trimmed.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            return StoppedSplit(body: prefix, stoppedNotice: stoppedNotice)
        }
        return StoppedSplit(body: text, stoppedNotice: nil)
    }

    // Preserves the server's waiting words ("Will be read next") and only prefixes legacy lowercase fragments.
    public static func waitingDeliveryWords(_ detail: String?, fallback: String = "Waiting for this answer to finish") -> String {
        let trimmed = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return fallback }
        if trimmed.first?.isLowercase == true {
            return "Waiting: \(trimmed)"
        }
        return trimmed
    }

    // Avoids repeating "Not sent" when the server reason already starts with it.
    public static func notSentDeliveryWords(_ detail: String?) -> (shown: String, spoken: String) {
        let trimmed = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty {
            return ("Not sent", "Not sent")
        }
        if trimmed.hasPrefix("Not sent") {
            return (trimmed, trimmed)
        }
        return ("Not sent · \(trimmed)", "Not sent: \(trimmed)")
    }

    public static func joinedMessageIDs<S: Sequence>(in parts: S) -> Set<Int> where S.Element == LeadWorkPart {
        var ids = Set<Int>()
        for part in parts {
            if case .message(_, let message, _) = part {
                ids.insert(message)
            }
        }
        return ids
    }

    // Long single-step work rows may clip on one line, so they open to show the full step alongside multi-step groups.
    public static func workGroupIsExpandable(summary: String, calls: [LeadWorkCall]) -> Bool {
        guard !summary.isEmpty else { return false }
        let worked = calls.filter { $0.state != "failed" }
        guard !worked.isEmpty else { return false }
        return worked.count > 1
            || worked.contains(where: { $0.found != nil })
            || worked.contains(where: { $0.label != summary })
            || summary.count > 36
    }
}
