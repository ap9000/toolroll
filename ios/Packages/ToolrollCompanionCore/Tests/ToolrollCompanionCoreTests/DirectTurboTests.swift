import Foundation
import Testing
@testable import ToolrollCompanionCore

@Test("Only Allow once and Resume unlock, and a step-up retries the original decision exactly once")
@MainActor
func turboStepUp() async throws {
    let request = try #require(DemoTurbo().pending.first)
    let challenge = CompanionRPCError(code: ApprovalCopy.stepUpRequired, message: "Unlock approvals.")
    for action in [TurboAction.answer(request, .allow), .resume, .answer(request, .deny), .pause] {
        let protected = action == .answer(request, .allow) || action == .resume
        var checks = 0, unlocks = 0
        var sent: [TurboAction] = []
        do {
            try await action.perform(unlocked: { checks += 1; return true }, unlock: { unlocks += 1 }) {
                sent.append($0)
                if sent.count == 1 { throw challenge }
            }
            #expect(protected)
        } catch let rpc as CompanionRPCError {
            #expect(!protected && rpc == challenge)
        }
        #expect(checks == (protected ? 1 : 0))
        #expect(unlocks == (protected ? 1 : 0))
        #expect(sent == (protected ? [action, action] : [action]))
    }
    var attempts = 0, prompts = 0
    do {
        try await TurboAction.answer(request, .allow).perform(unlocked: { false }, unlock: { prompts += 1 }) { _ in
            attempts += 1
            #expect(prompts == attempts)
            throw challenge
        }
        Issue.record("A second step-up must propagate")
    } catch let rpc as CompanionRPCError {
        #expect(rpc == challenge)
    }
    #expect(attempts == 2)
}

@Test("A pending step opens its own chat and a stale or hidden request cannot grant permission")
func turboRequestIdentity() throws {
    var demo = DemoTurbo()
    let push = try #require(demo.pending.first)
    let row = try #require(demo.needs.first)
    #expect(row.turboThread == DemoTurbo.thread)
    #expect(CompanionPushWithdrawal.route(from: ["kind": "direct-chat-step", "url": row.href]) == .direct(DemoTurbo.thread))
    #expect(push.displayInput?.step == "git push origin checkout")
    try demo.apply(.answer(push, .deny))
    #expect(!TurboAction.answer(push, .allow).matches(demo.rails))
    try demo.apply(.answer(try #require(demo.pending.first), .deny))
    let hidden = try #require(demo.pending.first)
    #expect(hidden.displayInput == nil)
    #expect(!TurboAction.answer(hidden, .allow).matches(demo.rails))
    #expect(TurboAction.answer(hidden, .deny).matches(demo.rails))
}

@Test("Direct reads carry the complete file change and never offer permission for unreadable input")
func turboDirectRead() throws {
    let json = #"""
    {
      "chat":{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","agent":"Claude","title":"Review totals","project":"Shop","changed":1,"readOnly":false},
      "version":"v1","running":true,"stopping":false,"held":false,"earlier":false,"turns":[],
      "guardrails":{"state":"on","governed":true,"line":"Turbo mode on","canPause":true,"canResume":false,"autoCount":1,"scopes":[],
        "releases":{"enabled":true,"canChange":false,"active":false,"note":"Paused"},
        "pending":[
          {"id":3,"digest":"edit","title":"Edit file","reason":"Check this edit.","hidden":false,"askedAt":"2026-12-20T12:00:00Z",
           "detail":"{\"tool\":\"Edit\",\"input\":{\"file_path\":\"src/app.ts\",\"old_string\":\"x\",\"new_string\":\"y\",\"replace_all\":true}}"},
          {"id":4,"digest":"bad","title":"Requested a tool","reason":"Check this step.","hidden":false,"askedAt":"2026-12-20T12:00:01Z","detail":"{"}
        ]}
    }
    """#
    guard case .changed(let read) = try JSONDecoder().decode(DirectRead.self, from: Data(json.utf8)) else {
        Issue.record("Missing direct chat")
        return
    }
    #expect(read.guardrails?.releases?.enabled == true)
    #expect(read.guardrails?.releases?.active == false)
    let pending = try #require(read.guardrails?.pending)
    let edit = try #require(pending.first?.displayInput)
    #expect(edit.step == "Edit src/app.ts")
    #expect(edit.more?.contains("old_string: x") == true)
    #expect(edit.more?.contains("new_string: y") == true)
    #expect(edit.more?.contains("replace_all: true") == true)
    #expect(pending.last?.displayInput == nil)
}
