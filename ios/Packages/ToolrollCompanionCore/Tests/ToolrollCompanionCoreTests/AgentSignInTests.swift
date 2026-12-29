import Foundation
import Testing
@testable import ToolrollCompanionCore

@Test("A sign-in code is shown only with OpenAI's exact address")
func signInCodeNeedsTheRealAddress() throws {
    func read(url: String = "https://auth.openai.com/codex/device", code: String = "ABCD-12345", provider: String = "codex") throws -> AgentSignIn {
        try JSONDecoder().decode(AgentSignIn.self, from: Data("""
        {"provider":"\(provider)","state":"waiting","id":"one","url":"\(url)","code":"\(code)","expiresAt":"2026-12-28T10:15:00.000Z"}
        """.utf8)).validated(for: "codex")
    }
    #expect(try read().code == "ABCD-12345")
    for url in ["https://auth.openai.com.example.com/codex/device", "http://auth.openai.com/codex/device", "https://example.com"] {
        #expect(throws: CompanionRPCError.self) { try read(url: url) }
    }
    #expect(throws: CompanionRPCError.self) { try read(code: "Open example.com") }
    #expect(throws: CompanionRPCError.self) { try read(provider: "claude") }
}

@Test("Claude's link opens only its own sign-in page, and only a whole code is sent back")
func claudeSignInLinkAndCode() throws {
    let link = "https://claude.ai/oauth/authorize?z-6zz_made-up-sign-in-for-this-test"
    func read(_ url: String, code: String? = nil) throws -> AgentSignIn {
        try AgentSignIn(provider: "claude", state: .waiting, id: "one", url: url, code: code).validated(for: "claude")
    }
    #expect(try read(link).claudeLink?.absoluteString == link)
    for url in ["https://claude.ai.example.com/oauth/authorize?" + String(repeating: "z", count: 40), link.replacingOccurrences(of: "https", with: "http"),
                "https://claude.ai@example.com/oauth/authorize?" + String(repeating: "z", count: 40), link + "#elsewhere", link + "\n", "https://claude.ai/share"] {
        #expect(throws: CompanionRPCError.self) { try read(url) }
    }
    #expect(throws: CompanionRPCError.self) { try read(link, code: "ABCD-12345") }
    #expect(throws: CompanionRPCError.self) { try AgentSignIn(provider: "codex", state: .waiting, url: link, code: "ABCD-12345").validated(for: "codex") }
    #expect(AgentSignIn.claudeCode("  made-up_code#its-state\n") == "made-up_code#its-state")
    for bad in ["", "short", "two words", "made-up\nrm -rf", "made-up#one#two", String(repeating: "x", count: 1025)] { #expect(AgentSignIn.claudeCode(bad) == nil) }
}

@Test("The code reaches the Mac on screen through the same door as every other call")
func claudeSignInCodeIsSent() async throws {
    let demo = DemoCompanionSource()
    _ = await demo.startSampleSignIn("claude")
    let source: any CompanionDataSource = demo
    #expect(try await source.sendAgentSignInCode("claude", id: "demo", code: "made-up_code#its-state").state == .checking)
}

@Test("Starting a sign-in signs exactly that act, and never uses the unlocked session")
func signInChallengeContract() throws {
    func challenge(_ binding: String, eligible: Bool = false) throws -> ApprovalChallengeResponse {
        try JSONDecoder().decode(ApprovalChallengeResponse.self, from: Data("""
        {"challenge":"proof","verb":"policy","wording":"Sign in to Codex on this Mac","expiresAt":"later","rpId":"test","userVerification":"required",
         "sessionEligible":\(eligible),"binding":\(binding)}
        """.utf8))
    }
    let exact = #"{"verb":"policy","action":"agent-sign-in","provider":"codex"}"#
    #expect(AgentSignIn.matches(try challenge(exact), provider: "codex"))
    #expect(!AgentSignIn.matches(try challenge(exact), provider: "claude"))
    #expect(!AgentSignIn.matches(try challenge(exact, eligible: true), provider: "codex"))
    #expect(!AgentSignIn.matches(try challenge(#"{"verb":"policy","action":"models","provider":"codex"}"#), provider: "codex"))
    let ask = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(
        AgentSignIn.Ask(verb: "policy", action: "agent-sign-in", provider: "codex"))) as? [String: String])
    #expect(ask == ["verb": "policy", "action": "agent-sign-in", "provider": "codex"])
}

@Test("A refusal ends the sign-in on the phone; a slow or broken reply is asked again")
func signInEndsOnlyWhenTheMacSaysNo() {
    for code in ["not_operator", "not_found", "refused"] {
        #expect(AgentSignIn.ends(CompanionRPCError(code: code, message: "")))
    }
    for code in [CompanionRPCError.deadlineExceeded, CompanionRPCError.invalidResponse, "handler_error"] {
        #expect(!AgentSignIn.ends(CompanionRPCError(code: code, message: "")))
    }
}
