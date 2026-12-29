extension StepRecovery: Hashable {
    public var usesTaskChallenge: Bool { ["archive", "scope", "finding"].contains(kind) }

    public var confirmation: String {
        switch kind {
        case "initial", "plan": "Plan requested."
        case "place": "Task assigned."
        case "route": "Builder selected."
        case "retry": "Retry queued."
        case "recheck": "Build stopped."
        case "unlink": "Dependency removed."
        case "resume": "Sign-in pause lifted."
        case "reply": "Reply sent."
        case "unhold": "Hold released."
        default: "Saved."
        }
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(task)
        hasher.combine(kind)
        hasher.combine(target)
        hasher.combine(digest)
        hasher.combine(source)
        hasher.combine(finding)
        hasher.combine(round)
    }
}

public struct TaskRecovery: Hashable, Sendable {
    public let request: StepRecovery
    public var goal, exclusions, paths, note, selection: String?
    public var requirements: [String]?

    public init(_ request: StepRecovery) {
        self.request = request
        goal = request.goal
        paths = request.paths
        exclusions = request.exclusions
        requirements = request.requirements
    }
}
