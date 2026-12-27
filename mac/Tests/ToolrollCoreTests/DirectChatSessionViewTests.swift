import Foundation
import Testing
@testable import ToolrollCore

@Suite("Direct Chat session view client and store")
struct DirectChatSessionViewTests {
    private let threadId = String(repeating: "a", count: 32)
    private let terminalId = String(repeating: "b", count: 32)

    private func localClient(_ server: StubServer, passwordSet: Bool = true) -> ToolrollClient {
        let port = StubRegistry.register(server)
        let creds = LocalSessionCredentials(
            origin: "http://127.0.0.1:\(port)",
            account: "alice",
            cookieHeader: "tr_s=old",
            csrf: "csrf-1",
            key: "key-1",
            epoch: "e1",
            databasePath: "/nonexistent/orders.db",
            passwordSet: passwordSet,
            authMethod: passwordSet ? .passwordSignIn : .localOwnerProver
        )
        return ToolrollClient(localSession: creds, session: StubURLProtocol.session())
    }

    @Test("startDirectChatTerminal posts thread=<id> with password step-up and never project/program")
    func startDirectChatTerminalContract() async throws {
        let tid = threadId
        let termId = terminalId
        let server = StubServer { request, _ in
            if request.path == "/login" {
                return .json(200, """
                {"version":1,"ok":true,"account":"alice","csrf":"csrf-2","key":"key-2","epoch":"e2","passwordSet":true,"cookie":{"name":"tr_s","value":"fresh"}}
                """)
            }
            return .json(200, """
            {"ok":true,"id":"\(termId)","threadId":"\(tid)","sessionView":{"views":["chat","terminal"],"driver":"terminal","open":true,"terminalId":"\(termId)","terminalUnavailableReason":null}}
            """)
        }
        let client = localClient(server, passwordSet: true)

        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.startDirectChatTerminal(threadId: tid, waitForTurn: false, password: nil)
        }
        #expect(server.requests.isEmpty)

