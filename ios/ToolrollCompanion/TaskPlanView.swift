import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

struct TaskPlanView: View {
    let terms: ApprovalTerms
    let cards: StepCards
    var changed: Set<String> = []
    var age: String?
    var cardTitle: String?
    var request: String?

    var body: some View {
        let plan = review
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            if cardTitle == nil {
                DecisionRecommendationBanner(
                    DecisionRecommendation.forPlanApproval(
                        plan: plan,
                        isDoneTask: cards.task.state == "done"
                    ),
                    compact: true
                )
            }
            HomePlanTerms(version: terms.key, plan: plan, cardTitle: cardTitle,
                          taskPage: cardTitle == nil ? overview(plan) : nil)
        }
    }

    private func overview(_ plan: PlanReview) -> TaskPlanOverview {
        var page = TaskPlanOverview(plan, request: request)
        for risk in terms.decision?.risk.notable ?? [] {
            let words = risk.level.spokenWord.capitalized
            if risk.level == .medium, ["Change scope", "Verification risk"].contains(risk.label) {
                page.details.append(.init(label: risk.label, words: words))
                continue
            }
            let label = switch risk.label {
            case "Change scope": "How much can change"
            case "Verification risk": "Risk of missing a problem"
            case "Rollback risk": "Risk of trouble undoing changes"
            default: risk.label
            }
            page.risks.append((.init(label: label, words: words), risk.level == .high))
        }
        return page
    }

    private var review: PlanReview {
        let consent = terms.consentSurface(decision: terms.decision)
        var alerts = [ApprovalTerm]()
        var rows = consent.warnings.map { ApprovalTerm(label: "Note", words: $0) }
        if let reason = cards.approveAlwaysAsks {
            rows.append(.init(label: reason == .release ? "Release" : "Protected work", words: reason.caption))
        }
        let paths = (cards.passkey?.protectedPaths ?? []).filter { terms.reading?.protectedPaths.contains($0) != true }
        if !paths.isEmpty { rows.append(.init(label: "Protected files", words: paths.joined(separator: "\n"))) }
        if let revision = consent.revision { rows.append(.init(label: "Revision", words: revision)) }
        if cardTitle != nil {
            for risk in terms.decision?.risk.notable ?? [] {
                alerts.append(.init(label: risk.label, words: risk.level.spokenWord.capitalized))
            }
        }
        for row in terms.rows {
            rows.append(.init(label: row.label, words: ([row.words] + row.lines).joined(separator: "\n")))
        }
        let usual = terms.usual.map { ApprovalTerm(label: $0.label, words: $0.words) }
        let steps = PlanSteps.after(approvalIn: cards).map { [$0.title, $0.detail].compactMap { $0 }.joined(separator: " — ") }
        return PlanReview(reading: terms.reading, terms: rows, usual: usual, usualLabel: terms.usualLabel,
                          fallbackSteps: steps, changed: changed, task: cards.task.id, latestRun: cards.latestRun,
                          planner: terms.decision?.from, execution: terms.decision?.executionLine,
                          age: terms.reading?.plannedAt == nil ? age : nil, alerts: alerts)
    }
}
