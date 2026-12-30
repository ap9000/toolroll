import Foundation

public struct NewTaskOptions: Codable, Equatable, Sendable {
    public static let feature = "new-task.v1"
    public struct Choice: Identifiable, Codable, Equatable, Sendable {
        public let id, name, summary: String
        public var setup: JobSetup?
        public var start, warning, problem, workflow: String?
        public var label: String { warning.map { $0 + " · " + name } ?? name }
        public var line: String { summary.isEmpty ? label : label + ": " + summary }
        public var preset: WorkflowPresetSummary? {
            guard let start, id != "single" else { return nil }
            return WorkflowPresetSummary(id: start, templateId: "t-" + id, name: name, tagline: summary,
                about: label, symbol: "arrow.triangle.branch", steps: [],
                workflow: workflow ?? (id.hasPrefix("saved-") ? String(id.dropFirst(6)) : nil))
        }
    }

    public var projectSetup: JobSetup?
    public let digest: String
    public let canChange: Bool
    public let defaults, all, project: [String]
    public var choices: [Choice]
    public var next: Int?
    public let limit: Int

    public var offered: [String] { !project.isEmpty ? project : !all.isEmpty ? all : defaults }
    public func choice(_ id: String?) -> Choice? { choices.first { $0.id == id } }
    public var initial: String? { choice(offered.first)?.start == nil ? nil : offered.first }

    public struct Change: Encodable, Sendable {
        public let project, digest, idempotencyKey: String
        public let all: Bool
        public let starts: [String]
        public var setups: [String: JobSetup]?
        public init(project: String, digest: String, all: Bool, starts: [String]) {
            self.project = project
            self.digest = digest
            self.all = all
            self.starts = starts
            idempotencyKey = UUID().uuidString.lowercased()
        }
    }
}

@MainActor public final class DemoTaskOptions {
    public static let shared = DemoTaskOptions()
    private var setups: [String: JobSetup] = [:]
    private var saved: [String: [String]] = [:]
    private let examples = [["new-feature"], ["saved-7", "single", "refactor"], ["saved-9", "bug-fix"]]

    public func read(_ project: String, index: Int) -> NewTaskOptions {
        let presets = WorkflowPresetSummary.builtInPresets
        let defaults = ["single"] + presets.map(\.id)
        let choices = [NewTaskOptions.Choice(id: "single", name: "Single task", summary: "", start: "single")]
            + zip(presets, ["research, questions for you, options, build, review", "reproduce and diagnose, fix, review", "scope and risks, refactor, review"]).map {
                NewTaskOptions.Choice(id: $0.id, name: $0.name, summary: $1, start: $0.id)
            } + [.init(id: "saved-7", name: "Check the release notes for missing customer migration steps", summary: "compare changes, write a report", start: "saved-7", warning: "No approval step"),
                 .init(id: "saved-9", name: "Unavailable workflow", summary: "", problem: "A saved workflow is unavailable in this project.")]
        let ids = saved[project] ?? (examples.indices.contains(index) ? examples[index] : [])
        return NewTaskOptions(projectSetup: setups[project], digest: "demo", canChange: true, defaults: defaults, all: saved[""] ?? [], project: ids,
                              choices: choices.filter { $0.id != "saved-9" || ids.contains($0.id) }, limit: 32)
    }

    public func save(_ change: NewTaskOptions.Change) {
        saved[change.all ? "" : change.project] = change.starts
        if let setup = change.setups?["project"] { setups[change.project] = setup }
    }
}