        let result = try await client.startDirectChatTerminal(threadId: tid, waitForTurn: false, password: "correct-password")
        guard case .started(let returnedId, let sv) = result else {
            Issue.record("Expected .started result, got \(result)")
            return
        }
        #expect(returnedId == termId)
        #expect(sv?.open == true)
        #expect(sv?.terminalId == termId)
        try #require(server.requests.count == 2)
        #expect(server.requests[0].path == "/login")
        let req = server.requests[1]
        #expect(req.method == "POST")
        #expect(req.path == "/term/start")
        #expect(req.form["csrf"] == "csrf-2")
        #expect(req.form["thread"] == tid)
        #expect(req.form["wait"] == "0")
        #expect(req.form["password"] == "correct-password")
        #expect(req.form["repo"] == nil && req.form["task"] == nil && req.form["run"] == nil && req.form["program"] == nil)
    }

    @Test("startDirectChatTerminal returns waiting when a chat turn is running and refuses malformed ids or mismatched threadId")
    func startDirectChatTerminalWaitingAndGuards() async throws {
        let tid = threadId
        let otherTid = String(repeating: "c", count: 32)
        let termId = terminalId
        let server = StubServer { _, index in
            switch index {
            case 0:
                return .json(409, """
                {"ok":false,"waiting":true,"error":"Waiting for the current reply to finish","sessionView":{"views":["chat","terminal"],"driver":"chat","open":false,"terminalId":null,"switchingToTerminal":true}}
                """)
            case 1:
                return .json(200, """
                {"ok":true,"id":"\(termId)","threadId":"\(otherTid)"}
                """)
            default:
                return StubReply(status: 302, body: Data(), headers: ["Location": "/login"])
            }
        }
        let client = localClient(server, passwordSet: false)

        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.startDirectChatTerminal(threadId: "../bad", waitForTurn: false, password: nil)
        }
        #expect(server.requests.isEmpty)

        let waiting = try await client.startDirectChatTerminal(threadId: tid, waitForTurn: false, password: nil)
        guard case .waiting(let msg, let sv) = waiting else {
            Issue.record("Expected .waiting, got \(waiting)")
            return
        }
        #expect(msg == SessionViewWords.waitingToSwitchLabel)
        #expect(sv?.isWaitingToSwitch == true)

        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.startDirectChatTerminal(threadId: tid, waitForTurn: false, password: nil)
        }

        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.startDirectChatTerminal(threadId: tid, waitForTurn: false, password: nil)
        }
    }

    @Test("fetchDirectChatTermState decodes sessionView and pendingPrompt")
    func fetchDirectChatTermStateDecodesPendingPrompt() async throws {
        let tid = threadId
        let termId = terminalId
        let server = StubServer { _, _ in
            .json(200, """
            {"available":true,"problem":null,"programs":["shell","claude"],"projects":[],"sessions":[],"sessionView":{"views":["chat","terminal"],"driver":"terminal","open":true,"terminalId":"\(termId)","terminalUnavailableReason":null,"pendingPrompt":{"kind":"permission","answerIn":"terminal","message":"Answer this in the terminal"}}}
            """)
        }
        let client = localClient(server)
        let state = try await client.fetchDirectChatTermState(threadId: tid)
        #expect(server.requests.first?.path == "/term/state")
        #expect(server.requests.first?.query == "thread=\(tid)")
        #expect(state.sessionView?.needsAnswer == true)
        #expect(state.sessionView?.pendingPrompt?.chatHeadline(agentName: "Claude") == "Claude is asking for permission")
    }

    @Test("sendDirectChatMessage accepts queued reply only when queueIfRunning is true")
    func sendDirectChatMessageQueueIfRunning() async throws {
        let tid = threadId
        let key = String(repeating: "d", count: 32)
        let server = StubServer { _, _ in
            .json(200, """
            {"ok":true,"threadId":"\(tid)","queued":true,"turnId":null,"queuedFollowUp":{"requestId":"\(key)","prompt":"Also check rounding","queuedAt":"2026-12-20T12:00:00Z"}}
            """)
        }
        let client = localClient(server)

        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.sendDirectChatMessage(threadId: tid, prompt: "Also check rounding", requestId: key)
        }

        let reply = try await client.sendDirectChatMessage(threadId: tid, prompt: "Also check rounding", requestId: key, queueIfRunning: true)
        #expect(reply.queued == true)
        #expect(reply.queuedFollowUp?.prompt == "Also check rounding")
        #expect(server.requests.last?.form["queueIfRunning"] == "1")
    }

    @Test("TerminalSessionStore matches live Direct Chat terminals by threadId and ignores ended ones")
    @MainActor
    func terminalStoreMatchesDirectChatThreadId() {
        let store = TerminalSessionStore()
        let live = TerminalSummary(
            id: terminalId, repo: "/work/shop", project: "shop", program: "claude",
            branch: "toolroll/chat-1", startedAt: "2026-12-20T12:00:00Z", endedAt: nil, threadId: threadId
        )
        store.syncSummaries([live])
        #expect(store.terminalId(forChatThreadId: threadId) == terminalId)

        let ended = TerminalSummary(
            id: terminalId, repo: "/work/shop", project: "shop", program: "claude",
            branch: "toolroll/chat-1", startedAt: "2026-12-20T12:00:00Z", endedAt: "2026-12-20T12:05:00Z", threadId: threadId
        )
        store.syncSummaries([ended])
        #expect(store.terminalId(forChatThreadId: threadId) == nil)
    }

    @Test("DirectChatsListResponse decodes sessionView on list items without /term/state polling")
    func directChatsListDecodesSessionView() throws {
        let tid = threadId
        let termId = terminalId
        let json = """
        {
          "version": 1,
          "available": true,
          "problem": null,
          "backgroundOn": true,
          "models": [],
          "threads": [
            {
              "id": "\(tid)",
              "title": "Run migrations",
              "project": "shop",
              "branch": "toolroll/chat-1",
              "provider": "claude",
              "modelId": "sonnet",
              "effort": "high",
              "posture": {"summary": "Runs commands without asking", "detail": "Isolated copy.", "sandboxed": true},
              "running": true,
              "lastStatus": "running",
              "changedFilesCount": 0,
              "mainDirtyFiles": [],
              "usage": null,
              "createdAt": "2026-12-20T12:00:00Z",
              "updatedAt": "2026-12-20T12:00:00Z",
              "sessionView": {
                "views": ["chat", "terminal"],
                "driver": "terminal",
                "open": true,
                "terminalId": "\(termId)",
                "terminalUnavailableReason": null,
                "pendingPrompt": {"kind": "permission", "answerIn": "terminal", "message": "Answer this in the terminal"}
              }
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(DirectChatsListResponse.self, from: Data(json.utf8))
        let summary = try #require(decoded.threads.first)
        #expect(summary.sessionView?.needsAnswer == true)
        #expect(summary.sessionView?.activeTerminalId == termId)
        let thread = AgentChatThread(summary: summary)
        #expect(thread.sessionView?.needsAnswer == true)
    }

    @Test("DirectChatStartedResponse decodes optional queued and queuedFollowUp fields")
    func directChatStartedDecodesQueuedFollowUp() throws {
        let tid = threadId
        let reqId = String(repeating: "d", count: 32)
        let json = """
        {
          "ok": true,
          "threadId": "\(tid)",
          "turnId": null,
          "room": "direct-chat:\(tid)",
          "queued": true,
          "queuedFollowUp": {
            "requestId": "\(reqId)",
            "prompt": "Check edge cases",
            "queuedAt": "2026-12-20T12:00:00Z"
          }
        }
        """
        let decoded = try JSONDecoder().decode(DirectChatStartedResponse.self, from: Data(json.utf8))
        #expect(decoded.ok == true)
        #expect(decoded.turnId == nil)
        #expect(decoded.queued == true)
        #expect(decoded.queuedFollowUp?.requestId == reqId)
        #expect(decoded.queuedFollowUp?.prompt == "Check edge cases")
    }

    @Test("cancelDirectChatTerminalSwitch posts /term/cancel-switch and rejects invalid ids or redirects")
    func cancelDirectChatTerminalSwitchContract() async throws {
        let tid = threadId
        let server = StubServer { _, index in
            if index == 0 {
                return .json(200, #"{"ok":true,"cancelled":true}"#)
            }
            return StubReply(status: 302, body: Data(), headers: ["Location": "/login"])
        }
        let client = localClient(server, passwordSet: false)

        await #expect(throws: ToolrollClientError.self) {
            try await client.cancelDirectChatTerminalSwitch(threadId: "../bad")
        }
        #expect(server.requests.isEmpty)

        try await client.cancelDirectChatTerminalSwitch(threadId: tid)
        try #require(server.requests.count == 1)
        #expect(server.requests[0].method == "POST")
        #expect(server.requests[0].path == "/term/cancel-switch")
        #expect(server.requests[0].form["csrf"] == "csrf-1")
        #expect(server.requests[0].form["thread"] == tid)

        await #expect(throws: ToolrollClientError.self) {
            try await client.cancelDirectChatTerminalSwitch(threadId: tid)
        }
    }
}

extension DirectChatSessionViewTests {
    @Test func directSecretJourney() async throws {
        let tid = threadId, turn = terminalId
        let json = """
        {"id":"\(turn)","seq":1,"userPrompt":"Check payments","assistantText":"","status":"completed",
         "createdAt":"2026-12-20T12:00:00Z","tools":[],"artifacts":[],
         "secretCard":{"id":"\(tid)","name":"PAYMENTS_KEY","label":"Payments key","chat":"Shop","href":""}}
        """
        let dto = try JSONDecoder().decode(DirectChatTurnDTO.self, from: Data(json.utf8))
        let messages = AgentChatThread.messagesFromTurns([dto])
        let reply = try #require(messages.last)
        let card = try #require(reply.secretCard)
        #expect(reply.turnID == turn && reply.text.isEmpty && messages.first?.secretCard == nil)
        let server = StubServer { _, _ in
            .json(200, #"{"ok":true,"threadId":"\#(tid)","turnId":"\#(tid)"}"#)
        }
        let client = localClient(server)
        try await client.answerDirectSecret(threadId: tid, fields: ["turn": turn, "secretCard": card.id, "destination": "decline"])
        let request = try #require(server.requests.first)
        #expect(server.requests.count == 1 && request.method == "POST" && request.query == nil)
        #expect(request.path == "/engine/direct-chats/\(tid)/messages")
        #expect(request.header("x-toolroll-key") != nil && request.header("Cookie") != nil && request.header("Origin") != nil)
        #expect(request.form["csrf"] != nil && request.form["secretValue"] == nil && request.form["prompt"] == nil)
    }
}
