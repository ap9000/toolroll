import Foundation
import Testing
@testable import ToolrollCompanionCore
import ToolrollShared

@Test("LiveFleetResponse decodes full tiles, aliases (id/agent), missing fields, and unknown fields defensively")
func liveFleetDefensiveDecode() throws {
    for line in ["Worker offline · 13 min ago", "Quiet · No steps yet · 4 min ago"] {
        let tile = LiveFleetTile(runId: 5, taskId: "t", now: line)
        #expect(tile.watchLine == line)
        #expect(tile.isQuietOrOffline)
    }
    let paused = try JSONDecoder().decode(LiveFleetTile.self, from: Data(#"{"runId":5,"state":"paused","now":"Paused by request"}"#.utf8))
    #expect(paused.isPaused && paused.isActive && paused.shelfLane == nil)
    #expect(paused.watchLine == "Paused by request")
    let legacy = LiveFleetTile(runId: 5, taskId: "t", now: "Working…")
    #expect(legacy.watchLine == nil)
    let wire = Data(#"{"runId":5,"taskId":"t","seen":true,"now":"Old note","current":{"text":"Worker offline · 13 min ago"}}"#.utf8)
    let updated = try JSONDecoder().decode(LiveFleetTile.self, from: wire)
    #expect(updated.seen == true)
    #expect(updated.watchLine == "Worker offline · 13 min ago")
    #expect(legacy.peekSummary.now == nil)
    let future = Data(#"{"runId":5,"now":"Quiet · 4 min ago","current":{"future":true}}"#.utf8)
    #expect(try JSONDecoder().decode(LiveFleetTile.self, from: future).seen == nil)
    #expect(try JSONDecoder().decode(LiveFleetTile.self, from: future).watchLine == "Quiet · 4 min ago")
    let json = """
    {
      "version": 1,
      "tiles": [
        {
          "runId": 42,
          "rootId": "original", "activeStepAt": "2026-12-01T10:02:00Z",
          "taskId": "t-live",
          "title": "Stream live worktree diff",
          "project": "toolroll",
          "role": "builder",
          "provider": "claude",
          "model": "sonnet",
          "state": "working",
          "now": "Running swift test",
          "plan": { "done": 1, "total": 2, "summary": "Plan · 2 of 2 · Fix refresh", "items": [
            { "text": "Check the timer", "status": "done" }, { "text": "Fix refresh", "status": "active" }
          ] },
          "subagentCount": 2,
          "changedFiles": 4,
          "insertions": 120,
          "deletions": 18,
          "startedAt": "2026-11-14T12:00:00.000Z",
          "futureUnknownField": true
        },
        {
          "id": 43,
          "taskId": "t-plan",
          "title": "Review plan",
          "agent": "codex",
          "state": "needs-you",
          "seen": true,
          "why": "question"
        }
      ]
    }
    """
    let decoded = try JSONDecoder().decode(LiveFleetResponse.self, from: Data(json.utf8))
    #expect(decoded.version == 1)
    #expect(decoded.tiles.count == 2)

    let first = decoded.tiles[0]
    #expect(first.plan?.summary == "Plan · 2 of 2 · Fix refresh")
    #expect(first.plan?.items.last?.text == "Fix refresh")
    #expect(first.plan?.items.last?.status == "active")
    #expect(decoded.tiles[1].plan == nil)
    #expect(first.rootId == "original")
    #expect(first.activeStepAt == "2026-12-01T10:02:00Z")
    #expect(first.runId == 42)
    #expect(first.taskId == "t-live")
    #expect(first.provider == "claude")
    #expect(first.model == "sonnet")
    #expect(first.agentLabel == "claude / sonnet")
    #expect(first.subagentCount == 2)
    #expect(first.changedFiles == 4)
    #expect(first.peekSummary.helperPillText == "2 helpers")
    #expect(first.peekSummary.filesPillText == "+4 files")
    #expect(first.isActive)
    #expect(!first.isPaused)

    let second = decoded.tiles[1]
    #expect(first.seen == nil && second.seen == true)
    #expect(second.runId == 43)
    #expect(second.provider == "codex")
    #expect(second.role == "builder")
    #expect(second.subagentCount == 0)
    #expect(second.changedFiles == 0)
    #expect(second.peekSummary.helperPillText == nil)
    #expect(second.peekSummary.filesPillText == nil)
    #expect(second.peekSummary.now == "question")
}

@Test("LiveRunDiff and LiveRunDiffFile decode with optional live flag and convert cleanly to ResultDiff")
func liveRunDiffDecode() throws {
    let indexJson = """
    {
      "version": 1,
      "task": "t-live",
      "run": 77,
      "live": true,
      "totals": {
        "files": 1,
        "additions": 5,
        "deletions": 2,
        "binary": 0,
        "filesTruncated": false
      },
      "files": [
        {
          "file": 0,
          "path": "Sources/Live.swift",
          "oldPath": null,
          "additions": 5,
          "deletions": 2,
          "binary": false,
          "hunks": 1
        }
      ],
      "patchTruncated": false,
      "problem": null
    }
    """
    let liveDiff = try JSONDecoder().decode(LiveRunDiff.self, from: Data(indexJson.utf8))
    #expect(liveDiff.live == true)
    #expect(liveDiff.run == 77)
    #expect(liveDiff.files.count == 1)
    let asResult = liveDiff.asResultDiff
    #expect(asResult.task == "t-live")
    #expect(asResult.run == 77)
    #expect(asResult.files.first?.path == "Sources/Live.swift")

    // Missing `live` defaults to true; explicit false is preserved.
    let sealedJson = """
    {
      "task": "t-live",
      "run": 77,
      "live": false,
      "files": []
    }
    """
    let sealed = try JSONDecoder().decode(LiveRunDiff.self, from: Data(sealedJson.utf8))
    #expect(sealed.live == false)
    #expect(sealed.version == 1)

    let fileJson = """
    {
      "version": 1,
      "task": "t-live",
      "run": 77,
      "live": true,
      "linesTruncated": false,
      "file": {
        "file": 0,
        "path": "Sources/Live.swift",
        "oldPath": null,
        "meta": [],
        "hunks": [
          {
            "header": "@@ -1,1 +1,2 @@",
            "lines": [
              { "kind": "context", "text": "let a = 1", "oldLine": 1, "newLine": 1 },
              { "kind": "addition", "text": "let b = 2", "oldLine": null, "newLine": 2 }
            ]
          }
        ],
        "lineCount": 2
      }
    }
    """
    let liveFile = try JSONDecoder().decode(LiveRunDiffFile.self, from: Data(fileJson.utf8))
    #expect(liveFile.live == true)
    #expect(liveFile.asResultDiffFile.file.hunks.count == 1)
    #expect(liveFile.asResultDiffFile.file.hunks[0].lines.count == 2)
}

@Test("run.window / run.watch params encode file=sub only for sub stream and decode subagent records with done.out")
func subStreamParamsAndRecordsDecode() throws {
    let mainData = try JSONEncoder().encode(LiveCompanionSource.runStreamParams(run: 12, cursor: "c1", file: nil))
    let mainObj = try JSONSerialization.jsonObject(with: mainData) as? [String: Any]
    #expect(mainObj?["run"] as? String == "12")
    #expect(mainObj?["cursor"] as? String == "c1")
    #expect(mainObj?["file"] == nil)

    let explicitMainData = try JSONEncoder().encode(LiveCompanionSource.runStreamParams(run: 12, cursor: nil, file: .main))
    let explicitMainObj = try JSONSerialization.jsonObject(with: explicitMainData) as? [String: Any]
    #expect(explicitMainObj?["file"] == nil)

    let subData = try JSONEncoder().encode(LiveCompanionSource.runStreamParams(run: 12, cursor: "c2", file: .sub))
    let subObj = try JSONSerialization.jsonObject(with: subData) as? [String: Any]
    #expect(subObj?["run"] as? String == "12")
    #expect(subObj?["cursor"] as? String == "c2")
    #expect(subObj?["file"] as? String == "sub")

    let subRecordsJson = """
    [
      { "k": "child", "s": 1, "at": "2026-11-14T12:00:00Z", "parent": "p1", "desc": "Audit tests" },
      { "k": "step", "s": 1, "at": "2026-11-14T12:00:01Z", "id": "st1", "kind": "command", "target": "swift test" },
      { "k": "done", "s": 1, "at": "2026-11-14T12:00:05Z", "id": "st1", "ok": true, "out": ["42 tests passed", "0 failures"] },
      { "k": "end", "s": 1, "at": "2026-11-14T12:00:06Z", "ok": true }
    ]
    """
    let records = try JSONDecoder().decode([LiveRecord].self, from: Data(subRecordsJson.utf8))
    #expect(records.count == 4)
    #expect(records[0].kind == .child)
    #expect(records[0].stream == 1)
    #expect(records[0].desc == "Audit tests")
    #expect(records[2].kind == .done)
    #expect(records[2].out == ["42 tests passed", "0 failures"])
    #expect(records[3].kind == .end)
}

@Test("run.diff and task.pause/resume encode expected params and decode defensively")
func diffAndPauseParamsDecode() throws {
    let diffData = try JSONEncoder().encode(LiveCompanionSource.liveRunDiffParams(runId: 55, file: 2))
    let diffObj = try JSONSerialization.jsonObject(with: diffData) as? [String: Any]
    #expect(diffObj?["run"] as? String == "55")
    #expect(diffObj?["file"] as? Int == 2)

    let pauseData = try JSONEncoder().encode(TaskPauseRequest(task: "t-live", run: 42, idempotencyKey: "00000000-0000-4000-8000-000000000001"))
    let pauseObj = try JSONSerialization.jsonObject(with: pauseData) as? [String: Any]
    #expect(Set(pauseObj?.keys.map { $0 } ?? []) == ["task", "run", "idempotencyKey"])
    #expect(pauseObj?["task"] as? String == "t-live")
    #expect(pauseObj?["run"] as? Int == 42)
    #expect(pauseObj?["idempotencyKey"] as? String == "00000000-0000-4000-8000-000000000001")
    #expect(pauseObj?["id"] == nil)

    let pauseRes = try JSONDecoder().decode(TaskPauseResumeResult.self, from: Data("{\"ok\":true,\"paused\":true,\"task\":\"t-live\"}".utf8))
    #expect(pauseRes.ok)
    #expect(pauseRes.paused == true)
    #expect(pauseRes.id == "t-live")
}

@Test("DemoCompanionSource provides live fleet, subagent stream, live run diff, and pause/resume")
func demoLiveFleetWorks() async throws {
    let demo = DemoCompanionSource(latency: .zero, recordInterval: .milliseconds(10))
    let fleet = try await demo.agentsLive()
    #expect(!fleet.tiles.isEmpty)

    let subWindow = try await demo.runWindow(run: 1, cursor: nil, file: .sub)
    #expect(subWindow.file == "sub")
    #expect((subWindow.window.records ?? []).contains(where: { $0.kind == .child }))

    let diff = try await demo.liveRunDiff(runId: 1)
    #expect(diff.live)
    #expect(!diff.files.isEmpty)

    let context = try await demo.liveRunDiffContext(runId: 1, file: 1, from: 3, count: 2)
    #expect(context.lines.map(\.line) == [3, 4])
    let part0 = try await demo.liveRunDiffFilePart(runId: 1, file: 0, part: 0)
    #expect(part0.part == 0 && part0.parts == 1)
    await #expect(throws: CompanionRPCError.self) {
        _ = try await demo.liveRunDiffFilePart(runId: 1, file: 0, part: 1)
    }
    await #expect(throws: CompanionRPCError.self) {
        _ = try await demo.liveRunDiffContext(runId: 1, file: 0, from: 1, count: 5)
    }

    let paused = try await demo.pauseTask(TaskPauseRequest(task: "t-1", run: 1, idempotencyKey: "k-1"))
    #expect(paused.paused == true)
    let resumed = try await demo.resumeLiveTask(TaskPauseRequest(task: "t-1", run: 1, idempotencyKey: "k-2"))
    #expect(resumed.resumed == true)
}

@MainActor
@Test("The chat shelf follows workspace and agent pushes without opening Running")
func chatShelfPushes() async throws {
    let feed = LiveShelfFeed()
    var runs: [Int] = []
    var shown = LiveShelfModel([])
    for (room, state, step, expected) in [("workspace", "working", "Read", "Read"), ("agent:12", "working", "Test", "Test"),
                                         ("agent:12", "needs-you", "Test", "Needs you"), ("agent:12", "done", "Test", "")] {
        #expect(LiveEventsPolicy.rooms(task: nil, runs: runs, chat: false).contains(room))
        let target = try #require(LiveEventsPolicy.refresh(for: .change(room: room)))
        try #require(target.refreshesFleet(inChat: true))
        let wire = """
        {"tiles":[{"runId":12,"taskId":"revision","rootId":"a","project":"Shop","state":"\(state)",
                   "plan":{"items":[{"text":"\(step)","status":"active"}]}}]}
        """
        let fleet = try JSONDecoder().decode(LiveFleetResponse.self, from: Data(wire.utf8))
        await feed.request(pushed: true) {
            runs = fleet.tiles.filter(\.isActive).map(\.runId)
            shown = LiveShelfModel(fleet.tiles.compactMap(\.shelfLane))
        }.value
        #expect((shown.projects.first?.detail ?? "") == expected)
        #expect(shown.needsYou == (state == "needs-you"))
        if state != "done" { #expect(shown.projects.first?.lanes.first?.thread == .task("a")) }
    }
    #expect(runs.isEmpty)
    let live = ThreadLive(state: "running", activity: "Check the build", steps: [
        .init(title: nil, state: "completed"), .init(title: nil, state: "in_progress")])
    let chat = DirectChatSummary(id: "b", agent: "Codex", title: "Ship", project: "Shop", live: live)
    let direct = try #require(chat.shelfLane())
    #expect(direct.progress == "1/2 steps")
    #expect(direct.runningSince == nil)
    #expect(LiveShelfModel([], fallback: [direct]).projects.first?.detail == "Check the build")
    #expect(chat.shelfLane(turboPending: true)?.waiting == true)
}

@Test("Live run diffs load every part and hidden context lines through run.diff, falling back on older Macs")
func liveRunDiffPartsAndContext() async throws {
    let h = try Harness()
    _ = try await h.connect()
    let source: any CompanionDataSource = LiveCompanionSource(client: h.client)

    func part(_ index: Int, snapshot: String) -> String {
        """
        {"version":1,"task":"t-live","run":77,"live":true,"snapshot":"\(snapshot)",
         "linesTruncated":false,"part":\(index),"parts":2,"continues":\(index == 1),
         "file":{"file":0,"path":"Large.swift","meta":[],"hunks":[{"header":"@@ -1,2 +1,2 @@",
         "lines":[{"kind":"context","text":"Line \(index)","oldLine":\(index + 1),"newLine":\(index + 1)}]}]}}
        """
    }
    var assembly = DiffFileAssembly()
    await h.mac.set("run.diff", .result(part(0, snapshot: "first")))
    assembly.add(try await source.liveRunDiffFilePart(runId: 77, file: 0, part: 0))
    #expect(!assembly.complete && assembly.nextPart == 1)
    await h.mac.set("run.diff", .result(part(1, snapshot: "changed")))
    assembly.add(try await source.liveRunDiffFilePart(runId: 77, file: 0, part: 1))
    #expect(assembly.nextPart == 1)
    await h.mac.set("run.diff", .result(part(1, snapshot: "first")))
    assembly.add(try await source.liveRunDiffFilePart(runId: 77, file: 0, part: 1))
    #expect(assembly.complete && assembly.nextPart == nil)
    #expect(assembly.body?.hunks.count == 1)
    #expect(assembly.body?.hunks[0].lines.map(\.text) == ["Line 0", "Line 1"])

    let lastPart = await h.mac.params.last
    #expect(lastPart == ["run": "77", "file": "0", "part": "1"])

    let contextJson = """
    {
      "version": 1, "task": "t-live", "run": 77, "file": 0, "from": 5, "live": true,
      "lines": [{"newLine": 5, "text": "func hidden() {}"}],
      "lineCount": 20, "problem": null
    }
    """
    await h.mac.set("run.diff", .result(contextJson))
    let context = try await source.liveRunDiffContext(runId: 77, file: 0, from: 5, count: 10)
    #expect(context.lines.map(\.line) == [5])
    #expect(context.lines.first?.text == "func hidden() {}")
    #expect(context.lineCount == 20)
    let lastContext = await h.mac.params.last
    #expect(lastContext == ["run": "77", "file": "0", "from": "5", "count": "10"])

    // Older Macs that reject `part` / `from` on `run.diff`: part 0 retries without `part`, context maps to unsupported.
    await h.mac.set("run.diff", .error(code: "invalid_params", message: "Unexpected parameter"))
    let beforeFallback = await h.mac.params.count
    await #expect(throws: CompanionRPCError.self) {
        _ = try await source.liveRunDiffFilePart(runId: 77, file: 0, part: 0)
    }
    let fallbackParams = Array((await h.mac.params).dropFirst(beforeFallback))
    try #require(fallbackParams.count == 2)
    #expect(fallbackParams[0]["part"] == "0")
    #expect(fallbackParams[1]["part"] == nil)

    do {
        _ = try await source.liveRunDiffContext(runId: 77, file: 0, from: 5, count: 10)
        Issue.record("Expected unsupported error for older Mac live context read")
    } catch let error as CompanionRPCError {
        #expect(error.code == CompanionRPCError.unsupported)
    }
}
