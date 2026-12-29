import Foundation
import SwiftUI
import Testing
@testable import ToolrollApp
import ToolrollCore

@MainActor
struct DemoWorkspaceTests {
    @Test("The demo task and fleet describe the same attempt")
    func watchOverview() async throws {
        let store = WorkbenchStore(demoMode: true)
        await store.selectTask("t-handoff-rebase")
        await store.refreshLiveFleet()
        let overview = try #require(store.taskOverview)
        let tile = try #require(store.liveTile(forTaskId: overview.taskId))
        #expect(tile.now == overview.now?.text)
        #expect(tile.runId == overview.runId)
        #expect(store.stepCards?.liveRun == tile.runId)
        store.demoWatch = .done
        await store.loadSelectedTaskDetails(taskId: tile.taskId)
        #expect(store.stepCards?.liveRun == nil)
        #expect(overview.checklist?.items.contains { $0.status == "active" } == true)
        await store.selectTask("t-auth-refresh")
        await store.loadSelectedTaskDetails(taskId: tile.taskId)
        #expect(store.stepCards?.task.id == "t-auth-refresh")
    }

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
        await store.addLocalProject(path: local.path, from: store.sender)
        #expect(store.activeProject == nil)
    }

    @Test("The Lead editor saves a sample effort without changing task models")
    func leadSettings() async throws {
        let store = WorkbenchStore(demoMode: true)
        let read = LeadSettings.sample(nil)
        var choice = read.selection
        #expect(read.catalog.first?.options.first?.efforts?.contains("persistent") == true)
        choice.effort = "persistent"
        let screen = Screen(Form { LeadSettingsEditor(store: store, read: read, selection: .constant(choice)) })
        defer { screen.close() }
        let end = ContinuousClock.now + .seconds(10)
        while !screen.press("Save Lead") {
            try #require(ContinuousClock.now < end, "Waiting for Save Lead")
            await Task.yield()
        }
        while store.sampleLeadEffort != "persistent" {
            try #require(ContinuousClock.now < end, "Waiting for the saved effort")
            await Task.yield()
        }
        #expect(store.modelsRead == DemoFixtures.models)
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
    await store.selectModel(value: value, label: option.label, forRoleKey: "plan", from: store.sender)
    #expect(store.modelsRead.roles.filter { $0.key != "plan" } == original.filter { $0.key != "plan" })
    #expect(store.modelsRead.roles.first { $0.key == "plan" }?.providerID == codex.provider)
    let preset = try #require(store.modelsRead.presets.first)
    await store.applyModelPreset(preset, from: store.sender)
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

#if DEBUG
@MainActor
@Test("Only an explicit demo route skips setup and the initial task selection")
func demoLaunchRoutes() async throws {
    let suite = "DemoLaunch.\(UUID().uuidString)"
    let prefs = try #require(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    prefs.set(false, forKey: "toolroll.setupCompletedV1")
    let home = WorkbenchStore(demoMode: true, preferences: prefs)
    #expect(!home.applyDemoScreen(["--screen", "home"]))
    #expect(home.isSetupOpen)
    #expect(!home.applyDemoScreen(["--demo", "--screen", "task:unknown"]))
    #expect(!home.applyDemoScreen(["--demo", "--screen"]))
    #expect(home.isSetupOpen)
    #expect(home.applyDemoScreen(["--demo", "--screen", "home"]))
    await home.start()
    #expect(!home.isSetupOpen && home.selectedTaskId == nil && !home.showLeadConversation)
    let task = WorkbenchStore(demoMode: true, preferences: prefs)
    let id = try #require(DemoFixtures.workRows.rows.last(where: { $0.status == .running })?.id)
    #expect(task.applyDemoScreen(["--demo", "--screen", "task:\(id)"]))
    await task.start()
    #expect(!task.isSetupOpen && task.selectedTaskId == id && task.stepCards?.task.id == id)
    #expect(!prefs.bool(forKey: "toolroll.setupCompletedV1"))
}
#endif

@MainActor
@Test("Activity spans projects without changing the sidebar filter")
func workspaceActivity() {
    let store = WorkbenchStore(demoMode: true)
    store.selectedProject = "api-gateway"
    store.sidebarSearch = "no match"
    #expect(store.filteredRows.isEmpty)
    #expect(store.activityRows.map(\.section) == [.blocked, .working, .done])
    #expect(store.selectedProject == "api-gateway")
    #expect(store.filteredRows.isEmpty)
}

@MainActor
@Test("Waiting work stays listed whatever project or owner the sidebar is filtered to")
func waitingSpansProjects() {
    let store = WorkbenchStore(demoMode: true)
    let waiting = store.needsRows
    #expect(!waiting.isEmpty && !store.runningRows.isEmpty)
    store.selectedProject = "another project"
    store.teamFilter = .mine
    #expect(store.needsRows == waiting && WorkHomeView(store: store).waiting == store.waitingRows)
    #expect(store.runningRows.isEmpty)
    store.sidebarSearch = "no match"
    #expect(store.needsRows.isEmpty)
}

@MainActor
@Test("Settings routes preserve onboarding and restore the last pane outside the demo")
func settingsRoutes() async throws {
    let name = UUID().uuidString
    let prefs = try #require(UserDefaults(suiteName: name))
    defer { prefs.removePersistentDomain(forName: name) }
    let profiles = ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(name))
    func reopen() -> WorkbenchStore { WorkbenchStore(profileStore: profiles, preferences: prefs) }

    prefs.set("removed", forKey: "toolroll.settingsPane")
    let store = reopen()
    #expect(store.settingsPane == .general)
    await store.openLeadLink(.init(label: "Appearance", href: "/settings/appearance"))
    #expect(store.settingsPane == .appearance && store.isSetupOpen)
    store.completeSetup()
    store.addProvider()
    #expect(store.settingsPane == .agents && store.expandAgentSetup && !store.isSetupOpen)
    store.showPhonePairing()
    #expect(store.settingsPane == .notifications && store.isPhonePairSheetOpen)
    store.isPhonePairSheetOpen = false
    await store.executePaletteAction(.openPairWorkspace, from: store.sender)
    #expect(store.settingsPane == .connection && store.isPairSheetOpen)
    store.isPairSheetOpen = false
    store.showSettings(.keyboard)
    WorkbenchStore(demoMode: true, preferences: prefs).showSettings(.appearance)
    #expect(reopen().settingsPane == .keyboard)
}

@MainActor
@Test("Palette groups follow the visible view even when a task stays selected")
func paletteViewContext() async {
    let store = WorkbenchStore(demoMode: true)
    func firstGroup() -> PaletteGroup? {
        CommandPaletteEngine.filter(items: store.paletteItems(), query: "", preferredGroups: store.paletteGroups).first?.group
    }
    store.completeSetup()
    #expect(firstGroup() == .tasks)
    await store.selectTask("t-handoff-rebase")
    #expect(firstGroup() == .task)
    store.taskViewMode = .terminal
    #expect(firstGroup() == .terminal)
    store.workspaceMode = .roadmap
    #expect(firstGroup() == .roadmap)
    #expect(store.selectedTaskId == "t-handoff-rebase")
}

@MainActor
@Test func demoNeverPromptsForSavedLogin() async {
    let store = WorkbenchStore(demoMode: true)
    await store.promptForLocalSignIn()
    #expect(!store.isSignInSheetOpen)
    #expect(await store.unlockPasswordWithTouchID(reason: "test") == nil)
}
