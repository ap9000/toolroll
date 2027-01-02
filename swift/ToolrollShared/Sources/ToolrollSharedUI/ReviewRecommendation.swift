import SwiftUI
import ToolrollShared

public struct DecisionRecommendation: Equatable, Sendable {
    public enum Action: Equatable, Sendable {
        case reviewError
        case requestChanges
        case accept
        case merge
        case approve
        case reviewWarnings
        case retry
        case inspectLive
        case releaseHold
        case wait
    }

    public enum CheckStatus: Equatable, Sendable {
        case passed, failed, running, notRun, outOfDate, unavailable

        public init(row: WorkCheck?, steps: WorkCheck?, state: String?, mark: String?, sentence: String?) {
            if row == .failed || steps == .failed || (state == "stuck" && mark == "stuck") {
                self = .failed
            } else if row == .stale || steps == .stale {
                self = .outOfDate
            } else if row != nil || steps != nil {
                self = .unavailable
            } else if state == "done", mark == "done", let sentence, WorkCheck.passedLabel(sentence) != nil {
                self = .passed
            } else if state == "current", mark == "live" {
                self = .running
            } else if state == "skipped" || state == "todo" {
                self = .notRun
            } else {
                self = .unavailable
            }
        }

        var label: String {
            switch self {
            case .passed: "Checks passed"
            case .failed: "Checks failed"
            case .running: "Checks are running"
            case .notRun: "Checks haven’t run"
            case .outOfDate: "Checks are out of date"
            case .unavailable: "Check status unavailable"
            }
        }
    }

    public enum Tone: Equatable, Sendable {
        case positive
        case caution
        case warning
        case neutral
    }

    public let statusTitle: String
    public let action: Action
    public let actionLabel: String
    public let rationale: String
    public let tone: Tone
    public let unmetTags: [String]

    public var headline: String { "Recommended: \(actionLabel)" }

    public init(
        statusTitle: String,
        action: Action,
        actionLabel: String,
        rationale: String,
        tone: Tone,
        unmetTags: [String] = []
    ) {
        self.statusTitle = statusTitle
        self.action = action
        self.actionLabel = actionLabel
        self.rationale = rationale
        self.tone = tone
        self.unmetTags = unmetTags
    }

    public static func forResultReview(
        blockers: [String],
        checkStatus: CheckStatus,
        risks: [String] = [],
        notDone: [String] = [],
        mergeLabel: String? = nil,
        acceptLabel: String = "Accept",
        canSendBack: Bool = true
    ) -> DecisionRecommendation {
        let cleanedBlockers = blockers.map(cleanSentence).filter { !$0.isEmpty }
        let cleanedRisks = risks.map(cleanSentence).filter { !$0.isEmpty }
        let cleanedNotDone = notDone.map(cleanSentence).filter { !$0.isEmpty }
        let caveats = cleanedRisks + cleanedNotDone

        if !cleanedBlockers.isEmpty {
            let tags = extractRequirementTags(from: cleanedBlockers)
            return DecisionRecommendation(
                statusTitle: "Needs changes",
                action: .reviewError,
                actionLabel: "Review error",
                rationale: cleanedBlockers[0],
                tone: .warning,
                unmetTags: tags
            )
        }

        if checkStatus == .failed {
            return DecisionRecommendation(
                statusTitle: "Needs changes",
                action: canSendBack ? .requestChanges : .reviewError,
                actionLabel: canSendBack ? "Request changes" : "Review error",
                rationale: checkStatus.label,
                tone: .warning
            )
        }

        let finishVerb = mergeLabel ?? acceptLabel
        let finishAction: Action = mergeLabel != nil ? .merge : .accept
        let passed = checkStatus == .passed
        if let first = caveats.first {
            let count = caveats.count == 1 ? "1 caveat" : "\(caveats.count) caveats"
            return DecisionRecommendation(
                statusTitle: "Review caveats",
                action: passed ? finishAction : .reviewWarnings,
                actionLabel: passed ? "Check caveats, then \(finishVerb)" : "Review caveats",
                rationale: "\(checkStatus.label). \(count) — \(conciseLine(first, maxLength: 110))",
                tone: .caution
            )
        }
        return DecisionRecommendation(
            statusTitle: passed ? (mergeLabel ?? "Ready to accept") : "Ready for review",
            action: passed ? finishAction : .wait,
            actionLabel: passed ? finishVerb : "Review result",
            rationale: checkStatus.label,
            tone: passed ? .positive : .neutral
        )
    }

