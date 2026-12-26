import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

@Suite("Direct Chat iOS session view core")
struct DirectChatSessionViewTests {
    private let threadId = String(repeating: "a", count: 32)
    private let terminalId = String(repeating: "b", count: 32)

    @Test("DirectSnapshot and DirectChatSummary decode sessionView, pendingPrompt, and waiting messages")
    func decodeSessionViewSnapshot() throws {
        let json = """
        {
          "chat": {
            "id": "\(threadId)",
            "agent": "Claude",
            "title": "Check the discount helper",
            "project": "Shop",
            "changed": 1,
            "readOnly": false,
            "live": { "state": "asking", "activity": "Claude is asking for permission" },
            "sessionView": {
              "views": ["chat", "terminal"],
              "driver": "terminal",
              "open": true,
              "terminalId": "\(terminalId)",
              "terminalUnavailableReason": null,
              "pendingPrompt": {
                "kind": "permission",
                "answerIn": "terminal",
                "message": "Answer this in the terminal"
              }
            }
          },
          "version": "v2",
          "running": true,
          "stopping": false,
          "waiting": "Also check rounding",
          "held": false,
          "earlier": false,
          "turns": [
            { "id": 1, "prompt": "Check the discount helper", "reply": "Done.", "status": "completed", "truncated": false }
          ],
          "sessionView": {
            "views": ["chat", "terminal"],
            "driver": "terminal",
            "open": true,
            "terminalId": "\(terminalId)",
            "terminalUnavailableReason": null,
            "pendingPrompt": {
              "kind": "permission",
              "answerIn": "terminal",
              "message": "Answer this in the terminal"
            }
          }
        }
        """
        let snap = try JSONDecoder().decode(DirectSnapshot.self, from: Data(json.utf8))
        #expect(snap.sessionView?.offersTerminal == true)
        #expect(snap.sessionView?.activeTerminalId == terminalId)
        #expect(snap.sessionView?.needsAnswer == true)
        #expect(snap.sessionView?.pendingPrompt?.chatHeadline(agentName: "Claude") == "Claude is asking for permission")
        #expect(snap.waiting == "Also check rounding")

        // ThreadCard groups a Direct Chat with pendingPrompt under "Waiting for you" with .asking status.
        let card = ThreadCard(snap.chat)
        #expect(card.status == .asking)
        #expect(card.status.group == .waiting)
        #expect(card.summary == "Claude · Needs you")
        #expect(card.activity == "Claude is asking for permission")
    }

    @Test("DirectChatSummary with views=['chat'] offers no terminal and stays in Finished when completed")
    func chatOnlyOffersNoTerminal() {
        let summary = DirectChatSummary(
            id: threadId,
            agent: "Codex",
            title: "Summarize README",
            project: "Shop",
            live: ThreadLive(state: "completed"),
            sessionView: SessionView(
                views: ["chat"],
                driver: "chat",
                open: false,
                terminalId: nil,
                terminalUnavailableReason: "Live terminal view isn't available for Codex chats yet."
            )
        )
        #expect(summary.sessionView?.offersTerminal == false)
        let card = ThreadCard(summary)
        #expect(card.status == .fine)
        #expect(card.status.group == .finished)
    }

    @Test("DirectChat.follow continues polling while terminal is open even when running is false")
    func followPollsWhileTerminalOpen() async throws {
        var reads = 0
        let openSnap = DirectSnapshot(
            chat: DirectChatSummary(id: threadId, agent: "Claude", title: "Discount", project: "Shop"),
            version: "v1",
            running: false,
            turns: [],
            sessionView: SessionView(views: ["chat", "terminal"], driver: "terminal", open: true, terminalId: terminalId)
        )
        let closedSnap = DirectSnapshot(
            chat: DirectChatSummary(id: threadId, agent: "Claude", title: "Discount", project: "Shop"),
            version: "v2",
            running: false,
            turns: [],
            sessionView: SessionView(views: ["chat", "terminal"], driver: "chat", open: false, terminalId: nil)
        )
        var updates = 0
        try await DirectChat.follow(
            pushed: false,
            visible: { reads < 3 },
            read: { _ in
                reads += 1
                return .changed(reads == 1 ? openSnap : closedSnap)
            },
            update: { _ in updates += 1 },
            wait: {}
        )
        #expect(reads == 2)
        #expect(updates == 2)
    }

    @Test("DirectTerminalStartResult decodes waiting and started payloads and PhoneTerminalReview uses plain wording")
    func startResultAndReviewWording() throws {
        let waitingJson = #"{"ok":false,"waiting":true,"error":"Waiting for the current reply to finish"}"#
        let waiting = try JSONDecoder().decode(DirectTerminalStartResult.self, from: Data(waitingJson.utf8))
        #expect(waiting.ok == false && waiting.waiting == true)

        let startedJson = #"{"ok":true,"terminalId":"\#(terminalId)","threadId":"\#(threadId)","alreadyOpen":false}"#
        let started = try JSONDecoder().decode(DirectTerminalStartResult.self, from: Data(startedJson.utf8))
        #expect(started.ok == true && started.terminalId == terminalId)

        let reviewJson = """
        {
          "scope": {
            "action": "start-direct-chat",
            "terminal": "\(threadId)",
            "machine": "Alex's Mac",
            "project": "p1",
            "name": "Shop",
            "program": "claude",
            "hardSeconds": 300,
            "idleSeconds": 60
          },
          "binding": {
            "action": "start-and-control",
            "verb": "terminal",
            "terminal": "direct:\(threadId)",
            "operation": "\(terminalId)",
            "scopeDigest": "\(String(repeating: "f", count: 64))"
          },
          "challenge": "abc",
          "rpId": "toolroll.dev",
          "expiresAt": "2026-12-20T12:01:00Z",
          "userVerification": "required",
          "allowCredentials": []
        }
        """
        let review = try JSONDecoder().decode(PhoneTerminalReview.self, from: Data(reviewJson.utf8))
        #expect(review.approval.wording == "Open Claude terminal · Shop on Alex's Mac")
    }
}

extension DirectChatSessionViewTests {
    @Test func directSecretRequiresNegotiatedConnection() async throws {
        let json = """
        {"id":1,"turnId":"\(terminalId)","prompt":"Check payments","reply":"","status":"completed","truncated":false,
         "secretCard":{"id":"\(threadId)","name":"PAYMENTS_KEY","label":"Payments key","chat":"Shop","href":""}}
        """
        let turn = try JSONDecoder().decode(DirectTurn.self, from: Data(json.utf8))
        let card = try #require(turn.secretCard)
        let stable = try #require(turn.turnId)
        #expect(stable == terminalId && turn.reply.isEmpty)
        let params = ["turn": stable, "secretCard": card.id, "destination": "decline"]
        let h = try Harness()
        let source = LiveCompanionSource(client: h.client)
        _ = try await h.connect()
        await #expect(throws: DirectSecretFailure.self) { try await source.directSecret(threadId, fields: params) }
        await h.client.disconnect()
        await #expect(throws: DirectSecretFailure.self) { try await source.directSecret(threadId, fields: params) }
        let methods = await h.mac.methods
        #expect(!methods.contains("chat.direct.secret"))
        await h.mac.set("chat.direct.secret", .result(#"{"ok":true,"turnId":"\#(threadId)"}"#))
        _ = try await h.connect()
        try await source.directSecret(threadId, fields: params)
        let sent = await h.mac.params.last
        #expect(sent?["turn"] == stable && sent?["secretCard"] == card.id && sent?["idempotencyKey"] == nil)
        await h.client.disconnect()
    }
}
