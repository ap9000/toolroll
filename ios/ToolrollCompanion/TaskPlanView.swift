import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

struct TaskPlanView: View {
    let terms: ApprovalTerms
    let cards: StepCards
    var changed: Set<String> = []
    var waiting: String?
    var age: String?
    var cardTitle: String?

    var body: some View {
        HomePlanTerms(version: terms.key, plan: review, waiting: terms.decision?.waitingLine ?? waiting, cardTitle: cardTitle)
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
        for risk in terms.decision?.risk.notable ?? [] {
            alerts.append(.init(label: risk.label, words: risk.level.spokenWord.capitalized))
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
