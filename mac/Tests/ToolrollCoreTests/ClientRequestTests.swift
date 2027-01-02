import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCore

private let filingKey = String(repeating: "a", count: 32)
private let remoteFilingReply = #"{"exitCode":0,"stdout":"{\"envelopeVersion\":1,\"ok\":true,\"command\":\"task add\",\"task\":{\"id\":\"tax\",\"title\":\"Fix remote filing\",\"state\":\"queued\",\"createdAt\":\"now\",\"updatedAt\":\"now\",\"priority\":0},\"repo\":\"/repo\"}\n","stderr":""}"#

@Suite("ToolrollClient task acts")
struct ClientRequestTests {
    @Test("Role menus request model names while retaining the price for Settings")
    func modelNames() async throws {
        let server = StubServer { _, _ in
            .json(200, #"""
            {"roles":[{"key":"build","label":"Build","choices":[{"provider":"codex","label":"Codex","models":[
              {"value":"astra","label":"Astra · Pro · $2","name":"Astra · Pro"},{"value":"old","label":"Old · Pro"}]}]}]}
            """#)
        }
        let (local, _) = client(server)
        let read = try await local.fetchModels()
        #expect(read.runtimes == nil)
        let inventory = #"{"runtimes":[{"tool":"codex","installed":"1.0.0","latest":"2.0.0","behind":true,"updateCommand":["npm","install","-g","@openai/codex@2.0.0"]},{"tool":"claude","status":"stale","instructions":"Check versions again."}]}"#
        let direct = try JSONDecoder().decode(ToolrollCore.ModelsReadResponse.self, from: Data(inventory.utf8))
        let screen = #"<script type="application/json" id="standing-orders-workspace-data">{"view":{"kind":"settings-models","view":\#(inventory)}}</script>"#
        let saved = try ToolrollClient.runtimeInventory(screen)
        #expect(saved == direct.runtimes)
        #expect(saved.first?.guidance == "npm install -g @openai/codex@2.0.0")
        #expect(saved.last?.needsAttention == true && saved.last?.outdated == false)
        #expect(throws: ToolrollClientError.self) { try ToolrollClient.runtimeInventory(screen.replacingOccurrences(of: "settings-models", with: "run")) }
        let request = try #require(server.requests.first)
        #expect(request.path == "/engine/models" && request.query == "reviewSuggestion=1&names=1")
        let models = try #require(read.roles.first?.choices.first?.models)
        #expect(models.map { $0.title(showPrices: false) } == ["Astra · Pro", "Old · Pro"])
        #expect(models.first?.title(showPrices: true) == "Astra · Pro · $2")
        let legacy = ModelOption(value: "codex|other", label: "Old · Pro · free / $2 per 1M tokens · New")
        #expect(legacy.title(showPrices: false) == "Old · Pro")
        #expect(legacy.title(showPrices: true) == legacy.label)
        let group = ModelChoice(provider: "codex", label: "Codex", models: models + [legacy])
        #expect(group.titles(showPrices: false) == ["Astra · Pro", "Old · Pro (old)", "Old · Pro (other)"])
        #expect(group.titles(showPrices: true).last == legacy.label + " (other)")
        let chat = DirectChatModelOption(provider: AgentChatProvider(rawValue: "openrouter"), id: "old", label: "Old · Pro · $2 / $3 per million")
        #expect(chat.menuTitle == "Old · Pro")
    }

    @Test("Creating a Lead returns its identity without granting chat or submitting a starter")
    func domainLead() async throws {
        let server = StubServer { request, _ in
            guard request.method == "POST", request.path == "/api/team", request.header("x-csrf-token") == "csrf-1",
                  let body = try? JSONSerialization.jsonObject(with: Data(request.body.utf8)) as? [String: Any],
                  let args = body["args"] as? [String: Any] else { return .json(403, "{}") }
            if body["operation"] as? String == "pin", args["leadId"] as? String == "created", args["pinned"] as? Bool == true {
                return .json(200, #"{"ok":true,"result":{"pins":[{"leadId":"created","name":"Support"}]}}"#)
            }
            guard body["operation"] as? String == "create-lead", args["projects"] as? [String] == ["/a/shop"],
                  args["preset"] as? String == "Support", args["domain_summary"] as? String == "Orders",
                  args["instructions"] as? String == "Check returns", args["firstRunPrompt"] == nil
            else { return .json(409, "{}") }
            return .json(200, #"{"ok":true,"result":{"leadId":"created"}}"#)
        }
        let (local, port) = client(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let id = try await local.createTeamLead(name: "Support", projects: ["/a/shop"], preset: "Support",
                                                focus: "Orders", instructions: "Check returns")
        #expect(id == "created")
        #expect(server.requests.count == 1)
        let pins = try await local.setLeadPin(id, pinned: true)
        #expect(pins.map(\.id) == [id])
    }

    @Test("Standing directions distinguish projects with the same name")
    func directionScopes() async throws {
        let server = StubServer { _, _ in
            .json(200, #"{"scopes":["/a/shop","/b/shop"],"directions":[]}"#)
        }
        let (local, _) = client(server)
        let settings = try await local.directionSettings()
        #expect(server.requests.first?.query == "options=1")
        #expect(settings.scopes == ["/a/shop", "/b/shop"])
    }

    @Test("Fast uses the signed-in local session and exact preview")
    func fastApprovals() async throws {
        let server = StubServer { _, _ in
            .json(200, #"{"fast":{"on":false,"projects":["Shop"],"phones":1,"digest":"preview"}}"#)
        }
        let (local, _) = client(server)
        let reply = try await local.fastApprovals()
        let preview = try #require(reply.fast)
        _ = try await local.changeFast(preview, password: "test-only")
        let requests = server.requests
        try #require(requests.count == 2)
        #expect(requests[0].path == "/settings/approval" && requests[0].query == "fast=1")
        expectFormAct(requests[1], path: "/settings/fast-approvals", fields: [
            ("on", "1"), ("digest", "preview"), ("password", "test-only"), ("quiet", "1")
        ])
    }

    @Test("A said workflow step is asked, read and refused in the engine's own words")
    func sayAWorkflowStep() async throws {
        let server = StubServer { _, index in
            switch index {
            case 0: .json(200, #"{"id":"abc","state":"working"}"#)
            case 1: .json(200, #"{"id":"abc","state":"question","said":"Which channel?","options":["shop"]}"#)
            default: .json(409, #"{"path":"revision","said":"Someone else saved this workflow."}"#)
            }
        }
        let (local, _) = client(server)
        let edit = try WorkflowEdit.example("returns")
        let ask = WorkflowAsk(workflow: .init(edit, draft: edit.draft), said: "Tell the team", spot: edit.spots(in: edit.draft)[0])
        #expect(try await local.workflowSay(ask).answer == .working)
        #expect(try await local.workflowSay(WorkflowAskRead(id: "abc")).answer == .question("Which channel?", options: ["shop"]))
        let issue = await #expect(throws: WorkflowEditError.self) { _ = try await local.workflowSay(WorkflowAskRead(id: "abc", stop: true)) }
        #expect(issue?.path == "revision" && issue?.said == "Someone else saved this workflow.")
        let requests = server.requests
        try #require(requests.count == 3)
        for request in requests {
            #expect(request.method == "POST" && request.path == "/engine/workflows")
            #expect(request.form["act"] == "say")
        }
        let sent = try JSONDecoder().decode(WorkflowValue.self, from: Data((requests[0].form["workflow"] ?? "").utf8))
        #expect(sent["said"] == .string("Tell the team") && sent["after"] == .null && sent["workflow.id"] == .string("returns"))
        #expect(requests[2].form["workflow"]?.contains(#""stop":true"#) == true)
    }

    @Test("An approval names the visit it was shown")
    func decideNamesItsVisit() async throws {
        let server = StubServer { _, _ in .json(200, #"{"ok":true,"said":"Approved."}"#) }
        let (local, _) = client(server)
        _ = try await local.decideFlowCard(flowId: 3, cardId: 6, entry: 4, decision: .approve, note: "\u{FEFF} Keep the draft ", draft: nil)
        let sent = try #require(server.requests.last)
        #expect(sent.path == "/flows/3/cards/6/decide" && sent.form["decision"] == "approve" && sent.form["entry"] == "4")
        #expect(sent.form["note"] == "Keep the draft")
        _ = try await local.chooseFlowCard(flowId: 3, cardId: 6, entry: 4, option: nil, reply: " \u{FEFF} Revise it ")
        #expect(server.requests.last?.form["note"] == "Revise it")
    }

    @Test("Remote appearance reads and saves through the bound console")
    func remoteAppearance() async throws {
        let server = StubServer { _, _ in
            .json(200, #"{"theme":"fern-print","scheme":"dark","interface":"classic","accent":"system","saved":true}"#)
        }
        let port = StubRegistry.register(server)
        let profile = ConnectionProfile(name: "r", origin: "http://127.0.0.1:\(port)", account: "alice",
                                        token: "tok", workspaceId: "w", recoveryGeneration: "g")
        let client = ToolrollClient(profile: profile, session: StubURLProtocol.session())
        let look = try await client.appearance(nil, migrate: false)
        let saved = try await client.appearance(look, migrate: false)
        #expect(saved == look)
        let requests = server.requests
        try #require(requests.count == 2)
        #expect(requests[0].path == "/settings/general" && requests[0].query == "appearance=1")
        #expect(requests[1].method == "POST" && requests[1].path == "/settings/appearance")
        #expect(requests[1].form["theme"] == "fern-print" && requests[1].form["csrf"] == nil)
        for request in requests {
            #expect(request.header("x-toolroll-workspace") == "w")
            #expect(request.header("x-toolroll-recovery") == "g")
            #expect(request.header("Cookie") == nil)
        }
    }

    @Test("Remote steering sends a named note and accepts only a successful CLI exit")
    func remoteSteering() async throws {
        let server = StubServer { _, index in
            switch index {
            case 0: return .json(200, #"{"exitCode":3,"stderr":"","stdout":"Task finished"}"#)
            case 1: return .json(200, #"{"ok":true,"exit":0}"#)
            default: return .json(200, #"{"exitCode":0,"stderr":"","stdout":"Noted."}"#)
            }
        }
        let port = StubRegistry.register(server)
        let profile = ConnectionProfile(name: "r", origin: "http://127.0.0.1:\(port)", account: "alice", token: "tok", label: "Remote")
        let client = ToolrollClient(profile: profile, session: StubURLProtocol.session())
        for _ in 0..<2 {
            await #expect(throws: ToolrollClientError.self) {
                _ = try await client.steerTask(taskId: "tax", note: "Keep cents", key: "draft-123")
            }
        }
        let request = try #require(server.requests.first)
        let payload = try #require(JSONSerialization.jsonObject(with: Data(request.body.utf8)) as? [String: Any])
        #expect(payload["files"] as? [String: String] == [:])
        #expect(payload["argv"] as? [String] == ["task", "steer", "tax", "--note", "Keep cents", "--key", "draft-123"])
        let result = try await client.steerTask(taskId: "tax", note: "Keep cents", key: "draft-123")
        #expect(result == "Noted.")
    }

    @Test("Remote filing sends the goal and explicit planning choice", arguments: [true, false])
    func remoteFilingPreservesGoalAndPlanning(planFirst: Bool) async throws {
        let server = StubServer { _, _ in .json(200, remoteFilingReply) }
        let port = StubRegistry.register(server)
        let profile = ConnectionProfile(name: "r", origin: "http://127.0.0.1:\(port)", account: "alice", token: "tok", label: "Remote")
        let client = ToolrollClient(profile: profile, session: StubURLProtocol.session())
        let goal = "Preserve the user's goal.\nKeep the planning choice too."
        let reply = try await client.fileTask(title: "Fix remote filing", project: "/repo", body: goal, planFirst: planFirst, key: filingKey)
        #expect(reply.message == "Task filed." && reply.taskId == "tax")
        #expect(server.requests.count == 1)
        let request = try #require(server.requests.first)
        #expect(request.method == "POST")
        #expect(request.path == "/api/cli")
        let payload = try #require(JSONSerialization.jsonObject(with: Data(request.body.utf8)) as? [String: Any])
        #expect(payload["files"] as? [String: String] == [:])
        #expect(payload["argv"] as? [String] == ["task", "add", "Fix remote filing", "--repo", "/repo", "--goal", goal, planFirst ? "--plan" : "--just-code", "--key", filingKey, "--json"])
    }

    @Test("Remote title-only filing still sends the explicit planning choice", arguments: [true, false])
    func remoteTitleOnlyFiling(planFirst: Bool) async throws {
        let server = StubServer { _, _ in .json(200, remoteFilingReply) }
        let port = StubRegistry.register(server)
        let profile = ConnectionProfile(name: "r", origin: "http://127.0.0.1:\(port)", account: "alice", token: "tok", label: "Remote")
        let client = ToolrollClient(profile: profile, session: StubURLProtocol.session())
        _ = try await client.fileTask(title: "Fix remote filing", project: nil, body: "", planFirst: planFirst, key: filingKey)
        let request = try #require(server.requests.first)
        let payload = try #require(JSONSerialization.jsonObject(with: Data(request.body.utf8)) as? [String: Any])
        #expect(payload["files"] as? [String: String] == [:])
        #expect(payload["argv"] as? [String] == ["task", "add", "Fix remote filing", planFirst ? "--plan" : "--just-code", "--key", filingKey, "--json"])
    }

    @Test("A lost acknowledgement retries the same task or first Lead message", arguments: ["task", "lead"])
    func retryAfterDisconnect(kind: String) async throws {
        let server = StubServer { _, index in
            index == 0 ? .json(502, "{}") : .done("Saved.")
        }
        let (client, _) = client(server)
        var draft = ComposerDraft(text: "Check the receipt")
        for session in [0, 24] {
            let attempt = draft.begin(destination: [kind, "/shop"], leadSession: kind == "lead" ? session : nil)
            let sent = try #require(attempt)
            do {
                if kind == "lead" {
                    _ = try await client.sendLeadMessage(message: sent.text, project: "/shop", session: sent.leadSession, requestId: sent.key)
                } else {
                    _ = try await client.fileTask(title: sent.text, project: "/shop", body: "", planFirst: true, key: sent.key)
                }
                draft.finish(sent, .sent)
            } catch {
                draft.finish(sent, .failed(error.localizedDescription))
            }
            #expect(draft.delivered == (session == 24))
        }
        let first = try #require(server.requests.first?.form)
        let key = try #require(first[kind == "lead" ? "request" : "filing-key"])
        #expect(key.count == 32)
        if kind == "lead" { #expect(first["request-session"] == "0") }
        #expect(server.requests.count == 2 && server.requests.last?.form == first)
    }

    @Test("An unconfirmed remote filing leaves the same request key for the retry")
    func remoteCanvasRetry() async throws {
        let server = StubServer { _, index in
            if index == 0 {
                return .json(200, #"{"exitCode":0,"stderr":"","stdout":"{\"ok\":true,\"command\":\"task add\"}"}"#)
            }
            return .json(200, #"{"exitCode":0,"stderr":"","stdout":"{\"ok\":true,\"command\":\"task add\",\"task\":{\"id\":\"t-44\"}}"}"#)
        }
        let port = StubRegistry.register(server)
        let profile = ConnectionProfile(name: "r", origin: "http://127.0.0.1:\(port)", account: "alice", token: "tok", label: "Remote")
        let remote = ToolrollClient(profile: profile, session: StubURLProtocol.session())
        func submit() async throws -> String? {
            try await remote.fileTask(title: "Adjust spacing", project: "/repo", body: "Change the gap", planFirst: true, canvasKey: "canvas-123").taskId
        }
        await #expect(throws: ToolrollClientError.self) { try await submit() }
        let id = try await submit()
        #expect(id == "t-44")
        for request in server.requests {
            let payload = try #require(JSONSerialization.jsonObject(with: Data(request.body.utf8)) as? [String: Any])
            #expect(payload["files"] as? [String: String] == [:])
            #expect((payload["argv"] as? [String])?.suffix(3) == ["--key", "canvas-123", "--json"])
        }
    }

    @Test("Canvas retries keep the pin identity and require the returned task ID")
    func canvasRetry() async throws {
        let server = StubServer { _, index in
            if index == 0 { return .done("No task ID") }
            return StubReply(status: 303, body: Data(), headers: ["Location": "/t/canvas-123"])
        }
        let (local, _) = client(server)
        let first = try await local.fileTask(title: "Adjust spacing", project: "/repo", body: "Change the gap", planFirst: true, canvasKey: "canvas-123")
        #expect(first.taskId == nil)
        let retry = try await local.fileTask(title: "Adjust spacing", project: "/repo", body: "Change the gap", planFirst: true, canvasKey: "canvas-123")
        #expect(retry.taskId == "canvas-123")
        #expect(server.requests.map { $0.form["id"] } == ["canvas-123", "canvas-123"])
        #expect(server.requests.first?.form == server.requests.last?.form)
        #expect(server.requests.allSatisfy { $0.formPairs.filter { $0.0 == "acceptance" }.count == 1 })
        #expect(server.requests.allSatisfy { $0.form["acceptance"]?.contains("manual-review") == true })
    }

    @Test("Local filing files the task and keeps Just code or Plan first", arguments: [true, false])
    func localFilingKeepsPlanningChoice(planFirst: Bool) async throws {
        let server = StubServer { _, _ in .done("Filed.") }
        let (client, _) = client(server)
        let reply = try await client.fileTask(title: "Fix local filing", project: "/repo", body: "Keep the choice.", planFirst: planFirst, key: filingKey)
        #expect(reply.message == "Filed.")
        #expect(server.requests.count == 1)
        let planning: [(String, String)] = planFirst ? [("plan-first", "1")] : []
        expectFormAct(server.requests[0], path: "/tasks/add", fields:
            [("title", "Fix local filing"), ("planning-policy", "choice"), ("plain", "1"), ("filing-key", filingKey)] + planning
            + [("repo", "/repo"), ("goal", "Keep the choice."), ("acceptance", "What the description asks for is done. | manual-review")])
    }

    @Test("Local title-only filing still sends the planning choice", arguments: [true, false])
    func localTitleOnlyFiling(planFirst: Bool) async throws {
        let server = StubServer { _, _ in .done("Filed.") }
        let (client, _) = client(server)
        _ = try await client.fileTask(title: "Fix local filing", project: nil, body: "", planFirst: planFirst, key: filingKey)
        #expect(server.requests.count == 1)
        let planning: [(String, String)] = planFirst ? [("plan-first", "1")] : []
        expectFormAct(server.requests[0], path: "/tasks/add", fields:
            [("title", "Fix local filing"), ("planning-policy", "choice"), ("plain", "1"), ("filing-key", filingKey)] + planning)
    }

    @Test("A task the Lead takes on lands on its chat and counts as sent; the same page without a project doesn't")
    func filingToTheLead() async throws {
        let server = StubServer { _, index in
            StubReply(status: 303, body: Data(), headers: ["Location": index == 0 ? "/chat?project=%2Frepo" : index == 1 ? "/chat" : "/login?project=%2Frepo"])
        }
        let (client, _) = client(server)
        let reply = try await client.fileTask(title: "Split the export", project: "/repo", body: "", planFirst: false, key: filingKey,
                                              setup: JobSetup(planning: "dynamic", communication: "crew"))
        #expect(reply.leadProject == "/repo" && reply.taskId == nil && reply.flowHref == nil && reply.message == "Sent to the Lead.")
        for _ in 0..<2 {
            await #expect(throws: ToolrollClientError.self) {
                _ = try await client.fileTask(title: "Split the export", project: "/repo", body: "", planFirst: false, key: filingKey)
            }
        }
    }

    @Test("Starting a workflow lands on its run, so no task is named")
    func presetFiling() async throws {
        let server = StubServer { _, _ in StubReply(status: 303, body: Data(), headers: ["Location": "/flows/12?card=48"]) }
        let (client, _) = client(server)
        let reply = try await client.fileTask(title: "Reply while offline", project: "/repo", body: "", planFirst: false, key: filingKey, preset: "new-feature")
        #expect(reply.taskId == nil)
        #expect(server.requests.first?.form["preset"] == "new-feature")
        #expect(server.requests.first?.form["plan-first"] == nil)
    }

    private func client(_ server: StubServer) -> (ToolrollClient, Int) {
        let port = StubRegistry.register(server)
        return (ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session()), port)
    }

    private func expectFormAct(_ request: RecordedRequest, path: String, fields: [(String, String)]) {
        #expect(request.method == "POST")
        #expect(request.path == path)
        #expect(request.formPairs.map(\.0) == ["csrf"] + fields.map(\.0))
        #expect(request.formPairs.map(\.1) == ["csrf-1"] + fields.map(\.1))
        #expect(request.header("Content-Type") == "application/x-www-form-urlencoded")
        #expect(request.header("x-toolroll-key") == "key-1")
        #expect(request.header("x-toolroll-act") == "in-place")
        #expect(request.header("x-toolroll-client") == "terminal")
        #expect(request.header("x-csrf-token") == "csrf-1")
        #expect(request.header("Cookie") == "tr_s=old")
        #expect(request.header("Accept") == "application/json")
    }

    @Test("Cancel posts the shown state and newest run to /t/<id>/cancel")
    func cancelSendsStateAndRun() async throws {
        let server = StubServer { _, _ in .done("Task cancelled.") }
        let (client, _) = client(server)
        let reply = try await client.cancelTask(taskId: "t-7", state: "queued", runId: 3)
        #expect(reply == "Task cancelled.")
        #expect(server.requests.count == 1)
        expectFormAct(server.requests[0], path: "/t/t-7/cancel", fields: [("state", "queued"), ("run", "3")])
    }

    @Test("Cancel of a task with no run names it \"none\"")
    func cancelWithoutRunSaysNone() async throws {
        let server = StubServer { _, _ in .done("Task cancelled.") }
        let (client, _) = client(server)
        _ = try await client.cancelTask(taskId: "t-7", state: "failed", runId: nil)
        expectFormAct(server.requests[0], path: "/t/t-7/cancel", fields: [("state", "failed"), ("run", "none")])
    }

    @Test("Cancel names exactly what the steps read showed: its state and latestRun (or none)")
    func cancelUsesStepsRead() async throws {
        let withRun = """
        {"version":1,"task":{"id":"t-7.2","root":"t-7","title":"Fix","state":"queued","project":null},"chain":"plan-first",
         "headline":"Queued","liveRun":null,"latestRun":5,"models":null,"cards":[{"key":"build","label":"Build","state":"stuck","mark":"stuck","sentence":"x","runs":[2]}]}
        """
        let noRun = """
        {"version":1,"task":{"id":"t-8","root":"t-8","title":"New","state":"queued","project":null},"chain":"just-code",
         "headline":"Queued","liveRun":null,"latestRun":null,"models":null,"cards":[]}
        """
        let server = StubServer { request, _ in
            switch request.path {
            case "/t/t-7/steps": return .json(200, withRun)
            case "/t/t-8/steps": return .json(200, noRun)
            default: return .done("Task cancelled.")
            }
        }
        let (client, _) = client(server)
        for root in ["t-7", "t-8"] {
            let steps = try await client.fetchSteps(taskId: root)
            #expect(server.requests.last?.header("x-toolroll-features") == "task.recovery.v1,task.finish.v1")
            _ = try await client.cancelTask(taskId: steps.task.id, state: try #require(steps.task.state), runId: steps.shownRunForCancel)
        }
        let acts = server.requests.filter { $0.method == "POST" }
        #expect(acts.count == 2)
        expectFormAct(acts[0], path: "/t/t-7.2/cancel", fields: [("state", "queued"), ("run", "5")])
        expectFormAct(acts[1], path: "/t/t-8/cancel", fields: [("state", "queued"), ("run", "none")])
    }

    @Test("A remote workspace never sends a cancel, archive or restore")
    func remoteRefusesWithoutSending() async throws {
        let server = StubServer { _, _ in .done("no") }
        let port = StubRegistry.register(server)
        let profile = ConnectionProfile(name: "r", origin: "http://127.0.0.1:\(port)", account: "alice", token: "tok", label: "Remote")
        let client = ToolrollClient(profile: profile, session: StubURLProtocol.session())
        await #expect(throws: ToolrollClientError.self) { try await client.cancelTask(taskId: "t-7", state: "queued", runId: 1) }
        await #expect(throws: ToolrollClientError.self) { try await client.archiveTask(taskId: "t-7", reason: "x") }
        await #expect(throws: ToolrollClientError.self) { try await client.restoreTask(taskId: "t-7") }
        #expect(server.requests.isEmpty)
    }

    @Test("Archive posts reason and return to /t/<id>/archive; restore posts return to /t/<id>/restore")
    func archiveAndRestoreShape() async throws {
        let server = StubServer { request, _ in .done(request.path.hasSuffix("/archive") ? "Archived." : "Restored.") }
        let (client, _) = client(server)
        #expect(try await client.archiveTask(taskId: "t-7", reason: "Archived from the Mac app") == "Archived.")
        #expect(try await client.restoreTask(taskId: "t-7") == "Restored.")
        expectFormAct(server.requests[0], path: "/t/t-7/archive", fields: [("reason", "Archived from the Mac app"), ("return", "/")])
        expectFormAct(server.requests[1], path: "/t/t-7/restore", fields: [("return", "/")])
    }

    @Test("Archive refused while work goes on surfaces the server's words (the app retries on that phrase only)")
    func archiveRefusalWords() async throws {
        let words = "Not archived: t-7 still has work going on. Stop it first."
        let server = StubServer { _, _ in .refused(409, words) }
        let (client, _) = client(server)
        do {
            _ = try await client.archiveTask(taskId: "t-7", reason: "x")
            Issue.record("archive should have been refused")
        } catch {
            #expect(error as? ToolrollClientError == .refused(words))
            #expect(error.localizedDescription.contains("still has work going on"))
        }
        #expect(server.requests.count == 1)
    }

    @Test("Bulk Undo (restoreAll): one restore per archived task, each to its own id")
    func restoreAllSendsOnePerTask() async throws {
        let server = StubServer { _, _ in .done("Restored.") }
        let (client, _) = client(server)
        let ids = ["t-1", "t-2", "t-3"]
        for id in ids { _ = try await client.restoreTask(taskId: id) }
        #expect(server.requests.map(\.path) == ids.map { "/t/\($0)/restore" })
        for request in server.requests { #expect(request.form["return"] == "/") }
    }

    @Test("Choosing a recovery builder binds the task and the offer shown")
    func recoveryBuilder() async throws {
        let server = StubServer { _, _ in .done("Builder selected.") }
        let (client, _) = client(server)
        var edit = TaskRecovery(StepRecovery(kind: "route", task: "t-7", summary: "Choose a builder", source: "plan", digest: "offer"))
        edit.selection = "claude|sonnet"
        _ = try await client.recoverTask(edit)
        expectFormAct(server.requests[0], path: "/t/t-7/route",
                      fields: [("shown", "offer"), ("phase", "build"), ("agent", "claude|sonnet"), ("sawDigest", "plan")])
    }

    @Test("Route posts phase, agent=provider|model, the digest shown and when to /t/<id>/route")
    func routeShape() async throws {
        let server = StubServer { _, _ in .done("Models changed for this task.") }
        let (client, _) = client(server)
        _ = try await client.routeTask(taskId: "t-7.2", phase: "build", agent: "codex|gpt-6-sol", sawDigest: "d1", when: "next-run")
        expectFormAct(server.requests[0], path: "/t/t-7.2/route",
                      fields: [("phase", "build"), ("agent", "codex|gpt-6-sol"), ("sawDigest", "d1"), ("when", "next-run")])
        #expect(server.requests[0].body.contains("agent=codex%7Cgpt-6-sol"))
    }

    @Test("Work rows: the default list and ?view=archived")
    func workRowsPaths() async throws {
        let empty = #"{"version":1,"project":null,"projectName":"All projects","needsCount":0,"rows":[],"room":"workspace","spend":null}"#
        let server = StubServer { _, _ in .json(200, empty) }
        let (client, _) = client(server)
        _ = try await client.fetchWorkRows()
        _ = try await client.fetchWorkRows(view: "archived")
        #expect(server.requests.map(\.path) == ["/work/rows", "/work/rows"])
        #expect(server.requests.map(\.query) == [nil, "view=archived"])
        #expect(server.requests.allSatisfy { $0.method == "GET" })
    }

    @Test("Work rows retries transient 503 busy snapshots before succeeding")
    func workRowsRetriesTransientUnavailable() async throws {
        let empty = #"{"version":1,"project":null,"projectName":"All projects","needsCount":0,"rows":[],"room":"workspace","spend":null}"#
        let server = StubServer { _, n in
            n < 2 ? .json(503, #"{"error":"Work is unavailable. Try again shortly."}"#) : .json(200, empty)
        }
        let (client, _) = client(server)
        await client.setUnavailableRetryDelays([0, 0])
        let res = try await client.fetchWorkRows()
        #expect(res.rows.isEmpty)
        #expect(server.requests.count == 3)
    }

    @Test("An already-cancelled task's steps read decodes as ended: state cancelled, no road (cards null)")
    func cancelledStepsRead() throws {
        let json = """
        {"version":1,"task":{"id":"t-9","root":"t-9","title":"Old","state":"cancelled","project":null},"chain":"just-code",
         "headline":"Cancelled","liveRun":null,"latestRun":4,"models":null,"cards":null,"review":null}
        """
        let steps = try JSONDecoder().decode(StepCardsResponse.self, from: Data(json.utf8))
        #expect(steps.task.state == "cancelled")
        #expect(steps.cards.isEmpty)
        #expect(steps.liveRun == nil)
        #expect(!["queued", "failed", "running"].contains(steps.task.state ?? ""))
    }

    @Test("A cancel the server refuses as changed is shown in its words once, never retried")
    func changedRefusalIsShownOnce() async throws {
        let words = "This task changed since it was shown — look again before cancelling."
        let server = StubServer { _, _ in .refused(409, words) }
        let (client, _) = client(server)
        do {
            _ = try await client.cancelTask(taskId: "t-9", state: "queued", runId: 4)
            Issue.record("cancel should have been refused")
        } catch {
            #expect(error as? ToolrollClientError == .refused(words))
            #expect(!ToolrollClient.isStaleSession(error))
        }
        #expect(server.requests.count == 1)
    }

    @Test("Direct Chat client routes send CSRF + x-toolroll-key form payloads and decode structured 409 codes")
    func directChatClientRequests() async throws {
        let tid = String(repeating: "a", count: 32)
        let reqId = String(repeating: "b", count: 32)
        let digest = String(repeating: "c", count: 32)
        let server = StubServer { request, _ in
            switch request.path {
            case "/engine/direct-chats":
                if request.method == "GET" {
                    return .json(200, #"{"version":1,"available":true,"problem":null,"backgroundOn":true,"threads":[]}"#)
                }
                return .json(200, #"{"ok":true,"threadId":"\#(tid)","turnId":"\#(reqId)","room":"direct-chat:\#(tid)"}"#)
            case "/engine/direct-chats/\(tid)/delete":
                return .json(409, #"{"ok":false,"error":"This chat has unmerged changes.","code":"unmerged_changes"}"#)
            case "/engine/direct-chats/\(tid)/repair":
                return .json(200, #"{"ok":true,"said":"Workspace git binding repaired."}"#)
            case "/engine/direct-chats/\(tid)/ship-preview":
                return .json(200, """
                {"version":1,"threadId":"\(tid)","mode":"ship","canAutoMerge":true,"autoMergeReason":null,
                 "termsDigest":"\(digest)","title":"Fix","goal":"Goal","baseSha":"12345678","branch":"toolroll/chat-aaaaaaaa",
                 "changedFiles":["README.md"],"checkCommand":"npm test","githubRepo":"acme/app","githubBase":"main","mergeSummary":"Auto merges."}
                """)
            default:
                return .json(200, #"{"ok":true,"said":"Done."}"#)
            }
        }
        let (client, _) = client(server)

        let list = try await client.fetchDirectChats()
        #expect(list.available == true)
        #expect(list.backgroundOn == true)

        let started = try await client.startDirectChat(project: "/repo", prompt: "Hi", provider: .claude, modelId: "opus", requestId: reqId)
        #expect(started.ok == true)
        #expect(started.threadId == tid)
        expectFormAct(server.requests[1], path: "/engine/direct-chats", fields: [
            ("project", "/repo"), ("prompt", "Hi"), ("provider", "claude"), ("model", "opus"), ("request", reqId), ("askSecrets", "1"),
        ])

        let del = try await client.deleteDirectChat(threadId: tid)
        #expect(del.ok == false)
        #expect(del.code == "unmerged_changes")

        let repaired = try await client.repairDirectChatGit(threadId: tid)
        #expect(repaired.ok == true)
        expectFormAct(server.requests[3], path: "/engine/direct-chats/\(tid)/repair", fields: [])

        let preview = try await client.previewDirectChatShip(threadId: tid, mode: "ship")
        #expect(preview.termsDigest == digest)
        #expect(preview.canAutoMerge == true)
        expectFormAct(server.requests[4], path: "/engine/direct-chats/\(tid)/ship-preview", fields: [("mode", "ship")])

        for response in [StubReply.json(404, "{}"), .json(200, "{}"), .json(503, #"{"threads":[]}"#)] {
            let (failed, _) = self.client(StubServer { _, _ in response })
            await #expect(throws: ToolrollClientError.self) { _ = try await failed.fetchDirectChats() }
        }
        let (denied, _) = self.client(StubServer { _, _ in
            .json(403, #"{"available":false,"problem":"Local session required.","threads":[]}"#)
        })
        let unavailable = try await denied.fetchDirectChats()
        #expect(!unavailable.available && unavailable.threads.isEmpty)
    }
}

extension ClientRequestTests {
    @Test("A refusal inside a successful HTTP response does not acknowledge a composer")
    func composerRefusals() async throws {
        let (crew, _) = self.client(StubServer { _, index in
            index == 0 ? .refused(403, "This job has finished.") : .refused(409, "This attempt ended.")
        })
        let post = try await crew.crewChat(CrewCall("post", board: 7, write: true), project: nil)
        #expect(post.said == "This job has finished.")
        var redirect = CrewCall("redirect", board: 7, write: true)
        redirect.params.task = "tax"
        redirect.params.run = 4
        redirect.params.note = "Round the final total"
        let result = try await crew.crewChat(redirect, project: nil)
        #expect(result.said == "This attempt ended.")
        let server = StubServer { _, _ in .json(200, #"{"ok":false,"error":"Connection lost."}"#) }
        let (client, _) = client(server)
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.fileTask(title: "Fix totals", project: "/repo", body: "Include tax", planFirst: true)
        }
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.sendLeadMessage(message: "Check the total")
        }
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.steerTask(taskId: "tax", note: "Round the final total", liveRun: 4)
        }
    }

    @Test("An unrelated page is not a receipt for a task or steering note")
    func composerMissingReceipt() async throws {
        let server = StubServer { _, _ in StubReply(status: 200, body: Data("<html>Sign in</html>".utf8), headers: [:]) }
        let (client, _) = client(server)
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.fileTask(title: "Fix totals", project: "/repo", body: "", planFirst: true)
        }
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.steerTask(taskId: "tax", note: "Round the final total", liveRun: 4)
        }
    }

    @Test("The reply names the original server turn and a refusal keeps the draft editable")
    func queuedPredecessor() async throws {
        let server = StubServer { _, _ in .json(409, #"{"ok":false,"error":"Another reply arrived."}"#) }
        let (client, _) = client(server)
        let turn = DirectChatTurnDTO(id: String(repeating: "a", count: 32), seq: 1, userPrompt: "Check totals",
                                     status: "running", assistantText: "", createdAt: "now")
        var draft = ComposerDraft(text: "Keep cents")
        _ = draft.begin(running: true, turn: AgentChatThread.messagesFromTurns([turn]).last?.turnID)
        let attempt = draft.turnEnded(running: false, turn: turn.id, status: "completed")
        let sent = try #require(attempt)
        do {
            _ = try await client.sendDirectChatMessage(threadId: "tax", prompt: sent.text, requestId: sent.key,
                                                       expectedPredecessor: sent.expectedPredecessor)
            Issue.record("An intervening reply must refuse the send")
        } catch {
            draft.finish(sent, .failed(error.localizedDescription))
        }
        #expect(server.requests.first?.form["expectedPredecessor"] == turn.id)
        #expect(draft.problem == "Another reply arrived." && draft.text == sent.text && !draft.isQueued)
        draft.text += " after tax"
        #expect(draft.begin()?.expectedPredecessor == nil)
    }

    @Test("A message receipt must name this thread and an actual turn")
    func chatMessageReceipt() async throws {
        let id = String(repeating: "a", count: 32)
        let key = String(repeating: "b", count: 32)
        let server = StubServer { _, index in
            switch index {
            case 0: return .json(200, #"{"ok":true,"threadId":"other","turnId":"one"}"#)
            case 1: return .json(200, #"{"ok":true,"threadId":"\#(id)","queued":true,"turnId":null}"#)
            case 2: return .json(503, #"{"ok":true,"threadId":"\#(id)","turnId":"two"}"#)
            default: return .json(200, #"{"ok":true,"threadId":"\#(id)","turnId":"two"}"#)
            }
        }
        let (client, _) = client(server)
        for _ in 0..<3 {
            await #expect(throws: ToolrollClientError.self) {
                _ = try await client.sendDirectChatMessage(threadId: id, prompt: "Check the total", requestId: key)
            }
        }
        let sent = try await client.sendDirectChatMessage(threadId: id, prompt: "Check the total", requestId: key)
        #expect(sent.turnId == "two")
        #expect(server.requests.allSatisfy { $0.form["request"] == key })
    }

    @Test("An incomplete attachment receipt is a failure")
    func missingAttachmentReceipt() async throws {
        let server = StubServer { _, _ in .json(200, #"{"ok":true}"#) }
        let (client, _) = client(server)
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.uploadLeadAttachment(filename: "example.txt", mime: "text/plain", data: Data("test".utf8))
        }
    }

    @Test("A steering redirect must acknowledge the same task and draft key")
    func steeringRedirect() async throws {
        let server = StubServer { request, index in
            let task = index == 0 ? "other" : "tax"
            let sent = index == 1 ? "wrong" : request.form["key"]!
            return StubReply(status: 303, body: Data(), headers: ["Location": "/t/\(task)?sent=\(sent)#steering"])
        }
        let (client, _) = client(server)
        for _ in 0..<2 {
            await #expect(throws: ToolrollClientError.self) {
                _ = try await client.steerTask(taskId: "tax", note: "Keep cents", liveRun: 9, key: "draft-123")
            }
        }
        for note in ["/secret TEST_KEY example", "ghp_" + String(repeating: "fixture42", count: 4)] {
            await #expect(throws: ToolrollClientError.self) {
                _ = try await client.steerTask(taskId: "tax", note: note, liveRun: 9, key: "draft-secret")
            }
        }
        let receipt = try await client.steerTask(taskId: "tax", note: "Keep cents", liveRun: 9, key: "draft-123")
        #expect(receipt == "Note saved. The agent can read it when it next checks for notes.")
        #expect(server.requests.allSatisfy { $0.form["key"] == "draft-123" && $0.form["run"] == "9" })
    }

    @Test("Diff context and file detail fetches use exact paths and clamp context bounds")
    func diffContextAndDetailRequests() async throws {
        let server = StubServer { _, index in
            switch index {
            case 0:
                return .json(200, #"{"version":1,"task":"tax","run":7,"file":0,"from":1,"lines":[{"newLine":1,"text":"import Foundation"}],"lineCount":20,"problem":null}"#)
            case 1:
                return .json(200, #"{"version":1,"task":"tax","run":9,"file":2,"from":5,"lines":[{"newLine":5,"text":"let x = 1"}],"lineCount":40,"problem":null}"#)
            default:
                return .json(200, #"{"version":1,"task":"tax","run":7,"file":{"file":0,"path":"a.swift","oldPath":null,"meta":[],"hunks":[],"lineCount":20},"linesTruncated":true}"#)
            }
        }
        let (client, _) = client(server)
        let ctx = try await client.fetchDiffContext(taskId: "tax", fileIndex: 0, runId: 7, from: 0, count: 999)
        #expect(ctx.lines.first?.text == "import Foundation" && ctx.lineCount == 20)
        #expect(server.requests[0].path == "/t/tax/diff")
        #expect(server.requests[0].query == "run=7&file=0&from=1&count=\(EngineAPIConstants.diffContextMax)")

        let liveCtx = try await client.fetchLiveRunDiffContext(runId: 9, fileIndex: 2, from: 5, count: 12)
        #expect(liveCtx.lines.first?.newLine == 5)
        #expect(server.requests[1].path == "/agents/live/run/9/diff")
        #expect(server.requests[1].query == "file=2&from=5&count=12")

        let detail = try await client.fetchDiffFile(taskId: "tax", fileIndex: 0, runId: 7)
        #expect(detail.path == "a.swift" && detail.lineCount == 20 && detail.linesTruncated)
        #expect(server.requests[2].path == "/t/tax/diff" && server.requests[2].query == "file=0&run=7")
    }
}
