import Foundation
import Testing
@testable import ToolrollApp
import ToolrollCore
import struct ToolrollShared.TaskChat
import struct ToolrollShared.TaskChatSteps
import struct ToolrollShared.LiveRecord
import enum ToolrollShared.ConversationItem

@MainActor
struct DemoWorkspaceTests {
    @Test("The demo task and fleet describe the same attempt")
    func watchOverview() async throws {
        let store = WorkbenchStore(demoMode: true)
        #expect(!TaskCockpitView.stopTakesEscape(liveOutput: true, inMenu: false, ownsEscape: true))
        #expect(TaskCockpitView.stopTakesEscape(liveOutput: false, inMenu: false, ownsEscape: true))
        let own = ChatAttribution(from: "sent", by: "Alex", mine: true, request: false)
        let request = ChatAttribution(from: "sent", by: "Alex", mine: true, request: true)
        #expect(request.line == nil && request.spoken == "Request, sent with your sign-in")
        #expect(own.line == "Sent with your sign-in" && own.spoken == own.line)
        #expect(own.label("Hello", cut: true) == "Sent with your sign-in, Hello, Shortened")
        let other = ChatAttribution(from: "sent", by: "Sam", mine: false, request: false)
        #expect(other.line == other.spoken && other.line != nil)
        for receipt in ["sent", "received", "used"] {
            let message = ChatAttribution(from: "sent", by: "Alex", mine: true, request: false, receipt: receipt)
            #expect(message.line == own.line && message.delivery == receipt.capitalized && message.spoken == own.spoken)
        }
        #expect(ChatAttribution(from: "person", by: "Alex", mine: true, request: false).spoken == "You")
        #expect(ChatAttribution(from: "sent", by: "Alex", mine: true, request: false, receipt: "failed").delivery == "Failed")
        #expect(ChatAttribution(from: "sent", by: "Sam", mine: false, request: false, receipt: "used").delivery == "Used")
        #expect(ChatAttribution.expansion(true) == "Expanded" && ChatAttribution.expansion(false) == "Collapsed")
        let place = ChatPositions()
        place.height = 100
        place.record("b", top: 3, height: 20)
        place.capture()
        #expect(place.anchor?.id == "b")
        place.finish(prepended: false)
        #expect(place.anchor == nil)
        place.record("b", top: -100, height: 20)
        place.record("d", top: 7, height: 20)
        place.capture()
        #expect(place.anchor?.id == "d")
        await store.selectTask("t-handoff-rebase")
        await store.refreshLiveFleet()
        let overview = try #require(store.taskOverview)
        let tile = try #require(store.liveTile(forTaskId: overview.taskId))
        #expect(tile.now == overview.now?.text)
        #expect(tile.runId == overview.runId)
        #expect(store.stepCards?.liveRun == tile.runId)
        #expect(store.candidatesResponse?.candidates.isEmpty != false)
        let steps = try #require(store.stepCards)
        let now = Date(timeIntervalSince1970: 1_900_000_000)
        store.showDemoChat(steps, now: now)
        func runningStep(_ chat: TaskChat) throws -> TaskChatSteps {
            let running = chat.rows().compactMap { row -> TaskChatSteps? in
                if case .steps(let group) = row, group.working { return group }
                return nil
            }
            return try #require(running.first)
        }
        let group = try runningStep(store.taskChat.chat)
        #expect(group.chatDuration(now: now) == "18s")
        #expect(group.chatDuration(now: now.addingTimeInterval(-60)) == nil)
        #expect(group.chatDuration(now: now.addingTimeInterval(695 * 3600)) == nil)
        let previous = now.addingTimeInterval(-695 * 3600).ISO8601Format()
        let chat = TaskChat(.init(task: tile.taskId, root: tile.taskId, items: [
            .step(key: "previous", at: previous, run: 15, tool: "read", endedAt: previous, ok: true),
            .step(key: "current", at: now.ISO8601Format(), run: 15, tool: "command", endedAt: nil, ok: nil, live: "current")
        ], live: .init(run: 15)))
        let grouped = try runningStep(chat)
        #expect(grouped.chatDuration(now: now.addingTimeInterval(5)) == "5s")
        store.demoWatch = .waiting
        await store.loadSelectedTaskDetails(taskId: tile.taskId)
        #expect(store.candidatesResponse?.candidates.isEmpty != false)
        store.demoWatch = .done
        store.demoReview = true
        await store.loadSelectedTaskDetails(taskId: tile.taskId)
        let row = try #require(store.selectedRow)
        #expect(store.candidatesResponse?.candidates.isEmpty == false)
        #expect(store.resultDecision(for: row) == .preview)
        #expect(store.shownResult(for: row.id) == nil)
        await store.acceptDemoResult(row)
        #expect(store.stepCards?.review == nil && store.selectedRow?.status == .finished)
        #expect(store.stepCards?.liveRun == nil)
        #expect(overview.checklist?.items.contains { $0.status == "active" } == true)
        await store.selectTask("t-auth-refresh")
        await store.loadSelectedTaskDetails(taskId: tile.taskId)
        #expect(store.stepCards?.task.id == "t-auth-refresh")
    }

