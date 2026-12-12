/// A read-only excerpt. Home has no choice, approval or submission credentials.
public struct HomeDecision: Sendable {
    public let summary: String?
    public let evidence: String?
}

public extension DecideCard {
    func homePreview(task: String, title: String, at waitingSince: String?, result: Bool, run: Int? = nil) -> HomeDecision? {
        guard taskId == task, self.title == title, !alreadyAnswered,
              roadmapItemId == nil, waitingSince == nil || waitingSince == at,
              result ? kind == "result" : ["plan", "approve-plan", "release"].contains(kind),
              run == nil || mainChoice?.runId == run else { return nil }
        return HomeDecision(summary: summary, evidence: caveats.first ?? facts.first)
    }
}
