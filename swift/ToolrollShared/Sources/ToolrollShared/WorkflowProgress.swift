import Foundation

public struct WorkflowProgress: Codable, Sendable, Equatable {
    public struct Step: Codable, Sendable, Equatable, Identifiable {
        public let id: Int
        public let stage: String
        public let title: String
        public let tasks: [String]
        public let total: Int?
    }
    public let steps: [Step]
    public let cap: Int?
    public let spent: Int?
    public let partial: Bool
    public let paused: Bool
    public let branches: [String]

    public static func sample(_ sample: HomeSample) -> Self {
        let tasks = sample == .workflowTwo ? [SharedDemoFixtures.reviewTask, SharedDemoFixtures.doneTask] :
            sample == .workflowMerge ? [SharedDemoFixtures.reviewTask] : [SharedDemoFixtures.runningTask, SharedDemoFixtures.doneTask]
        return .init(steps: [.init(id: 1, stage: "build", title: "Build", tasks: tasks, total: nil)],
                     cap: 5_000_000, spent: 1_520_000, partial: false, paused: false, branches: ["Review", "Revise"])
    }

    public var budget: String {
        func amount(_ micros: Int) -> String {
            (Decimal(micros) / 1_000_000).formatted(.currency(code: "USD").precision(.fractionLength(2...6)))
        }
        let cost = spent.map { amount($0) + (partial ? " measured" : " spent") } ?? "Cost unavailable"
        return cost + (cap.map { " · " + amount($0) + " limit" } ?? "")
    }
}
