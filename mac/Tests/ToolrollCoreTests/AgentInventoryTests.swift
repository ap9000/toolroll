import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCore

private typealias AgentRow = ToolrollCore.AgentRow
private typealias AgentsReadResponse = ToolrollCore.AgentsReadResponse
private typealias DirectChatsListResponse = ToolrollCore.DirectChatsListResponse

private let fixtureURL = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .appendingPathComponent("test/fixtures/engine-api/direct-chats-list.json")

private func listJSON(provider: String) throws -> Data {
    var root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: fixtureURL)) as? [String: Any])
    for key in ["threads", "models"] {
        let rows = try #require(root[key] as? [[String: Any]])
        root[key] = rows.map { row in var one = row; one["provider"] = provider; return one }
    }
    return try JSONSerialization.data(withJSONObject: root)
}

private func agent(_ id: String, _ name: String, chat: AgentUse?, build: AgentBuildUse?) -> AgentRow {
    AgentRow(id: id, name: name, state: "signed-in", chat: chat, build: build)
}

@Test("A Direct Chat on an agent this app doesn't know decodes, keeps its id, and is sent back unchanged")
func unknownChatAgentRoundTrips() throws {
    for id in ["futura", "pi", "opencode"] {
        let list = try JSONDecoder().decode(DirectChatsListResponse.self, from: try listJSON(provider: id))
        #expect(list.threads.first?.provider.rawValue == id)
        #expect(list.models.first?.provider.rawValue == id)
        let again = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(list)) as? [String: Any])
        let threads = try #require(again["threads"] as? [[String: Any]])
        #expect(threads.first?["provider"] as? String == id)
    }
    #expect(AgentChatProvider(rawValue: "futura").displayName(serverLabel: "Futura Agent") == "Futura Agent")
    #expect(AgentChatProvider.gemini.displayName(serverLabel: "Gemini CLI") == "Gemini")
    #expect(AgentChatProvider(rawValue: "futura").defaultModelId == "")
}

@Test("Direct Chat pickers offer what the inventory says, marked when not ready; the built-in four before it answers")
func chatOffersComeFromTheInventory() {
    #expect(AgentsReadResponse().chatOffers.map(\.provider) == AgentChatProvider.allCases)
    let read = AgentsReadResponse(agents: [
        agent("claude", "Claude Code", chat: AgentUse(supported: true, ready: true, mark: "check it first", reason: "Tools need a check.", fix: "toolroll agents check claude"), build: nil),
        agent("pi", "Pi", chat: AgentUse(supported: true, ready: false, mark: "sign in", reason: "Sign in to Pi first.", fix: "pi /login"), build: nil),
        agent("antigravity", "Gemini", chat: AgentUse(supported: false, ready: false, mark: "not yet"), build: nil),
        agent("futura", "Futura Agent", chat: AgentUse(supported: true, ready: true), build: nil),
    ])
    #expect(read.chatOffers.map(\.id) == ["claude", "pi", "futura"])
    #expect(read.chatOffers.map(\.title) == ["Claude (check it first)", "Pi (sign in)", "Futura Agent"])
    #expect(read.chatOffer(for: .claude)?.reason == "Tools need a check.")
    #expect(read.chatOffer(for: .pi)?.fix == "pi /login")
    let fallback = AgentChatProvider.fallbackCatalogModels
    #expect(AgentChatProvider.claude.defaultModelId == "claude-opus-5-6")
    #expect(AgentChatProvider.codex.defaultModelId == "gpt-6.3-astra")
    #expect(AgentChatProvider.claude.presets.map(\.id) == ["claude-opus-5-6", "claude-sonnet-5-6", "opus", "sonnet", "haiku", "fable", "claude-opus-5-5", "claude-sonnet-5-5"])
    #expect(AgentChatProvider.codex.presets.first?.id == AgentChatProvider.codex.defaultModelId)
    #expect(read.chatOffer(for: .pi)?.selectableModels(fallback).isEmpty == true)
    #expect(read.chatOffer(for: .claude)?.selectableModels(fallback).allSatisfy { $0.provider == .claude } == true)
    #expect(read.chatOffer(for: .claude)?.selectableModels(fallback).isEmpty == false)
}

@Test("A Gemini chat inside Toolroll's sandbox is shown as Gemini and sits under Gemini, as the server says")
func geminiChatOverAcpIsGemini() throws {
    var root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: fixtureURL)) as? [String: Any])
    var thread = try #require((root["threads"] as? [[String: Any]])?.first)
    thread["provider"] = "antigravity"
    thread["providerLabel"] = "Gemini"
    thread["pickerProvider"] = "gemini"
    var older = thread
    older.removeValue(forKey: "providerLabel")
    older.removeValue(forKey: "pickerProvider")
    root["threads"] = [thread, older]
    let list = try JSONDecoder().decode(DirectChatsListResponse.self, from: try JSONSerialization.data(withJSONObject: root))
    let chat = AgentChatThread(summary: try #require(list.threads.first))
    #expect(chat.provider.rawValue == "antigravity")
    #expect(chat.agentName == "Gemini")
    #expect(chat.pickerChoice == .gemini)
    let plain = AgentChatThread(summary: try #require(list.threads.last))
    #expect(plain.pickerChoice.rawValue == "antigravity")
    #expect(plain.agentName == AgentChatProvider(rawValue: "antigravity").displayName)
}

@Test("The model picker offers an agent for a role only when the inventory's build says it can: never Pi for build")
func buildRolesComeFromTheInventory() {
    let read = AgentsReadResponse(agents: [
        agent("pi", "Pi", chat: nil, build: AgentBuildUse(supported: false, ready: false, mark: "not yet", reason: "Pi can't build tasks yet.", roles: [])),
        agent("antigravity", "Gemini", chat: nil, build: AgentBuildUse(supported: true, ready: true, roles: ["build", "repair"])),
        agent("claude", "Claude Code", chat: nil, build: AgentBuildUse(supported: true, ready: true, roles: ["plan", "build", "repair", "review"])),
    ])
    for role in ["all", "build", "build-light", "build-strong", "plan", "review"] {
        #expect(!read.offersBuild(provider: "pi", roleKey: role))
        #expect(read.offersBuild(provider: "claude", roleKey: role))
    }
    #expect(read.offersBuild(provider: "antigravity", roleKey: "build-strong"))
    #expect(!read.offersBuild(provider: "antigravity", roleKey: "plan"))
    #expect(!read.offersBuild(provider: "antigravity", roleKey: "review"))
    #expect(read.offersBuild(provider: "codex", roleKey: "plan"))
}

@Test("Demo roles and presets use the same defaults and catalog as chat")
func demoModelCatalog() throws {
    let models = DemoFixtures.models
    for role in models.roles {
        let provider: AgentChatProvider = role.key == "build" ? .codex : .claude
        #expect(role.current == "\(provider.id)|\(provider.defaultModelId)")
        #expect(role.words == provider.label(for: provider.defaultModelId))
        let preset = try #require(models.presets.first { $0.agent == provider.id })
        #expect(preset.fields[role.key] == role.current && preset.words == role.words)
        for choice in role.choices {
            let options = AgentChatProvider.fallbackCatalogModels.filter { $0.provider.id == choice.provider }
            #expect(choice.models.map(\.value) == options.map { "\(choice.provider)|\($0.modelId)" })
            #expect(choice.models.map(\.label) == options.map(\.label))
        }
    }
}
