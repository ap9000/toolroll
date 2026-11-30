import Foundation

public enum SharedDemoFixtures {
    public static let workspaceLabel = "Demo workspace"

    public static let decideTask = "t-auth-refresh"
    public static let reviewTask = "t-frame-limits"
    public static let runningTask = "t-live-watch"
    public static let doneTask = "t-restore-wipe"
    public static let runningRun = 41

    public enum FixtureError: Error, Equatable, Sendable {
        case missing(String)
    }

    public static func loadData(named name: String) throws -> Data {
        if let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Resources/DemoFixtures")
            ?? Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "DemoFixtures")
            ?? Bundle.module.url(forResource: name, withExtension: "json") {
            return try Data(contentsOf: url)
        }
        throw FixtureError.missing("Missing demo fixture: \(name)")
    }

    public static func decode<T: Decodable>(_ name: String, as type: T.Type = T.self) throws -> T {
        try JSONDecoder().decode(T.self, from: loadData(named: name))
    }

    public static func workRows() throws -> WorkRows {
        try decode("work-rows")
    }

    public static func steps(task: String) throws -> StepCards {
        let allowed = Set([decideTask, reviewTask, runningTask, doneTask])
        guard allowed.contains(task) else { throw FixtureError.missing("No such task") }
        return try decode("steps-\(task)")
    }

    public static func diff(task: String) throws -> ResultDiff {
        let allowed = Set([decideTask, reviewTask, runningTask, doneTask])
        guard allowed.contains(task) else { throw FixtureError.missing("No such task") }
        return try decode("diff-\(task)")
    }

    public static func diffFile(task: String, file: Int) throws -> ResultDiffFile {
        let allowed: Set<String> = [
            "\(reviewTask)-0",
            "\(reviewTask)-1",
            "\(reviewTask)-2",
            "\(doneTask)-0",
            "\(doneTask)-1",
        ]
        let key = "\(task)-\(file)"
        guard allowed.contains(key) else { throw FixtureError.missing("No such file") }
        return try decode("diff-file-\(key)")
    }

    public static func liveWindow(run: Int) throws -> LiveSessionWindow {
        guard run == runningRun else { throw FixtureError.missing("No such run") }
        return try decode("live-window-\(runningRun)")
    }

    public static let liveScript: [LiveRecord] = [
        LiveRecord(kind: .step, stepId: "d1", stepKind: "command", target: "swift test --filter LiveWatch"),
        LiveRecord(kind: .say, text: ["Building the package (1.8 s)."]),
        LiveRecord(kind: .done, stepId: "d1", ok: true),
        LiveRecord(kind: .say, text: ["14 tests passed. Checking that closing the sheet stops watching only."]),
        LiveRecord(kind: .step, stepId: "d2", stepKind: "edit", target: "ios/ToolrollCompanion/TaskDetailView.swift"),
        LiveRecord(kind: .done, stepId: "d2", ok: true),
        LiveRecord(kind: .say, text: ["Running the full suite once more before handing it to checks."]),
    ]
}
