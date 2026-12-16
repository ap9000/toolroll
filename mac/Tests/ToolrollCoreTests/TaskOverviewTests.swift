import Foundation
import Testing
@testable import ToolrollCore

@Suite("TaskOverview decoding and client fetch")
struct TaskOverviewTests {
    private func client(_ server: StubServer) -> ToolrollClient {
        let port = StubRegistry.register(server)
        return ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
    }

    @Test("Decodes Build #31 completion overview payload with snags, prefill, and hiddenBloatCount")
    func decodesBuild31CompletionPayload() throws {
        let json = """
        {
          "ok": true,
          "version": 1,
          "taskId": "polish-mayhem-spire-s-visuals-and-game-feel",
          "title": "Polish Mayhem Spire's visuals and game feel",
          "project": "mayhem-spire",
          "state": "done",
          "runId": 31,
          "nowDoing": null,
          "checklist": {
            "done": 4,
            "total": 4,
            "items": [
              { "text": "Audit combat HUD contrast", "status": "done" },
              { "text": "Tune screen shake and hit-stop", "status": "done" },
              { "text": "Refresh card hover shadows", "status": "done" },
              { "text": "Run typecheck and unit tests", "status": "done" }
            ]
          },
          "summary": {
            "headline": "Polished combat HUD contrast, hit-stop timing, and card hover feedback across 11 source files.",
            "shippedBullets": [
              "Raised HUD typography contrast and tightened status badge spacing",
              "Added damped camera impulse and 45ms hit-stop on critical hits",
              "Updated card glow and hover lift tokens without introducing amber"
            ],
            "verificationLine": "npm run typecheck & vitest passed (42/42)",
            "sourceFilesCount": 11,
            "additions": 339,
            "deletions": 26,
            "hiddenBloatCount": 748
          },
          "snags": [
            {
              "kind": "browser",
              "title": "Browser preview & screenshots blocked in sandbox",
              "detail": "Headless Chrome could not bind a local Vite port inside the sandbox.",
              "rawRequirement": "c4-visual-playthrough"
            },
            {
              "kind": "auth",
              "title": "External CLI / API key wasn't available to the worker",
              "detail": "Gemini asset generator skipped because no API key was configured.",
              "rawRequirement": null
            }
          ],
          "nextSteps": [
            {
              "id": "review-diff",
              "label": "Review 11 changed files",
              "description": "Inspect the 11 source files changed (+339 / -26).",
              "kind": "diff",
              "primary": true,
              "prefill": null
            },
            {
              "id": "open-terminal",
              "label": "Run preview in terminal",
              "description": "Open a shell in the worktree to launch Vite locally.",
              "kind": "terminal",
              "primary": false,
              "prefill": null
            },
            {
              "id": "send-back-polish",
              "label": "Send back with follow-up",
              "description": "Ask the agent to refine remaining details.",
              "kind": "send-back",
              "primary": false,
              "prefill": "Please verify the HUD spacing at 1280x720 and attach fresh screenshots."
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(TaskOverviewResponse.self, from: Data(json.utf8))
        #expect(decoded.ok == true)
        #expect(decoded.version == 1)
        #expect(decoded.taskId == "polish-mayhem-spire-s-visuals-and-game-feel")
        #expect(decoded.project == "mayhem-spire")
        #expect(decoded.state == "done")
        #expect(decoded.runId == 31)
        #expect(decoded.nowDoing == nil)
        #expect(decoded.now == nil)

        let checklist = try #require(decoded.checklist)
        #expect(checklist.done == 4)
        #expect(checklist.total == 4)
        #expect(checklist.items.count == 4)
        #expect(checklist.items[0] == OverviewChecklistItem(text: "Audit combat HUD contrast", status: "done"))

        let summary = try #require(decoded.summary)
        #expect(summary.sourceFilesCount == 11)
        #expect(summary.additions == 339)
        #expect(summary.deletions == 26)
        #expect(summary.hiddenBloatCount == 748)
        #expect(summary.shippedBullets.count == 3)
        #expect(summary.verificationLine == "npm run typecheck & vitest passed (42/42)")

        #expect(decoded.snags.count == 2)
        #expect(decoded.snags[0].kind == "browser")
        #expect(decoded.snags[0].rawRequirement == "c4-visual-playthrough")
        #expect(decoded.snags[1].kind == "auth")
        #expect(decoded.snags[1].rawRequirement == nil)

        #expect(decoded.nextSteps.count == 3)
        #expect(decoded.nextSteps[0].id == "review-diff")
        #expect(decoded.nextSteps[0].primary == true)
        #expect(decoded.nextSteps[0].prefill == nil)
        #expect(decoded.nextSteps[2].kind == "send-back")
        #expect(decoded.nextSteps[2].prefill == "Please verify the HUD spacing at 1280x720 and attach fresh screenshots.")
    }

    @Test("Decodes live nowDoing and active checklist payload")
    func decodesLiveNowDoingPayload() throws {
        let json = """
        {
          "ok": true,
          "version": 1,
          "taskId": "t-live-9",
          "title": "Ship living overview",
          "project": "toolroll",
          "state": "running",
          "runId": 44,
          "now": {
            "state": "running", "tone": "working", "text": "Run tests · item 3 of 4 · 40 s ago",
            "reason": { "code": "phase:agent-running", "text": "Ran a command", "since": "2026-12-02T11:39:24.000Z" },
            "helpers": { "active": null }, "lastSignalAt": "2026-12-02T11:39:24.000Z"
          },
          "nowDoing": {
            "phase": "building",
            "label": "Running npm test",
            "detail": "Building",
            "agent": "codex",
            "model": "gpt-6-astra",
            "startedAt": "2026-12-02T11:38:00.000Z",
            "elapsedSec": 124,
            "filesEdited": 8,
            "activeStep": "Running npm test"
          },
          "checklist": {
            "done": 2,
            "total": 4,
            "summary": "Plan · 3 of 4 · Run tests",
            "items": [
              { "text": "Audit screens", "status": "done" },
              { "text": "Add models", "status": "done" },
              { "text": "Run tests", "status": "active" },
              { "text": "Verify build", "status": "todo" }
            ]
          },
          "summary": null,
          "snags": [],
          "nextSteps": []
        }
        """

        let decoded = try JSONDecoder().decode(TaskOverviewResponse.self, from: Data(json.utf8))
        #expect(decoded.now?.text == "Run tests · item 3 of 4 · 40 s ago")
        let nowDoing = try #require(decoded.nowDoing)
        #expect(nowDoing.phase == "building")
        #expect(nowDoing.label == "Running npm test")
        #expect(nowDoing.detail == "Building")
        #expect(nowDoing.agent == "codex")
        #expect(nowDoing.model == "gpt-6-astra")
        #expect(nowDoing.elapsedSec == 124)
        #expect(nowDoing.filesEdited == 8)
        #expect(nowDoing.activeStep == "Running npm test")

        let checklist = try #require(decoded.checklist)
        #expect(checklist.done == 2)
        #expect(checklist.total == 4)
        #expect(checklist.summary == "Plan · 3 of 4 · Run tests")
        #expect(checklist.items[2].status == "active")
        #expect(checklist.items[3].status == "todo")
    }

    @Test("ToolrollClient.fetchTaskOverview calls /engine/tasks/<id>/overview and returns nil on 404")
    func clientFetchAnd404Fallback() async throws {
        let okJson = """
        {
          "ok": true,
          "version": 1,
          "taskId": "t-31",
          "title": "Polish visuals",
          "project": "mayhem-spire",
          "state": "done",
          "runId": 31,
          "nowDoing": null,
          "checklist": null,
          "summary": {
            "headline": "Landed polish pass",
            "shippedBullets": ["Tightened HUD"],
            "verificationLine": "All checks passed",
            "sourceFilesCount": 3,
            "additions": 40,
            "deletions": 12,
            "hiddenBloatCount": 0
          },
          "snags": [],
          "nextSteps": []
        }
        """
        let server = StubServer { request, _ in
            switch request.path {
            case "/engine/tasks/t-31/overview":
                return .json(200, okJson)
            case "/engine/tasks/t-missing/overview":
                return .json(404, #"{"ok":false,"error":"Task not found."}"#)
            default:
                return .json(404, #"{"ok":false}"#)
            }
        }
        let client = client(server)

        let found = try await client.fetchTaskOverview(taskId: "t-31")
        #expect(found?.taskId == "t-31")
        #expect(found?.summary?.sourceFilesCount == 3)

        let missing = try await client.fetchTaskOverview(taskId: "t-missing")
        #expect(missing == nil)

        #expect(server.requests.map(\.path) == [
            "/engine/tasks/t-31/overview",
            "/engine/tasks/t-missing/overview",
        ])
    }
}
