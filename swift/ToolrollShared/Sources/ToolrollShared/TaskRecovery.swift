extension StepRecovery: Hashable {
    public func hash(into hasher: inout Hasher) {
        hasher.combine(task)
        hasher.combine(kind)
        hasher.combine(source)
        hasher.combine(finding)
        hasher.combine(round)
    }
}

public struct TaskRecovery: Hashable, Sendable {
    public let request: StepRecovery
    public var goal, exclusions, paths, note: String?
    public var requirements: [String]?

    public init(_ request: StepRecovery) {
        self.request = request
        goal = request.goal
        paths = request.paths
        exclusions = request.exclusions
        requirements = request.requirements
    }
}
