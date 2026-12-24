import Foundation
import Testing
@testable import ToolrollCore

@Suite("Work row status → sidebar section")
struct WorkRowStatusTests {
    @Test("Active phases retain the running section", arguments: ["Checking", "Reviewing", "review-pending", "checks-running"])
    func activePhase(_ phase: String) {
        #expect(TaskStatusTone(fromWire: phase) == .running)
        #expect(TaskStatusTone(workTone: "live", token: "assignment-checking") == .running)
    }

    static let tones = ["attention", "problem", "live", "ready", "done", "muted", "neutral"]
    static let tokens = ["assignment-working", "assignment-needs-decision", "assignment-ready-to-check", "assignment-complete", "assignment-cancelled"]

    struct Case: Sendable, CustomTestStringConvertible {
        let what: String
        let tone: String
        let token: String
        let expected: TaskStatusTone
        var testDescription: String { "\(what): \(tone)/\(token) → \(expected)" }
    }

    static let agreed: [Case] = [
        Case(what: "needs you", tone: "attention", token: "assignment-needs-decision", expected: .needs),
        Case(what: "result with an open ask", tone: "attention", token: "assignment-ready-to-check", expected: .needs),
        Case(what: "building / planning", tone: "live", token: "assignment-working", expected: .running),
        Case(what: "queued / waiting / retrying", tone: "muted", token: "assignment-working", expected: .queued),
        Case(what: "on hold / stopped by a person", tone: "muted", token: "assignment-needs-decision", expected: .queued),
        Case(what: "neutral (in the enum, never sent)", tone: "neutral", token: "assignment-working", expected: .queued),
        Case(what: "done (complete)", tone: "done", token: "assignment-complete", expected: .finished),
        Case(what: "failed task", tone: "problem", token: "assignment-needs-decision", expected: .failed),
        Case(what: "result whose checks failed", tone: "problem", token: "assignment-ready-to-check", expected: .failed),
        Case(what: "failed, any other token", tone: "problem", token: "assignment-working", expected: .failed),
    ]

    @Test("Each server row lands in its section", arguments: agreed)
    func mapping(_ c: Case) throws {
        #expect(TaskStatusTone(workTone: c.tone, token: c.token) == c.expected)
        #expect(try Self.decodedStatus(tone: c.tone, token: c.token) == c.expected)
    }

    @Test("A cancelled row (and a replaced one) lands in Settled")
    func cancelledIsSettled() throws {
        let decoded = try Self.decodedStatus(tone: "muted", token: "assignment-cancelled")
        #expect(TaskStatusTone(workTone: "muted", token: "assignment-cancelled") == .finished)
        #expect(decoded == .finished)
    }

    @Test("A Ready result lands where the server lists it (Needs you), not Queued")
    func readyResultIsNotQueued() throws {
        #expect(TaskStatusTone(workTone: "ready", token: "assignment-ready-to-check") == .needs)
    }

    @Test("Every tone × token pair the contract allows lands in some section (never .unknown)")
    func everyPairHasASection() {
        for tone in Self.tones {
            for token in Self.tokens + ["archived", "some-new-token"] {
                #expect(TaskStatusTone(workTone: tone, token: token) != .unknown, "\(tone)/\(token)")
            }
        }
    }

    @Test("The token wins over a shared tone only for an ended task")
    func tokenOverridesTone() {
        for tone in Self.tones {
            #expect(TaskStatusTone(workTone: tone, token: "assignment-complete") == .finished)
        }
        #expect(TaskStatusTone(workTone: "attention", token: "assignment-working") == .needs)
        #expect(TaskStatusTone(workTone: "live", token: "assignment-needs-decision") == .running)
    }

    @Test("A full /work/rows answer in the server's shape decodes (word object, need null, waiting, group enum)")
    func decodesServerShapedRows() throws {
        let body = """
        {"version":1,"project":null,"projectName":"All projects","needsCount":1,"groups":[],
         "rows":[\(Self.rowJSON(id: "t-1", tone: "attention", token: "assignment-needs-decision", label: "Needs you", group: "decide", rank: 0)),
                 \(Self.rowJSON(id: "t-2", tone: "live", token: "assignment-working", label: "Building", group: "building", rank: 1)),
                 \(Self.rowJSON(id: "t-3", tone: "muted", token: "archived", label: "Archived", group: "rest", rank: 4))],
         "needs":[],"next":null,"room":"workspace","spend":null}
        """
        let rows = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(body.utf8))
        #expect(rows.rows.map(\.id) == ["t-1", "t-2", "t-3"])
        #expect(rows.rows.prefix(2).map(\.status) == [.needs, .running])
        #expect(rows.needsCount == 1)
        #expect(rows.rows[0].word == "Needs you")
        #expect(rows.rows[0].group == "decide")
        #expect(rows.rows[1].need == nil)
    }

    @Test("A moved-to-roadmap or archived row decodes as finished with its metadata")
    func movedAndArchivedDecode() throws {
        #expect(TaskStatusTone(workTone: "muted", token: "moved-to-roadmap") == .finished)
        #expect(TaskStatusTone(workTone: "muted", token: "archived") == .finished)
        let raw = """
        {"id":"t-m","title":"Track later","href":"/t/t-m","project":"shop","age":"1h",
         "status":{"label":"Moved to Roadmap → rm-9","tone":"muted","token":"moved-to-roadmap"},
         "word":{"word":"Moved to Roadmap → rm-9","tone":""},
         "ask":null,"chip":null,"group":"rest","rank":4,"detail":"Moved to Roadmap (rm-9) by alex",
         "problem":null,"need":null,"waiting":null,
         "movedToRoadmap":{"itemId":"rm-9","by":"alex","reason":"Q3","at":"2026-12-10T21:00:00.000Z"}}
        """
        let row = try JSONDecoder().decode(WorkRow.self, from: Data(raw.utf8))
        #expect(row.status == .finished)
        #expect(row.movedToRoadmap?.itemId == "rm-9")
        #expect(row.movedToRoadmap?.by == "alex")
    }

    static func rowJSON(id: String, tone: String, token: String, label: String, group: String, rank: Int) -> String {
        """
        {"id":"\(id)","title":"Task \(id)","href":"/t/\(id)","project":null,"age":"3m",
         "status":{"label":"\(label)","tone":"\(tone)","token":"\(token)"},"word":{"word":"\(label)","tone":""},
         "ask":null,"chip":null,"group":"\(group)","rank":\(rank),"detail":null,"problem":null,"need":null,"waiting":null}
        """
    }

    static func decodedStatus(tone: String, token: String) throws -> TaskStatusTone {
        let row = rowJSON(id: "t-x", tone: tone, token: token, label: "L", group: "rest", rank: 2)
        return try JSONDecoder().decode(WorkRow.self, from: Data(row.utf8)).status
    }
}