    public static func forPlanApproval(
        plan: PlanReview,
        isDoneTask: Bool = false
    ) -> DecisionRecommendation {
        let warningLines = plan.warnings.map { term in
            let label = cleanSentence(term.label)
            let words = cleanSentence(term.words)
            if label.isEmpty { return words }
            if words.isEmpty { return label }
            return "\(label): \(words)"
        }
        return forPlanApproval(warnings: warningLines, checkCount: plan.checkCount, isDoneTask: isDoneTask)
    }

    public static func forPlanApproval(
        warnings: [String],
        checkCount: Int,
        isDoneTask: Bool = false
    ) -> DecisionRecommendation {
        let cleanedWarnings = warnings.map(cleanSentence).filter { !$0.isEmpty }
        let approveLabel = isDoneTask ? "Approve plan" : "Approve and build"
        if let first = cleanedWarnings.first {
            let countSuffix = cleanedWarnings.count > 1 ? " (+\(cleanedWarnings.count - 1) more)" : ""
            return DecisionRecommendation(
                statusTitle: "Review warnings",
                action: .reviewWarnings,
                actionLabel: "Review warnings, then \(approveLabel)",
                rationale: "\(conciseLine(first, maxLength: 120))\(countSuffix)",
                tone: .warning
            )
        }
        let detail = checkCount > 0 ? "\(checkCount) \(checkCount == 1 ? "check" : "checks") planned" : ""
        return DecisionRecommendation(
            statusTitle: "Plan ready",
            action: .approve,
            actionLabel: approveLabel,
            rationale: detail,
            tone: .positive
        )
    }

    public static func forFailure(
        failedInARow: Int,
        canRetry: Bool,
        suggestion: String? = nil
    ) -> DecisionRecommendation {
        let cleanSuggestion = suggestion.map(cleanSentence).flatMap { $0.isEmpty ? nil : $0 }
        if failedInARow >= 2 {
            return DecisionRecommendation(
                statusTitle: "Needs attention",
                action: .inspectLive,
                actionLabel: "Open Live output",
                rationale: cleanSuggestion ?? "Stopped \(failedInARow) times in a row — inspect output before retrying.",
                tone: .warning
            )
        }
        if canRetry {
            return DecisionRecommendation(
                statusTitle: "Needs attention",
                action: .retry,
                actionLabel: "Retry",
                rationale: cleanSuggestion ?? "Your main branch wasn't changed; retry to pick up from saved state.",
                tone: .caution
            )
        }
        return DecisionRecommendation(
            statusTitle: "Needs attention",
            action: .inspectLive,
            actionLabel: "Open Live output",
            rationale: cleanSuggestion ?? "Inspect what stopped the run before discarding or starting over.",
            tone: .warning
        )
    }

    public static func forHold(reason: String) -> DecisionRecommendation {
        let clean = cleanSentence(reason)
        return DecisionRecommendation(
            statusTitle: "Paused",
            action: .releaseHold,
            actionLabel: "Release hold",
            rationale: clean.isEmpty ? "Work so far is saved; release the hold when ready." : conciseLine(clean, maxLength: 130),
            tone: .caution
        )
    }

