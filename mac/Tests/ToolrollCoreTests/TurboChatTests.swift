import Foundation
import Testing
@testable import ToolrollCore
import struct ToolrollShared.TurboRequest

struct TurboChatTests {
    private let threadID = String(repeating: "a", count: 32)

    private func request(_ detail: String, hidden: Bool = false) -> TurboRequest {
        TurboRequest(id: 2, digest: "opaque+value", title: "Requested a tool", reason: "Check this step.",
                     detail: detail, hidden: hidden, askedAt: "2026-12-20T12:00:02Z")
    }

    @Test func chatDetailAndNeedsLink() throws {
        let json = #"""
        {"version":1,"room":"direct-chat:\#(threadID)","thread":{
          "id":"\#(threadID)","title":"Shop","project":"Shop","branch":"shop","provider":"claude","modelId":"opus",
          "posture":{"summary":"Runs commands without asking","detail":"Local","sandboxed":false},
          "running":true,"changedFilesCount":0,"mainDirtyFiles":[],"createdAt":"2026-12-20T12:00:00Z","updatedAt":"2026-12-20T12:00:02Z"},
          "turns":[],"attachments":[],"ships":[],"diff":{"changedFiles":[],"diffText":"","dirty":false},
          "guardrails":{"state":"on","governed":true,"scopes":[{"id":"read","label":"Read files"}],"line":"Turbo mode on",
          "canPause":true,"canResume":false,"autoCount":4,"pending":[{"id":2,"digest":"opaque","title":"git push","reason":"Check this step.",
          "detail":"{\"tool\":\"Bash\",\"input\":{\"command\":\"git push\"}}","hidden":false,"askedAt":"2026-12-20T12:00:02Z"}]}}
        """#
        let detail = try JSONDecoder().decode(DirectChatDetailResponse.self, from: Data(json.utf8))
        let chat = AgentChatThread(detail: detail)
        #expect(chat.guardrails?.autoCount == 4)
        #expect(chat.pendingStep?.digest == "opaque")
        #expect(AgentChatThread(summary: detail.thread, preserving: chat).guardrails == detail.guardrails)
        var off = try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        off["guardrails"] = NSNull()
        let cleared = try JSONDecoder().decode(DirectChatDetailResponse.self, from: JSONSerialization.data(withJSONObject: off))
        #expect(AgentChatThread(detail: cleared).guardrails == nil)
        let need = #"{"state":"needs","id":"turbo:2","action":{"label":"Open chat","href":"/direct-chats/\#(threadID)"}}"#
        #expect(try JSONDecoder().decode(NeedRow.self, from: Data(need.utf8)).turboThreadId == threadID)
        let bad = need.replacingOccurrences(of: threadID, with: "../other")
        #expect(try JSONDecoder().decode(NeedRow.self, from: Data(bad.utf8)).turboThreadId == nil)
    }

    @Test func readableStep() {
        let bash = TurboStepText(request(#"{"tool":"Bash","input":{"command":"git push && echo \"a\"","timeout":300}}"#))
        #expect(bash.preview == #"git push && echo "a""#)
        #expect(bash.full == bash.preview + "\ntimeout: 300")
        let edit = TurboStepText(request(#"{"tool":"Edit","input":{"file_path":"src/app.ts","old_string":"a","new_string":"b\nc","replace_all":false}}"#))
        #expect(edit.preview == "Edit src/app.ts")
        #expect(edit.full.contains("Before: a"))
        #expect(edit.full.contains("After:\nb\nc"))
        #expect(edit.full.contains("Replace all: false"))
        let other = TurboStepText(request(#"{"tool":"Search","input":{"paths":["docs","src"],"options":{"limit":2}}}"#))
        #expect(other.full == "Search\noptions:\n  limit: 2\npaths:\n  1: docs\n  2: src")
        for invalid in [request("{bad"), request(#"{"tool":"Bash"}"#), request(#"{"tool":"Bash","input":{"command":"private"}}"#, hidden: true)] {
            let text = TurboStepText(invalid)
            #expect(!text.canAllow)
            #expect(!text.full.contains("private") && !text.full.contains("{"))
        }
    }

    @Test func answerAndHistory() async throws {
        let server = StubServer { req, index in
            if index == 0 { return .json(409, #"{"ok":false,"error":"Alex already answered."}"#) }
            if req.method == "GET" {
                return .json(200, #"{"steps":[{"id":4,"summary":"git push","outcome":"denied","by":"Alex","at":"2026-12-20T14:02:00Z"}],"next":4}"#)
            }
            return .json(200, #"{"ok":true,"said":"Done."}"#)
        }
        let client = ToolrollClient(localSession: .stub(port: StubRegistry.register(server)), session: StubURLProtocol.session())
        let step = request(#"{"tool":"Bash","input":{"command":"git push"}}"#)
        await #expect(throws: ToolrollClientError.refused("Alex already answered.")) {
            try await client.decideDirectChatStep(threadId: threadID, step: step, decision: .allow)
        }
        let hidden = request("Hidden", hidden: true)
        await #expect(throws: ToolrollClientError.self) {
            try await client.decideDirectChatStep(threadId: threadID, step: hidden, decision: .allow)
        }
        try await client.decideDirectChatStep(threadId: threadID, step: hidden, decision: .deny)
        try await client.changeDirectChatTurbo(threadId: threadID, action: .pause)
        try await client.changeDirectChatTurbo(threadId: threadID, action: .resume)
        let page = try await client.fetchDirectChatSteps(threadId: threadID)
        #expect(page.steps.first?.by == "Alex")
        _ = try await client.fetchDirectChatSteps(threadId: threadID, before: page.next)
        let calls = server.requests
        try #require(calls.count == 6)
        let base = "/engine/direct-chats/\(threadID)"
        #expect(calls.map(\.path) == ["/steps/2", "/steps/2", "/turbo", "/turbo", "/steps", "/steps"].map { base + $0 })
        #expect(calls[0].form == ["csrf": "csrf-1", "decision": "allow", "digest": step.digest])
        #expect(calls[1].form["decision"] == "deny")
        #expect(calls[2].form == ["csrf": "csrf-1", "action": "pause"])
        #expect(calls[3].form["action"] == "resume")
        #expect(calls.prefix(4).allSatisfy { $0.method == "POST" && $0.header("Cookie") == "tr_s=old" && $0.header("x-toolroll-key") == "key-1" })
        #expect(calls[4].query == nil && calls[5].query == "before=4")
    }

    @Test func versionedSettings() async throws {
        let html = #"""
        <script type="application/json" id="standing-orders-workspace-data" nonce="abc">
        {"view":{"kind":"settings-project","view":{"repo":"/shop","turbo":{"enabled":true,"version":7,"canChange":true,
        "releases":{"enabled":false,"canChange":true,"active":false,"note":null},
        "scopes":[{"id":"read","label":"Read files","enabled":true},{"id":"edit","label":"Edit files","enabled":false}]}}}}
        </script>
        """#
        let snapshot = ToolrollClient.parseProjectSettingsHTML(html, repo: "/shop")
        #expect(snapshot.turbo?.selection == ["read"])
        #expect(ToolrollClient.parseProjectSettingsHTML(html, repo: "/other").turbo == nil)
        let server = StubServer { _, _ in .done("Saved.") }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let owner = ToolrollClient(localSession: .stub(port: port, authMethod: .localOwnerProver), session: StubURLProtocol.session())
        await #expect(throws: ToolrollClientError.self) {
            _ = try await owner.setProjectTurbo(snapshot, enabled: false, selection: [], password: "example")
        }
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.setProjectTurbo(snapshot, enabled: true, selection: ["read", "edit"], password: "")
        }
        _ = try await client.setProjectTurbo(snapshot, enabled: true, selection: [], password: "unused")
        _ = try await client.setProjectTurbo(snapshot, enabled: true, selection: ["read", "edit"], password: "example")
        _ = try await client.setProjectTurbo(snapshot, enabled: false, selection: [], password: "example")
        let off = ToolrollClient.parseProjectSettingsHTML(html.replacingOccurrences(of: #""enabled":true"#, with: #""enabled":false"#), repo: "/shop")
        _ = try await client.setProjectTurbo(off, enabled: true, selection: ["read"], password: "example")
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.setTurboReleases(snapshot, enabled: true, password: "")
        }
        _ = try await client.setTurboReleases(snapshot, enabled: true, password: "example")
        let shipping = html.replacingOccurrences(of: #""releases":{"enabled":false"#, with: #""releases":{"enabled":true"#)
        _ = try await client.setTurboReleases(ToolrollClient.parseProjectSettingsHTML(shipping, repo: "/shop"), enabled: false, password: "unused")
        let calls = server.requests
        try #require(calls.count == 6)
        #expect(calls[4].form["action"] == "releases" && calls[4].form["value"] == "on" && calls[4].form["password"] == "example")
        #expect(calls[5].form["action"] == "releases" && calls[5].form["value"] == "off" && calls[5].form["password"] == nil)
        #expect(calls.allSatisfy { $0.path == "/settings/project/turbo" && $0.form["version"] == "7" && $0.form["repo"] == "/shop" })
        #expect(calls[0].form["password"] == nil && calls[0].form["scope"] == nil)
        #expect(calls[1].formPairs.filter { $0.0 == "scope" }.map { $0.1 } == ["read", "edit"])
        #expect(calls[1].form["password"] == "example" && calls[1].form["action"] == "scopes")
        #expect(calls[2].form["action"] == "off" && calls[2].form["scope"] == nil)
        #expect(calls[3].form["action"] == "on" && calls[3].form["scope"] == "read" && calls[3].form["password"] == "example")
    }
}
