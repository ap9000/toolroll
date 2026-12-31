import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

@Test("Changing or clearing one model signs exactly the versioned scope and choice that is submitted")
func modelChallengeContract() throws {
    let read = try JSONDecoder().decode(AgentSettings.self, from: Data(#"""
    {"version":1,"project":"p0123456789abcdef","projects":[{"id":"p0123456789abcdef","name":"Notes"}],"canChange":true,
     "digest":"shown","agents":[{"id":"codex","name":"Codex","logo":"codex","state":"signed-in"}],
     "roles":[{"role":"lead","provider":"codex-subscription","model":"default","overridden":true}],
     "catalog":[{"provider":"codex-subscription","label":"Codex","logo":"codex","roles":["lead"],"options":[{"label":"Default","value":"default"}]}]}
    """#.utf8))
    #expect(read.groups(for: "lead", search: "codex").map(\.provider) == ["codex-subscription"])
    #expect(read.groups(for: "build", search: "").isEmpty)
    #expect(read.groups(for: "lead", search: "missing").isEmpty)
    #expect(!read.offersLeadEffort)
    let request = ModelChange(settings: read, role: "lead", provider: "codex-subscription", model: "default")
    let assertion = WebAuthnAssertion(credentialId: "id", clientDataJSON: "data", authenticatorData: "auth", signature: "sig", userHandle: "user")
    let ask = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(request.params())) as? [String: String])
    #expect(ask == ["verb": "policy", "action": "models", "project": read.project, "digest": "shown", "role": "lead",
                    "provider": "codex-subscription", "model": "default"])
    let commit = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(request.params(challenge: "proof", assertion: assertion))) as? [String: Any])
    for key in ["project", "digest", "role", "provider", "model"] { #expect(ask[key] == commit[key] as? String) }
    #expect(commit["challenge"] as? String == "proof")
    let reset = ModelChange(settings: read, role: "lead", provider: nil, model: nil)
    let params = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(reset.params())) as? [String: Any])
    #expect(params["clear"] as? Bool == true)
    #expect(params["provider"] == nil)
    let response = try JSONDecoder().decode(ApprovalChallengeResponse.self, from: Data(#"""
    {"challenge":"proof","verb":"policy","wording":"Use Codex","expiresAt":"later","rpId":"test",
     "binding":{"verb":"policy","action":"models","title":"Notes","project":"p0123456789abcdef","role":"lead","digest":"shown","provider":"codex-subscription","model":"default"}}
    """#.utf8))
    #expect(request.matches(response))
    let rule = ModelChange(settings: read, rule: .init(digest: "shown", role: "keep", model: "4", terms: "Use the smaller model."))
    let offer = #"{"challenge":"proof","verb":"policy","wording":"Turn on","expiresAt":"later","rpId":"test","binding":{"verb":"policy","action":"routing","title":"Notes","project":"p0123456789abcdef","role":"keep","digest":"shown","model":"4","terms":"Use the smaller model."}}"#
    let approved = try JSONDecoder().decode(ApprovalChallengeResponse.self, from: Data(offer.utf8))
    #expect(rule.reviewing(approved) != nil)
    #expect(!request.matches(approved))
    #expect(!rule.matches(response))
    let altered = offer.replacingOccurrences(of: "smaller", with: "larger")
    #expect(try !rule.matches(JSONDecoder().decode(ApprovalChallengeResponse.self, from: Data(altered.utf8))))
    let wrongProject = try JSONDecoder().decode(ApprovalChallengeResponse.self, from: Data(#"""
    {"challenge":"proof","verb":"policy","wording":"Use Codex","expiresAt":"later","rpId":"test",
     "binding":{"verb":"policy","action":"models","title":"Other","project":"p0123456789abcdef","role":"lead","digest":"shown","provider":"codex-subscription","model":"default"}}
    """#.utf8))
    #expect(!request.matches(wrongProject))
    #expect(!reset.matches(response))
    let build = ModelChange(settings: read, role: "build", provider: "codex", model: "gpt-5")
    let preview = try JSONDecoder().decode(ApprovalChallengeResponse.self, from: Data(#"""
    {"challenge":"proof","verb":"policy","wording":"Change models","expiresAt":"later","rpId":"test",
     "binding":{"verb":"policy","action":"models","title":"Notes","project":"p0123456789abcdef","role":"build","digest":"shown","provider":"codex","model":"gpt-5",
                "repairFollowed":[{"tier":"routine","clear":true,"provider":"codex","model":"gpt-5"},{"tier":"strong","clear":false,"provider":"codex","model":"gpt-5.4"}]}}
    """#.utf8))
    #expect(!build.matches(preview))
    let reviewed = try #require(build.reviewing(preview))
    #expect(reviewed.matches(preview))
    #expect(reviewed.params(challenge: "proof", assertion: assertion).repairFollowed == preview.binding?.repairFollowed)
    #expect(reviewed.repairFollowed.map(\.tier) == [.routine, .strong])
    #expect(!ModelChange(settings: read, role: "build", provider: "codex-subscription", model: "default").matches(response))
    #expect(throws: (any Error).self) { try read.validate(project: "all") }
}

@Test("The passkey covers the chosen Lead effort, including clearing it")
func leadEffortContract() async throws {
    let source = DemoCompanionSource(latency: .zero)
    let data = try await source.agentSettings(project: "all", check: false)
    let lead = try #require(data.roles.first { $0.role == "lead" })
    var selection = lead.selection
    #expect(data.offersLeadEffort)
    #expect(data.leadModel(selection)?.efforts?.contains("persistent") == true)
    #expect(LeadModel.label(for: "xhigh") == "Extra high")
    #expect(LeadModel.label(for: "persistent") == "Persistent")
    selection.effort = "persistent"
    selection.select(selection.provider, .init(label: "Default", value: "default", efforts: []))
    #expect(selection.effort == "auto")
    let challenge = try JSONDecoder().decode(ApprovalChallengeResponse.self, from: repoFixture("lead-effort.json"))
    let read = try JSONDecoder().decode(AgentSettings.self, from: Data(#"""
    {"version":1,"project":"all","projects":[],"canChange":true,"digest":"shown","agents":[],"roles":[],
     "catalog":[{"provider":"codex-subscription","label":"Codex","logo":"codex","roles":["lead"],
       "options":[{"label":"Astra","value":"gpt-6.3-astra","efforts":["high","persistent"]}]}]}
    """#.utf8))
    #expect(read.leadModel(lead.selection)?.efforts == ["high", "persistent"])
    func change(_ effort: String?) -> ModelChange {
        .init(settings: read, role: "lead", provider: lead.provider, model: lead.model, effort: effort)
    }
    #expect(change("persistent").reviewing(challenge) != nil)
    #expect(!change(nil).matches(challenge))
    #expect(!change("auto").matches(challenge))
    #expect(change("auto").params(challenge: "proof").effort == "auto")
    let saved = try await source.saveSampleLead(change("persistent"))
    #expect(saved.roles.first { $0.role == "lead" }?.effort == "persistent")
}

@Test("Demo settings use Work’s project IDs and never offer a live check or change")
func demoAgentSettings() async throws {
    let source: any CompanionDataSource = DemoCompanionSource(latency: .zero)
    let work = try await source.workProjects()
    let project = try #require(work.projects.last)
    let settings = try await source.agentSettings(project: project.id, check: false)
    #expect(settings.project == project.id)
    #expect(settings.projects.map(\.id) == work.projects.map(\.id))
    #expect(!settings.canChange)
    #expect(settings.roles.map(\.role) == ["plan", "build", "review", "lead"])
    let groups = settings.groups(for: "lead", search: "")
    #expect(Set(groups.map(\.logo)) == ["claude", "codex", "gemini", "grok", "openrouter"])
    let current = try #require(settings.roles.first { $0.role == "lead" }).selection
    let catalog = groups.map { LeadModelGroup($0.provider, $0.label, $0.options) }
    let list = LeadModelList(catalog, current: current)
    #expect(list.rows.count == 8)
    #expect(list.more)
    let all = LeadModelList(catalog, current: current, expanded: true)
    #expect(all.rows.contains { $0.model.earlier == true && $0.model.label.contains("$") })
    #expect(!all.rows.contains { $0.model.title.contains("$") })
    await #expect(throws: CompanionRPCError.self) { try await source.agentSettings(project: "missing", check: false) }
    await #expect(throws: CompanionRPCError.self) { try await source.agentSettings(project: "all", check: true) }
}
