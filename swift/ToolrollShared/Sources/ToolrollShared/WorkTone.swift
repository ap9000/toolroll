import Foundation

/// The adjacent text carries the state for VoiceOver.
public enum WorkTone: Sendable {
    case needs, live, done, failed, neutral
}

public extension WorkCheck {
    /// A completed step can also mean checks were skipped.
    static func passedLabel(_ sentence: String) -> String? {
        guard sentence.range(of: #"^(Project |All )?([0-9]+ )?checks? passed\.?$"#,
                             options: [.regularExpression, .caseInsensitive]) != nil else { return nil }
        return sentence.hasSuffix(".") ? String(sentence.dropLast()) : sentence
    }
}
