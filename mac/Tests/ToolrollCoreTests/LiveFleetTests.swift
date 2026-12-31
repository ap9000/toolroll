import Foundation
import Testing
@testable import ToolrollCore

@Suite("Live fleet, subagents, live diff, and Lead attachments")
struct LiveFleetTests {
    private func client(_ server: StubServer) -> ToolrollClient {
        let port = StubRegistry.register(server)
        return ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
    }

    @Test("LiveFleetResponse decodes full peek fields")
    func decodeFullLiveFleetTile() throws {
        let raw = """
        {
          "version": 1,
          "tiles": [
            {
              "runId": 42,
              "rootId": "original", "activeStepAt": "2026-12-01T10:02:00Z",
              "taskId": "t-live-1",
              "title": "Add live worktree diff",
              "project": "toolroll",
              "role": "builder",
              "provider": "claude",
              "model": "claude-sonnet-4-6",
              "state": "working",
              "seen": false,
              "current": {"text": "Running unit tests for diff parser", "lastSignalAt": "2026-11-14T12:00:00.000Z",
                          "plan": {"items": [{"text": "Run tests", "status": "active"}]}},
              "now": "Running unit tests for diff parser",
              "subagentCount": 2,
              "changedFiles": 5,
              "insertions": 148,
              "deletions": 23,
              "startedAt": "2026-12-01T10:00:00Z",
              "why": null,
              "local": true
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(LiveFleetResponse.self, from: Data(raw.utf8))
        #expect(decoded.version == 1)
        #expect(decoded.tiles.count == 1)
        let tile = try #require(decoded.tiles.first)
        #expect(tile.rootId == "original")
        #expect(tile.activeStepAt == "2026-12-01T10:02:00Z")
        #expect(tile.runId == 42)
        #expect(tile.seen == false)
        #expect(tile.current?.lastSignalAt == "2026-11-14T12:00:00.000Z")
        #expect(tile.plan?.items.first?.status == "active")
        #expect(tile.taskId == "t-live-1")
        #expect(tile.title == "Add live worktree diff")
        #expect(tile.project == "toolroll")
        #expect(tile.role == "builder")
        #expect(tile.provider == "claude")
        #expect(tile.model == "claude-sonnet-4-6")
        #expect(tile.state == "working")
        #expect(tile.now == "Running unit tests for diff parser")
        #expect(tile.subagentCount == 2)
        #expect(tile.changedFiles == 5)
        #expect(tile.insertions == 148)
        #expect(tile.deletions == 23)
        #expect(tile.startedAt == "2026-12-01T10:00:00Z")
        #expect(tile.why == nil)
        #expect(tile.statusLabel == nil)
        #expect(tile.activityText == tile.now)
        #expect(tile.isWorking)
        #expect(tile.isActive)
    }

    @Test("LiveFleetResponse decodes minimal legacy tile without optional peek fields")
    func decodeMinimalLegacyLiveFleetTile() throws {
        let raw = """
        {
          "tiles": [
            {
              "id": 9,
              "taskId": "t-legacy",
              "title": "Legacy agent",
              "agent": "codex",
              "state": "needs-you",
              "stuckWhy": "quiet"
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(LiveFleetResponse.self, from: Data(raw.utf8))
        #expect(decoded.version == 1)
        let tile = try #require(decoded.tiles.first)
        #expect(tile.seen == nil)
        #expect(tile.runId == 9)
        #expect(tile.taskId == "t-legacy")
        #expect(tile.provider == "codex")
        #expect(tile.role == "builder")
        #expect(tile.model == nil)
        #expect(tile.now == nil)
        #expect(tile.subagentCount == nil)
        #expect(tile.changedFiles == nil)
        #expect(tile.why == "quiet")
        #expect(tile.statusLabel == "Quiet")
        for state in ["working", "needs-you", "failed", "stopped", "paused", "done"] {
            let legacy = LiveFleetTile(taskId: "t", title: "Test", state: state, now: "Working…")
            #expect(legacy.activityText == nil)
            #expect(legacy.statusLabel != nil && legacy.statusLabel != "Working")
        }
        #expect(!tile.isNeedsYou)
        let quiet = LiveFleetTile(taskId: "t", title: "Test", state: "needs-you", now: "Quiet · 6 min ago", why: "quiet")
        #expect(quiet.statusLabel == nil)
        #expect(!quiet.isNeedsYou)
        #expect(LiveFleetTile(taskId: "t", title: "Test", state: "needs-you", why: "question").isNeedsYou)
    }

    @Test("Task pages keep opaque places, live words and Work providers")
    func taskChatReads() async throws {
        let server = StubServer { request, _ in
            switch request.path {
            case "/work/rows" where request.header("x-toolroll-agents") == "1":
                .json(200, #"{"version":1,"rows":[{"id":"cap","provider":"claude"}]}"#)
            case "/t/cap/conversation" where request.query == "before=a%2Bb%26c":
                .json(200, #"{"version":1,"task":"cap","root":"cap","items":[],"live":{"run":7,"cursor":"tail"}}"#)
            case "/agents/live/run/7" where request.query == "file=main&cursor=tail":
                .json(200, #"{"live":true,"window":{"ok":true,"records":[{"k":"say","t":["Tested."]}],"cursor":"next"}}"#)
            default: .refused(404, "Unknown read")
            }
        }
        let engine = client(server)
        let rows = try await engine.fetchWorkRows()
        #expect(rows.rows.first?.provider == "claude")
        let page = try await engine.fetchTaskConversation(taskId: "cap", before: "a+b&c")
        let live = try #require(page.live)
        let tail = try await engine.fetchTaskTail(run: live.run, cursor: try #require(live.cursor))
        #expect(tail.window.records?.first?.text == ["Tested."])
    }

    @Test("fetchLiveRunWindow constructs file=sub and encoded cursor query parameters")
    func liveRunWindowSubAndCursorQuery() async throws {
        let path = ToolrollClient.liveRunWindowPath(runId: 77, file: "sub", cursor: "cur+1/2=abc")
        #expect(path == "/agents/live/run/77?file=sub&cursor=cur%2B1%2F2%3Dabc")

        let payload = """
        {
          "version": 1,
          "live": true,
          "window": {
            "ok": true,
            "cursor": "next-9",
            "restarted": false,
            "records": [
              {"k":"child","s":1,"desc":"Inspect auth tests","at":"2026-12-01T10:00:00Z"},
              {"k":"step","s":1,"id":"st-1","kind":"read","target":"src/auth.test.ts"},
              {"k":"done","s":1,"id":"st-1","ok":true,"out":["All passed"]},
              {"k":"child","s":2,"via":1,"desc":"Nested helper","at":"2026-12-01T10:01:00Z"},
              {"k":"step","s":2,"id":"st-2","kind":"plan","once":true}
            ]
          }
        }
        """
        let server = StubServer { _, _ in .json(200, payload) }
        let c = client(server)
        let res = try await c.fetchLiveRunWindow(runId: 77, file: "sub", cursor: "cur+1/2=abc")
        #expect(res.live == true)
        #expect(res.cursor == "next-9")
        #expect(res.restarted == false)
        #expect(res.records.count == 5)

        let req = try #require(server.requests.first)
        #expect(req.path == "/agents/live/run/77")
        let comps = URLComponents(string: "http://stub?\(req.query ?? "")")
        let items = Dictionary(uniqueKeysWithValues: (comps?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        #expect(items["file"] == "sub")
        #expect(items["cursor"] == "cur+1/2=abc")

        let groups = LiveSubagentGroup.build(from: res.records, isLive: true).helpers
        #expect(groups.count == 2)
        #expect(groups[0].title == "Inspect auth tests")
        #expect(groups[0].via == nil)
        #expect(groups[0].latestLine == "read: src/auth.test.ts")
        #expect(groups[1].title == "Nested helper")
        #expect(groups[1].via == 1)
        let row = try #require(groups[1].rows.first)
        #expect(row.status == nil)
        #expect(row.id == res.records.last?.id)
    }

    @Test("DiffResponse decodes live worktree flag and fetchLiveRunDiff hits live endpoint")
    func decodeLiveDiffAndFetch() async throws {
        let raw = """
        {
          "version": 1,
          "task": "t-live-1",
          "run": 12,
          "live": true,
          "totals": {"files": 1, "insertions": 14, "deletions": 2},
          "files": [{"path": "mac/Sources/ToolrollApp/LiveFleetView.swift", "insertions": 14, "deletions": 2, "status": "modified", "file": 0}]
        }
        """
        let decoded = try JSONDecoder().decode(DiffResponse.self, from: Data(raw.utf8))
        #expect(decoded.live == true)
        #expect(decoded.run == 12)
        #expect(decoded.files.count == 1)
        #expect(decoded.totals?.added == 14)

        let server = StubServer { _, _ in .json(200, raw) }
        let c = client(server)
        let liveDiff = try await c.fetchLiveRunDiff(runId: 12)
        #expect(liveDiff.live == true)
        #expect(server.requests.first?.path == "/agents/live/run/12/diff")
    }

    @Test("LeadAttachmentUploadResponse decodes and uploadLeadAttachment posts JSON")
    func decodeAndUploadLeadAttachment() async throws {
        let raw = """
        {
          "ok": true,
          "attachment": {
            "id": "att_abc123",
            "filename": "spec.pdf",
            "mime": "application/pdf",
            "bytes": 4096
          }
        }
        """
        let decoded = try JSONDecoder().decode(LeadAttachmentUploadResponse.self, from: Data(raw.utf8))
        #expect(decoded.ok == true)
        #expect(decoded.attachment?.id == "att_abc123")
        #expect(decoded.attachment?.filename == "spec.pdf")
        #expect(decoded.attachment?.mime == "application/pdf")
        #expect(decoded.attachment?.bytes == 4096)

        let server = StubServer { request, _ in
            if request.path == "/chat/attachments" {
                return .json(200, raw)
            }
            return .done("Sent to Lead.")
        }
        let c = client(server)
        let uploaded = try await c.uploadLeadAttachment(
            filename: "spec.pdf",
            mime: "application/pdf",
            data: Data("hello-pdf".utf8)
        )
        #expect(uploaded.attachment?.id == "att_abc123")
        let uploadReq = try #require(server.requests.first)
        #expect(uploadReq.method == "POST")
        #expect(uploadReq.path == "/chat/attachments")
        #expect(uploadReq.header("Content-Type") == "application/json")
        let jsonBody = try JSONSerialization.jsonObject(with: Data(uploadReq.body.utf8)) as? [String: Any]
        #expect(jsonBody?["filename"] as? String == "spec.pdf")
        #expect(jsonBody?["mime"] as? String == "application/pdf")
        #expect(jsonBody?["dataBase64"] as? String == Data("hello-pdf".utf8).base64EncodedString())

        _ = try await c.sendLeadMessage(message: "Review this PDF", attachmentIds: ["att_abc123"])
        let chatReq = try #require(server.requests.last)
        #expect(chatReq.path == "/chat")
        #expect(chatReq.form["attachmentIds"] == "[\"att_abc123\"]")
    }

    @Test("pauseTask and resumeTask post to /t/<id>/pause with expected fields")
    func pauseAndResumeRequests() async throws {
        let server = StubServer { _, _ in .done("Updated.") }
        let c = client(server)
        _ = try await c.pauseTask(taskId: "t-9", runId: 55, note: "Check migrations first")
        _ = try await c.resumeTask(taskId: "t-9", runId: 55)
        #expect(server.requests.count == 2)
        #expect(server.requests[0].path == "/t/t-9/pause")
        #expect(server.requests[0].form["run"] == "55")
        #expect(server.requests[0].form["note"] == "Check migrations first")
        #expect(server.requests[1].path == "/t/t-9/pause")
        #expect(server.requests[1].form["run"] == "55")
        #expect(server.requests[1].form["mode"] == "resume")
    }
}
