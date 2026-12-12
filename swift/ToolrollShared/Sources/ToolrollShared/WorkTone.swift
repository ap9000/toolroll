import Foundation

/// The adjacent text carries the state for VoiceOver.
public enum WorkTone: Sendable {
    case needs, live, done, failed, neutral

    public var systemImage: String {
        switch self {
        case .done: "checkmark.circle.fill"
        case .failed: "xmark.circle.fill"
        case .needs: "exclamationmark.circle"
        case .live: "circle.dotted"
        case .neutral: "minus.circle"
        }
    }
}

public extension WorkCheck {
    /// A completed step can also mean checks were skipped.
    static func passedLabel(_ sentence: String) -> String? {
        guard sentence.range(of: #"^(Project |All )?([0-9]+ )?checks? passed\.?$"#,
                             options: [.regularExpression, .caseInsensitive]) != nil else { return nil }
        return sentence.hasSuffix(".") ? String(sentence.dropLast()) : sentence
    }
}