    public static func deduplicatedCheckLabel(_ label: String, blockers: [String]) -> String? {
        let trimmed = cleanSentence(label)
        guard !trimmed.isEmpty else { return nil }
        let normalized = trimmed.lowercased()
        for blocker in blockers {
            let b = cleanSentence(blocker).lowercased()
            if b == normalized || b.contains(normalized) || normalized.contains(b) {
                return nil
            }
        }
        return trimmed
    }

    public static func extractRequirementTags(from blockers: [String]) -> [String] {
        var tags: [String] = []
        for blocker in blockers {
            guard blocker.localizedCaseInsensitiveContains("requirement"),
                  let open = blocker.firstIndex(of: "("),
                  let close = blocker[open...].firstIndex(of: ")"),
                  open < close else { continue }
            let inside = blocker[blocker.index(after: open)..<close]
            for raw in inside.split(separator: ",") {
                let tag = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !tag.isEmpty, tag.count <= 48, !tags.contains(tag) {
                    tags.append(tag)
                }
            }
        }
        return tags
    }

    private static func cleanSentence(_ value: String) -> String {
        value.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func conciseLine(_ value: String, maxLength: Int) -> String {
        let cleaned = cleanSentence(value)
        guard cleaned.count > maxLength else { return cleaned }
        let cutoff = cleaned.index(cleaned.startIndex, offsetBy: maxLength)
        let prefix = cleaned[..<cutoff]
        if let space = prefix.lastIndex(of: " "), space > cleaned.startIndex {
            return String(prefix[..<space]).trimmingCharacters(in: CharacterSet(charactersIn: ".,;: ")) + "…"
        }
        return String(prefix).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }
}

public struct DecisionRecommendationBanner: View {
    public let recommendation: DecisionRecommendation
    public var compact: Bool
    @Environment(\.toolrollThemeColors) private var colors

    public init(_ recommendation: DecisionRecommendation, compact: Bool = false) {
        self.recommendation = recommendation
        self.compact = compact
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 10) {
            RoundedRectangle(cornerRadius: 2, style: .continuous)
                .fill(accentColor)
                .frame(width: 2.5)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: compact ? 3 : 5) {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Image(systemName: symbolName)
                        .font(.system(size: compact ? 11 : 12, weight: .semibold))
                        .foregroundStyle(accentColor)
                        .accessibilityHidden(true)
                    Text(compact ? recommendation.actionLabel : recommendation.headline)
                        .font(.system(size: compact ? 12 : 12.5, weight: .semibold))
                        .foregroundStyle(titleColor)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if !recommendation.rationale.isEmpty {
                    Text(recommendation.rationale)
                        .font(.system(size: compact ? 11.5 : 12))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if !recommendation.unmetTags.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(recommendation.unmetTags, id: \.self) { tag in
                                HStack(spacing: 4) {
                                    Circle()
                                        .fill(accentColor)
                                        .frame(width: 5, height: 5)
                                    Text(tag)
                                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                                        .foregroundStyle(titleColor)
                                }
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(colors.surfaceRaised, in: Capsule())
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, compact ? 10 : 12)
        .padding(.vertical, compact ? 8 : 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(DesignTokens.separator, lineWidth: 0.5)
        )
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("decision.recommendation")
    }

    private var symbolName: String {
        switch recommendation.tone {
        case .positive: return "checkmark.seal.fill"
        case .caution: return "sparkles"
        case .warning: return "exclamationmark.triangle.fill"
        case .neutral: return "info.circle.fill"
        }
    }

    private var accentColor: Color {
        switch recommendation.tone {
        case .positive: return DesignTokens.statusDone
        case .caution: return DesignTokens.statusNeeds
        case .warning: return DesignTokens.statusFailed
        case .neutral: return DesignTokens.tint
        }
    }

    private var titleColor: Color {
        switch recommendation.tone {
        case .positive: return DesignTokens.textDone
        case .caution: return DesignTokens.textNeeds
        case .warning: return DesignTokens.textFailed
        case .neutral: return DesignTokens.textPrimary
        }
    }
}
