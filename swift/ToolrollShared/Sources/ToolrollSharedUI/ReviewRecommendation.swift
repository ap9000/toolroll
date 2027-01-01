import SwiftUI
import ToolrollShared

public struct DecisionRecommendation: Equatable, Sendable {
    public enum Action: Equatable, Sendable {
        case unblockAgents
        case unblockProject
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

    public enum UnblockKind: Equatable, Sendable {
        case none
        case agentAuth
        case projectPermissions
        case both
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
    public let unblockKind: UnblockKind

    public var headline: String { "Recommended: \(actionLabel)" }

    public init(
        statusTitle: String,
        action: Action,
        actionLabel: String,
        rationale: String,
        tone: Tone,
        unmetTags: [String] = [],
        unblockKind: UnblockKind = .none
    ) {
        self.statusTitle = statusTitle
        self.action = action
        self.actionLabel = actionLabel
        self.rationale = rationale
        self.tone = tone
        self.unmetTags = unmetTags
        self.unblockKind = unblockKind
    }

    public static func forResultReview(
        blockers: [String],
        checksFailed: Bool = false,
        risks: [String] = [],
        notDone: [String] = [],
        summary: String = "",
        mergeLabel: String? = nil,
        acceptLabel: String = "Accept",
        diffFileCount: Int = 0,
        canSendBack: Bool = true
    ) -> DecisionRecommendation {
        let cleanedBlockers = blockers.map(cleanSentence).filter { !$0.isEmpty }
        let cleanedRisks = risks.map(cleanSentence).filter { !$0.isEmpty }
        let cleanedNotDone = notDone.map(cleanSentence).filter { !$0.isEmpty }
        let caveats = cleanedRisks + cleanedNotDone

        if !cleanedBlockers.isEmpty {
            let tags = extractRequirementTags(from: cleanedBlockers)
            let unblock = detectUnblockKind(
                blockers: cleanedBlockers,
                notDone: cleanedNotDone,
                risks: cleanedRisks,
                summary: summary
            )
            switch unblock {
            case .both:
                return DecisionRecommendation(
                    statusTitle: "Blocked — needs setup",
                    action: .unblockAgents,
                    actionLabel: "Unblock agent & browser access first",
                    rationale: "Sending back alone will hit the same wall — agent sign-in/API key and browser sockets were blocked. Unblock in Settings before retrying.",
                    tone: .warning,
                    unmetTags: tags,
                    unblockKind: .both
                )
            case .agentAuth:
                return DecisionRecommendation(
                    statusTitle: "Blocked — sign-in needed",
                    action: .unblockAgents,
                    actionLabel: "Connect agent or API key first",
                    rationale: "Sending back alone won't unblock this — the agent needed authentication or an API key. Connect it in Agents & keys before retrying.",
                    tone: .warning,
                    unmetTags: tags,
                    unblockKind: .agentAuth
                )
            case .projectPermissions:
                return DecisionRecommendation(
                    statusTitle: "Blocked — sandbox access",
                    action: .unblockProject,
                    actionLabel: "Allow browser or local access first",
                    rationale: "The build sandbox blocked local server or browser sockets — allow access in Project settings before retrying.",
                    tone: .warning,
                    unmetTags: tags,
                    unblockKind: .projectPermissions
                )
            case .none:
                let rationale: String
                if !tags.isEmpty {
                    let countWord = tags.count == 1 ? "1 requirement isn't met yet" : "\(tags.count) requirements aren't met yet"
                    rationale = canSendBack
                        ? "\(countWord) — send back to finish before accepting."
                        : "\(countWord) before this result can be accepted."
                } else {
                    rationale = conciseLine(cleanedBlockers[0], maxLength: 150)
                }
                return DecisionRecommendation(
                    statusTitle: "Needs changes",
                    action: canSendBack ? .requestChanges : .wait,
                    actionLabel: canSendBack ? "Request changes" : "Resolve blockers",
                    rationale: rationale,
                    tone: .warning,
                    unmetTags: tags,
                    unblockKind: .none
                )
            }
        }

        if checksFailed {
            return DecisionRecommendation(
                statusTitle: "Needs changes",
                action: canSendBack ? .requestChanges : .wait,
                actionLabel: canSendBack ? "Request changes" : "Review failed checks",
                rationale: canSendBack
                    ? "Automated checks failed — send back to fix before accepting."
                    : "Automated checks failed before this result can be accepted.",
                tone: .warning
            )
        }

        let finishVerb = mergeLabel ?? acceptLabel
        let finishAction: Action = mergeLabel != nil ? .merge : .accept

        if !caveats.isEmpty {
            let countWord = caveats.count == 1 ? "1 caveat" : "\(caveats.count) caveats"
            let top = conciseLine(caveats[0], maxLength: 110)
            return DecisionRecommendation(
                statusTitle: "Review caveats",
                action: finishAction,
                actionLabel: "Check caveats, then \(finishVerb)",
                rationale: "Checks pass with \(countWord) — \(top)",
                tone: .caution
            )
        }

        let fileDetail = diffFileCount > 0
            ? "Checks pass across \(diffFileCount) file\(diffFileCount == 1 ? "" : "s") with no blockers or caveats."
            : "All checks pass with no blockers or open caveats."
        return DecisionRecommendation(
            statusTitle: mergeLabel ?? "Ready to accept",
            action: finishAction,
            actionLabel: finishVerb,
            rationale: fileDetail,
            tone: .positive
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
        let detail = checkCount > 0
            ? "\(checkCount) \(checkCount == 1 ? "check" : "checks") defined with standard scope and no extra permissions."
            : "Standard scope with no warnings or extra permissions."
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

    public static func detectUnblockKind(
        blockers: [String],
        notDone: [String],
        risks: [String],
        summary: String
    ) -> UnblockKind {
        let corpus = ([summary] + blockers + notDone + risks)
            .joined(separator: " ")
            .lowercased()
        let needsAuth = corpus.contains("authentication")
            || corpus.contains("api key")
            || corpus.contains("not signed in")
            || corpus.contains("unauthorized")
            || corpus.contains("prompted for auth")
            || corpus.contains("requested auth")
        let needsSandbox = corpus.contains("eperm")
            || corpus.contains("socket")
            || corpus.contains("browser startup")
            || corpus.contains("browser restriction")
            || corpus.contains("sandbox")
        if needsAuth && needsSandbox { return .both }
        if needsAuth { return .agentAuth }
        if needsSandbox { return .projectPermissions }
        return .none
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
