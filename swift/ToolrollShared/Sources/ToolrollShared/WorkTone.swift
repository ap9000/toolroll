import Foundation

/// The four active status states shared across Mac, iPhone, and web.
public enum WorkStatusKind: String, CaseIterable, Codable, Sendable, Identifiable {
    case needsYou
    case error
    case done
    case working

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .needsYou: "Needs you"
        case .error: "Error"
        case .done: "Done"
        case .working: "Working"
        }
    }

    public var workTone: WorkTone {
        switch self {
        case .needsYou: .needs
        case .error: .failed
        case .done: .done
        case .working: .live
        }
    }
}

/// The adjacent text carries the state for VoiceOver.
public enum WorkTone: Sendable, Equatable, Hashable {
    case needs, live, done, failed, neutral

    /// Maps onto one of the four active status states, or nil when idle.
    public var statusKind: WorkStatusKind? {
        switch self {
        case .needs: .needsYou
        case .live: .working
        case .done: .done
        case .failed: .error
        case .neutral: nil
        }
    }
}

public extension WorkCheck {
    /// A completed step can also mean checks were skipped.
    static func passedLabel(_ sentence: String) -> String? {
        guard sentence.range(of: #"^((Project |All |Quick |Full )?([0-9]+ )?checks?|(?:npm|pnpm|yarn|bun) (?:run )?[\w:-]+|(?:cargo|go|swift) test|pytest|make) passed(?: · (?:[0-9]+ min )?[0-9]+ s)?\.?$"#,
                             options: [.regularExpression, .caseInsensitive]) != nil else { return nil }
        return sentence.hasSuffix(".") ? String(sentence.dropLast()) : sentence
    }
}
