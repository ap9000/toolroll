import Foundation

public extension LiveShelfModel {
    static let sample = demo(start: .now)

    static let sampleSeen = demo(start: .now, seen: true)

    static func demo(start: Date, seen: Bool = false) -> Self {
        let started = start.addingTimeInterval(-242).ISO8601Format()
        return Self([
            Lane(thread: .direct(String(repeating: "1", count: 32)), title: "Modular Workflow Step", project: "toolroll", state: "working",
                 now: "Start workflow on preset task creation", steps: [Step("Rebase onto origin/main", "done"), Step("Fix amber, freshness, and budget checks", "done"),
                         Step("Clean up unused exports for knip", "done"), Step("Add Open run to Lead chat", "done"),
                         Step("Start workflow on preset task creation", "active"), Step("Run checks, tests, and push branch", "todo")],
                 activeStepAt: started, signalAt: start.ISO8601Format()),
            Lane(thread: .direct(String(repeating: "2", count: 32)), title: "#784 Release CI", project: "toolroll", state: "working",
                 now: "Check the release package", steps: [Step("Build the release", "done"), Step("Check the release package", "active")], activeStepAt: started),
            Lane(thread: .direct(String(repeating: "3", count: 32)), title: "Check the build", project: "cadence", state: "working",
                 now: "Running tests", startedAt: started),
            Lane(thread: .task("t-auth-refresh"), title: "Make the refresh cookie strict", project: "agent-clubhouse",
                 seen: seen, now: "Review the plan")
        ].compactMap { $0 })
    }
}