@Test("Work and review retain check problems even when a task has finished")
func checkProblemsSurviveDecoding() throws {
    let row = WorkRowStatusTests.rowJSON(id: "t", tone: "done", token: "assignment-complete", label: "Done", group: "rest", rank: 4)
    let raw = String(row.dropLast()) + #","check":"failed"}"#
    let steps = #"{"task":{"id":"t","title":"Task"},"check":"stale"}"#
    func check<T: Codable>(_ type: T.Type, _ text: String) throws -> String? {
        let data = try JSONEncoder().encode(JSONDecoder().decode(type, from: Data(text.utf8)))
        let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        return object?["check"] as? String
    }
    #expect(try check(WorkRow.self, raw) == "failed")
    #expect(try check(StepCardsResponse.self, steps) == "stale")
}

@Test("No blockers is not a passing check, and a stale read cannot hide a failure")
func reviewEvidence() throws {
    let row = WorkRow(id: "t", title: "Task", status: .finished, word: "Done")
    let task = StepTaskSummary(id: "t", title: "Task", project: nil, state: nil)
    let passed = StepCard(key: "checks", label: "Checks", state: "done", mark: "done", sentence: "All 3 checks passed.")
    let skipped = StepCard(key: "checks", label: "Checks", state: "done", mark: "done", sentence: "Checks not run.")
    let incomplete = StepCard(key: "checks", label: "Checks", state: "queued", mark: "todo", sentence: passed.sentence)
    let uncertain = row.checkSummary(steps: StepCardsResponse(task: task, cards: [incomplete]))
    #expect(uncertain.tone == .unknown)
    #expect(!uncertain.label.contains("passed"))
    #expect(row.checkSummary(steps: nil).tone == .unknown)
    #expect(row.checkSummary(steps: StepCardsResponse(task: task, cards: [skipped])).tone == .unknown)
    #expect(row.checkSummary(steps: StepCardsResponse(task: task, cards: [passed])).tone == .finished)
    #expect(row.checkSummary(steps: StepCardsResponse(task: task, cards: [passed], check: .stale)).tone == .unknown)
    let failed = WorkRow(id: "t", title: "Task", status: .finished, word: "Done", check: .failed)
    #expect(failed.checkSummary(steps: StepCardsResponse(task: task, cards: [passed], check: .stale)).tone == .failed)
    #expect(failed.status == .finished)
    #expect(failed.displayTone == .failed)
    #expect(failed.homeSummary(preview: passed.sentence) == nil)
    #expect(row.homeSummary(preview: passed.sentence) == passed.sentence)
}

@Test("The sample check uses the same evidence as a real passed check")
func demoCheckEvidence() throws {
    let task = try #require(DemoFixtures.workRows.rows.first { $0.id == "t-handoff-rebase" })
    #expect(task.checkSummary(steps: DemoFixtures.steps(for: task.id)).tone == .finished)
}

@Test("Waiting and skipped steps do not imply progress or verification")
func stepStates() {
    for (state, mark, expected) in [("current", "wait", TaskStatusTone.queued), ("current", "needs", .needs),
                                    ("current", "live", .running), ("skipped", "skipped", .unknown),
                                    ("done", "done", .finished), ("stuck", "stuck", .failed)] {
        let step = StepCard(key: "build", label: "Build", state: state, mark: mark, sentence: "")
        #expect(step.displayTone == expected)
    }
}

@Test("Only a current review diff for this task and run contributes Home totals")
func homeReviewDiff() throws {
    let need = try JSONDecoder().decode(NeedRow.self, from: Data(#"{"id":"a","state":"needs","action":{"label":"Open result","href":"/t/a?tab=result&run=3"}}"#.utf8))
    #expect(need.action?.homeRun == 3)
    let data = Data(#"{"task":"a","run":3,"totals":{"files":1,"additions":8,"deletions":2},"current":false}"#.utf8)
    let old = try JSONDecoder().decode(ResultDiffResponse.self, from: data)
    #expect(old.homeChanges(task: "a", run: 3) == nil)
    let diff = ResultDiffResponse(task: "a", run: 3, totals: old.totals)
    #expect(diff.homeChanges(task: "a", run: 3)?.added == 8)
    #expect(diff.homeChanges(task: "a", run: 2) == nil)
    #expect(diff.homeChanges(task: "b", run: 3) == nil)
}
