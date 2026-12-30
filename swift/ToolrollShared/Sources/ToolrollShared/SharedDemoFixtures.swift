import Foundation
import os

public enum SharedDemoFixtures {
    public static let workspaceLabel = "Demo workspace"

    public static let questionTask = "t-refund-rounding"
    public static let questionTitle = "Apply the checkout rounding rule to refunds on orders paid with more than one gift card"
    public static let question = LeadTaskNeed(sentence: "Should refunds round each item or the whole order?", action: "Answer the question", destination: "answer-decision", decision: 77)
    public static let approval = LeadTaskNeed(sentence: "Review the plan and approve it to start.", action: "Review plan", destination: "approve-scope")
    public static let result = LeadTaskNeed(sentence: "Check the result, then accept it or send it back.", action: "Open result", destination: "open-result")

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
            let data = try Data(contentsOf: url)
            return try HomeSample.current?.data(name, from: data) ?? data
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

    public static func approvalCard(task: String) throws -> ApprovalCard? {
        guard let terms = try steps(task: task).waitingTerms else { return nil }
        var rows = terms.rows.map { ApprovalTerm(label: $0.label, words: ([$0.words] + $0.lines).joined(separator: "\n")) }
        if !terms.usual.isEmpty {
            let settings = terms.usual.map { $0.label + ": " + $0.words }
            rows.append(ApprovalTerm(label: "Usual", words: ([terms.usualLabel] + settings).joined(separator: "\n")))
        }
        return ApprovalCard(reading: terms.reading, task: task, key: terms.key, digest: "sha256:9f82a10c4e2b",
                            nonce: "demo-nonce-1", terms: rows)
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

public enum HomeSample: String, Sendable {
    case decision, plan, failure, merge, running, quiet, three, workflow, workflowMerge = "workflow-merge"
    /// Two results of one workflow wait to be merged. Its first step says how often it was read.
    case workflowTwo = "workflow-two"
    /// A question the agent recommends no answer to.
    case noPick = "no-pick"
    /// A plan that changes, with its ask, on the cue.
    case replanned
    /// A project whose default sends a task to the Lead.
    case leadTask = "lead-task"
    /// A plan whose terms can't be read until the cue, and one saved by an earlier launch that starts without the Mac.
    case unread, saved
    /// A result whose pull request becomes ready to merge on the cue, while its ask stays the same.
    case landing

    /// A UI test's cue: from here on, the samples that change show what they changed to.
    public static let changed = OSAllocatedUnfairLock(initialState: false)

    /// How often the sample's changing step was read in this process.
    private static let reads = OSAllocatedUnfairLock(initialState: 0)

    public static let current: Self? = {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "--debug-state"), args.indices.contains(i + 1) {
            let state = args[i + 1].split(separator: ",").first.map(String.init) ?? ""
            return Self(rawValue: state == "merge-ready" ? "merge" : state)
        }
        #endif
        return nil
    }()

    public var shelf: LiveShelfModel {
        guard self == .running, let lane = LiveShelfModel.Lane(thread: .task(SharedDemoFixtures.runningTask),
            run: SharedDemoFixtures.runningRun, provider: "Codex", title: "Show live output", project: "toolroll",
            state: "working", now: "Running tests") else { return LiveShelfModel([]) }
        return LiveShelfModel([lane])
    }

    public func data(_ name: String, from data: Data) throws -> Data {
        typealias Fixture = SharedDemoFixtures
        typealias Object = [String: Any]
        if name == "steps-" + Fixture.decideTask, self == .replanned {
            guard Self.changed.withLock({ $0 }) else { return data }
            return Data(String(decoding: data, as: UTF8.self).replacingOccurrences(of: "after a day may need", with: "after two days may need")
                .replacingOccurrences(of: "7a4e91c0b2f38411aa02c9d1e4f50b77", with: "8b5f02d1c3a49522bb13dae2f5a61c88").utf8)
        }
        if name == "steps-" + Fixture.decideTask, self == .unread, !Self.changed.withLock({ $0 }) {
            throw URLError(.timedOut)
        }
        guard var object = try JSONSerialization.jsonObject(with: data) as? Object else { return data }
        if name == "steps-" + Fixture.doneTask, self == .workflow {
            object["headline"] = "Tests failed"
            object["retry"] = ["run": 33, "digest": "demo-retry"] as Object
            if var task = object["task"] as? Object {
                task["state"] = "failed"
                object["task"] = task
            }
        } else if name == "steps-" + Fixture.doneTask, self == .workflowTwo {
            object["headline"] = "Read \(Self.reads.withLock { $0 += 1; return $0 })"
            object["finish"] = ["step": "merge", "canAct": true, "canMerge": true, "run": 33, "pr": 43,
                                "method": "squash", "base": "main", "label": "Merge", "state": "ready"]
        } else if name == "steps-" + Fixture.reviewTask, self != .landing || Self.changed.withLock({ $0 }) {
            object["finish"] = ["step": "merge", "canAct": true, "canMerge": true, "run": 38, "pr": 42,
                                "method": "squash", "base": "main", "label": "Merge", "state": "ready"]
        } else if name == "work-rows", let rows = object["rows"] as? [Object], var extra = rows.first {
            var selected = rows.filter { row in
                switch row["id"] as? String {
                case Fixture.decideTask: [.plan, .three, .replanned, .unread, .saved].contains(self)
                case Fixture.reviewTask: self == .merge || self == .three || self == .landing
                case Fixture.runningTask: self == .running
                default: true
                }
            }
            if self == .decision || self == .noPick || self == .three || self == .failure {
                let failed = self == .failure
                let id = failed ? "t-check-failed" : Fixture.questionTask
                let title = failed ? "Fix the checkout total" : Fixture.questionTitle
                let group = failed ? "unblock" : "decide"
                let line = failed ? "The checkout test failed." : Fixture.question.sentence
                var need: Object = ["id": id, "title": title, "group": group, "age": "1h", "state": "needs",
                    "ask": failed ? "wrong" : "answer", "line": line, "href": "/t/" + id]
                if failed {
                    extra["status"] = ["label": "Failed", "tone": "problem", "token": "assignment-failed"]
                    extra["word"] = ["word": "Failed", "tone": "failed"]
                    extra["problem"] = line
                } else {
                    extra["word"] = ["word": "Question", "tone": "ask"]
                    need["question"] = ["id": 77, "text": line, "recap": "", "options": []] as Object
                }
                extra.merge(need) { _, new in new }
                extra["need"] = need
                extra["chip"] = failed ? "Failed" : "Question"
                extra["detail"] = line
                selected.insert(extra, at: 0)
            }
            if self == .replanned, let i = selected.firstIndex(where: { $0["id"] as? String == Fixture.decideTask }), var need = selected[i]["need"] as? Object {
                need["at"] = Self.changed.withLock { $0 } ? "2026-11-27T10:30:00.000Z" : "2026-11-27T09:12:00.000Z"
                selected[i]["need"] = need
            }
            object["rows"] = selected
            object["needsCount"] = selected.filter { $0["rank"] as? Int == 0 }.count
            object["needs"] = []
            object["groups"] = []
        } else { return data }
        return try JSONSerialization.data(withJSONObject: object)
    }
}