    @Test("Older pages add no row builds to typing, scrolling or live windows")
    func chatWork() throws {
        func cost(_ count: Int) throws -> Int {
            let session = TaskChatSession()
            var items = (0..<count).map { ConversationItem.agent(key: "a\($0)", at: "", run: 8, text: "Line") }
            items.insert(.step(key: "read", at: "", run: 8, tool: "read", endedAt: nil, ok: nil, live: "s"), at: 0)
            session.take(TaskChat(.init(task: "x", root: "x", items: items, live: .init(run: 8, cursor: "begin"))))
            let rows = session.timeline(.init())
            let built = rows.built
            #expect(built == count + 1)
            let positions = ChatPositions()
            positions.height = 100
            for offset in 0..<count {
                positions.record("a\(offset)", top: Double(-offset * 25), height: 25)
            }
            #expect(positions.rows.count == 1)
            for _ in 0..<10 { #expect(session.timeline(.init()) === rows) }
            #expect(rows.built == built)
            session.append([LiveRecord(kind: .done, stepId: "s", ok: true), LiveRecord(kind: .say, text: ["Ready"])])
            #expect(session.timeline(.init()) === rows)
            #expect(rows.all == session.chat.rows())
            return rows.built - built
        }
        let short = try cost(200), long = try cost(1000)
        #expect(short == long && long == 2)
        for size in [200, 1000] {
            let steps = (0..<size).map { ConversationItem.step(key: "s\($0)", at: "", run: 8, tool: "read", endedAt: nil, ok: nil, live: "step\($0)") }
            let chat = TaskChat(.init(task: "x", root: "x", items: steps, live: .init(run: 8)))
            let timeline = TaskChatTimeline(chat, elsewhere: .init())
            let before = timeline.built
            timeline.append([LiveRecord(kind: .done, stepId: "step0", ok: true)])
            #expect(timeline.built - before <= 2)
            let groups = timeline.all.compactMap { row -> TaskChatSteps? in
                if case .steps(let group) = row { return group }
                return nil
            }
            #expect(groups.allSatisfy { $0.steps.count <= TaskChat.tailLimit })
            #expect(groups.flatMap(\.steps).count == size && groups.first?.steps.first?.ok == true)
        }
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
    let empty = ModelChoice(provider: "antigravity", label: "Gemini", models: [])
    let gemini = store.directChatModels(for: .gemini)
    let build = ModelRoleSummary(key: "build", label: "Building", current: "", words: "", choices: [empty])
    let plan = ModelRoleSummary(key: "plan-strong", label: "Planning", current: "", words: "", choices: [empty])
    let offered = try #require(build.pickerChoices(gemini: gemini).first)
    #expect(offered.provider == "antigravity" && offered.models.map(\.value) == gemini.map(\.modelId))
    #expect(plan.pickerChoices(gemini: gemini).isEmpty)
    #expect(build.pickerChoices(gemini: []).isEmpty)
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
    #expect(store.settingsPane == .phone && !store.isPhonePairSheetOpen)
    store.showChatIntegration()
    #expect(store.settingsPane == .integrations && store.isPhonePairSheetOpen)
    store.isPhonePairSheetOpen = false
    await store.executePaletteAction(.openPairWorkspace, from: store.sender)
    #expect(store.settingsPane == .connection && store.isPairSheetOpen)
    store.isPairSheetOpen = false
    store.showSettings(.terminal)
    #expect(reopen().settingsPane == .terminal)
    store.showSettings(.keyboard)
    WorkbenchStore(demoMode: true, preferences: prefs).showSettings(.appearance)
    #expect(reopen().settingsPane == .keyboard)
    for pane in [SettingsPane.projects, .computers, .integrations, .approvals] {
        store.showSettings(pane)
        #expect(reopen().settingsPane == pane)
    }
    prefs.set("connection", forKey: "toolroll.settingsPane")
    let local = reopen()
    #expect(local.settingsPane == .computers)
    local.isLocalSession = true
    await local.openLeadLink(.init(label: "Review Fast approvals", href: "/settings/approval#fast-approvals"))
    #expect(local.settingsPane == .approvals)
    local.notifier = DesktopNotifier()
    await local.notifier.receive(["scope": local.bannerScope, "alertId": 7])
    #expect(local.notifier.hasPendingTap)
    local.selectSettingsPane(.terminal)
    #expect(local.settingsPane == .terminal && !local.notifier.hasPendingTap)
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
