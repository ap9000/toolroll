import Foundation
import Testing
@testable import ToolrollApp
import ToolrollCore

@MainActor
struct DemoWorkspaceTests {
    @Test("Demo ignores even late local results, including a folder that matches a sample project")
    func fixtureProjectsOnly() async {
        let store = WorkbenchStore(demoMode: true)
        let sample = DemoFixtures.workRows.rows.compactMap(\.project).sorted()
        let local = ProjectRef(name: "private", path: "/example/private")
        let matching = ProjectRef(name: sample[0], path: "/example/sample")
        store.projectsRead = ProjectsResponse(canAdd: true, projects: [local, matching],
                                              found: [ProjectRef(name: "secret", path: "/example/secret")])
        #expect(store.allProjects == Set(sample).sorted())
        #expect(store.unconnectedGitRepos.isEmpty)
        #expect(store.refreshLocalDiscovery() == nil)
        #expect(store.resolvedLocalDatabasePath == nil)
        #expect(store.localFolderPath(for: matching.name) == nil)
        #expect(store.resolvedProjectPath(for: matching.name) == nil)
        #expect(store.registeredProjectName(forFolderURL: URL(fileURLWithPath: local.path)) == nil)
        await store.refreshSetupState()
        await store.loadCanvasForCurrentProject()
        #expect(store.canvasProjectRoot == nil)
        #expect(store.discoverProjectMarkdownFiles().isEmpty)
        await store.addLocalProject(path: local.path)
        #expect(store.activeProject == nil)
    }

    @Test("A preview has sample agents and models before setup is opened")
    func initialInventory() {
        let store = WorkbenchStore(demoMode: true)
        #expect(store.agentsRead == DemoFixtures.agents)
        let gemini = store.agentsRead.agents.first { $0.name == AgentChatProvider.gemini.displayName }
        #expect(gemini?.id == AgentChatProvider.gemini.id)
        #expect(store.modelsRead == DemoFixtures.models)
        let offered = store.agentsRead.chatOffers.filter(\.ready).map(\.id)
        #expect(offered == store.agentsRead.agents.filter(\.ready).map(\.id))
    }
}

@MainActor
@Test("Demo setup and model changes do not overwrite personal preferences")
func isolatedDemoPreferences() throws {
    let keys = ["toolroll.chatModelId", "toolroll.setupCompletedV1", "toolroll.orchestrationMode"]
    let suite = "DemoWorkspaceTests.\(UUID().uuidString)"
    let prefs = try #require(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    prefs.set("personal-model", forKey: keys[0])
    prefs.set(false, forKey: keys[1])
    prefs.set("task", forKey: keys[2])
    let store = WorkbenchStore(demoMode: true, preferences: prefs)
    #expect(store.defaultChatModelId == AgentChatProvider.claude.defaultModelId)
    store.defaultChatModelId = AgentChatProvider.codex.defaultModelId
    store.startFirstChatFromSetup(in: "sample")
    #expect(prefs.string(forKey: keys[2]) == "task")
    #expect(prefs.string(forKey: keys[0]) == "personal-model")
    #expect(!prefs.bool(forKey: keys[1]))
}

@MainActor
@Test("Choosing a model changes just that role and a preset changes every role")
func modelScope() async throws {
    let store = WorkbenchStore(demoMode: true)
    let original = store.modelsRead.roles
    let choices = store.modelChoices(for: "plan", taskId: nil)
    let codex = try #require(choices.first { $0.provider == "codex" })
    let option = try #require(codex.models.first)
    let value = option.formValue(forProvider: codex.provider)
    await store.selectModel(value: value, label: option.label, forRoleKey: "plan")
    #expect(store.modelsRead.roles.filter { $0.key != "plan" } == original.filter { $0.key != "plan" })
    #expect(store.modelsRead.roles.first { $0.key == "plan" }?.providerID == codex.provider)
    let preset = try #require(store.modelsRead.presets.first)
    await store.applyModelPreset(preset)
    #expect(store.modelsRead.roles.allSatisfy { $0.current == preset.fields[$0.key] })
}

@Test("An absent binary must be installed before it can offer its sign-in command")
func agentActionScope() {
    let both = AgentSetup(install: "install agent", canInstall: true, signIn: "agent login", canSignIn: true)
    #expect(AgentRow(id: "a", name: "A", state: "not-installed", setup: both).setupAction == .install)
    #expect(AgentRow(id: "a", name: "A", state: "signed-out", setup: both).setupAction == .signIn)
    #expect(AgentRow(id: "a", name: "A", state: "signed-out").setupAction == nil)
    #expect(AgentRow(id: "a", name: "A", state: "signed-in", setup: both).setupAction == nil)
}
